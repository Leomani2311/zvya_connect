# PostgreSQL on RDS: private, encrypted, single-AZ, with automated backups (point-in-time restore),
# deletion protection and a final snapshot. Never publicly accessible.
#
# The master password is created and kept by RDS in Secrets Manager (`manage_master_user_password`),
# so it is not in Terraform state. The application never uses the master user: the owner, runtime and
# system roles are created by packages/database/sql/roles.sql, run by the `db-setup` ECS task
# (docs/TERRAFORM.md, "First run"). Terraform cannot create them itself without a network path into
# the private subnets.

resource "aws_db_subnet_group" "this" {
  name        = var.name
  description = "Private subnets for ${var.name} (two AZs are required even for single-AZ)"
  subnet_ids  = var.subnet_ids
}

resource "aws_security_group" "this" {
  name        = "${var.name}-db"
  description = "PostgreSQL: ingress only from the ECS host (rule added by the compute module)"
  vpc_id      = var.vpc_id
  tags        = { Name = "${var.name}-db" }
}

resource "aws_db_parameter_group" "this" {
  name_prefix = "${var.name}-${var.parameter_group_family}-"
  family      = var.parameter_group_family
  description = "Zyva Connect settings"

  # TLS only. RDS defaults this to 1 from PostgreSQL 15; set it explicitly so it cannot drift.
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  # Log statements slower than 1 s (statement text only; bind values are not logged).
  parameter {
    name  = "log_min_duration_statement"
    value = "1000"
  }
  parameter {
    name  = "log_lock_waits"
    value = "1"
  }
  # A session left "idle in transaction" holds locks; end it after 5 minutes.
  parameter {
    name  = "idle_in_transaction_session_timeout"
    value = "300000"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "this" {
  identifier     = var.name
  engine         = "postgres"
  engine_version = var.engine_version
  instance_class = var.instance_class

  allocated_storage     = var.allocated_storage_gb
  max_allocated_storage = var.max_allocated_storage_gb
  storage_type          = "gp3"
  storage_encrypted     = true

  db_name                     = var.database_name
  username                    = var.master_username
  manage_master_user_password = true

  db_subnet_group_name   = aws_db_subnet_group.this.name
  vpc_security_group_ids = [aws_security_group.this.id]
  publicly_accessible    = false
  multi_az               = false
  parameter_group_name   = aws_db_parameter_group.this.name
  ca_cert_identifier     = "rds-ca-rsa2048-g1"

  backup_retention_period   = var.backup_retention_days
  backup_window             = var.backup_window
  maintenance_window        = var.maintenance_window
  copy_tags_to_snapshot     = true
  delete_automated_backups  = false
  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "${var.name}-final"

  auto_minor_version_upgrade      = true
  allow_major_version_upgrade     = false
  apply_immediately               = false
  enabled_cloudwatch_logs_exports = ["postgresql", "upgrade"]
  performance_insights_enabled    = var.performance_insights

  lifecycle {
    prevent_destroy = true
  }
}
