// Starts services from compose.yaml under the scenario's unique project name and returns their
// host endpoints. Registers `docker compose down -v` as cleanup (also on failure or SIGINT).
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { ScenarioContext } from "./scenario.ts";

const composeFile = resolve(import.meta.dirname, "../../compose.yaml");
const IMAGES: Record<Service, string> = {
  postgres: "postgis/postgis:18-3.6",
  rabbitmq: "rabbitmq:4.3.8-management-alpine",
  valkey: "valkey/valkey:9.1.5-alpine",
};

export type Service = "postgres" | "rabbitmq" | "valkey";

export type StackEndpoints = {
  postgresUrl?: string;
  amqpUrl?: string;
  rabbitManagementUrl?: string;
  valkeyUrl?: string;
};

function compose(project: string, args: string[]): string {
  return execFileSync("docker", ["compose", "-p", project, "-f", composeFile, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function hostPort(project: string, service: Service, port: number): number {
  const out = compose(project, ["port", service, String(port)]);
  const value = Number(out.slice(out.lastIndexOf(":") + 1));
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`no host port for ${service}:${port}`);
  return value;
}

export async function composeUp(
  ctx: ScenarioContext,
  services: Service[],
): Promise<StackEndpoints> {
  ctx.onCleanup(() => {
    compose(ctx.project, ["down", "-v", "--remove-orphans", "--timeout", "5"]);
  });
  await ctx.time("compose-up", async () => {
    compose(ctx.project, ["up", "-d", "--wait", "--wait-timeout", "180", ...services]);
  });
  for (const s of services) await ctx.recordImage(IMAGES[s]);
  const out: StackEndpoints = {};
  if (services.includes("postgres")) {
    out.postgresUrl = `postgres://af_owner:local-only@127.0.0.1:${hostPort(ctx.project, "postgres", 5432)}/alert_fanout`;
  }
  if (services.includes("rabbitmq")) {
    out.amqpUrl = `amqp://af:local-only@127.0.0.1:${hostPort(ctx.project, "rabbitmq", 5672)}`;
    out.rabbitManagementUrl = `http://127.0.0.1:${hostPort(ctx.project, "rabbitmq", 15672)}`;
  }
  if (services.includes("valkey")) {
    out.valkeyUrl = `redis://127.0.0.1:${hostPort(ctx.project, "valkey", 6379)}`;
  }
  return out;
}
