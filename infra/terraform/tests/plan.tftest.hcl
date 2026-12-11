# Offline plan against mocked providers: no credentials, no AWS calls. It runs the provider's
# own attribute validation on the default values (terraform validate treats variables as unknown)
# and checks the properties the README promises.

mock_provider "aws" {
  # Generated values for computed attributes are available during plan.
  override_during = plan

  mock_resource "aws_db_instance" {
    defaults = {
      address = "postgres.example.internal"
      port    = 5432
      master_user_secret = [{
        secret_arn    = "arn:aws:secretsmanager:eu-west-1:000000000000:secret:rds-mock"
        kms_key_id    = "mock"
        secret_status = "active"
      }]
    }
  }

  mock_resource "aws_mq_broker" {
    defaults = {
      instances = [{
        console_url = "https://mq.example.internal"
        endpoints   = ["amqps://mq.example.internal:5671"]
        ip_address  = "10.42.10.5"
      }]
    }
  }

  mock_resource "aws_secretsmanager_secret" {
    defaults = {
      arn = "arn:aws:secretsmanager:eu-west-1:000000000000:secret:mq-mock"
    }
  }

  mock_resource "aws_ecr_repository" {
    defaults = {
      repository_url = "000000000000.dkr.ecr.eu-west-1.amazonaws.com/alert-fanout"
    }
  }

  mock_resource "aws_elasticache_replication_group" {
    defaults = {
      primary_endpoint_address = "valkey.example.internal"
    }
  }

  mock_data "aws_availability_zones" {
    defaults = {
      names = ["eu-west-1a", "eu-west-1b", "eu-west-1c"]
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

mock_provider "random" {
  override_during = plan

  mock_resource "random_password" {
    defaults = {
      result = "mockbrokerpasswordvalue"
    }
  }
}

override_resource {
  target          = aws_secretsmanager_secret.db_app
  override_during = plan
  values = {
    arn = "arn:aws:secretsmanager:eu-west-1:000000000000:secret:db-app-mock"
  }
}

override_resource {
  target          = random_password.db_app
  override_during = plan
  values = {
    result = "mockdbapppasswordvalue"
  }
}

variables {
  operator_cidr = "203.0.113.7/32"
  image_tag     = "test"
}

run "default_topology" {
  command = plan

  assert {
    condition     = length(aws_ecs_service.role) == 11
    error_message = "one service per role"
  }

  assert {
    condition     = alltrue([for s in aws_ecs_service.role : s.network_configuration[0].assign_public_ip])
    error_message = "tasks need a public IP: there is no NAT gateway"
  }

  assert {
    condition     = length(aws_ecs_service.role["api"].load_balancer) == 1 && length(aws_ecs_service.role["worker-sms"].load_balancer) == 0
    error_message = "only the api sits behind the load balancer"
  }

  assert {
    condition     = toset(keys(aws_service_discovery_service.role)) == toset(["api", "fake-sms", "fake-email", "fake-push"])
    error_message = "the api and the fake providers are discoverable by name"
  }

  assert {
    condition     = !aws_db_instance.postgres.publicly_accessible && aws_db_instance.postgres.manage_master_user_password && !aws_db_instance.postgres.deletion_protection && aws_db_instance.postgres.skip_final_snapshot
    error_message = "RDS: private, password managed by RDS, destroyable without a snapshot"
  }

  assert {
    condition     = !aws_mq_broker.rabbitmq.publicly_accessible && aws_mq_broker.rabbitmq.deployment_mode == "SINGLE_INSTANCE"
    error_message = "Amazon MQ: private single instance"
  }

  assert {
    condition     = aws_elasticache_replication_group.valkey.transit_encryption_enabled && aws_elasticache_replication_group.valkey.engine == "valkey"
    error_message = "Valkey with TLS"
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.alb_http_from_operator.cidr_ipv4 == "203.0.113.7/32"
    error_message = "the load balancer admits only operator_cidr"
  }

  assert {
    condition     = aws_ecr_repository.app.force_delete
    error_message = "teardown deletes the repository with its images"
  }
}

run "no_credentials_in_task_definitions" {
  command = plan

  # Every task definition takes credentials as `secrets` (Secrets Manager references), never as
  # plain environment variables.
  assert {
    condition = alltrue([
      for td in aws_ecs_task_definition.role : alltrue([
        for e in jsondecode(td.container_definitions)[0].environment :
        length(regexall("(?i)(password|username|secret)", e.name)) == 0
      ])
    ])
    error_message = "no credential-like names in plain environment variables"
  }

  assert {
    condition     = alltrue([for td in aws_ecs_task_definition.role : !strcontains(td.container_definitions, random_password.rabbitmq.result)])
    error_message = "the broker password appears in no task definition"
  }

  assert {
    condition     = alltrue([for td in aws_ecs_task_definition.role : !strcontains(td.container_definitions, random_password.db_app.result)])
    error_message = "the af_app password appears in no task definition"
  }

  # Runtime roles log in as af_app; only the fake providers get no credentials.
  assert {
    condition = alltrue([
      for role, td in aws_ecs_task_definition.role :
      startswith(role, "fake-") ? length(jsondecode(td.container_definitions)[0].secrets) == 0 : (
        toset([for s in jsondecode(td.container_definitions)[0].secrets : s.name]) == toset(["PGUSER", "PGPASSWORD", "RABBITMQ_USERNAME", "RABBITMQ_PASSWORD"]) &&
        alltrue([
          for s in jsondecode(td.container_definitions)[0].secrets :
          startswith(s.valueFrom, startswith(s.name, "PG") ? "${aws_secretsmanager_secret.db_app.arn}:" : "${aws_secretsmanager_secret.rabbitmq.arn}:")
        ])
      )
    ])
    error_message = "runtime roles get the af_app login and the broker user from Secrets Manager; fake providers get none"
  }

  assert {
    condition = alltrue([
      for td in aws_ecs_task_definition.role :
      !strcontains(td.container_definitions, aws_db_instance.postgres.master_user_secret[0].secret_arn)
    ])
    error_message = "no default role gets the owner login"
  }
}

run "owner_login_only_for_migration_and_seed" {
  command = plan

  variables {
    services = {
      "api"     = { command = ["node", "app/api/main.ts"], desired_count = 1, cpu = 512, memory = 1024 }
      "migrate" = { command = ["node", "app/migrate/main.ts"], desired_count = 0, cpu = 256, memory = 512 }
      "bench"   = { command = ["node", "app/bench/main.ts"], desired_count = 0, cpu = 256, memory = 512 }
    }
  }

  assert {
    condition = alltrue([
      for role in ["migrate", "bench"] : alltrue([
        for s in jsondecode(aws_ecs_task_definition.role[role].container_definitions)[0].secrets :
        s.name == "PGUSER" || s.name == "PGPASSWORD" ? startswith(s.valueFrom, "${aws_db_instance.postgres.master_user_secret[0].secret_arn}:") : true
      ])
    ])
    error_message = "migrate and bench log in as the owner"
  }

  assert {
    condition = contains(
      [for s in jsondecode(aws_ecs_task_definition.role["migrate"].container_definitions)[0].secrets : s.valueFrom if s.name == "AF_APP_PASSWORD"],
      "${aws_secretsmanager_secret.db_app.arn}:password::",
    )
    error_message = "the migration sets the af_app password from its secret"
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_ecs_task_definition.role["api"].container_definitions)[0].secrets :
      !startswith(s.valueFrom, aws_db_instance.postgres.master_user_secret[0].secret_arn) && s.name != "AF_APP_PASSWORD"
    ])
    error_message = "the api never gets the owner login"
  }
}

