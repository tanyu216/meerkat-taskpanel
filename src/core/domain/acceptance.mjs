/**
 * The acceptance baseline and its coverage arithmetic.
 *
 * A card's baseline is a frozen list of criteria (`tasks.acceptance_json`,
 * 0032). A delivery report answers each criterion with one of four statuses
 * (`met`, `partial`, `not_met`, `not_applicable`). This module owns the two
 * pure questions the board asks about that pair:
 *
 *   * **What is the canonical list?** `normalizeAcceptanceList` trims,
 *     de-duplicates and caps a caller-supplied list; the command layer writes
 *     the result once and never rewrites it.
 *   * **Does the report cover it?** `coverageOf` is the gate's arithmetic:
 *     every baseline item must have a matching report item, and no item may
 *     be `partial` or `not_met`. `not_applicable` is a valid answer only with a
 *     note (a verdict, not a shrug).
 *
 * Matching is by **normalised text**, because neither the baseline nor a report
 * carries a stable criterion id. NFKC + whitespace folding + case-folding makes
 * the match tolerant of formatting; it deliberately does not do fuzzy matching.
 * A criterion that was reworded is a different criterion — that is what the
 * immutable baseline is for.
 *
 * Pure: no `node:` specifiers, no clock.
 */

import {
  ACCEPTANCE_AUTHOR_MAX_ITEMS,
  ACCEPTANCE_MAX_ITEMS,
  ROLLUP_NO_EVIDENCE_NOTE,
} from "../../foundation/constants.mjs";
import { ACCEPTANCE_STATUS } from "../../foundation/board-vocabulary.mjs";
import { ACCEPTANCE_STATUSES } from "./enums.mjs";
import { STATUS } from "./enums.mjs";

/** Statuses that make a delivery incomplete. */
export const BLOCKING_ACCEPTANCE_STATUSES = Object.freeze([
  ACCEPTANCE_STATUS.PARTIAL,
  ACCEPTANCE_STATUS.NOT_MET,
]);

/** @param {unknown} status */
export function isBlockingStatus(status) {
  return BLOCKING_ACCEPTANCE_STATUSES.includes(/** @type {string} */ (status));
}

/**
 * Canonical display form: well-formed, NFKC, one space for every whitespace
 * run, trimmed.
 *
 * Well-formed first: a lone surrogate (a code-unit cut through a pair, or a
 * tool that emitted invalid UTF-8) is stored as `�`, and NFKC keeps the lone
 * surrogate as it is. Without this step the two spellings key differently and
 * the coverage comparison can never be satisfied by a faithful copy.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeAcceptanceText(value) {
  if (typeof value !== "string") return "";
  return String(value)
    .toWellFormed()
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * The match key. Display text keeps its case; the key folds it so "A" and "a"
 * are the same criterion.
 * @param {unknown} value
 * @returns {string}
 */
export function acceptanceKey(value) {
  return normalizeAcceptanceText(value).toLowerCase();
}

/**
 * Normalise a caller-supplied list.
 *
 * Accepts the modern `string[]` and the historical `{text, checked}[]` shape;
 * `checked` is never evidence, only `text` is carried. Non-string, non-object
 * entries are ignored (a `meta` bag is writable and can hold anything). The
 * first display spelling for a key wins.
 *
 * @param {unknown[]} values
 * @param {{maxItems?: number}} [options]
 * @returns {string[]}
 */
