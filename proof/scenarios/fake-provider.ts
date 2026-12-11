// The fake provider as an oracle: starts `node app/fake-provider/main.ts` for one channel in
// each mode, with chaos, and a local receipt sink that refuses some first deliveries. Sends a
// preamble that forces every response category once (so coverage never depends on the seed),
// then a seeded mix of requests (repeats, changed payloads, invalid, concurrent batches), then
// checks the ledger against what the clients and the sink saw.
import { createServer, type IncomingMessage } from "node:http";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { hc } from "hono/client";
import type { FakeProviderApp } from "../../app/fake-provider/app.ts";
import {
  EXPECTED_MODE_HEADER,
  Ledger,
  Receipt,
  type AttemptResult,
  type ChaosConfig,
  type ProviderMode,
  PROVES_NO_NEW_ACCEPTANCE,
  SendMessageAccepted,
  SendMessageError,
  type SendMessageRequest,
} from "../../contracts/fake-provider.ts";
import { killPid, startNode, waitForHttp } from "../lib/process.ts";
import { defineScenario, type ScenarioContext } from "../lib/scenario.ts";

const CLIENT_TIMEOUT_MS = 500;
const CHAOS: ChaosConfig = {
  ratePerSecond: 200,
  burst: 20,
  latencyMs: { min: 0, max: 20 },
  failBeforeAccept: 0.1,
  failAfterAccept: 0.1,
  hangAfterAccept: 0.1,
  hangMs: 1_500,
  terminalFailed: 0.3,
  noReceipt: 0.1,
  duplicateReceipt: 0.3,
  reorderReceipts: 0.3,
  receiptDelayMs: { min: 0, max: 200 },
};

/** What a client saw: a status, or `timeout` (no response before CLIENT_TIMEOUT_MS). */
type Seen = {
  key: string;
  status: number | "timeout";
  providerMessageId?: string;
  /** The 2xx body's `replayed` flag. */
  replayed?: boolean;
  /** Set when the body parses as SendMessageError. */
  error?: SendMessageError;
  /** The body parsed as neither SendMessageAccepted nor SendMessageError. */
  unparsed?: boolean;
};

const EXPECTED: Record<AttemptResult, number | "timeout"> = {
  accepted: 202,
  replayed: 200,
  invalid: 400,
  mode_mismatch: 412,
  key_conflict: 409,
  rate_limited: 429,
  failed_before_accept: 503,
  accepted_then_failed: 500,
  accepted_then_hung: "timeout",
};
const ACCEPTING = new Set<AttemptResult>([
  "accepted",
  "accepted_then_failed",
  "accepted_then_hung",
]);

type SinkPost = { path: string; status: number; body: unknown };

/** node:http receipt sink. Refuses (503) the first delivery of every 4th distinct receipt id. */
async function startSink(ctx: ScenarioContext) {
  const posts: SinkPost[] = [];
  const firstSeen = new Set<string>();
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      let body: unknown = null;
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        body = raw;
      }
      const id =
        typeof body === "object" && body !== null && "receiptId" in body
          ? String(body.receiptId)
          : "";
      let status = 204;
      if (!firstSeen.has(id)) {
        firstSeen.add(id);
        if (firstSeen.size % 4 === 0) status = 503;
      }
      posts.push({ path: req.url ?? "", status, body });
      res.writeHead(status).end();
    });
  });
  const port = await ctx.freePort();
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  ctx.onCleanup(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { url: `http://127.0.0.1:${port}`, posts };
}

function deliveryKey(n: number, mode: ProviderMode): string {
  return createHash("sha256").update(`proof-alert-${n}:resident-${n}:sms:${mode}`).digest("hex");
}

type Planned = {
  key: string;
  body: SendMessageRequest | string;
  headerKey: string;
  /** Expected-Provider-Mode header: the provider's mode when undefined, no header when null. */
  expectedMode?: string | null;
};

