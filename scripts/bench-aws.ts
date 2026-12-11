// The AWS benchmark run: `node scripts/bench-aws.ts <up|run|down|leftovers> [--dry-run]`
// (vp run bench:up | bench | bench:down | bench:leftovers).
//
//   up         terraform init; apply the ECR repository alone; build and push the image; apply the
//              rest; run the migration as a one-off ECS task (CHANNEL_MODES); wait for the services
//   run        the benchmark driver as a one-off ECS task; its result is read back from the log
//              stream into .tools/terraform-bench/out/
//   down       terraform destroy
//   leftovers  tag-based check plus the gaps the tags do not cover (infra/terraform/README.md)
//
// --dry-run prints every command and the generated tfvars and runs nothing. Without --dry-run the
// script refuses to run unless AF_BENCH_I_AM_KRISTOF=1 is set: it creates billed AWS resources
// with the caller's credentials. Terraform state and data directory live under
// .tools/terraform-bench/ (gitignored: the state holds the generated broker password).
//
// Settings (environment): AF_BENCH_OPERATOR_CIDR (your address, /24 or narrower; required for up
// and down), AF_BENCH_REGION (eu-west-1), AF_BENCH_IMAGE_TAG (git short SHA), AF_BENCH_RESIDENTS
// (300000), AF_BENCH_QUOTAS (worker rate/burst per channel), AF_BENCH_PLATFORM (linux/amd64).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
export const STATE_DIR = join(ROOT, ".tools", "terraform-bench");
const MODULE_DIR = join(ROOT, "infra", "terraform");

export type Subcommand = "up" | "run" | "down" | "leftovers";
export const SUBCOMMANDS: readonly Subcommand[] = ["up", "run", "down", "leftovers"];

export type BenchAwsConfig = {
  region: string;
  operatorCidr: string;
  imageTag: string;
  residents: number;
  /** Worker bucket per channel: rate per second and burst (QUOTA_RATE_PER_SECOND, QUOTA_BURST). */
  quotas: Record<"sms" | "email" | "push", { rate: number; burst: number }>;
  platform: "linux/amd64" | "linux/arm64";
  workersPerChannel: number;
  workerConcurrency: number;
};

export const CHANNEL_MODES = "sms=keyed,email=unkeyed,push=keyed";
const MODES = { sms: "keyed", email: "unkeyed", push: "keyed" } as const;
const CHANNELS = ["sms", "email", "push"] as const;
const PORT = 3000;
const INTERNAL = (role: string) => `http://${role}.alert-fanout.internal:${PORT}`;

/** A command; placeholders `{name}` are filled from earlier captures. */
export type RunStep = {
  kind: "run";
  label: string;
  argv: string[];
  env?: Record<string, string>;
  /** Store trimmed stdout under this name. */
  capture?: string;
  /** Feed this captured value on stdin. */
  stdinFrom?: string;
  /** Fail unless trimmed stdout equals this. */
  expect?: string;
  /** Leftover check: stdout must be an empty JSON list (or empty). */
  expectEmpty?: boolean;
  /** Also write the captured value to this file (kept if a later step fails). */
  saveTo?: string;
  /** Repeat until trimmed stdout equals `until`; fail after `deadlineS`. */
  poll?: { until: string; intervalS: number; deadlineS: number };
};

/** A command, a file to write, or the driver's result to pull out of its log. */
export type Step =
  | RunStep
  | { kind: "write"; label: string; path: string; content: string }
  | { kind: "extract-result"; label: string; from: string; outDir: string };

/** The fake providers' behaviour on AWS: the same light chaos as the local benchmark. */
export function providerChaos(rate: number, burst: number): Record<string, unknown> {
  return {
    ratePerSecond: Math.ceil(rate * 1.2),
    burst,
    latencyMs: { min: 20, max: 80 },
    failBeforeAccept: 0.005,
    failAfterAccept: 0.001,
    hangAfterAccept: 0,
    hangMs: 0,
    terminalFailed: 0.05,
    noReceipt: 0.005,
    duplicateReceipt: 0.02,
    reorderReceipts: 0.02,
    receiptDelayMs: { min: 50, max: 500 },
  };
}

