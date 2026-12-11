# Design: delivery protocol

The rules every component follows. The Quint model (`spec/delivery.qnt`) and the SQL functions implement these; `core/` holds the pure version used by property tests.

## Identifiers

- **Delivery key** = lowercase hex SHA-256 of `"{alertId}:{residentId}:{channel}"`. Branded `DeliveryIdempotencyKey`. Sent to the provider as `Idempotency-Key` and as `clientReference`. Unique in `deliveries`.
- One delivery row per (alert, resident, channel): `UNIQUE (alert_id, resident_id, channel)` + `ON CONFLICT DO NOTHING`.

## Geometry

- The API takes the area as GeoJSON in WGS84 (`contracts/alerts.ts`). It is stored frozen on the alert as `geometry(MultiPolygon, 4326)`.
- Residents are `geometry(Point, 4326)` with a GiST index. Selection is `ST_Covers(alert.area, resident.location)`: residents exactly on the border are included.

## Two states per delivery

`attempt` is written only by `record_attempt`, `outcome` only by `apply_receipt`. The app role has no `UPDATE` on these columns.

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
- `accepted`, `failed` are terminal. `unknown` is terminal unless a receipt arrives; it stays visible.
- A poison delivery (it keeps crashing the worker) is bounded by `attempt_no`: past the limit it becomes `failed` (or `unknown` if `uncertain`), so its batch still completes.

### Outcome

From receipts only. `null` → `sent` → `delivered | failed`.

- A `receiptId` already applied is ignored.
- A lower `sequence` after a higher one is ignored (stale).
- The first terminal outcome wins; a later contradictory terminal receipt is logged, not applied.
- A receipt may arrive before the worker records `accepted`. It is applied to the outcome; the attempt follows the rules above.
- A receipt for an `unknown` attempt also moves the attempt to `accepted`.

## Flow

1. `POST /alerts`: one transaction inserts the alert (frozen area, content, channels) and its fan-out job; returns 202.
2. Fan-out worker: claims the job with a lease; in chunks by resident id, `INSERT … SELECT … ST_Covers` into `deliveries` and the batch rows (outbox, 200–500 deliveries per batch and channel) in one transaction with the job's cursor.
3. Dispatcher: claims unpublished batches with a lease (`FOR UPDATE SKIP LOCKED`), publishes to the channel's quorum queue with `mandatory`, waits for the confirm, and marks the batch published only after a confirm without a return. Failpoint `after_broker_confirm` sits between confirm and that update: a crash there republishes the batch, which is harmless.
4. Channel worker: for each delivery in the batch that is `queued`, claim it, take a token from the provider's Valkey bucket (rate-limit waits happen here, not via nack), call the provider with the key, record the result. Failpoint `after_provider_accept` sits between the provider's 2xx and `record_attempt`. Ack the message only after every delivery this worker claimed from it has a durable state other than `sending` (accepted, failed, unknown, or a recorded retry it then finished). Deliveries it could not claim (another worker holds them) are left to that worker or the reaper.
5. Receipts: the fake provider posts to `POST /receipts/:channel`; the API validates, publishes to the `receipts` queue (confirmed) and returns 202; the receipt consumer calls `apply_receipt`.
6. Reaper: periodically applies the lease-expiry rows of the attempt table.
7. Progress: counters sharded per (alert, channel, shard) are updated inside `record_attempt` and `apply_receipt`; the API sums them and streams them over SSE.

## Claim and limits

- Keyed mode: at most one provider acceptance per delivery key, with crashes at either failpoint, redelivery, and duplicate or reordered receipts.
- Unkeyed mode: no automatic resend after an ambiguous result. Each such delivery stays `unknown` until a receipt resolves it; the count of unresolved ones is reported with its denominator.
- Not claimed: exactly-once delivery to a resident's phone; anything about provider behaviour beyond the contract in `docs/fake-provider-contract.md`.
