// Startup check: the provider the worker will call must be live on the worker's channel and in the
// mode the worker relies on (PROVIDER_MODE, which channel_settings must also match). PROVIDER_MODE
// alone is only a claim; a keyed worker against an unkeyed provider would repeat uncertain sends.
import type { Channel } from "../../contracts/alerts.ts";
import type { ProviderMode } from "../../contracts/fake-provider.ts";
import {
  ProviderUnavailableError,
  type ProviderClient,
  type ProviderInfo,
} from "../../adapters/provider/client.ts";
import type { Log } from "../runtime.ts";
import { sleep } from "../runtime.ts";
import { ModeMismatchError } from "./batch.ts";

export type ProviderCheck = {
  channel: Channel;
  mode: ProviderMode;
  /** How long to wait for a provider that is not up yet. A mismatch is never retried. */
  waitMs: number;
  /** Per request. */
  timeoutMs: number;
  signal: AbortSignal;
  log: Log;
  /** Default 500 ms between tries. */
  retryMs?: number;
};

/** Throws ModeMismatchError if the live channel or mode differs from the worker's. */
export function assertProviderMatches(
  channel: Channel,
  mode: ProviderMode,
  live: ProviderInfo,
): void {
  if (live.channel !== channel || live.mode !== mode) {
    throw new ModeMismatchError(
      `provider is ${live.channel} ${live.mode}, worker is ${channel} with PROVIDER_MODE ${mode}`,
    );
  }
}

/** Reads the provider's live channel and mode (waiting up to `waitMs` for it) and checks both. */
export async function checkProvider(
  client: ProviderClient,
  o: ProviderCheck,
): Promise<ProviderInfo> {
  const deadline = Date.now() + o.waitMs;
  for (;;) {
    try {
      const live = await client.info({ timeoutMs: o.timeoutMs });
      assertProviderMatches(o.channel, o.mode, live);
      return live;
    } catch (e) {
      if (!(e instanceof ProviderUnavailableError) || Date.now() >= deadline || o.signal.aborted) {
        throw e;
      }
      o.log("provider not ready", { error: e.message });
      await sleep(o.retryMs ?? 500, o.signal);
    }
  }
}
