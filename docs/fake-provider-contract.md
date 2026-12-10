# Fake-provider contract

The fake providers stand in for an SMS, an email and a push provider. One process per channel. The proof scenarios use their ledger as the independent oracle: what the provider accepted is counted there, not in the alert-fanout database. Schemas: `contracts/fake-provider.ts`.

## Modes

|                             | keyed                                                                                      | unkeyed                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `Idempotency-Key` header    | required, deduplicated                                                                     | required, recorded, not deduplicated                                              |
| Same key sent twice         | one acceptance; the retry gets `200 { replayed: true }` with the first `providerMessageId` | two acceptances (two messages reach the resident)                                 |
| Same key, different payload | `409 key_conflict`, nothing accepted                                                       | accepted again                                                                    |
| Claim this mode supports    | at most one acceptance per key, even with blind retries                                    | at most one acceptance per key only if the sender never retries an uncertain send |

Keyed mode stores key and acceptance in one step (one map write in a single-threaded process), so a concurrent retry of the same key either sees the first acceptance or is the first acceptance.

## Send: `POST /v1/messages`

Request: `Idempotency-Key: <64 hex>` header and `SendMessageRequest` body. `clientReference` is the same delivery key; the provider echoes it in every receipt.

| Response                                     | Meaning                                | Ledger                                      |
| -------------------------------------------- | -------------------------------------- | ------------------------------------------- |
| `202 SendMessageAccepted`                    | accepted                               | acceptance + attempt `accepted`             |
| `200 SendMessageAccepted { replayed: true }` | keyed duplicate                        | attempt `replayed`                          |
| `400 invalid_request`                        | bad body or header                     | attempt `invalid`                           |
| `409 key_conflict`                           | keyed, same key, other payload         | attempt `key_conflict`                      |
| `429 rate_limited` + `Retry-After`           | over the provider quota                | attempt `rate_limited`                      |
| `503 unavailable`                            | failed before acceptance               | attempt `failed_before_accept`              |
| `500 internal`                               | **ambiguous**: accepted, then failed   | acceptance + attempt `accepted_then_failed` |
| no response before the client timeout        | **ambiguous**: accepted, response held | acceptance + attempt `accepted_then_hung`   |

Only a 2xx proves acceptance. Only a 4xx or 503 proves non-acceptance. Anything else is uncertain.

## Receipts

The provider sends receipts to the configured `receiptUrl` with `POST` and a `Receipt` body. It retries on any non-2xx (at least once delivery). Per accepted message:

- The terminal outcome (`delivered` or `failed`) is fixed at acceptance from the seed and stored in the ledger. Every terminal receipt for that message carries this outcome. A share of messages (`noReceipt`) never gets a receipt.
- `sent` has `sequence` 1, the terminal receipt `sequence` 2. With `reorderReceipts`, `sent` is emitted after the terminal receipt.
- With `duplicateReceipt`, a receipt is emitted again with the same `receiptId`.
- Receipts are delayed by `receiptDelayMs`; they may arrive before the worker records the acceptance.
- In unkeyed mode a duplicate send creates a second message with its own `providerMessageId` and receipts; both carry the same `clientReference`.

Receiver rules this contract implies (enforced in the database by `apply_receipt`): ignore a `receiptId` already applied; ignore a lower `sequence` after a higher one; the first terminal status for a delivery wins; a later contradictory terminal receipt is logged, not applied.

## Ledger and control (test-only)

- `GET /v1/ledger` returns `Ledger`: every attempt, every acceptance with its authoritative outcome, and the number of receipts still pending.
- `POST /v1/_control` with `ControlRequest`: set mode, seed and chaos, pause or resume receipts, reset.
- `GET /v1/health` returns 200 once the provider accepts requests.

## Oracle checks the proof scenarios make

- Keyed: for every key, `acceptances` with that key ≤ 1.
- Unkeyed: every key with 2 or more acceptances is a duplicate the system caused; the claim allows 0.
- Every acceptance in the ledger is accepted or `unknown` in the database (never `failed` or `queued`).
- After all receipts are flushed, each delivery's outcome in the database equals the ledger's `terminalStatus` for its acceptance (`null` stays without outcome).
