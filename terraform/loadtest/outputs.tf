output "alb_url" {
  value = "http://${aws_lb.api.dns_name}"
}

output "api_instance_id" {
  value = aws_instance.api.id
}

output "loadgen_instance_ids" {
  value = aws_instance.loadgen[*].id
}

output "ecr_repository_url" {
  value = aws_ecr_repository.api.repository_url
}

output "image" {
  value = local.image
}

output "results_bucket" {
  value = aws_s3_bucket.results.bucket
}

output "rds_identifier" {
  value = aws_db_instance.postgres.identifier
}

output "redis_group_id" {
  value = aws_elasticache_replication_group.redis.id
}

output "alb_arn_suffix" {
  value = aws_lb.api.arn_suffix
}

output "target_group_arn_suffix" {
  value = aws_lb_target_group.api.arn_suffix
}