export function normalizeAcceptanceList(values, options = {}) {
  const maxItems =
    Number.isInteger(options.maxItems) && options.maxItems > 0
      ? options.maxItems
      : ACCEPTANCE_AUTHOR_MAX_ITEMS;
  const list = Array.isArray(values) ? values : [];
  const seen = new Set();
  const out = [];
  for (const value of list) {
    const raw =
      typeof value === "string"
        ? value
        : value !== null && typeof value === "object" && typeof value.text === "string"
          ? value.text
          : null;
    if (raw === null) continue;
    const text = normalizeAcceptanceText(raw);
    if (text === "") continue;
    const key = acceptanceKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Parse a stored `acceptance_json` value. A broken value reads as `[]` (the
 * column is NOT NULL and CHECKed, but a corrupted row must not break a read).
 * @param {unknown} value
 * @returns {string[]}
 */
export function acceptanceFromJson(value) {
  if (Array.isArray(value)) return normalizeAcceptanceList(value, { maxItems: ACCEPTANCE_MAX_ITEMS });
  if (typeof value !== "string" || value.trim() === "") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? normalizeAcceptanceList(parsed, { maxItems: ACCEPTANCE_MAX_ITEMS }) : [];
  } catch {
    return [];
  }
}

/** The severity order used when a report repeats a criterion. */
const STATUS_RANK = Object.freeze({
  met: 0,
  not_applicable: 1,
  partial: 2,
  not_met: 3,
});

/**
 * Merge duplicate report items by key, keeping the worst status and the first
 * non-empty text/note.
 *
 * This is the one reader for a report that repeats a criterion: the coverage
 * arithmetic and the evolution verdict gate both take their answer from it, so
 * the gate cannot depend on which duplicate line came first.
 *
 * `raw` keeps the first spelling the writer used, before NFKC/whitespace
 * normalisation; it is diagnostic only (the "which key did you actually write"
 * half of a typo hint) and never a match key.
 * @param {unknown[]} reportItems
 */
export function mergeReportItems(reportItems) {
  const byKey = new Map();
  for (const item of Array.isArray(reportItems) ? reportItems : []) {
    if (item === null || typeof item !== "object") continue;
    const text = normalizeAcceptanceText(item.text);
    if (text === "") continue;
    const key = acceptanceKey(text);
    const status = ACCEPTANCE_STATUSES.includes(item.status) ? item.status : ACCEPTANCE_STATUS.NOT_MET;
    const note = typeof item.note === "string" ? item.note.trim() : "";
    const prior = byKey.get(key);
    if (prior === undefined) {
      byKey.set(key, { key, text, raw: String(item.text), status, note });
      continue;
    }
    if ((STATUS_RANK[status] ?? 3) > (STATUS_RANK[prior.status] ?? 3)) prior.status = status;
    if (prior.note === "" && note !== "") prior.note = note;
  }
  return byKey;
}

/** How far a report key may drift from a frozen key and still earn a hint. */
const CLOSEST_KEY_MAX_DISTANCE = 2;

/**
 * Levenshtein distance over UTF-16 code units, abandoned once every cell of a
 * row exceeds `max`. A hint only needs "within 2", so the bound is the point:
 * two long prose keys never pay for the full matrix.
 * @param {string} a
 * @param {string} b
 * @param {number} max
 * @returns {number} the distance, or `max + 1` when it exceeds `max`
 */
function editDistanceWithin(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + cost);
      row[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    previous = row;
  }
  return previous[b.length];
}

/**
 * The frozen criterion closest to an unmatched report key, or `null` when none
 * is within the hint threshold.
 *
 * The first tie wins, so the answer is deterministic: the baseline is a frozen,
 * ordered list, and a hint is advisory — it never changes which key matched.
 *
 * @param {string} candidateKey
 * @param {string[]} baseline the frozen display texts
 * @returns {{text: string, key: string, distance: number, at: number, expected: string, actual: string}|null}
 */
function closestAcceptanceMatch(candidateKey, baseline) {
  let best = null;
  for (const text of baseline) {
    const key = acceptanceKey(text);
    const distance = editDistanceWithin(candidateKey, key, CLOSEST_KEY_MAX_DISTANCE);
    if (distance > CLOSEST_KEY_MAX_DISTANCE) continue;
    if (best === null || distance < best.distance) {
      best = { text, key, distance, at: firstDifferenceAt(candidateKey, key) };
    }
  }
  if (best === null) return null;
  const start = Math.max(0, best.at - 8);
  const end = best.at + 8;
  return {
    ...best,
    expected: best.key.slice(start, end),
    actual: candidateKey.slice(start, end),
  };
}

