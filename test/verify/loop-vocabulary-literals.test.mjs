/**
 * The loop's foundation-only vocabularies have one source, and this is the guard outside the
 * business-strings gate.
 *
 * `scripts/verify/business-strings.mjs` deliberately does **not** make a queue/ledger internal
 * (`processing`, `spawned`, `handoff`, `internal`, `gone`, …) a candidate: the source model only
 * claims a foundation value the domain already declares (see
 * `test/verify/business-strings.test.mjs` — "does not make a foundation-only word a candidate").
 * That keeps the gate honest, but it also meant nothing saw TP-0539's half-bound spellings —
 * `QUEUE_STATUS.PENDING || "processing"` and friends.
 *
 * This test is that missing detector:
 *
 *   1. **Derive, never list.** The words come from the six frozen objects in
 *      `src/foundation/loop-state.mjs`; a hand-written value list would be the second source
 *      this guard exists to prevent.
 *   2. **Scan the JS source surface that consumes them** — `src/`, `web/src/` and the installer
 *      (`scripts/install/`) — with the business-strings lexer, so comments, import specifiers,
 *      property keys and user-visible copy are already outside the surface.
 *   3. **Fail on any remaining literal**, except the explicit local-meaning allow-list below.
 *      Every allow-list row is a *different* vocabulary that happens to share a spelling; it is
 *      the do-not-bind register for these words, mirrored in `docs/agents/string-literals.md`.
 *
 * The declaring module itself (`loop-state.mjs`) is the source: its literals are declarations,
 * not copies, exactly as business-strings skips a value's owning module.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { literalsIn } from "../../scripts/verify/business-strings.mjs";
import {
  CONTROL_MODE,
  DISPATCH_REJECT_REASON,
  LEDGER_STATUS,
  POOL_VERDICT,
  QUEUE_KIND,
  QUEUE_STATUS,
  SUPERVISOR_VERDICT,
} from "../../src/foundation/loop-state.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The one module that declares the loop's wire vocabulary. */
const OWNER = "src/foundation/loop-state.mjs";

/** The directories whose JS source must name a loop value, never spell it. */
const SCAN_DIRS = Object.freeze(["src", "web/src", "scripts/install"]);

const SOURCE_EXTENSIONS = Object.freeze([".mjs", ".js", ".vue"]);

/**
 * The loop's closed vocabularies, labelled so a failure names the constant a site should use.
 * The arrays (`QUEUE_STATUSES`, …) derive from these objects; deriving them again would only
 * re-spell the same words.
 */
const VOCABULARIES = Object.freeze({
  QUEUE_STATUS,
  LEDGER_STATUS,
  QUEUE_KIND,
  CONTROL_MODE,
  POOL_VERDICT,
  SUPERVISOR_VERDICT,
  DISPATCH_REJECT_REASON,
});

/**
 * The local meanings that share a loop spelling. One row per `(file, value)`: the guard is
 * spelling-level, so a row is the recorded decision that this site's word is a different
 * vocabulary. `meaning` is the do-not-bind text; keep it to the vocabulary that owns the word.
 *
 * A new row is a deliberate, reviewable act — the same discipline as a business-strings
 * exemption. Binding one of these to a loop constant would be wrong even though the spelling
 * matches.
 */
