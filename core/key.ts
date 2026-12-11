import { createHash } from "node:crypto";
import { err, ok, type Brand, type Result } from "./brand.ts";

/** Mirrors `Channel` in contracts/alerts.ts (core/ may not import contracts/). */
export type Channel = "sms" | "email" | "push";

/** Lowercase hex SHA-256 of `"{alertId}:{residentId}:{channel}"`. Made only by this module. */
export type DeliveryIdempotencyKey = Brand<string, "DeliveryIdempotencyKey">;

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** Alert and resident ids are UUIDs, so neither contains ":" and the joined string is unambiguous. */
export function deliveryKey(
  alertId: string,
  residentId: string,
  channel: Channel,
): DeliveryIdempotencyKey {
  const hex = createHash("sha256").update(`${alertId}:${residentId}:${channel}`).digest("hex");
  return hex as DeliveryIdempotencyKey;
}

export function parseDeliveryKey(
  hex: string,
): Result<DeliveryIdempotencyKey, "not_lowercase_hex_sha256"> {
  return HEX_SHA256.test(hex) ? ok(hex as DeliveryIdempotencyKey) : err("not_lowercase_hex_sha256");
}
