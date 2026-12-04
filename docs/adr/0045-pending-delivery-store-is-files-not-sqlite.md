# 0045 — The pending-delivery store is files, not SQLite

- **Status:** Proposed (2026-12-04) — recorded by TP-0576.
- **Context:** BM-01 (TP-0576) asks the loop to persist a turn's terminal state and its
  delivery report before the queue row walks terminal, and to redeliver after a restart
  (待交付/补交付, benchmarked against Multica's terminal-report outbox). The card names two
  candidate stores: a SQLite staging table (with the terminal write and the result production
  in one transaction) and a `loop/deliveries/` file directory. The loop's state is
  atomically-rewritten JSON under one file lock (`foundation/loop-state.mjs`); it has no
  database, and that is deliberate — the loop directory is kept apart from the board's `.data`
  so the two have independent backup, teardown and permission lifecycles.
- **Decision:** The store is a file directory, `loop/deliveries/`, one record per queue row id,
  written inside the queue lock **before** the row's terminal mutation; the redelivery drain
  unlinks a record after its consequences are applied.
  - The ordering invariant — *a terminal row implies its record exists* — is delivered by the
    write order, not by a shared transaction. A refused record write skips that row's walk, so
    the invariant never breaks.
  - The reverse window (record exists, walk missing) is exactly the crash the acceptance names;
    the drain completes it idempotently on the next boot.
  - `interrupted` turns are out of this store by construction: the interrupt request in
    `loop/interrupts/` is already their durable pre-walk witness.
- **Why:** SQLite's one advantage here does not exist. The queue walk is itself a JSON file
  write, so a staging table could never share a transaction with the terminal write it orders —
  the "终态写入与结果产出同事务" property would still be an ordering, just across two stores
  instead of two calls. Introducing SQLite to the loop state for it would add a second
  persistence engine (schema lifecycle, WAL files beside the JSON, a second backup story) with
  a single caller, against the project's no-abstraction-before-a-second-caller rule. Embedding
  the record in `cards.queue.json` instead would buy same-write atomicity, but bloats the hot
  work list with report blobs and mixes delivery bookkeeping into a file whose contract is
  "a work list, not a log". The file directory mirrors the interrupt channel, whose shape
  (atomic writes, a directory scan, corrupt files removed and reported) is already tested.
- **Considered options:**
  - *SQLite staging table* — rejected: a second engine for one caller; no shared transaction
    with a JSON walk is possible; migrations and WAL lifecycle for a store a single process
    reads.
  - *Record inside `cards.queue.json`* — rejected: same-write atomicity, but report blobs ride
    every queue rewrite until the retention prune, and the queue's contract blurs.
  - *File + database double write* — on the card's explicit 不做 list.
- **Scope note:** This records the store choice only. The store holds loop-local records for a
  single-machine loop; cross-machine distribution is out of scope by the card, and any future
  move of the queue itself into a database reopens this decision.
