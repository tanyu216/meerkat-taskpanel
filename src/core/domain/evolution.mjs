/**
 * The evolution container's frozen brief (ADR 0027).
 *
 * An `evolution` card carries one `tasks.evolution_json` object:
 *
 *   {
 *     goal: "one sentence",
 *     criteria: ["criterion 1", ...],          // 1..128, verbatim
 *     evaluation: { "criterion 1": "review" }, // keyed by the criterion text:
 *                                             // "review" (the reviewer judges it) or
 *                                             // "command:<cmd>" (the reviewer runs it)
 *     slice_rounds: 12,                        // [1,12]
 *     max_rounds: 12,                          // [1,64] — the safety cap
 *     frozen_by: "Terry",
 *     frozen_at: "2026-11-17T…"
 *   }
 *
 * `acceptance_json` stays the coverage authority; `criteria` is the frozen key
 * list, and the service writes one string to both places. A non-evolution card
 * carries `{}`.
 *
 * The numbers are decisions, not tuning knobs:
 *
 *   * `criteria` ≤ 128 — the acceptance baseline is 192 and a review's
 *     `reviewAcceptance` truncates the original list to `192 - checklist`; the
 *     ceiling leaves room for the generic review checklist.
 *   * `slice_rounds` ∈ [1,12] — the director checkpoint cadence.
 *   * `max_rounds` ∈ [1,64] — the safety cap; 64 is a hard code constant, not a
 *     configuration value, and no agent may write it.
 *
 * Pure: no `node:` specifiers, no clock — callers pass the actor and the stamp.
 */

import {
  EVOLUTION_MAX_ROUNDS_CAP,
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_MAX,
} from "../../foundation/constants.mjs";
import { ACCEPTANCE_STATUS, EVIDENCE_KIND } from "../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { acceptanceKey, mergeReportItems, normalizeAcceptanceText } from "./acceptance.mjs";

/** The most criteria one evolution may freeze. */
export const EVOLUTION_CRITERIA_MAX = 128;

/**
 * The most criteria one director update may append (ADR 0037).
 *
 * The person may append any number within the 128 ceiling; the director's
 * bound is small because an append is permanent — a wrong one is undone by a
 * new evolution, not by an edit. `0` is not a value: an append is at least one.
 */
export const EVOLUTION_CRITERIA_APPEND_MAX = 3;

// The four numbers live in `foundation/constants.mjs` so the loop's config
// resolver reads the same copy; re-exported here because this module's public
// surface (and the workflow's imports) has always named them.
export {
  EVOLUTION_MAX_ROUNDS_CAP,
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_MAX,
};

/** The evaluation value that hands a criterion to the independent reviewer. */
export const EVOLUTION_EVALUATION_REVIEW = "review";

/**
 * The evaluation value that names the command an evaluator runs (P3).
 *
 * The command is stored **verbatim** (trimmed) after the prefix, because the
 * reviewer runs it as written; it is a frozen human decision, never a value an
 * agent or the director may substitute.
 */
export const EVOLUTION_EVALUATION_COMMAND_PREFIX = "command:";

/** @param {unknown} value */
function validationFailed(message, details) {
  return new DomainError(ERROR_CODE.VALIDATION_FAILED, { message, details });
}

/**
 * The command's match key: NFKC and white-space folded, **case preserved**.
 *
 * A command is a shell string, not a criterion: `grep -q A` and `grep -q a`
 * are different runs, so only spelling differences that do not change what the
 * shell executes may be folded. The stored text keeps its own spelling; this is
 * only how an evidence anchor is compared against it.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeCommandText(value) {
  if (typeof value !== "string") return "";
  return value.toWellFormed().normalize("NFKC").replace(/\s+/gu, " ").trim();
}

/**
 * The command an evaluation value names, or `null` when it names none.
 *
 * `""` is a distinct answer on purpose: an evaluation of `"command:"` with no
 * command is *a command evaluation with nothing to run*, never a `review`
 * evaluation. The write side refuses it, but a stored row may predate a writer
 * fix, so the reader must not silently treat it as review.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function evolutionCommandOf(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text.startsWith(EVOLUTION_EVALUATION_COMMAND_PREFIX)) return null;
  return text.slice(EVOLUTION_EVALUATION_COMMAND_PREFIX.length).trim();
}

/**
 * Normalise the human's `"<criterion>=<command>"` pairs.
 *
 * The first `=` separates; the command keeps everything after it **verbatim**
 * (only trimmed), because the reviewer runs it as written and a command may
 * itself contain `=`. The criterion is matched by acceptance key, so the same
 * criterion cannot carry two commands.
 *
 * @param {unknown[]} values
 * @returns {{criterion: string, command: string}[]}
 */
