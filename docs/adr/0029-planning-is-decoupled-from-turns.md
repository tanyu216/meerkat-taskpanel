# 0029 — Planning is decoupled from turns

- **Status:** Proposed (2026-11-18) — recorded by TP-0275. The `tickStartedAt` marker is
  removed by ADR 0039; the in-process registry still decides card-in-flight.
- **Context:** The resident pool's dispatch tick planned a wave and then awaited every card
  turn in one `Promise.allSettled`, settling only after the last one. A row enqueued while a
  60-minute turn ran therefore waited for that turn — in practice rows with `attempts=0` sat
  `pending` for 30+ minutes. The 1 s poll could not help: the poll interval was a planner
  interval, not a turn bound.
- **Decision:** A dispatch pass **plans and starts**; a turn settles on its own.
  - `planCards` recovers, reads the queue, opens sessions and claims, then starts one send
    per job and returns `{ok, jobs, sends}` without awaiting a turn. Every claimed row is
    registered in the in-process `inFlightJobs` map (`inFlightCards`, `inFlightKeys`)
    **before the first await** after the claim.
  - The resident pool runs `tick({ dispatchOnly: true })`, which appends each settlement to
    one serial `settlementChain` **at the moment its send finishes**, and releases the
    job's slot in the same step. A fast card in a wave therefore frees its slot while a
    slow card still runs.
  - `tickStartedAt` is the earlier of the current planner pass and the oldest in-flight
    turn, recomputed on every dispatch and release. No new persisted field: it is `null`
    when nothing is in flight, exactly the pre-TP-0275 idle marker.
  - A card guard (`cardInFlight`) binds before the session-key guard: while any round of a
    card runs, its next round's row stays `pending`. `evictIdle` and
    `closeOlderWorkerGenerations` skip a key with a turn in flight, closing the window
    between a claim and the send setting `busy`.
  - The default `tick()` and `pool.routeCards()` keep the old semantics — plan, `allSettled`,
    then settle in job order — for every caller and test that does not opt into
    `dispatchOnly`.
  - `pool.stop()` drains the settlement chain within `STOP_DRAIN_MS`, bounded by the same
    `stopDrainMs` seam the planner drain uses.
- **Why:** The queue is a work list; waiting for a whole wave before planning again turns a
  1 s poll into a turn-length poll. Keeping the planner single-flight preserves the claim,
  budget and grouping invariants unchanged. The only new concurrency is "turns overlap the
  next planner pass", isolated by the card/key guards and one serial settlement chain, which
  stays the only writer of the ledger and the session record.
- **Consequences:**
  - A row enqueued during a long turn is dispatched on the next pass (≤1 poll) when a
    global/project slot is free, instead of after the wave.
  - The wedge verdict still measures a legitimate long turn (the marker is the oldest
    in-flight start) and an idle pool still publishes `null`; the formula and its bounds are
    unchanged.
  - A settlement failure is logged per job and does not stop the rest of the chain; the
    default in-order path propagates as before.
  - A restart loses the in-flight map. Reattach and stale recovery own the processing rows,
    exactly as before — the registry is decision memory, never a persisted fact.
  - No queue, ledger or state schema change, and no API/CLI/config change.
