import { defineConfig } from "vite-plus";

const generated = [
  ".claude/**",
  "proof/out/**",
  "lint/canaries/**",
  "lint/rule-tests/**",
  ".tools/**",
  // Written by the TanStack Router plugin on every UI dev/build run.
  "app/ui/src/routeTree.gen.ts",
];

export default defineConfig({
  lint: {
    ignorePatterns: generated,
    options: {
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        // The operator UI: React hook rules and accessibility checks on the JSX.
        files: ["app/ui/**/*.tsx"],
        plugins: ["react", "jsx-a11y"],
        rules: {
          "react/rules-of-hooks": "error",
          "react/exhaustive-deps": "error",
          "react/jsx-key": "error",
          "jsx-a11y/label-has-associated-control": "error",
          "jsx-a11y/control-has-associated-label": "error",
          "jsx-a11y/no-autofocus": "error",
          "jsx-a11y/no-noninteractive-tabindex": "error",
          "jsx-a11y/aria-props": "error",
          "jsx-a11y/aria-role": "error",
          "jsx-a11y/role-has-required-aria-props": "error",
          "jsx-a11y/html-has-lang": "error",
          "jsx-a11y/heading-has-content": "error",
        },
      },
    ],
  },
  fmt: {
    ignorePatterns: [...generated, "pnpm-lock.yaml"],
    printWidth: 100,
  },
  test: {
    // unit: pure and in-process tests, part of `verify`. int: needs Docker (Testcontainers), `vp run test:int`.
    projects: [
      {
        test: {
          name: "unit",
          include: ["{core,adapters,app,contracts,proof,lint,scripts}/**/*.test.ts"],
          exclude: ["**/*.int.test.ts", "**/node_modules/**"],
        },
      },
      {
        test: {
          name: "int",
          include: ["{core,adapters,app,contracts,proof}/**/*.int.test.ts"],
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
    ],
    passWithNoTests: true,
  },
  run: {
    tasks: {
      // One entry point. CI calls exactly these tasks from a clean checkout.
      verify: {
        command: [
          "vp check --deny-warnings",
          "tsc -p tsconfig.json",
          // The operator UI: DOM + JSX, bundler resolution (its own tsconfig).
          "tsc -p app/ui/tsconfig.json",
          "vp test run --project unit",
          "node lint/check.ts",
          "node spec/check.ts",
          "node scripts/secrets.ts",
          "node scripts/workflows-lint.ts",
          "node infra/terraform/check.ts",
        ],
        cache: false,
      },
      "test:int": {
        command: "vp test run --project int",
        cache: false,
      },
      proof: {
        command: "node proof/run.ts",
        cache: false,
      },
      "infra:check": {
        command: "node infra/terraform/check.ts",
        cache: false,
      },
      "proof:pack": {
        command: "node scripts/proof-pack.ts",
        cache: false,
      },
      // Operator UI against a local API (API_URL, default http://127.0.0.1:3000) on
      // http://localhost:4173. A production build plus `vite preview`: TanStack Start's dev server
      // needs a React Refresh plugin (@vitejs/plugin-react), which is not a dependency.
      "ui:dev": {
        command: ["vp build", "vp preview"],
        // TanStack Start's preview server finds the build relative to the working directory.
        cwd: "app/ui",
        cache: false,
      },
      "ui:build": {
        command: "vp build",
        cwd: "app/ui",
        cache: false,
      },
      tools: {
        command: "node scripts/tools.ts",
        cache: false,
      },
      // Benchmark (docs/benchmark.md). Local: the bench-local scenario at a chosen size
      // (`vp run bench:local --residents 300000`). AWS: each accepts --dry-run, and runs for real
      // only with AF_BENCH_I_AM_KRISTOF=1.
      // Local showcase: the whole system with synthetic residents; runs until Ctrl-C.
      demo: {
        command: "node app/demo/main.ts",
        cache: false,
      },
      "demo:record": {
        command: "node app/demo/record.ts",
        cache: false,
      },
      "bench:local": {
        command: "node scripts/bench-local.ts",
        cache: false,
      },
      "bench:up": {
        command: "node scripts/bench-aws.ts up",
        cache: false,
      },
      bench: {
        command: "node scripts/bench-aws.ts run",
        cache: false,
      },
      "bench:down": {
        command: "node scripts/bench-aws.ts down",
        cache: false,
      },
      "bench:leftovers": {
        command: "node scripts/bench-aws.ts leftovers",
        cache: false,
      },
    },
  },
});