const LOCAL_LITERALS = Object.freeze([
  // ---- other vocabularies' declarations (the source of a *different* word) ----------------
  {
    file: "src/foundation/board-vocabulary.mjs",
    value: "question",
    meaning: "COMMENT_KIND.QUESTION — a comment kind; not QUEUE_KIND.QUESTION",
  },
  {
    file: "src/foundation/board-vocabulary.mjs",
    value: "external",
    meaning: "BLOCKED_REASON.EXTERNAL — a block category; not CONTROL_MODE.EXTERNAL",
  },
  {
    file: "src/foundation/board-vocabulary.mjs",
    value: "running",
    meaning: "SESSION_STATUS.RUNNING — a board session's lifecycle; not LEDGER/POOL/SUPERVISOR running",
  },
  {
    file: "src/foundation/board-vocabulary.mjs",
    value: "failed",
    meaning: "SESSION_STATUS.FAILED / INTAKE_STATUS.FAILED / TURN_OUTCOME.FAILED — board vocabularies; not QUEUE/LEDGER failed",
  },
  {
    file: "src/foundation/board-vocabulary.mjs",
    value: "completed",
    meaning: "TURN_OUTCOME.COMPLETED — settle analytics' turn outcome (TP-0611); not LEDGER_STATUS.COMPLETED",
  },
  {
    file: "src/foundation/board-vocabulary.mjs",
    value: "interrupted",
    meaning: "TURN_OUTCOME.INTERRUPTED — settle analytics' turn outcome (TP-0611); not QUEUE/LEDGER interrupted",
  },
  {
    file: "src/foundation/board-vocabulary.mjs",
    value: "partial",
    meaning: "ACCEPTANCE_STATUS.PARTIAL — an acceptance item's status; not SUPERVISOR_VERDICT.PARTIAL",
  },
  {
    file: "src/foundation/board-vocabulary.mjs",
    value: "pending",
    meaning: "INTAKE_STATUS.PENDING — an intake request's lifecycle; not QUEUE_STATUS.PENDING",
  },
  {
    file: "src/foundation/constants.mjs",
    value: "done",
    meaning: "STATUS_DONE — a card's board status (TS-11); not QUEUE_STATUS.DONE",
  },
  {
    file: "web/src/lib/board-enums.js",
    value: "done",
    meaning: "the browser mirror's card status (TS-12 copy); not the queue row's done",
  },
  {
    file: "web/src/lib/board-enums.js",
    value: "question",
    meaning: "the browser mirror's COMMENT_KIND.QUESTION; not QUEUE_KIND.QUESTION",
  },
  {
    file: "web/src/lib/board-enums.js",
    value: "external",
    meaning: "the browser mirror's BLOCKED_REASON.EXTERNAL; not CONTROL_MODE.EXTERNAL",
  },
  {
    file: "web/src/lib/board-enums.js",
    value: "running",
    meaning: "the browser mirror's SESSION_STATUS.RUNNING",
  },
  {
    file: "web/src/lib/board-enums.js",
    value: "failed",
    meaning: "the browser mirror's SESSION_STATUS.FAILED / INTAKE_STATUS.FAILED",
  },
  {
    file: "web/src/lib/board-enums.js",
    value: "partial",
    meaning: "the browser mirror's ACCEPTANCE_STATUS.PARTIAL",
  },
  {
    file: "web/src/lib/board-enums.js",
    value: "pending",
    meaning: "the browser mirror's INTAKE_STATUS.PENDING",
  },

  // ---- local state vocabularies (a worker phase, a lock reason, a protocol word) -----------
  {
    file: "src/orchestrator/session.mjs",
    value: "running",
    meaning: "the worker record's phase (`sessions.state.json`), not LEDGER/POOL running",
  },
  {
    file: "src/orchestrator/session.mjs",
    value: "stale",
    meaning: "the worker record's phase after a failed resume; not LEDGER_STATUS.STALE",
  },
  {
    file: "src/orchestrator/session.mjs",
    value: "failed",
    meaning: "the skill-opener / card-turn outcome (`ok|failed|interrupted`); not QUEUE/LEDGER failed",
  },
  {
    file: "src/orchestrator/session.mjs",
    value: "interrupted",
    meaning: "the card-turn outcome (`card_turn` log), not QUEUE/LEDGER interrupted",
  },
  // ---- the pending-delivery store's outcome (ADR 0045; deliveries.mjs owns the vocabulary) --
  {
    file: "src/orchestrator/deliveries.mjs",
    value: "completed",
    meaning: "the pending-delivery record's outcome (`DELIVERY_OUTCOMES`), not LEDGER_STATUS.COMPLETED",
  },
  {
    file: "src/orchestrator/deliveries.mjs",
    value: "failed",
    meaning: "the pending-delivery record's outcome (`DELIVERY_OUTCOMES`), not QUEUE/LEDGER failed",
  },
  {
    file: "src/orchestrator/session.mjs",
    value: "completed",
    meaning: "the pending-delivery outcome — the redelivery drain's read/log and the `completeCards` witness, not LEDGER_STATUS.COMPLETED",
  },
  {
    file: "src/orchestrator/worker-session.mjs",
    value: "running",
    meaning: "the worker record's phase; not LEDGER_STATUS.RUNNING",
  },
  {
    file: "src/orchestrator/runtime.mjs",
    value: "starting",
    meaning: "the continue-lock acquisition reason, not POOL_VERDICT.STARTING",
  },
  {
    file: "src/orchestrator/runtime.mjs",
    value: "running",
    meaning: "the continue-lock acquisition reason, not POOL_VERDICT.RUNNING",
  },
  {
    file: "scripts/install/lib/supervisor.mjs",
    value: "running",
    meaning: "the project-record worker phase and the status line's prose; not a loop verdict",
  },
  {
    file: "scripts/install/lib/supervisor.mjs",
    value: "starting",
    meaning: "the subscriber connection state (`subscribe.state.json`), not POOL_VERDICT.STARTING",
  },
  {
    file: "scripts/install/lib/taskd-guard.mjs",
    value: "stale",
    meaning: "the TaskPanel daemon guard's report state, not LEDGER_STATUS.STALE",
  },
  {
    file: "scripts/install/lib/taskd-guard.mjs",
    value: "running",
    meaning: "the TaskPanel daemon guard's report state",
  },
  {
    file: "scripts/install/lib/role-record.mjs",
    value: "absent",
    meaning: "the role record's state (a missing role), not SUPERVISOR_VERDICT.ABSENT",
  },
  {
    file: "src/orchestrator/actor-kinds/codex.mjs",
    value: "failed",
    meaning: "a Codex turn protocol status, not QUEUE/LEDGER failed",
  },
  {
    file: "src/orchestrator/actor-kinds/antigravity.mjs",
    value: "completed",
    meaning: "an ACP `tool_call` / `tool_call_update` wire status, not LEDGER_STATUS.COMPLETED",
  },
  {
    file: "src/orchestrator/actor-kinds/antigravity.mjs",
    value: "failed",
    meaning: "an ACP `tool_call_update` wire status, not QUEUE/LEDGER failed",
  },
  {
    file: "src/orchestrator/queue.mjs",
    value: "busy",
    meaning: "the cards-queue file lock's busy reason, not SUPERVISOR_VERDICT.BUSY",
  },
  {
    file: "src/orchestrator/loop-store.mjs",
    value: "busy",
    meaning: 'the loop-store file lock\'s fallback reason (`lock.reason ?? "busy"`), not SUPERVISOR_VERDICT.BUSY',
  },
  {
    file: "src/server/config-watch.mjs",
    value: "absent",
    meaning: "the config file's presence state, not SUPERVISOR_VERDICT.ABSENT",
  },
  // ---- alert / dropped-reason vocabularies -------------------------------------------------
  {
    file: "src/foundation/scheduling.mjs",
    value: "running",
    meaning: "the patrol's skip reason (already woken this tick), not LEDGER_STATUS.RUNNING",
  },
  {
    file: "src/foundation/scheduling.mjs",
    value: "stale",
    meaning: "the patrol alert type, not LEDGER_STATUS.STALE",
  },
  {
    file: "src/orchestrator/runners.mjs",
    value: "stale",
    meaning: "the patrol alert type, not LEDGER_STATUS.STALE",
  },
  {
    file: "src/orchestrator/doctor.mjs",
    value: "stale",
    meaning: "the worker-record phase and the stuck-card alert reason, not LEDGER_STATUS.STALE",
  },
  {
    file: "src/orchestrator/deferrals.mjs",
    value: "stale",
    meaning: "the dropped-ref reason vocabulary, not LEDGER_STATUS.STALE",
  },
  {
    file: "src/orchestrator/stall-notify.mjs",
    value: "stale",
    meaning: "the dropped-ref reason vocabulary, not LEDGER_STATUS.STALE",
  },
  {
    file: "src/orchestrator/landing-holds.mjs",
    value: "stale",
    meaning: "the dropped-ref reason vocabulary, not LEDGER_STATUS.STALE",
  },
  {
    file: "src/orchestrator/landing-holds.mjs",
    value: "absent",
    meaning: "the lane landing state (`landed|absent|open|unknown`), not SUPERVISOR_VERDICT.ABSENT",
  },
  {
    file: "src/orchestrator/workspace.mjs",
    value: "absent",
    meaning: "the lane landing state and the close-out card state, not SUPERVISOR_VERDICT.ABSENT",
  },
  {
    file: "src/foundation/sla-patrol.mjs",
    value: "absent",
    meaning: "the peer-liveness evidence state, not SUPERVISOR_VERDICT.ABSENT",
  },
  {
    file: "src/server/config-watch.mjs",
    value: "absent",
    meaning: "the config file's presence state, not SUPERVISOR_VERDICT.ABSENT",
  },
  {
    file: "src/orchestrator/status.mjs",
    value: "absent",
    meaning: "the cron unit presence word ('present'/'absent'), not SUPERVISOR_VERDICT.ABSENT",
  },

  // ---- CLI flag names, field names and prose ----------------------------------------------
  {
    file: "src/cli/argv.mjs",
    value: "stale",
    meaning: "a global boolean CLI flag name (`--stale`), not LEDGER_STATUS.STALE",
  },
  {
    file: "src/cli/argv.mjs",
    value: "failed",
    meaning: "a global boolean CLI flag name (`--failed`), not QUEUE/LEDGER failed",
  },
  {
    file: "src/cli/commands/issue.mjs",
    value: "stale",
    meaning: "the `issue list --stale` flag name",
  },
  {
    file: "src/cli/commands/issue.mjs",
    value: "question",
    meaning: "the `issue move --question` flag name",
  },
  {
    file: "src/cli/commands/session.mjs",
    value: "failed",
    meaning: "the `session close --failed` flag name",
  },
  {
    file: "src/cli/commands/board.mjs",
    value: "running",
    meaning: "status-line prose ('running' / 'not running')",
  },
  {
    file: "src/cli/commands/export.mjs",
    value: "done",
    meaning: "a fallback word in a log message",
  },
  {
    file: "src/cli/hub/server.mjs",
    value: "done",
    meaning: "the hub's delivery-close reason word",
  },
  {
    file: "src/cli/watch-core.mjs",
    value: "done",
    meaning: "the watch pass's outcome vocabulary",
  },
  {
    file: "src/server/routes/tasks.mjs",
    value: "stale",
    meaning: "a query parameter name (`?stale=`), not LEDGER_STATUS.STALE",
  },
  {
    file: "src/core/commands/tasks-input.mjs",
    value: "question",
    meaning: "the `tasks.move` wire field name carrying the question text",
  },
  {
    file: "src/core/commands/tasks.mjs",
    value: "question",
    meaning: "the error's `details.field` name",
  },
  {
    file: "src/core/commands/rollup.mjs",
    value: "stale",
    meaning: "an error-message fallback inside prose",
  },
  {
    file: "web/src/lib/waiting-queue.js",
    value: "question",
    meaning: "the waiting-reason kind (`question|blocked|acceptance`), not QUEUE_KIND.QUESTION",
  },
  {
    file: "web/src/lib/waiting-queue.js",
    value: "stale",
    meaning: "the waiting-queue wait-age band (`fresh|warn|stale`, >72h), not LEDGER_STATUS.STALE",
  },
  {
    file: "web/src/lib/acceptance.js",
    value: "pending",
    meaning: "an acceptance report row's status (`pending|met|…`), not QUEUE_STATUS.PENDING",
  },
  {
    file: "web/src/components/shell/Sidebar.vue",
    value: "running",
    meaning: "the presence value derived from the board's busy set, not a loop verdict",
  },
]);

