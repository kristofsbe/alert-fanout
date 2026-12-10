import { defineConfig } from "vite-plus";

const generated = ["proof/out/**", "lint/canaries/**", "lint/rule-tests/**", ".tools/**"];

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
    include: [
      "core/**/*.test.ts",
      "adapters/**/*.test.ts",
      "app/**/*.test.ts",
      "proof/**/*.test.ts",
      "lint/**/*.test.ts",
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
          "vp test run",
          "node lint/check.ts",
          "node scripts/secrets.ts",
          "node scripts/workflows-lint.ts",
        ],
        cache: false,
      },
      proof: {
        command: "node proof/run.ts",
        cache: false,
      },
      tools: {
        command: "node scripts/tools.ts",
        cache: false,
      },
    },
  },
});
