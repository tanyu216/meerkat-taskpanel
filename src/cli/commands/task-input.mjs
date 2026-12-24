/**
 * How a task command's input is *spelled* at the command line.
 *
 * The other half of the record lives in `src/core/commands/tasks-input.mjs`
 * (`inputOf`): what an input is, its wire name, its type, its vocabulary, its
 * multiplicity, and which surface carries it. This module adds only what is the
 * CLI's own business — the flag a field is reached by, its `<value>`
 * placeholder, its help summary, whether the command insists on it, and whether
 * it rides a **global** flag instead of one of its own.
 *
 * `repeat` and the coercion are *not* repeated here: both come from the field's
 * declared type, so a list field cannot be spelled as a scalar by accident. The
 * places the CLI's own vocabulary wins are `--meta k=v` (a `kv` binding for
 * a field the wire calls an object) and the `--*-file` reads (`--report-file`,
 * `--description-file`), whose value is a path the command reads and parses
 * rather than the text or object it eventually sends.
 *
 * ## Why the CLI may import that module and not the core barrel
 *
 * `src/core/commands/tasks-input.mjs` imports exactly two things
 * (`foundation/errors.mjs`, `domain/enums.mjs`) and reaches no storage — which is
 * what lets the CLI read the declaration without dragging `node:sqlite` into a
 * process whose whole point is that it talks to the board over HTTP.
 * `test/cli/imports.test.mjs` pins that: the CLI's only `src/core` import is
 * this leaf, and the leaf stays pure.
 *
 * ## Order
 *
 * Fields project in declaration order, and that order is what `--help` prints,
 * so `tasks-input.mjs` lists them in the order the CLI has always shown them.
 * The wire never sees the order: `contract.mjs` sorts a shape's properties.
 */

import { inputOf, TASK_OPS } from "../../core/commands/tasks-input.mjs";

/** `assignee_kind` → `assigneeKind`; `if_version` → `ifVersion`. */
const camel = (wire) => wire.replace(/_([a-z])/g, (_, char) => char.toUpperCase());
/** `assignee_kind` → `assignee-kind`; `if_version` → `if-version`. */
const kebab = (wire) => wire.replace(/_/g, "-");

/**
 * Fields a global flag already supplies. No per-command flag is generated for
 * them — the registry forbids a command redeclaring a global — and whether the
 * command *forwards* them is the declaration's `surface` marker to state.
 */
export const RIDES_A_GLOBAL = Object.freeze({ if_version: "if-version", session_id: "session-id" });

/** The coercion a flag binds with, from the field's declared type. */
const AS = Object.freeze({ string: "string", integer: "number", boolean: "boolean", object: "string" });

/**
 * The spelling table: per operation, per field key.
 *
 * Everything here has a default, so an entry is only needed when the CLI
 * deviates from it: `flag` defaults to `kebab(key)` and `key` to `camel(key)`,
 * a `value` placeholder is supplied only for flags that take one, and `required`
 * only where the command insists (D16 — the wire's own required list is the
 * declaration's, and the two legitimately differ).
 *
 * Exported so `test/cli/task-input.test.mjs` can prove no entry here is dead: a
 * mistyped key would otherwise match no field, and the field would quietly fall
 * back to the derived spelling — the silent-`undefined` failure mode this table
 * is most exposed to.
 */