/** Seeded request mix: 60 keys sent 1-3 times, some with a changed body, a few invalid. */
function plan(ctx: ScenarioContext, mode: ProviderMode): Planned[] {
  const out: Planned[] = [];
  for (let n = 0; n < 60; n++) {
    const key = deliveryKey(n, mode);
    const repeats = 1 + Math.floor(ctx.rng() * 3);
    for (let i = 0; i < repeats; i++) {
      const changed = i > 0 && ctx.rng() < 0.15;
      out.push({
        key,
        headerKey: key,
        body: {
          channel: "sms",
          to: "+32000000000",
          title: "Test alert",
          body: changed ? "Changed synthetic body." : "Synthetic test message.",
          clientReference: key,
        },
      });
    }
  }
  const k0 = deliveryKey(0, mode);
  out.push({ key: k0, headerKey: "not-a-key", body: "{}" });
  out.push({ key: k0, headerKey: k0, body: '{"channel": ' });
  out.push({ key: k0, headerKey: k0, body: JSON.stringify({ channel: "fax" }) });
  // Fisher-Yates with the scenario's PRNG.
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(ctx.rng() * (i + 1));
    [out[i], out[j]] = [out[j] as Planned, out[i] as Planned];
  }
  return out;
}

/** No failures and a generous quota: the base for each preamble step. */
const QUIET: Partial<ChaosConfig> = {
  failBeforeAccept: 0,
  failAfterAccept: 0,
  hangAfterAccept: 0,
  ratePerSecond: 10_000,
  burst: 10_000,
};

type Step = { result: AttemptResult; chaos: Partial<ChaosConfig>; planned: Planned };

/** The preamble's steps for a mode, in order; each forces one response category. */
function preambleSteps(mode: ProviderMode): Step[] {
  const req = (n: number, body = "Synthetic test message."): Planned => {
    const key = deliveryKey(200 + n, mode);
    const message: SendMessageRequest = {
      channel: "sms",
      to: "+32000000000",
      title: "Test alert",
      body,
      clientReference: key,
    };
    return { key, headerKey: key, body: message };
  };
  const steps: Step[] = [{ result: "accepted", chaos: QUIET, planned: req(1) }];
  if (mode === "keyed") {
    steps.push(
      { result: "replayed", chaos: QUIET, planned: req(1) },
      { result: "key_conflict", chaos: QUIET, planned: req(1, "Changed synthetic body.") },
    );
  }
  steps.push(
    { result: "invalid", chaos: QUIET, planned: { ...req(2), headerKey: "not-a-key" } },
    // A sender that relies on the other mode, or names none: refused before anything else.
    {
      result: "mode_mismatch",
      chaos: QUIET,
      planned: { ...req(8), expectedMode: mode === "keyed" ? "unkeyed" : "keyed" },
    },
    { result: "mode_mismatch", chaos: QUIET, planned: { ...req(9), expectedMode: null } },
    { result: "failed_before_accept", chaos: { ...QUIET, failBeforeAccept: 1 }, planned: req(3) },
    { result: "accepted_then_failed", chaos: { ...QUIET, failAfterAccept: 1 }, planned: req(4) },
    // hangMs (CHAOS) is longer than the client timeout: the client sees a timeout.
    { result: "accepted_then_hung", chaos: { ...QUIET, hangAfterAccept: 1 }, planned: req(5) },
    // A bucket of one token that takes 100 s to refill: the first send takes it, the second gets 429.
    { result: "accepted", chaos: { ...QUIET, ratePerSecond: 0.01, burst: 1 }, planned: req(6) },
    { result: "rate_limited", chaos: { ...QUIET, ratePerSecond: 0.01, burst: 1 }, planned: req(7) },
  );
  return steps;
}

/**
 * Forces every response category of the mode at least once, one request per step, with the chaos
 * for that step set through /v1/_control; then restores CHAOS for the seeded mix. Coverage of the
 * categories never depends on the seed or on timing.
 */
async function preamble(ctx: ScenarioContext, base: string, mode: ProviderMode) {
  const client = hc<FakeProviderApp>(base);
  const steps = preambleSteps(mode);
  const seen: Seen[] = [];
  for (const s of steps) {
    const res = await client.v1._control.$post({ json: { chaos: s.chaos } });
    if (res.status !== 200) throw new Error(`control ${res.status}`);
    seen.push(await sendOne(base, mode, s.planned));
  }
  const restored = await client.v1._control.$post({ json: { chaos: CHAOS } });
  if (restored.status !== 200) throw new Error(`control ${restored.status}`);
  const ledger = Ledger.parse(await (await client.v1.ledger.$get()).json());
  const got = ledger.attempts.map((a) => a.result);
  ctx.assert(
    `[${mode}] the preamble forces each response category: ledger results and client statuses are exactly the planned ones`,
    JSON.stringify(got) === JSON.stringify(steps.map((s) => s.result)) &&
      steps.every((s, i) => seen[i]?.status === EXPECTED[s.result]),
    { planned: steps.map((s) => s.result), ledger: got, statuses: seen.map((v) => v.status) },
  );
  return { requests: steps.map((s) => s.planned), seen };
}

