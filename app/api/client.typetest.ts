// Compile-time checks for the typed client (checked by `tsc` and `vp check`, never executed).
// Keep each @ts-expect-error case on one line so both checkers report it on that line.
import { hc } from "hono/client";
import type { AppType } from "./app.ts";

const client = hc<AppType>("http://localhost");
type AlertBody = Parameters<typeof client.alerts.$post>[0]["json"];
const area: AlertBody["area"] = { type: "Polygon", coordinates: [] };
const message = { title: "t", body: "b" };

// @ts-expect-error channels must be "sms" | "email" | "push"
export const badChannel: AlertBody = { area, message, channels: ["fax"] };
// @ts-expect-error message is required
export const noMessage: AlertBody = { area, channels: ["sms"] };

export async function typedResponse(): Promise<string | undefined> {
  const res = await client.alerts.$post({ json: { area, message, channels: ["sms"] } });
  if (res.status !== 202) return undefined;
  const body = await res.json();
  // @ts-expect-error the 202 body has no `error`
  const missing: unknown = body.error;
  return missing === undefined ? body.alertId : undefined;
}
