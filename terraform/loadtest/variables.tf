variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "profile" {
  description = "AWS CLI profile to deploy with."
  type        = string
  default     = "wcladmin"
}

variable "api_instance_type" {
  type    = string
  default = "c7i.2xlarge"
}

variable "api_containers" {
  description = "API containers on the host, one Bun process (one CPU) each, ports 4001.."
  type        = number
  default     = 6
}

variable "db_instance_class" {
  type    = string
  default = "db.m7g.large"
}

variable "db_multi_az" {
  type    = bool
  default = true
}

variable "redis_node_type" {
  type    = string
  default = "cache.m7g.large"
}

variable "loadgen_count" {
  type    = number
  default = 3
}

variable "loadgen_instance_type" {
  type    = string
  default = "c7i.2xlarge"
}

variable "image_tag" {
  type    = string
  default = "fixed"
}

variable "clock_multiplier" {
  description = "6 makes the 60-minute exam last 10 minutes; 1 for the full-length run."
  type        = number
  default     = 6
}
