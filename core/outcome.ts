// Outcome of one delivery, from receipts only: null -> sent -> delivered | failed.

export type ReceiptStatus = "sent" | "delivered" | "failed";
export type OutcomeStatus = ReceiptStatus;

/** The fields of a contract `Receipt` that decide the outcome: `sent` is sequence 1, a terminal 2. */
export type ReceiptInput =
  | { readonly receiptId: string; readonly status: "sent"; readonly sequence: 1 }
  | { readonly receiptId: string; readonly status: "delivered" | "failed"; readonly sequence: 2 };

export type OutcomeState = {
  readonly status: OutcomeStatus | null;
  /** Highest sequence applied so far, 0 before any receipt. */
  readonly sequence: number;
  readonly receiptIds: ReadonlySet<string>;
};

/**
 * applied: the outcome moved forward. duplicate: nothing new (the same receiptId again, or the
 * same status from another receipt, e.g. a second message in unkeyed mode). stale: a lower
 * sequence after a higher one. contradictory: a terminal status other than the one already
 * recorded; the caller logs it, the first terminal stays.
 */
export type ReceiptResult = "applied" | "duplicate" | "stale" | "contradictory";

export const initialOutcome: OutcomeState = { status: null, sequence: 0, receiptIds: new Set() };

const RANK: Readonly<Record<ReceiptStatus, number>> = { sent: 1, delivered: 2, failed: 2 };

export const outcomeRank = (status: OutcomeStatus | null): number =>
  status === null ? 0 : RANK[status];

export const isTerminalOutcome = (status: OutcomeStatus | null): boolean =>
  status === "delivered" || status === "failed";

export function applyReceipt(
  state: OutcomeState,
  receipt: ReceiptInput,
): { readonly result: ReceiptResult; readonly state: OutcomeState } {
  if (state.receiptIds.has(receipt.receiptId)) return { result: "duplicate", state };
  // Every receiptId seen is remembered, so a redelivered stale or contradictory receipt is a duplicate.
  const seen = { ...state, receiptIds: new Set([...state.receiptIds, receipt.receiptId]) };

  if (receipt.sequence < state.sequence) return { result: "stale", state: seen };
  if (isTerminalOutcome(state.status) && isTerminalOutcome(receipt.status)) {
    return { result: receipt.status === state.status ? "duplicate" : "contradictory", state: seen };
  }
  if (RANK[receipt.status] <= outcomeRank(state.status))
    return { result: "duplicate", state: seen };
  return {
    result: "applied",
    state: {
      ...seen,
      status: receipt.status,
      sequence: Math.max(state.sequence, receipt.sequence),
    },
  };
}
