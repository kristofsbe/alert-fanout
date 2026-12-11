# Proof

Every delivery claim in this repository is backed by executable checks: a formal protocol model, property-based tests, container-backed integration tests, and end-to-end proof scenarios that kill real processes and compare database state against independent provider ledgers.

## Proof pack

The release workflow ([.github/workflows/release.yml](../.github/workflows/release.yml)) builds `proof-pack.zip` on every version tag: each scenario's `summary.json` (commit SHA, seed, container image digests, assertions, timings), scenario artifacts (provider ledgers, logs, browser trace and video), JUnit test reports, and the formal model check output. The workflow publishes a release only if every gate and every proof scenario passes.

- Upcoming release: `v0.1.0` will publish the first `proof-pack.zip` on the [releases page](https://github.com/kristofsbe/alert-fanout/releases) (not yet published).
- Reproduce any scenario locally: `vp run proof <scenario> --seed <seed>`

## Scenario results

The latest fully green `proof` CI run on `main` ran at commit `0f6c4dc` with CI seed `1515824862` (all 8 scenarios present at that commit passed). A 9th scenario, `bench-local`, was added at commit `0b66ace`.

| Scenario           | Assertions | Commit / seed                     | What it verifies                                                                                                                                                                                                                   |
| ------------------ | ---------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alert-send`       | 18/18      | `0f6c4dc` / `1515824862`          | 2,001 synthetic residents (one placed on the border), 782 inside the area, 1,375 deliveries across keyed SMS/push and unkeyed email with provider chaos; 0 duplicate acceptances; DB, ledgers, SSE, and recount match              |
| `crash-worker`     | 26/26      | `0f6c4dc` / `1515824862`          | Workers killed with `SIGKILL` right after provider acceptance: keyed retries once (`accepted`, then `replayed`) with 1 acceptance; unkeyed stays `unknown` until a receipt arrives; the no-receipt case stays visible (1 of 90)    |
| `crash-dispatcher` | 13/13      | `0f6c4dc` / `1515824862`          | Dispatcher killed with `SIGKILL` after broker confirm and before marking published: batch is republished and consumed twice; all 120 deliveries still have 1 ledger attempt and 1 acceptance                                       |
| `receipt-chaos`    | 30/30      | `0f6c4dc` / `1515824862`          | 3 rounds of 80 deliveries with duplicated, reordered, early, and refused receipts across keyed and unkeyed channels; final outcomes match ledger truth and progress counters match a recount                                       |
| `ui-send`          | 19/19      | `0f6c4dc` / `1515824862`          | Operator UI in Chromium draws two adjacent parcels via keyboard coordinates, displays a 400 error for a missing title, sends, and matches final counters and paged unreachable rows to the API, DB, and ledgers (881 deliveries)   |
| `api-entry`        | 14/14      | `0f6c4dc` / `1515824862`          | Real Node entry point, typed `hc` client, 400 validation errors (including a self-intersecting polygon rejected by the DB check and mapped to 400), clean `SIGTERM` exit                                                           |
| `fake-provider`    | 28/28      | `0f6c4dc` / `1515824862`          | Keyed and unkeyed fake-provider contract checks against the ledger and a refusing receipt sink                                                                                                                                     |
| `stack-up`         | 4/4        | `0f6c4dc` / `1515824862`          | Local container versions (PostgreSQL 18.6 with PostGIS 3.6.4, RabbitMQ 4.3.8, Valkey 9.1.5) and ephemeral host ports                                                                                                               |
| `bench-local`      | 8/8        | `0b66ace` / `1` & CI `1520705563` | 20,000 residents, 35,422 deliveries with light provider chaos: selection matches deliveries, 0 duplicate acceptances in both modes, DB matches ledgers, p95 not below the theoretical quota minimum ([benchmark.md](benchmark.md)) |

Note on `0b66ace`: in CI run `48765345797` (seed `1520705563`), `verify`, `integration`, and 8 of 9 proof scenarios (including `bench-local`, 8/8: p95 57.2 s vs 42.0 s minimum, 6 unknown of 35,422) passed; `fake-provider` failed on that random seed because 0 `accepted_then_hung` chaos events were drawn.

## Verification layers

- **Unit tests:** 212 tests across 21 files (`vp test run --project unit`).
- **Property-based tests (`fast-check`):**
  - 21 properties at 10,000 runs each in `core/` (delivery keys, attempt transitions, outcome transitions, provider result classification, token bucket, backoff, and the full protocol reference model in keyed and unkeyed modes), plus 2 canary checks in [core/model.test.ts](../core/model.test.ts) that must fail.
  - 300–500 runs on pure module properties outside `core/`: parcel union geometry (500 runs), fake-provider HTTP ledger invariants (300 runs), and benchmark minimum-time formula (300 runs).
  - 150–400 runs on container-backed properties: SQL-vs-TypeScript attempt differential (400 runs), SQL-vs-TypeScript receipt differential (200 runs), receipt convergence (150 runs), and Valkey token bucket (200 runs).
- **Formal model ([spec/delivery.qnt](../spec/delivery.qnt)):** Quint 0.35 simulation run by [spec/check.ts](../spec/check.ts) during `vp run verify` — 20,000 simulated runs (25 steps, fixed seed 1) for both `keyed` and `unkeyed` modes, plus a known-wrong canary (`unkeyedBlindRetry`) that must violate `atMostOneAcceptance`. Random simulation is used rather than exhaustive model checking.
- **Integration tests:** 78 tests across 9 files (`vp run test:int`) against real PostgreSQL/PostGIS, RabbitMQ, and Valkey containers via Testcontainers, including SQL-vs-TypeScript differential tests and Quint trace replays.
- **Static and structural gates:** Oxfmt, type-aware Oxlint (including React hooks and accessibility rules for `app/ui`), `tsc` 7.0.2 on both root and UI configs, ast-grep architectural rules with failing canaries, gitleaks secret scanning, workflow linting (`actionlint` and `zizmor`), and Terraform validation tests.
- **Benchmark:** Method and local 20,000-resident results are documented in [docs/benchmark.md](benchmark.md).

## Claims and evidence

| Claim                                              | Enforced by                                                                      | Verified by                                                                                                                |
| -------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| One delivery per alert, resident, and channel      | Database `UNIQUE (alert_id, resident_id, channel)` + `ON CONFLICT DO NOTHING`    | Integration tests, `alert-send`, `bench-local`                                                                             |
| Attempt and outcome states only move forward       | SQL transition functions (`af_app` has no direct `UPDATE` on state columns)      | Integration differential tests, `core/attempt.test.ts`, `core/outcome.test.ts`                                             |
| At most one provider acceptance per delivery key   | Branded `DeliveryIdempotencyKey`, per-delivery lease, keyed retry rules          | [spec/delivery.qnt](../spec/delivery.qnt), [core/model.test.ts](../core/model.test.ts), `crash-worker`, `crash-dispatcher` |
| Uncertain unkeyed sends stay visible, never resent | `uncertain` flag and unkeyed attempt rules (no blind retry after ambiguous send) | [core/attempt.test.ts](../core/attempt.test.ts), `crash-worker` (unkeyed)                                                  |
| Delivery receipts converge to provider truth       | Idempotent, sequence-checked `apply_receipt` SQL function                        | `receipt-chaos`, convergence integration property                                                                          |
| Residents on the area border are included          | PostGIS `ST_Covers` on EPSG:4326 geometry                                        | `alert-send` (border resident fixture), `ui-send`                                                                          |

## Reproduce a result

Docker is required for integration tests and proof scenarios.

```sh
vp install
vp run verify
vp run test:int
vp run proof --all --seed 1
```

To replay one scenario with a specific seed from a `summary.json`:

```sh
vp run proof crash-worker --seed 1515824862
```
