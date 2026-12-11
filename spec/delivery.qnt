// Delivery protocol of alert-fanout (docs/design.md), one provider, a few delivery keys.
// Workers, the lease reaper and receipts interleave freely; a worker may crash between the
// provider's answer and recording it (failpoint after_provider_accept), and a lease may expire
// while its worker is still running. Receipts are never consumed, so they can be applied twice
// and in any order.
module delivery {
  type AState = Queued | Sending | Accepted | AFailed | Unknown
  type Outcome = ONone | OSent | ODelivered | OFailed
  type Result = ROk | RAmbiguous | RReject
  type Response = { key: int, n: int, res: Result }
  type Receipt = { key: int, seq: int, status: Outcome }

  const MODE: str // "keyed" | "unkeyed"
  const KEYS: Set[int]
  const MAX_ATTEMPTS: int
  const BLIND_RETRY: bool // a known-wrong variant: resend after an ambiguous result in unkeyed mode

  // System state (the database)
  var attempt: int -> { st: AState, n: int }
  var uncertain: int -> bool // some attempt of this key may have been accepted
  var outcome: int -> Outcome
  var outcomeSeq: int -> int
  var applied: Set[Receipt]
  // Provider state (the ledger: the oracle)
  var acceptances: int -> int
  var truth: int -> Outcome
  var receipts: Set[Receipt]
  // Network
  var sent: Set[(int, int)]
  var responses: Set[Response]

  pure def isTerminal(o: Outcome): bool = o == ODelivered or o == OFailed

  action init = all {
    attempt' = KEYS.mapBy(k => { st: Queued, n: 1 }),
    uncertain' = KEYS.mapBy(k => false),
    outcome' = KEYS.mapBy(k => ONone),
    outcomeSeq' = KEYS.mapBy(k => 0),
    applied' = Set(),
    acceptances' = KEYS.mapBy(k => 0),
    truth' = KEYS.mapBy(k => ONone),
    receipts' = Set(),
    sent' = Set(),
    responses' = Set(),
  }

  // After an ambiguous result or an expired lease: retry with the same key (keyed) or stop at
  // unknown (unkeyed). A receipt that already arrived proves acceptance.
  def afterUncertain(k: int, n: int): { st: AState, n: int } =
    if (outcome.get(k) != ONone) { st: Accepted, n: n }
    else if ((MODE == "keyed" or BLIND_RETRY) and n < MAX_ATTEMPTS) { st: Queued, n: n + 1 }
    else { st: Unknown, n: n }

  action claim(k: int): bool = all {
    attempt.get(k).st == Queued,
    attempt' = attempt.set(k, { st: Sending, n: attempt.get(k).n }),
    uncertain' = uncertain, outcome' = outcome, outcomeSeq' = outcomeSeq, applied' = applied,
    acceptances' = acceptances, truth' = truth, receipts' = receipts, sent' = sent, responses' = responses,
  }

  // The worker calls the provider. Keyed: a key accepted before is replayed, never accepted again.
  action send(k: int): bool = {
    val a = attempt.get(k)
    nondet res = Set(ROk, RAmbiguous, RReject).oneOf()
    nondet fate = Set(ODelivered, OFailed).oneOf()
    val replay = MODE == "keyed" and acceptances.get(k) > 0
    val accepts = res != RReject and not(replay)
    all {
      a.st == Sending,
      not(sent.contains((k, a.n))),
      sent' = sent.union(Set((k, a.n))),
      acceptances' = if (accepts) acceptances.setBy(k, c => c + 1) else acceptances,
      truth' = if (accepts and truth.get(k) == ONone) truth.set(k, fate) else truth,
      receipts' = if (accepts) receipts.union(Set({ key: k, seq: 1, status: OSent }, { key: k, seq: 2, status: fate })) else receipts,
      responses' = responses.union(Set({ key: k, n: a.n, res: res })),
      attempt' = attempt, uncertain' = uncertain, outcome' = outcome, outcomeSeq' = outcomeSeq, applied' = applied,
    }
  }

