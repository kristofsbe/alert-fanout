// The local stack starts with unique ports under a per-worktree project name and tears down.
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { createClient } from "redis";
import { Connection } from "rabbitmq-client";
import { composeUp } from "../lib/compose.ts";
import { defineScenario } from "../lib/scenario.ts";

export default defineScenario({
  name: "stack-up",
  description: "PostgreSQL/PostGIS, RabbitMQ and Valkey start from compose.yaml and answer",
  covers: ["compose.yaml", "proof/lib/compose.ts"],
  async run(ctx) {
    const stack = await composeUp(ctx, ["postgres", "rabbitmq", "valkey"]);

    const sql = postgres(stack.postgresUrl ?? "", { max: 1, onnotice: () => {} });
    try {
      await sql`CREATE EXTENSION IF NOT EXISTS postgis`;
      const [row] = await sql<{ pg: string; postgis: string }[]>`
        SELECT current_setting('server_version') AS pg, postgis_lib_version() AS postgis`;
      ctx.assert(
        "postgres 18 with postgis 3.6",
        !!row && row.pg.startsWith("18.") && row.postgis.startsWith("3.6"),
        row,
      );
    } finally {
      await sql.end();
    }

    const valkey = createClient({ url: stack.valkeyUrl ?? "" });
    await valkey.connect();
    const info = await valkey.info("server");
    ctx.assert(
      "valkey 9.1",
      /valkey_version:9\.1\./.test(info),
      /valkey_version:\S+/.exec(info)?.[0],
    );
    valkey.destroy();

    const rabbit = new Connection(stack.amqpUrl ?? "");
    await rabbit.onConnect(10_000);
    await rabbit.close();
    const overview = await fetch(`${stack.rabbitManagementUrl ?? ""}/api/overview`, {
      headers: { authorization: `Basic ${Buffer.from("af:local-only").toString("base64")}` },
    });
    const { rabbitmq_version: version } = (await overview.json()) as { rabbitmq_version: string };
    ctx.assert("rabbitmq 4.3 accepts AMQP connections", version.startsWith("4.3."), { version });

    const ps = execFileSync(
      "docker",
      [
        "ps",
        "--filter",
        `label=com.docker.compose.project=${ctx.project}`,
        "--format",
        "{{.Names}} {{.Ports}}",
      ],
      { encoding: "utf8" },
    );
    ctx.assert(
      "no fixed host ports",
      !/0\.0\.0\.0:(5432|5672|6379)->/.test(ps),
      ps.trim().split("\n"),
    );
  },
});