/** `value -> "VOCABULARY.MEMBER"` for every frozen member, for the failure message. */
function memberLabels() {
  const labels = new Map();
  for (const [vocabulary, object] of Object.entries(VOCABULARIES)) {
    for (const [member, value] of Object.entries(object)) {
      if (!labels.has(value)) labels.set(value, []);
      labels.get(value).push(`${vocabulary}.${member}`);
    }
  }
  return labels;
}

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, name);
    const stat = statSync(join(ROOT, rel));
    if (stat.isDirectory()) sourceFiles(rel, out);
    else if (SOURCE_EXTENSIONS.some((extension) => name.endsWith(extension))) out.push(rel);
  }
  return out;
}

/** Every (file, value) pair the tree still spells outside the owner, minus the allow-list. */
function unboundLiterals() {
  const labels = memberLabels();
  const allowed = new Set(LOCAL_LITERALS.map((row) => `${row.file}\0${row.value}`));
  const problems = [];
  for (const dir of SCAN_DIRS) {
    for (const file of sourceFiles(dir)) {
      if (file === OWNER) continue;
      const text = readFileSync(join(ROOT, file), "utf8");
      for (const value of literalsIn(file, text)) {
        if (!labels.has(value)) continue;
        if (allowed.has(`${file}\0${value}`)) continue;
        problems.push(`${file}: "${value}" must name ${labels.get(value).join(" / ")}`);
      }
    }
  }
  return problems;
}

