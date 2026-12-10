# Decisions

Short records: decisions (ADRs), spike results, deviations from the plan, and rejected agent changes.

## D1 · Toolchain entry point (2026-12-11)

- Vite+ 1.10.0 is the only entry point: `vp run verify | proof`. Node 26.15.0 pinned in `.node-version`, pnpm 12.28.0 in `packageManager`.
- gitleaks 8.30.1, actionlint 1.7.12 and zizmor 1.33.1 are not npm packages. `scripts/tools.ts` downloads them from their GitHub releases into `.tools/` and checks a pinned sha256 (cross-checked against the publishers' checksum files). No mise in this repo.
- `@hono/node-server` 2.1.11 (peer range `hono ^4 || ^5`); the plan did not pin it.

## D2 · Structure gate (2026-12-11)

- ast-grep rules live in `lint/rules/`, snippet tests in `lint/rule-tests/`, and a known-bad canary per rule in `lint/canaries/<rule-id>/<real path>`. `lint/check.ts` copies each canary into a scratch tree at its real path and requires the rule to fire, so a rule whose `files` glob no longer matches anything fails `verify`.

## D3 · Request validation (2026-12-11)

- Hono's built-in `validator("json", …)` with a Zod `safeParse`, not `@hono/zod-validator`: one dependency fewer, and the typed `hc` client still infers the body type.
- A body that is not JSON at all makes Hono's validator throw an `HTTPException(400)`; `onError` maps it to the same problem shape as a schema error.

## Spike 3 · Hono 5 + Zod through the real Node 26 entry point: PASS (2026-12-11)

- `node app/api/main.ts` runs with type stripping: no build step, no path aliases, relative imports with `.ts`.
- Typed `hc<AppType>` call works for `GET /health` and `POST /alerts` (202 body typed). `app/api/client.typetest.ts` holds `@ts-expect-error` cases for a wrong channel, a missing field, and a field that is not in the 202 body.
- Broken JSON, schema-invalid JSON (open ring, duplicate and unknown channel), an unknown top-level field and a `text/plain` body all return 400 with the problem shape.
- Standing proof: `vp run proof api-entry --seed 1`.
- Finding: tsrs (inside `vp check`) and `tsc` 7.0.2 can report the same error on different lines of a multi-line call. A `@ts-expect-error` above a multi-line expression then passes one checker and fails the other. Keep each expected-error case on one line.
- Fallback (Hono 4.13) not needed.
