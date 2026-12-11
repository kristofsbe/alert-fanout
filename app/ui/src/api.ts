// Typed client for the API (Hono `hc` over the API's own route types). The browser calls the API
// at VITE_API_BASE (default `/api`, which the UI server proxies to API_URL).
import { hc } from "hono/client";
import type { AppType } from "../../api/app.ts";
import { ProblemBody } from "../../../contracts/alerts.ts";

const base: string = import.meta.env["VITE_API_BASE"] ?? "/api";

/** Absolute API base URL in the browser. */
export function apiBase(): string {
  return new URL(base, window.location.origin).href.replace(/\/$/, "");
}

export function api() {
  return hc<AppType>(apiBase());
}

/** The 4xx problem body, or a generic one when the response is not JSON in that shape. */
export async function problemOf(res: Response): Promise<ProblemBody> {
  try {
    const parsed = ProblemBody.safeParse(await res.json());
    if (parsed.success) return parsed.data;
  } catch {
    // not JSON
  }
  return { error: `HTTP ${res.status}` };
}
