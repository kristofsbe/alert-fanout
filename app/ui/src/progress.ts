// draft: needs Gemini pass
// Pure helpers for the alert page: what "finished" means and the text for the live region.
import type { AlertProgress, ProgressCounts } from "../../../contracts/alerts.ts";
import { CHANNEL_LABEL } from "./labels.ts";

/** Deliveries whose attempt reached a final state (accepted, failed or unknown). */
export const finished = (c: ProgressCounts) => c.accepted + c.failed + c.unknown;

/** Fan-out done and no delivery left queued or sending. Receipts may still change outcomes. */
export const attemptsDone = (p: AlertProgress) =>
  p.fanoutDone && p.totals.queued + p.totals.sending === 0;

export const percent = (part: number, whole: number) =>
  whole === 0 ? 0 : Math.floor((part * 100) / whole);

export function statusText(p: AlertProgress | undefined): string {
  if (p === undefined) return "Connecting to the progress stream…";
  if (!p.fanoutDone) return "Selecting residents in the area…";
  if (!attemptsDone(p)) return "Sending…";
  return "All attempts finished. Delivery receipts can still update the receipt columns.";
}

/** One sentence per channel for the polite live region. */
export function announcement(p: AlertProgress): string {
  const parts = p.channels.map(
    (c) =>
      `${CHANNEL_LABEL[c.channel]}: ${finished(c)} of ${c.total} finished, ${c.failed} failed, ${c.unknown} unknown.`,
  );
  return `${statusText(p)} ${parts.join(" ")}`;
}
