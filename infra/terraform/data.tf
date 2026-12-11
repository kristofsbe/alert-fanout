# Data stores, all in the private subnets, single node, no backups: built for one run, then destroyed.

# PostgreSQL 18 on RDS. The master password is generated and kept by RDS in Secrets Manager
# (manage_master_user_password); Terraform never sees it. PostGIS is created by the migration.
# That owner login is for the migration and the benchmark seed only. The runtime services log in
# as `af_app`, whose password comes from random_password and a second secret; the migration sets
# it (AF_APP_PASSWORD).

resource "random_password" "db_app" {
  length  = 32
  special = false
}

resource "aws_secretsmanager_secret" "db_app" {
  name_prefix             = "alert-fanout/db-app-"
  description             = "PostgreSQL af_app login for the alert-fanout runtime services"
  recovery_window_in_days = 0 # delete at once on destroy, so a rerun is not blocked
}

resource "aws_secretsmanager_secret_version" "db_app" {
  secret_id = aws_secretsmanager_secret.db_app.id
  secret_string = jsonencode({
    username = "af_app"
    password = random_password.db_app.result
  })
}

resource "aws_db_subnet_group" "postgres" {
  name_prefix = "alert-fanout-"
  subnet_ids  = aws_subnet.private[*].id
}

resource "aws_db_parameter_group" "postgres" {
  name_prefix = "alert-fanout-pg18-"
  family      = "postgres18"
  description = "alert-fanout recording run"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }

  # Query statistics for the benchmark write-up (spatial query plan, hot statements).
  parameter {
    name         = "shared_preload_libraries"
    value        = "pg_stat_statements"
    apply_method = "pending-reboot"
  }

  parameter {
    name  = "track_io_timing"
    value = "1"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "postgres" {
  identifier_prefix = "alert-fanout-"

  engine                     = "postgres"
  engine_version             = var.postgres_engine_version
  auto_minor_version_upgrade = false
  instance_class             = var.postgres_instance_class
  parameter_group_name       = aws_db_parameter_group.postgres.name

  allocated_storage = var.postgres_allocated_storage_gb
  storage_type      = "gp3"
  storage_encrypted = true

  db_name                     = "alert_fanout"
  username                    = "af_owner"
  manage_master_user_password = true

  db_subnet_group_name   = aws_db_subnet_group.postgres.name
  vpc_security_group_ids = [aws_security_group.postgres.id]
  publicly_accessible    = false
  multi_az               = false

  backup_retention_period = 0
  deletion_protection     = false
  skip_final_snapshot     = true
  apply_immediately       = true
}

# RabbitMQ 4.3 on Amazon MQ. The broker user's password comes from random_password and is stored
# in a Secrets Manager secret; tasks read it from there. It is in the local state file (gitignored)
# and nowhere else: not in variables, outputs or task definitions.

resource "random_password" "rabbitmq" {
  length = 32
  # Amazon MQ forbids commas, colons and equals signs in RabbitMQ passwords; letters and digits only.
  special = false
}

resource "aws_secretsmanager_secret" "rabbitmq" {
  name_prefix             = "alert-fanout/rabbitmq-"
  description             = "Amazon MQ RabbitMQ broker user for the alert-fanout recording run"
  recovery_window_in_days = 0 # delete at once on destroy, so a rerun is not blocked
}

resource "aws_secretsmanager_secret_version" "rabbitmq" {
  secret_id = aws_secretsmanager_secret.rabbitmq.id
  secret_string = jsonencode({
    username = local.rabbitmq_username
    password = random_password.rabbitmq.result
  })
}

locals {
  rabbitmq_username = "alert_fanout"
}

resource "aws_mq_broker" "rabbitmq" {
  broker_name = "alert-fanout"

  engine_type                = "RabbitMQ"
  engine_version             = var.rabbitmq_engine_version
  auto_minor_version_upgrade = true # required for RabbitMQ 3.13 and later (major.minor versions)
  host_instance_type         = var.rabbitmq_instance_type
  deployment_mode            = "SINGLE_INSTANCE"

  publicly_accessible = false
  subnet_ids          = [aws_subnet.private[0].id]
  security_groups     = [aws_security_group.rabbitmq.id]
  apply_immediately   = true

  encryption_options {
    use_aws_owned_key = true
  }

  user {
    username = local.rabbitmq_username
    password = random_password.rabbitmq.result
  }
}

# Valkey 9.1 on ElastiCache: a node-based replication group with one node (no replica, no failover).
# Node-based rather than Serverless: the cheapest node costs about the same per hour as the
# Serverless minimum, its price does not depend on the benchmark's request volume, and it pins the
# engine minor version. In-transit encryption on, so clients connect with TLS (rediss://).

resource "aws_elasticache_subnet_group" "valkey" {
  name       = "alert-fanout"
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_elasticache_replication_group" "valkey" {
  replication_group_id = "alert-fanout"
  description          = "alert-fanout provider rate limits"

  engine             = "valkey"
  engine_version     = var.valkey_engine_version
  node_type          = var.valkey_node_type
  num_cache_clusters = 1
  port               = 6379

  automatic_failover_enabled = false
  multi_az_enabled           = false

  subnet_group_name  = aws_elasticache_subnet_group.valkey.name
  security_group_ids = [aws_security_group.valkey.id]

  at_rest_encryption_enabled = true
  transit_encryption_enabled = true

  snapshot_retention_limit = 0
  apply_immediately        = true
}
