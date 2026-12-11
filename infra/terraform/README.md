<!-- draft: needs Gemini pass -->

# Recording infrastructure (AWS)

Terraform for the one AWS run: about two hours for the benchmark and the video, then destroyed. Nothing here runs permanently. Terraform 1.17.3, AWS provider 6.75.x, local state only (no remote backend; state files are gitignored because they hold the generated broker and `af_app` passwords).

Every resource carries the tags `project=alert-fanout` and `purpose=recording` (provider `default_tags`).

## Resources

| Area       | Resources                                                                                                                                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network    | VPC, internet gateway, 2 public subnets (ECS tasks with a public IP, ALB), 2 private subnets (RDS, Amazon MQ, ElastiCache) with no route out. No NAT gateway.                                                  |
| Security   | Security groups: ALB (HTTP from `operator_cidr` only), tasks (from the ALB and from other tasks on the app port), PostgreSQL, RabbitMQ and Valkey (each from the tasks group only).                            |
| Images     | ECR repository `alert-fanout` (one image; the role is chosen by the command), `force_delete` on.                                                                                                               |
| Compute    | ECS cluster (Fargate), one service and task definition per role: `api`, `fanout`, `dispatcher`, `worker-sms`, `worker-email`, `worker-push`, `receipts`, `reaper`, `fake-sms`, `fake-email`, `fake-push`.      |
| Discovery  | Cloud Map private DNS namespace `alert-fanout.internal`: `api`, `fake-sms`, `fake-email`, `fake-push` resolve as `<role>.alert-fanout.internal`.                                                               |
| Logs, IAM  | CloudWatch log group `/ecs/alert-fanout` (1 day retention). Execution role: pull from this repository, write to this log group, read the credential secrets. Task role: no permissions.                        |
| PostgreSQL | RDS PostgreSQL 18.7, `db.t4g.medium`, single-AZ, 20 GB gp3, private, no backups, master password managed by RDS in Secrets Manager. Parameter group: `rds.force_ssl`, `pg_stat_statements`, `track_io_timing`. |
| RabbitMQ   | Amazon MQ for RabbitMQ 4.3, `mq.m7g.medium`, single instance, private, AMQPS on 5671. Password from `random_password`, stored in a Secrets Manager secret.                                                     |
| Valkey     | ElastiCache for Valkey 9.1, node-based replication group with one `cache.t4g.micro` node, TLS in transit, encryption at rest, no snapshots.                                                                    |
| Entry      | Application Load Balancer, HTTP on port 80 to the `api` service, idle timeout 300 s for SSE.                                                                                                                   |

Outputs: ALB DNS name, ECR repository URL, ECS cluster name, task subnet ids and security group (for one-off `aws ecs run-task`). No secret values.

Choices:

- **Valkey node-based, not Serverless.** Serverless for Valkey bills stored data (minimum 100 MB) plus ECPUs; its cost depends on the benchmark's request volume and it does not pin a minor version. One `cache.t4g.micro` node has a fixed hourly price and runs exactly 9.1. A T-class node runs on CPU credits; the provider rate-limit buckets are a light load, but if `CPUCreditBalance` falls during a rehearsal, set `valkey_node_type` to an m-class node.
- **No AUTH on Valkey.** It is reachable only from the tasks security group, and the run uses synthetic data.
- **Credentials.** Tasks get `PGUSER`, `PGPASSWORD`, `RABBITMQ_USERNAME` and `RABBITMQ_PASSWORD` through the task definition's `secrets` (Secrets Manager ARN plus JSON key). ECS resolves them at task start; the task definition holds only the ARN. The runtime services log in to PostgreSQL as `af_app` (password from `random_password`, in its own secret). Only the roles in `owner_roles` (`migrate`, `bench`) get the RDS owner login, plus `AF_APP_PASSWORD`, which the migration sets as the `af_app` password. The fake providers get no credentials.
- **T-class RDS.** RDS runs T instances in unlimited mode: a sustained CPU burst costs extra CPU credits rather than slowing the run. For the measured run, `postgres_instance_class` can be raised (for example to an m7g class).

Environment variables every task gets (names are a proposal for the app entry points): `ROLE`, `PORT`, `PGHOST`, `PGPORT`, `PGDATABASE`, `PGSSLMODE=require`, `RABBITMQ_ENDPOINT` (`amqps://…:5671`), `VALKEY_URL` (`rediss://…:6379`), `API_INTERNAL_URL`, `FAKE_SMS_URL`, `FAKE_EMAIL_URL`, `FAKE_PUSH_URL`, plus `extra_environment`.

## Versions

Checked against the AWS documentation on 2026-12-11. The AWS provider does not validate these values (only the Valkey `major.minor` format); the API decides at apply time.

- RDS PostgreSQL: 18.7 is the newest 18.x minor in the RDS release notes.
- Amazon MQ: RabbitMQ 4.3 and 4.2 run only on `mq.m7g` instance types. Amazon MQ takes `major.minor` and applies patch versions itself, so `auto_minor_version_upgrade` must be on.
- ElastiCache: version 9.1 for Valkey is listed. That 9.1 runs on `cache.t4g.micro`: to verify.

