# Fake-provider contract

The demo runs one simulated provider per channel. Each keeps its own log of attempts, acceptances and outcomes. Tests compare these logs with the application database to catch missing or duplicate sends. The [request and response schemas](../contracts/fake-provider.ts) define the HTTP contract.

## Modes

|                             | keyed                                                                                      | unkeyed                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `Idempotency-Key` header    | required, deduplicated                                                                     | required, recorded, not deduplicated                                              |
| Same key sent twice         | one acceptance; the retry gets `200 { replayed: true }` with the first `providerMessageId` | two acceptances, each with its own outcome                                        |
| Same key, different payload | `409 key_conflict`, nothing accepted                                                       | accepted again                                                                    |
| Claim this mode supports    | at most one acceptance per key, even with blind retries                                    | at most one acceptance per key only if the sender never retries an uncertain send |

In keyed mode, a single map write records the key and its acceptance. Concurrent retries see the first acceptance. The map is in memory. Restarting a simulated provider clears its history, so tests keep providers running through worker crashes.

The mode is live: `POST /v1/_control` can change it. A sender never trusts its own configuration alone:

- `GET /v1/health` returns `ProviderHealth` `{ status: "ok", channel, mode }` with the live values. A channel worker reads it at startup and refuses to start (exit 1) if the channel or the mode is not its `CHANNEL` and `PROVIDER_MODE`.
- Every send carries `Expected-Provider-Mode: keyed|unkeyed`, the mode the sender relies on. A missing or different value gets `412 mode_mismatch` before the key, the body or the quota are looked at: nothing is accepted. The worker records the refusal and stops with exit code 1. If attempts remain, the delivery goes back to `queued` for a correctly configured worker.

## Send: `POST /v1/messages`

Request: `Idempotency-Key: <64 hex>` and `Expected-Provider-Mode: <mode>` headers and `SendMessageRequest` body. `clientReference` is the same delivery key; the provider echoes it in every receipt.

| Response                                                    | Meaning                                                       | Ledger                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------- |
| `202 SendMessageAccepted`                                   | accepted                                                      | acceptance + attempt `accepted`             |
| `200 SendMessageAccepted { replayed: true }`                | keyed duplicate                                               | attempt `replayed`                          |
| `400 { error: "invalid_request", attemptSeq }`              | bad body or header                                            | attempt `invalid`                           |
| `412 { error: "mode_mismatch", attemptSeq, providerMode }`  | expected mode missing or not the live mode; checked first     | attempt `mode_mismatch`                     |
| `409 { error: "key_conflict", attemptSeq }`                 | keyed, the key already has an acceptance with another payload | attempt `key_conflict`                      |
| `429 { error: "rate_limited", attemptSeq }` + `Retry-After` | over the provider quota                                       | attempt `rate_limited`                      |
| `503 { error: "unavailable", attemptSeq }`                  | failed before acceptance                                      | attempt `failed_before_accept`              |
| `500 { error: "internal", attemptSeq }`                     | **ambiguous**: accepted, then failed                          | acceptance + attempt `accepted_then_failed` |
| no response before the client timeout                       | **ambiguous**: accepted, response held                        | acceptance + attempt `accepted_then_hung`   |

### How workers interpret a response

- A 2xx response with a valid `SendMessageAccepted` body confirms acceptance. A correlated receipt can also establish acceptance independently of the HTTP response.
- Only these exact pairs prove that **this attempt** added no acceptance: `400` + `invalid_request`, `412` + `mode_mismatch`, `429` + `rate_limited`, `503` + `unavailable`, each with a body that parses as `SendMessageError` (it carries the ledger's `attemptSeq`). They say nothing about earlier attempts of the same key.
- Everything else is uncertain: `409 key_conflict` (the key already has an acceptance), `500`, any other status, any body that does not parse (for example a load balancer's error page), a reset connection or a timeout.

## Receipts

Receipt ids are unique per provider instance (one instance per channel). The provider sends receipts to the configured `receiptUrl` with `POST` and a `Receipt` body. It retries on any non-2xx (at least once delivery). Per accepted message:

- The terminal outcome (`delivered` or `failed`) is fixed at acceptance from the seed and stored in the ledger. Every terminal receipt for that message carries this outcome. A share of messages (`noReceipt`) never gets a receipt.
- `sent` always has `sequence` 1 and a terminal receipt `sequence` 2 (the schema rejects other pairs). With `reorderReceipts`, `sent` is emitted after the terminal receipt.
- With `duplicateReceipt`, a receipt is emitted again with the same `receiptId`.
- Receipts are delayed by `receiptDelayMs`; they may arrive before the worker records the acceptance.
- In unkeyed mode a duplicate send creates a second message with its own `providerMessageId` and receipts; both carry the same `clientReference`.

Receiver rules this contract implies (enforced in the database by `apply_receipt`): ignore a `receiptId` already applied; ignore a lower `sequence` after a higher one; the first terminal status for a delivery wins; a later contradictory terminal receipt is logged, not applied.

## Ledger and control (test-only)

- `GET /v1/ledger` returns `Ledger`: every attempt, every acceptance with its authoritative outcome, and the number of receipts still pending.
- `POST /v1/_control` with `ControlRequest`: set mode, seed and chaos, pause or resume receipts, reset.
- `GET /v1/health` returns 200 with `ProviderHealth` (live channel and mode) once the provider accepts requests.

## Oracle checks the proof scenarios make

The ledger must be non-empty and exactly as expected, so a system that skips the provider cannot pass.

- Keyed: for every key, acceptances with that key ≤ 1.
- Unkeyed: every key with 2 or more acceptances is a duplicate the system caused; the claim allows 0.
- Every delivery the database reports as `accepted` has a ledger acceptance with the same key and `providerMessageId`; no `accepted` without one.
- Every ledger acceptance is `accepted` or `unknown` in the database (never `failed` or `queued`).
- Crash fixtures pin exact numbers: attempts per key and result, acceptances per key, and the final attempt state per key.
- Unkeyed fixtures pin the visible `unknown` state before receipts are released, and again after the flush for the no-receipt case.
- After all receipts are flushed, each delivery's outcome in the database equals the ledger's `terminalStatus` for its acceptance (`null` stays without outcome).
