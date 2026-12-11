// The tracing module: the JSON-lines file exporter, and trace context carried in AMQP message
// headers and HTTP headers. Tracing registers process-global state once, so the order of the
// tests in this file matters: the "off" test runs before startTracing.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  inSpan,
  JsonLinesSpanExporter,
  startSpan,
  startTracing,
  traceHeadersOf,
  tracingEnabled,
  type SpanRecord,
} from "./telemetry.ts";

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;
const dir = mkdtempSync(join(tmpdir(), "af-telemetry-"));
const readSpans = (file: string): SpanRecord[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as SpanRecord);

describe("traceHeadersOf", () => {
  test("picks traceparent and tracestate from AMQP headers, ignoring other keys and non-strings", () => {
    expect(
      traceHeadersOf({
        "x-delivery-count": 2,
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
        tracestate: "a=1",
        other: "x",
      }),
    ).toEqual({
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      tracestate: "a=1",
    });
    expect(traceHeadersOf({ traceparent: 7 })).toEqual({});
    expect(traceHeadersOf(undefined)).toEqual({});
  });

  test("reads HTTP Headers case-insensitively", () => {
    const h = new Headers({
      TraceParent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    });
    expect(traceHeadersOf(h)).toEqual({
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    });
  });
});

describe("tracing off (no OTEL_SPANS_FILE)", () => {
  test("startTracing is a no-op and spans carry no headers", async () => {
    expect(startTracing("api", {})).toBe(false);
    expect(tracingEnabled()).toBe(false);
    const span = startSpan("x", {
      parent: { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" },
    });
    expect(span.headers).toEqual({});
    span.end();
    await expect(inSpan("y", {}, async (s) => s.headers)).resolves.toEqual({});
  });
});

describe("JsonLinesSpanExporter", () => {
  test("appends one JSON line per span with ids, parent, service, times and attributes", () => {
    const file = join(dir, "exporter.jsonl");
    const exporter = new JsonLinesSpanExporter(file, "worker-sms");
    const span = {
      name: "provider send",
      kind: 2,
      spanContext: () => ({
        traceId: "0af7651916cd43dd8448eb211c80319c",
        spanId: "00f067aa0ba902b7",
        traceFlags: 1,
      }),
      parentSpanContext: {
        traceId: "0af7651916cd43dd8448eb211c80319c",
        spanId: "b7ad6b7169203331",
        traceFlags: 1,
      },
      startTime: [1_765_000_000, 5_000] as [number, number],
      endTime: [1_765_000_001, 0] as [number, number],
      status: { code: 0 },
      attributes: { "delivery.id": 42 },
    };
    const results: number[] = [];
    // A structural stand-in for a ReadableSpan: the exporter reads only these fields.
    exporter.export([span, { ...span, parentSpanContext: undefined }] as never, (r) =>
      results.push(r.code),
    );
    expect(results).toEqual([0]);
    const [child, root] = readSpans(file);
    expect(child).toEqual({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "00f067aa0ba902b7",
      parentSpanId: "b7ad6b7169203331",
      name: "provider send",
      service: "worker-sms",
      kind: "client",
      start: "2025-12-06T05:46:40.000005000Z",
      end: "2025-12-06T05:46:41.000000000Z",
      status: "unset",
      attributes: { "delivery.id": 42 },
    });
    expect(root?.parentSpanId).toBeNull();
  });

  test("reports a failed export when the file cannot be written", () => {
    const exporter = new JsonLinesSpanExporter(join(dir, "missing", "x.jsonl"), "api");
    const results: number[] = [];
    exporter.export([], (r) => results.push(r.code));
    expect(results).toEqual([1]);
  });
});

describe("tracing on", () => {
  test("one trace across an HTTP request, an AMQP message and an outgoing HTTP call", async () => {
    const file = join(dir, "spans.jsonl");
    expect(startTracing("api", { OTEL_SPANS_FILE: file })).toBe(true);
    expect(tracingEnabled()).toBe(true);

    const root = startSpan("POST /alerts", { kind: "server", attributes: { "alert.id": "a1" } });
    const rootParent = TRACEPARENT.exec(root.headers.traceparent ?? "");
    expect(rootParent).not.toBeNull();

    // Stored as text, read back by another process: only the traceparent string travels.
    const stored = traceHeadersOf({ traceparent: root.headers.traceparent });
    const publish = startSpan("publish batch", { parent: stored, kind: "producer" });
    // AMQP: the publisher spreads the headers into the message headers; the broker adds its own.
    const amqpHeaders: Record<string, unknown> = { ...publish.headers, "x-delivery-count": 0 };
    const batch = await inSpan(
      "process batch",
      { parent: traceHeadersOf(amqpHeaders), kind: "consumer" },
      async (b) => {
        // HTTP: the provider client sends the headers; the provider reads them from the request.
        const send = startSpan("provider send", { parent: b.headers, kind: "client" });
        const req = new Request("http://provider.test/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", ...send.headers },
        });
        const accept = startSpan("POST /v1/messages", {
          parent: traceHeadersOf(req.headers),
          kind: "server",
        });
        accept.setAttributes({ "http.response.status_code": 202 });
        accept.end();
        send.end();
        return b.headers;
      },
    );
    publish.end();
    await expect(
      inSpan("failing", { parent: stored }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    root.end();

    const spans = readSpans(file);
    const byName = new Map(spans.map((s) => [s.name, s]));
    const traceId = rootParent?.[1];
    expect(spans).toHaveLength(6);
    expect(spans.every((s) => s.traceId === traceId && s.service === "api")).toBe(true);
    expect(byName.get("POST /alerts")?.parentSpanId).toBeNull();
    const parentOf = (name: string) => {
      const p = byName.get(name)?.parentSpanId;
      return spans.find((s) => s.spanId === p)?.name;
    };
    expect(parentOf("publish batch")).toBe("POST /alerts");
    expect(parentOf("process batch")).toBe("publish batch");
    expect(parentOf("provider send")).toBe("process batch");
    expect(parentOf("POST /v1/messages")).toBe("provider send");
    expect(parentOf("failing")).toBe("POST /alerts");
    expect(byName.get("failing")?.status).toBe("error");
    expect(byName.get("POST /v1/messages")?.attributes).toEqual({
      "http.response.status_code": 202,
    });
    expect(TRACEPARENT.exec(batch.traceparent ?? "")?.[2]).toBe(
      byName.get("process batch")?.spanId,
    );
  });
});
