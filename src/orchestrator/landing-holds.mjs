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
import { resolveWakeTarget } from "../foundation/project-dir.mjs";
import { readJsonFile, writeJsonFile } from "./queue.mjs";
import { laneLandingState } from "./workspace.mjs";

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
 * The kinds of landing hold one ledger can carry. `dirty` is the original
 * environmental streak (a checkout with uncommitted paths); `conflict` is a
 * semantic merge conflict the loop is resolving in a lane; `unlanded` is a
 * card that reached `done` with no lane that could be merged. The last two are
 * active on sight — they are not a streak a human should wait out.
 */
export const LANDING_HOLD_KINDS = Object.freeze(["dirty", "conflict", "unlanded"]);

/** The files a conflict hold names; bounded like the dirty list. */
export const LANDING_CONFLICT_MAX = 50;

/**
 * Record one landing failure and return the updated entry.
 *
 * The streak belongs to one card **round**: a rework starts a new round and the
 * old streak is not evidence about the new one. `first_at` anchors the hold the
 * human sees; `last_at` is when the loop last observed it. `kind` defaults to
 * `dirty` so a ledger written before the field existed keeps its meaning.
 *
 * @param {string} stateDir
 * @param {{identifier: string, round?: number, code?: string, projectDir?: string,
 *   dirty?: string[], conflicts?: string[], kind?: string, now?: string}} input
 * @returns {{ok: boolean, entry: object|null, error: string|null}}
 */