export function normalizeCriterionCommands(values) {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) {
    throw validationFailed('criterion commands must be an array of "<criterion>=<command>"', {
      field: "criterion_command",
      received: typeof values,
    });
  }
  /** @type {{criterion: string, command: string}[]} */
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const raw = typeof value === "string" ? value : "";
    const at = raw.indexOf("=");
    if (at < 0) {
      throw validationFailed('a criterion command is "<criterion>=<command>"', {
        field: "criterion_command",
        received: raw,
      });
    }
    const criterion = normalizeAcceptanceText(raw.slice(0, at));
    const command = raw.slice(at + 1).trim();
    if (criterion === "" || command === "") {
      throw validationFailed("a criterion command needs both a criterion and a command", {
        field: "criterion_command",
        received: raw,
      });
    }
    const key = acceptanceKey(criterion);
    if (seen.has(key)) {
      throw validationFailed("a criterion may name at most one command", {
        field: "criterion_command",
        criterion,
      });
    }
    seen.add(key);
    out.push({ criterion, command });
  }
  return out;
}

/**
 * Write the command evaluations onto an object whose keys are the frozen
 * criterion texts.
 *
 * A pair naming a criterion the brief does not carry is a caller error: silently
 * dropping it would let a person believe a criterion is executed when it is not.
 *
 * @param {Record<string, string>} evaluation
 * @param {string[]} criteria
 * @param {{criterion: string, command: string}[]} pairs
 * @returns {Record<string, string>}
 */
export function applyCriterionCommands(evaluation, criteria, pairs) {
  const byKey = new Map();
  for (const text of criteria) byKey.set(acceptanceKey(text), text);
  const next = { ...evaluation };
  for (const pair of pairs) {
    const criterion = byKey.get(acceptanceKey(pair.criterion));
    if (criterion === undefined) {
      throw validationFailed("a criterion command names a criterion the brief does not carry", {
        field: "criterion_command",
        criterion: pair.criterion,
      });
    }
    next[criterion] = `${EVOLUTION_EVALUATION_COMMAND_PREFIX}${pair.command}`;
  }
  return next;
}

/**
 * What an evolution's APPROVE is missing, criterion by criterion.
 *
 * Three rules the generic acceptance coverage cannot express:
 *
 *   1. a frozen criterion is never `not_applicable` — cancelling the child that
 *      would prove it is not proof;
 *   2. a `command:<cmd>` criterion is met only by a report **command anchor**
 *      whose `cmd` is that command (normalised) and whose `exit_code` is 0 — a
 *      failed run in the anchors is not evidence;
 *   3. every criterion is answered exactly once, `met`.
 *
 * Duplicate answers are reported but do not block on their own: the items are
 * merged by the canonical report merge (`acceptance.mjs#mergeReportItems`), the
 * same one the coverage arithmetic reads, so the worst status of a repeated
 * line is the answer and the gate is not line-order dependent. `ok` is the rule
 * above the report — every criterion answered `met` with its command, where it
 * has one, run successfully.
 *
 * @param {{criteria?: string[], evaluation?: Record<string, string>, items?: unknown[], evidence?: unknown[]}} input
 * @returns {{
 *   ok: boolean,
 *   criterionCount: number,
 *   missingCriteria: string[],
 *   duplicateCriteria: string[],
 *   notApplicableCriteria: string[],
 *   unmetCriteria: {text: string, status: string}[],
 *   missingCommandCriteria: {text: string, command: string}[],
 *   failedCommandCriteria: {text: string, command: string, exitCodes: unknown[]}[],
 * }}
 */
