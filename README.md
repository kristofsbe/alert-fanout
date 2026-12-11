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

Operator UI (`app/ui`, TanStack Start with the parcel editor) against an API on `http://127.0.0.1:3000`, served on `http://localhost:4173`:

```sh
API_URL=http://127.0.0.1:3000 vp run ui:dev
```

The browser calls the API under `/api` on the UI's own origin; the UI server forwards those requests to `API_URL`. `vp run proof ui-send` runs it end to end in Chromium (once: `pnpm exec playwright install chromium`).

## License

MIT
