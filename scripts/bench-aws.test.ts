// The AWS benchmark's command builder, checked from its dry-run output. Nothing here runs a
// command or reaches AWS.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  benchServices,
  buildPlan,
  CHANNEL_MODES,
  configFromEnv,
  extractResult,
  fill,
  pollUntil,
  renderPlan,
  ROOT,
  type BenchAwsConfig,
  type Step,
} from "./bench-aws.ts";

const config: BenchAwsConfig = {
  region: "eu-west-1",
  operatorCidr: "203.0.113.7/32",
  imageTag: "abc123",
  residents: 300_000,
  quotas: {
    sms: { rate: 500, burst: 50 },
    email: { rate: 360, burst: 36 },
    push: { rate: 300, burst: 30 },
  },
  platform: "linux/amd64",
  workersPerChannel: 2,
  workerConcurrency: 48,
};

const commands = (steps: Step[]) =>
  steps.flatMap((s) => (s.kind === "run" ? [s.argv.join(" ")] : []));

describe("bench-aws up", () => {
  const steps = buildPlan("up", config);
  const text = renderPlan(steps);
  const cmds = commands(steps);

  it("keeps Terraform's state and data directory under .tools/terraform-bench", () => {
    for (const s of steps) {
      if (s.kind !== "run" || s.argv[0] !== "terraform") continue;
      expect(s.env?.["TF_DATA_DIR"]).toBe(join(ROOT, ".tools/terraform-bench/data"));
      const state = s.argv.find((a) => a.startsWith("-state="));
      if (state)
        expect(state).toBe(`-state=${join(ROOT, ".tools/terraform-bench/terraform.tfstate")}`);
    }
    expect(text).toContain("-state=<repo>/.tools/terraform-bench/terraform.tfstate");
    expect(text).not.toContain(ROOT);
  });

  it("applies in two steps: ECR first, then image build and push, then everything else", () => {
    const at = (needle: string) => cmds.findIndex((c) => c.includes(needle));
    const ecr = at("-target=aws_ecr_repository.app");
    const push = at("docker push {ecr_repository_url}:abc123");
    const full = cmds.findIndex((c) => c.includes(" apply ") && !c.includes("-target="));
    expect(ecr).toBeGreaterThan(at(" init "));
    expect(
      at("docker build --platform linux/amd64 -t {ecr_repository_url}:abc123 ."),
    ).toBeGreaterThan(ecr);
    expect(push).toBeGreaterThan(ecr);
    expect(full).toBeGreaterThan(push);
    expect(at("run-task")).toBeGreaterThan(full);
  });

  it("logs in to ECR through stdin, never with the password on the command line", () => {
    const login = steps.find(
      (s) => s.kind === "run" && s.argv[0] === "docker" && s.argv[1] === "login",
    );
    expect(login).toMatchObject({ stdinFrom: "ecr_password" });
    expect(text).toContain(
      "docker login --username AWS --password-stdin <ecr_repository_url:host>",
    );
  });

  it("runs the migration as a one-off task with CHANNEL_MODES and checks its exit code", () => {
    const run = cmds.find((c) => c.includes("run-task") && c.includes("alert-fanout-migrate"));
    expect(run).toContain(`"name":"CHANNEL_MODES","value":"${CHANNEL_MODES}"`);
    expect(run).toContain("assignPublicIp=ENABLED");
    expect(run).toContain("key=project,value=alert-fanout");
    expect(CHANNEL_MODES).toBe("sms=keyed,email=unkeyed,push=keyed");
    expect(
      steps.some((s) => s.kind === "run" && s.expect === "0" && s.argv.includes("describe-tasks")),
    ).toBe(true);
  });

  it("waits for the running services in groups of at most 10", () => {
    const waits = steps.filter((s) => s.kind === "run" && s.argv.includes("services-stable"));
    expect(waits.length).toBe(2);
    for (const w of waits) {
      if (w.kind !== "run") continue;
      const services = w.argv.slice(w.argv.indexOf("--services") + 1);
      expect(services.length).toBeLessThanOrEqual(10);
      expect(services).not.toContain("migrate");
      expect(services).not.toContain("bench");
    }
  });

  it("writes tfvars with no credential and the variables Terraform has no default for", () => {
    const write = steps.find((s) => s.kind === "write");
    if (write?.kind !== "write") throw new Error("no tfvars step");
    expect(write.path).toBe(join(ROOT, ".tools/terraform-bench/bench.tfvars.json"));
    const vars = JSON.parse(write.content) as Record<string, unknown>;
    expect(vars).toMatchObject({ operator_cidr: "203.0.113.7/32", image_tag: "abc123" });
    expect(write.content).not.toMatch(/password|secret|token|credential/i);
  });
});

