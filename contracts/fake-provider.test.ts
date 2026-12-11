import { describe, expect, test } from "vite-plus/test";
import {
  EXPECTED_MODE_HEADER,
  PROVES_NO_NEW_ACCEPTANCE,
  ProviderHealth,
  SendMessageError,
} from "./fake-provider.ts";

describe("mode safety in the contract", () => {
  test("ProviderHealth carries the live channel and mode, nothing else", () => {
    expect(ProviderHealth.parse({ status: "ok", channel: "sms", mode: "unkeyed" })).toEqual({
      status: "ok",
      channel: "sms",
      mode: "unkeyed",
    });
    expect(ProviderHealth.safeParse({ status: "ok", channel: "sms" }).success).toBe(false);
    expect(ProviderHealth.safeParse({ status: "ok", channel: "sms", mode: "fifo" }).success).toBe(
      false,
    );
    expect(
      ProviderHealth.safeParse({ status: "ok", channel: "sms", mode: "keyed", extra: 1 }).success,
    ).toBe(false);
  });

  test("412 mode_mismatch is a typed error that proves no new acceptance", () => {
    const body = SendMessageError.parse({
      error: "mode_mismatch",
      attemptSeq: 3,
      providerMode: "unkeyed",
    });
    expect(body.providerMode).toBe("unkeyed");
    expect(PROVES_NO_NEW_ACCEPTANCE[412]).toBe("mode_mismatch");
    expect(SendMessageError.safeParse({ error: "mode_mismatch" }).success).toBe(false);
    expect(
      SendMessageError.safeParse({ error: "mode_mismatch", attemptSeq: 1, providerMode: "x" })
        .success,
    ).toBe(false);
  });

  test("the expected-mode header name is lower case", () => {
    expect(EXPECTED_MODE_HEADER).toBe(EXPECTED_MODE_HEADER.toLowerCase());
  });
});
