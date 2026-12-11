# One image, one ECS Fargate service per role. Tasks run in the public subnets with a public IP
# (image pulls without a NAT gateway); the tasks security group admits only the load balancer and
# other tasks.

resource "aws_ecr_repository" "app" {
  name                 = "alert-fanout"
  image_tag_mutability = "MUTABLE"
  force_delete         = true # teardown deletes pushed images too
}

resource "aws_ecs_cluster" "main" {
  name = "alert-fanout"

  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}

resource "aws_cloudwatch_log_group" "ecs" {
  name              = "/ecs/alert-fanout"
  retention_in_days = var.log_retention_days
}

# Service discovery: workers reach the fake providers, and the fake providers post receipts to
# the api, by name inside the VPC (<role>.alert-fanout.internal).

resource "aws_service_discovery_private_dns_namespace" "main" {
  name = "alert-fanout.internal"
  vpc  = aws_vpc.main.id
}

locals {
  discoverable_roles = toset([for role in ["api", "fake-sms", "fake-email", "fake-push"] : role if contains(keys(var.services), role)])
  http_roles         = local.discoverable_roles
  internal_domain    = aws_service_discovery_private_dns_namespace.main.name
  internal_url       = { for role in local.discoverable_roles : role => "http://${role}.${local.internal_domain}:${var.container_port}" }
}

resource "aws_service_discovery_service" "role" {
  for_each = local.discoverable_roles

  name          = each.key
  force_destroy = true

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.main.id
    routing_policy = "MULTIVALUE"

    dns_records {
      type = "A"
      ttl  = 10
    }
  }
}

# IAM. The execution role (used by ECS to start a task) pulls the image, writes logs and reads the
# credential secrets. The task role (used by the app) has no permissions: the app calls no AWS
# API; it gets its credentials as environment variables injected from Secrets Manager.

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name_prefix        = "alert-fanout-exec-"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

data "aws_iam_policy_document" "execution" {
  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"] # this action has no resource-level scope
  }

  statement {
    sid = "EcrPull"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlForLayer",
    ]
    resources = [aws_ecr_repository.app.arn]
  }

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.ecs.arn}:log-stream:*"]
  }

  statement {
    sid     = "Secrets"
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      aws_db_instance.postgres.master_user_secret[0].secret_arn,
      aws_secretsmanager_secret.db_app.arn,
      aws_secretsmanager_secret.rabbitmq.arn,
    ]
  }
}

resource "aws_iam_role_policy" "execution" {
  name   = "start-task"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution.json
}

resource "aws_iam_role" "task" {
  name_prefix        = "alert-fanout-task-"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

# Task definitions. Connection settings are plain environment variables; credentials are `secrets`
# (Secrets Manager ARN + JSON key), resolved by ECS at task start and never stored in the task
# definition. Which login a role gets:
#   owner_roles (migrate, bench)  the RDS owner login; plus AF_APP_PASSWORD, which the migration
#                                 sets as the af_app password
#   fake-*                        none: the fake providers use no database and no broker
#   every other role              af_app, plus the broker user

locals {
  rds_secret_arn    = aws_db_instance.postgres.master_user_secret[0].secret_arn
  db_app_secret_arn = aws_secretsmanager_secret.db_app.arn
  mq_secret_arn     = aws_secretsmanager_secret.rabbitmq.arn

  common_environment = merge(
    {
      PORT              = tostring(var.container_port)
      PGHOST            = aws_db_instance.postgres.address
      PGPORT            = tostring(aws_db_instance.postgres.port)
      PGDATABASE        = aws_db_instance.postgres.db_name
      PGSSLMODE         = "require"
      RABBITMQ_ENDPOINT = aws_mq_broker.rabbitmq.instances[0].endpoints[0] # amqps://…:5671
      VALKEY_URL        = "rediss://${aws_elasticache_replication_group.valkey.primary_endpoint_address}:6379"
      API_INTERNAL_URL  = lookup(local.internal_url, "api", "")
      FAKE_SMS_URL      = lookup(local.internal_url, "fake-sms", "")
      FAKE_EMAIL_URL    = lookup(local.internal_url, "fake-email", "")
      FAKE_PUSH_URL     = lookup(local.internal_url, "fake-push", "")
    },
    var.extra_environment,
  )

  broker_secrets = [
    { name = "RABBITMQ_USERNAME", valueFrom = "${local.mq_secret_arn}:username::" },
    { name = "RABBITMQ_PASSWORD", valueFrom = "${local.mq_secret_arn}:password::" },
  ]
  owner_secrets = concat([
    { name = "PGUSER", valueFrom = "${local.rds_secret_arn}:username::" },
    { name = "PGPASSWORD", valueFrom = "${local.rds_secret_arn}:password::" },
    { name = "AF_APP_PASSWORD", valueFrom = "${local.db_app_secret_arn}:password::" },
  ], local.broker_secrets)
  app_secrets = concat([
    { name = "PGUSER", valueFrom = "${local.db_app_secret_arn}:username::" },
    { name = "PGPASSWORD", valueFrom = "${local.db_app_secret_arn}:password::" },
  ], local.broker_secrets)

  role_secrets = {
    for role in keys(var.services) : role => (
      contains(var.owner_roles, role) ? local.owner_secrets :
      startswith(role, "fake-") ? [] :
      local.app_secrets
    )
  }
}

resource "aws_ecs_task_definition" "role" {
  for_each = var.services

  family                   = "alert-fanout-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(each.value.cpu)
  memory                   = tostring(each.value.memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([
    {
      name      = each.key
      image     = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
      essential = true
      command   = each.value.command
      environment = [
        for name, value in merge(local.common_environment, each.value.environment, { ROLE = each.key }) : { name = name, value = value }
      ]
      secrets = local.role_secrets[each.key]
      portMappings = contains(local.http_roles, each.key) ? [
        { containerPort = var.container_port, protocol = "tcp" }
      ] : []
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.ecs.name
          awslogs-region        = var.region
          awslogs-stream-prefix = each.key
        }
      }
    }
  ])
}

resource "aws_ecs_service" "role" {
  for_each = var.services

  name            = each.key
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.role[each.key].arn
  desired_count   = each.value.desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = true # image pulls and AWS APIs through the internet gateway, no NAT
  }

  dynamic "load_balancer" {
    for_each = each.key == "api" ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.api.arn
      container_name   = each.key
      container_port   = var.container_port
    }
  }

  dynamic "service_registries" {
    for_each = contains(local.discoverable_roles, each.key) ? [1] : []
    content {
      registry_arn = aws_service_discovery_service.role[each.key].arn
    }
  }

  health_check_grace_period_seconds = each.key == "api" ? 30 : null

  propagate_tags          = "SERVICE" # tasks carry the project tags too
  enable_ecs_managed_tags = true
  force_delete            = true # destroy without scaling to zero first
  wait_for_steady_state   = false

  depends_on = [aws_lb_listener.http, aws_iam_role_policy.execution]
}
