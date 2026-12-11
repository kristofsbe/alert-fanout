// Integration-test support: a RabbitMQ container with the image compose.yaml pins by digest.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Connection } from "rabbitmq-client";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";

const COMPOSE_FILE = resolve(import.meta.dirname, "..", "..", "compose.yaml");
const USER = "af";
const LOCAL_PASSWORD = "local-only";

export function composeRabbitImage(): string {
  const compose = readFileSync(COMPOSE_FILE, "utf8");
  const image = /^\s*image:\s*(rabbitmq:\S+@sha256:[0-9a-f]{64})\s*$/m.exec(compose)?.[1];
  if (!image) throw new Error("no digest-pinned rabbitmq image in compose.yaml");
  return image;
}

export type TestRabbit = {
  container: StartedTestContainer;
  url: string;
  /** A new connection, closed by stop(). */
  connect(): Promise<Connection>;
  stop(): Promise<void>;
};

export async function startRabbit(): Promise<TestRabbit> {
  const container = await new GenericContainer(composeRabbitImage())
    .withEnvironment({ RABBITMQ_DEFAULT_USER: USER, RABBITMQ_DEFAULT_PASS: LOCAL_PASSWORD })
    .withExposedPorts(5672)
    .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
    .withStartupTimeout(120_000)
    .start();
  const url = `amqp://${USER}:${LOCAL_PASSWORD}@${container.getHost()}:${container.getMappedPort(5672)}`;
  const opened: Connection[] = [];
  return {
    container,
    url,
    async connect() {
      const conn = new Connection({ url, retryLow: 100, retryHigh: 500 });
      conn.on("error", () => {}); // tests assert on outcomes, not on logged connection errors
      opened.push(conn);
      await conn.onConnect(30_000);
      return conn;
    },
    async stop() {
      await Promise.all(opened.map((c) => c.close().catch(() => {})));
      await container.stop();
    },
  };
}
