import { describe, expect, test, vi } from "vite-plus/test";
import {
  amqpUrl,
  ConfigError,
  databaseUrl,
  parseEnv,
  providerUrl,
  workerChannel,
  Failpoint,
} from "./config.ts";
import { createLimiter, failpoint } from "./runtime.ts";

describe("config", () => {
  test("PG* variables (ECS names) build the database URL, credentials encoded", () => {
    const url = databaseUrl({
      PGHOST: "db.internal",
      PGPORT: "5433",
      PGDATABASE: "alert_fanout",
      PGUSER: "af_app",
      PGPASSWORD: "p@ss/word",
      PGSSLMODE: "require",
    });
    const u = new URL(url);
    expect([u.hostname, u.port, u.pathname, u.username]).toEqual([
      "db.internal",
      "5433",
      "/alert_fanout",
      "af_app",
    ]);
    expect(decodeURIComponent(u.password)).toBe("p@ss/word");
    expect(u.searchParams.get("sslmode")).toBe("require");
  });

  test("RABBITMQ_ENDPOINT plus credentials build the AMQP URL", () => {
    const u = new URL(
      amqpUrl({
        RABBITMQ_ENDPOINT: "amqps://b-1.mq.internal:5671",
        RABBITMQ_USERNAME: "af",
        RABBITMQ_PASSWORD: "x",
      }),
    );
    expect([u.protocol, u.host, u.username, u.password]).toEqual([
      "amqps:",
      "b-1.mq.internal:5671",
      "af",
      "x",
    ]);
  });

  test("errors name the variables, never the values", () => {
    try {
      databaseUrl({ PGHOST: "h", PGUSER: "u", PGPASSWORD: "secret-value" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect(JSON.stringify((e as ConfigError).issues)).not.toContain("secret-value");
      expect((e as Error).message).not.toContain("secret-value");
    }
  });

  test("worker channel from CHANNEL or ROLE=worker-<channel>; provider URL per channel", () => {
    expect(workerChannel({ CHANNEL: "email" })).toBe("email");
    expect(workerChannel({ ROLE: "worker-push" })).toBe("push");
    expect(() => workerChannel({ ROLE: "api" })).toThrow(ConfigError);
    expect(providerUrl("sms", { FAKE_SMS_URL: "http://fake-sms:3000" })).toBe(
      "http://fake-sms:3000",
    );
    expect(() => providerUrl("sms", {})).toThrow(ConfigError);
  });

  test("failpoint defaults to the first hit; unknown names are refused", () => {
    expect(parseEnv(Failpoint, { FAILPOINT: "after_provider_accept" })).toEqual({
      FAILPOINT: "after_provider_accept",
      FAILPOINT_AT: 1,
    });
    expect(() => parseEnv(Failpoint, { FAILPOINT: "before_lunch" })).toThrow(ConfigError);
  });
});

describe("failpoint", () => {
  test("SIGKILLs this process on the FAILPOINT_AT-th hit of its own name only", () => {
    const kills: [number, string | number | undefined][] = [];
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      kills.push([pid, signal]);
      return true;
    });
    try {
      const config = { FAILPOINT: "after_provider_accept" as const, FAILPOINT_AT: 3 };
      const hit = failpoint("after_provider_accept", config, () => {});
      const other = failpoint("after_broker_confirm", config, () => {});
      for (let i = 0; i < 5; i++) {
        hit();
        other();
      }
      expect(kills).toEqual([[process.pid, "SIGKILL"]]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("createLimiter", () => {
  test("never runs more than n tasks at once and runs them all", async () => {
    const limit = createLimiter(3);
    let active = 0;
    let peak = 0;
    const done = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        limit(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, (i % 4) + 1));
          active -= 1;
          return i;
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(done).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });
});
