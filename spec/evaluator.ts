// Installs Quint's Rust evaluator before `quint run` needs it. Quint itself looks the release up
// through the GitHub API without a token, which shared CI runners hit the rate limit on
// ("Release v0.8.0 not found"). This downloads the pinned archive from the release download URL
// instead, checks its SHA-256 and unpacks it where Quint looks first. Other platforms keep
// Quint's own download.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const EVALUATOR_VERSION = "v0.8.0";
const PINNED: Record<string, { asset: string; sha256: string }> = {
  "linux-x64": {
    asset: "quint_evaluator-x86_64-unknown-linux-gnu.tar.gz",
    sha256: "774020b648a887f511d040fd564a8223c62a996b80f8dc50ea24d8630235be51",
  },
};

/** The evaluator version the installed Quint package asks for. */
export function quintEvaluatorVersion(root: string): string {
  const file = resolve(root, "node_modules/@informalsystems/quint/dist/src/rust/binaryManager.js");
  const m = /QUINT_EVALUATOR_VERSION = '([^']+)'/.exec(readFileSync(file, "utf8"));
  if (m?.[1] === undefined) throw new Error(`no QUINT_EVALUATOR_VERSION in ${file}`);
  return m[1];
}

export async function ensureEvaluator(root: string): Promise<void> {
  const wanted = quintEvaluatorVersion(root);
  if (wanted !== EVALUATOR_VERSION) {
    throw new Error(
      `Quint wants evaluator ${wanted}; update EVALUATOR_VERSION and the pinned hashes in spec/evaluator.ts`,
    );
  }
  const pin = PINNED[`${process.platform}-${process.arch}`];
  if (pin === undefined) return;
  const home = process.env["QUINT_HOME"] ?? join(homedir(), ".quint");
  const dir = join(home, `rust-evaluator-${EVALUATOR_VERSION}`);
  if (existsSync(join(dir, "quint_evaluator"))) return;

  const url = `https://github.com/quint-co/quint/releases/download/evaluator%2F${EVALUATOR_VERSION}/${pin.asset}`;
  let body: Buffer | undefined;
  for (let attempt = 1; body === undefined; attempt++) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt === 3) throw new Error(`evaluator download failed: ${String(err)}`);
      await new Promise((r) => setTimeout(r, 2_000 * attempt));
    }
  }
  const digest = createHash("sha256").update(body).digest("hex");
  if (digest !== pin.sha256) throw new Error(`evaluator archive sha256 ${digest} != ${pin.sha256}`);

  // Unpack next to the target and move it into place, so a parallel run never sees half a directory.
  mkdirSync(home, { recursive: true });
  const tmp = mkdtempSync(join(home, ".evaluator-"));
  try {
    writeFileSync(join(tmp, pin.asset), body);
    const out = join(tmp, "out");
    mkdirSync(out);
    execFileSync("tar", ["-xzf", join(tmp, pin.asset), "-C", out]);
    if (!existsSync(join(out, "quint_evaluator")))
      throw new Error("archive has no quint_evaluator");
    if (!existsSync(join(dir, "quint_evaluator"))) {
      rmSync(dir, { recursive: true, force: true });
      renameSync(out, dir);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`quint: installed Rust evaluator ${EVALUATOR_VERSION} (sha256 checked)`);
}
