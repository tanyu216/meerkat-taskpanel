# The two-layer crash contract

This page is the **single authority** for what a meerkat-taskpanel process does when a fault
happens: which faults are contained where they occur, which cross the process boundary, and who
starts the process again inside what window. The log catalogue belongs to
[`ops/observability.md`](observability.md) and the OS unit definitions to
[`scheduling.md`](../scheduling.md); neither restates the contract. When this page and a code
comment disagree, the test named in the row is the tie-breaker — the contract is what the tree
proves, not what a comment remembers.

The split is deliberate. A fault inside a boundary the process owns is **recovered in place**:
the process records it and keeps serving. A fault that escapes every boundary is a **crash**: one
record, a bounded cleanup, and a non-zero exit that hands the restart to the service manager. The
two layers share one rule — a fault is never silent.

## Layer 1 — recovered in place: the process keeps serving

A fault is Layer 1 when the process has a catch point at the boundary where the fault occurred,
writes one structured record, and carries on. The fault-injection proofs (the server and loop
rows) also assert that **no `process_crash` was written** and that the next request, tick or timer
still runs; the recovery rows prove the recovery itself.

| Fault class | Caught at | Record | Proof |
| --- | --- | --- | --- |
| A request handler throws, or an unmapped failure reaches the request boundary | the server's one request exit (`src/server/index.mjs`) | `request_failed` at `error`, with `method`, `path`, `status`, `request_id`; the client gets a 5xx envelope | `test/server/logging.test.mjs` (A1), `test/server/error-envelope.test.mjs` (A2, A4, A5) |
| The caller is at fault (a 4xx `DomainError`, a malformed body, an oversized body, a refused command) | the command and request boundaries | `command_failed` at `warn` for a 4xx; a body that is not JSON is refused without a server-side failure record | `test/server/error-envelope.test.mjs` (A4: the malformed body records no failure), `test/core/commands/commands-logging.test.mjs` ("records a 4xx refusal as warn, keeping its code and rethrowing it") |
| A connection dies mid-request, so the body reader's promise rejects | the request boundary | `request_failed` at `error`, one record; the socket is already gone | `test/server/error-envelope.test.mjs` (A2) |
| An SSE stream's poll or write fails | `openEventStream`'s session, through its `onError` callback | `sse_stream_failed` at `error`; the response is ended and no timer throws | `test/server/sse-stream.test.mjs` |
| A background timer callback throws: label GC, container sweep, dead-session reaper | the timer wrapper (`startLabelGc`, `startContainerSweep`, `startSessionReaper`) | `label_gc_failed`, `container_sweep_failed`, `session_reaper_failed` at `error`; the interval stays armed and the next tick is a real one | `test/server/main.test.mjs` (A3, the failed-sweep and failed-reaper cases) |
| One loop pass throws or rejects: patrol, workflow, poll, or a pool tick | the loop's tick boundary (`runContinue`, the resident pool's interval) | `continue error` / `session: tick failed` (or the pass's own error line); the tick ends, the next tick runs | `test/orchestrator/loop-entries.test.mjs` (B1, B2, B4, B5) |
| Startup housekeeping finds a stale lock, a stale schema or a suspicious state and recovers it | the owning module (write lock takeover, schema check, label GC) | `writer_lock_stale`, `schema_stale`, `label_gc_mismatch`, `reattach_timeout` at `warn` | `test/concurrency/writer-guard.test.mjs` (the stale lock is taken over, one `writer_lock_stale`); the event catalogue and levels in [`ops/observability.md`](observability.md#event-catalogue) and `test/foundation/log.test.mjs` |

Two boundaries that look like faults are not:

- **Closed pipe (`EPIPE` / `ENOTCONN`)** — a one-shot CLI whose reader closed early (`… | head`)
  exits `0`; a long-lived entry swallows the closed-pipe write error (`EPIPE`, or `ENOTCONN` on
  macOS/libuv socketpair pipes) and keeps running. Any **other** stream error is re-thrown into
  Layer 2.
- **A failed one-shot CLI command** — the command's non-zero exit is its result, not a crash. The
  CLI dispatcher still installs the Layer 2 boundary, so an *escaped rejection* in a command is a
  crash, exactly as in a daemon.

## Layer 2 — the process boundary

An `uncaughtException` or an `unhandledRejection` that reaches a process entry is a crash. The one
boundary is `src/foundation/crash-guard.mjs`, installed by every terminal entry:

- `src/server/main.mjs` (`taskd`), `src/cli/index.mjs` (`taskctl`, which dispatches the resident
  pool and the subscriber), and the five orchestrator entries `src/orchestrator/supervisor.mjs`,
  `passes.mjs`, `subscribe.mjs`, `status.mjs` and `console.mjs`.

The contract is four facts, in this order:

1. **One record.** Exactly one `process_crash` at `error`, carrying `entry`, `pid`, `reason`
   (`uncaughtException` / `unhandledRejection`) and the error. Later failure events in the same
   process add nothing: the latch is set on the first one.
2. **Bounded cleanup.** Registered fatal hooks get `CRASH_FATAL_TIMEOUT_MS = 1500` ms to release
   what they own and write their last words — `taskd` closes the board (which releases the writer
   lock) and removes only the runtime pointer that still names this process and this data
   directory; a loop entry records its boot failure. The timer, not the cleanup, decides when the
   exit happens: a cleanup that hangs is cut off.
3. **Exit 1.** The process exits with code 1 so the service manager treats it as a restart, not a
   clean stop. The crash record itself is written to stderr — the line a service manager reads —
   by the boundary's own logger; `taskd`'s cleanup records (`shutdown_complete`) go to
   `taskd.log` through the daemon's logger.
4. **The restart is the next incarnation's.** Cleanup does not try to finish the failed work. A
   resident pool deliberately leaves its session lock and its orphaned agent child behind; the
   restarted pool takes the dead lock, reaps the orphan and recovers the processing row
   (`test/orchestrator/resilience.test.mjs` leg 11).

Proof: `test/foundation/crash-guard.test.mjs` (the latch, the 1500 ms bound, exit 1, the
long-lived-entry marker), `test/server/main.test.mjs` ("the process-level crash boundary"),
`test/orchestrator/resilience.test.mjs` legs 1, 9, 10 and 11 (real child processes: one record,
bounded cleanup, external restart, recovery).

### Exits beside the crash boundary, which are not crashes

These are deliberate and carry their own event; none of them writes `process_crash`.

| Exit | Event | Why it is not a crash | Service manager |
| --- | --- | --- | --- |
| 1 | `startup_failed` at `error` | the daemon never came up: an unreadable config, a port that cannot bind. There is no running process to clean up | restarted (unless the fault is permanent — see 78) |
| 1 | `shutdown_failed` / a post-listen `server_error` | the process was alive and closes gracefully; the non-zero code says it could not keep serving | restarted |
| 2 | `pool_start_failed` at `error` | the resident pool cannot run as invoked; its own state is cleaned before the exit | restarted |
| 78 | `EX_CONFIG` (no event; the line names the cause) | an unsupported Node, a missing skill: no restart can fix it | systemd: `RestartPreventExitStatus=78` stops restarting. launchd has no equivalent key and relies on its throttle — a visible 10 s loop, not a hot loop |

## The real crash-to-ready window

**Crash-to-ready = the service manager's restart delay + the process's boot time.** The two numbers
below are the production contract; the test harness is deliberately tighter (see
[Test windows are not production windows](#test-windows-are-not-production-windows)).

| Supervisor | Unit | Restart behaviour | Worst-case crash-to-ready |
| --- | --- | --- | --- |
| launchd (macOS) | `com.meerkat-taskpanel.taskd`, and the loop's `…session` / `…subscribe` | `KeepAlive=true` restarts after any exit; `ThrottleInterval=10` means the job is spawned **no more than once every 10 s** | **< 15 s**: at most a 10 s throttle wait plus the < 5 s boot the harness measures |
| systemd `--user` (Linux) | `meerkat-taskpanel-taskd.service`, `…-session.service`, `…-subscribe.service` | `Restart=always`, `RestartSec=2`, `StartLimitIntervalSec=0` (no rate limit, so a crash loop keeps being restarted) | **< 7 s**: a 2 s delay plus the < 5 s boot |
| Docker Compose | `docker/docker-compose.yml` | **no `restart:` policy** | **not supervised**: a crashed container stays down until an operator runs `up` again. The compose file is the deploy smoke test. `docker/docker-compose.observability.yml`'s `restart: unless-stopped` covers the sidecar, Prometheus and the collector, never the board |

The loop's long-lived entries add one clause of their own, independent of the platform:
`src/orchestrator/boot-health.mjs` counts **consecutive starts that never completed a first
tick**. After three, the process delays its own exit by `5 s → 15 s → 60 s → 300 s` (cap), writes
`crash_loop` and `supervisor.health.json`, and only then exits — so a deterministic boot fault is
a slow, visible ladder rather than a hot loop. A crash after a successful first tick is never
delayed. `taskd` does not arm this ladder.

The resident pool's "ready" is stricter than the daemon's: it means the restarted pool has taken
the dead lock, published `phase:"running"` and reaped the previous incarnation's child. The harness
bounds that at 15 s; in production add the same 0–10 s launchd throttle (systemd: 2 s), so the
worst case is **< 25 s** on launchd and **< 17 s** on systemd, before the boot ladder applies.

The `ping` and `continue` clocks are one-shot scheduled entries, not keepalive units: a failed
tick exits non-zero with one record and no `process_crash` (`test/orchestrator/loop-entries.test.mjs`
B5), and the next scheduled fire is its restart — the timer's interval (60 s / 600 s by default),
not a service-manager throttle.

The unit values are not prose-only: `test/install/taskd-guard.test.mjs` and
`test/install/scheduling-units.test.mjs` assert `ThrottleInterval 10`, `Restart=always`,
`RestartSec=2`, `StartLimitIntervalSec=0` and `RestartPreventExitStatus=78` in the generated
units.

### Test windows are not production windows

`test/orchestrator/resilience.test.mjs` is the proof of the same contract through real child
processes, but the *test* is the external restarter: it spawns the replacement as soon as the
first incarnation exits, with no service manager in the path. Its two declared windows are
therefore **boot and recovery bounds**, not production crash-to-ready:

- leg 10: exit → `/health` answering 200 in **< 5 s** (taskd);
- leg 11: exit → dead lock taken, `phase:"running"` republished and the orphan reaped in **< 15 s**
  (pool).

Quote them as what they are: the floor a supervisor's restart lands on, to which production adds
its own delay. A document that presents 5 s as the production window is wrong by the launchd
throttle alone.

`test/orchestrator/session-pool.test.mjs` pins the same 10 s from the other side: it holds an idle
pool resident past `THROTTLE_MS = 10_000`, so a healthy pool never exits inside launchd's throttle
window and cannot be mistaken for a crash loop.

## How to re-run the contract

Each layer is reviewable from the tree, with no board and no container. Run from the repository
root.

Layer 1:

```bash
node --test test/server/logging.test.mjs test/server/error-envelope.test.mjs \
  test/server/sse-stream.test.mjs test/server/main.test.mjs
node --test test/core/commands/commands-logging.test.mjs   # the 4xx warn, 5xx error levels
node --test test/orchestrator/loop-entries.test.mjs
node --test test/concurrency/writer-guard.test.mjs   # the stale-lock takeover
```

Layer 2:

```bash
node --test test/foundation/crash-guard.test.mjs test/server/main.test.mjs
node --test test/orchestrator/resilience.test.mjs
node --test test/orchestrator/boot-health.test.mjs
node --test test/orchestrator/session-pool.test.mjs
```

The units and windows:

```bash
node --test test/install/taskd-guard.test.mjs test/install/scheduling-units.test.mjs
```

The whole gate (the same suites, wired into the full run):

```bash
npm run test:resilience   # test/orchestrator/resilience.test.mjs alone
npm run check             # verify + the full test suite
```

Every command above is expected to exit 0. `test/orchestrator/resilience.test.mjs` and
`test/orchestrator/session-pool.test.mjs` spawn real processes and can flake under a loaded host;
on a failure, re-run the single file and read the child's log before treating it as a contract
regression — the container gate is the authoritative run.

## What this page does not own

- **The log catalogue, levels, line format and redaction** — [`ops/observability.md`](observability.md).
- **The OS unit definitions and the loop's clocks** — [`scheduling.md`](../scheduling.md).
- **Card-level recovery** (a dead turn, a stale claim, a timed-out turn) — the failure table in
  [`scheduling.md` § Failure modes](../scheduling.md#failure-modes). Those are scheduling
  recoveries inside a live process, not process crashes.
- **The SLO `/health` verdict** — the metrics sidecar's, in [`ops/observability.md`](observability.md#get-health--the-slo-verdict).
