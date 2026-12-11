// Integration-test support: a Valkey container with the image compose.yaml pins by digest.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";

const COMPOSE_FILE = resolve(import.meta.dirname, "..", "..", "compose.yaml");

export function composeValkeyImage(): string {
  const compose = readFileSync(COMPOSE_FILE, "utf8");
  const image = /^\s*image:\s*(valkey\/valkey:\S+@sha256:[0-9a-f]{64})\s*$/m.exec(compose)?.[1];
  if (!image) throw new Error("no digest-pinned valkey image in compose.yaml");
  return image;
}

export type TestValkey = { container: StartedTestContainer; url: string; stop(): Promise<void> };

export async function startValkey(): Promise<TestValkey> {
  const container = await new GenericContainer(composeValkeyImage())
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .start();
  return {
    container,
    url: `redis://${container.getHost()}:${container.getMappedPort(6379)}`,
    async stop() {
      await container.stop();
    },
  };
}