export function evolutionVerdictGapOf(input = {}) {
  const criteria = evolutionCriteriaOf({ criteria: input.criteria });
  const items = Array.isArray(input.items) ? input.items : [];
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  const evaluation = input.evaluation !== null && typeof input.evaluation === "object" ? input.evaluation : {};

  const evaluationByKey = new Map();
  for (const [text, value] of Object.entries(evaluation)) {
    evaluationByKey.set(acceptanceKey(text), value);
  }

  // The canonical merge: one answer per criterion, the worst status wins.
  const itemByKey = mergeReportItems(items);
  const duplicateCriteria = [];
  const seenKeys = new Set();
  for (const item of items) {
    const text = normalizeAcceptanceText(item?.text);
    if (text === "") continue;
    const key = acceptanceKey(text);
    if (seenKeys.has(key)) {
      if (!duplicateCriteria.some((seen) => acceptanceKey(seen) === key)) duplicateCriteria.push(text);
      continue;
    }
    seenKeys.add(key);
  }

  const missingCriteria = [];
  const notApplicableCriteria = [];
  const unmetCriteria = [];
  const missingCommandCriteria = [];
  const failedCommandCriteria = [];

  for (const criterion of criteria) {
    const key = acceptanceKey(criterion);
    const item = itemByKey.get(key);
    if (item === undefined) {
      missingCriteria.push(criterion);
      continue;
    }
    // The merge has already coerced an unknown status to `not_met`.
    const status = item.status;
    if (status === ACCEPTANCE_STATUS.NOT_APPLICABLE) {
      notApplicableCriteria.push(criterion);
      continue;
    }
    if (status !== ACCEPTANCE_STATUS.MET) {
      unmetCriteria.push({ text: criterion, status });
      continue;
    }

    const value = evaluationByKey.has(key) ? evaluationByKey.get(key) : EVOLUTION_EVALUATION_REVIEW;
    const command = evolutionCommandOf(value);
    if (command === null) continue; // a `review` criterion: the verdict is the proof
    if (command === "") {
      missingCommandCriteria.push({ text: criterion, command });
      continue;
    }
    const wanted = normalizeCommandText(command);
    const anchors = evidence.filter(
      (anchor) =>
        anchor?.kind === EVIDENCE_KIND.COMMAND &&
        typeof anchor.cmd === "string" &&
        normalizeCommandText(anchor.cmd) === wanted,
    );
    if (anchors.length === 0) {
      missingCommandCriteria.push({ text: criterion, command });
    } else if (!anchors.some((anchor) => anchor.exit_code === 0)) {
      failedCommandCriteria.push({
        text: criterion,
        command,
        exitCodes: anchors.map((anchor) => anchor.exit_code ?? null),
      });
    }
  }

  return {
    ok:
      missingCriteria.length === 0 &&
      notApplicableCriteria.length === 0 &&
      unmetCriteria.length === 0 &&
      missingCommandCriteria.length === 0 &&
      failedCommandCriteria.length === 0,
    criterionCount: criteria.length,
    missingCriteria,
    duplicateCriteria,
    notApplicableCriteria,
    unmetCriteria,
    missingCommandCriteria,
    failedCommandCriteria,
  };
}

/**
 * The criteria list carried by an evolution object (or an empty list).
 *
 * @param {object|null|undefined} evolution
 * @returns {string[]}
 */
export function evolutionCriteriaOf(evolution) {
  const criteria = evolution?.criteria;
  return Array.isArray(criteria) ? criteria.filter((text) => typeof text === "string") : [];
}

/**
 * Normalise a caller-supplied criterion list: trim/NFKC, drop blanks, de-dupe by
 * acceptance key, and enforce the 128-item ceiling.
 *
 * @param {unknown[]} values
 * @returns {string[]}
 */
export function normalizeEvolutionCriteria(values) {
  if (!Array.isArray(values)) {
    throw validationFailed("criteria must be an array of strings", {
      field: "criterion",
      received: typeof values,
    });
  }
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const text = normalizeAcceptanceText(value);
    if (text === "") continue;
    const key = acceptanceKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  if (out.length === 0) {
    throw validationFailed("an evolution needs at least one criterion", { field: "criterion" });
  }
  if (out.length > EVOLUTION_CRITERIA_MAX) {
    throw validationFailed(`an evolution may freeze at most ${EVOLUTION_CRITERIA_MAX} criteria`, {
      field: "criterion",
      count: out.length,
      max: EVOLUTION_CRITERIA_MAX,
    });
  }
  return out;
}

/**
 * A bounded integer from a caller value, or the default when absent.
 *
 * Out of range is a refusal, never a clamp: a silent clamp would make an
 * unbounded run look bounded.
 *
 * @param {unknown} value
 * @param {{field: string, min: number, max: number, fallback: number, label?: string}} options
 * @returns {number}
 */
export function normalizeBoundedInteger(value, options) {
  const { field, min, max, fallback } = options;
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw validationFailed(`${field} must be an integer between ${min} and ${max}`, {
      field,
      received: value,
      min,
      max,
    });
  }
  return parsed;
}

