# 0045 — Runtime directory liveness is an OS advisory lock

- **Status:** Proposed (2026-12-04) — recorded by TP-0585.
- **Context:** The loop's runtime directories had no lifecycle: `.meerkat/<identifier>/`
  accumulated in every project's working tree forever (the board exports the brief and the
  turns write plan, notes, logs and evidence into the dir; nothing ever deleted one), and
  `loop/` grew crash debris no owner cleaned — worker transcripts whose record had already
  been dropped, and atomic-write temps from interrupted JSON writes. The existing locks
  (`foundation/file-lock.mjs`, `core/storage/writer-lock.mjs`) are lockfile + pid +
  start-token schemes: honest, but their truth is *inspection* — a stale lock is recovered
  by checking whether the pid is alive. An age-based or pid-based guess about "is anything
  still using this directory" is exactly the guess a sweeper that deletes trees must not
  make.
- **Decision:** A runtime directory's liveness is decided by an **OS advisory lock the
  kernel releases when its holder dies** (`src/foundation/dir-lock.mjs`). The holder is the
  loop process itself: it takes the card dir's lock at dispatch and holds it across the turn
  await (`session.mjs#sendCardJob`), so a dead or killed pool leaves no held dir and no
  stale lock to recover. The mechanism is `node:sqlite` — the engine's own builtin — in
  `locking_mode = EXCLUSIVE`: SQLite holds the kernel's exclusive advisory lock on its
  database file (`.gc_lock`) from first access until close or process death, and a second
  connection's `BEGIN EXCLUSIVE` (`busy_timeout = 0`) is the probe — `SQLITE_BUSY` means
  held, success means free, anything else means *cannot judge*, and a directory whose lock
  cannot be judged is never touched. The sweeper (`src/orchestrator/runtime-gc.mjs`, riding
  the patrol pass) judges in that order: **lock → board → TTL**. A held dir is kept whatever
  else is true; a board-known in-flight card's dir is kept whatever its age; only terminal,
  absent, or metadata-less orphan dirs past `RUNTIME_ORPHAN_TTL_MS` (7 days) are reclaimed;
  regeneratable artifacts go strictly by the writers' own basename temp patterns; `.git`
  and user files are never candidates. Each round logs one count line
  (`runtime_gc: dirs=… kept_locked=… kept_active=… reclaimed=… orphaned=… artifacts=…
  unreadable=…`). Interrupts, locks, logs and the queue files are excluded: each already has
  an owner that prunes, rotates or self-cleans it. The kill switch is
  `MEERKAT_TASKPANEL_RUNTIME_GC=off`.
- **Why:** The card (TP-0585) freezes the mechanism: liveness by advisory lock, not by age.
  Node ships no `flock`/`fcntl` binding, so the choices were extending the pid-token scheme
  (a guess the card names as the thing to stop) or the one kernel-managed lock the runtime
  already depends on. The pid-token lock stays for what it is good at — *mutual exclusion
  for state files*, where a stale file is recovered by inspection — and the advisory dir
  lock answers the different question a sweeper asks: *is anything using this directory
  right now*, with an answer that survives SIGKILL without bookkeeping.
- **Considered options:**
  - *Extend `file-lock.mjs` with an age bound*: the pid+token remains second-guessable
    (pid reuse, unreadable owner records) and still needs a TTL to bound a wrong answer;
    rejected as the exact "按龄猜测" the card removes.
  - *A `flock(1)` subprocess*: not portable (macOS ships none) and needs a long-lived child
    per held directory; rejected.
  - *A Unix-socket listener as liveness*: kernel knows the listener died, but the socket
    file lingers and still needs an age rule; rejected.
  - *Sweeping `interrupts/`, `session.lock`, logs and queue files too*: each has an owner
    already; a second cleaner is a second reason to change; excluded by scope.
- **Consequences:**
  - Every card turn costs one SQLite open per dispatch and one close per settle; a probe is
    one open + one `BEGIN EXCLUSIVE`. No new dependency: `node:sqlite` is the engine.
  - `.gc_lock` and `.gc_meta.json` live inside each task dir; the metadata is written once
    by the brief write that creates the dir (`card-write.mjs`) and is the age anchor and
    provenance for orphans.
  - The lock is advisory: a process that never takes it is unprotected, as with every lock
    in this tree. The board's card states remain the second authority, so a dir for an
    in-flight card is safe even before any lock exists.
  - A foreign or corrupt `.gc_lock` blocks reclamation of that one directory forever (the
    "cannot judge" verdict wins); the kill switch and the count line make that visible
    instead of silent.
  - Cadence is the patrol pass (600 s on the continue clock, plus one-shot ticks); there is
    no separate GC timer or interval key. A different cadence is a future decision with a
    measured need.
