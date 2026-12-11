// HTTP contract for alerts. The area is plain GeoJSON (RFC 7946, WGS84 lon/lat).
import { z } from "zod";

export const Channel = z.enum(["sms", "email", "push"]);
export type Channel = z.infer<typeof Channel>;

const Position = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);

const LinearRing = z
  .array(Position)
  .min(4)
  .refine((ring) => {
    const first = ring[0];
    const last = ring[ring.length - 1];
    return (
      first !== undefined && last !== undefined && first[0] === last[0] && first[1] === last[1]
    );
  }, "a linear ring must be closed (first position equals last)");

export const PolygonGeometry = z.object({
  type: z.literal("Polygon"),
  coordinates: z.array(LinearRing).min(1),
});

export const MultiPolygonGeometry = z.object({
  type: z.literal("MultiPolygon"),
  coordinates: z.array(z.array(LinearRing).min(1)).min(1),
});

export const AreaGeometry = z.discriminatedUnion("type", [PolygonGeometry, MultiPolygonGeometry]);
export type AreaGeometry = z.infer<typeof AreaGeometry>;

export const CreateAlertRequest = z.strictObject({
  area: AreaGeometry,
  message: z.strictObject({
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().min(1).max(1000),
  }),
  channels: z
    .array(Channel)
    .min(1)
    .refine((cs) => new Set(cs).size === cs.length, "channels must be unique"),
});
export type CreateAlertRequest = z.infer<typeof CreateAlertRequest>;

export const CreateAlertAccepted = z.object({
  alertId: z.uuid(),
  status: z.literal("accepted"),
});
export type CreateAlertAccepted = z.infer<typeof CreateAlertAccepted>;

/** Body of every 4xx the API returns. */
export const ProblemBody = z.object({
  error: z.string(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
export type ProblemBody = z.infer<typeof ProblemBody>;

const Count = z.number().int().nonnegative();

/** Deliveries by current attempt state, and by current outcome (from receipts). */
export const ProgressCounts = z.strictObject({
  total: Count,
  queued: Count,
  sending: Count,
  accepted: Count,
  failed: Count,
  unknown: Count,
  outcomeSent: Count,
  outcomeDelivered: Count,
  outcomeFailed: Count,
});
export type ProgressCounts = z.infer<typeof ProgressCounts>;

/** GET /alerts/:id/progress, and the data of every `progress` event on the SSE stream. */
export const AlertProgress = z.strictObject({
  alertId: z.uuid(),
  fanoutDone: z.boolean(),
  channels: z.array(z.strictObject({ channel: Channel, ...ProgressCounts.shape })),
  totals: ProgressCounts,
});
export type AlertProgress = z.infer<typeof AlertProgress>;

/**
 * GET /alerts/:id/unreachable, by delivery id: deliveries whose attempt ended `failed` or
 * `unknown`, and deliveries whose receipt says `failed` (whatever the attempt state).
 */
export const UnreachablePage = z.strictObject({
  items: z.array(
    z.strictObject({
      deliveryId: z.number().int().positive(),
      residentId: z.number().int().positive(),
      address: z.string(),
      channel: Channel,
      attemptState: z.enum(["queued", "sending", "accepted", "failed", "unknown"]),
      attemptNo: z.number().int().positive(),
      outcomeState: z.enum(["sent", "delivered", "failed"]).nullable(),
    }),
  ),
  /** Pass as `after` for the next page; null on the last page. */
  nextAfter: z.number().int().positive().nullable(),
});
export type UnreachablePage = z.infer<typeof UnreachablePage>;

/** 202 body of POST /receipts/:channel. */
export const ReceiptQueued = z.strictObject({ status: z.literal("queued") });
export type ReceiptQueued = z.infer<typeof ReceiptQueued>;