## Estimated cost per hour

Approximate on-demand prices. The AWS pricing pages render their regional tables with JavaScript, so the only figures that could be read are the US East (N. Virginia) rates in the pages' worked examples. eu-west-1 prices are usually equal or slightly higher. Everything marked "to verify" needs the AWS Pricing Calculator before booking the run.

| Resource                                    | Default sizing                        | Approx. per hour                       | Source                                                                                                          |
| ------------------------------------------- | ------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| ECS Fargate (14 tasks, Linux/x86)           | 4 vCPU, 8 GB in total                 | about $0.20 (us-east-1 rates)          | Fargate pricing page examples: $0.000011244 per vCPU-second, $0.000001235 per GB-second (us-east-1)             |
| Application Load Balancer                   | 1 ALB, low traffic                    | $0.0225 + $0.008 per LCU-hour          | Elastic Load Balancing pricing page examples (us-east-1)                                                        |
| Amazon MQ                                   | `mq.m7g.medium`, single instance      | to verify                              | Pricing page shows only `mq.m7g.large` in an example: $0.2734/h (us-east-1)                                     |
| RDS PostgreSQL                              | `db.t4g.medium` single-AZ + 20 GB gp3 | to verify                              | RDS pricing page tables did not render; CPU credits above baseline are $0.075 per vCPU-hour                     |
| ElastiCache Valkey                          | 1 × `cache.t4g.micro`                 | to verify                              | Node price did not render. Serverless for comparison: $0.084 per GB-hour, $0.0023 per million ECPUs (us-east-1) |
| Public IPv4 addresses (tasks and ALB nodes) | about 16                              | to verify                              |                                                                                                                 |
| Secrets Manager                             | 3 secrets                             | to verify (billed per month, prorated) |                                                                                                                 |
| CloudWatch Logs, ECR storage, data transfer | 1 day retention, one image            | to verify (usage-based)                |                                                                                                                 |

Not included: no NAT gateway, no VPC endpoints, no Multi-AZ, no backups, no Container Insights.

Creation time: Amazon MQ takes 15–20 minutes, RDS about 10; start `bench:up` well before the recording slot.

## Run order

Wired later as `vp run bench:up` → `vp run bench` → `vp run bench:down`. Underneath:

1. `terraform init`, then `terraform apply -target=aws_ecr_repository.app` with `operator_cidr` and `image_tag` set (for example in an untracked `*.tfvars` file, which is gitignored).
2. Build the image and push it to `ecr_repository_url:image_tag`.
3. `terraform apply` for the rest. The services start once the image exists.
4. Run the migration and the benchmark (still to be wired: the database is private, so a migration runs inside the VPC, for example as a one-off `aws ecs run-task` with the `task_subnet_ids` and `task_security_group_id` outputs). The migration sets each channel's mode with `CHANNEL_MODES=sms=keyed,email=unkeyed,push=keyed`; it must match the fake providers and the workers' `PROVIDER_MODE`, or the workers refuse to start.
5. `terraform destroy`.
6. Leftover check (documented, not run here):

   ```sh
   aws resourcegroupstaggingapi get-resources --tag-filters Key=project,Values=alert-fanout
   ```

   An empty list means nothing tagged is left. What the tag check does not cover:
   - Resources AWS creates on Terraform's behalf (ENIs, the Route 53 hosted zone behind the Cloud Map namespace, the RDS-managed master secret) may not carry the tags: check those separately.
   - IAM roles are global, not regional: list them separately (names start with `alert-fanout-`).
   - Things with no tags of their own: route table associations, the inline execution policy, the secret version, ECR images and log streams. They go with their parent resource.
   - Destroyed ECS task definitions stay as INACTIVE revisions (no charge), and the tagging API can list a deleted resource for a while after deletion.

## Local check

`vp run infra:check` runs `terraform fmt -check`, `terraform init -backend=false` and `terraform validate`, then `terraform test`: an offline plan against mocked providers (`tests/plan.tftest.hcl`) that runs the provider's attribute validation on the default values and checks the topology (public IPs for tasks, only the api behind the ALB, private data stores, no credentials in task definitions or `extra_environment`, `operator_cidr` a canonical /24 or narrower), network exposure (only the ALB rule admits an address range; data stores admit only the tasks group; private subnets have no route out), teardown (no deletion protection, final snapshots, backups or secret recovery window) and sizes (one `mq.m7g.medium`, single-AZ `db.t4g.medium` on 20 GB gp3, one `cache.t4g.micro`). It needs no AWS credentials and makes no AWS calls: the check refuses test files without `mock_provider` for every provider, drops `AWS_*` and `TF_*` from the environment, and points the AWS SDK at empty config files and a closed local endpoint. Terraform's data directory and provider cache live under `.tools/terraform/`.

Default tags cannot be checked offline: a mocked provider does not compute `tags_all`.
