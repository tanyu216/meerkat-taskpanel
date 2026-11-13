/**
 * Why the poll has nothing to dispatch.
 *
 * `poll: 0 action(s)` is an answer without a reason: the candidate read refuses
 * a card for an open `depends_on` predecessor (and for a dozen other gates), and
 * the log line names none of them. The incident this answers is six `todo`
 * cards held only by four `in_review` root cards: the poll was right, the human
 * had to rebuild the dependency graph by hand to see why.
 *
 * **The judgement is not restated.** "What can be dispatched" belongs to the
 * board's `issue candidates` read (`core/commands/tasks.mjs#orderedCandidates`,
 * `blockersOpen === 0`). This module performs the poll's own read — the same
 * `candidateArgs` the scan uses — and only when that answer is zero does it walk
 * the dependency graph to name the roots. It never claims, moves or writes.
 *
 * The root rule: follow open `blocks` edges (source not `done`) through sources
 * that are themselves ordinary `todo` cards; the first source that is not — an
 * `in_review`, `in_progress`, `blocked` or `awaiting` card, or a `todo` epic
 * (never claimable), or a todo with no open blocker of its own — is the root the
 * operator has to act on. Direct blockers alone would name the middle of the
 * chain (QT-0025 is held by QT-0022/0023, which are held by QT-0020/0021).
 */

import { DEFAULT_BOARD_LIMIT } from "../foundation/constants.mjs";
import { candidateArgs } from "../foundation/scheduling.mjs";

import { runCli } from "./runtime.mjs";

/**
 * The most `relation list` reads one explanation makes.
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
 * Explain the poll's candidate count, and when it is zero, name the roots.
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
    (task) => task?.status === "todo" && task?.kind !== "epic" && typeof task?.identifier === "string",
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
  if (found.size > 0) {
    return { ...base, checked: true, candidates: found.size };
  }

  // Nothing is claimable. If there is no todo work either, there is no graph to
  // explain — an empty board is not a stuck one.
  if (todoCards.length === 0) {
    return { ...base, checked: true, candidates: 0 };
  }

  const byId = new Map(tasks.map((task) => [String(task?.id ?? ""), task]));
  const relations = new Map();
  let reads = 0;
  let truncated = false;

  /** One `relation list` read, memoized; `null` when it could not be read. */
  const blockedBy = (ref) => {
    if (relations.has(ref)) return relations.get(ref);
    if (reads >= DISPATCH_EXPLAIN_MAX_READS) {
      truncated = true;
      relations.set(ref, null);
      return null;
    }
    reads += 1;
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

  const sourceOf = (edge) => {
    const id = String(edge?.source ?? "");
    return byId.get(id) ?? null;
  };

  /** The root cards a still-open dependency chain ends at. */
  const rootsOf = (card, seen) => {
    const edges = blockedBy(String(card.identifier));
    if (edges === null) return [{ ref: null, id: null, status: null, unknown: true }];
    const found = new Map();
    for (const edge of edges) {
      const source = sourceOf(edge);
      if (source !== null && source.status === "done") continue;
      if (
        source !== null &&
        source.status === "todo" &&
        source.kind !== "epic" &&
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
  for (const card of todoCards) {
    const edges = blockedBy(card.identifier);
    if (edges === null) continue; // unreadable or truncated — never guessed as ready
    const open = edges.filter((edge) => {
      const source = sourceOf(edge);
      return source === null || source.status !== "done";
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
      const key = root.ref ?? root.id ?? "unknown";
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

  return {
    ...base,
    checked: true,
    candidates: 0,
    explained: true,
    ready,
    blocked,
    roots,
    truncated,
  };
}
