# AWS benchmark infrastructure

This Terraform configuration describes a temporary benchmark environment. It has passed local validation and mocked tests. It has never been applied. Provisioning these resources incurs charges. Terraform 1.17.3, AWS provider 6.75.x, local state only (no remote backend; state files are gitignored because they hold the generated broker and `af_app` passwords).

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

The [task definitions](ecs.tf) supply `ROLE`, `PORT`, `PGHOST`, `PGPORT`, `PGDATABASE`, `PGSSLMODE=require`, `RABBITMQ_ENDPOINT` (`amqps://…:5671`), `VALKEY_URL` (`rediss://…:6379`), `API_INTERNAL_URL`, `FAKE_SMS_URL`, `FAKE_EMAIL_URL`, `FAKE_PUSH_URL`, plus `extra_environment`.

## Versions

Checked against the AWS documentation on 2026-12-11. The AWS provider does not validate these values (only the Valkey `major.minor` format); the API decides at apply time.

- RDS PostgreSQL: 18.7 is the newest 18.x minor in the RDS release notes.
- Amazon MQ: RabbitMQ 4.3 and 4.2 run only on `mq.m7g` instance types. Amazon MQ takes `major.minor` and applies patch versions itself, so `auto_minor_version_upgrade` must be on.
- ElastiCache: version 9.1 for Valkey is listed. That 9.1 runs on `cache.t4g.micro`: to verify.

## Before provisioning

Use the [AWS Pricing Calculator](https://calculator.aws/) for the target region. Include Fargate tasks, the load balancer, Amazon MQ, RDS and storage, ElastiCache, public IPv4 addresses, Secrets Manager, logs, images and transfer. Include startup and teardown time in the estimate. The [benchmark driver](../../scripts/bench-aws.ts) overrides the default Terraform task sizes and adds a one-off migration and benchmark task.

This is a short-lived environment for synthetic data. The load balancer uses HTTP and is restricted by source IP. The database and cache have no backups. Terraform state contains generated credentials and must remain private.

## Run order

The [benchmark procedure](../../docs/benchmark.md#optional-aws-benchmark-procedure) covers provisioning, running the driver, teardown and leftover checks. To inspect the proposed commands from the repository root without creating resources, run

```sh
vp run bench:up --dry-run
vp run bench --dry-run
vp run bench:down --dry-run
vp run bench:leftovers --dry-run
```

The migration runs inside the VPC as a one-off ECS task because the database is private. The migration sets `CHANNEL_MODES=sms=keyed,email=unkeyed,push=keyed`. Each worker checks that its provider and channel settings agree before sending.

After teardown, the tag check alone is insufficient. Verify network interfaces, the Cloud Map hosted zone, the RDS-managed secret, IAM roles, log group, active task definitions and local state. Inactive ECS task definitions can remain visible after deletion.

## Local check

`vp run infra:check` runs `terraform fmt -check`, `terraform init -backend=false` and `terraform validate`, then `terraform test`: an offline plan against mocked providers (`tests/plan.tftest.hcl`) that runs the provider's attribute validation on the default values and checks the topology (public IPs for tasks, only the api behind the ALB, private data stores, no credentials in task definitions or `extra_environment`, `operator_cidr` a canonical /24 or narrower), network exposure (only the ALB rule admits an address range; data stores admit only the tasks group; private subnets have no route out), teardown (no deletion protection, final snapshots, backups or secret recovery window) and sizes (one `mq.m7g.medium`, single-AZ `db.t4g.medium` on 20 GB gp3, one `cache.t4g.micro`). It needs no AWS credentials and makes no AWS calls: the check refuses test files without `mock_provider` for every provider, drops `AWS_*` and `TF_*` from the environment, and points the AWS SDK at empty config files and a closed local endpoint. Terraform's data directory and provider cache live under `.tools/terraform/`.

Default tags cannot be checked offline: a mocked provider does not compute `tags_all`.