export const SPELLING = Object.freeze({
  [TASK_OPS.create]: Object.freeze({
    project_id: { flag: "project", key: "project", value: "<id>", required: true },
    title: { value: "<text>", required: true },
    // The body text arrives as a file (TP-0563): the flag names the path (or
    // `-` for stdin), the command reads it, and the wire field stays a string.
    description: { flag: "description-file", key: "descriptionFile", value: "<path|->" },
    status: { value: "<status>" },
    priority: { value: "<low|medium|high|urgent>" },
    kind: {
      value: "<task|epic|review|evolution>",
      summary:
        "The stored kind; default task. Create-only: an outcome judged over unknown " +
        "plan → execute → evaluate rounds is an evolution.",
    },
    labels: { flag: "label", value: "<label>" },
    goal: {
      value: "<text>",
      summary: "An evolution's goal — one sentence; a human decision written at creation.",
    },
    criterion: {
      value: "<text>",
      summary: "An evolution criterion (repeatable, at most 128); a human freezes it at creation.",
    },
    criterion_commands: {
      flag: "criterion-command",
      value: "<text>=<cmd>",
      summary:
        'Give one criterion a command the reviewer runs in the project directory ("criterion=command"; ' +
        "repeatable; a human decision, never an agent's).",
    },
    max_rounds: {
      value: "<n>",
      summary: "The evolution's safety cap (1..64, default 12); a human decision.",
    },
    meta: { as: "kv" },
    acceptance: { value: "<text>", summary: "Acceptance criterion; repeatable." },
    assignee: { value: "<text>", summary: "Free text; resolved against the dictionary." },
    assignee_id: {
      value: "<id>",
      summary: "The structural spelling of --assignee; no catalog derivation, so omit --assignee-kind and the snapshot records `agent`.",
    },
    assignee_kind: {
      value: "<platform|human>",
      summary:
        "What the assignee is. Omit it: the local role catalog's single `installed_on` platform is " +
        "written, and `agent` when the platform is not known. An explicit value always wins.",
    },
    reporter: { value: "<text>" },
    reporter_id: { value: "<id>", summary: "The structural spelling of --reporter; with no --reporter-kind the snapshot records `human`." },
    reporter_kind: { value: "<platform|human>" },
    force_create: {
      summary:
        "Skip dictionary fuzzy matching, and allow an assignee outside the local role catalog " +
        "(`taskctl role list`).",
    },
    idem: { value: "<key>", summary: "Explicit idempotency key; a match re-uses the existing task." },
    allow_dup: { summary: "Bypass the idempotency guard and create a duplicate anyway." },
    target: {
      value: "<t>",
      summary: "The card's target — stored in its meta; also the idempotency key's target slot.",
    },
    review_of: {
      value: "<id>",
      summary: "Mark this card as a review of that card (identifier or id); resolved and stamped at creation.",
    },
    review_round: {
      value: "<n>",
      summary: "The delivery round this review card audits (positive integer; needs --review-of).",
    },
    parent: { value: "<id>", summary: "Idempotency key's source slot (a parent card)." },
  }),
  [TASK_OPS.update]: Object.freeze({
    title: { value: "<text>" },
    // Same read as create: the path (or `-`) is the flag's value, the text is
    // read from it. An empty file clears the description.
    description: { flag: "description-file", key: "descriptionFile", value: "<path|->" },
    priority: { value: "<priority>" },
    kind: { value: "<task|epic>" },
    labels: { flag: "label", value: "<label>" },
    meta: { as: "kv" },
    goal: {
      value: "<text>",
      summary: "An evolution's goal (human only; the goal is the person's own).",
    },
    criterion: {
      value: "<text>",
      summary:
        "Append an evolution criterion (a human, or the Director at most 3 per update; after the freeze the list only grows).",
    },
    criterion_commands: {
      flag: "criterion-command",
      value: "<text>=<cmd>",
      summary:
        'Set a criterion\'s evaluation command (human only; "criterion=command"; refused while the card is in review).',
    },
    slice_rounds: {
      flag: "evolution-slice-rounds",
      value: "<n>",
      summary: "The director checkpoint cadence (1..12); recorded at a checkpoint.",
    },
    max_rounds: {
      flag: "evolution-max-rounds",
      value: "<n>",
      summary: "The evolution's safety cap (1..64, hard bound 64); a human decision.",
    },
    evolution_freeze: {
      flag: "evolution-freeze",
      as: "boolean",
      summary:
        "Freeze an intake draft's criteria: a person, or a director after a human --kind confirm.",
    },
    acceptance: { value: "<text>", summary: "Append a criterion; the baseline is frozen and only grows." },
    acceptance_drop: {
      flag: "drop-acceptance",
      key: "acceptanceDrop",
      value: "<text>",
      summary: "Remove a criterion (human only; needs --reason and --acceptance-revision).",
    },
    acceptance_revision: {
      key: "acceptanceRevision",
      value: "<n>",
      summary: "The acceptance revision you read; guards a prune against a concurrent change.",
    },
    reason: {
      value: "<why>",
      summary: "Why a required review is being waived, or why the acceptance baseline is being pruned (audited; ≥8 characters).",
    },
  }),
  [TASK_OPS.move]: Object.freeze({
    // `to` is the command's second positional, not a flag: the CLI reads it as
    // `ctx.args.to`, and the declaration carries it because the wire field is real.
    to: { positional: true },
    no_report: { summary: "Waive the report for this round (needs --reason)." },
    allow_steal: { summary: "Claim a card assigned to somebody else (needs --reason; audited)." },
    reason: { value: "<why>", summary: "Why this move is audited (a report waiver or an --allow-steal)." },
    awaiting_reason: { value: "<E1..E5>", summary: "Why this card needs a human — required by `issue move <ref> awaiting`." },
    blocked_reason: {
      value: "<class>",
      summary:
        "What a blocked card is waiting for — written on a move into `blocked`, cleared on any move out of it. " +
        "clarify · decision · dependency · out_of_bounds · defect · external · resource · worker_no_delivery · unknown",
    },
    question: {
      value: "<text>",
      summary: "The question you need answered; written as a `question` comment with the move into `awaiting`.",
    },
  }),
  [TASK_OPS.reopen]: Object.freeze({
    reason: { value: "<why>", summary: "Why the card is being reopened (audited; at least 8 characters)." },
  }),
  [TASK_OPS.hold]: Object.freeze({
    code: { value: "<code>", summary: "Machine-readable hold code written to meta.loop_hold_code." },
    blocked_reason: {
      value: "<class>",
      summary: "Blocked classification written with the move to blocked (default: resource).",
    },
    reason: { value: "<why>", summary: "Audit reason for moving the card to blocked." },
    body: { value: "<text>", summary: "Optional question comment body written atomically with the hold." },
    file: { value: "<path|->", summary: "Read hold comment body from a file or `-` for stdin." },
    hold_at: { value: "<iso>", summary: "Optional ISO timestamp written to meta.loop_hold_at." },
  }),
  [TASK_OPS.release]: Object.freeze({
    reason: { value: "<why>", summary: "Audit reason for returning the card to todo." },
    body: { value: "<text>", summary: "Optional note comment body written atomically with the release." },
    file: { value: "<path|->", summary: "Read release note body from a file or `-` for stdin." },
  }),
  [TASK_OPS.settle]: Object.freeze({
    outcome: {
      value: "<auto_accept|approve|record_verdict|reject_task>",
      summary: "Review settlement outcome executed atomically in one transaction.",
    },
    review_ref: { value: "<id|identifier>", summary: "Review card to close atomically with this settlement." },
    meta: { as: "kv" },
    body: { value: "<text>", summary: "Optional comment body written on the original card." },
    file: { value: "<path|->", summary: "Read original-card comment body from a file or `-` for stdin." },
    review_note: { value: "<text>", summary: "Optional note written on the review card before closing it." },
    must_fix: { value: "<text>", summary: "Must-fix acceptance item appended on reject_task (repeatable)." },
  }),
  [TASK_OPS.claim]: Object.freeze({
    check_blockers: {
      summary:
        "Re-read this card's `blocks` predecessors before claiming; refuse with BLOCKED_BY_PREDECESSOR " +
        "when one is not done. Off by default: the poll already withholds blocked cards.",
    },
  }),
  [TASK_OPS.deliver]: Object.freeze({
    // The flag carries a path; the body carries the parsed object. Reading and
    // parsing is the command's job, so only the spelling changes here.
    report: {
      flag: "report-file",
      key: "reportFile",
      value: "<file|->",
      summary: "Report JSON, or `-` for stdin; conclusion, leftovers and acceptance notes are Markdown.",
    },
    no_report: { summary: "Waive the report for this round (needs --reason)." },
    reason: { value: "<why>" },
    seg: { value: "<seg>" },
  }),
  [TASK_OPS.assign]: Object.freeze({
    assignee: { value: "<text>", summary: "Free text; resolved against the dictionary and the local role catalog." },
    assignee_kind: {
      value: "<platform|human>",
      summary:
        "What the assignee is, recorded as the card's new snapshot. Omit it: the catalog's single " +
        "`installed_on` platform is written, else `agent`. An explicit value wins.",
    },
    assignee_id: {
      value: "<id>",
      summary: "The structural spelling of --assignee; it still overwrites the snapshot, and with no --assignee-kind records `agent`.",
    },
    reporter: { value: "<text>" },
    reporter_kind: { value: "<platform|human>" },
    reporter_id: { value: "<id>", summary: "The structural spelling of --reporter; with no --reporter-kind the snapshot records `human`." },
    force_create: {
      summary:
        "Skip dictionary fuzzy matching, and allow an assignee outside the local role catalog " +
        "(`taskctl role list`).",
    },
  }),
  [TASK_OPS.archive]: Object.freeze({
    days: { value: "<n>", summary: "Override the 7-day window." },
  }),
  [TASK_OPS.heartbeat]: Object.freeze({
    waiting: {
      value: "<yes|no>",
      summary:
        "Declare an explicit hold-while-waiting state on an in_progress card (`yes` holds without triggering agent_no_delivery while pulsed; `no` clears).",
    },
    waiting_reason: {
      value: "<why>",
      summary: "Optional reason stored in meta.heartbeat_waiting_reason while waiting=yes.",
    },
  }),
});

