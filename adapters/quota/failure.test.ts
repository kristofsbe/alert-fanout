import {
  ClientClosedError,
  ClientOfflineError,
  ConnectionTimeoutError,
  DisconnectsClientError,
  SocketClosedUnexpectedlyError,
  SocketTimeoutError,
} from "redis";
import { describe, expect, it } from "vite-plus/test";
import { classifyFailure } from "../../core/failure.ts";

describe("classifyFailure with real node-redis errors", () => {
  it("classifies real Valkey connection drop errors as transient even when .name is Error", () => {
    const transient = [
      new SocketClosedUnexpectedlyError(),
      new ConnectionTimeoutError(),
      new ClientOfflineError(),
      new SocketTimeoutError(500),
      new DisconnectsClientError(),
    ];
    for (const err of transient) {
      expect(err.name, err.constructor.name).toBe("Error");
      expect(classifyFailure(err), err.constructor.name).toBe("transient");
    }
  });

  it("keeps ClientClosedError permanent", () => {
    expect(classifyFailure(new ClientClosedError())).toBe("permanent");
  });
});