describe("bench services", () => {
  const s = benchServices(config);

  it("matches the worker modes with the providers and CHANNEL_MODES", () => {
    for (const [ch, mode] of [
      ["sms", "keyed"],
      ["email", "unkeyed"],
      ["push", "keyed"],
    ] as const) {
      expect(s[`worker-${ch}`]?.environment?.["PROVIDER_MODE"]).toBe(mode);
      expect(s[`fake-${ch}`]?.environment?.["MODE"]).toBe(mode);
      expect(CHANNEL_MODES).toContain(`${ch}=${mode}`);
    }
  });

  it("gives the fake providers a seed, a receipt URL and a quota above the workers' bucket", () => {
    const env = s["fake-sms"]?.environment ?? {};
    expect(env["SEED"]).toMatch(/^\d+$/);
    expect(env["RECEIPT_URL"]).toBe("http://api.alert-fanout.internal:3000/receipts/sms");
    const chaos = JSON.parse(env["CHAOS_JSON"] ?? "{}") as { ratePerSecond: number };
    expect(chaos.ratePerSecond).toBeGreaterThan(config.quotas.sms.rate);
    expect(s["worker-sms"]?.environment?.["QUOTA_RATE_PER_SECOND"]).toBe("500");
  });

  it("defines migrate and bench as task definitions with no running task", () => {
    expect(s["migrate"]).toMatchObject({
      desired_count: 0,
      command: ["node", "app/migrate/main.ts"],
    });
    expect(s["bench"]).toMatchObject({ desired_count: 0, command: ["node", "app/bench/main.ts"] });
    // Environment names pass the module's credential-name validation.
    for (const svc of Object.values(s)) {
      for (const name of Object.keys(svc.environment ?? {})) {
        expect(name).not.toMatch(
          /password|passwd|secret|token|credential|username|api_?key|private_?key/i,
        );
      }
    }
  });
});

describe("pollUntil", () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: (ms: number) => ((t += ms), Promise.resolve()) };
  };

  it("returns once the value matches", async () => {
    const values = ["PROVISIONING", "RUNNING", "RUNNING", "STOPPED"];
    const c = clock();
    const n = await pollUntil(() => ({ ok: true, out: values.shift() ?? "" }), {
      until: "STOPPED",
      intervalS: 15,
      deadlineS: 600,
      ...c,
    });
    expect(n).toBe(4);
  });

  it("fails at the deadline", async () => {
    const c = clock();
    await expect(
      pollUntil(() => ({ ok: true, out: "RUNNING" }), {
        until: "STOPPED",
        intervalS: 15,
        deadlineS: 60,
        ...c,
      }),
    ).rejects.toThrow(/not STOPPED after 60 s \(last: RUNNING\)/);
    expect(c.now()).toBeLessThanOrEqual(75_000);
  });

  it("tolerates two failed reads in a row, not three", async () => {
    const c = clock();
    const reads = [false, false, true].map((ok) => ({ ok, out: ok ? "STOPPED" : "" }));
    await expect(
      pollUntil(() => reads.shift() ?? { ok: false, out: "" }, {
        until: "STOPPED",
        intervalS: 1,
        deadlineS: 60,
        ...c,
      }),
    ).resolves.toBe(3);
    await expect(
      pollUntil(() => ({ ok: false, out: "" }), {
        until: "STOPPED",
        intervalS: 1,
        deadlineS: 60,
        ...c,
      }),
    ).rejects.toThrow(/3 failed reads/);
  });
});

