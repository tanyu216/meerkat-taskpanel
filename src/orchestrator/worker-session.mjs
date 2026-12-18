/**
 * A card's worker is its own resident conversation.
 *
 * The loop used to wake a lane session and let it spawn a worker subagent.
 * That made resume parent-mediated and platform-specific. A worker session is
 * addressed by `worker:<card>:r<round>`, stored in `sessions.state.json`, and
 * resumed by the same top-level session id every actor kind already supports.
 *
 * This module owns the deterministic identity, the open plan
 * (fresh/resume/replay/blocked), the three prompts and the bounded transcript
 * that replay uses when the native session is gone. It writes only the
 * transcript and the retirement of older generations; the pool owns the session
 * state file.
 *
 * Node builtins only; no network, no dependencies.
 */

import { createHash } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { ROLE_LANE } from "../foundation/board-vocabulary.mjs";
import { QUEUE_KIND } from "../foundation/loop-state.mjs";
import { withFileLock } from "../foundation/file-lock.mjs";

import { readJsonFile, updateJsonFile, writeJsonFile } from "./loop-store.mjs";
import { isPoisonedSession } from "./resume-lifecycle.mjs";

export const WORKER_KEY_PREFIX = "worker:";
export const WORKER_TRANSCRIPT_MAX_TURNS = 12;
export const WORKER_TRANSCRIPT_MAX_CHARS = 8000;
export const WORKER_TRANSCRIPT_TURN_CHARS = 2000;
export const WORKER_TRANSCRIPT_DIR = "worker-transcripts";

/** A card's session key for one delivery round. */
export function workerKey(card, round) {
  return `${WORKER_KEY_PREFIX}${encodeURIComponent(String(card))}:r${roundOf({ round })}`;
}

/** @param {string} key */
export function isWorkerKey(key) {
  return String(key).startsWith(WORKER_KEY_PREFIX);
}

