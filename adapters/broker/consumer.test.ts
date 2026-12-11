import { describe, expect, test } from "vite-plus/test";
import { failureVerdict } from "./consumer.ts";
import { topology } from "./topology.ts";

describe("failureVerdict", () => {
  test("requeues until the last allowed delivery, then dead-letters", () => {
    expect([0, 1, 2, 3].map((n) => failureVerdict(n, 3))).toEqual([
      "requeue",
      "requeue",
      "dead_letter",
      "dead_letter",
    ]);
    expect(failureVerdict(0, 1)).toBe("dead_letter");
  });
});

describe("topology", () => {
  test("every work queue is a quorum queue with a delivery limit and its own DLQ", () => {
    const t = topology({ deliveryLimit: 4 });
    const work = t.queues.filter((q) => !q.queue.endsWith(".dlq"));
    expect(work.map((q) => q.queue).sort()).toEqual([
      "deliveries.email",
      "deliveries.push",
      "deliveries.sms",
      "receipts",
    ]);
    for (const q of work) {
      expect(q.arguments).toMatchObject({
        "x-queue-type": "quorum",
        "x-delivery-limit": 4,
        "x-dead-letter-routing-key": `${q.queue}.dlq`,
      });
      expect(t.queueBindings).toContainEqual(
        expect.objectContaining({ queue: `${q.queue}.dlq`, routingKey: `${q.queue}.dlq` }),
      );
    }
  });
});
