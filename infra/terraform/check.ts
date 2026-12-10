// Static check of the recording infrastructure: fmt, init without a backend, validate, and an
// offline plan against mocked providers.
// Never talks to AWS: no real plan or apply, and no credentials reach Terraform.
// Usage: node infra/terraform/check.ts   (vp run infra:check)
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { toolPath } from "../../scripts/tools.ts";

const root = resolve(import.meta.dirname, "../..");
const moduleDir = import.meta.dirname;
const stateDir = join(root, ".tools", "terraform");
const pluginCache = join(stateDir, "plugin-cache");
mkdirSync(pluginCache, { recursive: true });

const env: NodeJS.ProcessEnv = {};
for (const [key, value] of Object.entries(process.env)) {
  if (!key.startsWith("AWS_")) env[key] = value;
}
Object.assign(env, {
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
