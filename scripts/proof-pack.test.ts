import { describe, expect, it } from "vite-plus/test";
import {
  type FoundResult,
  type PackInput,
  type PackSummary,
  REQUIRED_ARTIFACTS,
  REQUIRED_REPORTS,
  selectPack,
} from "./proof-pack-check.ts";

const SHA = "a".repeat(40);
const INVENTORY = ["alert-send", "stack-up", "ui-send"];

/** Overrides may set a field to undefined, as a hand-edited summary.json could. */
type Over = { [K in keyof PackSummary]?: PackSummary[K] | undefined };

function result(scenario: string, over: Over = {}): FoundResult {
  const files = (REQUIRED_ARTIFACTS[scenario] ?? []).map((w) =>
    typeof w === "string" ? w : "ledger-sms.json",
  );
  return {
    dir: `/out/${SHA}/${scenario}/7`,
    files: ["summary.json", ...files],
    summary: {
      scenario,
      ok: true,
      runId: "run-1",
      completed: true,
      sha: SHA,
      dirty: false,
      seed: 7,
      durationMs: 10,
      assertions: [{ name: "x", ok: true }],
      ...over,
    } as PackSummary,
  };
}

function input(over: Partial<PackInput> = {}): PackInput {
  return {
    sha: SHA,
    inventory: INVENTORY,
    results: INVENTORY.map((s) => result(s)),
    reports: Object.fromEntries(REQUIRED_REPORTS.map((r) => [r, 100])),
    ...over,
  };
}

describe("selectPack", () => {
  it("packs one green run of the whole inventory", () => {
    const pack = selectPack(input());
    expect(pack.runId).toBe("run-1");
    expect(pack.results.map((r) => r.summary.scenario)).toEqual(INVENTORY);
  });

  it("refuses a run that misses a scenario", () => {
    const results = input().results.filter((r) => r.summary.scenario !== "stack-up");
    expect(() => selectPack(input({ results }))).toThrow(/no single run covers every scenario/);
  });

  it("refuses scenarios stitched together from different runs", () => {
    const results = [
      result("alert-send"),
      result("stack-up", { runId: "run-2" }),
      result("ui-send"),
    ];
    expect(() => selectPack(input({ results }))).toThrow(/no single run/);
  });

  it("ignores an older partial run next to a complete one", () => {
    const results = [...input().results, result("stack-up", { runId: "old", seed: 3 })];
    expect(selectPack(input({ results })).results).toHaveLength(3);
  });

  it("asks for --run-id when two complete runs exist, and honours it", () => {
    const second = INVENTORY.map((s) => result(s, { runId: "run-2", seed: 9 }));
    const results = [...input().results, ...second];
    expect(() => selectPack(input({ results }))).toThrow(/pass --run-id/);
    expect(selectPack(input({ results, runId: "run-2" })).results[0]?.summary.seed).toBe(9);
  });

  it.each([
    ["a summary from another commit", { sha: "b".repeat(40) }, /is not HEAD/],
    ["a dirty worktree", { dirty: true }, /dirty/],
    ["an unknown dirty flag", { dirty: undefined }, /dirty/],
    ["an incomplete summary", { completed: false }, /incomplete/],
    ["a red summary", { ok: false }, /red/],
    ["a failed assertion", { assertions: [{ name: "x", ok: false }] }, /red/],
    ["no assertions", { assertions: [] }, /red/],
  ] satisfies [string, Over, RegExp][])("refuses %s", (_label, over, message) => {
    const results = [result("alert-send", over), result("stack-up"), result("ui-send")];
    expect(() => selectPack(input({ results }))).toThrow(message);
  });

  it("refuses a missing required artifact", () => {
    const ui = result("ui-send");
    ui.files = ui.files.filter((f) => f !== "ui-send.webm");
    const results = [result("alert-send"), result("stack-up"), ui];
    expect(() => selectPack(input({ results }))).toThrow(
      /ui-send\/7: missing artifact ui-send.webm/,
    );
  });

  it("refuses a missing ledger artifact matched by pattern", () => {
    const a = result("alert-send");
    a.files = a.files.filter((f) => !f.startsWith("ledger-"));
    const results = [a, result("stack-up"), result("ui-send")];
    expect(() => selectPack(input({ results }))).toThrow(/missing artifact/);
  });

  it.each(REQUIRED_REPORTS)("refuses a missing or empty %s", (report) => {
    const missing = Object.fromEntries(
      REQUIRED_REPORTS.filter((r) => r !== report).map((r) => [r, 1]),
    );
    expect(() => selectPack(input({ reports: missing }))).toThrow(new RegExp(report));
    expect(() => selectPack(input({ reports: { ...missing, [report]: 0 } }))).toThrow(
      new RegExp(report),
    );
  });

  it("refuses two results for one scenario in the same run", () => {
    const results = [...input().results, result("stack-up", { seed: 8 })];
    expect(() => selectPack(input({ results }))).toThrow(/stack-up: 2 results/);
  });
});