/**
 * The index of the first code unit where two keys differ (`min` length when one
 * is a prefix of the other). `-1` for identical keys.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function firstDifferenceAt(a, b) {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return a.length === b.length ? -1 : limit;
}

/** `evidence[3]` in an acceptance note — the index into the report's own anchors. */
const EVIDENCE_REF = /evidence\[(\d+)\]/gi;

/**
 * The indices an acceptance note cites, 1-based into the report's own
 * `evidence[]`. One reader for the spelling, so the writer, the delivery gate
 * and the rollup gate cannot disagree about what a citation looks like.
 *
 * @param {unknown} note
 * @returns {number[]}
 */
export function evidenceCitationIndicesOf(note) {
  return [...String(note ?? "").matchAll(EVIDENCE_REF)].map((match) => Number(match[1]));
}

/**
 * Does the note carry the explicit "this child had nothing to cite" marker?
 *
 * Only a rollup item accepts it (`citationGapOf`'s `allowNoEvidence`): on an
 * ordinary card the marker would be a way to claim `met` with no anchor at all.
 *
 * @param {unknown} note
 * @returns {boolean}
 */
export function hasNoEvidenceNote(note) {
  return String(note ?? "").includes(ROLLUP_NO_EVIDENCE_NOTE);
}

/**
 * Does a `met` note point at an anchor that exists?
 *
 * `null` means it resolves (or, for a rollup, carries the explicit
 * no-evidence marker); otherwise the reason the claim is unsupported. The check
 * is structural, so it forces the pointer, not the truth of the pointer (the
 * reviewer's independent run is what tests that).
 *
 * @param {unknown} note
 * @param {number} anchorCount length of the report's own `evidence[]`
 * @param {{allowNoEvidence?: boolean}} [options]
 * @returns {"no_anchor"|"dangling_anchor"|null}
 */
export function citationGapOf(note, anchorCount, options = {}) {
  if (options.allowNoEvidence === true && hasNoEvidenceNote(note)) return null;
  const refs = evidenceCitationIndicesOf(note);
  if (refs.length === 0) return "no_anchor";
  const resolves = refs.some((index) => index >= 1 && index <= anchorCount);
  return resolves ? null : "dangling_anchor";
}

/**
 * The `met` claims a report cannot point at.
 *
 * A `met` is a claim, and a claim with no anchor is a recollection. The note
 * must name at least one `evidence[n]` that resolves inside the report's own
 * `evidence[]`. The rollup's no-evidence marker is *not* accepted here: this
 * gate judges ordinary cards, where `met` always needs a pointer.
 *
 * @param {{reportItems?: unknown[], evidence?: unknown[]}} input
 * @returns {{key: string, text: string, reason: "no_anchor"|"dangling_anchor"}[]}
 */
export function unsupportedClaimsOf(input = {}) {
  const anchors = Array.isArray(input.evidence) ? input.evidence : [];
  const out = [];
  for (const item of mergeReportItems(input.reportItems ?? []).values()) {
    if (item.status !== ACCEPTANCE_STATUS.MET) continue;
    const reason = citationGapOf(item.note, anchors.length);
    if (reason !== null) out.push({ key: item.key, text: item.text, reason });
  }
  return out;
}

/**
 * Compose a rollup's evidence from one representative anchor per done child.
 *
 * Each entry is `{ref, anchor|null}` in child order. A distinct anchor gets one
 * 1-based index; two children that stand on the same anchor share it, so the
 * evidence list is at most one item per distinct anchor (never more than the
 * fan-in cap). A `null` anchor — a child delivered under `--no-report` — is
 * mapped to `null`, which the writer turns into the explicit marker note.
 *
 * Pure; the writer (`commands/rollup.mjs`) and the CLI template share it so the
 * index mapping cannot fork.
 *
 * @param {{ref: string, anchor: object|null}[]} entries
 * @returns {{items: object[], citations: Map<string, number|null>}}
 */
