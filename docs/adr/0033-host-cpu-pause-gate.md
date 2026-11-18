# 0033 — A whole-host CPU gate pauses new turns

- **Status:** Proposed (2026-11-19) — recorded by TP-0278.
- **Context:** The pool may hold 16 card sessions, but nothing braked it when the machine was
  saturated. At high load every turn slowed together, and the loop kept opening more; a
  container build or an editor could take the host to 100% while the board added workers.
- **Decision:** Each planning pass takes one **whole-host** CPU reading (`os.cpus()` deltas,
  5 s rolling window, `CPU_SAMPLE_WINDOW_MS`) and, when the average is **at or above
  `cpuPausePct`** (default 90, `MEERKAT_TASKPANEL_CPU_PAUSE_PCT`, legal 1–100, invalid → 90),
  claims no row and opens no new card or director session. The first pass below the threshold
  dispatches again. The gate is shared by the two places a new turn starts: `planCards`
  (before the first `ensureSession`/`claimCards`) and the director lane's `routeQuestions`.
  - No hysteresis band (90/90, not 90/85): the 5 s window absorbs momentary spikes, and a band
    would keep the board idle at 86–89% — the opposite of "resume below 90".
  - Unknown opens the gate: a `null` reading (zero increment, malformed data) dispatches.
  - A paused row stays `pending`; `attempts`/`recoveries` are untouched. A pause is not a
    failed attempt.
  - In-flight turns, settlement, the interrupt drain, heartbeats, stale-claim recovery and the
    poll pass are never gated — the gate only stops *starting* a turn and adds no bound to any
    existing one.
  - Transitions are logged (`cpu gate paused` / `cpu gate resumed` with usage, threshold,
    `paused_ms`, pending rows); the live value is exposed read-only as
    `taskctl loop --json` → `host.{cpu_pct,cpu_pause_pct,cpu_paused}` plus one human line.
- **Why:** Adding sessions to a saturated machine makes every session slower; a brake at the
  point where a turn starts is the smallest reliable protection. The rule is a threshold on a
  measured, averaged input, so its failure mode is bounded and visible, and an unreadable
  sensor can only fail *open* — never stop the board.
- **Consequences:**
  - The unit is the whole machine, not this process: unrelated work counts, by design. Inside a
    container `os.cpus()` reports the host's cores, not a cgroup quota — the recorded limitation.
  - One pass that starts below the threshold may fill its budget (up to the cap) before the next
    reading brakes it. That is the rule as written; no rate limit is added without a measurement.
  - The poll pass is not gated: it claims and enqueues, it never spawns, and gating it would
    drain the queue only to rediscover the same rows. A pause can therefore leave board cards
    `in_progress` and queued — the queue is the buffer, and the state is visible via `host`.
  - No schema, API, or CLI-flag change; the new key has four carriers (`.env.example`,
    `LOOP_CONFIG_KEYS`, the options parser, the install template).
