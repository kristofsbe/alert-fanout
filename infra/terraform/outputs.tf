# No secret values here. Credentials stay in Secrets Manager.

output "alb_dns_name" {
  description = "Load balancer DNS name (http://<name>/ reaches the api)."
  value       = aws_lb.api.dns_name
}

output "ecr_repository_url" {
  description = "Push the image here, tagged with image_tag."
  value       = aws_ecr_repository.app.repository_url
}

output "ecs_cluster_name" {
  description = "ECS cluster with one service per role."
  value       = aws_ecs_cluster.main.name
}

output "task_subnet_ids" {
  description = "Public subnets for one-off tasks (aws ecs run-task), e.g. a migration or the benchmark driver."
  value       = aws_subnet.public[*].id
}

output "task_security_group_id" {
  description = "Security group for one-off tasks."
  value       = aws_security_group.tasks.id
}