/**
 * Build the `evolution` object for a create.
 *
 * The caller has already decided the goal/criteria are the human's; this function
 * only shapes and bounds them. A call without `frozenBy`/`frozenAt` is an
 * **intake draft**: the brief is a proposal until a person confirms it (ADR
 * 0027 §5.1), and the card cannot leave `backlog` (0010).
 *
 * `criterionCommands` is the human's `"<criterion>=<command>"` list: each named
 * criterion is evaluated by running that command in the project directory, while
 * every other criterion stays `review` (the independent reviewer's judgement).
 *
 * @param {{goal: unknown, criteria: unknown[], criterionCommands?: unknown[], sliceRounds?: unknown, maxRounds?: unknown, frozenBy?: string|null, frozenAt?: string|null}} input
 * @returns {object}
 */
export function buildEvolution(input) {
  const goal = normalizeAcceptanceText(input.goal);
  if (goal === "") {
    throw validationFailed("an evolution needs a non-empty goal", {
      field: "goal",
      received: input.goal,
    });
  }
  const criteria = normalizeEvolutionCriteria(input.criteria);
  const sliceRounds = normalizeBoundedInteger(input.sliceRounds ?? EVOLUTION_SLICE_ROUNDS_DEFAULT, {
    field: "slice_rounds",
    min: 1,
    max: EVOLUTION_SLICE_ROUNDS_MAX,
    fallback: EVOLUTION_SLICE_ROUNDS_DEFAULT,
  });
  const maxRounds = normalizeBoundedInteger(input.maxRounds, {
    field: "max_rounds",
    min: 1,
    max: EVOLUTION_MAX_ROUNDS_CAP,
    fallback: EVOLUTION_MAX_ROUNDS_DEFAULT,
  });
  /** @type {Record<string, string>} */
  const evaluation = {};
  for (const criterion of criteria) evaluation[criterion] = EVOLUTION_EVALUATION_REVIEW;
  const withCommands = applyCriterionCommands(
    evaluation,
    criteria,
    normalizeCriterionCommands(input.criterionCommands),
  );
  const evolution = {
    goal,
    criteria,
    evaluation: withCommands,
    slice_rounds: sliceRounds,
    max_rounds: maxRounds,
  };
  if (input.frozenBy !== undefined && input.frozenBy !== null && input.frozenAt !== undefined && input.frozenAt !== null) {
    evolution.frozen_by = input.frozenBy;
    evolution.frozen_at = input.frozenAt;
  }
  return evolution;
}

/** Has this evolution's criteria list been frozen by a person? */
export function evolutionIsFrozen(evolution) {
  const frozenAt = evolution?.frozen_at;
  return typeof frozenAt === "string" && frozenAt.trim() !== "";
}

/**
 * Stamp the person's freeze on a draft (ADR 0027 §5.1).
 *
 * The service has already established the human's authority — a human actor, or
 * a director holding a human `confirm` after the `confirm_request` — so this is
 * only the shape write. Once frozen, the criteria list becomes append-only
 * (0009's trigger) and the migration 0010 gate lets the card leave `backlog`.
 *
 * @param {object} evolution
 * @param {{frozenBy: unknown, frozenAt: string}} input
 * @returns {object}
 */
export function freezeEvolution(evolution, input) {
  if (evolutionIsFrozen(evolution)) {
    throw validationFailed("an evolution's criteria are already frozen", {
      field: "frozen_at",
      frozenAt: evolution.frozen_at,
    });
  }
  const frozenBy = normalizeAcceptanceText(input.frozenBy);
  if (frozenBy === "") {
    throw validationFailed("a freeze must name the person who decided it", {
      field: "frozen_by",
      received: input.frozenBy,
    });
  }
  return { ...evolution, frozen_by: frozenBy, frozen_at: input.frozenAt };
}

/**
 * Raise (or lower) the safety cap. A person's escalation decision (ADR 0027
 * §3.4); the hard bound is the same 64 every other writer sees.
 *
 * @param {object} evolution
 * @param {unknown} maxRounds
 */
export function withEvolutionMaxRounds(evolution, maxRounds) {
  const max = normalizeBoundedInteger(maxRounds, {
    field: "max_rounds",
    min: 1,
    max: EVOLUTION_MAX_ROUNDS_CAP,
    fallback: EVOLUTION_MAX_ROUNDS_DEFAULT,
  });
  return { ...evolution, max_rounds: max };
}

