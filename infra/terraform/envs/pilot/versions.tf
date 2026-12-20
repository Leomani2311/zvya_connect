terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  # Bucket comes from backend.hcl (copy backend.hcl.example):  terraform init -backend-config=backend.hcl
  # Locking: S3 conditional writes (use_lockfile), no DynamoDB table.
  backend "s3" {
    key          = "zyva/pilot/terraform.tfstate"
    region       = "ap-south-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = {
      Project     = "zyva-connect"
      Environment = var.environment
      Customer    = var.customer
      ManagedBy   = "terraform"
    }
  }
}

# CloudFront certificates must be in us-east-1.
provider "aws" {
  alias               = "us_east_1"
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = {
      Project     = "zyva-connect"
      Environment = var.environment
      Customer    = var.customer
      ManagedBy   = "terraform"
    }
  }
}
