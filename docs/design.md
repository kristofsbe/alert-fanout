# Delivery protocol

A provider can accept an SMS and later report a delivery failure. The system needs to preserve both facts. The attempt records whether the provider took responsibility for the message. The outcome records what happened afterwards.

The [Quint model](../spec/delivery.qnt) simulates the protocol. Tests compare the [TypeScript rules](../core/attempt.ts) with the [PostgreSQL transitions](../adapters/db/migrations/0003_attempts_receipts.sql).

## Identifiers

- **Delivery key** = lowercase hex SHA-256 of `"{alertId}:{residentId}:{channel}"`. Branded `DeliveryIdempotencyKey`. Sent to the provider as `Idempotency-Key` and as `clientReference`. Unique in `deliveries`.
- One delivery row per (alert, resident, channel): `UNIQUE (alert_id, resident_id, channel)` + `ON CONFLICT DO NOTHING`.

## Geometry

- The API takes the area as GeoJSON in WGS84 (`contracts/alerts.ts`). It is stored frozen on the alert as `geometry(MultiPolygon, 4326)`.
- Residents are `geometry(Point, 4326)` with a GiST index. Selection is `ST_Covers(alert.area, resident.location)`: residents exactly on the border are included.

## Two states per delivery

The database controls both states. A worker records its attempt through `record_attempt`. A receipt can also resolve an uncertain attempt. Only `apply_receipt` sets the outcome. The app role has no `UPDATE` on these columns.

### Attempt

Ordered by `(attempt_no, rank)`; every write moves forward in that order.

| From                       | To                                                | When                                                                                                  | Writer                   |
| -------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------ |
| `queued(n)`                | `sending(n)` + lease                              | worker claims it (compare-and-set)                                                                    | worker                   |
| `sending(n)`               | `accepted(n)`                                     | provider 2xx (202, or 200 replayed)                                                                   | worker                   |
| `sending(n)`               | `queued(n+1)`                                     | definite non-acceptance (429, 503, 412 `mode_mismatch`) and attempts left; on 412 the worker stops    | worker                   |
| `sending(n)`               | `queued(n+1)`                                     | keyed mode, ambiguous result (500, timeout, reset) and attempts left: retry with the same key is safe | worker                   |
| `sending(n)`               | `failed(n)`                                       | 400 `invalid_request`, or definite non-acceptance with no attempts left, and not `uncertain`          | worker                   |
| `sending(n)`               | `unknown(n)`                                      | as the row above, but `uncertain`                                                                     | worker                   |
| `sending(n)`               | `unknown(n)` (or `accepted` if an outcome exists) | 409 `key_conflict`: the key already has an acceptance; no retry; sets `uncertain`                     | worker                   |
| `sending(n)`               | `unknown(n)`                                      | unkeyed mode, ambiguous result: never resend; keyed mode, ambiguous result with no attempts left      | worker                   |
| `sending(n)` lease expired | `queued(n+1)` + new outbox batch                  | keyed mode, attempts left                                                                             | reaper                   |
| `sending(n)` lease expired | `unknown(n)`                                      | unkeyed mode; keyed mode with no attempts left                                                        | reaper                   |
| `unknown(n)`               | `accepted(n)`                                     | a correlated receipt arrives, or the worker's late 2xx                                                | `apply_receipt` / worker |

- `uncertain` is a per-delivery flag, set on any ambiguous result or reaped lease. It never resets. `failed` is only reported when no attempt can have been accepted.
- A write for an older `attempt_no` than the current one is rejected and logged (the stale worker lost its lease).
- When an outcome already exists, any worker result or reaped lease for the current `sending` attempt ends `accepted` (the receipt proves acceptance): no retry, no `unknown`, no `failed`.
- `accepted`, `failed` are terminal. `unknown` stays visible until a receipt or a late acceptance resolves it.
- The attempt limit bounds retries of a delivery. A batch that repeatedly crashes the consumer can hit RabbitMQ’s separate delivery limit first and require redrive.

### Outcome

A receipt can change the outcome from `null` to `sent`, then to `delivered` or `failed`. A terminal receipt can also arrive first and skip `sent`.

- Repeated receipt IDs for the same channel are ignored.
- A lower `sequence` after a higher one is ignored (stale).
- The first terminal outcome wins; a later contradictory terminal receipt is logged, not applied.
- A receipt may arrive before the worker records `accepted`. It is applied to the outcome; the attempt follows the rules above.
- A receipt for an `unknown` attempt also moves the attempt to `accepted`.

## How one alert moves through the system

![Outbound batches and the return path for delivery receipts](media/architecture.svg)