/**
 * Append criteria to a frozen list. Editing an existing criterion is not a
 * mutation of that criterion — it is appending a new one — so the old text is
 * always retained.
 *
 * @param {object} evolution the current object
 * @param {unknown[]} additions
 * @returns {object} the next object
 */
export function appendEvolutionCriteria(evolution, additions) {
  const criteria = normalizeEvolutionCriteria([...evolutionCriteriaOf(evolution), ...additions]);
  /** @type {Record<string, string>} */
  const evaluation = {};
  const previous = evolution?.evaluation ?? {};
  for (const criterion of criteria) {
    const value = previous[criterion];
    evaluation[criterion] = typeof value === "string" && value !== "" ? value : EVOLUTION_EVALUATION_REVIEW;
  }
  return { ...evolution, criteria, evaluation };
}

/**
 * Replace the goal (a person's edit). Criteria are not touched.
 *
 * @param {object} evolution
 * @param {unknown} goal
 */
export function withEvolutionGoal(evolution, goal) {
  const text = normalizeAcceptanceText(goal);
  if (text === "") {
    throw validationFailed("an evolution needs a non-empty goal", { field: "goal", received: goal });
  }
  return { ...evolution, goal: text };
}

/**
 * Replace the checkpoint cadence (the director's decision at a checkpoint).
 *
 * @param {object} evolution
 * @param {unknown} sliceRounds
 */
export function withEvolutionSliceRounds(evolution, sliceRounds) {
  const slice = normalizeBoundedInteger(sliceRounds, {
    field: "slice_rounds",
    min: 1,
    max: EVOLUTION_SLICE_ROUNDS_MAX,
    fallback: EVOLUTION_SLICE_ROUNDS_DEFAULT,
  });
  return { ...evolution, slice_rounds: slice };
}

/**
 * Decode a stored `evolution_json` value. A malformed value must not break a
 * read; the shape trigger is the write-side guarantee.
 *
 * @param {unknown} value
 * @returns {object}
 */
export function evolutionFromJson(value) {
  return metaObjectOf(value);
}

/**
 * Decode a `meta` entry that carries an object.
 *
 * `meta` is a writable bag and the CLI's `--meta` values are strings, so the
 * loop writes its structured markers (`round_plan`, `round_digest`, `checkpoint`)
 * as JSON text. A reader accepts both spellings — the object a domain test
 * builds directly and the string the board stores — and never throws on a value
 * a person or an older release left behind.
 *
 * @param {unknown} value
 * @returns {object}
 */