run "operator_cidr_must_not_be_open" {
  command = plan

  variables {
    operator_cidr = "0.0.0.0/0"
  }

  expect_failures = [var.operator_cidr]
}

# A host address with a /0 prefix is a valid CIDR string but means the whole internet.
run "operator_cidr_rejects_host_with_zero_prefix" {
  command = plan

  variables {
    operator_cidr = "203.0.113.7/0"
  }

  expect_failures = [var.operator_cidr]
}

run "operator_cidr_rejects_wide_ranges" {
  command = plan

  variables {
    operator_cidr = "10.0.0.0/8"
  }

  expect_failures = [var.operator_cidr]
}

run "operator_cidr_rejects_ipv6" {
  command = plan

  variables {
    operator_cidr = "::/0"
  }

  expect_failures = [var.operator_cidr]
}

run "operator_cidr_accepts_a_small_range" {
  command = plan

  variables {
    operator_cidr = "203.0.113.0/24"
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.alb_http_from_operator.cidr_ipv4 == "203.0.113.0/24"
    error_message = "a canonical /24 is accepted"
  }
}

run "extra_environment_rejects_credentials" {
  command = plan

  variables {
    extra_environment = { PROVIDER_API_TOKEN = "x" }
  }

  expect_failures = [var.extra_environment]
}

