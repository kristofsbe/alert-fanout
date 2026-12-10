# alert-fanout: agent guide

Claim: at most one provider acceptance per delivery key (alert, resident, channel) under worker crashes, where the provider deduplicates a key (keyed mode); in unkeyed mode an uncertain send is never blindly repeated and stays `unknown` until a receipt resolves it.

- Verify: `vp run verify` (format, lint, `tsc`, tests, ast-grep rules + canaries, gitleaks, workflow lint).
- Proof: `vp run proof <scenario> --seed N` (or `--all`, `--changed <ref>`, `--list`). Output in `proof/out/<sha>/<scenario>/<seed>/summary.json`.
- Done = `verify` exits 0 and the touched proof scenarios are green, with the summary attached to the PR.
- Layout: `core/` pure domain (no I/O imports, enforced), `adapters/` DB/broker/Valkey/provider clients, `app/` entry points, `contracts/` Zod schemas at the edge, `proof/` scenarios + runner, `lint/rules/` corrections ledger.
- Stop when: the same check fails 3 times with no new hypothesis, or the next step needs a credential, a cloud deploy or a new dependency without an ADR.
- If you were corrected, add an ast-grep rule (with a canary) or a test. Not a sentence here.
- Gate files (`.github/`, `lint/`, `proof/run.ts`, `proof/lib/`, `proof/scenarios/`, `spec/`, `scripts/`, tsconfig, `vite.config.ts`) change only in PRs labelled `gate-change`.

Fast-moving APIs:

- Hono 5: ESM only; adapters are `@hono/*` packages; `c.req.json()` returns `unknown` (parse with Zod); `c.json(undefined)` throws.
- Node 26 runs `.ts` directly (type stripping): relative imports need `.ts`; tsconfig `paths` are ignored; only erasable syntax (no enums, no parameter properties).
- TypeScript 7 has no JS compiler API: tools that need it (dependency-cruiser, knip) do not work.
- Vite+: `vp <builtin>` vs `vp run <task>`; tasks live in `vite.config.ts`.
