/**
 * Shared stall projection for cards, list rows, the filters bar and the detail
 * drawer (TP-0823).
 *
 * Pure: no Vue, no DOM, no fetch. One derivation for short labels, duration,
 * hover tooltips, human-vs-auto classification, localized action guidance and
 * copyable git inspection commands, so every board surface speaks one voice.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const SAFE_SHELL_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** @param {unknown} value */
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** @param {object|null|undefined} task */
export function isStalled(task) {
  return nonEmptyString(task?.stall?.reason) !== null;
}

/** @param {object|null|undefined} stall */
export function stallHoldCode(stall) {
  return nonEmptyString(stall?.hold_code);
}

/** @param {object|null|undefined} stall */
export function stallProjectDir(stall) {
  return nonEmptyString(stall?.project_dir);
}

/** @param {object|null|undefined} stall */
export function stallCount(stall) {
  if (stall?.count === null || stall?.count === undefined || stall?.count === "") return null;
  const n = Number(stall.count);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** @param {object|null|undefined} stall */
export function stallPathsOf(stall) {
  return Array.isArray(stall?.paths) ? stall.paths.map(String) : [];
}

/**
 * Does this stall need a human to intervene, as opposed to the loop
 * self-healing (e.g. a merge conflict with an active resolution card)?
 *
 * @param {object|null|undefined} stall
 * @returns {boolean}
 */
export function stallNeedsHuman(stall) {
  if (!stall || nonEmptyString(stall.reason) === null) return false;
  if (typeof stall.needs_human === "boolean") return stall.needs_human;
  if (stall.reason === "landing_hold" && stallHoldCode(stall) === "WORKSPACE_MERGE_CONFLICT") {
    return false;
  }
  if (stall.reason === "dependency_stall") return false;
  return true;
}

/**
 * Compact translated reason label for card/list badges and drawer heading.
 *
 * @param {object|null|undefined} stall
 * @param {(key: string, ...args: unknown[]) => string} t
 * @returns {string}
 */
export function stallShortReasonText(stall, t) {
  const reason = nonEmptyString(stall?.reason);
  if (reason === null) return "";
  if (reason === "landing_hold") {
    const code = stallHoldCode(stall);
    if (code === "WORKSPACE_MERGE_CONFLICT") return t("drawer.stall.short.landing_conflict");
    if (code === "WORKSPACE_UNLANDED") return t("drawer.stall.short.landing_unlanded");
    return t("drawer.stall.reason.landing_hold");
  }
  const key = `drawer.stall.reason.${reason}`;
  const text = t(key);
  return text === key ? reason : text;
}

/**
 * Compact elapsed duration from `stall.since` to `now`, or `""` when absent.
 *
 * @param {string|null|undefined} since
 * @param {(key: string, ...args: unknown[]) => string} t
 * @param {number} [now]
 * @returns {string}
 */
export function stallDurationText(since, t, now = Date.now()) {
  if (typeof since !== "string" || since.trim() === "") return "";
  const then = Date.parse(since);
  if (!Number.isFinite(then)) return "";
  const delta = Math.max(0, now - then);
  if (delta < MINUTE_MS) return t("drawer.stall.duration.ltMinute");
  if (delta < HOUR_MS) return t("drawer.stall.duration.minutes", Math.max(1, Math.round(delta / MINUTE_MS)));
  if (delta < DAY_MS) return t("drawer.stall.duration.hours", Math.max(1, Math.round(delta / HOUR_MS)));
  return t("drawer.stall.duration.days", Math.max(1, Math.round(delta / DAY_MS)));
}

/**
 * Hover tooltip for card and list stall badges: short reason, human-vs-auto
 * state, elapsed duration, affected file count and retry count.
 *
 * @param {object|null|undefined} stall
 * @param {(key: string, ...args: unknown[]) => string} t
 * @param {number} [now]
 * @returns {string}
 */
export function stallTooltipText(stall, t, now = Date.now()) {
  if (!stall || nonEmptyString(stall.reason) === null) return "";
  const parts = [
    stallShortReasonText(stall, t),
    stallNeedsHuman(stall) ? t("drawer.stall.kind.human") : t("drawer.stall.kind.auto"),
  ];
  const duration = stallDurationText(stall.since, t, now);
  if (duration !== "") parts.push(t("drawer.stall.sinceDuration", duration));
  const paths = stallPathsOf(stall);
  if (paths.length === 1) parts.push(t("drawer.stall.files.one"));
  else if (paths.length > 1) parts.push(t("drawer.stall.files.many", paths.length));
  const count = stallCount(stall);
  if (count !== null) parts.push(t("drawer.stall.retries", count));
  return parts.join(" · ");
}

/**
 * Localized actionable guidance for the detail drawer's `.td-stall` banner.
 * Falls back to `stall.next_action` for any unrecognized future reason.
 *
 * @param {object|null|undefined} stall
 * @param {(key: string, ...args: unknown[]) => string} t
 * @returns {string}
 */
export function stallGuidanceText(stall, t) {
  const reason = nonEmptyString(stall?.reason);
  if (reason === null) return "";
  if (reason === "landing_hold") {
    const code = stallHoldCode(stall);
    if (code === "WORKSPACE_MERGE_CONFLICT") {
      return stallNeedsHuman(stall)
        ? t("drawer.stall.guide.landing_conflict_manual")
        : t("drawer.stall.guide.landing_conflict_auto");
    }
    if (code === "WORKSPACE_UNLANDED") {
      return t("drawer.stall.guide.landing_unlanded");
    }
    return t("drawer.stall.guide.landing_busy");
  }
  if (reason === "dependency_stall") {
    const specific = nonEmptyString(stall?.next_action);
    if (specific !== null) return specific;
  }
  const key = `drawer.stall.guide.${reason}`;
  const localized = t(key);
  if (localized !== key) return localized;
  return nonEmptyString(stall?.next_action) ?? "";
}

/** POSIX-safe shell quoting for paths containing spaces or metacharacters. */
export function shellQuotePath(path) {
  if (SAFE_SHELL_TOKEN.test(path)) return path;
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * Copyable inspection command for a landing hold with a known target repo,
 * or `""` when no `project_dir` is recorded.
 *
 * @param {object|null|undefined} stall
 * @returns {string}
 */
export function stallInspectCommand(stall) {
  const dir = stallProjectDir(stall);
  if (dir === null) return "";
  return `cd ${shellQuotePath(dir)} && git status`;
}