run "network_exposure" {
  command = plan

  # Known ids, so rules can be compared with the groups they reference during plan.
  override_resource {
    target          = aws_security_group.alb
    override_during = plan
    values          = { id = "sg-alb" }
  }
  override_resource {
    target          = aws_security_group.tasks
    override_during = plan
    values          = { id = "sg-tasks" }
  }
  override_resource {
    target          = aws_internet_gateway.main
    override_during = plan
    values          = { id = "igw-main" }
  }
  override_resource {
    target          = aws_route_table.private
    override_during = plan
    values          = { id = "rtb-private" }
  }
  override_resource {
    target          = aws_subnet.private
    override_during = plan
    values          = { id = "subnet-private" }
  }
  override_resource {
    target          = aws_subnet.public
    override_during = plan
    values          = { id = "subnet-public" }
  }

  # The only rule that admits an address range is the load balancer's; every other ingress rule
  # admits a security group, never a CIDR.
  assert {
    condition = alltrue([
      for r in [
        aws_vpc_security_group_ingress_rule.tasks_from_alb,
        aws_vpc_security_group_ingress_rule.tasks_from_tasks,
        aws_vpc_security_group_ingress_rule.postgres_from_tasks,
        aws_vpc_security_group_ingress_rule.rabbitmq_from_tasks,
        aws_vpc_security_group_ingress_rule.valkey_from_tasks,
      ] : r.cidr_ipv4 == null && r.cidr_ipv6 == null && r.prefix_list_id == null
    ])
    error_message = "tasks and data stores admit no address range"
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.tasks_from_alb.referenced_security_group_id == aws_security_group.alb.id
      && aws_vpc_security_group_ingress_rule.tasks_from_tasks.referenced_security_group_id == aws_security_group.tasks.id
    )
    error_message = "tasks admit only the load balancer and other tasks"
  }

  assert {
    condition = alltrue([
      for r in [
        aws_vpc_security_group_ingress_rule.postgres_from_tasks,
        aws_vpc_security_group_ingress_rule.rabbitmq_from_tasks,
        aws_vpc_security_group_ingress_rule.valkey_from_tasks,
      ] : r.referenced_security_group_id == aws_security_group.tasks.id
    ])
    error_message = "data stores admit only the tasks security group"
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.alb_http_from_operator.from_port == 80
      && aws_vpc_security_group_ingress_rule.alb_http_from_operator.to_port == 80
      && aws_vpc_security_group_ingress_rule.alb_http_from_operator.security_group_id == aws_security_group.alb.id
    )
    error_message = "the operator reaches only port 80 of the load balancer"
  }

  assert {
    condition = (
      toset(aws_db_subnet_group.postgres.subnet_ids) == toset(["subnet-private"])
      && toset(aws_elasticache_subnet_group.valkey.subnet_ids) == toset(["subnet-private"])
      && toset(aws_mq_broker.rabbitmq.subnet_ids) == toset(["subnet-private"])
      && alltrue([for s in aws_ecs_service.role : toset(s.network_configuration[0].subnets) == toset(["subnet-public"])])
    )
    error_message = "data stores sit in the private subnets"
  }

  assert {
    condition     = length(aws_route_table.private.route) == 0 && alltrue([for a in aws_route_table_association.private : a.route_table_id == aws_route_table.private.id])
    error_message = "private subnets have no route out (no NAT gateway, no internet gateway)"
  }

  assert {
    condition     = alltrue([for r in aws_route_table.public.route : r.gateway_id == aws_internet_gateway.main.id && r.nat_gateway_id == null])
    error_message = "public subnets route through the internet gateway, not a NAT gateway"
  }
}

