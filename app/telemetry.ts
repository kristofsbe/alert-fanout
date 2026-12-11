// Tracing: one W3C trace per alert, across the API, fan-out, dispatcher, workers and the fake
// provider. Off unless OTEL_SPANS_FILE is set; then each process appends its finished spans to
// that file as JSON lines (no collector, no network exporter). This is the only module that
// imports OpenTelemetry. Everything else passes trace context as plain `TraceHeaders`: stored on
// the alert (`alerts.trace_parent`), sent as AMQP message headers and as HTTP headers.
//
// There is no context manager: a parent is always passed explicitly.
import { appendFileSync } from "node:fs";
import {
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import {
  ExportResultCode,
  hrTimeToTimeStamp,
  W3CTraceContextPropagator,
  type ExportResult,
} from "@opentelemetry/core";
import {
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";

/** W3C trace context (`traceparent`, optionally `tracestate`); empty when tracing is off. */
export type TraceHeaders = Readonly<Record<string, string>>;
export type SpanAttributes = Attributes;
export type TraceSpanKind = "internal" | "server" | "client" | "producer" | "consumer";

export type TraceSpan = {
  /** This span's context, for its children (in another process or the same one). */
  readonly headers: TraceHeaders;
  setAttributes(attributes: SpanAttributes): void;
  /** Marks the span as failed (status error) with the error's message. */
  fail(error: unknown): void;
  end(): void;
};

export type SpanOptions = {
  /** None: the span starts a new trace. */
  readonly parent?: TraceHeaders | undefined;
  readonly kind?: TraceSpanKind;
  readonly attributes?: SpanAttributes;
};

/** One line of OTEL_SPANS_FILE. Times are ISO 8601 with nanoseconds (sortable as strings). */
export type SpanRecord = {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  service: string;
  kind: TraceSpanKind;
  start: string;
  end: string;
  status: "unset" | "ok" | "error";
  attributes: SpanAttributes;
};

const KINDS: Record<SpanKind, TraceSpanKind> = {
  [SpanKind.INTERNAL]: "internal",
  [SpanKind.SERVER]: "server",
  [SpanKind.CLIENT]: "client",
  [SpanKind.PRODUCER]: "producer",
  [SpanKind.CONSUMER]: "consumer",
};
const SPAN_KINDS: Record<TraceSpanKind, SpanKind> = {
  internal: SpanKind.INTERNAL,
  server: SpanKind.SERVER,
  client: SpanKind.CLIENT,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
};
const STATUS = {
  [SpanStatusCode.UNSET]: "unset",
  [SpanStatusCode.OK]: "ok",
  [SpanStatusCode.ERROR]: "error",
} as const;

/** Appends each finished span to `path` as one JSON line, synchronously (a SIGKILL loses none). */
export class JsonLinesSpanExporter implements SpanExporter {
  readonly #path: string;
  readonly #service: string;

  constructor(path: string, service: string) {
    this.#path = path;
    this.#service = service;
  }

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    const lines = spans.map((s) => {
      const ctx = s.spanContext();
      const record: SpanRecord = {
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        parentSpanId: s.parentSpanContext?.spanId ?? null,
        name: s.name,
        service: this.#service,
        kind: KINDS[s.kind],
        start: hrTimeToTimeStamp(s.startTime),
        end: hrTimeToTimeStamp(s.endTime),
        status: STATUS[s.status.code],
        attributes: s.attributes,
      };
      return `${JSON.stringify(record)}\n`;
    });
    try {
      appendFileSync(this.#path, lines.join(""));
      done({ code: ExportResultCode.SUCCESS });
    } catch (e) {
      done({ code: ExportResultCode.FAILED, error: e instanceof Error ? e : new Error(String(e)) });
    }
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

let tracer: Tracer | undefined;

/**
 * Starts tracing for this process as `service` when OTEL_SPANS_FILE is set (true); otherwise does
 * nothing (false) and every span below is a shared no-op. Throws when the file is not writable.
 */
export function startTracing(
  service: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const file = env["OTEL_SPANS_FILE"];
  if (file === undefined || file === "" || tracer !== undefined) return tracer !== undefined;
  appendFileSync(file, ""); // fail at startup, not on the first span
  const provider = new TracerProvider({
    spanProcessors: [
      new SimpleSpanProcessor({ exporter: new JsonLinesSpanExporter(file, service) }),
    ],
  });
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  tracer = provider.getTracer("alert-fanout");
  return true;
}

export function tracingEnabled(): boolean {
  return tracer !== undefined;
}

const NOOP_SPAN: TraceSpan = {
  headers: {},
  setAttributes() {},
  fail() {},
  end() {},
};

function wrap(span: Span): TraceSpan {
  const headers: Record<string, string> = {};
  propagation.inject(trace.setSpan(ROOT_CONTEXT, span), headers);
  return {
    headers,
    setAttributes: (a) => void span.setAttributes(a),
    fail(error) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    },
    end: () => span.end(),
  };
}

/** Starts a span, a child of `parent` when it carries a valid traceparent. End it yourself. */
export function startSpan(name: string, options: SpanOptions = {}): TraceSpan {
  if (tracer === undefined) return NOOP_SPAN;
  const parent =
    options.parent === undefined ? ROOT_CONTEXT : propagation.extract(ROOT_CONTEXT, options.parent);
  const span = tracer.startSpan(
    name,
    {
      kind: SPAN_KINDS[options.kind ?? "internal"],
      ...(options.attributes === undefined ? {} : { attributes: options.attributes }),
    },
    parent,
  );
  return wrap(span);
}

/** Runs `fn` in a span that ends when `fn` settles; a rejection marks it failed and is rethrown. */
export async function inSpan<T>(
  name: string,
  options: SpanOptions,
  fn: (span: TraceSpan) => Promise<T>,
): Promise<T> {
  const span = startSpan(name, options);
  try {
    return await fn(span);
  } catch (e) {
    span.fail(e);
    throw e;
  } finally {
    span.end();
  }
}

/** The trace context in AMQP message headers, HTTP headers or a stored traceparent. */
export function traceHeadersOf(
  carrier: Headers | Readonly<Record<string, unknown>> | undefined,
): TraceHeaders {
  const out: Record<string, string> = {};
  for (const name of ["traceparent", "tracestate"]) {
    const v = carrier instanceof Headers ? carrier.get(name) : carrier?.[name];
    if (typeof v === "string" && v !== "") out[name] = v;
  }
  return out;
}