/** A field's spelling, with the defaults filled in. */
function spellingFor(op, field) {
  const entry = SPELLING[op]?.[field.key] ?? {};
  return {
    flag: entry.flag ?? kebab(field.key),
    key: entry.key ?? camel(field.key),
    as: entry.as ?? AS[field.type] ?? "string",
    value: entry.value ?? null,
    summary: entry.summary ?? null,
    required: entry.required ?? false,
    positional: entry.positional ?? false,
  };
}

/**
 * The flag specs a command passes to the registry.
 *
 * @param {string} op one of `TASK_OPS`
 * @returns {object[]} today's `flags:` array, built rather than transcribed
 */
export function projectFlags(op) {
  const { fields } = inputOf(op);
  const specs = [];
  for (const field of fields) {
    if (field.surface === "wire") continue; // no CLI flag owns it
    if (Object.hasOwn(RIDES_A_GLOBAL, field.key)) continue; // a global already provides it
    const { flag, key, as, value, summary, required, positional } = spellingFor(op, field);
    if (positional) continue; // the command's `positionals` already carries it
    specs.push({
      flag,
      key,
      as,
      ...(value === null ? {} : { value }),
      ...(field.repeat ? { repeat: true } : {}),
      ...(summary === null ? {} : { summary }),
      ...(required ? { required: true } : {}),
    });
  }
  return specs;
}