# Teardown must leave nothing that bills or blocks a rerun: no deletion protection, no final
# snapshots or backups, no recovery window, repositories and namespaces deleted with their content.
# A mocked provider does not fill in schema defaults, so an unset argument is null here (and then
# takes the provider default: no deletion protection, no skip_destroy, automated backups deleted).
run "destroyable" {
  command = plan

  assert {
    condition = (
      !aws_db_instance.postgres.deletion_protection
      && aws_db_instance.postgres.skip_final_snapshot
      && aws_db_instance.postgres.final_snapshot_identifier == null
      && aws_db_instance.postgres.backup_retention_period == 0
      && aws_db_instance.postgres.delete_automated_backups != false
    )
    error_message = "RDS: no deletion protection, no final snapshot, no backups"
  }

  assert {
    condition = (
      aws_elasticache_replication_group.valkey.snapshot_retention_limit == 0
      && aws_elasticache_replication_group.valkey.final_snapshot_identifier == null
    )
    error_message = "ElastiCache: no snapshots, no final snapshot"
  }

  assert {
    condition     = aws_secretsmanager_secret.rabbitmq.recovery_window_in_days == 0
    error_message = "the broker secret is deleted at once on destroy"
  }

  assert {
    condition     = aws_secretsmanager_secret.db_app.recovery_window_in_days == 0
    error_message = "the af_app secret is deleted at once on destroy"
  }

  assert {
    condition     = aws_lb.api.enable_deletion_protection != true
    error_message = "load balancer without deletion protection"
  }

  assert {
    condition     = aws_cloudwatch_log_group.ecs.skip_destroy != true && aws_cloudwatch_log_group.ecs.retention_in_days == 1
    error_message = "the log group is deleted on destroy and keeps one day"
  }

  assert {
    condition = (
      alltrue([for s in aws_service_discovery_service.role : s.force_destroy])
      && alltrue([for s in aws_ecs_service.role : s.force_delete])
    )
    error_message = "Cloud Map services and ECS services are deleted without manual draining"
  }
}

# Sizes match the plan: one small node each, single-AZ, no provisioned IOPS.
run "cost_sanity" {
  command = plan

  assert {
    condition = (
      aws_mq_broker.rabbitmq.host_instance_type == "mq.m7g.medium"
      && aws_mq_broker.rabbitmq.deployment_mode == "SINGLE_INSTANCE"
    )
    error_message = "Amazon MQ: one mq.m7g.medium"
  }

  assert {
    condition = (
      aws_db_instance.postgres.instance_class == "db.t4g.medium"
      && !aws_db_instance.postgres.multi_az
      && aws_db_instance.postgres.storage_type == "gp3"
      && aws_db_instance.postgres.allocated_storage == 20
      && aws_db_instance.postgres.max_allocated_storage == null
      && aws_db_instance.postgres.performance_insights_enabled != true
      && coalesce(aws_db_instance.postgres.monitoring_interval, 0) == 0
      && coalesce(aws_db_instance.postgres.iops, 0) == 0
    )
    error_message = "RDS: db.t4g.medium, single-AZ, 20 GB gp3 at baseline IOPS, no storage autoscaling or extra monitoring"
  }

  assert {
    condition = (
      aws_elasticache_replication_group.valkey.node_type == "cache.t4g.micro"
      && aws_elasticache_replication_group.valkey.num_cache_clusters == 1
      && !aws_elasticache_replication_group.valkey.multi_az_enabled
      && !aws_elasticache_replication_group.valkey.automatic_failover_enabled
    )
    error_message = "Valkey: one cache.t4g.micro node, no replica"
  }

  assert {
    condition     = sum([for s in aws_ecs_service.role : s.desired_count]) == 14
    error_message = "14 Fargate tasks"
  }

  assert {
    condition     = aws_ecs_cluster.main.setting == toset([{ name = "containerInsights", value = "disabled" }])
    error_message = "no Container Insights"
  }
}
