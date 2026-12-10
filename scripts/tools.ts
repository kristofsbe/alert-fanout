// Downloads pinned, checksum-verified binaries for the gates that are not npm packages.
// Usage: node scripts/tools.ts            (ensure all)
//        import { toolPath } from "./tools.ts"
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Tool = {
  version: string;
  url: string;
  sha256: string;
  /** Path of the binary inside the archive. */
  member: string;
  /** Archive format; tar.gz unless stated. */
  archive?: "zip";
};

// linux-x64 only: desk-1 and ubuntu-latest. Checksums cross-checked against the publishers' checksum files.
const TOOLS = {
  gitleaks: {
    version: "8.30.1",
    url: "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz",
    sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
    member: "gitleaks",
  },
  actionlint: {
    version: "1.7.12",
    url: "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz",
    sha256: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
    member: "actionlint",
  },
  zizmor: {
    version: "1.33.1",
    url: "https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz",
    sha256: "3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43",
    member: "zizmor",
  },
  terraform: {
    version: "1.17.3",
    url: "https://releases.hashicorp.com/terraform/1.17.3/terraform_1.17.3_linux_amd64.zip",
    sha256: "c020da3e2b9e6ab1484119034bfe4233aa2b1669fc10e2455edded020ccd0510",
    member: "terraform",
    archive: "zip",
  },
} as const satisfies Record<string, Tool>;

export type ToolName = keyof typeof TOOLS;

const root = resolve(import.meta.dirname, "..");
const binDir = join(root, ".tools", "bin");

export async function toolPath(name: ToolName): Promise<string> {
  const tool: Tool = TOOLS[name];
  const target = join(binDir, `${name}-${tool.version}`);
  if (existsSync(target)) return target;
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error(
      `${name}: pinned binary is linux-x64 only; install ${name} ${tool.version} yourself`,
    );
  }
  const res = await fetch(tool.url);
  if (!res.ok) throw new Error(`${name}: download failed with HTTP ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  const digest = createHash("sha256").update(body).digest("hex");
  if (digest !== tool.sha256) {
    throw new Error(`${name}: sha256 mismatch (got ${digest}, want ${tool.sha256})`);
  }
  const work = mkdtempSync(join(tmpdir(), `af-${name}-`));
  try {
    if (tool.archive === "zip") {
      const archive = join(work, "archive.zip");
      writeFileSync(archive, body);
      execFileSync("unzip", ["-q", archive, tool.member, "-d", work]);
    } else {
      const archive = join(work, "archive.tar.gz");
      writeFileSync(archive, body);
      execFileSync("tar", ["-xzf", archive, "-C", work, tool.member]);
    }
    mkdirSync(binDir, { recursive: true });
    // Copy next to the target, then rename: an interrupted run never leaves a partial binary.
    copyFileSync(join(work, tool.member), `${target}.part`);
    chmodSync(`${target}.part`, 0o755);
    renameSync(`${target}.part`, target);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return target;
}

if (import.meta.main) {
  for (const name of Object.keys(TOOLS) as ToolName[]) {
    const path = await toolPath(name);
    const head = readFileSync(path).subarray(0, 4).toString("latin1");
    console.log(
      `${name} ${TOOLS[name].version} ${head === "\x7fELF" ? "ok" : "not an ELF binary"} (${path})`,
    );
  }
}
