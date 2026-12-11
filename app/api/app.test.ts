// In-process tests of the API surface with fake ports (app.request, no network, no database).
import { describe, expect, test } from "vite-plus/test";
import { AlertProgress, UnreachablePage, type ProgressCounts } from "../../contracts/alerts.ts";
import type { Receipt } from "../../contracts/fake-provider.ts";
import { InvalidAreaError, createApp, type AlertsPort } from "./app.ts";

const ID = "01900000-0000-7000-8000-000000000001";
const zero: ProgressCounts = {
  total: 0,
  queued: 0,
  sending: 0,
  accepted: 0,
  failed: 0,
  unknown: 0,
  outcomeSent: 0,
  outcomeDelivered: 0,
  outcomeFailed: 0,
};
const receipt: Receipt = {
  receiptId: "r-1",
  providerMessageId: "pm-1",
  clientReference: "a".repeat(64),
  channel: "sms",
  status: "delivered",
  sequence: 2,
  occurredAt: "2026-12-11T00:00:00.000Z",
};

function setup(
  opts: {
    publish?: (r: Receipt) => Promise<void>;
    total?: () => number;
    createAlert?: () => Promise<string>;
  } = {},
) {
  const published: Receipt[] = [];
  const items = Array.from({ length: 5 }, (_, i) => ({
    deliveryId: i + 10,
    residentId: i + 1,
    address: `Street 1 nr ${i + 1}`,
    channel: "sms" as const,
    attemptState: "unknown" as const,
    attemptNo: 1,
    outcomeState: null,
  }));
  const alerts: AlertsPort = {
    createAlert: opts.createAlert ?? (() => Promise.resolve(ID)),
    progress: (id) =>
      Promise.resolve(
        id === ID
          ? {
              alertId: ID,
              fanoutDone: true,
              channels: [],
              totals: { ...zero, total: opts.total?.() ?? 0 },
            }
          : undefined,
      ),
    unreachable: (id, { afterId, limit }) =>
      Promise.resolve(
        id === ID ? items.filter((i) => i.deliveryId > afterId).slice(0, limit) : undefined,
      ),
  };
  const app = createApp({
    alerts,
    receipts: {
      publish:
        opts.publish ??
        ((r) => {
          published.push(r);
          return Promise.resolve();
        }),
    },
    progressIntervalMs: 5,
    log: () => {},
  });
  return { app, published };
}

const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("POST /alerts", () => {
  const square = {
    type: "Polygon",
    coordinates: [
      [
        [4.7, 50.87],
        [4.71, 50.87],
        [4.71, 50.88],
        [4.7, 50.88],
        [4.7, 50.87],
      ],
    ],
  };
  const body = { area: square, message: { title: "t", body: "b" }, channels: ["sms"] };

  test("an area the database refuses gets 400 naming area, not 500", async () => {
    const { app } = setup({ createAlert: () => Promise.reject(new InvalidAreaError()) });
    const res = await app.request("/alerts", post(body));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid request body",
      issues: [
        { path: "area", message: "area must be a valid polygon without self-intersections" },
      ],
    });
  });

  test("any other failure stays a 500", async () => {
    const { app } = setup({ createAlert: () => Promise.reject(new Error("db down")) });
    const res = await app.request("/alerts", post(body));
    expect(res.status).toBe(500);
  });
});

describe("POST /receipts/:channel", () => {
  test("a valid receipt is published and gets 202", async () => {
    const { app, published } = setup();
    const res = await app.request("/receipts/sms", post(receipt));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "queued" });
    expect(published).toEqual([receipt]);
  });

  test("a contract violation or a channel mismatch gets 400 and is not published", async () => {
    const { app, published } = setup();
    expect((await app.request("/receipts/sms", post({ ...receipt, sequence: 1 }))).status).toBe(
      400,
    );
    expect((await app.request("/receipts/email", post(receipt))).status).toBe(400);
    expect((await app.request("/receipts/fax", post(receipt))).status).toBe(400);
    expect(published).toEqual([]);
  });

  test("a failed publish gets 503 so the provider retries", async () => {
    const { app } = setup({ publish: () => Promise.reject(new Error("nack")) });
    expect((await app.request("/receipts/sms", post(receipt))).status).toBe(503);
  });
});

describe("progress", () => {
  test("JSON: 200 for a known alert, 404 for an unknown one, 400 for a malformed id", async () => {
    const { app } = setup();
    const ok = await app.request(`/alerts/${ID}/progress`);
    expect(ok.status).toBe(200);
    expect(AlertProgress.parse(await ok.json()).alertId).toBe(ID);
    expect((await app.request(`/alerts/${ID.replace("1", "2")}/progress`)).status).toBe(404);
    expect((await app.request("/alerts/nope/progress")).status).toBe(400);
  });

  test("SSE: one event at once, another only when the counters change", async () => {
    let total = 1;
    const { app } = setup({ total: () => total });
    const controller = new AbortController();
    const res = await app.request(`/alerts/${ID}/progress/stream`, { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no body");
    const decoder = new TextDecoder();
    const readEvent = async () => {
      let text = "";
      while (!text.includes("\n\n")) {
        const { value } = await reader.read();
        text += decoder.decode(value);
      }
      return text;
    };
    const first = await readEvent();
    expect(first).toContain("event: progress");
    expect(first).toContain('"total":1');
    total = 2;
    const second = await readEvent();
    expect(second).toContain("id: 2");
    expect(second).toContain('"total":2');
    await reader.cancel();
  });
});

describe("GET /alerts/:id/unreachable", () => {
  test("pages by delivery id; nextAfter is null on the last page", async () => {
    const { app } = setup();
    const p1 = UnreachablePage.parse(
      await (await app.request(`/alerts/${ID}/unreachable?limit=3`)).json(),
    );
    expect(p1.items.map((i) => i.deliveryId)).toEqual([10, 11, 12]);
    expect(p1.nextAfter).toBe(12);
    const p2 = UnreachablePage.parse(
      await (await app.request(`/alerts/${ID}/unreachable?limit=3&after=12`)).json(),
    );
    expect(p2.items.map((i) => i.deliveryId)).toEqual([13, 14]);
    expect(p2.nextAfter).toBeNull();
    expect((await app.request(`/alerts/${ID}/unreachable?limit=0`)).status).toBe(400);
  });
});