type Service = {
  command: string[];
  desired_count: number;
  cpu: number;
  memory: number;
  environment?: Record<string, string>;
};

/**
 * The `services` map for the benchmark: the module defaults plus per-channel quotas, the fake
 * providers' SEED, RECEIPT_URL and chaos, and two task definitions with no running task
 * (desired_count 0) for the one-off migrate and bench tasks. Fake providers and the driver hold
 * the ledgers in memory, so they get more memory than the defaults.
 */
export function benchServices(c: BenchAwsConfig): Record<string, Service> {
  const node = (role: string) => ["node", `app/${role}/main.ts`];
  const services: Record<string, Service> = {
    api: { command: node("api"), desired_count: 1, cpu: 512, memory: 1024 },
    fanout: { command: node("fanout"), desired_count: 1, cpu: 512, memory: 1024 },
    dispatcher: { command: node("dispatcher"), desired_count: 1, cpu: 256, memory: 512 },
    receipts: { command: node("receipts"), desired_count: 1, cpu: 256, memory: 512 },
    reaper: { command: node("reaper"), desired_count: 1, cpu: 256, memory: 512 },
    migrate: {
      command: node("migrate"),
      desired_count: 0,
      cpu: 256,
      memory: 512,
      environment: { CHANNEL_MODES },
    },
    bench: { command: node("bench"), desired_count: 0, cpu: 2048, memory: 8192 },
  };
  CHANNELS.forEach((ch, i) => {
    const q = c.quotas[ch];
    services[`worker-${ch}`] = {
      command: node("worker"),
      desired_count: c.workersPerChannel,
      cpu: 512,
      memory: 1024,
      environment: {
        CHANNEL: ch,
        PROVIDER_MODE: MODES[ch],
        QUOTA_RATE_PER_SECOND: String(q.rate),
        QUOTA_BURST: String(q.burst),
        WORKER_CONCURRENCY: String(c.workerConcurrency),
      },
    };
    services[`fake-${ch}`] = {
      command: node("fake-provider"),
      desired_count: 1,
      cpu: 1024,
      memory: 4096,
      environment: {
        CHANNEL: ch,
        MODE: MODES[ch],
        SEED: String(i + 1),
        RECEIPT_URL: `${INTERNAL("api")}/receipts/${ch}`,
        CHAOS_JSON: JSON.stringify(providerChaos(q.rate, q.burst)),
      },
    };
  });
  return services;
}

export function tfvars(c: BenchAwsConfig): Record<string, unknown> {
  return {
    region: c.region,
    operator_cidr: c.operatorCidr,
    image_tag: c.imageTag,
    cpu_architecture: c.platform === "linux/arm64" ? "ARM64" : "X86_64",
    services: benchServices(c),
  };
}

const rel = (p: string) => relative(ROOT, p);
const BENCH_TIMEOUT_S = 5400;
const BENCH_RECEIPT_WAIT_S = 30;