describe("bench-aws run, down, leftovers", () => {
  it("run: starts the driver as a one-off task, reads its log stream, then checks the exit code", () => {
    const steps = buildPlan("run", config);
    const cmds = commands(steps);
    const start = cmds.findIndex((c) => c.includes("run-task") && c.includes("alert-fanout-bench"));
    const logs = cmds.findIndex(
      (c) => c.includes("get-log-events") && c.includes("bench/bench/{bench_task_arn:id}"),
    );
    const exit = cmds.findIndex(
      (c) => c.includes("describe-tasks") && c.includes("containers[0].exitCode"),
    );
    expect(start).toBeGreaterThanOrEqual(0);
    expect(logs).toBeGreaterThan(start);
    expect(exit).toBeGreaterThan(logs);
    expect(cmds[start]).toContain(
      '"name":"BENCH_QUOTAS","value":"sms=500/50,email=360/36,push=300/30"',
    );
    expect(cmds[start]).toContain('"name":"BENCH_RESIDENTS","value":"300000"');
    expect(steps.some((s) => s.kind === "extract-result")).toBe(true);
  });

  it("run: polls the driver task to a deadline past its own 5,400 s timeout", () => {
    const steps = buildPlan("run", config);
    const runs = steps.filter((s) => s.kind === "run");
    // The CLI waiter gives up after 10 minutes; the driver may run 90.
    expect(runs.some((s) => s.argv.includes("tasks-stopped"))).toBe(false);
    const wait = runs.find((s) => s.poll !== undefined);
    expect(wait?.argv.join(" ")).toContain("describe-tasks");
    expect(wait?.argv.join(" ")).toContain("tasks[0].lastStatus");
    expect(wait?.poll?.until).toBe("STOPPED");
    expect(wait?.poll?.deadlineS).toBeGreaterThan(5400 + 30);
    expect(renderPlan(steps)).toMatch(/# poll every \d+ s until STOPPED, at most \d+ s/);
  });

  it("run and up: keep each one-off task ARN in a file under .tools/terraform-bench/out", () => {
    for (const [sub, family] of [
      ["run", "bench"],
      ["up", "migrate"],
    ] as const) {
      const start = buildPlan(sub, config).find(
        (s) => s.kind === "run" && s.argv.includes("run-task"),
      );
      expect(start?.kind === "run" && start.saveTo).toBe(
        join(ROOT, ".tools", "terraform-bench", "out", `${family}-task-arn.txt`),
      );
    }
  });

  it("down: terraform destroy with the same state and variables", () => {
    const cmds = commands(buildPlan("down", config));
    expect(cmds.at(-1)).toMatch(
      /terraform -chdir=infra\/terraform destroy .*-state=.*terraform-bench\/terraform\.tfstate .*-var-file=.*bench\.tfvars\.json/,
    );
  });

  it("leftovers: the tag check plus every gap the tags do not cover", () => {
    const steps = buildPlan("leftovers", config);
    expect(steps.every((s) => s.kind === "run" && s.expectEmpty === true)).toBe(true);
    const text = commands(steps).join("\n");
    for (const needle of [
      "resourcegroupstaggingapi get-resources --region eu-west-1 --tag-filters Key=project,Values=alert-fanout",
      "describe-network-interfaces",
      "list-hosted-zones-by-name --dns-name alert-fanout.internal",
      "servicediscovery list-namespaces",
      "aws:rds:primaryDBInstanceArn",
      "iam list-roles",
      "describe-log-groups",
      "list-task-definitions",
      "state list",
    ]) {
      expect(text).toContain(needle);
    }
  });

  it("no plan contains a terraform plan or a mutating AWS call outside up, run and down", () => {
    const leftovers = commands(buildPlan("leftovers", config)).join("\n");
    expect(leftovers).not.toMatch(/ (apply|destroy|run-task|push|delete|create)\b/);
    for (const sub of ["up", "run", "down", "leftovers"] as const) {
      expect(commands(buildPlan(sub, config)).join("\n")).not.toMatch(/terraform \S+ plan\b/);
    }
  });
});

describe("helpers", () => {
  it("fills placeholders from captures, or shows them in a dry run", () => {
    const captured = {
      ecr_repository_url: "123.dkr.ecr.eu-west-1.amazonaws.com/alert-fanout",
      t: "arn:x/cluster/abc",
    };
    expect(fill("{ecr_repository_url:host}", captured, false)).toBe(
      "123.dkr.ecr.eu-west-1.amazonaws.com",
    );
    expect(fill("bench/bench/{t:id}", captured, false)).toBe("bench/bench/abc");
    expect(fill("{missing}", {}, true)).toBe("<missing>");
    expect(() => fill("{missing}", {}, false)).toThrow(/not captured/);
    expect(fill("[{task_subnet_ids_csv}]", { task_subnet_ids_json: '["a","b"]' }, false)).toBe(
      "[a,b]",
    );
  });

  it("extracts the driver's result line and table from its log", () => {
    const log = JSON.stringify([
      '{"msg":"alert posted"}',
      "### Benchmark: x",
      "| a | b |",
      '{"msg":"bench result","result":{"schema":"alert-fanout/bench-result@1"}}',
    ]);
    const r = extractResult(log);
    expect(JSON.parse(r.json)).toEqual({ schema: "alert-fanout/bench-result@1" });
    expect(r.markdown).toContain("| a | b |");
    expect(() => extractResult("[]")).toThrow(/no "bench result"/);
  });

  it("requires the operator CIDR outside a dry run", () => {
    expect(() => configFromEnv({}, false)).toThrow(/AF_BENCH_OPERATOR_CIDR/);
    expect(configFromEnv({ AF_BENCH_IMAGE_TAG: "t" }, true).operatorCidr).toBe("<operator-cidr>");
    expect(
      configFromEnv({ AF_BENCH_QUOTAS: "sms=900/90", AF_BENCH_IMAGE_TAG: "t" }, true).quotas.sms,
    ).toEqual({ rate: 900, burst: 90 });
    expect(() => configFromEnv({ AF_BENCH_QUOTAS: "sms=900" }, true)).toThrow(/rate\/burst/);
  });

  it("refuses to run without --dry-run unless AF_BENCH_I_AM_KRISTOF=1", () => {
    const env = { ...process.env };
    delete env["AF_BENCH_I_AM_KRISTOF"];
    for (const sub of ["up", "run", "down", "leftovers"]) {
      const r = spawnSync(process.execPath, [join(ROOT, "scripts/bench-aws.ts"), sub], {
        env,
        encoding: "utf8",
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("refusing to run without --dry-run");
    }
    const dry = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/bench-aws.ts"), "leftovers", "--dry-run"],
      {
        env: { ...env, AF_BENCH_IMAGE_TAG: "t" },
        encoding: "utf8",
      },
    );
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("# expect: empty");
  });
});
