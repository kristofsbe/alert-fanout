<!-- draft: needs Gemini pass -->

# Proof

Every GitHub release carries `proof-pack.zip`: the `summary.json` of each proof scenario (commit, seed, image digests, assertions, timings), the scenarios' artifacts (provider ledgers, logs), and the test and model-check reports. The release workflow runs every gate and the full pack first and publishes nothing unless all of it is green.

- Latest pack: [proof-pack.zip](https://github.com/kristofsbe/alert-fanout/releases/latest/download/proof-pack.zip)
- Reproduce any result: `vp run proof <scenario> --seed <seed from summary.json>`

## Numbers

To be filled from the first release: scenarios and assertions, property runs, model-check samples, crash-test counts, and the AWS benchmark (time to 95% accepted against the quota minimum).

## What each layer proves

| Claim                                        | Enforced by                                                   | Proof                                                      |
| -------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------- |
| One delivery per alert, resident and channel | database `UNIQUE`                                             | integration tests                                          |
| At most one provider acceptance per key      | Quint model, reference model properties, failpoint kill tests | `spec/delivery.qnt`, `core/model.test.ts`, crash scenarios |
| Uncertain sends stay visible                 | attempt rules (`uncertain` flag)                              | `core/attempt.test.ts`, unkeyed crash scenario             |
| Receipts converge to the provider's truth    | `apply_receipt`, receipt-chaos property                       | receipt-chaos scenario                                     |
