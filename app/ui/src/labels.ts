import type { Channel, ProgressCounts } from "../../../contracts/alerts.ts";

export const CHANNELS: readonly Channel[] = ["sms", "email", "push"];

export const CHANNEL_LABEL: Record<Channel, string> = {
  sms: "SMS",
  email: "Email",
  push: "Push notification",
};

/** Counter columns in display order: attempt states, then outcomes from delivery receipts. */
export const COUNTERS: readonly { key: keyof ProgressCounts; label: string }[] = [
  { key: "total", label: "Total" },
  { key: "queued", label: "Queued" },
  { key: "sending", label: "Sending" },
  { key: "accepted", label: "Accepted" },
  { key: "failed", label: "Failed" },
  { key: "unknown", label: "Unknown" },
  { key: "outcomeSent", label: "Sent (receipt)" },
  { key: "outcomeDelivered", label: "Delivered (receipt)" },
  { key: "outcomeFailed", label: "Failed (receipt)" },
];
