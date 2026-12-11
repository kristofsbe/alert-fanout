import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import {
  classifyProviderResult,
  type ProviderBody,
  type ProviderErrorCode,
  type ProviderResult,
} from "./provider-result.ts";
import { fcParams } from "./testing/fc.ts";

const res = (status: number, body: ProviderBody): ProviderResult => ({
  kind: "response",
  status,
  body,
});
const error = (code: ProviderErrorCode): ProviderBody => ({ kind: "error", error: code });

describe("classifyProviderResult", () => {
  it("follows the contract table", () => {
    expect(classifyProviderResult(res(202, { kind: "accepted", replayed: false }))).toBe(
      "accepted",
    );
    expect(classifyProviderResult(res(200, { kind: "accepted", replayed: true }))).toBe("accepted");
    expect(classifyProviderResult(res(400, error("invalid_request")))).toBe("definite_reject");
    expect(classifyProviderResult(res(412, error("mode_mismatch")))).toBe("mode_mismatch");
    expect(classifyProviderResult(res(409, error("key_conflict")))).toBe("key_conflict");
    expect(classifyProviderResult(res(429, error("rate_limited")))).toBe("retryable");
    expect(classifyProviderResult(res(503, error("unavailable")))).toBe("retryable");
    expect(classifyProviderResult(res(500, error("internal")))).toBe("ambiguous");
    expect(classifyProviderResult({ kind: "network_error", error: "timeout" })).toBe("ambiguous");
    expect(classifyProviderResult({ kind: "network_error", error: "reset" })).toBe("ambiguous");
  });

  it("treats a status without its contract body as ambiguous", () => {
    expect(classifyProviderResult(res(503, { kind: "unparseable" }))).toBe("ambiguous");
    expect(classifyProviderResult(res(202, { kind: "unparseable" }))).toBe("ambiguous");
    expect(classifyProviderResult(res(429, error("unavailable")))).toBe("ambiguous");
    expect(classifyProviderResult(res(500, { kind: "accepted", replayed: false }))).toBe(
      "ambiguous",
    );
  });

  it("proves acceptance or non-acceptance only from the exact contract pairs", () => {
    const body: fc.Arbitrary<ProviderBody> = fc.oneof(
      fc.record({ kind: fc.constant("accepted" as const), replayed: fc.boolean() }),
      fc.record({
        kind: fc.constant("error" as const),
        error: fc.constantFrom<ProviderErrorCode>(
          "invalid_request",
          "mode_mismatch",
          "key_conflict",
          "rate_limited",
          "unavailable",
          "internal",
        ),
      }),
      fc.constant({ kind: "unparseable" as const }),
    );
    const status = fc.oneof(
      fc.constantFrom(200, 202, 400, 409, 412, 429, 500, 502, 503),
      fc.integer({ min: 0, max: 999 }),
    );
    const result: fc.Arbitrary<ProviderResult> = fc.oneof(
      fc.record({ kind: fc.constant("response" as const), status, body }),
      fc.record({
        kind: fc.constant("network_error" as const),
        error: fc.constantFrom("timeout" as const, "reset" as const),
      }),
    );
    fc.assert(
      fc.property(result, (r) => {
        const cls = classifyProviderResult(r);
        const pair =
          r.kind === "response"
            ? `${r.status} ${r.body.kind === "error" ? r.body.error : r.body.kind}`
            : "";
        const is2xxAccepted =
          r.kind === "response" && r.body.kind === "accepted" && r.status >= 200 && r.status <= 299;
        expect(cls === "accepted").toBe(is2xxAccepted);
        expect(cls === "definite_reject").toBe(pair === "400 invalid_request");
        expect(cls === "retryable").toBe(pair === "429 rate_limited" || pair === "503 unavailable");
        expect(cls === "key_conflict").toBe(pair === "409 key_conflict");
        expect(cls === "mode_mismatch").toBe(pair === "412 mode_mismatch");
      }),
      fcParams(10_000),
    );
  });
});