export function rollupEvidenceOf(entries) {
  const items = [];
  const citations = new Map();
  const seen = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== "object") continue;
    const ref = typeof entry.ref === "string" ? entry.ref.trim() : "";
    if (ref === "") continue;
    const anchor = entry.anchor;
    if (anchor === null || anchor === undefined || typeof anchor !== "object") {
      citations.set(ref, null);
      continue;
    }
    const key = JSON.stringify(anchor);
    const prior = seen.get(key);
    if (prior !== undefined) {
      citations.set(ref, prior);
      continue;
    }
    items.push(anchor);
    const index = items.length;
    seen.set(key, index);
    citations.set(ref, index);
  }
  return { items, citations };
}

/**
 * Does `reportItems` cover `baseline`?
 *
 * `extra` items (report answers with no matching baseline criterion) are
 * allowed when they are `met` or a noted `not_applicable`; a blocking extra is
 * still a blocking fact — the report itself says work is unfinished.
 *
 * `mismatches` is diagnostic: for each unmatched report key, a frozen criterion
 * the report failed to answer that it most plausibly meant (edit distance ≤ 2),
 * and where the two spellings diverge. It is empty when `includeExtras` is
 * false or nothing is close, and it never feeds the `ok` verdict.
 *
 * @param {{baseline?: unknown[], reportItems?: object[], includeExtras?: boolean}} input
 * @returns {{
 *   ok: boolean,
 *   vacuous: boolean,
 *   missing: {key: string, text: string}[],
 *   blocking: {key: string, text: string, status: string}[],
 *   extra: {key: string, text: string, status: string}[],
 *   mismatches: {report: string, normalized: string, closest: string, closestKey: string, distance: number, at: number, expected: string, actual: string, hint: string}[],
 * }}
 */
export function coverageOf(input = {}) {
  const baseline = normalizeAcceptanceList(input.baseline ?? [], { maxItems: ACCEPTANCE_MAX_ITEMS });
  const includeExtras = input.includeExtras !== false;
  const items = mergeReportItems(input.reportItems ?? []);
  const baselineKeys = new Set(baseline.map((text) => acceptanceKey(text)));

  const missing = [];
  const missingKeys = new Set();
  const blocking = [];
  for (const text of baseline) {
    const key = acceptanceKey(text);
    const item = items.get(key);
    if (item === undefined) {
      missing.push({ key, text });
      missingKeys.add(key);
      continue;
    }
    if (isBlockingStatus(item.status)) {
      blocking.push({ key, text, status: item.status });
    } else if (item.status === ACCEPTANCE_STATUS.NOT_APPLICABLE && item.note === "") {
      blocking.push({ key, text, status: ACCEPTANCE_STATUS.NOT_APPLICABLE });
    }
  }

  const extra = [];
  const mismatches = [];
  if (includeExtras) {
    const unanswered = baseline.filter((text) => missingKeys.has(acceptanceKey(text)));
    for (const item of items.values()) {
      if (baselineKeys.has(item.key)) continue;
      extra.push({ key: item.key, text: item.text, status: item.status });
      if (isBlockingStatus(item.status) || (item.status === ACCEPTANCE_STATUS.NOT_APPLICABLE && item.note === "")) {
        blocking.push({ key: item.key, text: item.text, status: item.status });
      }
      // A report key the baseline does not contain is the only place a typo can
      // hide: the frozen side is authoritative, so the report side is the
      // suspect. Only a criterion the report failed to answer is a candidate —
      // suggesting one it already answered would be noise. The hint is advisory
      // and the verdict above is already decided.
      const match = closestAcceptanceMatch(item.key, unanswered);
      if (match !== null) {
        mismatches.push({
          report: item.raw,
          normalized: item.key,
          closest: match.text,
          closestKey: match.key,
          distance: match.distance,
          at: match.at,
          expected: match.expected,
          actual: match.actual,
          hint:
            `suspected spelling difference at character ${match.at + 1}: ` +
            `report has "${match.actual}", frozen criterion has "${match.expected}"`,
        });
      }
    }
  }

  return {
    ok: baseline.length === 0 || (missing.length === 0 && blocking.length === 0),
    vacuous: baseline.length === 0,
    missing,
    blocking,
    extra,
    mismatches,
  };
}

