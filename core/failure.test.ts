import { describe, expect, it } from "vite-plus/test";
import { classifyFailure, transientStep, type TransientPolicy } from "./failure.ts";

const withCode = (code: string, name = "Error") =>
  Object.assign(new Error(`failed: ${code}`), { code, name });
const named = (name: string) => Object.assign(new Error(name), { name });

describe("classifyFailure", () => {
  it("socket, postgres.js connection and timeout errors are transient", () => {
    for (const code of ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN"]) {
      expect(classifyFailure(withCode(code)), code).toBe("transient");
    }
    for (const code of ["CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT"]) {
      expect(classifyFailure(withCode(code)), code).toBe("transient");
    }
    expect(classifyFailure(named("TimeoutError"))).toBe("transient");
  });

  it("postgres connection-class and restart SQLSTATEs are transient", () => {
    for (const code of ["08000", "08006", "08P01", "57P01", "57P02", "57P03", "53300", "40P01"]) {
      expect(classifyFailure(withCode(code, "PostgresError")), code).toBe("transient");
    }
  });

  it("Valkey client connection errors are transient (both .name and Error subclass constructor.name)", () => {
    for (const name of [
      "SocketClosedUnexpectedlyError",
      "ConnectionTimeoutError",
      "ClientOfflineError",
      "SocketTimeoutError",
      "DisconnectsClientError",
      "ReconnectStrategyError",
    ]) {
      expect(classifyFailure(named(name)), name).toBe("transient");
    }
    class SocketClosedUnexpectedlyError extends Error {}
    class ClientClosedError extends Error {}
    const sub = new SocketClosedUnexpectedlyError("Socket closed unexpectedly");
    expect(sub.name).toBe("Error");
    expect(classifyFailure(sub)).toBe("transient");
    expect(classifyFailure(new ClientClosedError("closed"))).toBe("permanent");
  });

  it("anything else is permanent", () => {
    expect(classifyFailure(new Error("batch 7 is for email"))).toBe("permanent");
    expect(classifyFailure(withCode("23505", "PostgresError"))).toBe("permanent"); // unique
    expect(classifyFailure(withCode("42501", "PostgresError"))).toBe("permanent"); // privilege
    expect(classifyFailure(withCode("P0001", "PostgresError"))).toBe("permanent"); // raise
    expect(classifyFailure(named("ModeMismatchError"))).toBe("permanent");
    expect(classifyFailure(named("ClientClosedError"))).toBe("permanent");
    expect(classifyFailure("ECONNREFUSED")).toBe("permanent");
    expect(classifyFailure(null)).toBe("permanent");
    expect(classifyFailure(undefined)).toBe("permanent");
  });

  it("follows the cause chain", () => {
    expect(classifyFailure(new Error("wrapped", { cause: withCode("ECONNREFUSED") }))).toBe(
      "transient",
    );
    expect(classifyFailure(new Error("wrapped", { cause: new Error("bug") }))).toBe("permanent");
  });

  it("an AggregateError is transient only if every error in it is", () => {
    const t = withCode("ECONNRESET");
    expect(classifyFailure(new AggregateError([t, named("TimeoutError")]))).toBe("transient");
    expect(classifyFailure(new AggregateError([t, new Error("bug")]))).toBe("permanent");
    expect(classifyFailure(new AggregateError([]))).toBe("permanent");
  });

  it("stops on a cause cycle", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    Object.assign(a, { cause: b });
    expect(classifyFailure(a)).toBe("permanent");
  });
});

describe("transientStep", () => {
  const policy: TransientPolicy = { baseMs: 100, capMs: 1_000, maxHoldMs: 3_000 };
  const top = () => 0.999_999;

  it("retries after a capped exponential backoff", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => transientStep(n, 0, policy, top))).toEqual([
      { kind: "retry", ms: 100 },
      { kind: "retry", ms: 200 },
      { kind: "retry", ms: 400 },
      { kind: "retry", ms: 800 },
      { kind: "retry", ms: 1_000 },
      { kind: "retry", ms: 1_000 },
    ]);
  });

  it("releases the message once the next wait would pass the hold budget", () => {
    expect(transientStep(9, 2_000, policy, top)).toEqual({ kind: "retry", ms: 1_000 });
    expect(transientStep(9, 2_001, policy, top)).toEqual({ kind: "release" });
    expect(transientStep(1, 3_000, policy, () => 0)).toEqual({ kind: "retry", ms: 0 });
    expect(transientStep(1, 3_001, policy, () => 0)).toEqual({ kind: "release" });
  });
});
