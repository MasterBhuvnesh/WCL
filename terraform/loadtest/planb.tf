# Plan B (docs/SCALE_ROUTED_MULTI_SERVER.md): one API server per building.
# Off by default. Enable with, e.g.:
#   terraform apply -var 'buildings={A=1,B=1,C=1}'
# Each building gets its own EC2 (2 API containers), target group, and a
# listener rule on the X-WCL-Building header (the load-test routing variant;
# production would match the building's source IP instead). Requests without
# the header still go to the Plan A server, which plays the standby.

variable "buildings" {
  description = "Building name => 1 to create its server. Empty map = Plan B off."
  type        = map(number)
  default     = {}
}

variable "building_instance_type" {
  type    = string
  default = "c7i.large"
}

locals {
  building_containers = 2
  building_ports = {
    for pair in setproduct(keys(var.buildings), range(4001, 4001 + local.building_containers)) :
    "${pair[0]}-${pair[1]}" => { building = pair[0], port = pair[1] }
  }
}

resource "aws_instance" "building" {
  for_each               = var.buildings
  ami                    = data.aws_ssm_parameter.ubuntu_2404.value
  instance_type          = var.building_instance_type
  subnet_id              = data.aws_subnet.primary.id
  vpc_security_group_ids = [aws_security_group.api.id]
  iam_instance_profile   = aws_iam_instance_profile.ec2.name
  monitoring             = true
  user_data = templatefile("${path.module}/api-user-data.sh.tftpl", {
    region     = var.region
    registry   = split("/", aws_ecr_repository.api.repository_url)[0]
    image      = local.image
    containers = local.building_containers
    env        = local.api_env
  })
  root_block_device {
    volume_size = 20
    volume_type = "gp3"
  }
  tags = { Name = "wcl-loadtest-api-${each.key}" }
}

resource "aws_lb_target_group" "building" {
  for_each = var.buildings
  name     = "wcl-loadtest-${lower(each.key)}"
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

resource "aws_lb_target_group_attachment" "building" {
  for_each         = local.building_ports
  target_group_arn = aws_lb_target_group.building[each.value.building].arn
  target_id        = aws_instance.building[each.value.building].id
  port             = each.value.port
}

resource "aws_lb_listener_rule" "building" {
  for_each     = var.buildings
  listener_arn = aws_lb_listener.http.arn
  priority     = 1 + index(sort(keys(var.buildings)), each.key)
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.building[each.key].arn
  }
  condition {
    http_header {
      http_header_name = "X-WCL-Building"
      values           = [each.key]
    }
  }
}

output "building_instance_ids" {
  value = { for k, v in aws_instance.building : k => v.id }
}