export function buildPlan(sub: Subcommand, c: BenchAwsConfig): Step[] {
  const state = join(STATE_DIR, "terraform.tfstate");
  const varFile = join(STATE_DIR, "bench.tfvars.json");
  const tfEnv = {
    TF_DATA_DIR: join(STATE_DIR, "data"),
    TF_PLUGIN_CACHE_DIR: join(ROOT, ".tools", "terraform", "plugin-cache"),
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
  };
  const tf = (label: string, args: string[], extra: Partial<RunStep> = {}): RunStep => ({
    kind: "run",
    label,
    argv: ["terraform", `-chdir=${rel(MODULE_DIR)}`, ...args],
    env: tfEnv,
    ...extra,
  });
  const output = (name: string) =>
    tf(`read output ${name}`, ["output", `-state=${state}`, "-raw", name], { capture: name });
  const region = ["--region", c.region];
  const init = tf("terraform init (local state under .tools/terraform-bench)", [
    "init",
    "-input=false",
    "-lockfile=readonly",
  ]);
  const writeVars: Step = {
    kind: "write",
    label: "write tfvars (no secrets)",
    path: varFile,
    content: `${JSON.stringify(tfvars(c), null, 2)}\n`,
  };
  const apply = (label: string, target?: string) =>
    tf(label, [
      "apply",
      "-input=false",
      "-auto-approve",
      `-state=${state}`,
      `-var-file=${varFile}`,
      ...(target ? [`-target=${target}`] : []),
    ]);
  const network = () =>
    `awsvpcConfiguration={subnets=[{task_subnet_ids_csv}],securityGroups=[{task_security_group_id}],assignPublicIp=ENABLED}`;
  const subnetsCsv = tf(
    "read output task_subnet_ids",
    ["output", `-state=${state}`, "-json", "task_subnet_ids"],
    { capture: "task_subnet_ids_json" },
  );
  /**
   * A one-off task from a task definition, then wait for it and check its exit code. The ARN is
   * kept in .tools/terraform-bench/out/<family>-task-arn.txt. The wait polls describe-tasks to
   * `deadlineS`: the CLI waiter `tasks-stopped` gives up after 10 minutes.
   */
  const oneOff = (
    family: string,
    env: Record<string, string>,
    captureAs: string,
    deadlineS: number,
  ): [RunStep, RunStep, RunStep] => [
    {
      kind: "run",
      label: `run one-off task ${family}`,
      argv: [
        "aws",
        "ecs",
        "run-task",
        ...region,
        "--cluster",
        "{ecs_cluster_name}",
        "--launch-type",
        "FARGATE",
        "--task-definition",
        `alert-fanout-${family}`,
        "--network-configuration",
        network(),
        "--overrides",
        JSON.stringify({
          containerOverrides: [
            {
              name: family,
              environment: Object.entries(env).map(([name, value]) => ({ name, value })),
            },
          ],
        }),
        "--started-by",
        "bench-aws",
        "--tags",
        "key=project,value=alert-fanout",
        "key=purpose,value=recording",
        "--query",
        "tasks[0].taskArn",
        "--output",
        "text",
      ],
      capture: captureAs,
      saveTo: join(STATE_DIR, "out", `${family}-task-arn.txt`),
    },
    {
      kind: "run",
      label: `wait for ${family} to stop`,
      argv: [
        "aws",
        "ecs",
        "describe-tasks",
        ...region,
        "--cluster",
        "{ecs_cluster_name}",
        "--tasks",
        `{${captureAs}}`,
        "--query",
        "tasks[0].lastStatus",
        "--output",
        "text",
      ],
      poll: { until: "STOPPED", intervalS: 15, deadlineS },
    },
    {
      kind: "run",
      label: `${family} exit code is 0`,
      argv: [
        "aws",
        "ecs",
        "describe-tasks",
        ...region,
        "--cluster",
        "{ecs_cluster_name}",
        "--tasks",
        `{${captureAs}}`,
        "--query",
        "tasks[0].containers[0].exitCode",
        "--output",
        "text",
      ],
      expect: "0",
    },
  ];
  const services = Object.entries(benchServices(c))
    .filter(([, s]) => s.desired_count > 0)
    .map(([name]) => name);

  switch (sub) {
    case "up":
      return [
        writeVars,
        init,
        apply("apply step 1: the ECR repository only", "aws_ecr_repository.app"),
        output("ecr_repository_url"),
        {
          kind: "run",
          label: "ECR login token",
          argv: ["aws", "ecr", "get-login-password", ...region],
          capture: "ecr_password",
        },
        {
          kind: "run",
          label: "docker login to the registry",
          argv: [
            "docker",
            "login",
            "--username",
            "AWS",
            "--password-stdin",
            "{ecr_repository_url:host}",
          ],
          stdinFrom: "ecr_password",
        },
        {
          kind: "run",
          label: "build the image",
          argv: [
            "docker",
            "build",
            "--platform",
            c.platform,
            "-t",
            `{ecr_repository_url}:${c.imageTag}`,
            ".",
          ],
        },
        {
          kind: "run",
          label: "push the image",
          argv: ["docker", "push", `{ecr_repository_url}:${c.imageTag}`],
        },
        apply("apply step 2: everything else"),
        output("ecs_cluster_name"),
        output("task_security_group_id"),
        subnetsCsv,
        ...oneOff("migrate", { CHANNEL_MODES }, "migrate_task_arn", 900),
        // The waiter takes at most 10 services per call.
        ...[services.slice(0, 10), services.slice(10)]
          .filter((group) => group.length > 0)
          .map((group, i): RunStep => ({
            kind: "run",
            label: `wait for the services to be stable (${i + 1})`,
            argv: [
              "aws",
              "ecs",
              "wait",
              "services-stable",
              ...region,
              "--cluster",
              "{ecs_cluster_name}",
              "--services",
              ...group,
            ],
          })),
      ];
    case "run": {
      const quotas = CHANNELS.map((ch) => `${ch}=${c.quotas[ch].rate}/${c.quotas[ch].burst}`).join(
        ",",
      );
      const environment = {
        where: `AWS ${c.region}, ECS Fargate`,
        services: Object.fromEntries(
          Object.entries(benchServices(c)).map(([n, s]) => [
            n,
            { count: s.desired_count, cpu: s.cpu, memory: s.memory },
          ]),
        ),
        postgres: "RDS PostgreSQL 18, db.t4g.medium (module default)",
        rabbitmq: "Amazon MQ mq.m7g.medium, single instance",
        valkey: "ElastiCache Valkey 9.1, cache.t4g.micro",
      };
      const [start, wait, exitCode] = oneOff(
        "bench",
        {
          BENCH_API_URL: INTERNAL("api"),
          BENCH_QUOTAS: quotas,
          BENCH_RESIDENTS: String(c.residents),
          BENCH_TIMEOUT_S: String(BENCH_TIMEOUT_S),
          BENCH_RECEIPT_WAIT_S: String(BENCH_RECEIPT_WAIT_S),
          BENCH_LABEL: `AWS ${c.region}, ${c.residents} residents`,
          BENCH_ENVIRONMENT: JSON.stringify(environment),
        },
        "bench_task_arn",
        // Task start, image pull and seeding on top of the driver's own limits.
        BENCH_TIMEOUT_S + BENCH_RECEIPT_WAIT_S + 900,
      );
      return [
        output("ecs_cluster_name"),
        output("task_security_group_id"),
        subnetsCsv,
        start,
        wait,
        {
          kind: "run",
          label: "read the driver's log stream",
          argv: [
            "aws",
            "logs",
            "get-log-events",
            ...region,
            "--log-group-name",
            "/ecs/alert-fanout",
            "--log-stream-name",
            "bench/bench/{bench_task_arn:id}",
            "--start-from-head",
            "--query",
            "events[].message",
            "--output",
            "json",
          ],
          capture: "bench_log",
        },
        {
          kind: "extract-result",
          label: "write bench-result.json and bench-result.md",
          from: "bench_log",
          outDir: join(STATE_DIR, "out"),
        },
        exitCode,
      ];
    }
    case "down":
      return [
        writeVars,
        init,
        tf("terraform destroy", [
          "destroy",
          "-input=false",
          "-auto-approve",
          `-state=${state}`,
          `-var-file=${varFile}`,
        ]),
      ];
    case "leftovers": {
      const empty = (label: string, argv: string[]): Step => ({
        kind: "run",
        label,
        argv,
        expectEmpty: true,
      });
      return [
        empty("anything tagged project=alert-fanout", [
          "aws",
          "resourcegroupstaggingapi",
          "get-resources",
          ...region,
          "--tag-filters",
          "Key=project,Values=alert-fanout",
          "--query",
          "ResourceTagMappingList[].ResourceARN",
          "--output",
          "json",
        ]),
        empty("network interfaces left in the module's security groups (not tagged)", [
          "aws",
          "ec2",
          "describe-network-interfaces",
          ...region,
          "--filters",
          "Name=group-name,Values=alert-fanout-*",
          "--query",
          "NetworkInterfaces[].NetworkInterfaceId",
          "--output",
          "json",
        ]),
        empty("Route 53 hosted zone behind the Cloud Map namespace (not tagged)", [
          "aws",
          "route53",
          "list-hosted-zones-by-name",
          "--dns-name",
          "alert-fanout.internal",
          "--query",
          "HostedZones[?Name=='alert-fanout.internal.'].Id",
          "--output",
          "json",
        ]),
        empty("Cloud Map namespace", [
          "aws",
          "servicediscovery",
          "list-namespaces",
          ...region,
          "--query",
          "Namespaces[?Name=='alert-fanout.internal'].Id",
          "--output",
          "json",
        ]),
        empty("RDS-managed master secret (tagged by RDS, not by Terraform)", [
          "aws",
          "secretsmanager",
          "list-secrets",
          ...region,
          "--include-planned-deletion",
          "--filters",
          "Key=tag-key,Values=aws:rds:primaryDBInstanceArn",
          "--query",
          "SecretList[?contains(to_string(Tags), 'alert-fanout')].Name",
          "--output",
          "json",
        ]),
        empty("IAM roles (global, not regional)", [
          "aws",
          "iam",
          "list-roles",
          "--query",
          "Roles[?starts_with(RoleName, 'alert-fanout-')].RoleName",
          "--output",
          "json",
        ]),
        empty("CloudWatch log group", [
          "aws",
          "logs",
          "describe-log-groups",
          ...region,
          "--log-group-name-prefix",
          "/ecs/alert-fanout",
          "--query",
          "logGroups[].logGroupName",
          "--output",
          "json",
        ]),
        empty("ACTIVE task definitions (INACTIVE revisions stay, at no charge)", [
          "aws",
          "ecs",
          "list-task-definitions",
          ...region,
          "--family-prefix",
          "alert-fanout",
          "--status",
          "ACTIVE",
          "--query",
          "taskDefinitionArns",
          "--output",
          "json",
        ]),
        tf("local state lists no resource", ["state", "list", `-state=${state}`], {
          expectEmpty: true,
        }),
      ];
    }
  }
}

