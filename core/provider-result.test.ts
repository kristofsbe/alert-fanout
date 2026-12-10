import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { classifyProviderResult, type ProviderResult } from "./provider-result.ts";
import { fcParams } from "./testing/fc.ts";

const response = (status: number, replayed?: boolean): ProviderResult =>
  replayed === undefined ? { kind: "response", status } : { kind: "response", status, replayed };

describe("classifyProviderResult", () => {
  it("follows the contract table", () => {
    expect(classifyProviderResult(response(202, false))).toBe("accepted");
    expect(classifyProviderResult(response(200, true))).toBe("accepted");
    expect(classifyProviderResult(response(400))).toBe("definite_reject");
    expect(classifyProviderResult(response(409))).toBe("definite_reject");
    expect(classifyProviderResult(response(429))).toBe("retryable");
    expect(classifyProviderResult(response(503))).toBe("retryable");
    expect(classifyProviderResult(response(500))).toBe("ambiguous");
    expect(classifyProviderResult({ kind: "network_error", error: "timeout" })).toBe("ambiguous");
    expect(classifyProviderResult({ kind: "network_error", error: "reset" })).toBe("ambiguous");
  });

  it("only a 2xx proves acceptance; only a 4xx or 503 proves non-acceptance", () => {
    const result = fc.oneof(
      fc.record({
        kind: fc.constant("response" as const),
        status: fc.integer({ min: 0, max: 999 }),
        replayed: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("network_error" as const),
        error: fc.constantFrom("timeout" as const, "reset" as const),
      }),
    );
    fc.assert(
      fc.property(result, (r) => {
        const cls = classifyProviderResult(r);
        const status = r.kind === "response" ? r.status : null;
        const is2xx = status !== null && status >= 200 && status <= 299;
        const notAccepted = status !== null && ((status >= 400 && status <= 499) || status === 503);
        expect(cls === "accepted").toBe(is2xx);
        expect(cls === "definite_reject" || cls === "retryable").toBe(notAccepted);
        expect(cls === "retryable").toBe(status === 429 || status === 503);
        expect(cls === "ambiguous").toBe(!is2xx && !notAccepted);
      }),
      fcParams(10_000),
    );
  });
});
