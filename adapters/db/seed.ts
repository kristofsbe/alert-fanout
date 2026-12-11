// Deterministic synthetic residents. Same seed and count, same rows. No real people: addresses
// are "Street N nr M", phone numbers use the unassigned country code +999, emails are at
// example.test (a reserved TLD), push tokens are random hex.
//
//   DATABASE_URL=postgres://<owner>@host/db node adapters/db/seed.ts --count 300000 --seed 1 [--replace]
import { once } from "node:events";
import { parseArgs } from "node:util";
import { createDb, type Db } from "./client.ts";

export type Bbox = { minLon: number; minLat: number; maxLon: number; maxLat: number };
/** Around Mechelen, Belgium (WGS84). */
export const DEFAULT_BBOX: Bbox = { minLon: 4.4, minLat: 50.98, maxLon: 4.55, maxLat: 51.08 };

export type SyntheticResident = {
  id: number;
  address: string;
  lon: number;
  lat: number;
  phone: string;
  email: string;
  pushToken: string | null;
  channels: ("sms" | "email" | "push")[];
};

/** mulberry32: small, fast, good enough for synthetic data. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function* generateResidents(
  count: number,
  seed: number,
  bbox: Bbox = DEFAULT_BBOX,
  firstId = 1,
): Generator<SyntheticResident> {
  const rand = prng(seed);
  for (let i = 0; i < count; i++) {
    const id = firstId + i;
    const lon = bbox.minLon + rand() * (bbox.maxLon - bbox.minLon);
    const lat = bbox.minLat + rand() * (bbox.maxLat - bbox.minLat);
    const street = 1 + Math.floor(rand() * 400);
    const house = 1 + Math.floor(rand() * 180);
    const channels: SyntheticResident["channels"] = [];
    if (rand() < 0.7) channels.push("sms");
    if (rand() < 0.55) channels.push("email");
    if (rand() < 0.45) channels.push("push");
    if (channels.length === 0) channels.push("sms");
    const token = Math.floor(rand() * 2 ** 32)
      .toString(16)
      .padStart(8, "0");
    yield {
      id,
      address: `Street ${street} nr ${house}`,
      lon: Math.round(lon * 1e7) / 1e7,
      lat: Math.round(lat * 1e7) / 1e7,
      phone: `+999${String(id).padStart(9, "0")}`,
      email: `resident-${id}@example.test`,
      pushToken: channels.includes("push") ? `push-${id.toString(16)}-${token}` : null,
      channels,
    };
  }
}

function copyLine(r: SyntheticResident): string {
  return `${r.id}\t${r.address}\tSRID=4326;POINT(${r.lon} ${r.lat})\t${r.phone}\t${r.email}\t${
    r.pushToken ?? "\\N"
  }\t{${r.channels.join(",")}}\n`;
}

export type SeedOptions = { count: number; seed: number; bbox?: Bbox; replace?: boolean };

/** Loads residents with COPY (run as the owner; af_app cannot insert residents). */
export async function seedResidents(
  sql: Db,
  opts: SeedOptions,
): Promise<{ count: number; ms: number }> {
  const started = performance.now();
  if (opts.replace) {
    await sql`truncate residents restart identity cascade`;
  } else {
    const [row] = await sql<{ any: boolean }[]>`select exists (select 1 from residents) as any`;
    if (row?.any) throw new Error("residents is not empty (use replace)");
  }
  const stream = await sql`
    copy residents (id, address, location, phone, email, push_token, channels) from stdin`.writable();
  let chunk = "";
  let n = 0;
  for (const r of generateResidents(opts.count, opts.seed, opts.bbox)) {
    chunk += copyLine(r);
    if (++n % 5000 === 0) {
      if (!stream.write(chunk)) await once(stream, "drain");
      chunk = "";
    }
  }
  stream.end(chunk);
  await once(stream, "finish");
  await sql`select setval(pg_get_serial_sequence('residents', 'id'), greatest((select max(id) from residents), 1))`;
  await sql`analyze residents`;
  return { count: n, ms: Math.round(performance.now() - started) };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      count: { type: "string", default: "300000" },
      seed: { type: "string", default: "1" },
      replace: { type: "boolean", default: false },
    },
  });
  const url = process.env["DATABASE_URL"];
  if (!url) {
    console.error("DATABASE_URL (the owner role) is required");
    process.exit(2);
  }
  const sql = createDb(url, { max: 1, applicationName: "alert-fanout-seed" });
  try {
    const r = await seedResidents(sql, {
      count: Number(values.count),
      seed: Number(values.seed),
      replace: values.replace,
    });
    console.log(`seeded ${r.count} residents in ${r.ms} ms`);
  } finally {
    await sql.end();
  }
}
