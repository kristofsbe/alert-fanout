variable "region" {
  description = "AWS region for the whole recording environment."
  type        = string
  default     = "eu-west-1"
}

variable "operator_cidr" {
  description = "CIDR allowed to reach the load balancer: the operator's own address, e.g. 203.0.113.7/32 (/24 or narrower). No default on purpose."
  type        = string

  # A /24 or longer, written canonically: "1.2.3.4/0" or "10.0.0.0/8" would open the load balancer
  # to far more than the operator.
  validation {
    condition = (
      can(cidrnetmask(var.operator_cidr))
      && try(cidrsubnet(var.operator_cidr, 0, 0) == var.operator_cidr, false)
      && try(tonumber(split("/", var.operator_cidr)[1]) >= 24, false)
    )
    error_message = "operator_cidr must be a canonical IPv4 CIDR with a prefix of /24 or longer, e.g. 203.0.113.7/32."
  }
}

variable "image_tag" {
  description = "Tag of the alert-fanout image in the ECR repository (one image; the role is chosen by the command)."
  type        = string
}

variable "vpc_cidr" {
  description = "VPC CIDR. Public subnets take the first two /24s, private subnets the next two."
  type        = string
  default     = "10.42.0.0/16"
}

variable "cpu_architecture" {
  description = "Fargate CPU architecture of the image: X86_64 or ARM64."
  type        = string
  default     = "X86_64"

  validation {
    condition     = contains(["X86_64", "ARM64"], var.cpu_architecture)
    error_message = "cpu_architecture must be X86_64 or ARM64."
  }
}

variable "container_port" {
  description = "Port every HTTP role (api, fake providers) listens on, passed as PORT."
  type        = number
  default     = 3000
}

variable "owner_roles" {
  description = "Roles that log in to PostgreSQL as the owner (migration, benchmark seed). Every other role except the fake providers logs in as af_app."
  type        = list(string)
  default     = ["migrate", "bench"]
}

variable "services" {
  description = "One ECS service per role, all from the same image. command overrides the image command."
  type = map(object({
    command       = list(string)
    desired_count = number
    cpu           = number
    memory        = number
    environment   = optional(map(string), {})
  }))
  default = {
    "api"          = { command = ["node", "app/api/main.ts"], desired_count = 1, cpu = 512, memory = 1024 }
    "fanout"       = { command = ["node", "app/fanout/main.ts"], desired_count = 1, cpu = 512, memory = 1024 }
    "dispatcher"   = { command = ["node", "app/dispatcher/main.ts"], desired_count = 1, cpu = 256, memory = 512 }
    "worker-sms"   = { command = ["node", "app/worker/main.ts"], desired_count = 2, cpu = 256, memory = 512, environment = { CHANNEL = "sms", PROVIDER_MODE = "keyed" } }
    "worker-email" = { command = ["node", "app/worker/main.ts"], desired_count = 2, cpu = 256, memory = 512, environment = { CHANNEL = "email", PROVIDER_MODE = "unkeyed" } }
    "worker-push"  = { command = ["node", "app/worker/main.ts"], desired_count = 2, cpu = 256, memory = 512, environment = { CHANNEL = "push", PROVIDER_MODE = "keyed" } }
    "receipts"     = { command = ["node", "app/receipts/main.ts"], desired_count = 1, cpu = 256, memory = 512 }
    "reaper"       = { command = ["node", "app/reaper/main.ts"], desired_count = 1, cpu = 256, memory = 512 }
    "fake-sms"     = { command = ["node", "app/fake-provider/main.ts"], desired_count = 1, cpu = 256, memory = 512, environment = { CHANNEL = "sms", MODE = "keyed" } }
    "fake-email"   = { command = ["node", "app/fake-provider/main.ts"], desired_count = 1, cpu = 256, memory = 512, environment = { CHANNEL = "email", MODE = "unkeyed" } }
    "fake-push"    = { command = ["node", "app/fake-provider/main.ts"], desired_count = 1, cpu = 256, memory = 512, environment = { CHANNEL = "push", MODE = "keyed" } }
  }

  validation {
    condition     = contains(keys(var.services), "api")
    error_message = "services must contain an api entry (the load balancer targets it)."
  }

  validation {
    condition = alltrue(flatten([
      for svc in values(var.services) : [
        for name in keys(svc.environment) :
        length(regexall("(?i)(password|passwd|secret|token|credential|username|api_?key|private_?key)", name)) == 0
      ]
    ]))
    error_message = "services[*].environment must not carry credentials: its values are plain text in the task definition."
  }
}

variable "extra_environment" {
  description = "Extra plain (non-secret) environment variables for every task, e.g. provider quotas or the fake-provider mode."
  type        = map(string)
  default     = {}

  # These values are plain text in every task definition. Credentials go through Secrets Manager
  # (the task definition's `secrets`), never here.
  validation {
    condition = alltrue([
      for name in keys(var.extra_environment) :
      length(regexall("(?i)(password|passwd|secret|token|credential|username|api_?key|private_?key)", name)) == 0
    ])
    error_message = "extra_environment must not carry credentials: its values are plain text in the task definition."
  }
}

variable "log_retention_days" {
  description = "CloudWatch log retention."
  type        = number
  default     = 1
}

# PostgreSQL (RDS)

variable "postgres_engine_version" {
  description = "RDS PostgreSQL engine version (latest 18.x minor RDS offers; check before the run)."
  type        = string
  default     = "18.7"
}

variable "postgres_instance_class" {
  description = "RDS instance class."
  type        = string
  default     = "db.t4g.medium"
}

variable "postgres_allocated_storage_gb" {
  description = "gp3 storage in GB (20 is the gp3 minimum)."
  type        = number
  default     = 20
}

# RabbitMQ (Amazon MQ)

variable "rabbitmq_engine_version" {
  description = "Amazon MQ for RabbitMQ engine version (major.minor; Amazon MQ applies patch versions itself)."
  type        = string
  default     = "4.3"
}

variable "rabbitmq_instance_type" {
  description = "Amazon MQ host instance type. RabbitMQ 4.x needs an m7g type."
  type        = string
  default     = "mq.m7g.medium"
}

# Valkey (ElastiCache)

variable "valkey_engine_version" {
  description = "ElastiCache for Valkey engine version."
  type        = string
  default     = "9.1"
}

variable "valkey_node_type" {
  description = "ElastiCache node type (one node, no replica)."
  type        = string
  default     = "cache.t4g.micro"
}
