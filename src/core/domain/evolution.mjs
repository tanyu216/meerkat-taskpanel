/**
 * The evolution container's frozen brief (ADR 0027).
 *
 * An `evolution` card carries one `tasks.evolution_json` object:
 *
 *   {
 *     aim: "one sentence",
 *     criteria: ["criterion 1", ...],          // 1..20, verbatim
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
 *   * `criteria` ≤ 20 — acceptance totals 64 and a review's `reviewAcceptance`
 *     truncates the original list to `64 - checklist`; a longer criterion list
 *     would silently drop criteria.
 *   * `slice_rounds` ∈ [1,12] — the director checkpoint cadence.
 *   * `max_rounds` ∈ [1,64] — the safety cap; 64 is a hard code constant, not a
 *     configuration value, and no agent may write it.
 *
 * Pure: no `node:` specifiers, no clock — callers pass the actor and the stamp.
 */

import { DomainError } from "../../foundation/errors.mjs";
import { acceptanceKey, mergeReportItems, normalizeAcceptanceText } from "./acceptance.mjs";

/** The most criteria one evolution may freeze. */
export const EVOLUTION_CRITERIA_MAX = 20;

/** The director checkpoint cadence, default and bound. */
export const EVOLUTION_SLICE_ROUNDS_DEFAULT = 12;
export const EVOLUTION_SLICE_ROUNDS_MAX = 12;

/** The safety cap's default and hard bound. */
export const EVOLUTION_MAX_ROUNDS_DEFAULT = 12;
export const EVOLUTION_MAX_ROUNDS_CAP = 64;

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
  return new DomainError("VALIDATION_FAILED", { message, details });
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
    if (status === "not_applicable") {
      notApplicableCriteria.push(criterion);
      continue;
    }
    if (status !== "met") {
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
        anchor?.kind === "command" &&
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
 * acceptance key, and enforce the 20-item ceiling.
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
 * The caller has already decided the aim/criteria are the human's; this function
 * only shapes and bounds them. A call without `frozenBy`/`frozenAt` is an
 * **intake draft**: the brief is a proposal until a person confirms it (ADR
 * 0027 §5.1), and the card cannot leave `backlog` (0010).
 *
 * `criterionCommands` is the human's `"<criterion>=<command>"` list: each named
 * criterion is evaluated by running that command in the project directory, while
 * every other criterion stays `review` (the independent reviewer's judgement).
 *
 * @param {{aim: unknown, criteria: unknown[], criterionCommands?: unknown[], sliceRounds?: unknown, maxRounds?: unknown, frozenBy?: string|null, frozenAt?: string|null}} input
 * @returns {object}
 */
export function buildEvolution(input) {
  const aim = normalizeAcceptanceText(input.aim);
  if (aim === "") {
    throw validationFailed("an evolution needs a non-empty aim", {
      field: "aim",
      received: input.aim,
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
    aim,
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
 * Replace the aim (a person's edit). Criteria are not touched.
 *
 * @param {object} evolution
 * @param {unknown} aim
 */
export function withEvolutionAim(evolution, aim) {
  const text = normalizeAcceptanceText(aim);
  if (text === "") {
    throw validationFailed("an evolution needs a non-empty aim", { field: "aim", received: aim });
  }
  return { ...evolution, aim: text };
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
  if (value === null || value === undefined || value === "") return {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