/** Fills `{name}`, `{name:host}` (first path segment) and `{name:id}` (after the last "/"). */
export function fill(arg: string, captured: Record<string, string>, dry: boolean): string {
  return arg.replace(/\{(\w+)(?::(host|id))?\}/g, (_m, name: string, mod?: string) => {
    if (name === "task_subnet_ids_csv") {
      if (dry && captured["task_subnet_ids_json"] === undefined) return "<task_subnet_ids>";
      return (JSON.parse(captured["task_subnet_ids_json"] ?? "[]") as string[]).join(",");
    }
    const v = captured[name];
    if (v === undefined) {
      if (dry) return `<${name}${mod ? `:${mod}` : ""}>`;
      throw new Error(`bench-aws: ${name} was not captured`);
    }
    if (mod === "host") return v.split("/")[0] ?? v;
    if (mod === "id") return v.slice(v.lastIndexOf("/") + 1);
    return v;
  });
}

const quote = (a: string) => (/^[\w@%+=:,./<>{}-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

/** The dry-run text: one line per command, with placeholders for values read at run time. */
export function renderPlan(steps: Step[]): string {
  const out: string[] = [];
  for (const s of steps) {
    out.push(`# ${s.label}`);
    if (s.kind === "write") {
      out.push(`cat > ${rel(s.path)} <<'EOF'`, s.content.trimEnd(), "EOF");
    } else if (s.kind === "extract-result") {
      out.push(`(extract the "bench result" log line from {${s.from}} into ${rel(s.outDir)}/)`);
    } else {
      // Absolute paths (terraform runs with -chdir) shown as <repo>/…, the same on every machine.
      const show = (v: string) => quote(v.split(ROOT).join("<repo>"));
      const env = Object.entries(s.env ?? {})
        .map(([k, v]) => `${k}=${show(v)}`)
        .join(" ");
      const cmd = s.argv.map((a) => show(fill(a, {}, true))).join(" ");
      const stdin = s.stdinFrom ? ` < <${s.stdinFrom}>` : "";
      const check = s.poll
        ? `   # poll every ${s.poll.intervalS} s until ${s.poll.until}, at most ${s.poll.deadlineS} s`
        : s.expect !== undefined
          ? `   # expect: ${s.expect}`
          : s.expectEmpty
            ? "   # expect: empty"
            : "";
      const save = s.saveTo ? `   # saved to ${rel(s.saveTo)}` : "";
      out.push(`${env ? `${env} ` : ""}${cmd}${stdin}${check}${save}`);
    }
  }
  return `${out.join("\n")}\n`;
}

function gitShortSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    return "local";
  }
}