/**
 * 0033 — does a rollup describe the epic's **live** children?
 *
 * The join key is the item's `ref` (the child's identifier), not its prose: a
 * child may be renamed after the rollup and stay the same card. Every child
 * appears exactly once; a `done` child is `met`, a `canceled` one is
 * `not_applicable` **with a note** (the person accepting the container decides
 * whether finishing without that work was right), and a non-terminal child is a
 * mismatch — a terminal rollup cannot describe work still in flight. At least
 * one child must be `done`, the same rule the automatic rollup applies.
 *
 * A `done` child's `met` item must also cite an anchor that resolves inside the
 * rollup's own `evidence[]`, or carry the explicit no-evidence marker. This is
 * what keeps the evidence list from being a container-level union with no
 * provenance: each delivered child's line points at that child's own anchor.
 *
 * Pure: callers pass the children and the evidence (the command reads them from
 * the repository, the workflow planner from its board snapshot), so the rule is
 * written once.
 *
 * @param {{children?: {identifier: string, status: string}[], items?: unknown[], evidence?: unknown[]}} input
 * @returns {{ok: boolean, childCount: number, done: number, missingChildren: string[], unexpectedChildren: string[], statusMismatches: object[], duplicates: string[], uncitedChildren: {ref: string, reason: "no_anchor"|"dangling_anchor"}[]}}
 */
export function rollupGapOf(input = {}) {
  const children = Array.isArray(input.children) ? input.children : [];
  const anchors = Array.isArray(input.evidence) ? input.evidence : [];
  const byRef = new Map();
  const duplicates = [];
  for (const item of Array.isArray(input.items) ? input.items : []) {
    if (item === null || typeof item !== "object") continue;
    if (typeof item.ref !== "string" || item.ref.trim() === "") continue;
    const ref = item.ref.trim();
    if (byRef.has(ref)) duplicates.push(ref);
    else byRef.set(ref, item);
  }

  const childRefs = new Set(children.map((child) => child.identifier));
  const missingChildren = [...childRefs].filter((ref) => !byRef.has(ref));
  const unexpectedChildren = [...byRef.keys()].filter((ref) => !childRefs.has(ref));
  const statusMismatches = [];
  const uncitedChildren = [];
  let done = 0;
  for (const child of children) {
    const item = byRef.get(child.identifier);
    if (item === undefined) continue;
    if (child.status === STATUS.DONE) {
      done += 1;
      if (item.status !== ACCEPTANCE_STATUS.MET) {
        statusMismatches.push({
          ref: child.identifier,
          childStatus: child.status,
          verdict: item.status ?? null,
          expected: ACCEPTANCE_STATUS.MET,
        });
      } else {
        const reason = citationGapOf(item.note, anchors.length, { allowNoEvidence: true });
        if (reason !== null) uncitedChildren.push({ ref: child.identifier, reason });
      }
    } else if (child.status === STATUS.CANCELED) {
      const noted = typeof item.note === "string" && item.note.trim() !== "";
      if (item.status !== ACCEPTANCE_STATUS.NOT_APPLICABLE || !noted) {
        statusMismatches.push({
          ref: child.identifier,
          childStatus: child.status,
          verdict: item.status ?? null,
          expected: "not_applicable with a note",
        });
      }
    } else {
      statusMismatches.push({
        ref: child.identifier,
        childStatus: child.status,
        verdict: item.status ?? null,
        expected: "a terminal child",
      });
    }
  }

  return {
    ok:
      children.length > 0 &&
      done > 0 &&
      missingChildren.length === 0 &&
      unexpectedChildren.length === 0 &&
      statusMismatches.length === 0 &&
      duplicates.length === 0 &&
      uncitedChildren.length === 0,
    childCount: children.length,
    done,
    missingChildren,
    unexpectedChildren,
    statusMismatches,
    duplicates,
    uncitedChildren,
  };
}

