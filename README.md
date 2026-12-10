<!-- draft: needs Gemini pass -->

# alert-fanout

An alerting service that warns everyone registered inside an area by SMS, email and push (synthetic residents only).

**Claim:** at most one provider acceptance per delivery key (alert, resident, channel), even when workers are killed at the worst moment, where the provider deduplicates a key. Where it does not, an uncertain send is never blindly repeated: it stays visible as `unknown` until a delivery receipt resolves it.

Status: under construction.

## Run it

```sh
vp install
vp run verify
vp run proof --list
```

## License

MIT