export function configFromEnv(env: NodeJS.ProcessEnv, dry: boolean): BenchAwsConfig {
  const cidr = env["AF_BENCH_OPERATOR_CIDR"];
  if (!cidr && !dry)
    throw new Error("AF_BENCH_OPERATOR_CIDR is required (your address, e.g. 203.0.113.7/32)");
  const quotas: BenchAwsConfig["quotas"] = {
    sms: { rate: 500, burst: 50 },
    email: { rate: 360, burst: 36 },
    push: { rate: 300, burst: 30 },
  };
  for (const part of (env["AF_BENCH_QUOTAS"] ?? "").split(",").filter(Boolean)) {
    const m = /^(sms|email|push)=(\d+)\/(\d+)$/.exec(part.trim());
    if (!m?.[1] || !m[2] || !m[3])
      throw new Error(`AF_BENCH_QUOTAS: bad entry "${part}" (channel=rate/burst)`);
    quotas[m[1] as "sms"] = { rate: Number(m[2]), burst: Number(m[3]) };
  }
  const platform = env["AF_BENCH_PLATFORM"] ?? "linux/amd64";
  if (platform !== "linux/amd64" && platform !== "linux/arm64")
    throw new Error("AF_BENCH_PLATFORM: linux/amd64 or linux/arm64");
  return {
    region: env["AF_BENCH_REGION"] ?? "eu-west-1",
    operatorCidr: cidr ?? "<operator-cidr>",
    imageTag: env["AF_BENCH_IMAGE_TAG"] ?? gitShortSha(),
    residents: Number(env["AF_BENCH_RESIDENTS"] ?? 300_000),
    quotas,
    platform,
    workersPerChannel: 2,
    workerConcurrency: 48,
  };
}

