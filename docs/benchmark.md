# Time to provider acceptance

In the [reference run](#local-results), the providers accepted 95% of 35,422 deliveries within **130.7 seconds**. This measures the time from the alert submission to provider acceptance. Delivery receipts can arrive much later.

The reference run uses seed `1`. The [scenario report](proof.md#scenario-results) records a separate run with seed `1765400001` at 144.1 seconds. Both runs used one host and the same quotas. The seed controls the synthetic data and simulated faults. Timing also depends on scheduling and load.

## Method

The [benchmark driver](../app/bench/main.ts) takes the API URL, a database connection, the simulated provider URLs and optionally the RabbitMQ management API.

1. If `residents` is empty, it seeds N synthetic residents (`adapters/db/seed.ts`); otherwise it uses the ones there.
2. It posts one alert, through the API, whose area is the residents' bounding box (expanded by 0.001°), so every resident is selected. The POST time is read just before the request.
3. It polls `GET /alerts/:id/progress` until the fan-out is done and no delivery is `queued` or `sending`, then waits (bounded) for the providers' pending receipts.
4. It counts from two independent sources: the database (read-only transaction) and the providers' ledgers (`GET /v1/ledger`).

| Measure                          | Source                                                                                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Residents selected               | database: residents covered by the stored alert area (`ST_Covers`)                                                                            |
| Eligible delivery keys           | database: selected residents × their preferred channels among the alert's, counted without the `deliveries` table; compared with `deliveries` |
| Attempts, retries                | ledgers: attempts on this alert's keys; retries = attempts − distinct keys attempted                                                          |
| Distinct acceptances, duplicates | ledgers: acceptances per key; duplicates = Σ (count − 1), split keyed / unkeyed                                                               |
| DB acceptances in the ledger     | both: every `accepted` row has a ledger acceptance with the same key, channel and providerMessageId                                           |
| Terminal receipts                | database: `delivered` + `failed` outcomes; ledgers: acceptances with a terminal status                                                        |
| Unknown                          | database: `unknown` attempt state, over all deliveries of the alert                                                                           |
| Quotas                           | input: the workers' shared Valkey bucket per channel (rate, burst); provider quota read from each fake provider (`POST /v1/_control {}`)      |
| Injected latency                 | read from each fake provider                                                                                                                  |
| Time to acceptance               | ledger `acceptedAt` − POST time, per accepted key                                                                                             |
| Queue depth                      | RabbitMQ management API (messages = ready + unacked), sampled every second; without it, passive `queue.declare` over AMQP (ready only)        |
| Spatial query plan               | `EXPLAIN (ANALYZE, BUFFERS)` of the first fan-out chunk's selection, after the run (warm cache)                                               |

Output: `bench-result.json` (every number, the configuration, the plan text and the formulas) and `bench-result.md` (a short table). On ECS the driver also logs the whole result as one JSON line, because the task's file system is gone after it exits.

### Theoretical minimum

Every acceptance on channel `c` needs a token from each bucket `b` on its path: the workers' shared bucket and the provider's quota. A bucket with burst `B` and rate `R` hands out at most `B + R·t` tokens in the first `t` seconds. With `N_c` eligible deliveries on channel `c` and `N = Σ N_c`:

```
minimum(q) = smallest t with  Σ_c min(N_c, min_b (B_b + R_b·t))  ≥  ⌈q·N⌉
minimum(1) = max(0, max_c max_b (N_c − B_b) / R_b)
```

`minimum(1)` is "eligible deliveries on the slowest channel divided by its quota rate", less the initial burst. It ignores everything but the rate limits (fan-out, dispatch, network, provider latency), so no system can beat it.

### Quantiles and overhead

`p_q` is the ⌈q·N⌉-th smallest time to acceptance over the N eligible keys. A key never accepted counts as infinitely late, so `p95` is undefined when fewer than 95% were accepted. Overhead compares like with like:

```
overhead = p95 − minimum(0.95)        ratio = p95 / minimum(0.95)
```

The time to 100% is reported next to `minimum(1)`.

### Clocks

The POST time comes from the driver's clock, `acceptedAt` from each provider's clock. Locally all processes share one host clock. On AWS the tasks' clocks would be synced by the Amazon Time Sync Service. `postRoundTripMs` bounds the POST-side uncertainty (the POST time is taken before the request, which can only make latencies longer); `dbCreatedMinusPostMs` compares the alert's `created_at` (database clock) with the POST time.

## Local results

`vp run proof bench-local --seed 1` on a single 12-thread host: Docker Compose (PostGIS, RabbitMQ, Valkey), every role as a `node` process, one worker per channel with 32 sends in flight, fan-out chunks of 1000 residents, batches of 250. Fake providers: 20–80 ms latency, 0.5% 503 before acceptance, 0.1% 500 after acceptance, provider quota 20% above the workers' bucket.

| Measure                                | Value                                                             |
| -------------------------------------- | ----------------------------------------------------------------- |
| Residents selected                     | 20,000 of 20,000                                                  |
| Eligible delivery keys                 | 35,422 (sms 15,595 keyed, email 11,007 unkeyed, push 8,820 keyed) |
| Worker quotas (rate/s, burst)          | sms 350/35, email 250/25, push 200/20                             |
| Provider attempts / retries            | 35,592 / 170                                                      |
| Distinct acceptances / duplicates      | 35,422 / 0                                                        |
| DB accepted not in a ledger            | 0                                                                 |
| Unknown                                | 7 / 35,422 (email, unkeyed: accepted, then 500, no receipt yet)   |
| Theoretical minimum, 95% / 100%        | 42.0 s / 44.5 s                                                   |
| p50 / p95 / p99 / 100%                 | 61.8 s / 130.7 s / 140.8 s / 143.3 s                              |
| Overhead p95 − minimum(0.95)           | 88.8 s (3.12×)                                                    |
| Max queue depth (batches)              | sms 72, email 42, push 13                                         |
| Spatial selection, first chunk of 1000 | index scan on `residents_pkey` with an `ST_Covers` filter, 0.4 ms |

The stack averaged about 247 acceptances per second against 800 allowed. With two workers per channel, 48 sends in flight each and four times the quotas, the time to 100% rose from 143.3 s to 159.7 s. On this host, raising the limits did not help. No 300,000-resident run was made.

Fan-out slowed from about 60 ms to several seconds per chunk once workers started sending. The test area covers every resident, so the query planner walks the primary key in ID order using the chunk cursor. A small, selective area could use the spatial index and needs a separate measurement.

Terminal receipts are reported with the number still pending: the fake providers post receipts one at a time, much slower than acceptances, so most are still queued at the provider when the deliveries settle.

## Optional AWS benchmark procedure

This procedure has never been run on AWS. **Provisioning resources incurs charges.** The [Terraform module](../infra/terraform/README.md) has passed local validation and mocked tests. Use `vp run bench:up --dry-run` to print the commands without provisioning anything.

For an actual run, the operator would sign in to AWS and set `AF_BENCH_OPERATOR_CIDR` to their address. Every step accepts `--dry-run`. The [script](../scripts/bench-aws.ts) also requires `AF_BENCH_I_AM_KRISTOF=1` for execution. Terraform state and data live under `.tools/terraform-bench/` (gitignored).

1. `vp run bench:up`: writes `.tools/terraform-bench/bench.tfvars.json` (sizes, per-channel worker quotas, fake-provider seed, receipt URL and chaos; no secrets), `terraform init`, `terraform apply -target=aws_ecr_repository.app`, `docker build` and `docker push` of the one image, `terraform apply` for the rest, the migration as a one-off `aws ecs run-task` (`node app/migrate/main.ts` with `CHANNEL_MODES=sms=keyed,email=unkeyed,push=keyed`, exit code checked), then `aws ecs wait services-stable`.
2. `vp run bench`: the driver as a one-off task (`alert-fanout-bench` task definition, 2 vCPU / 8 GB, default 300,000 residents), waits for it, reads its log stream and writes `.tools/terraform-bench/out/bench-result.{json,md}`.
3. `vp run bench:down`: `terraform destroy`.
4. `vp run bench:leftovers`: `aws resourcegroupstaggingapi get-resources` for `project=alert-fanout`, plus what the tags do not cover: network interfaces in the module's security groups, the Route 53 zone behind the Cloud Map namespace, the RDS-managed master secret, IAM roles (global), the log group, ACTIVE task definitions and the local Terraform state. Each must be empty.

On AWS the queue depth would come from passive `queue.declare` over AMQPS (ready messages only): the broker's security group admits only port 5671 from the tasks, not the management API on 443.