export function recordLandingHold(
  stateDir,
  { identifier, round, code, projectDir, dirty, conflicts, kind, now } = {},
) {
  const id = String(identifier ?? "").trim();
  if (id === "") return { ok: false, entry: null, error: "no card identifier" };
  const at = typeof now === "string" && now !== "" ? now : new Date().toISOString();
  const nextRound = Number(round ?? 1);
  const holdKind = LANDING_HOLD_KINDS.includes(String(kind ?? "")) ? String(kind) : "dirty";
  const paths = (Array.isArray(dirty) ? dirty : [])
    // `git status --porcelain` puts the two status columns first; keep them —
    // " M x" and "?? x" tell the human different things.
    .map((line) => String(line ?? ""))
    .filter((line) => line.trim() !== "")
    .slice(0, LANDING_DIRTY_MAX);
  const conflictPaths = (Array.isArray(conflicts) ? conflicts : [])
    .map((line) => String(line ?? ""))
    .filter((line) => line.trim() !== "")
    .slice(0, LANDING_CONFLICT_MAX);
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
        kind: holdKind,
        code: String(code ?? previous.code ?? LANDING_HOLD_CODE),
        project_dir: String(projectDir ?? previous.project_dir ?? ""),
        dirty: paths,
        conflicts: conflictPaths,
        count: Number(previous.count ?? 0) + 1,
        last_at: at,
      }
    : {
        identifier: id,
        round: nextRound,
        kind: holdKind,
        code: String(code ?? LANDING_HOLD_CODE),
        project_dir: String(projectDir ?? ""),
        dirty: paths,
        conflicts: conflictPaths,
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

/**
 * Has this card's landing become a hold the human owes an act on?
 *
 * A dirty streak waits for the threshold (it can clear by itself). A conflict
 * and an unlanded card are active immediately: both are states the loop cannot
 * clear without a resolution or a person, and hiding them behind a retry
 * counter is what made QT-0018 invisible for hours.
 */
export function landingHoldActive(entry) {
  if (entry === null || entry === undefined) return false;
  if (entry.kind === "conflict" || entry.kind === "unlanded") return true;
  return Number(entry.count ?? 0) >= LANDING_HOLD_THRESHOLD;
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
  if (entry?.kind === "unlanded") {
    return (
      `${entry?.identifier ?? "the card"} is done but not landed: no lane branch could be ` +
      `merged into ${where} (${entry?.code ?? "WORKSPACE_UNLANDED"}) — ` +
      "merge the lane branch by hand, or reopen the card for a fresh lane"
    );
  }
  if (entry?.kind === "conflict") {
    const files = Array.isArray(entry?.conflicts) ? entry.conflicts : [];
    const shown = files.slice(0, LANDING_DIRTY_DISPLAY).join(", ");
    const rest = files.length > LANDING_DIRTY_DISPLAY ? ` (+${files.length - LANDING_DIRTY_DISPLAY} more)` : "";
    const list = files.length === 0 ? "(git named no files)" : `${shown}${rest}`;
    return (
      `${entry?.identifier ?? "the card"} is landing-conflicted: merging into ${where} ` +
      `(${entry?.code ?? "WORKSPACE_MERGE_CONFLICT"}) needs a resolution — ${list}`
    );
  }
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
 * Has a terminal card's unlanded hold been settled by git?
 *
 * An `unlanded` hold is *about* a terminal card, so the terminal-card prune
 * cannot drop it — that is how QT-0018 stayed visible. Instead the hold is
 * judged against the project's own integration branch: a delivery-round lane
 * branch whose tip is already on `merge_ref`, or a lane branch that no longer
 * exists, has nothing left to merge and the record is stale. A lane branch that
 * still carries unmerged commits, or a git that cannot answer, keeps it.
 *
 * The project directory comes from the loop's own map; the hold's recorded
 * `project_dir` is the fallback for a map that no longer names the project. A
 * card with no project at all is `false` — there is no branch to judge.
 *
 * @param {{
 *   stateDir: string, entry: object, task: object|null,
 *   projectsJson?: string|null, run?: Function,
 * }} input
 * @returns {boolean}
 */
export function unlandedHoldSettled({ stateDir, entry, task, projectsJson = null, run }) {
  if (entry === null || typeof entry !== "object" || String(entry.kind ?? "") !== "unlanded") {
    return false;
  }
  const identifier = String(entry.identifier ?? task?.identifier ?? "").trim();
  if (identifier === "") return false;
  const project = String(task?.project_id ?? task?.project ?? "").trim();
  let projectDir = "";
  let projectEntry = null;
  if (project !== "") {
    const target = resolveWakeTarget({
      project,
      ...(typeof projectsJson === "string" && projectsJson !== "" ? { projectsJson } : {}),
    });
    if (target.ok === true) {
      projectDir = String(target.dir ?? "");
      projectEntry = target.entry ?? null;
    }
  }
  if (projectDir === "") projectDir = String(entry.project_dir ?? "").trim();
  if (projectDir === "") return false;
  const state = laneLandingState({
    stateDir,
    identifier,
    round: Number(entry.round ?? task?.delivery_round ?? 1),
    title: task?.title ?? null,
    projectDir,
    projectEntry,
    ...(typeof run === "function" ? { run } : {}),
  });
  return state === "landed" || state === "absent";
}

/**
 * Drop entries that can no longer be useful: the card is terminal, the entry's
 * round was superseded, or the streak is past retention. A terminal `unlanded`
 * hold additionally needs the injected `unlandedSettled` judge to say its lane
 * has settled; without a judge it is kept (the conservative direction). A card
 * missing from the board snapshot is kept — an unavailable board must not erase
 * evidence it could not check.
 *
 * @param {{version: number, cards: object}} ledger
 * @param {{
 *   tasks?: object[]|null, nowMs?: number, retentionMs?: number,
 *   unlandedSettled?: ((entry: object, task: object) => boolean)|null,
 * }} [input]
 */
export function pruneLandingHolds(
  ledger,
  {
    tasks = null,
    nowMs = Date.now(),
    retentionMs = LANDING_HOLD_RETENTION_MS,
    unlandedSettled = null,
  } = {},
) {
  const byRef = new Map((tasks ?? []).map((task) => [task?.identifier, task]));
  const dropped = [];
  const cards = {};
  for (const [ref, entry] of Object.entries(ledger?.cards ?? {})) {
    const task = byRef.get(ref);
    // An `unlanded` hold is *about* a terminal card: dropping it because the
    // card is `done` is how QT-0018 stayed invisible. It is cleared by a
    // successful land (the record is then removed), by the settle judge, or by
    // retention below.
    const unlanded = String(entry?.kind ?? "") === "unlanded";
    if (task !== undefined && TERMINAL_STATUSES.includes(String(task?.status ?? ""))) {
      if (!unlanded) {
        dropped.push({ identifier: ref, why: "terminal" });
        continue;
      }
      if (typeof unlandedSettled === "function" && unlandedSettled(entry, task) === true) {
        dropped.push({ identifier: ref, why: "landed" });
        continue;
      }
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
