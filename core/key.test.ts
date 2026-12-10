import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { deliveryKey, parseDeliveryKey, type Channel, type DeliveryIdempotencyKey } from "./key.ts";
import { fcParams } from "./testing/fc.ts";

const channel = fc.constantFrom<Channel>("sms", "email", "push");
const tuple = fc.tuple(fc.uuid(), fc.uuid(), channel);

describe("deliveryKey", () => {
  it("is the lowercase hex SHA-256 of alertId:residentId:channel", () => {
    const key = deliveryKey(
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "sms",
    );
    expect(key).toBe("5d3ec3ecc42b6d761062db34b469ebf5907d9888dd82f4b93710c6c027c0f886");
  });

  it("always parses back to itself", () => {
    fc.assert(
      fc.property(tuple, ([a, r, c]) => {
        const key = deliveryKey(a, r, c);
        const parsed = parseDeliveryKey(key);
        return parsed.ok && parsed.value === key;
      }),
      fcParams(10_000),
    );
  });

  it("maps distinct (alert, resident, channel) to distinct keys", () => {
    fc.assert(
      fc.property(tuple, tuple, (x, y) => {
        const same = x[0] === y[0] && x[1] === y[1] && x[2] === y[2];
        return (deliveryKey(...x) === deliveryKey(...y)) === same;
      }),
      fcParams(10_000),
    );
  });
});

describe("parseDeliveryKey", () => {
  it("accepts exactly 64 lowercase hex characters", () => {
    // Valid keys, near-misses (mixed case, length 62..66) and arbitrary ASCII.
    const input = fc.oneof(
      fc.stringMatching(/^[0-9a-f]{64}$/),
      fc.stringMatching(/^[0-9a-fA-F]{62,66}$/),
      fc.string({ unit: "binary-ascii", maxLength: 70 }),
    );
    fc.assert(
      fc.property(input, (s) => {
        expect(parseDeliveryKey(s).ok).toBe(/^[0-9a-f]{64}$/.test(s));
      }),
      fcParams(10_000),
    );
  });

  it("rejects uppercase, short and non-hex input", () => {
    const valid = "a".repeat(64);
    expect(parseDeliveryKey(valid).ok).toBe(true);
    for (const bad of ["A".repeat(64), "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}g`, ""]) {
      expect(parseDeliveryKey(bad)).toEqual({ ok: false, error: "not_lowercase_hex_sha256" });
    }
  });

  it("is the only way besides deliveryKey to get the brand", () => {
    // @ts-expect-error a plain string is not a DeliveryIdempotencyKey
    const key: DeliveryIdempotencyKey = "a".repeat(64);
    expect(key).toHaveLength(64);
  });
});
