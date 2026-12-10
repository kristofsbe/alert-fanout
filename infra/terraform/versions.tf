# Recording environment for the AWS benchmark run (about two hours, then destroyed).
# Local state only: no backend block. State files are gitignored (they hold the broker password).
terraform {
  required_version = "= 1.17.3"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.9.0"
    }
  }
}

provider "aws" {
  region = var.region

  # Every resource Terraform creates carries these tags, so a tag-based leftover check finds them.
  default_tags {
    tags = {
      project = "alert-fanout"
      purpose = "recording"
    }
  }
}