  // The worker records the provider's answer (record_attempt). Writes for an old attempt are rejected.
  action respond(r: Response): bool = {
    val a = attempt.get(r.key)
    val current = a.n == r.n
    val after =
      if (r.res == ROk and current and (a.st == Sending or a.st == Unknown)) { st: Accepted, n: a.n }
      // A receipt already proves acceptance: whatever this attempt saw, it ends accepted.
      else if (current and a.st == Sending and outcome.get(r.key) != ONone) { st: Accepted, n: a.n }
      else if (r.res == RReject and current and a.st == Sending)
        (if (a.n < MAX_ATTEMPTS) { st: Queued, n: a.n + 1 }
         else if (uncertain.get(r.key)) { st: Unknown, n: a.n }
         else { st: AFailed, n: a.n })
      else if (r.res == RAmbiguous and current and a.st == Sending) afterUncertain(r.key, a.n)
      else a
    all {
      responses.contains(r),
      responses' = responses.exclude(Set(r)),
      attempt' = attempt.set(r.key, after),
      uncertain' = if (r.res == RAmbiguous and current) uncertain.set(r.key, true) else uncertain,
      outcome' = outcome, outcomeSeq' = outcomeSeq, applied' = applied,
      acceptances' = acceptances, truth' = truth, receipts' = receipts, sent' = sent,
    }
  }

  // The worker dies before recording the answer.
  action crash(r: Response): bool = all {
    responses.contains(r),
    responses' = responses.exclude(Set(r)),
    attempt' = attempt, uncertain' = uncertain, outcome' = outcome, outcomeSeq' = outcomeSeq, applied' = applied,
    acceptances' = acceptances, truth' = truth, receipts' = receipts, sent' = sent,
  }

  // Lease reaper: the lease of a sending delivery expired (its worker crashed or is just slow).
  action reap(k: int): bool = all {
    attempt.get(k).st == Sending,
    attempt' = attempt.set(k, afterUncertain(k, attempt.get(k).n)),
    uncertain' = uncertain.set(k, true),
    outcome' = outcome, outcomeSeq' = outcomeSeq, applied' = applied,
    acceptances' = acceptances, truth' = truth, receipts' = receipts, sent' = sent, responses' = responses,
  }

  // apply_receipt: duplicates and stale sequences are ignored, the first terminal status wins.
  action applyReceipt(r: Receipt): bool = {
    val fresh = not(applied.contains(r))
    val newer = r.seq > outcomeSeq.get(r.key)
    val contradicts = isTerminal(outcome.get(r.key)) and r.status != outcome.get(r.key)
    val apply = fresh and newer and not(contradicts)
    val a = attempt.get(r.key)
    all {
      receipts.contains(r),
      applied' = applied.union(Set(r)),
      outcome' = if (apply) outcome.set(r.key, r.status) else outcome,
      outcomeSeq' = if (apply) outcomeSeq.set(r.key, r.seq) else outcomeSeq,
      attempt' = if (a.st == Unknown) attempt.set(r.key, { st: Accepted, n: a.n }) else attempt,
      uncertain' = uncertain, acceptances' = acceptances, truth' = truth, receipts' = receipts,
      sent' = sent, responses' = responses,
    }
  }

  action step = any {
    nondet k = KEYS.oneOf()
    any { claim(k), send(k), reap(k) },
    nondet r = responses.oneOf()
    any { respond(r), crash(r) },
    nondet r = receipts.oneOf()
    applyReceipt(r),
  }

  // ---- Invariants ----
  // The claim: at most one provider acceptance per delivery key.
  val atMostOneAcceptance = KEYS.forall(k => acceptances.get(k) <= 1)
  // The system never reports an acceptance the provider did not make.
  val acceptedIsReal = KEYS.forall(k => attempt.get(k).st == Accepted implies acceptances.get(k) >= 1)
  // The system never reports failed for a key the provider accepted.
  val failedIsReal = KEYS.forall(k => attempt.get(k).st == AFailed implies acceptances.get(k) == 0)
  // A terminal outcome is the provider's authoritative one.
  val outcomeIsTruth = KEYS.forall(k => isTerminal(outcome.get(k)) implies outcome.get(k) == truth.get(k))
  val safety = atMostOneAcceptance and acceptedIsReal and failedIsReal and outcomeIsTruth
}

module keyed {
  import delivery(MODE = "keyed", KEYS = Set(1, 2), MAX_ATTEMPTS = 3, BLIND_RETRY = false).*
}

module unkeyed {
  import delivery(MODE = "unkeyed", KEYS = Set(1, 2), MAX_ATTEMPTS = 3, BLIND_RETRY = false).*
}

// Known-wrong: resends after an ambiguous result without a key. Must violate atMostOneAcceptance.
module unkeyedBlindRetry {
  import delivery(MODE = "unkeyed", KEYS = Set(1, 2), MAX_ATTEMPTS = 3, BLIND_RETRY = true).*
}
