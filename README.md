# Alert Fanout

A city operator in Mechelen needs to warn residents near a gas leak. The operator draws the affected streets on a map, sends one warning across SMS, email and push, then checks which deliveries need follow-up.

The demo uses synthetic residents and simulated providers. No real messages leave the system.

![The operator selects an area in Mechelen, sends a warning, watches progress across three channels and reviews failed deliveries.](docs/media/demo.gif)

[Watch the 24-second walkthrough](docs/media/demo.mp4) · [View a still](docs/media/overview.png) · [Run the demo](#run-the-demo)

The recording shows **2,183 deliveries**. A resident who signed up for SMS and email counts twice. Even when all the progress bars reach 100%, receipts can still arrive.

Look at the first SMS in the final screen. Its status is **accepted**, but its receipt says **failed**. The provider took the message and later reported that it could not deliver it.

## From map to message

![The API stores an alert in PostgreSQL. PostGIS selects addresses. A dispatcher publishes batches to RabbitMQ. Workers share quotas through Valkey. Provider receipts update the operator’s view.](docs/media/architecture.svg)

1. **Select addresses.** The React app [joins adjacent shapes](app/ui/src/area.ts) drawn in [Parcel Editor](https://github.com/kristofsbe/parcel-editor). The [Hono API](app/api/app.ts) on Node.js saves the alert and a background job together, then returns `202`. [PostGIS selects addresses](adapters/db/migrations/0004_fanout_outbox.sql) inside the area or on its boundary. The job honours each resident’s channel preferences.
2. **Queue the work.** For each group of residents, PostgreSQL saves the deliveries and the list of batches to publish in one transaction. This list is the outbox. The [dispatcher](app/dispatcher/main.ts) marks a batch published only after RabbitMQ confirms it. If the dispatcher crashes in between, the same batch can appear twice.
3. **Send and reconcile.** [Workers](app/worker/batch.ts) share a rate limit per channel through Valkey. A worker claims one queued delivery just before sending it. A repeated batch skips deliveries that another worker already claimed or completed. The API streams updated counts to the browser via server-sent events as workers report attempts and providers return receipts.

### What if the provider accepted a message just before the worker crashed?

The database might still say `sending`. Once the worker’s lease expires, the decision depends on the provider contract.

| Provider in the demo | Recovery                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| SMS and push         | Retry with the same key while attempts remain. The provider recognises the key and returns its original acceptance.               |
| Email                | The provider accepts repeats. Leave the send as `unknown` and show it to the operator. A receipt can still confirm what happened. |

The key identifies **one alert, one resident and one channel**. A provider that retains and deduplicates these keys accepts a message at most once per key. A separate submission creates a new alert. The [protocol](docs/design.md) covers timeouts, expired leases and delayed receipts.

## Run the demo

Use Node.js 26.15.0, [Vite+](https://viteplus.dev/) and Docker with Compose. Run these commands from the repository root.

```sh
vp install
vp run demo
```

Open the web address printed in the terminal. Select **Draw a parcel**, click around a few streets and choose **Finish parcel**. Check the shaded area on the resident map, enter a title and message, then choose **Send alert**. Compare **Delivery progress by channel** with **Unreachable deliveries**. The demo seeds 5,000 residents and deliberately simulates some failures.

The street map uses [OpenFreeMap](https://openfreemap.org/), [OpenMapTiles](https://openmaptiles.org/) and [OpenStreetMap data](https://www.openstreetmap.org/copyright). Use `vp run demo --blank` to skip external map requests. Press Ctrl+C to stop the processes and remove the demo containers and volumes.

## How to verify the behaviour

The [worker crash test](proof/scenarios/crash-worker.ts) kills the process after the provider accepts a message but before the worker records it. The SMS provider’s log shows two attempts and one acceptance. When a provider has no deduplication and sends no receipt, that delivery stays visible as unresolved.

| Question                                      | Implementation                                                            | Check                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Can a batch be published twice safely?        | [Outbox and dispatch](adapters/db/migrations/0004_fanout_outbox.sql)      | [Kill the dispatcher after confirmation](proof/scenarios/crash-dispatcher.ts)   |
| Can an old receipt undo a later result?       | [Database transitions](adapters/db/migrations/0003_attempts_receipts.sql) | [Duplicate and reorder receipts](proof/scenarios/receipt-chaos.ts)              |
| Do the counters match the underlying records? | [Progress calculations](app/ui/src/progress.ts)                           | [Compare Chromium, API, database and provider logs](proof/scenarios/ui-send.ts) |

The [v0.1.0 release archive](https://github.com/kristofsbe/alert-fanout/releases/download/v0.1.0/proof-pack.zip) contains ten scenario reports, test results, a browser recording and an OpenTelemetry trace for one alert. [Test results and method](docs/proof.md) also cover the [Quint model](spec/delivery.qnt) and the [TypeScript rules](core/attempt.ts).

After `vp install`, the full suite runs on Linux x86-64. The browser scenario needs Playwright Chromium.

```sh
vp run verify
vp run test:int
vp exec playwright install --with-deps chromium
vp run proof crash-worker --seed 1
vp run proof --all --seed 1
```

## Local benchmark

For 20,000 synthetic residents and 35,422 eligible deliveries, the simulated providers accepted 95% within **130.7 seconds**. The configured quotas alone would allow 95% in 42.0 seconds. Doubling the workers and quadrupling the quotas on the same host did not improve throughput.

The providers recorded **zero duplicate acceptances**. Seven email deliveries still showed `unknown` in the application because confirmation was missing. See the [seed 1 run and measurement method](docs/benchmark.md).

## Deployment scope

This is a local demonstration with one broker. A live service would need operator access controls, authenticated receipt callbacks, a way to prevent accidental resubmission, and [provider-specific checks](docs/fake-provider-contract.md) for retry and key retention rules. The [AWS Terraform](infra/terraform/README.md) has passed validation and mocked tests. It has never been deployed.

AI coding agents helped implement and test the service. An early version claimed a whole batch before sending. A crash left untouched emails marked `unknown`. That test led to the [per-delivery claim](adapters/db/migrations/0005_claim_for_send.sql).

[Engineering decisions](docs/decisions.md) · [MIT licence](LICENSE)
