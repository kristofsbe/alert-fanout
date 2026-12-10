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