/** The delivery round a queue row or worker record belongs to. */
export function roundOf(row) {
  const value = Number(row?.round ?? row?.delivery_round ?? 1);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

/**
 * The round a rejected review ordered: `meta.rework_round` is written with the
 * round the card is on *after* the move out of `in_review` (workflow's
 * reject action), so it equals `delivery_round` exactly on the rework pass.
 *
 * @param {object|null|undefined} card
 * @returns {number|null}
 */
export function reworkRoundOf(card) {
  const value = Number(card?.meta?.rework_round ?? NaN);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Whether this pass runs the rework a REJECT ordered. The marker is the
 * authority: a card moved out of `in_review` by hand carries no marker and is
 * not a rework, whatever its round.
 *
 * @param {object|null|undefined} card
 * @returns {boolean}
 */
export function isReworkDispatch(card) {
  const round = roundOf({ round: card?.delivery_round ?? card?.round ?? 1 });
  const marker = reworkRoundOf(card);
  return marker !== null && marker === round && round > 1;
}

/**
 * The one-shot escape hatch: `meta.session_reset=yes` forces the next rework
 * round to a fresh conversation. Cleared to `no` once the handoff is queued.
 *
 * @param {object|null|undefined} card
 * @returns {boolean}
 */
export function sessionResetRequested(card) {
  return String(card?.meta?.session_reset ?? "").trim().toLowerCase() === "yes";
}

/**
 * Whether a previous round's worker record may be carried into this rework.
 *
 * One card, one agent, one worktree: a conversation is only meaningful for the
 * card, role and workspace that produced it. When both `actorKind` and
 * `requestedModel` match, the native session can be reused in place (`ok: true`).
 * When only `actorKind` or `requestedModel` changed (ADR 0055 §4.2), the native
 * session is NOT reused (`ok: false`) so the new platform/model opens a fresh
 * session, while `replayTranscript: true` instructs `openWorkerSession` to copy
 * and replay the previous round's bounded transcript.
 *
 * @param {object|null|undefined} previous the earlier round's record
 * @param {{card: string, agent?: string|null, actorKind?: string|null, requestedModel?: string|null, requested_model?: string|null, worktree?: string|null, workspaceCreatedAt?: string|null}} input
 * @returns {{ok: true, replayTranscript: true, reason: string} | {ok: false, replayTranscript: boolean, reason: string}}
 */
export function planWorkerCarry(previous, input = {}) {
  if (previous === null || previous === undefined || typeof previous !== "object") {
    return { ok: false, replayTranscript: false, reason: "no previous worker record" };
  }
  const card = String(input.card ?? "");
  if (String(previous.card ?? "") !== card) {
    return { ok: false, replayTranscript: false, reason: "another card" };
  }
  if (previous.blocked === true) {
    return { ok: false, replayTranscript: false, reason: "the previous session is blocked" };
  }
  if (previous.worktree_gone === true) {
    return { ok: false, replayTranscript: false, reason: "the previous worktree is gone" };
  }
  if (isPoisonedSession(previous.poisonedSessions, previous.sessionId)) {
    return { ok: false, replayTranscript: false, reason: "the previous session is poisoned" };
  }
  const agent = String(input.agent ?? "").trim();
  if (agent === "") {
    return { ok: false, replayTranscript: false, reason: "no agent to carry" };
  }
  if (String(previous.agent ?? "").trim().toLowerCase() !== agent.toLowerCase()) {
    return { ok: false, replayTranscript: false, reason: "a different agent" };
  }
  const worktree = String(input.worktree ?? "");
  if (worktree !== "" && String(previous.worktree ?? "") !== worktree) {
    return { ok: false, replayTranscript: false, reason: "a different worktree" };
  }
  const createdAt = String(input.workspaceCreatedAt ?? "");
  if (String(previous.workspace_created_at ?? "") !== createdAt) {
    return { ok: false, replayTranscript: false, reason: "a different workspace" };
  }
  const actorKind = String(input.actorKind ?? "");
  if (actorKind !== "" && String(previous.actorKind ?? "") !== actorKind) {
    return { ok: false, replayTranscript: true, reason: "a different actor kind" };
  }
  const prevModel =
    typeof previous.requestedModel === "string" && previous.requestedModel.trim() !== ""
      ? previous.requestedModel.trim()
      : typeof previous.requested_model === "string" && previous.requested_model.trim() !== ""
        ? previous.requested_model.trim()
        : null;
  const rawNextModel = input.requestedModel ?? input.requested_model ?? null;
  const nextModel =
    typeof rawNextModel === "string" && rawNextModel.trim() !== "" ? rawNextModel.trim() : null;
  if (prevModel !== nextModel) {
    return { ok: false, replayTranscript: true, reason: "a different requested model" };
  }
  return { ok: true, replayTranscript: true, reason: "review rework — same conversation and workspace" };
}

/** A handoff row that runs a card, not a review. */
export function isWorkerHandoff(row) {
  return (
    String(row?.queue_kind ?? QUEUE_KIND.HANDOFF) === QUEUE_KIND.HANDOFF &&
    String(row?.role ?? ROLE_LANE.WORKER) !== "reviewer"
  );
}

/** @param {string} key @returns {{card: string, round: number}|null} */
export function parseWorkerKey(key) {
  const match = /^worker:(.+):r(\d+)$/.exec(String(key));
  if (match === null) return null;
  try {
    return { card: decodeURIComponent(match[1]), round: Number(match[2]) };
  } catch {
    return null;
  }
}

/**
 * What the pool should do with a stored worker record.
 *
 * Order is deliberate: a blocked record never spawns; a changed or recreated
 * worktree is a new generation with a reset transcript; a missing/expired
 * native id is a replay; anything else is a same-session resume.
 *
 * @param {object|null|undefined} stored
 * @param {{targetDir: string, workspaceCreatedAt?: string|null, now: number, maxAgeMs: number}} options
 * @returns {{mode: "fresh"|"resume"|"replay"|"blocked", sessionId?: string|null, generation: number, reason: string, expired?: boolean, worktreeChanged?: boolean, transcriptReset?: boolean}}
 */
export function planWorkerOpen(stored, options = {}) {
  const targetDir = String(options.targetDir ?? "");
  const now = Number(options.now ?? Date.now());
  const maxAgeMs = Number(options.maxAgeMs ?? 0);
  if (stored === null || stored === undefined) {
    return {
      mode: "fresh",
      generation: 1,
      reason: "no stored worker session",
      transcriptReset: true,
    };
  }
  const generation =
    Number.isInteger(stored.generation) && stored.generation > 0 ? stored.generation : 1;
  if (stored.dropped === true) {
    return {
      mode: "fresh",
      generation: generation + 1,
      reason: "previous session dropped",
      transcriptReset: true,
    };
  }
  if (stored.blocked === true) {
    return { mode: "blocked", generation, reason: String(stored.lastError ?? "worker session blocked") };
  }
  const worktreeChanged =
    (typeof stored.worktree === "string" && stored.worktree !== targetDir) ||
    stored.worktree_gone === true ||
    (typeof stored.workspace_created_at === "string" &&
      typeof options.workspaceCreatedAt === "string" &&
      stored.workspace_created_at !== options.workspaceCreatedAt);
  if (worktreeChanged) {
    return {
      mode: "fresh",
      generation: generation + 1,
      reason: "worktree changed",
      worktreeChanged: true,
      transcriptReset: true,
    };
  }
  if (typeof stored.sessionId !== "string" || stored.sessionId === "") {
    return { mode: "replay", generation, reason: "no native session id" };
  }
  if (
    isPoisonedSession(stored.poisonedSessions, stored.sessionId) ||
    isPoisonedSession(options.poisonedSessions, stored.sessionId)
  ) {
    return { mode: "replay", generation, reason: "session poisoned (retired)", poisoned: true };
  }
  if (stored.needsReplay === true) {
    return { mode: "replay", generation, reason: "native session unavailable" };
  }
  if (maxAgeMs > 0 && typeof stored.startedAt === "string") {
    const age = now - Date.parse(stored.startedAt);
    if (Number.isFinite(age) && age >= maxAgeMs) {
      return { mode: "replay", generation, reason: "session exceeded max age", expired: true };
    }
  }
  return {
    mode: "resume",
    sessionId: stored.sessionId,
    generation,
    reason: "same-round re-dispatch",
  };
}

/** @param {*} value @param {number} max */
function clip(value, max) {
  const text = String(value ?? "");
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * The first turn of a card's own worker session. The handoff is already built
 * in its standalone form; the session wrapper only guards against the old
 * "worker for the project" wording.
 */
export function buildWorkerDispatchPrompt(input = {}) {
  return String(input.handoff ?? "").trim();
}

/** A queue row that reviews a card rather than working it. */
function isReviewRow(row) {
  return String(row?.role ?? ROLE_LANE.WORKER) === "reviewer";
}

/**
 * A same-round re-dispatch: the session already has context, so the prompt
 * carries the answer/decision and forbids starting over. A review session is
 * told to finish the review it already opened, not to "continue the work".
 */
export function buildWorkerResumePrompt(input = {}) {
  const row = input.row ?? {};
  const ref = String(row.card ?? "<card>");
  const round = roundOf(row);
  const review = isReviewRow(row);
  const answer =
    clip(input.answer, 2000).trim() ||
    "(no answer text recorded — read the card comments newer than your question)";
  return [
    `This is a same-round resume of the ${review ? "reviewer" : ROLE_LANE.WORKER} session for ${
      review ? "review card" : "card"
    } ${ref} (round ${round}).`,
    `Reason: ${String(input.reason ?? "same-round re-dispatch")}.`,
    ...(input.sessionId ? [`Resume native session ${input.sessionId}.`] : []),
    "",
    "The answer/decision since your last turn:",
    answer,
    "",
    `Re-read .meerkat/${ref}/card.md and the comments after your question before acting.`,
    review
      ? "Continue the review you already started and end in one verdict."
      : "Continue the work you already started from the last completed step; verify the tree before repeating anything.",
    "",
    String(input.handoff ?? "").trim(),
  ].join("\n");
}

/**
 * A rework turn: the same worktree and the same conversation continue after a
 * REJECT. It is a delta, not a re-brief — the agent already read the repo, and
 * the point of the rework session is that it does not read it all again.
 */
export function buildWorkerReworkPrompt(input = {}) {
  const row = input.row ?? {};
  const ref = String(row.card ?? "<card>");
  const round = roundOf(row);
  const previous = Number.isInteger(Number(input.carryFromRound))
    ? Number(input.carryFromRound)
    : Math.max(1, round - 1);
  return [
    `This is rework round ${round} of the SAME worktree and the SAME conversation for card ${ref}; the delivery in round ${previous} was rejected by the independent review.`,
    "Continue from the last completed step of this conversation: the worktree, the brief you already read, and the completed work are the starting point for this turn.",
    "",
    `Read .meerkat/${ref}/card.md, the latest \`VERDICT: REJECT\` comment, and the acceptance baseline appended for round ${round}.`,
    `Answer every must-fix item in the review one by one, then deliver a new report for round ${round} written from this round's work; the rejected report records round ${previous}.`,
    "",
    String(input.handoff ?? "").trim(),
  ].join("\n");
}

/**
 * The native session is gone. Start fresh, replay the bounded transcript, and
 * verify the tree/board before repeating anything. A review replays into a
 * fresh verdict on the same round.
 */
export function buildWorkerReplayPrompt(input = {}) {
  const row = input.row ?? {};
  const ref = String(row.card ?? "<card>");
  const round = roundOf(row);
  const review = isReviewRow(row);
  const transcript =
    typeof input.transcript === "string" ? input.transcript : renderReplay(input.transcript);
  const answer = clip(input.answer, 2000).trim() || "(none recorded)";
  return [
    `The native session for ${review ? "review card" : "card"} ${ref} (round ${round}) could not be resumed: ${String(
      input.nativeError ?? input.reason ?? "session unavailable",
    )}.`,
    "This is a NEW session; the bounded transcript of the previous session follows.",
    ...(input.rework === true
      ? [
          `This turn is rework round ${round} of the SAME worktree; the previous delivery was rejected. Continue from the last completed step, answer every must-fix item, and deliver a new report for this round.`,
        ]
      : []),
    "",
    "Previous transcript:",
    clip(transcript, WORKER_TRANSCRIPT_MAX_CHARS).trim() || "(no transcript recorded)",
    "",
    "The answer/decision since the last turn:",
    answer,
    "",
    review
      ? `Before acting, re-read .meerkat/${ref}/card.md and both briefs, and check the board: the card under review may have moved, and the verdict must answer the current round. Leave both cards where they are.`
      : `Before acting, verify the worktree and the board: re-read .meerkat/${ref}/card.md, check git status/log and the card comments, and resume from the last completed step.`,
    "",
    String(input.handoff ?? "").trim(),
  ].join("\n");
}

/** @param {string} stateDir @param {string} key */
export function transcriptFile(stateDir, key) {
  const digest = createHash("sha256").update(String(key)).digest("hex");
  return join(String(stateDir), WORKER_TRANSCRIPT_DIR, `${digest}.json`);
}

/**
 * The transcript's own interprocess lock (TP-0580). The append is a
 * read-modify-write like the cards queue's, and the tick and the pool are two
 * processes that can write one card's transcript, so the seq allocation needs
 * the same advisory lock the queue mutations take.
 *
 * @param {string} stateDir @param {string} key
 */
export function transcriptLockFile(stateDir, key) {
  return `${transcriptFile(stateDir, key)}.lock`;
}

/** @param {string} stateDir @param {string} key */
export function readWorkerTranscript(stateDir, key) {
  const file = transcriptFile(stateDir, key);
  const read = readJsonFile(file, { version: 1, turns: [] });
  if (read.error !== null) return { version: 1, turns: [], error: read.error, file };
  const value = read.value && typeof read.value === "object" ? read.value : {};
  const turns = Array.isArray(value.turns)
    ? value.turns.filter((turn) => turn !== null && typeof turn === "object")
    : [];
  return { version: 1, turns, error: null, file };
}

/**
 * Append one bounded turn; older turns are dropped to keep replay cheap.
 *
 * Each row carries a `seq` allocated inside the lock (TP-0580): `max(seq)+1`
 * over the stored rows, so a retry's rows continue the previous attempt's
 * numbering instead of restarting at 1 and interleaving with it, and the
 * newest row — which every trim keeps — pins the high-water mark. The whole
 * read-allocate-append-write cycle runs under the transcript's lock, the same
 * discipline the cards queue uses; a lock that cannot be taken refuses the
 * write (`busy`) rather than racing a lost update, the failure shape the
 * best-effort callers already tolerate.
 */
export function appendWorkerTurn(stateDir, key, turn = {}, options = {}) {
  const lockPath = transcriptLockFile(stateDir, key);
  try {
    return withFileLock(
      lockPath,
      () => {
        const read = readWorkerTranscript(stateDir, key);
        const seq =
          read.turns.reduce((high, entry) => Math.max(high, Number(entry?.seq ?? 0)), 0) + 1;
        const turns = [
          ...read.turns,
          {
            at: String(turn.at ?? new Date().toISOString()),
            kind: String(turn.kind ?? "note"),
            text: clip(turn.text, WORKER_TRANSCRIPT_TURN_CHARS),
            seq,
          },
        ];
        while (turns.length > WORKER_TRANSCRIPT_MAX_TURNS) turns.shift();
        while (
          turns.reduce((sum, entry) => sum + String(entry.text ?? "").length, 0) >
          WORKER_TRANSCRIPT_MAX_CHARS
        ) {
          turns.shift();
        }
        const written = writeJsonFile(transcriptFile(stateDir, key), { version: 1, turns }, options.fs);
        return { ok: written.ok, turns, error: written.error, code: written.code ?? null };
      },
      {
        busy: () => ({
          ok: false,
          busy: true,
          turns: [],
          error: "worker transcript is locked by another loop process",
          code: null,
        }),
      },
    );
  } catch (err) {
    return {
      ok: false,
      turns: [],
      error: `worker transcript write failed: ${err?.message ?? String(err)}`,
      code: err?.code ?? null,
    };
  }
}

/**
 * Move a transcript from the old round's key to the new one. A missing file is
 * not a failure: the conversation is the source of truth, the transcript is the
 * bounded fallback for a session that has to replay instead.
 *
 * @param {string} stateDir @param {string} fromKey @param {string} toKey
 * @returns {{ok: boolean, moved: boolean}}
 */
export function moveWorkerTranscript(stateDir, fromKey, toKey) {
  const from = transcriptFile(stateDir, fromKey);
  const to = transcriptFile(stateDir, toKey);
  if (from === to) return { ok: true, moved: false };
  try {
    renameSync(from, to);
    return { ok: true, moved: true };
  } catch {
    return { ok: false, moved: false };
  }
}

/**
 * Copy a transcript to the new round's key without consuming the source, so a
 * replay has the bounded history while the source record is still readable.
 *
 * @param {string} stateDir @param {string} fromKey @param {string} toKey
 * @returns {{ok: boolean, copied: boolean}}
 */
export function copyWorkerTranscript(stateDir, fromKey, toKey) {
  const from = transcriptFile(stateDir, fromKey);
  const to = transcriptFile(stateDir, toKey);
  if (from === to) return { ok: true, copied: false };
  try {
    const turns = readWorkerTranscript(stateDir, fromKey).turns;
    const written = writeJsonFile(to, { version: 1, turns });
    return { ok: written.ok, copied: written.ok };
  } catch {
    return { ok: false, copied: false };
  }
}

/**
 * Drop earlier-round worker records and their transcripts from the live state.
 *
 * The memory map is the source — `retireWorkerGenerations` writes the file, but
 * the next `persistState` rebuilds it from memory and would restore the old
 * keys. Mutating the map and persisting is the only durable removal.
 *
 * @param {string} stateDir
 * @param {Record<string, object>} projects the pool's live `state.projects`
 * @param {string} card @param {number} round
 * @returns {{removed: string[]}}
 */
export function dropOlderWorkerRecords(stateDir, projects, card, round) {
  if (projects === null || typeof projects !== "object") return { removed: [] };
  const prefix = `${WORKER_KEY_PREFIX}${encodeURIComponent(String(card))}:r`;
  const removed = [];
  for (const key of Object.keys(projects)) {
    if (!key.startsWith(prefix)) continue;
    const parsed = parseWorkerKey(key);
    if (parsed === null || parsed.round >= Number(round)) continue;
    delete projects[key];
    removed.push(key);
    try {
      rmSync(transcriptFile(stateDir, key), { force: true });
    } catch {
      // The transcript is best-effort state; a failed unlink must not block.
    }
  }
  return { removed };
}

/**
 * Render a stored transcript as the bounded replay block.
 *
 * The merged read orders by `seq` alone (TP-0580) — the same discipline as the
 * merged records of two attempts: the rows render in seq order whatever order
 * they carry in the file. Rows without a seq (an older loop's file) keep their
 * file order at the tie; a stable sort never reorders them.
 */
export function renderReplay(transcript) {
  const stored = Array.isArray(transcript)
    ? transcript
    : Array.isArray(transcript?.turns)
      ? transcript.turns
      : [];
  const turns = [...stored].sort(
    (one, two) => Number(one?.seq ?? 0) - Number(two?.seq ?? 0),
  );
  const text = turns
    .map((turn) => `[${String(turn.kind ?? "note")}] ${String(turn.text ?? "")}`)
    .join("\n");
  return text.length > WORKER_TRANSCRIPT_MAX_CHARS
    ? text.slice(-WORKER_TRANSCRIPT_MAX_CHARS)
    : text;
}

/**
 * A worker record is running only while it has no closure fact. Records written
 * by older pools keep `status: "running"` after `closeEntry` stamps `closedAt`;
 * treating those as live would exclude the card from the stale re-claim forever.
 */
export function workerRecordIsRunning(record) {
  return String(record?.status ?? "") === "running" && record?.closedAt == null;
}

/** Read the `worker:` records from `sessions.state.json` without touching lanes. */
export function readWorkerSessions(stateDir) {
  const file = join(String(stateDir), "sessions.state.json");
  const read = readJsonFile(file, { version: 1, projects: {} });
  if (read.error !== null) return { version: 1, workers: {}, error: read.error };
  const value = read.value && typeof read.value === "object" ? read.value : {};
  const projects =
    value.projects !== null && typeof value.projects === "object" ? value.projects : {};
  const workers = {};
  for (const [key, record] of Object.entries(projects)) {
    if (isWorkerKey(key)) workers[key] = record;
  }
  return { version: Number(value.version ?? 1), workers, error: null };
}

/**
 * Drop worker records (and transcripts) from earlier rounds of one card. A
 * round bump is a new generation; the old conversation must not be resumed.
 */
export function retireWorkerGenerations(stateDir, card, keepRound) {
  const file = join(String(stateDir), "sessions.state.json");
  const updated = updateJsonFile(
    file,
    { version: 1, control: null, projects: {} },
    (raw, readError) => {
      if (readError !== null) return { changed: false, result: [] };
      const value = raw && typeof raw === "object" ? raw : {};
      const projects =
        value.projects !== null && typeof value.projects === "object" ? { ...value.projects } : {};
      const { removed } = dropOlderWorkerRecords(stateDir, projects, card, keepRound);
      if (removed.length === 0) return { changed: false, result: removed };
      return { next: { ...value, projects }, changed: true, result: removed };
    },
  );
  return { removed: updated.result ?? [], error: updated.error };
}