/** Pulls the driver's one-line result out of its log stream. */
export function extractResult(logJson: string): { json: string; markdown: string } {
  const lines = JSON.parse(logJson) as string[];
  for (const line of lines.toReversed()) {
    if (!line.startsWith("{")) continue;
    const parsed = JSON.parse(line) as { msg?: string; result?: unknown };
    if (parsed.msg === "bench result" && parsed.result) {
      const start = lines.findIndex((l) => l.startsWith("### Benchmark"));
      const markdown =
        start >= 0
          ? lines
              .slice(start)
              .filter((l) => !l.startsWith("{"))
              .join("\n")
          : "";
      return { json: `${JSON.stringify(parsed.result, null, 2)}\n`, markdown: `${markdown}\n` };
    }
  }
  throw new Error('bench-aws: no "bench result" line in the driver\'s log (see the log stream)');
}

/**
 * Calls `read` every `intervalS` until it returns `until`; throws at `deadlineS` or after three
 * failed reads in a row. Returns the number of reads.
 */
export async function pollUntil(
  read: () => { ok: boolean; out: string },
  o: {
    until: string;
    intervalS: number;
    deadlineS: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<number> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = now() + o.deadlineS * 1000;
  let reads = 0;
  let failures = 0;
  let last = "";
  for (;;) {
    const r = read();
    reads++;
    if (r.ok) {
      failures = 0;
      last = r.out;
      if (r.out === o.until) return reads;
    } else if (++failures >= 3) {
      throw new Error(`3 failed reads in a row (last value: ${last || "none"})`);
    }
    if (now() >= end) {
      throw new Error(`not ${o.until} after ${o.deadlineS} s (last: ${last || "none"})`);
    }
    await sleep(o.intervalS * 1000);
  }
}

async function execute(steps: Step[]): Promise<void> {
  const captured: Record<string, string> = {};
  const leftovers: string[] = [];
  const { toolPath } = await import("./tools.ts");
  for (const s of steps) {
    console.log(`bench-aws: ${s.label}`);
    if (s.kind === "write") {
      mkdirSync(dirname(s.path), { recursive: true });
      writeFileSync(s.path, s.content);
      continue;
    }
    if (s.kind === "extract-result") {
      const r = extractResult(captured[s.from] ?? "[]");
      mkdirSync(s.outDir, { recursive: true });
      writeFileSync(join(s.outDir, "bench-result.json"), r.json);
      writeFileSync(join(s.outDir, "bench-result.md"), r.markdown);
      console.log(r.markdown);
      continue;
    }
    const [cmd, ...args] = s.argv.map((a) => fill(a, captured, false));
    const bin = cmd === "terraform" ? await toolPath("terraform") : (cmd ?? "");
    mkdirSync(join(STATE_DIR, "data"), { recursive: true });
    if (s.poll) {
      const reads = await pollUntil(() => {
        const p = spawnSync(bin, args, {
          cwd: ROOT,
          env: { ...process.env, ...s.env },
          stdio: ["ignore", "pipe", "inherit"],
          encoding: "utf8",
        });
        return { ok: p.status === 0, out: (p.stdout ?? "").trim() };
      }, s.poll).catch((err: unknown) => {
        throw new Error(
          `bench-aws: "${s.label}": ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      console.log(`bench-aws: ${s.poll.until} after ${reads} reads`);
      continue;
    }
    const r = spawnSync(bin, args, {
      cwd: ROOT,
      env: { ...process.env, ...s.env },
      input: s.stdinFrom ? captured[s.stdinFrom] : undefined,
      stdio: [
        s.stdinFrom ? "pipe" : "ignore",
        s.capture || s.expect || s.expectEmpty ? "pipe" : "inherit",
        "inherit",
      ],
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    if (r.status !== 0) throw new Error(`bench-aws: "${s.label}" failed (exit ${r.status})`);
    const stdout = (r.stdout ?? "").trim();
    if (s.capture) captured[s.capture] = stdout;
    if (s.saveTo) {
      mkdirSync(dirname(s.saveTo), { recursive: true });
      writeFileSync(s.saveTo, `${stdout}\n`);
      console.log(`bench-aws: ${stdout} (saved to ${rel(s.saveTo)})`);
    }
    if (s.expect !== undefined && stdout !== s.expect) {
      throw new Error(
        `bench-aws: "${s.label}": expected ${s.expect}, got ${stdout || "(nothing)"}`,
      );
    }
    if (s.expectEmpty) {
      const isEmpty = stdout === "" || stdout === "[]" || stdout === "null";
      if (!isEmpty) leftovers.push(`${s.label}: ${stdout}`);
    }
  }
  if (leftovers.length > 0) {
    throw new Error(`bench-aws: leftovers found:\n${leftovers.join("\n")}`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const sub = args.find((a) => !a.startsWith("-")) as Subcommand | undefined;
  const dry = args.includes("--dry-run");
  const unknown = args.filter((a) => a.startsWith("-") && a !== "--dry-run");
  if (!sub || !SUBCOMMANDS.includes(sub) || unknown.length > 0) {
    console.error(`usage: node scripts/bench-aws.ts <${SUBCOMMANDS.join("|")}> [--dry-run]`);
    process.exit(2);
  }
  if (!dry && process.env["AF_BENCH_I_AM_KRISTOF"] !== "1") {
    console.error(
      "bench-aws: refusing to run without --dry-run: this creates or deletes billed AWS resources. Set AF_BENCH_I_AM_KRISTOF=1 to run it for real.",
    );
    process.exit(2);
  }
  const steps = buildPlan(sub, configFromEnv(process.env, dry));
  if (dry) process.stdout.write(renderPlan(steps));
  else await execute(steps);
}
