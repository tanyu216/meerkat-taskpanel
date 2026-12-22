/**
 * Why the poll has nothing to dispatch — and which `todo` cards are held by
 * open dependencies even when other cards are dispatchable.
 *
 * `poll: 0 action(s)` is an answer without a reason: the candidate read refuses
 * a card for an open `depends_on` predecessor (and for a dozen other gates), and
 * the log line names none of them. And when another card *is* dispatchable,
 * skipping the dependency walk hides permanent deadlocks (such as a `canceled`
 * predecessor) behind `unknown_stall` noise.
 *
 * **The judgement is not restated.** "What can be dispatched" belongs to the
 * board's `issue candidates` read (`core/commands/tasks.mjs#orderedCandidates`,
 * `blockersOpen === 0`). This module performs the poll's own read — the same
 * `candidateArgs` the scan uses — skips `relation list` for cards already proven
 * ready by that read, and walks the remaining `todo` cards' dependency graph to
 * name the roots. It never claims, moves or writes.
 *
 * The root rule: follow open `blocks` edges (source not `done`) through sources
 * that are themselves ordinary `todo` cards; the first source that is not — an
 * `in_review`, `in_progress`, `blocked` or `awaiting` card, or a `todo` epic
 * (never claimable), or a todo with no open blocker of its own — is the root the
 * operator has to act on. Direct blockers alone would name the middle of the
 * chain (QT-0025 is held by QT-0022/0023, which are held by QT-0020/0021).
 *
 * The edge names its source by row id only, and the caller's snapshot is the
 * doctor's **active** read — so a finished predecessor is normally absent from
 * it. The walk therefore resolves an unseen source with one `issue get <id>`
 * (memoized, inside {@link DISPATCH_EXPLAIN_MAX_READS}); without that read the
 * `done` branch was dead and every finished blocker looked like an unknown open
 * root. A source that cannot be read stays unknown, the conservative direction.
 */

