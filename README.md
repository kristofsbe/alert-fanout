<!-- draft: needs Gemini pass -->

# alert-fanout

<!-- docs/media/demo.gif goes here once recorded -->

An alerting service that warns everyone registered inside an area by SMS, email and push (synthetic residents only).

**Claim:** at most one provider acceptance per delivery key (alert, resident, channel), even when workers are killed at the worst moment, where the provider deduplicates a key. Where it does not, an uncertain send is never blindly repeated: it stays visible as `unknown` until a delivery receipt resolves it.

Status: under construction.

## Key numbers

To be filled from the first release.

## Proof

Each release has a proof-pack zip with every scenario's `summary.json` and the test reports. Summary and links: [docs/proof.md](docs/proof.md).

## Run it

```sh
vp install
vp run verify
vp run proof --list
```

## License

MIT
