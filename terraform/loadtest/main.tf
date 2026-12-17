# Throwaway load-test stack for docs/SCALE_SINGLE_SERVER.md (Plan A).
#
# Separate state from ../ (production). Nothing here touches DNS, ACM or the
# production resources. The ALB is internal: only the load generators reach it.
# Destroy with `terraform destroy` when the runs are done.

terraform {
  required_version = ">= 1.5"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
}

provider "aws" {
  region  = var.region
  profile = var.profile
  default_tags { tags = local.tags }
}

locals {
  tags      = { Project = "WCL", Purpose = "loadtest", ManagedBy = "Terraform" }
  api_ports = range(4001, 4001 + var.api_containers)
  image     = "${aws_ecr_repository.api.repository_url}:${var.image_tag}"
  api_env = join("\n", [
    "NODE_ENV=production",
    "PORT=4000",
    "DATABASE_URL=postgres://postgres:${random_password.db.result}@${aws_db_instance.postgres.address}:5432/wcl?sslmode=require",
    "REDIS_URL=redis://${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379",
    "JWT_SECRET=${random_password.jwt.result}",
    "ADMIN_PASSWORD=${random_password.admin.result}",
    "PARTICIPANT_PASSWORD=wclrbu2026",
    "DB_POOL_MAX=10",
    "TRUST_PROXY_HOPS=1",
    "LOG_LEVEL=info",
    "CLOCK_MULTIPLIER=${var.clock_multiplier}",
  ])
}

data "aws_caller_identity" "me" {}

data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
}

data "aws_subnet" "primary" {
  vpc_id            = data.aws_vpc.default.id
  availability_zone = "${var.region}a"
  default_for_az    = true
}

data "aws_ssm_parameter" "ubuntu_2404" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

resource "random_password" "db" {
  length  = 32
  special = false
}

resource "random_password" "jwt" {
  length  = 48
  special = false
}

resource "random_password" "admin" {
  length  = 24
  special = false
}

# --- Image registry and results bucket --------------------------------------

resource "aws_ecr_repository" "api" {
  name         = "wcl-loadtest-api"
  force_delete = true
}

resource "aws_s3_bucket" "results" {
  bucket        = "wcl-loadtest-${data.aws_caller_identity.me.account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "results" {
  bucket                  = aws_s3_bucket.results.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# --- Instance role: SSM (commands, no SSH), ECR pull, results bucket ---------

resource "aws_iam_role" "ec2" {
  name = "wcl-loadtest-ec2"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy_attachment" "ecr" {
  role       = aws_iam_role.ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly"
}

resource "aws_iam_role_policy" "results" {
  role = aws_iam_role.ec2.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"]
      Resource = [aws_s3_bucket.results.arn, "${aws_s3_bucket.results.arn}/*"]
    }]
  })
}

resource "aws_iam_instance_profile" "ec2" {
  name = "wcl-loadtest-ec2"
  role = aws_iam_role.ec2.name
}

# --- Security groups ------------------------------------------------------------

resource "aws_security_group" "loadgen" {
  name   = "wcl-loadtest-loadgen"
  vpc_id = data.aws_vpc.default.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "alb" {
  name   = "wcl-loadtest-alb"
  vpc_id = data.aws_vpc.default.id
  ingress {
    from_port       = 80
    to_port         = 80
    protocol        = "tcp"
    security_groups = [aws_security_group.loadgen.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "api" {
  name   = "wcl-loadtest-api"
  vpc_id = data.aws_vpc.default.id
  ingress {
    from_port       = 4001
    to_port         = 4000 + var.api_containers
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "data" {
  name   = "wcl-loadtest-data"
  vpc_id = data.aws_vpc.default.id
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id]
  }
  ingress {
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# --- Data tier (Plan A spec) -------------------------------------------------------

resource "aws_db_instance" "postgres" {
  identifier                   = "wcl-loadtest-db"
  engine                       = "postgres"
  engine_version               = "18"
  instance_class               = var.db_instance_class
  allocated_storage            = 50
  storage_type                 = "gp3"
  multi_az                     = var.db_multi_az
  db_name                      = "wcl"
  username                     = "postgres"
  password                     = random_password.db.result
  vpc_security_group_ids       = [aws_security_group.data.id]
  publicly_accessible          = false
  performance_insights_enabled = true
  backup_retention_period      = 0
  skip_final_snapshot          = true
  apply_immediately            = true
}

resource "aws_elasticache_subnet_group" "redis" {
  name       = "wcl-loadtest-redis"
  subnet_ids = data.aws_subnets.default.ids
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id       = "wcl-loadtest-redis"
  description                = "WCL load test: sessions, rate limits, pub/sub"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = var.redis_node_type
  num_cache_clusters         = 2
  automatic_failover_enabled = true
  multi_az_enabled           = true
  subnet_group_name          = aws_elasticache_subnet_group.redis.name
  security_group_ids         = [aws_security_group.data.id]
  port                       = 6379
  apply_immediately          = true
}

# --- API host -------------------------------------------------------------------

resource "aws_instance" "api" {
  ami                    = data.aws_ssm_parameter.ubuntu_2404.value
  instance_type          = var.api_instance_type
  subnet_id              = data.aws_subnet.primary.id
  vpc_security_group_ids = [aws_security_group.api.id]
  iam_instance_profile   = aws_iam_instance_profile.ec2.name
  monitoring             = true
  user_data = templatefile("${path.module}/api-user-data.sh.tftpl", {
    region     = var.region
    registry   = split("/", aws_ecr_repository.api.repository_url)[0]
    image      = local.image
    containers = var.api_containers
    env        = local.api_env
  })
  root_block_device {
    volume_size = 30
    volume_type = "gp3"
  }
  tags = { Name = "wcl-loadtest-api" }
}

# --- Load generators -------------------------------------------------------------

resource "aws_instance" "loadgen" {
  count                  = var.loadgen_count
  ami                    = data.aws_ssm_parameter.ubuntu_2404.value
  instance_type          = var.loadgen_instance_type
  subnet_id              = data.aws_subnet.primary.id
  vpc_security_group_ids = [aws_security_group.loadgen.id]
  iam_instance_profile   = aws_iam_instance_profile.ec2.name
  monitoring             = true
  user_data              = file("${path.module}/loadgen-user-data.sh")
  root_block_device {
    volume_size = 20
    volume_type = "gp3"
  }
  tags = { Name = "wcl-loadtest-loadgen-${count.index}" }
}

# --- Internal ALB --------------------------------------------------------------------

resource "aws_lb" "api" {
  name               = "wcl-loadtest"
  load_balancer_type = "application"
  internal           = true
  security_groups    = [aws_security_group.alb.id]
  subnets            = data.aws_subnets.default.ids
}

resource "aws_lb_target_group" "api" {
  name     = "wcl-loadtest-api"
  port     = 4001
  protocol = "HTTP"
  vpc_id   = data.aws_vpc.default.id
  health_check {
    path                = "/health"
    interval            = 10
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_target_group_attachment" "api" {
  for_each         = toset([for p in local.api_ports : tostring(p)])
  target_group_arn = aws_lb_target_group.api.arn
  target_id        = aws_instance.api.id
  port             = tonumber(each.key)
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.api.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}