describe("loop vocabulary literals — one source, derived from loop-state.mjs", () => {
  it("derives six non-empty vocabularies", () => {
    for (const [name, object] of Object.entries(VOCABULARIES)) {
      const values = Object.values(object);
      assert.ok(values.length > 0, `${name} must have members`);
      for (const value of values) assert.equal(typeof value, "string", `${name} members are strings`);
    }
    // The foundation-only word the business-strings gate deliberately ignores is covered here.
    const labels = memberLabels();
    for (const value of ["processing", "dispatched", "spawned", "completed", "handoff", "internal", "gone", "configured-idle"]) {
      assert.ok(labels.has(value), `the guard covers the foundation-only word "${value}"`);
    }
  });

  it("finds no loop vocabulary literal at a call site outside the allow-list", () => {
    assert.deepEqual(unboundLiterals(), []);
  });

  it("keeps every allow-list row real and still spelled", () => {
    for (const row of LOCAL_LITERALS) {
      const path = join(ROOT, row.file);
      assert.ok(existsSync(path), `allow-list file exists: ${row.file}`);
      const text = readFileSync(path, "utf8");
      assert.ok(
        literalsIn(row.file, text).includes(row.value),
        `${row.file} still spells "${row.value}" (${row.meaning})`,
      );
    }
  });

  it("keeps the owner outside the scan and the scan surface non-empty", () => {
    assert.ok(existsSync(join(ROOT, OWNER)), "the owner module exists");
    const files = SCAN_DIRS.flatMap((dir) => sourceFiles(dir));
    assert.ok(files.includes("src/orchestrator/queue.mjs"), "the scan reaches the orchestrator");
    assert.ok(files.includes("scripts/install/lib/supervisor.mjs"), "the scan reaches the installer");
    assert.ok(files.some((file) => file.startsWith("web/src/")), "the scan reaches the browser source");
  });
});