1. **API.** `POST /alerts` commits the area, message, channel settings and background job together. The API returns `202` once they are durable.
2. **Fan-out.** A worker leases the job. The [chunk query](../adapters/db/migrations/0004_fanout_outbox.sql) selects residents by ID, creates their eligible deliveries and batches, then advances the cursor in the same transaction. Batch size is configurable per run.
3. **Dispatch.** A dispatcher leases unpublished batches with `FOR UPDATE SKIP LOCKED`. It publishes each batch to a RabbitMQ quorum queue with `mandatory` routing. It marks the batch published only after a confirmation with no return. A crash at `after_broker_confirm` causes the batch to be published again.
4. **Send.** For each queued delivery, a worker takes a token from the channel’s Valkey bucket, then [claims the delivery](../adapters/db/migrations/0005_claim_for_send.sql). Waiting for quota costs no lease time. It sends with the delivery key and records the result. The test hook `after_provider_accept` kills the worker between a successful provider response and the database write. The consumer acknowledges a batch once its own deliveries have settled. Other workers or the lease reaper handle outstanding claims.
5. **Receipts.** The API validates `POST /receipts/:channel` and publishes to the receipts queue. After confirmation it returns `202`. A consumer calls `apply_receipt`. The [receipt lookup](../adapters/db/migrations/0006_accepted_pmid_from_receipt.sql) preserves the provider’s message ID even if the receipt arrived before the worker timed out.
6. **Recovery.** The reaper checks expired leases and applies the same rules as an ambiguous send, as shown in the attempt table.
7. **Progress.** Each transition updates counters in the same transaction. Counters are split across eight rows per alert and channel to limit write contention. The API sums them and streams changes to the operator through server-sent events.

## Failures and dead letters

Every work queue (`deliveries.<channel>`, `receipts`) is a quorum queue with a delivery limit (`DEFAULT_DELIVERY_LIMIT`, 10) and its own `<queue>.dlq` (`adapters/broker/topology.ts`). The consumer helper (`adapters/broker/consumer.ts`) splits handler failures in two (`core/failure.ts`):

- **Transient**: a dependency is unreachable or restarting (connection refused or reset, timeouts, Postgres connection errors, SQLSTATE class 08, 57P01-57P03, 53300, serialization and deadlock failures, Valkey socket errors). The message stays un-acked and the handler runs again after a capped exponential backoff (default 250 ms to 15 s). After the hold budget (default 5 min, well under the broker's 30 min consumer timeout) or on shutdown, the message goes back with `basic.nack(requeue=true)`, which RabbitMQ 4.3 does not count as a delivery. This retry path does not consume the delivery limit. A worker crash still counts against it. Held messages fill the prefetch, so the rest of the queue waits untouched until the dependency is back.
- **Permanent**: anything else (a bug, a mode mismatch). Requeued with `basic.reject`, which counts, and dead-lettered on the last allowed delivery. A crash mid-handler also counts. The batch handler reports its failed deliveries as one `AggregateError`: transient only if all of them are.

The dispatcher, fan-out and reaper do not consume from a queue. They catch errors, wait and poll again, and a lost lease hands their work to the next poll.

### Redrive

`node app/redrive/main.ts <queue>... [--limit N]` (`<queue>`: `deliveries.sms`, `deliveries.email`, `deliveries.push`, `receipts`, or `all`; env `RABBITMQ_*` or `AMQP_URL`) moves the messages in `<queue>.dlq` back to `<queue>`. In the stack it runs as a one-off task, like the migration.

- When: a DLQ is not empty. Outstanding deliveries can stay `queued` or a receipt can remain unapplied until the message is processed. Find the cause in the consumer logs (`verdict: "dead_letter"`) and fix it first (deploy the fix, correct `channel_settings` or `PROVIDER_MODE`); otherwise the messages go back to the DLQ after the delivery limit.
- How: each message is published again to its queue (confirmed) and only then acked on the DLQ. At most the DLQ depth seen at the start is moved, so a message that fails again is not looped. A body that does not parse stays in the DLQ. The tool logs `moved` and `kept` per queue.
- Why it is safe: a crash between the publish and the ack leaves the message in both queues, and running the tool twice does the same. Both are harmless because the handlers are idempotent per delivery. The batch handler sends only deliveries it can claim from `queued` with a compare-and-set, so a delivery already `accepted`, `failed`, `unknown` or held by another worker is not sent again. A retry after an ambiguous result uses the same delivery key, so in keyed mode the provider deduplicates it, and in unkeyed mode the delivery is `unknown` and never claimed again. `apply_receipt` ignores a receipt id it has already applied.

## Scope of the guarantee

- A keyed provider accepts each delivery key at most once while it retains the key. A restart of the simulated provider clears that history. The crash tests restart workers and dispatchers while keeping the providers running.
- An unkeyed provider may accept repeats. An ambiguous send stays `unknown` until a matching receipt or late acceptance resolves it. The system never resends it automatically.
- Two independent submissions create two alerts with distinct delivery keys. The [provider contract](fake-provider-contract.md) cannot guarantee delivery to a handset.
