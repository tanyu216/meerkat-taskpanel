/**
 * The stall watchdog's board write: one card notice per (card, round, reason).
 *
 * `foundation/stall-watch.mjs` owns the decision; this file owns the evidence
 * trail. The card is the place a person actually looks, so every stall the
 * detector names is written there as a `note` — status, age, evidence and the
 * next action — and mirrored into `meta.stall` for the wire (`task.stall`) and
 * the drawer. The notification ledger (`stall-notified.json`) is the retry
 * bookkeeping: a tick that sees the same (card, round, reason) stays silent, and
 * a card that recovers has its marker cleared and its entry removed.
 *
 * Order is load-bearing: marker → note → ledger. A failed note is retried next
 * tick (the ledger is not marked); a failed marker means nothing was said; the
 * clear is written before the entry is dropped, so a lost clear is retried
 * rather than hidden.
 *
 * Node builtins only. The board is an injected `invoke(args)` seam, exactly
 * like the landing-hold ledger's.
 */

import { COMMENT_KIND } from "../foundation/board-vocabulary.mjs";
import { UNKNOWN_VALUE } from "../foundation/constants.mjs";
import { statePathsForDir } from "../foundation/loop-state.mjs";
import { createCardLedgerStore } from "./loop-store.mjs";

export const STALL_NOTIFY_VERSION = 1;

/** An entry older than this is dropped; a still-stalled card speaks again. */
export const STALL_NOTIFY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** @param {string} stateDir */
export function stallLedgerPath(stateDir) {
  return statePathsForDir(stateDir).stallNotified;
}

const stallLedgerStore = createCardLedgerStore({
  pathOf: stallLedgerPath,
  version: STALL_NOTIFY_VERSION,
  label: "stall-notification ledger",
});

export function emptyStallLedger() {
  return stallLedgerStore.empty();
}

/**
 * Read the ledger. A missing file is the fresh-install state, not an error.
 *
 * @param {string} stateDir
 * @returns {{value: {version: number, cards: object}, error: string|null}}
 */
export function readStallLedger(stateDir) {
  return stallLedgerStore.read(stateDir);
}

/** @param {string} stateDir @param {{version: number, cards: object}} ledger */
export function writeStallLedger(stateDir, ledger) {
  return stallLedgerStore.write(stateDir, ledger);
}

/**
 * The stable identity of one notice: the card's round and the reason.
 *
 * The age, the evidence and the count are deliberately absent — the same stall
 * seen by the next tick is the same fact, and the card trail must not repeat it.
 *
 * @param {{round?: number, reason?: string}} record
 * @returns {string}
 */
export function stallNotifyKey(record) {
  return `${Number(record?.round ?? 1)}|${String(record?.reason ?? "")}`;
}

/** The compact JSON string persisted as `meta.stall` and projected by the wire. */
export function stallMetaValue(record) {
  const paths = Array.isArray(record?.paths) ? record.paths.map(String) : [];
  const projectDir =
    typeof record?.project_dir === "string" && record.project_dir.trim() !== ""
      ? record.project_dir.trim()
      : null;
  const holdCode =
    typeof record?.hold_code === "string" && record.hold_code.trim() !== ""
      ? record.hold_code.trim()
      : null;
  const rawCount = Number(record?.count);
  const count = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : null;
  const needsHuman = typeof record?.needs_human === "boolean" ? record.needs_human : null;
  const rawBlockers = Array.isArray(record?.blockers)
    ? record.blockers
    : Array.isArray(record?.evidence?.blockers)
      ? record.evidence.blockers
      : [];
  const blockers = rawBlockers
    .filter((entry) => entry !== null && typeof entry === "object" && typeof entry.ref === "string" && entry.ref.trim() !== "")
    .map((entry) => ({
      ref: entry.ref.trim(),
      status: typeof entry.status === "string" && entry.status.trim() !== "" ? entry.status.trim() : UNKNOWN_VALUE,
    }));
  return JSON.stringify({
    reason: String(record?.reason ?? "unknown_stall"),
    since: typeof record?.since === "string" ? record.since : null,
    next_action: typeof record?.next_action === "string" ? record.next_action : null,
    ...(paths.length === 0 ? {} : { paths }),
    ...(projectDir === null ? {} : { project_dir: projectDir }),
    ...(holdCode === null ? {} : { hold_code: holdCode }),
    ...(count === null ? {} : { count }),
    ...(needsHuman === null ? {} : { needs_human: needsHuman }),
    ...(blockers.length === 0 ? {} : { blockers }),
  });
}