/**
 * ADR 0027 — does an evolution rollup answer its **frozen criteria**?
 *
 * An evolution's rollup carries two groups of lines: one per child of the
 * current increment (judged by {@link rollupGapOf}, joined by `ref`), and one
 * per frozen criterion (judged here, **joined by text and carrying no `ref`**).
 * The second group exists because the criteria are the evolution's own
 * acceptance baseline; without it the rollup would describe the increment and
 * never the goal.
 *
 * The status rule follows the card's acceptance mode:
 *
 *   * `off` — the deliverer declares each criterion `met` (explicit trust);
 *   * `auto` / `human` — the line is `partial` (or `met` if the author already
 *     believes it) with a pointer to the round's evidence; the independent
 *     reviewer decides `met`.
 *
 * A criterion line must not carry a `ref`: a ref makes it read as a child line
 * to {@link rollupGapOf}, and an epic parent would then report an
 * `unexpectedChildren` mismatch. Every line must carry a note, because a bare
 * status is not a pointer to anything.
 *
 * Pure: callers pass the criteria (the frozen brief) and the report's items.
 *
 * @param {{criteria?: unknown[], items?: unknown[], requireMet?: boolean}} input
 * @returns {{
 *   ok: boolean,
 *   criterionCount: number,
 *   missingCriteria: string[],
 *   statusMismatches: {text: string, verdict: string|null, expected: string}[],
 *   uncitedCriteria: string[],
 *   reffedCriteria: string[],
 *   duplicates: string[],
 * }}
 */
export function evolutionRollupGapOf(input = {}) {
  const criteria = normalizeAcceptanceList(input.criteria ?? [], { maxItems: ACCEPTANCE_MAX_ITEMS });
  const requireMet = input.requireMet === true;
  const allowed = requireMet
    ? [ACCEPTANCE_STATUS.MET]
    : [ACCEPTANCE_STATUS.MET, ACCEPTANCE_STATUS.PARTIAL];
  const expected = requireMet ? ACCEPTANCE_STATUS.MET : "partial or met";

  const byKey = new Map();
  const duplicates = [];
  for (const item of Array.isArray(input.items) ? input.items : []) {
    if (item === null || typeof item !== "object") continue;
    const text = typeof item.text === "string" ? item.text : "";
    if (text.trim() === "") continue;
    const key = acceptanceKey(text);
    if (byKey.has(key)) duplicates.push(text);
    else byKey.set(key, item);
  }

  const missingCriteria = [];
  const statusMismatches = [];
  const uncitedCriteria = [];
  const reffedCriteria = [];
  for (const criterion of criteria) {
    const key = acceptanceKey(criterion);
    const item = byKey.get(key);
    if (item === undefined) {
      missingCriteria.push(criterion);
      continue;
    }
    if (typeof item.ref === "string" && item.ref.trim() !== "") reffedCriteria.push(criterion);
    if (!allowed.includes(item.status)) {
      statusMismatches.push({
        text: criterion,
        verdict: item.status ?? null,
        expected,
      });
    }
    if (typeof item.note !== "string" || item.note.trim() === "") uncitedCriteria.push(criterion);
  }

  return {
    ok:
      criteria.length > 0 &&
      missingCriteria.length === 0 &&
      statusMismatches.length === 0 &&
      uncitedCriteria.length === 0 &&
      reffedCriteria.length === 0 &&
      duplicates.length === 0,
    criterionCount: criteria.length,
    missingCriteria,
    statusMismatches,
    uncitedCriteria,
    reffedCriteria,
    duplicates,
  };
}
