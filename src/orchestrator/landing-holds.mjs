/**
 * The loop's landing-hold ledger.
 *
 * Landing an acceptance merges the card's lane branch into the project's
 * checked-out branch. An environmental failure — the target checkout is dirty —
 * is not the lane's fault and can clear by itself, so the card stays
 * `in_review` and the next tick retries. Before this file the retry was a log
 * line and nothing else: four cards sat in `in_review` for nine hours while
 * `taskctl console` showed no waiting item at all.
 *
 * One entry per card records the consecutive dirty failures, the target
 * directory and the paths the human has to clean. At `LANDING_HOLD_THRESHOLD`
 * the entry is a hold: console lists it as external operator work and doctor
 * reports it. A successful merge clears it — the retry itself is the recovery
 * probe.
 *
 * Node builtins only; the file lives beside the deferral ledger.
 */

import { existsSync } from "node:fs";

import { TERMINAL_STATUSES } from "../foundation/sla-patrol.mjs";
import { statePathsForDir } from "../foundation/loop-state.mjs";
import { readJsonFile, writeJsonFile } from "./queue.mjs";

export const LANDING_HOLD_VERSION = 1;

/** Consecutive dirty landings that make the target "blocked", not unlucky. */
export const LANDING_HOLD_THRESHOLD = 3;

/**
 * The dirty-target failures this ledger counts. `checkout` names the refusal
 * `WORKSPACE_TARGET_DIRTY`; `integration` (the default) does not write a dirty
 * checkout and defers the publish as `WORKSPACE_TARGET_BUSY`. Both leave the
 * card `in_review` retrying until an operator cleans the tree, so both are the
 * hold. The other environmental codes (`TARGET_UNREADABLE`, `TARGET_IN_USE`, a
 * `TARGET_BUSY` that names no paths because the ref moved or a fast-forward
 * failed) keep the generic retry: the hold's checklist would be a lie there.
 */
export const LANDING_HOLD_CODES = Object.freeze([
  "WORKSPACE_TARGET_DIRTY",
  "WORKSPACE_TARGET_BUSY",
]);

/** The representative code: the `checkout` strategy's dirty refusal. */
export const LANDING_HOLD_CODE = LANDING_HOLD_CODES[0];

/**
 * Is this landing failure a dirty-target hold?
 *
 * @param {{ok?: boolean, code?: string, dirty?: string[]}|null|undefined} result
 * @returns {boolean}
 */
export function landingHoldApplies(result) {
  if (result === null || result === undefined) return false;
  if (result.ok === true) return false;
  const code = String(result.code ?? "");
  if (!LANDING_HOLD_CODES.includes(code)) return false;
  // `TARGET_BUSY` also covers a concurrent ref move and a failed fast-forward;
  // only the dirty-checkout form carries paths, and only that form has a
  // checklist for the human.
  return code !== "WORKSPACE_TARGET_BUSY" || (Array.isArray(result.dirty) && result.dirty.length > 0);
}

/** A dirty checkout can name hundreds of paths; the ledger and logs keep a bounded copy. */
export const LANDING_DIRTY_MAX = 50;

/** The human line shows the first few paths; the rest are in the record. */
export const LANDING_DIRTY_DISPLAY = 10;

/** An entry older than this is dropped; a still-blocked card re-records later. */
export const LANDING_HOLD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** @param {string} stateDir */
export function landingHoldPath(stateDir) {
  return statePathsForDir(stateDir).landingHolds;
}

export function emptyLandingHoldLedger() {
  return { version: LANDING_HOLD_VERSION, cards: {} };
}

/**
 * Read the ledger.
 *
 * A missing file is the fresh-install state and is **not** an error — a fresh
 * state directory must not turn `taskctl doctor` red. Only an unreadable or
 * malformed file is reported.
 *
 * @param {string} stateDir
 * @returns {{value: {version: number, cards: object}, error: string|null}}
 */
export function readLandingHoldLedger(stateDir) {
  const path = landingHoldPath(stateDir);
  if (!existsSync(path)) return { value: emptyLandingHoldLedger(), error: null };
  const read = readJsonFile(path, null);
  if (read.error !== null) return { value: emptyLandingHoldLedger(), error: read.error };
  const value = read.value;
  const cards = value?.cards;
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (cards !== undefined &&
      (cards === null || typeof cards !== "object" || Array.isArray(cards)))
  ) {
    return {
      value: emptyLandingHoldLedger(),
      error: `${path}: not a landing-hold ledger`,
    };
  }
  return {
    value: { version: LANDING_HOLD_VERSION, cards: cards ?? {} },
    error: null,
  };
}

/** @param {string} stateDir @param {{version: number, cards: object}} ledger */
export function writeLandingHoldLedger(stateDir, ledger) {
  return writeJsonFile(landingHoldPath(stateDir), {
    version: LANDING_HOLD_VERSION,
    cards: ledger?.cards ?? {},
  });
}

/**
 * Record one dirty landing failure and return the updated entry.
 *
 * The streak belongs to one card **round**: a rework starts a new round and the
 * old streak is not evidence about the new one. `first_at` anchors the hold the
 * human sees; `last_at` is when the loop last observed it.
 *
 * @param {string} stateDir
 * @param {{identifier: string, round?: number, code?: string, projectDir?: string, dirty?: string[], now?: string}} input
 * @returns {{ok: boolean, entry: object|null, error: string|null}}
 */