/** A short, product-language notice. No stack trace, no internal state names. */
export function stallCommentBody(record) {
  const identifier = String(record?.identifier ?? "the card");
  const age = Number(record?.evidence?.age_ms);
  const minutes = Number.isFinite(age) ? Math.max(0, Math.round(age / 60_000)) : null;
  const since = typeof record?.since === "string" && record.since !== "" ? record.since : "(unknown)";
  const state = String(record?.status ?? record?.evidence?.status ?? UNKNOWN_VALUE);
  const paths = Array.isArray(record?.paths) ? record.paths.map(String) : [];
  const list = paths.length === 0 ? "" : `\nPaths:\n${paths.map((line) => `- ${line}`).join("\n")}\n`;
  const evidence = record?.evidence ?? {};
  const queue = String(evidence.queue ?? "none");
  const live = evidence.live_session === true ? "yes" : "no";
  const rawBlockers = Array.isArray(record?.blockers)
    ? record.blockers
    : Array.isArray(evidence.blockers)
      ? evidence.blockers
      : [];
  const blockerText =
    rawBlockers.length === 0
      ? ""
      : ` blockers: ${rawBlockers.map((entry) => `${entry.ref ?? "?"} (${entry.status ?? UNKNOWN_VALUE})`).join(", ")}.`;
  return (
    `Stall (${record?.reason ?? "unknown_stall"}): ${identifier} has made no progress since ${since} — ` +
    `it has been ${state}${minutes === null ? "" : ` for ${minutes} minute(s)`} with no work moving it.\n\n` +
    `Evidence: status ${state}; live session ${live}; queued work ${queue}.${blockerText}` +
    `${list}\n` +
    `Next: ${record?.next_action ?? "inspect the card with `taskctl doctor`"}.\n\n` +
    "This notice is written once per card, round and reason; later ticks stay silent."
  );
}

/** ISO now, from the injected clock. */
function isoNow(now) {
  const at = typeof now === "number" ? now : Date.parse(String(now));
  return Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString();
}

/**
 * Write the detector's records onto the board, once each.
 *
 * @param {{
 *   invoke: (args: string[], options?: object) => {ok: boolean, error?: string|null},
 *   stateDir: string, records?: object[], complete?: boolean,
 *   now?: number|string, log?: (line: string, meta?: object) => void,
 * }} input `complete: false` means the caller's board read was a page: an
 *   absent record is silence, not recovery, so nothing is cleared
 * @returns {{ok: boolean, commented: number, cleared: number}}
 */
