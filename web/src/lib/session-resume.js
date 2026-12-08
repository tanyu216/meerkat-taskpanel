/**
 * The resume command the drawer offers for an agent session row.
 *
 * The board cannot resume a conversation — the runtime owns it — which is why
 * the prototype's Resume *button* was withdrawn (`i18n/catalogue.mjs`). What a
 * human actually needs from the drawer is the opposite: the exact command to
 * paste into their own terminal. That is a string, not a transport.
 *
 * It is built only from the row's own `meta`, never from the row's
 * `session_id`: that value is deterministic over `(task, owner, seg)` (the
 * board's key, stable across rounds) and no runtime resumes from it. The loop
 * publishes the runtime's own conversation id as `meta.native_session_id`
 * together with `meta.cwd`, so the copied command lands in the conversation's
 * directory.
 *
 * The id is restricted to the character set runtime ids actually use. `meta`
 * is opaque, host-written text that a person will paste into a shell, so
 * anything that could carry shell syntax yields no command at all rather than
 * a command that does something else.
 */

/** Each runtime's resume spelling, verified against the CLI's own help. */
export const RESUME_COMMANDS = Object.freeze({
  claude: "claude --resume",
  codex: "codex resume",
  pi: "pi --session-id",
  antigravity: "agy --resume",
});

/** The `meta` key the loop writes; `board-session.mjs` owns the name. */
const NATIVE_SESSION_ID = "native_session_id";
/** The directory the conversation runs in. */
const SESSION_CWD = "cwd";

/** A runtime id: UUIDs, pi ids and codex names stay inside this set. */
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
/** A path that needs no quoting. */
const SAFE_PATH = /^[A-Za-z0-9._/:@%+-]+$/;

/**
 * Is this owner kind one this module knows how to resume?
 *
 * @param {unknown} kind
 * @returns {boolean}
 */
export function canResume(kind) {
  return Object.hasOwn(RESUME_COMMANDS, String(kind ?? "").trim().toLowerCase());
}

/**
 * Wrap a path for `/bin/sh` only when it needs it.
 *
 * @param {string} path
 * @returns {string}
 */
function quotePath(path) {
  if (SAFE_PATH.test(path)) return path;
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * The copyable resume command for one session row, or `""` when the row
 * records no usable runtime id.
 *
 * @param {{owner_kind?: string, meta?: object}} session a wire session row
 * @returns {string}
 */
export function resumeCommand(session) {
  const kind = String(session?.owner_kind ?? "").trim().toLowerCase();
  if (!canResume(kind)) return "";
  const meta = session?.meta !== null && typeof session?.meta === "object" ? session.meta : {};
  const id = String(meta[NATIVE_SESSION_ID] ?? "").trim();
  if (!SAFE_ID.test(id)) return "";
  const command = `${RESUME_COMMANDS[kind]} ${id}`;
  const cwd = String(meta[SESSION_CWD] ?? "").trim();
  return cwd === "" ? command : `cd ${quotePath(cwd)} && ${command}`;
}