export function recordLandingHold(
  stateDir,
  { identifier, round, code, projectDir, dirty, now } = {},
) {
  const id = String(identifier ?? "").trim();
  if (id === "") return { ok: false, entry: null, error: "no card identifier" };
  const at = typeof now === "string" && now !== "" ? now : new Date().toISOString();
  const nextRound = Number(round ?? 1);
  const paths = (Array.isArray(dirty) ? dirty : [])
    // `git status --porcelain` puts the two status columns first; keep them —
    // " M x" and "?? x" tell the human different things.
    .map((line) => String(line ?? ""))
    .filter((line) => line.trim() !== "")
    .slice(0, LANDING_DIRTY_MAX);
  const { value, error } = readLandingHoldLedger(stateDir);
  const previous = value.cards[id];
  const sameRound =
    previous !== null &&
    typeof previous === "object" &&
    !Array.isArray(previous) &&
    Number(previous.round ?? 1) === nextRound;
  const entry = sameRound
    ? {
        ...previous,
        code: String(code ?? previous.code ?? LANDING_HOLD_CODE),
        project_dir: String(projectDir ?? previous.project_dir ?? ""),
        dirty: paths,
        count: Number(previous.count ?? 0) + 1,
        last_at: at,
      }
    : {
        identifier: id,
        round: nextRound,
        code: String(code ?? LANDING_HOLD_CODE),
        project_dir: String(projectDir ?? ""),
        dirty: paths,
        count: 1,
        first_at: at,
        last_at: at,
      };
  value.cards[id] = entry;
  const written = writeLandingHoldLedger(stateDir, value);
  return { ok: written.ok, entry, error: written.error ?? error ?? null };
}

/**
 * Forget a card's hold. A successful merge means the target is clean and the
 * card may land; nothing is written when there was no entry.
 *
 * @param {string} stateDir @param {string} identifier
 */
export function clearLandingHold(stateDir, identifier) {
  const id = String(identifier ?? "").trim();
  if (id === "") return { ok: true, cleared: false, error: null };
  const { value } = readLandingHoldLedger(stateDir);
  if (value.cards[id] === undefined) return { ok: true, cleared: false, error: null };
  delete value.cards[id];
  const written = writeLandingHoldLedger(stateDir, value);
  return { ok: written.ok, cleared: true, error: written.error };
}

/** Has this card's dirty streak become a hold the human owes an act on? */
export function landingHoldActive(entry) {
  return (
    entry !== null &&
    entry !== undefined &&
    Number(entry.count ?? 0) >= LANDING_HOLD_THRESHOLD
  );
}

/**
 * The active holds, oldest first. This is the one reading the console and the
 * doctor share, so neither invents its own threshold.
 *
 * @param {{version: number, cards: object}|null} ledger
 * @returns {object[]}
 */
export function activeLandingHolds(ledger) {
  return Object.values(ledger?.cards ?? {})
    .filter((entry) => landingHoldActive(entry))
    .sort((left, right) => String(left.first_at ?? "").localeCompare(String(right.first_at ?? "")));
}

/**
 * The one-line human text: what is blocked, where, and what to clean.
 *
 * @param {object} entry
 * @returns {string}
 */
export function landingHoldText(entry) {
  const where = String(entry?.project_dir ?? "").trim() || "(unknown target)";
  const paths = Array.isArray(entry?.dirty) ? entry.dirty : [];
  const shown = paths.slice(0, LANDING_DIRTY_DISPLAY).join(", ");
  const rest = paths.length > LANDING_DIRTY_DISPLAY ? ` (+${paths.length - LANDING_DIRTY_DISPLAY} more)` : "";
  const dirty = paths.length === 0 ? "(git named no files)" : `${shown}${rest}`;
  return (
    `${entry?.identifier ?? "the card"} is landing-blocked: landing into ${where} ` +
    `(${entry?.code ?? LANDING_HOLD_CODE}) has failed ${entry?.count ?? 0} time(s) — ` +
    `commit, stash or clean ${dirty}`
  );
}

/**
 * Drop entries that can no longer be useful: the card is terminal, the entry's
 * round was superseded, or the streak is past retention. A card missing from
 * the board snapshot is kept — an unavailable board must not erase evidence it
 * could not check.
 *
 * @param {{version: number, cards: object}} ledger
 * @param {{tasks?: object[]|null, nowMs?: number, retentionMs?: number}} [input]
 */
export function pruneLandingHolds(
  ledger,
  { tasks = null, nowMs = Date.now(), retentionMs = LANDING_HOLD_RETENTION_MS } = {},
) {
  const byRef = new Map((tasks ?? []).map((task) => [task?.identifier, task]));
  const dropped = [];
  const cards = {};
  for (const [ref, entry] of Object.entries(ledger?.cards ?? {})) {
    const task = byRef.get(ref);
    if (task !== undefined && TERMINAL_STATUSES.includes(String(task?.status ?? ""))) {
      dropped.push({ identifier: ref, why: "terminal" });
      continue;
    }
    if (
      task !== undefined &&
      entry?.round !== undefined &&
      Number(entry.round) !== Number(task?.delivery_round ?? 1)
    ) {
      dropped.push({ identifier: ref, why: "round" });
      continue;
    }
    const at = Date.parse(String(entry?.last_at ?? ""));
    if (Number.isFinite(at) && nowMs - at > retentionMs) {
      dropped.push({ identifier: ref, why: "stale" });
      continue;
    }
    cards[ref] = entry;
  }
  return { ledger: { version: LANDING_HOLD_VERSION, cards }, dropped };
}
