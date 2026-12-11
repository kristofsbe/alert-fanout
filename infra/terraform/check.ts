// Static check of the recording infrastructure: fmt, init without a backend, validate, and an
// offline plan against mocked providers.
// Never talks to AWS: no real plan or apply, and no credentials reach Terraform.
// Usage: node infra/terraform/check.ts   (vp run infra:check)
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { toolPath } from "../../scripts/tools.ts";

const root = resolve(import.meta.dirname, "../..");
const moduleDir = import.meta.dirname;
const stateDir = join(root, ".tools", "terraform");
const pluginCache = join(stateDir, "plugin-cache");
mkdirSync(pluginCache, { recursive: true });

// Every test file mocks every provider and configures no real one, so `terraform test` has no
// provider that could call AWS, whatever the environment holds.
const testsDir = join(moduleDir, "tests");
for (const file of readdirSync(testsDir).filter((f) => f.endsWith(".tftest.hcl"))) {
  const text = readFileSync(join(testsDir, file), "utf8");
  for (const provider of ["aws", "random"]) {
    if (!new RegExp(`^mock_provider\\s+"${provider}"`, "m").test(text)) {
      throw new Error(`infra: tests/${file} must declare mock_provider "${provider}"`);
    }
  }
  if (/^\s*provider\s+"/m.test(text)) {
    throw new Error(`infra: tests/${file} configures a real provider; use mock_provider`);
  }
}

// AWS_* and TF_* from the caller are dropped (credentials, profiles, TF_VAR_* overrides,
// TF_CLI_ARGS* that could filter or skip tests).
const env: NodeJS.ProcessEnv = {};
for (const [key, value] of Object.entries(process.env)) {
  if (!key.startsWith("AWS_") && !key.startsWith("TF_")) env[key] = value;
}
Object.assign(env, {
  // No ~/.terraformrc: no dev_overrides or other provider sources.
  TF_CLI_CONFIG_FILE: "/dev/null",
  // .terraform/ lives under .tools/, not in the module: nothing generated next to the sources.
  TF_DATA_DIR: join(stateDir, "data"),
  // Providers are downloaded once; later runs link them from the cache.
  TF_PLUGIN_CACHE_DIR: pluginCache,
  TF_IN_AUTOMATION: "1",
  TF_INPUT: "0",
  CHECKPOINT_DISABLE: "1",
  // No credential source at all: if a check ever configured the real provider, it would fail
  // instead of reaching an account.
  AWS_CONFIG_FILE: "/dev/null",
  AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
  AWS_EC2_METADATA_DISABLED: "true",
  // And should a call be made anyway, it goes to a closed local port, not to AWS.
  AWS_ENDPOINT_URL: "http://127.0.0.1:9",
});

const terraform = await toolPath("terraform");
const run = (args: string[]): void => {
  execFileSync(terraform, args, { cwd: moduleDir, env, stdio: "inherit" });
};

run(["fmt", "-check", "-recursive", "-diff"]);
// -lockfile=readonly: fail instead of rewriting .terraform.lock.hcl when it does not match.
run(["init", "-backend=false", "-input=false", "-lockfile=readonly", "-no-color"]);
run(["validate", "-no-color"]);
// Offline plan against mocked providers (tests/*.tftest.hcl): every run uses `command = plan`
// and mock_provider, so nothing is configured against AWS.
run(["test", "-no-color"]);
console.log("infra: terraform fmt, init (no backend), validate and mocked-plan tests clean");
