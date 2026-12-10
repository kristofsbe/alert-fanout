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
    condition = alltrue([
      for td in aws_ecs_task_definition.role :
      toset([for s in jsondecode(td.container_definitions)[0].secrets : s.name]) == toset(["PGUSER", "PGPASSWORD", "RABBITMQ_USERNAME", "RABBITMQ_PASSWORD"])
    ])
    error_message = "database and broker credentials come from Secrets Manager"
  }
}

run "operator_cidr_must_not_be_open" {
  command = plan

  variables {
    operator_cidr = "0.0.0.0/0"
  }

  expect_failures = [var.operator_cidr]
}
