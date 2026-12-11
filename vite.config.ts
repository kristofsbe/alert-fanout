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
      tools: {
        command: "node scripts/tools.ts",
        cache: false,
      },
    },
  },
});
