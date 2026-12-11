// Arguments of `node app/redrive/main.ts`.
import { parseArgs } from "node:util";
import { WORK_QUEUES, type WorkQueue } from "../../adapters/broker/topology.ts";

export const USAGE = `usage: node app/redrive/main.ts <queue>... [--limit N]
  <queue>: ${WORK_QUEUES.join(", ")}, or all (moves <queue>.dlq back to <queue>)`;

export type RedriveArgs = { queues: WorkQueue[]; limit?: number };

const isWorkQueue = (q: string): q is WorkQueue => (WORK_QUEUES as string[]).includes(q);

/** Throws an Error with USAGE on anything it does not understand. */
export function parseRedriveArgs(argv: string[]): RedriveArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: { limit: { type: "string" } },
  });
  if (positionals.length === 0) throw new Error(USAGE);
  const queues = positionals.includes("all") ? [...WORK_QUEUES] : positionals;
  const bad = queues.filter((q) => !isWorkQueue(q));
  if (bad.length > 0) throw new Error(`unknown queue ${bad.join(", ")}\n${USAGE}`);
  const out: RedriveArgs = { queues: [...new Set(queues)].filter(isWorkQueue) };
  if (values.limit !== undefined) {
    const limit = Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`bad --limit\n${USAGE}`);
    out.limit = limit;
  }
  return out;
}
