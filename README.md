<!-- draft: needs Gemini pass -->

# alert-fanout

<!-- docs/media/demo.gif goes here once recorded -->

An alerting service that warns everyone registered inside an area by SMS, email and push (synthetic residents only).

**Claim:** at most one provider acceptance per delivery key (alert, resident, channel), even when workers are killed at the worst moment, where the provider deduplicates a key. Where it does not, an uncertain send is never blindly repeated: it stays visible as `unknown` until a delivery receipt resolves it.

## Key numbers

- 0 duplicate provider acceptances per delivery key across every proof scenario, including a worker and the dispatcher killed at the worst moment.
- 1,375 deliveries to 782 synthetic residents in the local end-to-end run; the AWS run targets about 300,000 residents.
- 8 proof scenarios, 185 unit tests, 78 integration tests, 20,000 simulated runs of the Quint model per mode.

## Proof

Each release has a proof-pack zip with every scenario's `summary.json`, artifacts and test reports. Summary and links: [docs/proof.md](docs/proof.md).

## 1. Recording

To be added: the 60–90 s video (operator draws an area, sends, a worker is killed, counters keep going, proof table at the end).

## 2. Architecture and the claim's limits

```
Operator UI (TanStack Start + <ParcelEditor/>) ──typed hc client──▶ API (Hono 5, Node 26)
POST /alerts ─tx─▶ alert (frozen area, content, channels) + fan-out job ─▶ 202
fan-out: INSERT … SELECT … ST_Covers in chunks → deliveries (UNIQUE alert, resident, channel) + outbox batches
dispatcher: leased outbox claims ─confirmed, mandatory publish─▶ RabbitMQ quorum queues (+ DLQ)
channel workers: Valkey token bucket per provider ─Idempotency-Key = H(alert, resident, channel)─▶ providers
providers ─receipts (late, duplicated, reordered)─▶ API ─▶ receipts queue ─▶ apply_receipt()
lease reaper: expired `sending` → retry with the same key (keyed) or `unknown` (unkeyed)
progress counters in the same transaction as each state change → SSE to the UI
```

Limits: no exactly-once delivery to a phone; unkeyed providers can leave a delivery `unknown` rather than risk a duplicate; single-broker topology; behaviour is proven against a fake provider that follows a written contract ([docs/fake-provider-contract.md](docs/fake-provider-contract.md)).

## 3. Invariants

| Invariant                                                   | Enforced by                                                                   | File                                                | Proof                           |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------- |
| One delivery per alert, resident and channel                | database `UNIQUE` + `ON CONFLICT DO NOTHING`                                  | `adapters/db/migrations/0002_schema.sql`            | `vp run test:int`               |
| Attempt and outcome only move forward                       | SQL functions are the only writers; `af_app` has no `UPDATE` on those columns | `adapters/db/migrations/0003_attempts_receipts.sql` | `vp run test:int`               |
| Transitions are total                                       | discriminated unions with exhaustive `never`                                  | `core/attempt.ts`, `core/outcome.ts`                | `vp test`                       |
| Every provider call carries the key                         | branded `DeliveryIdempotencyKey`; ast-grep bans raw `fetch` in workers        | `core/key.ts`, `lint/rules/002-*.yml`               | `vp run verify`                 |
| Batches are never lost                                      | leased outbox, confirmed `mandatory` publish, ack after durable progress      | `app/dispatcher`, `app/worker`                      | `vp run proof crash-dispatcher` |
| At most one acceptance per key under crashes and redelivery | Quint model, reference-model properties, failpoint kill tests                 | `spec/delivery.qnt`, `core/model.ts`                | `vp run proof crash-worker`     |
| Receipts converge to the provider's truth                   | `apply_receipt`                                                               | `adapters/db/migrations/0003_attempts_receipts.sql` | `vp run proof receipt-chaos`    |
| Residents on the border are included                        | `ST_Covers`                                                                   | `adapters/db/migrations/0004_fanout_outbox.sql`     | `vp run proof alert-send`       |

## 4. Reproduce

```sh
vp install
vp run verify
vp run proof --all --seed 1
```

Docker is required for the proof scenarios and integration tests. `vp run proof --list` lists the scenarios.

Operator UI against an API on `http://127.0.0.1:3000`, served on `http://localhost:4173`:

```sh
API_URL=http://127.0.0.1:3000 vp run ui:dev
```

## 5. Numbers and method

Local numbers: [docs/proof.md](docs/proof.md). AWS benchmark method (time to 95% accepted against the minimum set by the provider quotas, and the overhead above it): `docs/benchmark.md` (added with the benchmark harness).

## 6. Tested matrix and known limits

- Tested: Node 26.15, PostgreSQL 18.6 + PostGIS 3.6, RabbitMQ 4.3.8, Valkey 9.1.5 locally and in CI (GitHub-hosted `ubuntu-latest`).
- Known limits: the Quint model is checked by random simulation, not exhaustively; the benchmark numbers come from one recording run; contradictory terminal receipts are logged, not kept for investigation.
- In production I would add: a multi-node broker, partitioned delivery tables, real provider adapters with their own contract tests, and alerting on `unknown` growth.

## 7. Mutation testing and the corrections ledger

No mutation tool runs here: the Quint model, the failpoint kill tests and the property tests cover the core, and every PR verifier mutated the code by hand and recorded which mutants died. Corrections ledger (ast-grep rules, each with a failing canary):

| Rule                                  | Bans                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| `001-core-pure-imports`               | any import in `core/` other than core files and `node:crypto`                   |
| `002-workers-no-raw-fetch`            | raw `fetch` in workers (provider calls go through the keyed client)             |
| `003-relative-imports-need-extension` | relative imports without `.ts`, and path aliases (Node runs the files directly) |

## 8. Decisions and how this was built

Decisions: [docs/decisions.md](docs/decisions.md). Design: [docs/design.md](docs/design.md).

Built by AI coding agents, one per bounded directory (core, database, fake provider, adapters, workers, UI, infrastructure), with a separate verifier agent per pull request that added adversarial tests. One rejected agent change: the first worker leased a whole batch at once; the `crash-worker` scenario showed that after a crash, deliveries that were never sent ended `unknown`, and the change was replaced by claiming each delivery just before its send.

## License

MIT