async function sendOne(base: string, mode: ProviderMode, p: Planned): Promise<Seen> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "idempotency-key": p.headerKey,
  };
  if (p.expectedMode !== null) headers[EXPECTED_MODE_HEADER] = p.expectedMode ?? mode;
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers,
      body: typeof p.body === "string" ? p.body : JSON.stringify(p.body),
      signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS),
    });
    const body = (await res.json()) as unknown;
    if (res.status === 429 && res.headers.get("retry-after") === null) {
      throw new Error("429 without Retry-After");
    }
    const ok = SendMessageAccepted.safeParse(body);
    if (res.ok && ok.success) {
      return {
        key: p.key,
        status: res.status,
        providerMessageId: ok.data.providerMessageId,
        replayed: ok.data.replayed,
      };
    }
    const err = SendMessageError.safeParse(body);
    return err.success
      ? { key: p.key, status: res.status, error: err.data }
      : { key: p.key, status: res.status, unparsed: true };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return { key: p.key, status: "timeout" };
    }
    throw err;
  }
}

function countBy<T>(items: T[], f: (t: T) => string): Map<string, number> {
  const m = new Map<string, number>();
  for (const i of items) m.set(f(i), (m.get(f(i)) ?? 0) + 1);
  return m;
}

const sameCounts = (a: Map<string, number>, b: Map<string, number>) =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

