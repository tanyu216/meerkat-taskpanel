/**
 * The loop's runtime commands — top-level since the flattening.
 *
 * Each command is `local: true`: the loop resolves its own board/token through
 * the moved entries, and `taskctl loop` must work with the board down. The raw
 * command line is forwarded to the moved entries (see
 * `src/orchestrator/dispatch.mjs`), so the flag declarations here are the one
 * source the CLI validates and the help prints.
 *
 * The CLI name and the dispatch verb are separate on purpose: dispatch still
 * keys on the loop's original verbs (`status`, `session`) until the in-process
 * operations layer replaces the bridge, while the user-facing names are
 * `loop` and `pool`.
 */

/** A string-valued flag. */
const str = (flag, key, value, summary) => ({ flag, key, as: "string", value, summary });
/** A number-valued flag. */
const num = (flag, key, value, summary) => ({ flag, key, as: "number", value, summary });
/** A bare switch. */
const bool = (flag, key, summary) => ({ flag, key, as: "boolean", summary });

/** Paths and state files. */
const PATHS = [
  str("roles-dir", "rolesDir", "<dir>", "Team-roles root (default: the project or loop skill)."),
  str("repo", "repo", "<dir>", "Board checkout the loop drives."),
  str("continue-state", "continueState", "<file>", "Continue-turn state file."),
  str("session-state", "sessionState", "<file>", "Resident-pool state file."),
  str("log", "log", "<file>", "Loop log file."),
  str("state", "state", "<file>", "Worker-registry file (the old spelling)."),
  str("state-dir", "stateDir", "<dir>", "Loop state directory; its files derive from it."),
  str("sla-ledger", "slaLedger", "<file>", "SLA de-duplication ledger."),
  str("workflow-ledger", "workflowLedger", "<file>", "Workflow de-duplication ledger."),
  str("sla-last-ok", "slaLastOk", "<file>", "Inspector liveness marker."),
  str("sla-peer", "slaPeer", "<file>", "Peer inspector marker."),
  str("config", "config", "<file>", "Agent policy file (`MEERKAT_TASKPANEL_*`)."),
  str("home", "home", "<dir>", "Home directory the agent paths derive from."),
  str("cli", "cli", "<path>", "The taskctl entry the loop's child calls use."),
];

/** Policy and cadence. */
const POLICY = [
  num("ping-interval", "pingInterval", "<sec>", "Ping clock cadence."),
  num("continue-interval", "continueInterval", "<sec>", "Continue clock cadence."),
  str("continue", "continue", "<yes|no>", "Enable the continue clock."),
  str("opened-by", "openedBy", "<human|supervisor>", "Who opened this loop."),
  str("control", "control", "<internal|external>", "Deprecated takeover marker for session mode; it changes neither lifetime nor dispatch, and there is no control turn."),
  str("resident", "resident", "<auto|no>", "Whether a resident pool is expected."),
  num("session-max-age", "sessionMaxAge", "<sec>", "Resident session lifetime."),
  num("session-poll-ms", "sessionPollMs", "<ms>", "Pool poll cadence."),
  num("session-pool-max", "sessionPoolMax", "<n>", "Pool session cap."),
  num("project-concurrency", "projectConcurrency", "<n>", "Per-project concurrency cap."),
  num("project-idle-ms", "projectIdleMs", "<ms>", "Idle project-session eviction."),
  str("workspace", "workspace", "<worktree|shared>", "Where a card runs: its own worktree (default) or the project checkout."),
  str("landing", "landing", "<integration|checkout>", "Where acceptance merges: the project's integration worktree advancing merge_ref (default) or the project checkout."),
  num("patrol-interval", "patrolInterval", "<sec>", "SLA measurement period."),
  num("max-concurrency", "maxConcurrency", "<n>", "Whole-fleet subagent cap."),
  str("claim-unassigned", "claimUnassigned", "<yes|no>", "Claim from the unassigned pool."),
  bool("assignee-only", "assigneeOnly", "Shorthand for `--claim-unassigned no`."),
  str("recover-stale", "recoverStale", "<yes|no>", "Recover stale in-progress claims."),
  str("recover-wedged", "recoverWedged", "<yes|no>", "Stop a pool stuck in its starting phase."),
  str("workflow", "workflow", "<yes|no>", "Apply the board's workflow plan."),
  str("reviewer", "reviewer", "<agent>", "The independent reviewer."),
  str("workflow-max-actions", "workflowMaxActions", "<n>", "Cap on applied workflow actions."),
  str("review-aging-minutes", "reviewAgingMinutes", "<n>", "Silent-review threshold."),
  num("rework-max-rounds", "reworkMaxRounds", "<n>", "Review rejections before a card is parked."),
  num("evolution-slice-rounds", "evolutionSliceRounds", "<n>", "Evolution checkpoint cadence default (1..12; a card's own slice wins)."),
  num("evolution-max-rounds", "evolutionMaxRounds", "<n>", "Evolution safety-cap default (1..64; a card's own max_rounds wins)."),
];

