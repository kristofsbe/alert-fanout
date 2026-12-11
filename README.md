# alert-fanout

An area-based alerting service that notifies synthetic residents registered inside a drawn polygon by SMS, email, and push.

![alert-fanout animated walkthrough: synthetic Mechelen area fan-out, outbox-to-provider pipeline with Valkey rate limits, SIGKILL crash and receipt-chaos recovery, and v0.1.0 proof numbers](docs/media/demo.gif)

[Watch as MP4 (30 fps)](docs/media/demo.mp4) · Run the full local stack yourself with `vp run demo` (see [Quick start](#quick-start)).

**Claim:** at most one provider acceptance per delivery key `(alert, resident, channel)` — even when workers or the outbox dispatcher crash at the worst moment — whenever the provider deduplicates on an idempotency key (`keyed` mode). When a provider does not deduplicate (`unkeyed` mode), an uncertain send is never blindly retried; it stays visible as `unknown` until a delivery receipt resolves it.

## Key numbers

- **0 duplicate provider acceptances** per delivery key across every proof scenario, including `SIGKILL` crashes in workers and the dispatcher.
- **10 proof scenarios** covering end-to-end fan-out (with one OpenTelemetry trace per alert), worker crashes, dispatcher crashes, receipt chaos, operator UI, API validation, fake-provider contract, provider mode safety, local stack, and local benchmarking.
- **315 unit tests** (including 21 pure `fast-check` properties at 10,000 runs each), **92 integration tests** against real containers, and **20,000 simulated Quint runs** per provider mode.
- **1,375 deliveries** to 782 synthetic residents (border resident included) in `alert-send`; **35,422 deliveries** to 20,000 residents with 0 duplicates in `bench-local`.

## Reviewer checklist

- [ ] Read the delivery claim and protocol rules: [docs/design.md](docs/design.md) and [spec/delivery.qnt](spec/delivery.qnt).
- [ ] Inspect database-enforced monotonic transitions: [0002_schema.sql](adapters/db/migrations/0002_schema.sql) and [0003_attempts_receipts.sql](adapters/db/migrations/0003_attempts_receipts.sql).
- [ ] Review crash and chaos proofs against independent provider ledgers: [crash-worker.ts](proof/scenarios/crash-worker.ts), [crash-dispatcher.ts](proof/scenarios/crash-dispatcher.ts), and [receipt-chaos.ts](proof/scenarios/receipt-chaos.ts).
- [ ] Check the proof results and verification layers: [docs/proof.md](docs/proof.md).
- [ ] Check architecture trade-offs and recorded engineering decisions: [docs/decisions.md](docs/decisions.md).
- [ ] Run the full static and test gate locally (`vp run verify`), then run the proof scenarios (`vp run proof --all --seed 1`).

## Claims and proof

Every invariant below is enforced in code or SQL and checked by automated tests or end-to-end proof scenarios. Full scenario results and verification counts are in [docs/proof.md](docs/proof.md). Each release, starting with `v0.1.0`, attaches a `proof-pack.zip` built by [.github/workflows/release.yml](.github/workflows/release.yml) on the [releases page](https://github.com/kristofsbe/alert-fanout/releases).

| Invariant                                                   | Enforced by                                                                   | File                                                                                                | Proof                           |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------- |
| One delivery per alert, resident, and channel               | Database `UNIQUE` constraint + `ON CONFLICT DO NOTHING`                       | [0002_schema.sql](adapters/db/migrations/0002_schema.sql)                                           | `vp run test:int`               |
| Attempt and outcome states only move forward                | SQL transition functions; `af_app` has no direct `UPDATE` on state columns    | [0003_attempts_receipts.sql](adapters/db/migrations/0003_attempts_receipts.sql)                     | `vp run test:int`               |
| State transitions are exhaustive                            | Discriminated unions with compile-time `never` checks                         | [core/attempt.ts](core/attempt.ts), [core/outcome.ts](core/outcome.ts)                              | `vp test run --project unit`    |
| Every provider call carries a delivery key                  | Branded `DeliveryIdempotencyKey`; ast-grep rule bans raw `fetch` in workers   | [core/key.ts](core/key.ts), [002-workers-no-raw-fetch.yml](lint/rules/002-workers-no-raw-fetch.yml) | `vp run verify`                 |
| Outbox batches are never lost on crash                      | Leased outbox claims, publisher confirms with `mandatory`, ack after DB write | [app/dispatcher/main.ts](app/dispatcher/main.ts), [app/worker/main.ts](app/worker/main.ts)          | `vp run proof crash-dispatcher` |
| At most one acceptance per key under crashes and redelivery | Quint model, reference-model properties, failpoint `SIGKILL` scenarios        | [spec/delivery.qnt](spec/delivery.qnt), [core/model.ts](core/model.ts)                              | `vp run proof crash-worker`     |
| Receipts converge to provider truth                         | Idempotent, sequence-ordered `apply_receipt` function                         | [0003_attempts_receipts.sql](adapters/db/migrations/0003_attempts_receipts.sql)                     | `vp run proof receipt-chaos`    |
| Residents on the polygon border are included                | PostGIS `ST_Covers` on EPSG:4326 geometry                                     | [0004_fanout_outbox.sql](adapters/db/migrations/0004_fanout_outbox.sql)                             | `vp run proof alert-send`       |

## Quick start

Prerequisites: Node 26.15.0 (`.node-version`), Vite+ (`vp`), and Docker (required for integration tests and proof scenarios).

```sh
vp install
vp run verify
```

To run the whole system on this machine with 5,000 synthetic residents (Docker required; the command prints the UI URL and stops every process and container on Ctrl-C):

```sh
vp run demo
```

The map uses the OpenFreeMap basemap; `vp run demo --blank` keeps an offline blank style.

To build and preview the operator UI on `http://localhost:4173` against a running local API on `http://127.0.0.1:3000`:

```sh
API_URL=http://127.0.0.1:3000 vp run ui:dev
```

## Verify it yourself

`vp run verify` runs formatting, type-aware lint (including React hooks and accessibility rules for `app/ui`), TypeScript checks, all 315 unit tests, ast-grep rules and canaries, Quint model simulation, gitleaks secret scanning, workflow linting, and Terraform validation.

Run container-backed integration tests:

```sh
vp run test:int
```

List and run the end-to-end proof scenarios (each starts its own isolated stack from `compose.yaml` on ephemeral ports and writes `proof/out/<sha>/<scenario>/<seed>/summary.json`):

```sh
vp run proof --list
vp run proof --all --seed 1
```

To run a single scenario (for example, the worker crash proof):

```sh
vp run proof crash-worker --seed 1
```

## Architecture

```text
Operator UI (TanStack Start + ParcelEditor) ──typed hc client──▶ API (Hono 5, Node 26)
POST /alerts ──tx──▶ alert (frozen area, message, channels) + fan-out job ──▶ 202
fan-out: INSERT … SELECT … ST_Covers in chunks ──▶ deliveries (UNIQUE) + outbox batches
dispatcher: leased outbox claims ──confirmed, mandatory publish──▶ RabbitMQ quorum queues (+ DLQ)
workers: Valkey Lua token bucket ──Idempotency-Key = SHA-256(alert:resident:channel)──▶ providers
providers ──receipts (late, duplicated, reordered)──▶ API ──▶ receipts queue ──▶ apply_receipt()
lease reaper: expired sending ──▶ queued retry with same key (keyed) or unknown (unkeyed)
sharded progress counters updated in the same transaction as each state change ──▶ SSE to UI
workers: check each provider's live mode (GET /v1/health) against the configured mode; mismatch ──▶ exit, no send
transient failures: held with backoff, then dead-lettered ──▶ <queue>.dlq ──▶ `node app/redrive/main.ts`
one OpenTelemetry trace per alert: API ──traceparent──▶ dispatcher ──AMQP headers──▶ worker ──HTTP──▶ provider
```

Each delivery tracks two separate monotonic states in PostgreSQL:

- **`attempt` (`record_attempt`):** `queued → sending → accepted | failed | unknown`. A per-delivery `uncertain` flag is set on any ambiguous result or expired lease and never cleared, so a delivery that might have been accepted can never end as `failed`.
- **`outcome` (`apply_receipt`):** `null → sent → delivered | failed`, driven solely by provider delivery receipts. Duplicate receipt IDs and out-of-order stale receipts are ignored; a receipt arriving for an `unknown` delivery resolves its attempt to `accepted`.

## Benchmark

The benchmark driver ([app/bench/main.ts](app/bench/main.ts)) measures time from `POST /alerts` until 95% of eligible deliveries are accepted and compares it against the theoretical minimum imposed by channel rate limits.

In `bench-local` (20,000 synthetic residents, 35,422 eligible deliveries across keyed SMS/push and unkeyed email with light provider chaos): 0 duplicate acceptances, 0 database acceptances missing from a provider ledger, and 7 `unknown` deliveries of 35,422 on local seed 1 (p95 130.7 s against a 42.0 s quota minimum; local runs are stack-bound rather than quota-bound). Full method and numbers are in [docs/benchmark.md](docs/benchmark.md).

All benchmark numbers come from this local run. No cloud benchmark run has been made. The Terraform for an AWS run ([infra/terraform](infra/terraform)) is validated infrastructure code only: `vp run verify` runs `terraform validate` and mocked `terraform test`, and `vp run bench:up --dry-run` prints every command without running it. It has never been applied.

## Limits and tested environment

- **Tested environment:** Node 26.15.0, PostgreSQL 18.6 + PostGIS 3.6.4, RabbitMQ 4.3.8, Valkey 9.1.5 (images pinned by digest in [compose.yaml](compose.yaml)), locally and on GitHub-hosted `ubuntu-latest`.
- **What is not claimed:**
  - No exactly-once delivery to a resident's handset.
  - Unkeyed providers can leave a delivery `unknown` rather than risk sending a duplicate.
  - Behaviour is proven against contract-bound fake providers ([docs/fake-provider-contract.md](docs/fake-provider-contract.md)), not live carrier APIs.
  - Single-broker topology.
- **Known limits:**
  - The Quint specification is checked by random simulation (20,000 runs per mode), not exhaustive state-space exploration.
  - Contradictory terminal receipts after the first terminal receipt are logged, not queued for manual investigation.
  - Local benchmark throughput is bounded by single-host database contention rather than provider quotas.
- **What a real deployment would add:** a multi-node broker cluster, partitioned `deliveries` tables, real provider adapters with provider-specific contract tests, and alerting on `unknown` rate growth.

## Static checks and corrections ledger

No automated mutation-testing tool runs in this repository. Instead, safety checks include deliberate failing canaries that must be caught by CI: a blind-retry variant in [spec/check.ts](spec/check.ts), two broken protocol variants in [core/model.test.ts](core/model.test.ts), failpoint crash scenarios, and one known-bad canary per architectural lint rule in `lint/canaries/`.

Structural rules enforced by ast-grep during `vp run verify`:

| Rule                                                                                        | Bans                                                                                |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`001-core-pure-imports`](lint/rules/001-core-pure-imports.yml)                             | Any import in `core/` outside `core/`, `node:crypto`, and test libraries            |
| [`002-workers-no-raw-fetch`](lint/rules/002-workers-no-raw-fetch.yml)                       | Raw `fetch` in workers so provider calls must go through the keyed provider adapter |
| [`003-relative-imports-need-extension`](lint/rules/003-relative-imports-need-extension.yml) | Relative imports missing `.ts`/`.tsx`/`.json` extensions, and path aliases          |

## Decisions

- Engineering decisions and ADRs: [docs/decisions.md](docs/decisions.md)
- Delivery protocol design: [docs/design.md](docs/design.md)
- Fake-provider contract and oracle rules: [docs/fake-provider-contract.md](docs/fake-provider-contract.md)
- Proof pack and verification summary: [docs/proof.md](docs/proof.md)
- Benchmark method and local results: [docs/benchmark.md](docs/benchmark.md)

## How this was built

I built this project with AI coding agents assigned to bounded areas (core domain, database layer, fake provider, broker and quota adapters, workers, operator UI, and infrastructure), paired with a separate verifier agent on each pull request to write adversarial checks.

One real rejected agent change (recorded in PR #15): the first worker implementation leased an entire batch of deliveries up front. Running the `crash-worker` proof scenario showed that killing a worker mid-batch left unsent deliveries in that batch marked `unknown`. That implementation was replaced with per-delivery claims acquired immediately before each provider call (`claim_delivery_for_send`).

## License

MIT
