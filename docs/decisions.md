# Decisions

The main design decisions cover delivery guarantees, queues, provider quotas and address selection. The implementation notes record which alternatives were tried and what the tests caught.

## D1 · Toolchain entry point (2026-12-11)

- Vite+ 1.10.0 is the only entry point: `vp run verify | proof`. Node 26.15.0 pinned in `.node-version`, pnpm 12.28.0 in `packageManager`.
- gitleaks 8.30.1, actionlint 1.7.12 and zizmor 1.33.1 are not npm packages. `scripts/tools.ts` downloads them from their GitHub releases into `.tools/` and checks a pinned sha256 (cross-checked against the publishers' checksum files). No mise in this repo.
- `@hono/node-server` 2.1.11 (peer range `hono ^4 || ^5`); the plan did not pin it.

## D2 · Structure gate (2026-12-11)

- ast-grep rules live in `lint/rules/`, snippet tests in `lint/rule-tests/`, and a known-bad canary per rule in `lint/canaries/<rule-id>/<real path>`. `lint/check.ts` copies each canary into a scratch tree at its real path and requires the rule to fire, so a rule whose `files` glob no longer matches anything fails `verify`.

## D3 · Request validation (2026-12-11)

- Hono's built-in `validator("json", …)` with a Zod `safeParse`, not `@hono/zod-validator`: one dependency fewer, and the typed `hc` client still infers the body type.
- A body that is not JSON at all makes Hono's validator throw an `HTTPException(400)`; `onError` maps it to the same problem shape as a schema error.

## Spike 3 · Hono 5 + Zod through the real Node 26 entry point: PASS (2026-12-11)

- `node app/api/main.ts` runs with type stripping: no build step, no path aliases, relative imports with `.ts`.
- Typed `hc<AppType>` call works for `GET /health` and `POST /alerts` (202 body typed). `app/api/client.typetest.ts` holds `@ts-expect-error` cases for a wrong channel, a missing field, and a field that is not in the 202 body.
- Broken JSON, schema-invalid JSON (open ring, duplicate and unknown channel), an unknown top-level field and a `text/plain` body all return 400 with the problem shape.
- Standing proof: `vp run proof api-entry --seed 1`.
- Finding: tsrs (inside `vp check`) and `tsc` 7.0.2 can report the same error on different lines of a multi-line call. A `@ts-expect-error` above a multi-line expression then passes one checker and fails the other. Keep each expected-error case on one line.
- Fallback (Hono 4.13) not needed.

## D4 · gate-guard and the default `pull_request_target` policy (2026-12-11)

- GitHub blocks `pull_request_target` on public repositories by default (default Actions event policy). gate-guard failed to start.
- Fix: a repository Actions policy scoped to `.github/workflows/gate-guard.yml` that allows only `pull_request_target`. All other workflows keep the default. gate-guard still checks out nothing and runs no PR code.

## D5 · Local images (2026-12-11)

- `postgis/postgis:18-3.6` ships PostgreSQL 18.6 and PostGIS 3.6.4; the plan named 18.7 and 3.6.3 (what RDS ships). The patch-level difference is accepted for local runs and CI; the proposed AWS benchmark would use the RDS versions. Images are pinned by digest in `compose.yaml`.
- RabbitMQ 4.3.8 (management image), Valkey 9.1.5.
- No fixed host ports: every service publishes an ephemeral port; the proof runner looks them up per Compose project.

## D6 · Geometry for targeting (2026-12-11)

- Area and resident locations are stored in EPSG:4326 and compared with `ST_Covers` (planar on lon/lat). Border points are included. At city scale the difference from a projected CRS is far below address precision, and a border fixture stays exact because no reprojection happens.

## D7 · Quint model and the `uncertain` flag (2026-12-11)

- `spec/delivery.qnt` (Quint 0.35) models workers, the reaper, crashes between the provider's answer and recording it, leases that expire under a live worker, and duplicated or reordered receipts. `vp run verify` simulates both modes (20,000 runs, 25 steps, fixed seed) and requires a known-wrong variant (blind resend in unkeyed mode) to break the claim.
- Model checking is by random simulation, not exhaustive (Apalache needs a JVM; not added).
- The model found a gap in the first design: in keyed mode an ambiguous attempt followed by 429s until the attempt limit ended as `failed`, although the provider had accepted the first attempt. Fix: a per-delivery `uncertain` flag; with it set, the end state is `unknown`, never `failed`. Invariant `failedIsReal` covers it.

## ADR 1 · "At most one acceptance per key", not exactly-once (2026-12-11)

- A sender cannot know whether a provider accepted a message when the response is lost (timeout, reset, 500 after acceptance). Exactly-once delivery to a phone is therefore not something this system can promise.
- What it can promise is stated per provider mode: with a provider that deduplicates an idempotency key, at most one acceptance per delivery key; without one, never a blind resend after an uncertain send, and every such send stays visible as `unknown` until a receipt or late confirmation resolves it.
- Proof: the Quint model (`spec/`), failpoint kill tests and the fake provider's ledger as oracle.

## ADR 2 · Keyed and unkeyed providers (2026-12-11)

- Many SMS and email APIs accept a client reference but do not deduplicate on it. Treating every provider as keyed would make the claim false for the common case.
- An uncertain send can be retried with the same key if the provider deduplicates it. Otherwise it stops at `unknown`. The trade-off is explicit: unkeyed mode can leave some residents unconfirmed rather than risk a duplicate.

## ADR 3 · RabbitMQ, not SQS (2026-12-11)

- Quorum queues with publisher confirms, `mandatory` returns, delivery limits and dead-lettering give the outbox a clear "published" point and make redelivery behaviour testable locally with the same broker.
- The untested Amazon MQ configuration targets the same RabbitMQ 4.3 series as local runs and CI.
- SQS would remove the broker to operate, but its visibility timeout and at-least-once semantics would need the same per-delivery state anyway, and it cannot run locally without an emulator.

## ADR 4 · Valkey for the shared provider quota (2026-12-11)

- Several workers share one provider quota. A token bucket in Valkey (one Lua script per take) gives one atomic counter for all workers; waits happen before the provider call instead of through 429s and requeues.
- Valkey is Redis-protocol compatible and is ElastiCache's current engine. A PostgreSQL quota row was the alternative; it would put a hot row on the database that already carries the delivery writes.

## ADR 5 · No Lambda, no durable-execution engine (2026-12-11)

- The fan-out is long-running, stateful work with a shared quota; it fits long-lived workers on ECS better than functions with per-invocation limits.
- Temporal, Restate, DBOS and similar engines would hide exactly the mechanics this repository is meant to show: the outbox, leases, idempotency keys and reconciliation from receipts.

## ADR 6 · Address-based targeting, not cell broadcast (2026-12-11)

- Public warning systems often use cell broadcast, which reaches every phone in a cell without knowing who it is. This project models the other part: messages to people registered at an address inside the area, on their chosen channels, with per-person delivery status.
- Operators can list failed and unresolved deliveries by registered address. A visitor with no registered address in the selected area falls outside this model.

## Initial review (2026-12-11)

Adopted: gate paths cover the gate implementation; proof selection uses both sides of renames and fails on deleted scenarios; the runner fails closed; exact status and body pairs for "no new acceptance"; stricter oracle; receipt schema ties status to sequence; rule 001 is an allowlist; `contracts/` type-checked; cleanup errors fail the run; chaos bounds validated; spike asserts the 202 body.
Parked:

- The `gate-change` label carries forward on later pushes. Changes to CI and verification scripts need a review of the final diff.
- The gitleaks path allowlist also applies to the history scan: those paths are gitignored and push protection is on.
- The PR files API caps at 3,000 files: no PR here comes near it.

## D8 · Fake provider: choices the contract leaves open (2026-12-11)

- Order per request: validate, quota, random draws, `failBeforeAccept`, keyed lookup. Replays and conflicts use quota and can also get a 503.
- The ledger decides everything when the request arrives; latency and hangs only delay the response. The acceptance exists before the 202 is sent.
- One seeded generator with fixed draw counts per request kind (documented in `app/fake-provider/ledger.ts`), so changing one rate never shifts later draws.
- A receipt counts as emitted once the receiver answers 2xx; `pendingReceipts` includes copies in flight or retrying. A duplicate is exactly one extra copy.
- `occurredAt` is the scheduled send time, so a reordered `sent` receipt has a later `occurredAt` than the terminal one.
- Message and receipt ids are deterministic from seed and reset generation; a provider restarted with the same seed repeats them. Scenarios do not restart providers against a database that outlives them.

## D9 · An existing outcome settles the attempt (2026-12-11)

- The PR #10 verifier found two places where the TS rules and the Quint model disagreed when a receipt had already arrived for a `sending` delivery: keyed ambiguous results (TS retried, Quint accepted) and 429/503 at the attempt limit with `uncertain` set (Quint stayed `unknown`).
- Rule now in both, and in `docs/design.md`: an existing outcome proves acceptance, so any worker result or reaped lease for the current `sending` attempt ends `accepted`.

## D10 · Broker adapter findings (2026-12-11)

- rabbitmq-client 5.2 declares a publisher `onReturn` option but never calls it. The publisher listens to the `basic.return` event and waits one more turn after the confirm, so a returned message is never reported as published.
- Consumers declare their queue passively: a mismatched active declare fails and retries forever.
- RabbitMQ 4.3 counts a redelivery after a dead connection in `x-delivery-count`, so a message that keeps crashing its worker is dead-lettered after the limit. Per-delivery state in the database keeps the rest of its batch safe.
- Queues dead-letter `at-least-once` with `x-overflow: reject-publish`. Changing the delivery limit of an existing queue needs a new queue name.

## D11 · Database layer review (2026-12-11)

- The PR #12 verifier found a deadlock: concurrent batch claims and the reaper locked shared progress-counter rows in different orders. All of them now lock deliveries in counter-row order.
- A lease that ends exactly at `now` counts as expired, as in `core/attempt.ts`.
- `af_app` passes the clock (`p_now`, lease deadlines) to the functions, so it could reap a lease that is still live. Kept: the protocol stays safe (the delivery becomes uncertain; keyed retries with the same key, unkeyed stops at `unknown`), and tests drive time explicitly.

## D12 · Operator UI dependencies (2026-12-11)

- `app/ui` is a pnpm workspace package: TanStack Start 1.170.1 with TanStack Router 1.171.0 (the version Start pins), React and react-dom 19.3.1, `@types/react` 19.3.3 and `@types/react-dom` 19.3.0 (type checking only).
- `@kristofsbe/parcel-editor` 0.2.1 comes from its GitHub release tarball, pinned by URL and sha256 (checked against the release's SHA256SUMS); nothing for it comes from npm. It brings maplibre-gl 6.22.0, terra-draw 1.40.0, terra-draw-maplibre-gl-adapter 1.5.0 and proj4 2.23.0.
- `@playwright/test` 1.65.2 for the `ui-send` proof scenario; CI installs Chromium before the proof job.
- The browser calls `/api` on its own origin and the UI server forwards it, so the API needs no CORS.
- The area sent to the API is the exact union of the drawn parcels (shared edges dropped), because the database refuses an invalid MultiPolygon.
- Not added: `@vitejs/plugin-react` (hot reload in development only); `vp run ui:dev` is a build plus preview.

## D13 · Tracing: OpenTelemetry API and a minimal SDK, file export only (2026-12-11)

- One alert produces one W3C trace across the API, fan-out, dispatcher, channel workers and fake providers. The traceparent is stored on the alert (`alerts.trace_parent`, migration 0007), carried in AMQP message headers and sent as an HTTP header to the provider.
- Dependencies: `@opentelemetry/api` 1.10.0, `@opentelemetry/core` 3.1.2 (W3C trace-context propagator), `@opentelemetry/sdk-trace` 3.1.2 (tracer provider, simple span processor). `@opentelemetry/sdk-trace-base` is deprecated on npm and its latest 2.x does not support api 1.10, so it is not used.
- No OTLP exporter, collector or context manager: `app/telemetry.ts` appends finished spans as JSON lines to `OTEL_SPANS_FILE`, and parents are passed explicitly. With the variable unset no SDK starts and nothing changes (the benchmark runs without it). `core/` and the adapters stay free of OpenTelemetry; adapters take plain headers.
- The `alert-send` proof checks that every span of the alert shares one trace id, covers every service, and has its parent in the trace; it writes `trace.json` to the proof pack.
- Not traced: receipts and the reaper. A batch redriven from a DLQ loses its headers and starts outside the trace.

## Release review (2026-12-11)

- Release: the build job runs with `contents: read` and refuses a tag whose commit is not on `main`; only the publish job gets `contents: write`. A tag ruleset blocks updating or deleting `v*` tags.
- Proof pack: `scripts/proof-pack.ts` packs one proof run (one `runId`) that covers every scenario in `proof/scenarios/`, at HEAD from a clean worktree, with each scenario's required artifacts and the unit, integration and Quint reports. Output from other runs of the same commit stays out of the zip.
- `bench-aws.ts` polls each one-off task with `describe-tasks` to a deadline (driver: 5,400 s plus the receipt wait plus 900 s for start-up; migration: 900 s) instead of the CLI waiter, which stops after 10 minutes. Each task ARN is kept in `.tools/terraform-bench/out/<family>-task-arn.txt`.
- Unreachable list: a delivery whose receipt says `failed` is listed next to `failed` and `unknown` attempts, in the API and the UI.
- Proof coverage: `alert-send`, `ui-send` and `bench-local` run the whole stack, so any runtime path, manifest, the lockfile or `compose.yaml` selects them (`proof/coverage.test.ts`).
- ECS: runtime services log in as `af_app` from their own secret; only `migrate` and `bench` get the owner login.
- Mode safety: a worker does not trust `PROVIDER_MODE` alone. At startup it reads the provider's live channel and mode (`GET /v1/health`) and exits 1 on any mismatch with `CHANNEL`, `PROVIDER_MODE` or `channel_settings`. Every send carries `Expected-Provider-Mode`; the provider answers a missing or different value with `412 mode_mismatch` before anything else, so nothing is accepted. The worker treats it as a configuration error: the delivery goes back to `queued(n+1)` as not sent and the process exits 1. Sends already in flight are refused too, so each can use one attempt; one already on its last attempt ends `failed`. Real providers have no such header; this holds against the fake-provider contract.

- Dead letters: RabbitMQ 4.3 quorum queues do not count `basic.nack(requeue=true)` in `x-delivery-count`; `basic.reject(requeue=true)` and a dead connection do (checked in `broker.int.test.ts`). The consumer classifies handler errors (`core/failure.ts`). A transient error (connection, timeout, Postgres class 08, 57P01-57P03, 53300, 40001, 40P01, Valkey socket) holds the message un-acked and retries the handler in-process with capped exponential backoff (250 ms to 15 s). After a hold budget (5 min, under the 30 min consumer timeout) or on close it goes back with `basic.nack`, so an outage spends no deliveries. Other errors keep the delivery limit and the DLQ. An unknown error counts as permanent, so a poison message is still dead-lettered; one that only ever fails with a transient-looking error is retried at the backoff cap indefinitely (accepted). Redrive: `node app/redrive/main.ts <queue|all>` republishes with a confirm, then acks on the DLQ; duplicates are harmless because handlers are idempotent per delivery.

- Local showcase: `vp run demo` starts the whole system on one machine with synthetic residents and runs until Ctrl-C (`app/demo/`). The API gains `GET /residents?bbox` (at most 5,000 residents, lowest ids first, `truncated` when more lie inside) and `GET /alerts/:id` (the stored area) for a second map of resident dots next to the parcel editor, built with the editor's exported `useMapLibre`. The basemap is OpenFreeMap's keyless positron style in the demo; tests, proofs and CI use the editor's offline blank style. The raw recorder `vp run demo:record` overwrites the edited walkthrough in `docs/media/demo.gif` and `docs/media/demo.mp4`.

### Parked review findings

Out of scope for the demo release; recorded, not built.

- Bench counts: compare the eligible key set rather than counts, measure latency from the first acceptance per key, count duplicates across all ledgers, tie results to run and host.
- Quint: check in real Quint traces and replay their states; make the negative canary require an invariant counterexample, not any non-zero exit.
- `ui-send`: compare the posted area with the union expected from the input corners, with a synthetic resident in the excluded corner.
- Fake-provider restart: a restarted provider loses its key history (ids derive from seed and reset generation). The at-most-once guarantee holds within one provider lifetime.