export function metaObjectOf(value) {
  if (value === null || value === undefined || value === "") return {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// The increment's content hash and the round digest (ADR 0027 §6.2)
// ---------------------------------------------------------------------------

/** The most must-fix items one round digest carries. */
export const EVOLUTION_MUST_FIX_MAX = 8;

/** The character bound of one must-fix item in the digest. */
export const EVOLUTION_MUST_FIX_CHARS = 400;

/**
 * FNV-1a over a list of strings, 64-bit, as 16 hex digits.
 *
 * A bounded cache key, not a security hash: a collision can only make the
 * no-progress guard mistake a new plan for the previous one, which costs one
 * extra round of a person's attention, never an acceptance. Pure JS (BigInt,
 * no `node:crypto`) so the domain layer keeps its no-Node-builtins rule.
 *
 * @param {string[]} entries
 * @returns {string}
 */
export function contentDigest(entries) {
  let hash = 0xcbf29ce484222325n;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const text = String(entry);
    for (let index = 0; index < text.length; index += 1) {
      hash ^= BigInt(text.charCodeAt(index));
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    // The separator keeps ["ab","c"] and ["a","bc"] apart.
    hash ^= 0x1fn;
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/** The readable role of a child: its assignee, or the honest "unassigned". */
function childRoleOf(child) {
  const assignee = child?.assignee;
  if (assignee !== null && typeof assignee === "object") {
    const name = normalizeAcceptanceText(assignee.display_name ?? "");
    if (name !== "") return name.toLowerCase();
    const id = normalizeAcceptanceText(assignee.id ?? "");
    if (id !== "") return id.toLowerCase();
  }
  return "unassigned";
}

/** The content of one child, without its identity. */
function childEntryOf(child) {
  const title = normalizeAcceptanceText(child?.title ?? "").toLowerCase();
  const acceptance = (Array.isArray(child?.acceptance) ? child.acceptance : [])
    .map((item) => acceptanceKey(item))
    .filter((key) => key !== "")
    .sort();
  return `${childRoleOf(child)}\u0002${title}\u0002${acceptance.join("\u0003")}`;
}

/**
 * The content entries of one increment: sorted child content plus the
 * `blocks` edges expressed by **relative index** into that order.
 *
 * The child ref is deliberately absent. An increment re-created next round has
 * new refs; if the ref were in the key the no-progress guard could never fire
 * (`meta.round_digest.plan_hash` would differ every round). Two children with
 * identical content are interchangeable — the ordering tie is invisible, which
 * is exactly what a cache key for "the same plan" should mean.
 *
 * @param {object[]} children the increment's attached child cards (wire shape)
 * @param {{blockEdges?: {source: string, target: string}[]}} [input]
 * @returns {string[]}
 */
export function evolutionPlanEntries(children, input = {}) {
  const rows = (Array.isArray(children) ? children : [])
    .filter((child) => child !== null && typeof child === "object")
    .map((child) => ({ id: String(child.id ?? ""), entry: childEntryOf(child) }))
    .sort((left, right) => (left.entry < right.entry ? -1 : left.entry > right.entry ? 1 : 0));
  const lines = rows.map((row) => row.entry);
  const indexOf = new Map();
  rows.forEach((row, index) => {
    if (row.id !== "") indexOf.set(row.id, index);
  });
  const edges = [];
  for (const edge of Array.isArray(input.blockEdges) ? input.blockEdges : []) {
    const source = indexOf.get(String(edge?.source ?? ""));
    const target = indexOf.get(String(edge?.target ?? ""));
    if (source === undefined || target === undefined) continue;
    edges.push(`blocks:${source}>${target}`);
  }
  edges.sort();
  return [...lines, ...edges];
}

/**
 * The increment's hash, or `null` when it has no children.
 *
 * @param {object[]} children
 * @param {{blockEdges?: {source: string, target: string}[]}} [input]
 * @returns {string|null}
 */
export function evolutionPlanHash(children, input = {}) {
  const entries = evolutionPlanEntries(children, input);
  return entries.length === 0 ? null : contentDigest(entries);
}

/** @param {unknown} value @returns {number} */
function countOf(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Bound a must-fix list for the round digest.
 *
 * The bound is the point: must-fix lives one round only (`meta.round_digest`,
 * the review's change comment and the director's ledger) and never grows the
 * evolution's permanent acceptance. Eight items with 400 characters each keeps
 * the whole digest under a few kilobytes of `meta`.
 *
 * @param {unknown[]} items
 * @returns {string[]}
 */
export function evolutionMustFixOf(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const text = normalizeAcceptanceText(item);
    if (text === "") continue;
    out.push(text.length > EVOLUTION_MUST_FIX_CHARS ? text.slice(0, EVOLUTION_MUST_FIX_CHARS) : text);
    if (out.length >= EVOLUTION_MUST_FIX_MAX) break;
  }
  return out;
}

/**
 * The bounded cache of one reviewed round (ADR 0027 §6.2).
 *
 * It is written by the reject path before the round bumps, so the next
 * no-progress check does not depend on an archived review card. The complete
 * semantics stay in the review report; this is a recomputable summary.
 *
 * @param {{round?: unknown, counts?: {met?: unknown, partial?: unknown, not_met?: unknown},
 *   evalDigest?: unknown, metric?: unknown, planHash?: unknown, refs?: unknown, mustFix?: unknown}} input
 * @returns {object}
 */
export function roundDigestOf(input = {}) {
  const counts = input.counts ?? {};
  const refs = (Array.isArray(input.refs) ? input.refs : [])
    .map((ref) => normalizeAcceptanceText(ref))
    .filter((ref) => ref !== "");
  const metric =
    typeof input.metric === "number" && Number.isFinite(input.metric) ? input.metric : null;
  return {
    round: countOf(input.round),
    met: countOf(counts.met),
    partial: countOf(counts.partial),
    not_met: countOf(counts.not_met),
    eval_digest: typeof input.evalDigest === "string" && input.evalDigest !== "" ? input.evalDigest : null,
    metric,
    plan_hash: typeof input.planHash === "string" && input.planHash !== "" ? input.planHash : null,
    refs,
    must_fix: evolutionMustFixOf(input.mustFix),
  };
}