import {
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  DEFAULT_BOARD_LIMIT,
  UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { PROJECT_STATUS } from "../foundation/board-vocabulary.mjs";
import { isContainer } from "../foundation/task-kind.mjs";
import { candidateArgs } from "../foundation/scheduling.mjs";

import { runCli } from "./runtime.mjs";

/**
 * The most board reads one explanation makes — the `relation list` read per
 * walked card plus the `issue get` read per blocker source the snapshot does not
 * carry.
 *
 * Only the zero-candidate path walks the graph, but a board with hundreds of
 * blocked `todo` cards would otherwise spawn one `taskctl` per card before the
 * report is printed. Past this bound the walk stops and `truncated` says so —
 * a lower bound, never a silent omission.
 */
export const DISPATCH_EXPLAIN_MAX_READS = 50;

/**
 * One read-only board call: no autostart, and the loop's writer identity.
 *
 * An inspection that started a board would be inspecting something else. The
 * writer identity is `readBoard`'s — `opts.agents[0]` when the caller has one,
 * else `agent` — never a discovered scan role.
 *
 * @param {object} opts the loop's parsed options
 * @param {string[]} args the `taskctl` argv after the shared prefix
 * @returns {ReturnType<typeof runCli>}
 */
export function inspectRead(opts, args) {
  const writer = Array.isArray(opts.agents) && opts.agents.length > 0 ? opts.agents[0] : "agent";
  return runCli(
    { ...opts, cliEnv: { ...(opts.cliEnv ?? {}), TASKD_NO_AUTOSTART: "1" } },
    writer,
    args,
  );
}

/** Newest first is not needed here; a stable ref order is. */
function compareRefs(left, right) {
  return String(left.ref ?? left.id ?? "").localeCompare(String(right.ref ?? right.id ?? ""));
}

/**
 * Walk open `blocks` dependencies for a set of `todo` cards and resolve their
 * root blockers (`done` is closed; `canceled` and all non-terminal statuses are
 * open).
 *
 * Shared by {@link explainDispatch} and the patrol's stall watchdog so both
 * surfaces resolve transitive chains (and unseen terminal predecessors via
 * memoized `issue get <id>`) with one rule and one read bound.
 *
 * @param {{
 *   opts: object,
 *   tasks?: object[],
 *   todoCards?: object[],
 *   readyRefs?: Set<string>,
 *   maxReads?: number,
 *   errors?: string[],
 *   read?: (args: string[]) => ReturnType<typeof runCli>,
 * }} input
 * @returns {{
 *   ready: number,
 *   blocked: {ref: string, title: string|null, roots: object[]}[],
 *   roots: {ref: string|null, id: string|null, status: string|null, blocks: string[]}[],
 *   truncated: boolean,
 * }}
 */
export function walkTodoDependencies(input = {}) {
  const {
    opts,
    tasks = [],
    todoCards = [],
    readyRefs = new Set(),
    maxReads = DISPATCH_EXPLAIN_MAX_READS,
    errors = [],
    read = (args) => inspectRead(opts, args),
  } = input;

  // The active snapshot only. A blocker source it does not carry (the usual
  // case for a finished or canceled predecessor) is resolved by id below, never guessed.
  const byId = new Map(
    (Array.isArray(tasks) ? tasks : [])
      .filter((task) => String(task?.id ?? "") !== "")
      .map((task) => [String(task.id), task]),
  );
  const relations = new Map();
  /** Blocker sources resolved outside the snapshot; `null` = unknown. */
  const sources = new Map();
  let reads = 0;
  let truncated = false;

  /** Spend one bounded board read; `false` when the budget is gone. */
  const spendRead = () => {
    if (reads >= maxReads) {
      truncated = true;
      return false;
    }
    reads += 1;
    return true;
  };

  /** One `relation list` read, memoized; `null` when it could not be read. */
  const blockedBy = (ref) => {
    if (relations.has(ref)) return relations.get(ref);
    if (!spendRead()) {
      relations.set(ref, null);
      return null;
    }
    const result = read(["relation", "list", ref]);
    if (!result.ok) {
      errors.push(`dispatch: relation ${ref}: ${result.error}`);
      relations.set(ref, null);
      return null;
    }
    const edges = Array.isArray(result.data?.blocked_by) ? result.data.blocked_by : [];
    relations.set(ref, edges);
    return edges;
  };

  /**
   * The card one `blocks` edge points at.
   *
   * The edge carries the source's row id, and the snapshot is the active read —
   * so a `done` or `canceled` predecessor is not in it. Ask the board for
   * exactly that card once; an unreadable or missing source stays `null`
   * (unknown ⇒ open), which is the pre-fix conservative answer, never a silent
   * "closed".
   */
  const sourceOf = (edge) => {
    const id = String(edge?.source ?? "");
    if (id === "") return null;
    if (byId.has(id)) return byId.get(id);
    if (sources.has(id)) return sources.get(id);
    if (!spendRead()) {
      sources.set(id, null);
      return null;
    }
    const result = read(["issue", "get", id]);
    if (!result.ok) {
      errors.push(`dispatch: source ${id}: ${result.error}`);
      sources.set(id, null);
      return null;
    }
    const task = result.data?.task;
    const resolved = task !== null && typeof task === "object" ? task : null;
    sources.set(id, resolved);
    if (resolved !== null) byId.set(id, resolved);
    return resolved;
  };

  /** The root cards a still-open dependency chain ends at. */
  const rootsOf = (card, seen) => {
    const edges = blockedBy(String(card.identifier));
    if (edges === null) return [{ ref: null, id: null, status: null, unknown: true }];
    const found = new Map();
    for (const edge of edges) {
      const source = sourceOf(edge);
      if (source !== null && source.status === STATUS_DONE) continue;
      if (
        source !== null &&
        source.status === STATUS_TODO &&
        !isContainer(source) &&
        !readyRefs.has(String(source.identifier ?? "")) &&
        !seen.has(String(source.identifier))
      ) {
        seen.add(String(source.identifier));
        const deeper = rootsOf(source, seen);
        if (deeper.length > 0) {
          for (const root of deeper) found.set(root.ref ?? root.id, root);
          continue;
        }
        // A todo with no open blocker is ready work: the chain ends here.
      }
      const key = source?.identifier ?? String(edge?.source ?? "");
      found.set(key, {
        ref: typeof source?.identifier === "string" ? source.identifier : null,
        id: String(edge?.source ?? "") || null,
        status: typeof source?.status === "string" ? source.status : null,
      });
    }
    return [...found.values()];
  };

  const blocked = [];
  let ready = 0;
  for (const card of Array.isArray(todoCards) ? todoCards : []) {
    if (readyRefs.has(card.identifier)) {
      ready += 1;
      continue;
    }
    const edges = blockedBy(card.identifier);
    if (edges === null) continue; // unreadable or truncated — never guessed as ready
    const open = edges.filter((edge) => {
      const source = sourceOf(edge);
      return source === null || source.status !== STATUS_DONE;
    });
    if (open.length === 0) {
      ready += 1;
      continue;
    }
    const seen = new Set([card.identifier]);
    const roots = rootsOf(card, seen);
    blocked.push({
      ref: card.identifier,
      title: card.title ?? null,
      roots: roots.sort(compareRefs),
    });
  }
  blocked.sort(compareRefs);

  // The same root reached from several todo cards is one root with several
  // dependents, which is what the operator acts on.
  const aggregated = new Map();
  for (const row of blocked) {
    for (const root of row.roots) {
      const key = root.ref ?? root.id ?? UNKNOWN_VALUE;
      const entry = aggregated.get(key) ?? {
        ref: root.ref ?? null,
        id: root.id ?? null,
        status: root.status ?? null,
        blocks: new Set(),
      };
      entry.blocks.add(row.ref);
      aggregated.set(key, entry);
    }
  }
  const roots = [...aggregated.values()]
    .map((entry) => ({ ...entry, blocks: [...entry.blocks].sort() }))
    .sort(compareRefs);

  return { ready, blocked, roots, truncated };
}

/**
 * Explain the poll's candidate count and any blocked `todo` cards' root blockers.
 *
 * @param {{
 *   opts: object,
 *   agents?: string[],
 *   tasks?: object[]|null,
 *   claimUnassigned?: boolean,
 *   recoverStale?: boolean,
 * }} input
 * @returns {{
 *   checked: boolean,
 *   agents: string[],
 *   candidates: number|null,
 *   todo: number,
 *   explained: boolean,
 *   ready: number|null,
 *   blocked: {ref: string, title: string|null, roots: object[]}[],
 *   roots: {ref: string|null, id: string|null, status: string|null, blocks: string[]}[],
 *   truncated: boolean,
 *   reason: string|null,
 *   errors: string[],
 * }}
 */
export function explainDispatch(input = {}) {
  const {
    opts,
    agents = [],
    tasks: givenTasks = null,
    claimUnassigned = true,
    recoverStale = false,
  } = input;
  const errors = [];
  const base = {
    checked: false,
    agents: Array.isArray(agents) ? [...agents] : [],
    candidates: null,
    todo: 0,
    explained: false,
    ready: null,
    blocked: [],
    roots: [],
    inactive_projects: [],
    truncated: false,
    reason: null,
    errors,
  };
  const read = (args) => inspectRead(opts, args);

  // The snapshot the roots are resolved against. The doctor already read one
  // (`readBoard`); a caller without it (the console) gets the same bounded read.
  let tasks = Array.isArray(givenTasks) ? givenTasks : null;
  if (tasks === null) {
    const listed = read(["issue", "list", "--limit", String(opts.boardLimit ?? DEFAULT_BOARD_LIMIT)]);
    if (!listed.ok) {
      errors.push(`dispatch: ${listed.error}`);
      return { ...base, reason: "board-read-failed" };
    }
    tasks = Array.isArray(listed.data?.tasks) ? listed.data.tasks : [];
  }

  const todoCards = tasks.filter(
    (task) => task?.status === STATUS_TODO && !isContainer(task) && typeof task?.identifier === "string",
  );
  base.todo = todoCards.length;

  if (base.agents.length === 0) {
    return { ...base, reason: "no-scan-agents" };
  }

  // The poll's own read, per scan role. A partial union would understate the
  // candidates, so one failed read leaves the count unknown instead.
  const found = new Set();
  let failed = false;
  for (const agent of base.agents) {
    const result = read(candidateArgs(agent, claimUnassigned, recoverStale));
    if (!result.ok) {
      errors.push(`dispatch: ${agent}: ${result.error}`);
      failed = true;
      continue;
    }
    for (const row of result.data?.candidates ?? []) {
      if (typeof row?.identifier === "string" && row.identifier !== "") found.add(row.identifier);
    }
  }
  if (failed) {
    return { ...base, reason: "candidate-read-failed" };
  }

  // No todo work means there is no dependency graph to explain — an empty board
  // is not a stuck one.
  if (todoCards.length === 0) {
    return { ...base, checked: true, candidates: found.size };
  }

  // Every todo card is already proven dispatchable by `issue candidates`, so
  // nothing is dependency-blocked and zero extra relation reads are needed.
  if (todoCards.every((card) => found.has(card.identifier))) {
    return {
      ...base,
      checked: true,
      candidates: found.size,
      explained: true,
      ready: todoCards.length,
    };
  }

  // TP-0852: paused/archived projects cannot be claimed. Read project statuses
  // once so `todo` cards in inactive projects are reported as such instead of
  // looking like unblocked ready cards with an unknown gate. Fails open when a
  // board/fixture omits the `projects` payload.
  const inactiveById = new Map();
  const listedProjects = read(["project", "list", "--include-archived"]);
  if (listedProjects.ok && Array.isArray(listedProjects.data?.projects)) {
    for (const project of listedProjects.data.projects) {
      if (project === null || typeof project !== "object" || typeof project.id !== "string") continue;
      const status =
        typeof project.status === "string"
          ? project.status
          : project.archived_at
            ? PROJECT_STATUS.ARCHIVED
            : PROJECT_STATUS.ACTIVE;
      if (status !== PROJECT_STATUS.ACTIVE) {
        inactiveById.set(project.id, {
          id: project.id,
          name: typeof project.name === "string" ? project.name : project.id,
          status,
          todo: 0,
        });
      }
    }
  }
  const activeTodoCards = [];
  for (const card of todoCards) {
    const inactive = typeof card.project_id === "string" ? inactiveById.get(card.project_id) : undefined;
    if (inactive !== undefined) {
      inactive.todo += 1;
    } else {
      activeTodoCards.push(card);
    }
  }
  const inactiveProjects = [...inactiveById.values()]
    .filter((project) => project.todo > 0)
    .sort((left, right) => left.id.localeCompare(right.id));

  const walked = walkTodoDependencies({
    opts,
    tasks,
    todoCards: activeTodoCards,
    readyRefs: found,
    errors,
    read,
  });

  return {
    ...base,
    checked: true,
    candidates: found.size,
    explained: true,
    ready: walked.ready,
    blocked: walked.blocked,
    roots: walked.roots,
    inactive_projects: inactiveProjects,
    truncated: walked.truncated,
  };
}
