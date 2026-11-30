/**
 * The workspace a session row runs in (TP-0500): its directory and the lane
 * branch checked out there.
 *
 * Both values are the loop's own host observations, written into the row's
 * opaque `meta` when the session is registered — `meta.cwd` and `meta.branch`
 * (`src/orchestrator/board-session.mjs` owns the names). The drawer reads them
 * and nothing else: the browser never runs git and never touches the local
 * filesystem, and the board never interprets the keys.
 *
 * A row carries only what was observed. A session with no `meta.branch` (a
 * hand-started session, or a row written before the loop recorded the branch)
 * yields a `null` branch, and the caller renders no branch line — never a
 * placeholder.
 */

/** The recorded directory, beside the resume command's `cwd`. */
const SESSION_CWD = "cwd";
/** The lane branch the directory is checked out on. */
const SESSION_BRANCH = "branch";

/** A trimmed non-empty string, or `""`. `meta` is untrusted host-written text. */
function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The workspace fields one session row records.
 *
 * @param {{meta?: object}|null|undefined} session a wire session row
 * @returns {{cwd: string, branch: string}|null} `null` when the row records
 *   neither — the caller then renders no workspace block at all.
 */
export function sessionWorkspace(session) {
  const meta = session?.meta !== null && typeof session?.meta === "object" ? session.meta : {};
  const cwd = text(meta[SESSION_CWD]);
  const branch = text(meta[SESSION_BRANCH]);
  if (cwd === "" && branch === "") return null;
  return { cwd, branch };
}
