# Delivery tests and release evidence

Start with [the worker crash test](../proof/scenarios/crash-worker.ts). The test kills the worker between a simulated provider accepting a send and the database recording the answer. The provider keeps its own log. Counting acceptances there catches duplicates even if the worker records only one success.

## Proof pack

The release workflow ([.github/workflows/release.yml](../.github/workflows/release.yml)) builds `proof-pack.zip` on every version tag: each scenario's `summary.json` (commit SHA, seed, container image digests, assertions, timings), scenario artifacts (provider ledgers, logs, the alert's OpenTelemetry trace, browser trace and video), JUnit test reports, and the formal model check output. The workflow publishes a release only if every gate and every proof scenario passes.

- Release `v0.1.0`: [`proof-pack.zip`](https://github.com/kristofsbe/alert-fanout/releases/download/v0.1.0/proof-pack.zip) on the [releases page](https://github.com/kristofsbe/alert-fanout/releases/tag/v0.1.0).
- Reproduce any scenario locally: `vp run proof <scenario> --seed <seed>`

## Scenario results

The table reports one local run at commit `5312564` with seed `1765400001`. All 177 assertions across ten scenarios passed. The release archive contains a separate CI run on the tagged commit. The [benchmark reference run](benchmark.md#local-results) uses seed `1` and has its own timings.

| Scenario           | Assertions | What it verifies                                                                                                                                                                                                                                                                                                           |
| ------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alert-send`       | 21/21      | 2,001 synthetic residents (one placed on the border), 782 inside the area, 1,375 deliveries across keyed SMS/push and unkeyed email with provider chaos; 0 duplicate acceptances; DB, ledgers, SSE and recount match; one OpenTelemetry trace links every span from `POST /alerts` to the provider requests (`trace.json`) |
| `crash-worker`     | 26/26      | Workers killed with `SIGKILL` right after provider acceptance: keyed retries once (`accepted`, then `replayed`) with 1 acceptance; unkeyed stays `unknown` until a receipt arrives; the no-receipt case stays visible in the unreachable list (1 of 90)                                                                    |
| `crash-dispatcher` | 13/13      | Dispatcher killed with `SIGKILL` after broker confirm and before marking published: the batch is republished and consumed twice; all 120 deliveries still have 1 ledger attempt and 1 acceptance                                                                                                                           |
| `receipt-chaos`    | 30/30      | 3 rounds of 80 deliveries with duplicated, reordered, early and refused receipts across keyed and unkeyed channels; final outcomes match ledger truth and progress counters match a recount                                                                                                                                |
| `ui-send`          | 21/21      | Operator UI in Chromium draws two adjacent parcels with keyboard coordinates, shows a 400 error for a missing title, sends, and matches final counters and the paged unreachable list (failed, unknown and failed receipts) to the API, DB and ledgers (881 deliveries)                                                    |
| `api-entry`        | 14/14      | Real Node entry point, typed `hc` client, 400 validation errors (including a self-intersecting polygon rejected by the DB check and mapped to 400), clean `SIGTERM` exit                                                                                                                                                   |
| `fake-provider`    | 30/30      | Keyed and unkeyed fake-provider contract checks against the ledger and a refusing receipt sink; every chaos category is forced at least once, so the result does not depend on the seed                                                                                                                                    |
| `mode-safety`      | 10/10      | A keyed worker against an unkeyed provider exits 1 at startup and sends nothing; a provider switched to unkeyed mid-run gets 0 acceptances (412 `mode_mismatch`) and the refused deliveries go back to `queued`; after recovery, one acceptance per key                                                                    |
| `stack-up`         | 4/4        | Local container versions (PostgreSQL 18.6 with PostGIS 3.6.4, RabbitMQ 4.3.8, Valkey 9.1.5) and ephemeral host ports                                                                                                                                                                                                       |
| `bench-local`      | 8/8        | 20,000 residents, 35,422 deliveries with light provider chaos: selection matches deliveries, 0 duplicate acceptances in both modes, DB matches ledgers, 7 `unknown`, 95% accepted in 144.1 s, with a 42.0 s quota minimum                                                                                                  |

## Verification layers

These test counts describe the release run. The suite on `main` has since gained retry classification tests.

- **Unit tests:** 315 tests across 30 files (`vp test run --project unit`).
- **Property-based tests (`fast-check`):**
  - 21 properties at 10,000 runs each in `core/` (delivery keys, attempt transitions, outcome transitions, provider result classification, token bucket, backoff, and the full protocol reference model in keyed and unkeyed modes), plus 2 canary checks in [core/model.test.ts](../core/model.test.ts) that must fail.
  - 300–500 runs on pure module properties outside `core/`: parcel union geometry (500 runs), fake-provider HTTP ledger invariants (300 runs), and benchmark minimum-time formula (300 runs).
  - 150–400 runs on container-backed properties: SQL-vs-TypeScript attempt differential (400 runs), SQL-vs-TypeScript receipt differential (200 runs), receipt convergence (150 runs), and Valkey token bucket (200 runs).
- **Formal model ([spec/delivery.qnt](../spec/delivery.qnt)):** Quint 0.35 simulation run by [spec/check.ts](../spec/check.ts) during `vp run verify` — 20,000 simulated runs (25 steps, fixed seed 1) for both `keyed` and `unkeyed` modes, plus a known-wrong canary (`unkeyedBlindRetry`) that must violate `atMostOneAcceptance`. Random simulation is used rather than exhaustive model checking.
- **Integration tests:** 92 tests across 12 files (`vp run test:int`) against real PostgreSQL/PostGIS, RabbitMQ, and Valkey containers via Testcontainers, including SQL-vs-TypeScript differential tests and Quint trace replays.
- **Static and structural gates:** Oxfmt, type-aware Oxlint (including React hooks and accessibility rules for `app/ui`), `tsc` 7.0.2 on both root and UI configs, ast-grep architectural rules with failing canaries, gitleaks secret scanning, workflow linting (`actionlint` and `zizmor`), and Terraform validation tests.
- **Benchmark:** The [benchmark report](benchmark.md) covers the local 20,000-resident run. There are no cloud measurements. The AWS Terraform is checked by `terraform validate` and mocked `terraform test` only and has never been applied.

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

Use Node.js 26.15.0, Vite+ and Docker with Compose. The pinned verification binaries target Linux x86-64. The browser test requires Chromium.

```sh
vp install
vp run verify
vp run test:int
vp exec playwright install --with-deps chromium
vp run proof --all --seed 1
```

The runner writes `proof/out/<commit>/<scenario>/<seed>/summary.json` next to the scenario artifacts. To replay the crash scenario with the seed from the table, run this command.

```sh
vp run proof crash-worker --seed 1765400001
```