/** SLA / event / notification knobs. */
const LIMITS = [
  num("sse-idle-ms", "sseIdleMs", "<ms>", "Event-stream idle bound."),
  num("event-debounce-ms", "eventDebounceMs", "<ms>", "Subscriber debounce."),
  num("event-debounce-max-ms", "eventDebounceMaxMs", "<ms>", "Subscriber debounce cap."),
  str("event-continue", "eventContinue", "<yes|no>", "Enable event-driven continues."),
  num("event-continue-min-ms", "eventContinueMinMs", "<ms>", "Floor between event continues."),
  bool("patrol-llm", "patrolLlm", "Allow the patrol to move a card (default: notify only)."),
  str("notify", "notify", "<cmd>", "Notification command; alert JSON on stdin."),
  bool("dry-run", "dryRun", "Plan only; write nothing."),
  str("sla-leader", "slaLeader", "<id>", "The actor the SLA leader writes under."),
  num("board-limit", "boardLimit", "<n>", "Lane read cap; the workflow decision snapshot is complete."),
  num("trail-limit", "trailLimit", "<n>", "Comment-trail read cap."),
];

const LOOP_FLAGS = [...PATHS, ...POLICY, ...LIMITS];

/**
 * One command; the move keeps the old entries' argv shape.
 *
 * @param {string} name the top-level CLI name
 * @param {string} loopVerb the dispatch key (the loop's original verb)
 * @param {string} summary help text
 * @param {object[]} [extra] flags only this command declares
 */
function verb(name, loopVerb, summary, extra = []) {
  return {
    name,
    summary,
    usage: `${name} [options]`,
    positionals: [],
    flags: [...LOOP_FLAGS, ...extra],
    local: true,
    async run(ctx) {
      // Lazy-load the orchestrator so non-loop CLI commands (and `--version` /
      // `board`) never pull `node:sqlite` in at module load time.
      const { runLoopVerb } = await import("../../orchestrator/dispatch.mjs");
      return runLoopVerb(ctx, loopVerb, name);
    },
  };
}

/**
 * Lazy-load the orchestrator's routing helpers through the single
 * `src/cli -> src/orchestrator` seam so other CLI commands (such as
 * `llm match`) never import `src/orchestrator/**` directly or pull it in
 * at module load time.
 */
export async function loadLlmRouter() {
  const [{ availableKinds }, { routeCardsBatch }] = await Promise.all([
    import("../../orchestrator/platforms.mjs"),
    import("../../orchestrator/semantic-router.mjs"),
  ]);
  return { availableKinds, routeCardsBatch };
}

/**
 * Lazy-load the orchestrator's one-click bootstrap synthesizer through the
 * single `src/cli -> src/orchestrator` seam (`llm bootstrap run`, TP-0751).
 */
export async function loadLlmBootstrap() {
  const { collectBootstrapContext, generateBootstrapRules } = await import(
    "../../orchestrator/routing-bootstrap.mjs"
  );
  return { collectBootstrapContext, generateBootstrapRules };
}

export const COMMANDS = [
  verb("patrol", "patrol", "One notify-only SLA/heartbeat pass."),
  verb("workflow", "workflow", "Apply the board's workflow plan."),
  verb("poll", "poll", "Scan, admit, claim and enqueue."),
  verb("tick", "tick", "Run patrol → workflow → poll in one command.", [
    str("passes", "passes", "<list>", "Ordered pass list (default: patrol,workflow,poll)."),
  ]),
  verb("console", "console", "One read-only question/frontier cycle."),
  verb("doctor", "doctor", "One read-only daily-inspection report."),
  verb("loop", "status", "Report the loop's runtime verdict; take over or stop the pool.", [
    bool("take-over", "takeOver", "Start the pool in external-control mode."),
    bool("stop", "stop", "Stop the pool this session started."),
  ]),
  verb("run", "run", "The two clocks (daemon); one-shot with --ping-once/--continue-once.", [
    bool("ping-once", "pingOnce", "Run one ping pass and exit."),
    bool("continue-once", "continueOnce", "Run one continue pass and exit."),
  ]),
  verb("subscribe", "subscribe", "The event subscriber daemon (it dispatches continues)."),
  verb("pool", "session", "The resident session pool daemon."),
];