export function announceStalls(input) {
  const { invoke, stateDir } = input;
  const records = Array.isArray(input.records) ? input.records : [];
  const complete = input.complete !== false;
  const log = typeof input.log === "function" ? input.log : () => {};
  const now = input.now ?? Date.now();
  const read = readStallLedger(stateDir);
  if (read.error !== null) log(`stall: ${read.error}`, { level: "warn" });
  const ledger = read.value;
  const active = new Set(records.map((record) => String(record?.identifier ?? "")));
  let commented = 0;
  let cleared = 0;
  let dirty = false;

  for (const record of records) {
    const ref = String(record?.identifier ?? "");
    if (ref === "") continue;
    const key = stallNotifyKey(record);
    const metaValue = stallMetaValue(record);
    const existing = ledger.cards[ref];
    if (existing?.key === key) {
      // Same (card, round, reason): never duplicate the card comment, but keep
      // `meta.stall` fresh when structured context (retry count, paths,
      // `needs_human`) moves across ticks.
      if (existing.meta !== undefined && existing.meta !== metaValue) {
        const refreshed = invoke(["issue", "meta", ref, "--meta", `stall=${metaValue}`]);
        if (!refreshed.ok) {
          log(
            `stall: could not refresh stall metadata on ${ref} (${refreshed.error ?? UNKNOWN_VALUE}) — the next tick retries`,
            { level: "warn" },
          );
          continue;
        }
        ledger.cards[ref] = { ...existing, meta: metaValue };
        dirty = true;
      }
      continue;
    }
    const marker = invoke(["issue", "meta", ref, "--meta", `stall=${metaValue}`]);
    if (!marker.ok) {
      log(
        `stall: could not mark ${ref} as stalled (${marker.error ?? UNKNOWN_VALUE}) — the next tick retries`,
        { level: "warn" },
      );
      continue;
    }
    const wrote = invoke(
      ["comment", "add", ref, "--kind", COMMENT_KIND.NOTE, "--file", "-"],
      { input: stallCommentBody(record) },
    );
    if (!wrote.ok) {
      log(
        `stall: could not write the ${record.reason ?? "stall"} note on ${ref} ` +
          `(${wrote.error ?? UNKNOWN_VALUE}) — the next tick retries`,
        { level: "warn" },
      );
      continue;
    }
    ledger.cards[ref] = {
      round: Number(record?.round ?? 1),
      reason: String(record?.reason ?? "unknown_stall"),
      key,
      meta: metaValue,
      notified_at: isoNow(now),
    };
    commented += 1;
    dirty = true;
  }

  // Recovery clears the marker. A card that is no longer stalled may be off the
  // active board already (terminal), so the ledger — not the task list — names
  // what to clear. A failed clear keeps the entry and retries next tick.
  //
  // A **truncated** board read cannot tell "recovered" from "beyond the page":
  // an absent record is silence, and clearing on it would drop a still-stalled
  // card's marker and re-comment when the card reappears (TP-0392 r2).
  for (const ref of complete ? Object.keys(ledger.cards) : []) {
    if (active.has(ref)) continue;
    const clearedMarker = invoke(["issue", "meta", ref, "--meta", "stall="]);
    if (!clearedMarker.ok) {
      log(
        `stall: could not clear the stall marker on ${ref} (${clearedMarker.error ?? UNKNOWN_VALUE}) — ` +
          "the next tick retries",
        { level: "warn" },
      );
      continue;
    }
    delete ledger.cards[ref];
    cleared += 1;
    dirty = true;
  }

  if (dirty) {
    const written = writeStallLedger(stateDir, ledger);
    if (written.ok !== true) log(`stall: could not write the ledger (${written.error})`, { level: "warn" });
  }
  return { ok: true, commented, cleared };
}

/**
 * Drop entries past retention. A card still stalled after that speaks again —
 * a repeating alarm is the safer failure, and the retention keeps a broken
 * clear from growing the file forever.
 *
 * @param {{version: number, cards: object}} ledger
 * @param {{nowMs?: number, retentionMs?: number}} [input]
 */
export function pruneStallLedger(ledger, { nowMs = Date.now(), retentionMs = STALL_NOTIFY_RETENTION_MS } = {}) {
  const cards = {};
  const dropped = [];
  for (const [ref, entry] of Object.entries(ledger?.cards ?? {})) {
    const at = Date.parse(String(entry?.notified_at ?? ""));
    if (Number.isFinite(at) && nowMs - at > retentionMs) {
      dropped.push({ identifier: ref, why: "stale" });
      continue;
    }
    cards[ref] = entry;
  }
  return { ledger: { version: STALL_NOTIFY_VERSION, cards }, dropped };
}
