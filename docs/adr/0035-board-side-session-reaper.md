# 0035 — The board reaps its own dead session rows

## Context

The card wire's `live_session` is derived from an `agent_sessions` row:
`status='running'` plus a live pid. Every other edge of a conversation's life has a writer — the
loop registers, closes and reconciles its own rows — but a process that is killed (`SIGKILL` on
the pool, a failed board write) writes nothing, so its row stays `running` and the card keeps
showing Live until some unrelated event makes a client re-read it. The judgment itself is not
cached; what is missing is a writer when nobody survives to write.

The same derivation has a second hole: a pid is reused by the OS, so "the pid exists" can be a
different process. A row must be able to say *which* process it was registered for.

## Decision

- **One liveness predicate.** `isSessionLive(row)` in `src/core/commands/agent-sessions.mjs` is
  the only derivation of "this conversation is running now": `running`, a non-null pid, and
  `pidMatches(pid, meta.pid_start, {isAlive})`. `liveSessionTaskIds` (the wire field), the
  reaper and every surface behind them use it. A missing token degrades to the pid-only answer —
  the behaviour before the token existed — and a live pid whose token differs is a reused pid,
  which is dead to that row.
- **Registration records the identity.** `registerSession` merges `pid_start:
  processStartToken(pid)` into `meta` whenever a pid is given; no pid writes no key, and a
  platform that cannot report a token writes `null` (explicitly overwriting an older token, so a
  stale token cannot make a reused pid look alive).
- **The board announces the death.** `taskd` runs a 15 s reaper
  (`startSessionReaper`) that closes `running` rows which have a non-null pid, are at least 30 s
  old (two missed pool heartbeats), and are judged dead. It closes through the ordinary
  `closeSession` as `failed`, so the row and its `session_closed` activity are exactly what a
  live writer would have produced; the existing SSE cursor carries the frame and no client
  changes. A failed tick is logged and retried on the next one. There is no startup sweep.
- **No new event, route, CLI flag, configuration key or migration.** `meta.pid_start` is the
  opaque session `meta` the contract already carries; the interval and grace are `taskd`
  options exercised by tests, not operator configuration.

## Why

The board is the one writer still standing when the process is gone, and it already owns the
table. Reusing `closeSession` keeps one writer for the row and one event type, so no consumer
learns a second vocabulary. The start token is already the repository's pid-reuse answer
(`daemon-state.mjs`); using the same predicate on both sides of the wire is what makes "the
display says not live" and "the reaper closes it" the same statement.

## Consequences

- `taskd` owns one more 15 s timer. It maintains its own table and is not the scheduler; it is
  `unref()`ed and stopped before `board.close()`.
- Pid reuse is caught only where the platform reports a start token; elsewhere liveness is the
  pid-only answer, which is the behaviour before this ADR.
- The upper bound on a dead row staying Live is 30 s grace + 15 s scan + the client's 250 ms
  debounce.
- The read path gains one start-token lookup per `running` row (a `/proc` or `ps` read), cached
  per pid for 5 s in `daemon-state.mjs`; the reaper's 15 s scan reuses the same cache.