async function runMode(
  ctx: ScenarioContext,
  mode: ProviderMode,
  sink: Awaited<ReturnType<typeof startSink>>,
) {
  const tag = `[${mode}]`;
  const port = await ctx.freePort();
  const base = `http://127.0.0.1:${port}`;
  const sinkPath = `/receipts/sms-${mode}`;
  const proc = startNode(
    ctx,
    `fake-provider-${mode}`,
    resolve(import.meta.dirname, "../../app/fake-provider/main.ts"),
    {
      PORT: String(port),
      CHANNEL: "sms",
      MODE: mode,
      SEED: String(ctx.seed),
      RECEIPT_URL: `${sink.url}${sinkPath}`,
      CHAOS_JSON: JSON.stringify(CHAOS),
    },
  );
  await ctx.time(`${mode}-startup`, () => waitForHttp(`${base}/v1/health`));
  const client = hc<FakeProviderApp>(base);
  const health = await (await client.v1.health.$get()).json();
  ctx.assert(
    `${tag} starts from node app/fake-provider/main.ts`,
    health.mode === mode && health.channel === "sms",
    { pid: proc.pid, health },
  );

  await client.v1._control.$post({ json: { receiptsPaused: true } });

  // Send: the preamble (every category once), then the seeded mix: a first burst over the
  // quota, then concurrent batches of 8.
  const pre = await ctx.time(`${mode}-preamble`, () => preamble(ctx, base, mode));
  const mix = plan(ctx, mode);
  const requests = [...pre.requests, ...mix];
  const seen: Seen[] = [...pre.seen];
  await ctx.time(`${mode}-send`, async () => {
    const batches = [mix.slice(0, 30)];
    for (let i = 30; i < mix.length; i += 8) batches.push(mix.slice(i, i + 8));
    for (const b of batches)
      seen.push(...(await Promise.all(b.map((r) => sendOne(base, mode, r)))));
  });

  const ledgerRes = await client.v1.ledger.$get();
  const ledger = Ledger.safeParse(await ledgerRes.json());
  ctx.assert(`${tag} ledger validates against the contract's Ledger schema`, ledger.success);
  if (!ledger.success) return;
  const { attempts, acceptances } = ledger.data;
  ctx.artifact(`ledger-${mode}-before-flush.json`, JSON.stringify(ledger.data, null, 2));

  const byResult = countBy(attempts, (a) => a.result);
  ctx.log(`${tag} attempts by result`, Object.fromEntries(byResult));
  ctx.assert(
    `${tag} one ledger attempt per request, and every response category was exercised`,
    attempts.length === requests.length &&
      ["accepted", "invalid", "rate_limited", "failed_before_accept"].every((r) =>
        byResult.has(r),
      ) &&
      ["accepted_then_failed", "accepted_then_hung"].every((r) => byResult.has(r)) &&
      (mode === "unkeyed" || byResult.has("replayed")),
    {
      requests: requests.length,
      attempts: attempts.length,
      byResult: Object.fromEntries(byResult),
    },
  );

  const clientCounts = countBy(seen, (s) => String(s.status));
  const ledgerCounts = countBy(attempts, (a) => String(EXPECTED[a.result]));
  ctx.assert(
    `${tag} client-observed statuses equal the ledger's attempt results (timeout = accepted_then_hung)`,
    sameCounts(clientCounts, ledgerCounts),
    { client: Object.fromEntries(clientCounts), ledger: Object.fromEntries(ledgerCounts) },
  );

  // Every error body names its ledger attempt; the "no new acceptance" pairs really added none.
  const bySeq = new Map(attempts.map((a) => [a.seq, a]));
  const errors = seen.filter((s) => s.error !== undefined);
  const proving = errors.filter(
    (s) =>
      (PROVES_NO_NEW_ACCEPTANCE as Record<number, string | undefined>)[Number(s.status)] ===
      s.error?.error,
  );
  ctx.assert(
    `${tag} every non-2xx body is a SendMessageError whose attemptSeq names a ledger attempt with that result; 400/412/429/503 pairs added no acceptance`,
    seen.every((s) => s.unparsed !== true) &&
      errors.length === seen.filter((s) => s.status !== "timeout" && s.status >= 300).length &&
      new Set(errors.map((s) => s.error?.attemptSeq)).size === errors.length &&
      errors.every((s) => {
        const a = bySeq.get(s.error?.attemptSeq ?? 0);
        return a !== undefined && EXPECTED[a.result] === s.status;
      }) &&
      proving.length > 0 &&
      proving.every((s) => {
        const a = bySeq.get(s.error?.attemptSeq ?? 0);
        return a !== undefined && a.providerMessageId === null && !ACCEPTING.has(a.result);
      }),
    { errors: errors.length, proving: proving.length },
  );

  const accepting = attempts.filter((a) => ACCEPTING.has(a.result));
  const ids = new Set(acceptances.map((a) => a.providerMessageId));
  ctx.assert(
    `${tag} acceptances = accepting attempts; every 2xx names a ledger acceptance, replayed only on 200; each acceptance keeps the request's key and clientReference`,
    acceptances.length > 0 &&
      acceptances.length === accepting.length &&
      accepting.every((a) => a.providerMessageId !== null && ids.has(a.providerMessageId)) &&
      seen.every((s) => s.providerMessageId === undefined || ids.has(s.providerMessageId)) &&
      seen.every((s) => s.replayed === undefined || s.replayed === (s.status === 200)) &&
      acceptances.every((a) => a.clientReference === a.idempotencyKey),
    { acceptances: acceptances.length, accepting: accepting.length },
  );

  const perKey = countBy(acceptances, (a) => a.idempotencyKey);
  const sendsPerKey = countBy(requests, (r) => r.key);
  if (mode === "keyed") {
    const pmidsPerKey = new Map<string, Set<string>>();
    for (const s of seen) {
      if (s.providerMessageId === undefined) continue;
      const set = pmidsPerKey.get(s.key) ?? new Set<string>();
      set.add(s.providerMessageId);
      pmidsPerKey.set(s.key, set);
    }
    // A replay or a conflict needs an acceptance of its key by an earlier attempt; a replay
    // names that acceptance.
    const firstAccept = new Map<string, { seq: number; pmid: string | null }>();
    for (const a of accepting) {
      if (!firstAccept.has(a.idempotencyKey ?? "")) {
        firstAccept.set(a.idempotencyKey ?? "", { seq: a.seq, pmid: a.providerMessageId });
      }
    }
    const unexplained = attempts.filter((a) => {
      if (a.result !== "replayed" && a.result !== "key_conflict") return false;
      const f = firstAccept.get(a.idempotencyKey ?? "");
      if (f === undefined || f.seq >= a.seq) return true;
      return a.result === "replayed" && a.providerMessageId !== f.pmid;
    });
    ctx.assert(
      "[keyed] at most one acceptance per key, every 2xx for a key names that acceptance, every replay and 409 follows an acceptance of its key",
      [...perKey.values()].every((n) => n <= 1) &&
        [...pmidsPerKey.values()].every((s) => s.size === 1) &&
        unexplained.length === 0,
      {
        keysWithAcceptance: perKey.size,
        repeatedKeys: [...sendsPerKey.values()].filter((n) => n > 1).length,
        unexplained: unexplained.slice(0, 5),
      },
    );
  } else {
    const accPerKey = countBy(accepting, (a) => a.idempotencyKey ?? "");
    const dupKeys = [...perKey.values()].filter((n) => n >= 2).length;
    ctx.assert(
      "[unkeyed] repeats are not deduplicated: acceptances per key = accepting attempts per key",
      sameCounts(perKey, accPerKey) &&
        dupKeys > 0 &&
        !byResult.has("replayed") &&
        !byResult.has("key_conflict"),
      { keysWithTwoOrMore: dupKeys },
    );
  }

  // Receipts are held while paused.
  await new Promise((r) => setTimeout(r, 400));
  const heldPending = (await (await client.v1.ledger.$get()).json()).pendingReceipts;
  const leaked = sink.posts.filter((p) => p.path === sinkPath).length;
  ctx.assert(`${tag} receiptsPaused holds every receipt back`, heldPending > 0 && leaked === 0, {
    pending: heldPending,
    posted: leaked,
  });

  // Resume and flush.
  await client.v1._control.$post({ json: { receiptsPaused: false } });
  const flushed = await ctx.time(`${mode}-flush`, async () => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const l = Ledger.parse(await (await client.v1.ledger.$get()).json());
      if (l.pendingReceipts === 0) return l;
      await new Promise((r) => setTimeout(r, 100));
    }
    return undefined;
  });
  ctx.assert(`${tag} all receipts flushed`, flushed !== undefined);
  if (flushed === undefined) return;
  ctx.artifact(`ledger-${mode}.json`, JSON.stringify(flushed, null, 2));

  const posts = sink.posts.filter((p) => p.path === sinkPath);
  const parsed = posts.map((p) => ({ ...p, receipt: Receipt.safeParse(p.body) }));
  const ok = parsed.filter((p) => p.status === 204);
  const received = new Set(
    ok.flatMap((p) => (p.receipt.success ? [p.receipt.data.receiptId] : [])),
  );
  const emitted = flushed.acceptances.flatMap((a) => a.receiptsEmitted);
  // The sink answered 204 exactly once per emitted copy: nothing posted that the ledger does not
  // count, nothing counted that the sink did not take.
  const takenPerId = countBy(ok, (p) => (p.receipt.success ? p.receipt.data.receiptId : ""));
  ctx.assert(
    `${tag} every receipt body parses as Receipt; the sink's 2xx answers per receipt id = the ledger's receiptsEmitted`,
    parsed.every((p) => p.receipt.success) &&
      emitted.length > 0 &&
      sameCounts(
        takenPerId,
        countBy(emitted, (id) => id),
      ),
    { posts: posts.length, emitted: emitted.length, receivedDistinct: received.size },
  );

  const byPmid = new Map(flushed.acceptances.map((a) => [a.providerMessageId, a]));
  const receipts = ok.flatMap((p) => (p.receipt.success ? [p.receipt.data] : []));
  // Every post, refused ones included, must be about a ledger acceptance and agree with it.
  const allPosted = parsed.flatMap((p) => (p.receipt.success ? [p.receipt.data] : []));
  const wrong = allPosted.filter((r) => {
    const a = byPmid.get(r.providerMessageId);
    if (a === undefined || a.clientReference !== r.clientReference || a.channel !== r.channel) {
      return true;
    }
    return r.sequence === 2 ? r.status !== a.terminalStatus : r.status !== "sent";
  });
  const completeness = flushed.acceptances.every((a) => {
    const got = new Set(
      receipts.filter((r) => r.providerMessageId === a.providerMessageId).map((r) => r.receiptId),
    );
    return a.terminalStatus === null ? got.size === 0 : got.size === 2;
  });
  ctx.assert(
    `${tag} terminal receipts match the ledger's terminalStatus; noReceipt messages get none`,
    wrong.length === 0 && completeness,
    {
      wrong: wrong.slice(0, 5),
      noReceipt: flushed.acceptances.filter((a) => a.terminalStatus === null).length,
    },
  );

  const refused = parsed.filter((p) => p.status !== 204);
  const deliveredCount = countBy(receipts, (r) => r.receiptId);
  const reordered = flushed.acceptances.filter((a) => {
    const order = a.receiptsEmitted;
    return (
      order.indexOf(`${a.providerMessageId}-r2`) >= 0 &&
      order.indexOf(`${a.providerMessageId}-r2`) < order.indexOf(`${a.providerMessageId}-r1`)
    );
  });
  ctx.assert(
    `${tag} receipt chaos reached the sink: refused posts retried, duplicates, reorders`,
    refused.length > 0 &&
      refused.every((p) => p.receipt.success && received.has(p.receipt.data.receiptId)) &&
      [...deliveredCount.values()].some((n) => n >= 2) &&
      reordered.length > 0,
    {
      refused: refused.length,
      duplicated: [...deliveredCount.values()].filter((n) => n >= 2).length,
      reordered: reordered.length,
    },
  );

  // Reset drops pending receipts: none of them reaches the sink after it.
  await client.v1._control.$post({
    json: {
      receiptsPaused: true,
      chaos: {
        failBeforeAccept: 0,
        failAfterAccept: 0,
        hangAfterAccept: 0,
        noReceipt: 0,
        duplicateReceipt: 0,
      },
    },
  });
  const extra = Array.from({ length: 5 }, (_, i) => deliveryKey(100 + i, mode));
  const extraSeen = await Promise.all(
    extra.map((k) =>
      sendOne(base, mode, {
        key: k,
        headerKey: k,
        body: {
          channel: "sms",
          to: "+32000000000",
          title: "Test alert",
          body: "Synthetic test message.",
          clientReference: k,
        },
      }),
    ),
  );
  const beforeReset = Ledger.parse(await (await client.v1.ledger.$get()).json());
  const postsBefore = sink.posts.filter((p) => p.path === sinkPath).length;
  await client.v1._control.$post({ json: { reset: true, receiptsPaused: false } });
  await new Promise((r) => setTimeout(r, 300));
  const afterReset = Ledger.parse(await (await client.v1.ledger.$get()).json());
  const postsAfter = sink.posts.filter((p) => p.path === sinkPath).length;
  ctx.assert(
    `${tag} reset clears the ledger and drops pending receipts: none is posted after it`,
    extraSeen.every((s) => s.status === 202) &&
      beforeReset.pendingReceipts === 2 * extra.length &&
      afterReset.attempts.length === 0 &&
      afterReset.acceptances.length === 0 &&
      afterReset.pendingReceipts === 0 &&
      postsAfter === postsBefore,
    {
      statuses: extraSeen.map((s) => s.status),
      pendingBefore: beforeReset.pendingReceipts,
      pendingAfter: afterReset.pendingReceipts,
      postedAfterReset: postsAfter - postsBefore,
    },
  );

  await killPid(proc.child, "SIGTERM");
  ctx.assert(`${tag} exits cleanly on SIGTERM`, proc.child.exitCode === 0, {
    exitCode: proc.child.exitCode,
  });
}

export default defineScenario({
  name: "fake-provider",
  description:
    "Fake provider from the real entry point in keyed and unkeyed mode: its ledger agrees with clients and the receipt sink",
  covers: ["app/fake-provider/**", "contracts/fake-provider.ts"],
  async run(ctx) {
    const sink = await startSink(ctx);
    await runMode(ctx, "keyed", sink);
    await runMode(ctx, "unkeyed", sink);
    ctx.artifact("sink-posts.json", JSON.stringify(sink.posts, null, 2));
  },
});
