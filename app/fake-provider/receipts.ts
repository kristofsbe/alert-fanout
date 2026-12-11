// Receipt emitter: posts due receipts from the ledger to `receiptUrl`, one at a time in emission
// order, and retries a copy on any non-2xx or network error (at least once delivery).
// Time comes from `now`; `tick()` does one pass, so tests drive it without real timers.
import type { Receipt } from "../../contracts/fake-provider.ts";
import type { FakeLedger } from "./ledger.ts";

/** Resolves true on a 2xx from the receiver, false on anything else. Must not throw. */
export type PostReceipt = (url: string, receipt: Receipt) => Promise<boolean>;

export type Timers = {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export type ReceiptEmitterDeps = {
  ledger: FakeLedger;
  now: () => number;
  post?: PostReceipt;
  /** Retry delay after the n-th failure: min(retryMaxMs, retryBaseMs * 2^(n-1)). */
  retryBaseMs?: number;
  retryMaxMs?: number;
  timers?: Timers;
  log?: (event: Record<string, unknown>) => void;
};

export type TickResult = { delivered: number; failed: number };

export type ReceiptEmitter = {
  /** One pass over the receipts due now. Concurrent calls share the pass in progress. */
  tick(): Promise<TickResult>;
  /** Calls `tick` every `intervalMs` (real timers unless `timers` is injected). */
  start(intervalMs?: number): void;
  /** Stops the interval and waits for the pass in progress. */
  stop(): Promise<void>;
  readonly pendingReceipts: number;
};

export function fetchPostReceipt(timeoutMs = 5_000): PostReceipt {
  return async (url, receipt) => {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(receipt),
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  };
}

const realTimers: Timers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export function createReceiptEmitter(deps: ReceiptEmitterDeps): ReceiptEmitter {
  const { ledger, now } = deps;
  const post = deps.post ?? fetchPostReceipt();
  const base = deps.retryBaseMs ?? 100;
  const max = deps.retryMaxMs ?? 5_000;
  const timers = deps.timers ?? realTimers;
  let running: Promise<TickResult> | null = null;
  let interval: unknown = null;

  async function pass(): Promise<TickResult> {
    const result: TickResult = { delivered: 0, failed: 0 };
    const { receiptUrl, receiptsPaused } = ledger.config;
    if (receiptUrl === null || receiptsPaused) return result;
    const due = ledger.takeDueReceipts(now());
    for (const [i, copy] of due.entries()) {
      const { receiptUrl: url, receiptsPaused: paused } = ledger.config;
      if (paused || url === null) {
        for (const rest of due.slice(i)) ledger.releaseReceipt(rest.copyId);
        break;
      }
      // Cleared by a reset since this pass took it: never post it.
      if (!ledger.isPending(copy.copyId)) continue;
      let ok: boolean;
      try {
        ok = await post(url, copy.receipt);
      } catch {
        ok = false;
      }
      if (ok) {
        ledger.receiptDelivered(copy.copyId);
        result.delivered += 1;
      } else {
        const tries = ledger.receiptTries(copy.copyId) + 1;
        const wait = Math.min(max, base * 2 ** (tries - 1));
        ledger.receiptFailed(copy.copyId, now() + wait);
        result.failed += 1;
        deps.log?.({ msg: "receipt post failed", receiptId: copy.receipt.receiptId, tries, wait });
      }
    }
    return result;
  }

  function tick(): Promise<TickResult> {
    running ??= pass().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    tick,
    start(intervalMs = 20) {
      if (interval !== null) return;
      interval = timers.setInterval(() => void tick(), intervalMs);
    },
    async stop() {
      if (interval !== null) timers.clearInterval(interval);
      interval = null;
      if (running !== null) await running;
    },
    get pendingReceipts() {
      return ledger.pendingReceipts;
    },
  };
}