/** Set `a.b` inside the body, one level deep — how a CLI-only field is folded. */
function fold(body, path, value) {
  const dot = path.indexOf(".");
  if (dot === -1) {
    body[path] = value;
    return;
  }
  const head = path.slice(0, dot);
  const tail = path.slice(dot + 1);
  body[head] = { ...(body[head] ?? {}), [tail]: value };
}

/**
 * The request body, projected from the declaration.
 *
 * The field *list* is the declaration's — a field added there that this call
 * site forgets arrives as `undefined` and is left out, and one this call site
 * passes that the declaration does not know is a gate failure
 * (`scripts/verify/route-request.mjs`). The *values* stay local, because only
 * the call site knows how a flag becomes a value (`flags.forceCreate === true`,
 * a parsed report, a path).
 *
 * `undefined` is dropped so an unpassed flag leaves no field on the wire;
 * CLI-only fields are written to their `foldsInto` path instead.
 *
 * @param {string} op one of `TASK_OPS`
 * @param {Record<string, unknown>} values keyed by *wire* name
 */
export function projectBody(op, values) {
  const { fields } = inputOf(op);
  const body = {};
  for (const field of fields) {
    if (field.surface === "wire") continue; // a direct caller's field; the CLI does not send it
    if (!Object.hasOwn(values, field.key)) continue;
    const value = values[field.key];
    if (value === undefined) continue;
    if (field.foldsInto === null) body[field.key] = value;
    else fold(body, field.foldsInto, value);
  }
  return body;
}
