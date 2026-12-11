import { describe, expect, test } from "vite-plus/test";
import { parseRedriveArgs } from "./args.ts";

describe("parseRedriveArgs", () => {
  test("named queues, deduplicated, with an optional limit", () => {
    expect(parseRedriveArgs(["receipts", "deliveries.sms", "receipts"])).toEqual({
      queues: ["receipts", "deliveries.sms"],
    });
    expect(parseRedriveArgs(["deliveries.push", "--limit", "5"])).toEqual({
      queues: ["deliveries.push"],
      limit: 5,
    });
  });

  test("all means every work queue", () => {
    expect(parseRedriveArgs(["all"]).queues.sort()).toEqual([
      "deliveries.email",
      "deliveries.push",
      "deliveries.sms",
      "receipts",
    ]);
  });

  test("refuses no queue, an unknown queue, a DLQ name and a bad limit", () => {
    expect(() => parseRedriveArgs([])).toThrow(/usage/);
    expect(() => parseRedriveArgs(["deliveries.fax"])).toThrow(/unknown queue/);
    expect(() => parseRedriveArgs(["receipts.dlq"])).toThrow(/unknown queue/);
    expect(() => parseRedriveArgs(["receipts", "--limit", "0"])).toThrow(/bad --limit/);
    expect(() => parseRedriveArgs(["receipts", "--limit", "x"])).toThrow(/bad --limit/);
    expect(() => parseRedriveArgs(["receipts", "--force"])).toThrow();
  });
});
