<!-- draft: needs Gemini pass -->

# Proof

Every GitHub release carries `proof-pack.zip`: the `summary.json` of each proof scenario (commit, seed, image digests, assertions, timings), the scenarios' artifacts (provider ledgers, logs), and the test and model-check reports. The release workflow runs every gate and the full pack first and publishes nothing unless all of it is green.

- Latest pack: [proof-pack.zip](https://github.com/kristofsbe/alert-fanout/releases/latest/download/proof-pack.zip)
- Reproduce any result: `vp run proof <scenario> --seed <seed from summary.json>`

## Numbers

From the full proof pack on `main` at `5c76dc8` (CI seed 1488349441). The first release's pack will carry the same set.

| Scenario                                 | Assertions        | What it pins                                                                                                                                                                                                    |
| ---------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alert-send`                             | 18/18             | 2,001 residents (one on the border), 782 inside the area, 1,375 deliveries over keyed sms/push and unkeyed email with provider chaos; 0 duplicate acceptances; every database acceptance matches a ledger entry |
| `crash-worker`                           | 26/26             | worker killed after the provider accepted: keyed = exactly 2 ledger attempts and 1 acceptance; unkeyed = `unknown` until the receipt; the no-receipt case stays visible (1 of 90)                               |
| `crash-dispatcher`                       | 13/13             | dispatcher killed after the broker confirm: the batch is consumed twice, each of 120 deliveries has exactly 1 acceptance                                                                                        |
| `receipt-chaos`                          | 30/30             | 3 rounds of 80 deliveries with duplicate, reordered, early and refused receipts; outcomes equal the provider's truth; counters equal a recount                                                                  |
| `ui-send`                                | 19/19             | the operator UI draws two parcels, sends, and shows final counters equal to the API and a recount (881 deliveries)                                                                                              |
| `api-entry`, `fake-provider`, `stack-up` | 14/14, 28/28, 4/4 | entry point and validation, the fake provider's contract, the local stack                                                                                                                                       |

Other layers:

- 185 unit tests; 19 fast-check properties at 10,000 runs on pure code (reference model of the protocol included), smaller stated run counts for database-backed properties (150–500).
- Quint model `spec/delivery.qnt`: 20,000 simulated runs per mode; a known-wrong variant must break the claim.
- 78 integration tests against real PostgreSQL/PostGIS, RabbitMQ and Valkey, including a SQL-versus-TypeScript differential test of the delivery rules.
- AWS benchmark (time to 95% accepted against the quota minimum): see `docs/benchmark.md` once the recording run is done.

## What each layer proves

| Claim                                        | Enforced by                                                   | Proof                                                      |
| -------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------- |
| One delivery per alert, resident and channel | database `UNIQUE`                                             | integration tests                                          |
| At most one provider acceptance per key      | Quint model, reference model properties, failpoint kill tests | `spec/delivery.qnt`, `core/model.test.ts`, crash scenarios |
| Uncertain sends stay visible                 | attempt rules (`uncertain` flag)                              | `core/attempt.test.ts`, unkeyed crash scenario             |
| Receipts converge to the provider's truth    | `apply_receipt`, receipt-chaos property                       | receipt-chaos scenario                                     |
