/**
 * Safe OS process inspection and orphan-child reaping for the resident pool
 * and `taskctl doctor` (TP-0799).
 *
 * All ownership checks fail closed: a process is only classified as an agent
 * child of Meerkat TaskPanel when either its recorded `pidStart` matches, or
 * both its live command line (matching one of the 4 resident adapter CLI
 * signatures) and working directory (or parent PID) match.
 *
 * Cross-platform using Node builtins only:
 *   - Linux: `/proc/<pid>/{stat,cmdline,cwd}` (works inside `node:22-bookworm-slim`
 *     where `procps`/`ps` is not installed).
 *   - macOS: `ps` and `lsof -a -d cwd -Fn -p <pid>`.
 *   - Windows: PowerShell `Get-CimInstance Win32_Process` (best-effort).
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

import { SESSION_STATUS } from "../foundation/board-vocabulary.mjs";
import { SESSION_TOKEN_ENV } from "../foundation/constants.mjs";
import { pidAlive, pidMatches, processStartToken } from "../foundation/daemon-state.mjs";

/** Default grace period after `SIGTERM` before escalating to `SIGKILL`. */
export const DEFAULT_REAP_TERM_GRACE_MS = 2_000;

/** Default verification wait after `SIGKILL`. */
export const DEFAULT_REAP_KILL_GRACE_MS = 2_000;

/** Max stdout buffer for macOS `ps eww -A` process-environment probes. */
const PS_ENV_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** Safe character class for generated session tokens (UUIDs / opaque IDs). */
const SAFE_SESSION_TOKEN_RE = /^[A-Za-z0-9_-]+$/;

/** Cached Linux `/proc/stat` `btime` (seconds since Unix epoch). */
let cachedLinuxBootTimeSec = null;

function readLinuxBootTimeSec(readFile = readFileSync) {
  if (readFile === readFileSync && cachedLinuxBootTimeSec !== null) {
    return cachedLinuxBootTimeSec;
  }
  try {
    const stat = String(readFile("/proc/stat", "utf8"));
    const match = /^btime\s+(\d+)\b/m.exec(stat);
    if (match === null) return null;
    const sec = Number(match[1]);
    if (!Number.isFinite(sec) || sec <= 0) return null;
    if (readFile === readFileSync) cachedLinuxBootTimeSec = sec;
    return sec;
  } catch {
    return null;
  }
}

/**
 * Derive a short, human-readable process name (executable basename) from a
 * command line or `comm` string.
 *
 * @param {unknown} command
 * @returns {string|null}
 */
export function processNameFromCommand(command) {
  if (typeof command !== "string") return null;
  const trimmed = command.trim();
  if (trimmed === "") return null;
  const firstToken = trimmed.split(/\s+/)[0]?.replace(/^["']|["']$/g, "") ?? "";
  if (firstToken === "") return null;
  const base = basename(firstToken.replace(/\\/g, "/")).trim();
  return base === "" ? null : base;
}

/**
 * Convert an OS start token (`lstart` on macOS, ISO string, or `/proc/<pid>/stat`
 * jiffies on Linux) into an ISO-8601 start timestamp when parseable.
 *
 * @param {unknown} pidStart
 * @param {{platform?: string, readFileSync?: typeof readFileSync}} [options]
 * @returns {string|null}
 */
const REAL_DATE_TOKEN_RE =
  /^(?:\d{4}-\d{2}-\d{2}|(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\b|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b)/i;

export function startTimeIsoFromToken(pidStart, options = {}) {
  if (typeof pidStart !== "string") return null;
  const trimmed = pidStart.trim();
  if (trimmed === "") return null;
  const platform = options.platform ?? process.platform;
  if (/^\d+$/.test(trimmed)) {
    if (platform !== "linux") return null;
    const ticks = Number(trimmed);
    const bootSec = readLinuxBootTimeSec(
      typeof options.readFileSync === "function" ? options.readFileSync : readFileSync,
    );
    if (bootSec === null || !Number.isFinite(ticks) || ticks < 0) return null;
    const ms = Math.round((bootSec + ticks / 100) * 1000);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (!REAL_DATE_TOKEN_RE.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const year = new Date(parsed).getUTCFullYear();
  if (year < 1970 || year > 9999) return null;
  return new Date(parsed).toISOString();
}

/**
 * Normalize a filesystem path for equality comparison across macOS `/var` ->
 * `/private/var` symlinks and trailing separators.
 *
 * @param {unknown} rawPath
 * @returns {string|null}
 */
export function normalizePathForCompare(rawPath) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") return null;
  const trimmed = rawPath.trim();
  try {
    return realpathSync(trimmed);
  } catch {
    return resolve(trimmed);
  }
}

/**
 * Whether two working-directory paths refer to the same directory.
 * Fails closed (`false`) if either path is missing.
 *
 * @param {unknown} actualCwd
 * @param {unknown} expectedCwd
 * @returns {boolean}
 */
export function cwdsMatch(actualCwd, expectedCwd) {
  const a = normalizePathForCompare(actualCwd);
  const b = normalizePathForCompare(expectedCwd);
  if (a === null || b === null) return false;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function matchesClaudeCommand(cmd) {
  return (
    (/--input-format(?:=|\s+)stream-json\b/.test(cmd) && /--output-format(?:=|\s+)stream-json\b/.test(cmd)) ||
    (/\bclaude\b/i.test(cmd) && /(?:^|\s)-p(?:\s|$)/.test(cmd) && /stream-json/.test(cmd))
  );
}

function matchesCodexCommand(cmd) {
  return /\bapp-server\b/.test(cmd) && /--listen(?:=|\s+)stdio:\/\//.test(cmd);
}

function matchesPiCommand(cmd) {
  return /--mode(?:=|\s+)rpc\b/.test(cmd) && /--approve\b/.test(cmd);
}

function matchesAntigravityCommand(cmd) {
  return /\bacp\b/.test(cmd) && /--stdio\b/.test(cmd);
}

/**
 * Whether a live process command line matches a shared multiplexed JSON-RPC
 * agent server (`codex app-server` or `agy acp`), which may legitimately stay
 * idle in `managedPids` without a corresponding active record in `projects`.
 *
 * Per-session CLIs (`claude -p`, `pi --mode rpc`) return `false`.
 *
 * @param {unknown} command
 * @returns {boolean}
 */
export function isSharedAgentServerCommand(command) {
  const cmd = typeof command === "string" ? command.trim() : "";
  if (cmd === "") return false;
  return matchesCodexCommand(cmd) || matchesAntigravityCommand(cmd);
}

/**
 * Whether a live process command line matches one of Meerkat TaskPanel's
 * resident agent CLI invocations (`claude`, `codex`, `pi`, `antigravity`).
 *
 * Matches protocol-specific argument pairs so both real binaries and fake test
 * CLIs invoked via the adapters match, while unrelated commands (`taskctl`,
 * `git`, `bash`, `node -e ...`) never match.
 *
 * @param {unknown} command
 * @param {string|null|undefined} [actorKind]
 * @returns {boolean}
 */
export function isAgentCliCommand(command, actorKind = null) {
  const cmd = typeof command === "string" ? command.trim() : "";
  if (cmd === "") return false;
  const kind = typeof actorKind === "string" && actorKind.trim() !== "" ? actorKind.trim().toLowerCase() : null;

  if (kind === "claude") return matchesClaudeCommand(cmd);
  if (kind === "codex") return matchesCodexCommand(cmd);
  if (kind === "pi") return matchesPiCommand(cmd);
  if (kind === "antigravity") return matchesAntigravityCommand(cmd);
  return (
    matchesClaudeCommand(cmd) ||
    matchesCodexCommand(cmd) ||
    matchesPiCommand(cmd) ||
    matchesAntigravityCommand(cmd)
  );
}

/**
 * Parse `/proc/<pid>/stat` into `{ ppid, pgid, pidStart }`.
 *
 * @param {string} statText
 * @returns {{ppid: number, pgid: number|null, pidStart: string|null}|null}
 */
function parseLinuxProcStat(statText) {
  const end = statText.lastIndexOf(")");
  if (end === -1) return null;
  const fields = statText.slice(end + 2).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  if (!Number.isInteger(ppid) || ppid < 0) return null;
  const rawPgid = Number(fields[2]);
  const pgid = Number.isInteger(rawPgid) && rawPgid > 0 ? rawPgid : null;
  const pidStart = typeof fields[19] === "string" && fields[19] !== "" ? fields[19] : null;
  return { ppid, pgid, pidStart };
}

/**
 * Read a process's command line, parent PID, start token, and working directory
 * from the OS (read-only). Missing/unreadable fields degrade to `null`.
 *
 * @param {number} pid
 * @param {{
 *   platform?: string,
 *   execFileSync?: typeof execFileSync,
 *   readFileSync?: typeof readFileSync,
 *   readlinkSync?: typeof readlinkSync,
 *   startToken?: (pid: number) => string|null,
 * }} [options]
 * @returns {{pid: number, ppid: number|null, pidStart: string|null, command: string|null, cwd: string|null}|null}
 */
export function readProcessInfo(pid, options = {}) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 1) return null;
  const platform = options.platform ?? process.platform;
  const execFile = typeof options.execFileSync === "function" ? options.execFileSync : execFileSync;
  const readFile = typeof options.readFileSync === "function" ? options.readFileSync : readFileSync;
  const readlink = typeof options.readlinkSync === "function" ? options.readlinkSync : readlinkSync;
  const getStartToken =
    typeof options.startToken === "function"
      ? options.startToken
      : (p) => processStartToken(p, { noCache: true });

  if (platform === "linux") {
    let ppid = null;
    let pidStart = null;
    try {
      const stat = readFile(`/proc/${numPid}/stat`, "utf8");
      const parsed = parseLinuxProcStat(stat);
      if (parsed === null) return null;
      ppid = parsed.ppid;
      pidStart = parsed.pidStart;
    } catch {
      return null;
    }
    let command = null;
    try {
      const raw = readFile(`/proc/${numPid}/cmdline`, "utf8");
      const joined = raw.replace(/\0+/g, " ").trim();
      command = joined === "" ? null : joined;
    } catch {
      // Unreadable cmdline.
    }
    let cwd = null;
    try {
      const link = readlink(`/proc/${numPid}/cwd`, "utf8");
      cwd = typeof link === "string" && link.trim() !== "" ? link.trim() : null;
    } catch {
      // Unreadable cwd.
    }
    let processName = null;
    try {
      const comm = readFile(`/proc/${numPid}/comm`, "utf8").trim();
      processName = comm === "" ? null : comm;
    } catch {
      // Unreadable comm.
    }
    if (processName === null) processName = processNameFromCommand(command);
    const startedAt = startTimeIsoFromToken(pidStart, { platform: "linux", readFileSync: readFile });
    return { pid: numPid, ppid, pidStart, command, cwd, processName, startedAt };
  }

  if (platform === "darwin") {
    let ppid = null;
    let command = null;
    try {
      const out = execFile("ps", ["-o", "ppid=,args=", "-p", String(numPid)], {
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      });
      const line = String(out ?? "").trim();
      if (line === "") return null;
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (match === null) return null;
      ppid = Number(match[1]);
      command = match[2].trim();
    } catch {
      return null;
    }
    const pidStart = getStartToken(numPid);
    let cwd = null;
    try {
      const out = execFile("lsof", ["-a", "-d", "cwd", "-Fn", "-p", String(numPid)], {
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      });
      for (const line of String(out ?? "").split(/\r?\n/)) {
        if (line.startsWith("n") && line.length > 1) {
          cwd = line.slice(1).trim();
          break;
        }
      }
    } catch {
      // lsof unavailable or process exited.
    }
    const processName = processNameFromCommand(command);
    const startedAt = startTimeIsoFromToken(pidStart, { platform: "darwin" });
    return { pid: numPid, ppid, pidStart, command, cwd, processName, startedAt };
  }

  if (platform === "win32") {
    try {
      const out = execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "ProcessId=${numPid}" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`,
        ],
        {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        },
      );
      const text = String(out ?? "").trim();
      if (text === "") return null;
      const parsed = JSON.parse(text);
      const row = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!row || typeof row !== "object") return null;
      const ppid = Number.isInteger(Number(row.ParentProcessId)) ? Number(row.ParentProcessId) : null;
      const command = typeof row.CommandLine === "string" && row.CommandLine.trim() !== "" ? row.CommandLine.trim() : null;
      return { pid: numPid, ppid, pidStart: getStartToken(numPid), command, cwd: null };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * List direct child processes whose parent PID equals `parentPid`.
 * Read-only; returns `[]` on error or unsupported platform.
 *
 * @param {number} parentPid
 * @param {{
 *   platform?: string,
 *   execFileSync?: typeof execFileSync,
 *   readdirSync?: typeof readdirSync,
 *   readFileSync?: typeof readFileSync,
 *   readlinkSync?: typeof readlinkSync,
 * }} [options]
 * @returns {Array<{pid: number, ppid: number, command: string, pidStart?: string|null, cwd?: string|null}>}
 */
export function listChildProcesses(parentPid, options = {}) {
  const targetPpid = Number(parentPid);
  if (!Number.isInteger(targetPpid) || targetPpid <= 0) return [];
  const platform = options.platform ?? process.platform;
  const execFile = typeof options.execFileSync === "function" ? options.execFileSync : execFileSync;
  const readdir = typeof options.readdirSync === "function" ? options.readdirSync : readdirSync;
  const readFile = typeof options.readFileSync === "function" ? options.readFileSync : readFileSync;
  const readlink = typeof options.readlinkSync === "function" ? options.readlinkSync : readlinkSync;

  if (platform === "linux") {
    const out = [];
    let entries;
    try {
      entries = readdir("/proc");
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (!Number.isInteger(pid) || pid <= 1 || pid === targetPpid) continue;
      let parsed;
      try {
        parsed = parseLinuxProcStat(readFile(`/proc/${pid}/stat`, "utf8"));
      } catch {
        continue;
      }
      if (parsed === null || parsed.ppid !== targetPpid) continue;
      let command = "";
      try {
        command = readFile(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
      } catch {
        // Exited mid-scan.
      }
      let cwd = null;
      try {
        const link = readlink(`/proc/${pid}/cwd`, "utf8");
        cwd = typeof link === "string" && link.trim() !== "" ? link.trim() : null;
      } catch {
        // Best-effort.
      }
      out.push({ pid, ppid: parsed.ppid, command, pidStart: parsed.pidStart, cwd });
    }
    return out;
  }

  if (platform === "darwin") {
    try {
      const out = execFile("ps", ["-eo", "pid=,ppid=,args="], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      });
      const children = [];
      for (const rawLine of String(out ?? "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line === "") continue;
        const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
        if (match === null) continue;
        const pid = Number(match[1]);
        const ppid = Number(match[2]);
        if (!Number.isInteger(pid) || pid <= 1 || ppid !== targetPpid || pid === targetPpid) continue;
        children.push({ pid, ppid, command: match[3].trim() });
      }
      return children;
    } catch {
      return [];
    }
  }

  if (platform === "win32") {
    try {
      const out = execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "ParentProcessId=${targetPpid}" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`,
        ],
        {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        },
      );
      const text = String(out ?? "").trim();
      if (text === "") return [];
      const parsed = JSON.parse(text);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      const children = [];
      for (const row of rows) {
        const pid = Number(row?.ProcessId);
        const ppid = Number(row?.ParentProcessId);
        if (!Number.isInteger(pid) || pid <= 1 || ppid !== targetPpid || pid === targetPpid) continue;
        children.push({
          pid,
          ppid,
          command: typeof row?.CommandLine === "string" ? row.CommandLine.trim() : "",
        });
      }
      return children;
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Snapshot `(pid, ppid, pgid, pidStart)` rows from the POSIX OS process table
 * in one pass (read-only). Returns `[]` on Windows or error.
 *
 * @param {{
 *   platform?: string,
 *   execFileSync?: typeof execFileSync,
 *   readdirSync?: typeof readdirSync,
 *   readFileSync?: typeof readFileSync,
 *   listProcessTable?: () => Array<{pid: number, ppid: number, pgid?: number|null, pidStart?: string|null}>,
 * }} [options]
 * @returns {Array<{pid: number, ppid: number, pgid: number|null, pidStart: string|null}>}
 */
function snapshotPosixProcessTable(options = {}) {
  if (typeof options.listProcessTable === "function") {
    try {
      const rows = options.listProcessTable() ?? [];
      return rows
        .map((row) => ({
          pid: Number(row?.pid),
          ppid: Number(row?.ppid),
          pgid: Number.isInteger(Number(row?.pgid)) && Number(row.pgid) > 0 ? Number(row.pgid) : null,
          pidStart: typeof row?.pidStart === "string" && row.pidStart !== "" ? row.pidStart : null,
          command: typeof row?.command === "string" ? row.command : null,
          processName:
            typeof row?.processName === "string" && row.processName.trim() !== ""
              ? row.processName.trim()
              : processNameFromCommand(row?.command),
          startedAt:
            typeof row?.startedAt === "string" && row.startedAt.trim() !== ""
              ? row.startedAt.trim()
              : startTimeIsoFromToken(row?.pidStart, options),
        }))
        .filter((row) => Number.isInteger(row.pid) && row.pid > 0 && Number.isInteger(row.ppid) && row.ppid >= 0);
    } catch {
      return [];
    }
  }
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return [];
  const execFile = typeof options.execFileSync === "function" ? options.execFileSync : execFileSync;
  const readdir = typeof options.readdirSync === "function" ? options.readdirSync : readdirSync;
  const readFile = typeof options.readFileSync === "function" ? options.readFileSync : readFileSync;

  if (platform === "linux") {
    const rows = [];
    let entries;
    try {
      entries = readdir("/proc");
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try {
        const parsed = parseLinuxProcStat(readFile(`/proc/${pid}/stat`, "utf8"));
        if (parsed !== null) {
          let command = null;
          let processName = null;
          if (options.includeDetails === true) {
            try {
              const raw = readFile(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
              command = raw === "" ? null : raw;
            } catch {}
            try {
              const comm = readFile(`/proc/${pid}/comm`, "utf8").trim();
              processName = comm === "" ? null : comm;
            } catch {}
            if (processName === null) processName = processNameFromCommand(command);
          }
          rows.push({
            pid,
            ppid: parsed.ppid,
            pgid: parsed.pgid,
            pidStart: parsed.pidStart,
            command,
            processName,
            startedAt:
              options.includeDetails === true
                ? startTimeIsoFromToken(parsed.pidStart, { platform: "linux", readFileSync: readFile })
                : null,
          });
        }
      } catch {
        // Exited mid-scan.
      }
    }
    return rows;
  }

  try {
    const out = execFile(
      "ps",
      options.includeDetails === true
        ? ["-eo", "pid=,ppid=,pgid=,args="]
        : ["-eo", "pid=,ppid=,pgid="],
      {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      },
    );
    const rows = [];
    for (const rawLine of String(out ?? "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "") continue;
      const match =
        options.includeDetails === true
          ? /^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line)
          : /^(\d+)\s+(\d+)\s+(\d+)$/.exec(line);
      if (match === null) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const pgid = Number(match[3]);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
      const command = options.includeDetails === true ? match[4].trim() : null;
      rows.push({
        pid,
        ppid,
        pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : null,
        pidStart: null,
        command,
        processName: processNameFromCommand(command),
        startedAt: null,
      });
    }
    return rows;
  } catch {
    return [];
  }
}

/**
 * Compute fail-closed self-protection sets (`<= 1`, `process.pid`, every
 * ancestor up to PID 1, and our own process group) from a process table.
 */
function buildSelfProtection(rows) {
  const byPid = new Map();
  for (const row of rows) {
    byPid.set(row.pid, row);
  }
  const protectedPids = new Set([0, 1, process.pid]);
  let cursor = byPid.get(process.pid);
  let hops = 0;
  while (cursor && hops < 128) {
    hops += 1;
    const parent = cursor.ppid;
    if (!Number.isInteger(parent) || parent <= 1 || protectedPids.has(parent)) break;
    protectedPids.add(parent);
    cursor = byPid.get(parent);
  }
  const selfPgid = byPid.get(process.pid)?.pgid ?? null;
  const protectedPgids = new Set([0, 1]);
  if (Number.isInteger(selfPgid) && selfPgid > 1) {
    protectedPgids.add(selfPgid);
  }
  return { protectedPids, protectedPgids, selfPgid };
}

/**
 * Recursively collect POSIX descendant processes of `rootPids` by walking
 * `ppid` edges on a single process-table snapshot (TP-0847).
 *
 * Strictly fail-closed: never returns `pid <= 1`, `process.pid`, any ancestor
 * of `process.pid`, or any root PID itself.
 *
 * @param {number[]} rootPids
 * @param {{
 *   platform?: string,
 *   execFileSync?: typeof execFileSync,
 *   readdirSync?: typeof readdirSync,
 *   readFileSync?: typeof readFileSync,
 *   listProcessTable?: () => Array<{pid: number, ppid: number, pgid?: number|null, pidStart?: string|null}>,
 *   startToken?: (pid: number) => string|null,
 *   captureStartTokens?: boolean,
 * }} [options]
 * @returns {Array<{pid: number, ppid: number, pgid: number|null, pidStart: string|null, rootPid: number}>}
 */
export function listDescendantPids(rootPids, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32" && typeof options.listProcessTable !== "function") return [];
  const rows = snapshotPosixProcessTable(options);
  if (rows.length === 0) return [];
  const { protectedPids } = buildSelfProtection(rows);

  const roots = [
    ...new Set(
      (Array.isArray(rootPids) ? rootPids : []).filter(
        (pid) => Number.isInteger(pid) && pid > 1 && !protectedPids.has(pid),
      ),
    ),
  ];
  if (roots.length === 0) return [];

  const childrenByPpid = new Map();
  for (const row of rows) {
    if (row.pid <= 1 || protectedPids.has(row.pid)) continue;
    let bucket = childrenByPpid.get(row.ppid);
    if (bucket === undefined) {
      bucket = [];
      childrenByPpid.set(row.ppid, bucket);
    }
    bucket.push(row);
  }

  const getStartToken =
    typeof options.startToken === "function"
      ? options.startToken
      : options.captureStartTokens === true
        ? (p) => processStartToken(p, { noCache: true })
        : null;

  const visited = new Set(roots);
  const descendants = [];
  for (const rootPid of roots) {
    const queue = [rootPid];
    while (queue.length > 0) {
      const current = queue.shift();
      const children = childrenByPpid.get(current);
      if (!children) continue;
      for (const child of children) {
        if (visited.has(child.pid) || protectedPids.has(child.pid)) continue;
        visited.add(child.pid);
        const token =
          child.pidStart !== null
            ? child.pidStart
            : getStartToken !== null
              ? getStartToken(child.pid)
              : null;
        descendants.push({
          pid: child.pid,
          ppid: child.ppid,
          pgid: child.pgid,
          pidStart: typeof token === "string" && token !== "" ? token : null,
          command: child.command ?? null,
          processName: child.processName ?? processNameFromCommand(child.command),
          startedAt:
            child.startedAt ??
            startTimeIsoFromToken(
              typeof token === "string" && token !== "" ? token : null,
              options,
            ),
          rootPid,
        });
        queue.push(child.pid);
      }
    }
  }
  return descendants;
}

/**
 * Extract an exact `envName=VALUE` entry from a Linux NUL-delimited
 * `/proc/<pid>/environ` payload. Fails closed (`null`) on empty/invalid values.
 *
 * @param {string|Buffer|null|undefined} rawEnviron
 * @param {string} [envName]
 * @returns {string|null}
 */
export function extractEnvValueFromNullDelimited(rawEnviron, envName = SESSION_TOKEN_ENV) {
  if (rawEnviron === null || rawEnviron === undefined) return null;
  if (typeof envName !== "string" || envName === "") return null;
  const text = Buffer.isBuffer(rawEnviron) ? rawEnviron.toString("utf8") : String(rawEnviron);
  if (text === "") return null;
  const prefix = `${envName}=`;
  let found = null;
  for (const entry of text.split("\0")) {
    if (!entry.startsWith(prefix)) continue;
    const value = entry.slice(prefix.length);
    if (value !== "" && SAFE_SESSION_TOKEN_RE.test(value)) {
      found = value;
    }
  }
  return found;
}

/**
 * Extract an exact `envName=VALUE` token from a macOS `ps eww` command+env line.
 * When multiple occurrences exist, the last occurrence wins (environment entries
 * follow argv in `ps eww` output). Fails closed (`null`) on empty/invalid values.
 *
 * @param {string|null|undefined} line
 * @param {string} [envName]
 * @returns {string|null}
 */
export function extractEnvValueFromPsLine(line, envName = SESSION_TOKEN_ENV) {
  if (typeof line !== "string" || line === "") return null;
  if (typeof envName !== "string" || envName === "") return null;
  const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\s)${escaped}=([A-Za-z0-9_-]+)(?=\\s|$)`, "g");
  let found = null;
  let match;
  while ((match = re.exec(line)) !== null) {
    if (match[1] !== "" && SAFE_SESSION_TOKEN_RE.test(match[1])) {
      found = match[1];
    }
  }
  return found;
}

/**
 * Read-only, cross-platform, fail-closed probe for POSIX processes carrying an
 * exact retired session token in their environment (TP-0850).
 *
 *   - Linux: reads `/proc/<pid>/{stat,environ}` (unreadable entries skipped).
 *   - macOS (`darwin`): runs one `ps eww -A -o pid=,ppid=,pgid=,command=` pass
 *     and captures `pidStart` only for exact matches.
 *   - Windows (`win32`) and unsupported/unreadable environments: degrades to `[]`.
 *
 * Strictly fail-closed:
 *   - Never returns `pid <= 1`, `process.pid`, any ancestor of `process.pid`,
 *     any process in our own process group (`buildSelfProtection`), or any PID
 *     in `excludePids`.
 *   - Never matches any token present in `activeTokens`.
 *   - Drops any candidate whose `pidStart` cannot be verified.
 *
 * @param {Iterable<string>} retiredTokens
 * @param {{
 *   envName?: string,
 *   activeTokens?: Iterable<string>,
 *   excludePids?: Iterable<number>,
 *   platform?: string,
 *   execFileSync?: typeof execFileSync,
 *   readdirSync?: typeof readdirSync,
 *   readFileSync?: typeof readFileSync,
 *   startToken?: (pid: number) => string|null,
 *   listProcessTable?: () => Array<{pid: number, ppid: number, pgid?: number|null, pidStart?: string|null}>,
 *   readProcessEnv?: (pid: number, envName: string) => string|null,
 * }} [options]
 * @returns {Array<{pid: number, ppid: number, pgid: number|null, pidStart: string, token: string}>}
 */
export function findProcessesByEnvTokens(retiredTokens, options = {}) {
  const platform = options.platform ?? process.platform;
  const hasInjectedSeam =
    typeof options.listProcessTable === "function" || typeof options.readProcessEnv === "function";
  if (platform !== "linux" && platform !== "darwin" && !hasInjectedSeam) return [];
  const envName =
    typeof options.envName === "string" && options.envName !== ""
      ? options.envName
      : SESSION_TOKEN_ENV;

  const activeSet = new Set();
  if (options.activeTokens) {
    for (const tok of options.activeTokens) {
      if (typeof tok === "string" && tok !== "" && SAFE_SESSION_TOKEN_RE.test(tok)) {
        activeSet.add(tok);
      }
    }
  }
  const retiredSet = new Set();
  if (retiredTokens) {
    for (const tok of retiredTokens) {
      if (
        typeof tok === "string" &&
        tok !== "" &&
        SAFE_SESSION_TOKEN_RE.test(tok) &&
        !activeSet.has(tok)
      ) {
        retiredSet.add(tok);
      }
    }
  }
  if (retiredSet.size === 0) return [];

  const excludeSet = new Set();
  if (options.excludePids) {
    for (const rawPid of options.excludePids) {
      const pid = Number(rawPid);
      if (Number.isInteger(pid) && pid > 0) excludeSet.add(pid);
    }
  }

  const execFile = typeof options.execFileSync === "function" ? options.execFileSync : execFileSync;
  const readdir = typeof options.readdirSync === "function" ? options.readdirSync : readdirSync;
  const readFile = typeof options.readFileSync === "function" ? options.readFileSync : readFileSync;
  const getStartToken =
    typeof options.startToken === "function"
      ? options.startToken
      : (p) => processStartToken(p, { noCache: true });

  const includeDetails = options.includeDetails === true;

  // Test/injected process table + custom env reader seam.
  if (typeof options.listProcessTable === "function" || typeof options.readProcessEnv === "function") {
    const rows = snapshotPosixProcessTable({
      platform,
      includeDetails,
      listProcessTable: options.listProcessTable,
      execFileSync: execFile,
      readdirSync: readdir,
      readFileSync: readFile,
    });
    if (rows.length === 0) return [];
    const { protectedPids, protectedPgids } = buildSelfProtection(rows);
    const readEnv = typeof options.readProcessEnv === "function" ? options.readProcessEnv : null;
    const matches = [];
    for (const row of rows) {
      if (row.pid <= 1 || protectedPids.has(row.pid) || excludeSet.has(row.pid)) continue;
      if (row.pgid !== null && protectedPgids.has(row.pgid)) continue;
      let token = null;
      if (readEnv !== null) {
        try {
          const raw = readEnv(row.pid, envName);
          token = typeof raw === "string" && SAFE_SESSION_TOKEN_RE.test(raw) ? raw : null;
        } catch {
          token = null;
        }
      }
      if (token === null || !retiredSet.has(token) || activeSet.has(token)) continue;
      const pidStart =
        typeof row.pidStart === "string" && row.pidStart !== ""
          ? row.pidStart
          : getStartToken(row.pid);
      if (typeof pidStart !== "string" || pidStart === "") continue;
      const base = { pid: row.pid, ppid: row.ppid, pgid: row.pgid, pidStart, token };
      if (includeDetails) {
        const command =
          typeof row.command === "string" && row.command.trim() !== ""
            ? row.command.trim().slice(0, 200)
            : null;
        matches.push({
          ...base,
          command,
          processName: row.processName ?? processNameFromCommand(command),
          startedAt: row.startedAt ?? startTimeIsoFromToken(pidStart, { platform, readFileSync: readFile }),
        });
      } else {
        matches.push(base);
      }
    }
    return matches;
  }

  if (platform === "linux") {
    const rows = snapshotPosixProcessTable({
      platform: "linux",
      includeDetails,
      readdirSync: readdir,
      readFileSync: readFile,
    });
    if (rows.length === 0) return [];
    const { protectedPids, protectedPgids } = buildSelfProtection(rows);
    const matches = [];
    for (const row of rows) {
      if (row.pid <= 1 || protectedPids.has(row.pid) || excludeSet.has(row.pid)) continue;
      if (row.pgid !== null && protectedPgids.has(row.pgid)) continue;
      if (typeof row.pidStart !== "string" || row.pidStart === "") continue;
      let rawEnviron;
      try {
        rawEnviron = readFile(`/proc/${row.pid}/environ`, "utf8");
      } catch {
        continue;
      }
      const token = extractEnvValueFromNullDelimited(rawEnviron, envName);
      if (token === null || !retiredSet.has(token) || activeSet.has(token)) continue;
      const base = { pid: row.pid, ppid: row.ppid, pgid: row.pgid, pidStart: row.pidStart, token };
      if (includeDetails) {
        matches.push({
          ...base,
          command: row.command ?? null,
          processName: row.processName ?? processNameFromCommand(row.command),
          startedAt: row.startedAt ?? startTimeIsoFromToken(row.pidStart, { platform: "linux", readFileSync: readFile }),
        });
      } else {
        matches.push(base);
      }
    }
    return matches;
  }

  if (platform === "darwin") {
    let rawOut;
    try {
      rawOut = execFile("ps", ["eww", "-A", "-o", "pid=,ppid=,pgid=,command="], {
        encoding: "utf8",
        timeout: 3_000,
        maxBuffer: PS_ENV_MAX_BUFFER_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      });
    } catch {
      return [];
    }
    const rows = [];
    for (const rawLine of String(rawOut ?? "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "") continue;
      const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (match === null) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const pgid = Number(match[3]);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
      rows.push({
        pid,
        ppid,
        pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : null,
        pidStart: null,
        commandTail: match[4],
      });
    }
    if (rows.length === 0) return [];
    const { protectedPids, protectedPgids } = buildSelfProtection(rows);
    const matches = [];
    for (const row of rows) {
      if (row.pid <= 1 || protectedPids.has(row.pid) || excludeSet.has(row.pid)) continue;
      if (row.pgid !== null && protectedPgids.has(row.pgid)) continue;
      const token = extractEnvValueFromPsLine(row.commandTail, envName);
      if (token === null || !retiredSet.has(token) || activeSet.has(token)) continue;
      const pidStart = getStartToken(row.pid);
      if (typeof pidStart !== "string" || pidStart === "") continue;
      const base = { pid: row.pid, ppid: row.ppid, pgid: row.pgid, pidStart, token };
      if (includeDetails) {
        let command = null;
        try {
          const cleanOut = execFile("ps", ["-o", "command=", "-p", String(row.pid)], {
            encoding: "utf8",
            timeout: 1_500,
            stdio: ["ignore", "pipe", "ignore"],
            env: { ...process.env, LC_ALL: "C", LANG: "C" },
          });
          const trimmed = String(cleanOut ?? "").trim();
          command = trimmed === "" ? null : trimmed.slice(0, 200);
        } catch {
          command = null;
        }
        const fallbackFirstToken =
          command === null && typeof row.commandTail === "string"
            ? row.commandTail.trim().split(/\s+/)[0] ?? ""
            : "";
        const processName =
          command !== null
            ? processNameFromCommand(command)
            : fallbackFirstToken !== "" && !fallbackFirstToken.includes("=")
              ? processNameFromCommand(fallbackFirstToken)
              : null;
        matches.push({
          ...base,
          command,
          processName,
          startedAt: startTimeIsoFromToken(pidStart, { platform: "darwin" }),
        });
      } else {
        matches.push(base);
      }
    }
    return matches;
  }

  return [];
}

/**
 * Find and fail-closed reap POSIX processes carrying any exact retired session
 * token (re-verifying `isAlive` and `pidStart` immediately before signaling).
 *
 * @param {Iterable<string>} retiredTokens
 * @param {Parameters<typeof findProcessesByEnvTokens>[1] & Parameters<typeof reapVerifiedPids>[1]} [options]
 * @returns {Promise<{matched: Array<{pid: number, ppid: number, pgid: number|null, pidStart: string, token: string}>, reaped: number[], killed: number[], survivors: number[]}>}
 */
export async function reapProcessesByEnvTokens(retiredTokens, options = {}) {
  const candidates = findProcessesByEnvTokens(retiredTokens, options);
  if (candidates.length === 0) {
    return { matched: [], reaped: [], killed: [], survivors: [] };
  }
  const isAlive = typeof options.isAlive === "function" ? options.isAlive : pidAlive;
  const getStartToken =
    typeof options.startToken === "function"
      ? options.startToken
      : (p) => processStartToken(p, { noCache: true });

  const verified = [];
  for (const candidate of candidates) {
    if (!isAlive(candidate.pid)) continue;
    const liveToken = getStartToken(candidate.pid);
    if (liveToken === null || String(liveToken) !== String(candidate.pidStart)) continue;
    verified.push(candidate);
  }
  if (verified.length === 0) {
    return { matched: [], reaped: [], killed: [], survivors: [] };
  }
  const reap = await reapVerifiedPids(
    verified.map((v) => v.pid),
    options,
  );
  return { matched: verified, ...reap };
}

/**
 * Decide whether a recorded session entry's PID can be safely reaped.
 *
 * Two authorized proofs (fail-closed):
 *   1. `pidStart` is recorded AND matches the live process's start token.
 *      (If `pidStart` is recorded and does NOT match, the PID was reused — never kill.)
 *   2. `pidStart` is absent/empty AND BOTH the live process's command line
 *      matches an agent CLI signature AND its working directory matches the
 *      recorded `cwd`/`worktree`.
 *
 * @param {object} record
 * @param {{
 *   isAlive?: (pid: number) => boolean,
 *   startToken?: (pid: number) => string|null,
 *   readProcessInfo?: typeof readProcessInfo,
 * }} [deps]
 * @returns {{eligible: boolean, pid: number|null, proof: "pidStart"|"cmdline+cwd"|null, reason: string}}
 */
export function verifyRecordReapEligibility(record, deps = {}) {
  const pid = Number(record?.pid);
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return { eligible: false, pid: null, proof: null, reason: "invalid_pid" };
  }
  const isAlive = typeof deps.isAlive === "function" ? deps.isAlive : pidAlive;
  if (!isAlive(pid)) {
    return { eligible: false, pid, proof: null, reason: "not_alive" };
  }
  const token =
    typeof record?.pidStart === "string" && record.pidStart !== "" ? record.pidStart : null;
  const getStartToken =
    typeof deps.startToken === "function"
      ? deps.startToken
      : (p) => processStartToken(p, { noCache: true });

  if (token !== null) {
    const liveToken = getStartToken(pid);
    if (liveToken !== null && String(liveToken) === token) {
      return { eligible: true, pid, proof: "pidStart", reason: "pidStart_matched" };
    }
    return { eligible: false, pid, proof: null, reason: "pidStart_mismatch" };
  }

  // Legacy record without `pidStart`: require BOTH agent CLI cmdline AND cwd match.
  const expectedCwd =
    typeof record?.cwd === "string" && record.cwd.trim() !== ""
      ? record.cwd
      : typeof record?.worktree === "string" && record.worktree.trim() !== ""
        ? record.worktree
        : null;
  if (expectedCwd === null) {
    return { eligible: false, pid, proof: null, reason: "missing_cwd" };
  }
  const inspect = typeof deps.readProcessInfo === "function" ? deps.readProcessInfo : readProcessInfo;
  const info = inspect(pid);
  if (info === null) {
    return { eligible: false, pid, proof: null, reason: "process_unreadable" };
  }
  if (!isAgentCliCommand(info.command, record?.actorKind ?? null)) {
    return { eligible: false, pid, proof: null, reason: "cmdline_mismatch" };
  }
  if (!cwdsMatch(info.cwd, expectedCwd)) {
    return { eligible: false, pid, proof: null, reason: "cwd_mismatch" };
  }
  return { eligible: true, pid, proof: "cmdline+cwd", reason: "cmdline_and_cwd_matched" };
}

/**
 * Reap a batch of verified orphan PIDs with `SIGTERM` → grace → `SIGKILL` →
 * post-SIGKILL exit verification.
 *
 * On POSIX (`platform !== "win32"`):
 *   1. Snapshots the recursive descendant tree (`ppid` graph) BEFORE signaling
 *      the parent, so grandchildren that called `setsid` / `{ detached: true }`
 *      cannot escape to PID 1 after the parent exits (TP-0847).
 *   2. Targets the process group (`-pid`, with fail-closed `pid > 1`,
 *      `pid !== process.pid`, ancestor, and self-`pgid` guards) first and falls
 *      back to single `pid` on error (e.g. `ESRCH`).
 *   3. Signals captured descendants (using `-d.pid` only when `d` is its own
 *      detached group leader outside self-`pgid`, and verifying `pidStart`
 *      before every signal) alongside their roots through `SIGTERM` → `SIGKILL`.
 * On Windows, falls back to single-PID termination.
 *
 * @param {number[]} pids
 * @param {{
 *   platform?: string,
 *   termGraceMs?: number,
 *   killGraceMs?: number,
 *   isAlive?: (pid: number) => boolean,
 *   isGroupAlive?: (pid: number) => boolean,
 *   startToken?: (pid: number) => string|null,
 *   listProcessTable?: () => Array<{pid: number, ppid: number, pgid?: number|null, pidStart?: string|null}>,
 *   kill?: (pid: number, signal: string) => void,
 * }} [options]
 * @returns {Promise<{reaped: number[], killed: number[], survivors: number[]}>}
 */
export async function reapVerifiedPids(pids, options = {}) {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid))];
  if (unique.length === 0) return { reaped: [], killed: [], survivors: [] };

  const platform = options.platform ?? process.platform;
  const useProcessGroup = platform !== "win32";
  const hasInjectedIsAlive = typeof options.isAlive === "function";
  const hasInjectedKill = typeof options.kill === "function";
  const hasInjectedTable = typeof options.listProcessTable === "function";
  const isAlive = hasInjectedIsAlive ? options.isAlive : pidAlive;
  const getStartToken =
    typeof options.startToken === "function"
      ? options.startToken
      : !hasInjectedIsAlive && !hasInjectedKill
        ? (p) => processStartToken(p, { noCache: true })
        : null;
  const isGroupAlive =
    typeof options.isGroupAlive === "function"
      ? options.isGroupAlive
      : useProcessGroup && !hasInjectedIsAlive && !hasInjectedKill
        ? (pid) => {
            if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
            try {
              process.kill(-pid, 0);
              return true;
            } catch (err) {
              return err?.code === "EPERM";
            }
          }
        : () => false;
  const sendKill = hasInjectedKill ? options.kill : (pid, sig) => process.kill(pid, sig);
  const termGraceMs =
    Number.isFinite(Number(options.termGraceMs)) && Number(options.termGraceMs) >= 0
      ? Number(options.termGraceMs)
      : DEFAULT_REAP_TERM_GRACE_MS;
  const killGraceMs =
    Number.isFinite(Number(options.killGraceMs)) && Number(options.killGraceMs) >= 0
      ? Number(options.killGraceMs)
      : DEFAULT_REAP_KILL_GRACE_MS;

  // TP-0847: snapshot POSIX descendants BEFORE signaling roots so `setsid` /
  // `detached: true` grandchildren are captured before parent exit reparents them.
  let protectedPids = new Set([0, 1, process.pid]);
  let protectedPgids = new Set([0, 1]);
  const descendantsByRoot = new Map();
  const rejectedDescendantPids = new Set();
  const captureDescendants = (rootsToScan = unique) => {
    if (!useProcessGroup || (!hasInjectedTable && (hasInjectedIsAlive || hasInjectedKill))) return;
    if (!Array.isArray(rootsToScan) || rootsToScan.length === 0) return;
    const tableRows = snapshotPosixProcessTable({
      platform,
      listProcessTable: options.listProcessTable,
    });
    const protection = buildSelfProtection(tableRows);
    protectedPids = protection.protectedPids;
    protectedPgids = protection.protectedPgids;
    const captured = listDescendantPids(rootsToScan, {
      platform,
      listProcessTable: () => tableRows,
      startToken: getStartToken ?? undefined,
      captureStartTokens: !hasInjectedIsAlive && !hasInjectedKill,
    });
    for (const desc of captured) {
      if (protectedPids.has(desc.pid) || rejectedDescendantPids.has(desc.pid)) continue;
      // TP-0847 R2 (fail-closed): when an active start-token provider is in use
      // and could not capture `pidStart` (e.g. short-lived descendant exited or
      // `ps` failed between snapshot and token lookup), drop it immediately so
      // a subsequently reused PID can never be signaled.
      if (getStartToken !== null && (typeof desc.pidStart !== "string" || desc.pidStart === "")) {
        rejectedDescendantPids.add(desc.pid);
        continue;
      }
      const useOwnGroup =
        Number.isInteger(desc.pgid) &&
        desc.pgid === desc.pid &&
        desc.pgid > 1 &&
        !protectedPgids.has(desc.pgid);
      const entry = {
        pid: desc.pid,
        pgid: desc.pgid,
        pidStart: desc.pidStart,
        useOwnGroup,
      };
      let bucket = descendantsByRoot.get(desc.rootPid);
      if (bucket === undefined) {
        bucket = [];
        descendantsByRoot.set(desc.rootPid, bucket);
      }
      if (!bucket.some((existing) => existing.pid === entry.pid)) {
        bucket.push(entry);
      }
    }
  };
  captureDescendants(unique);

  const isDescendantTokenValid = (desc) => {
    if (getStartToken === null) return true;
    if (typeof desc.pidStart !== "string" || desc.pidStart === "") return false;
    const liveToken = getStartToken(desc.pid);
    return liveToken !== null && String(liveToken) === String(desc.pidStart);
  };

  const isDescendantAlive = (desc) => {
    if (protectedPids.has(desc.pid)) return false;
    if (getStartToken !== null && (typeof desc.pidStart !== "string" || desc.pidStart === "")) {
      return false;
    }
    if (isAlive(desc.pid)) {
      return isDescendantTokenValid(desc);
    }
    return desc.useOwnGroup && isGroupAlive(desc.pid);
  };

  const isTargetAlive = (pid) =>
    isAlive(pid) ||
    (useProcessGroup && !protectedPgids.has(pid) && isGroupAlive(pid)) ||
    (descendantsByRoot.get(pid) ?? []).some(isDescendantAlive);

  const signalTarget = (pid, sig) => {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || protectedPids.has(pid)) return;
    if (useProcessGroup && !protectedPgids.has(pid)) {
      try {
        sendKill(-pid, sig);
        return;
      } catch {
        // Group gone or target is not a process-group leader — fall back to single pid.
      }
    }
    try {
      sendKill(pid, sig);
    } catch {
      // Already gone.
    }
  };

  const signalDescendant = (desc, sig) => {
    if (!Number.isInteger(desc.pid) || desc.pid <= 1 || desc.pid === process.pid || protectedPids.has(desc.pid)) {
      return;
    }
    if (!isDescendantAlive(desc)) return;
    if (desc.useOwnGroup && !protectedPgids.has(desc.pid)) {
      try {
        sendKill(-desc.pid, sig);
        return;
      } catch {
        // Group gone — fall back to single pid below if still owned.
      }
    }
    if (!isAlive(desc.pid) || !isDescendantTokenValid(desc)) return;
    try {
      sendKill(desc.pid, sig);
    } catch {
      // Already gone.
    }
  };

  const signalTree = (rootPid, sig) => {
    signalTarget(rootPid, sig);
    for (const desc of descendantsByRoot.get(rootPid) ?? []) {
      signalDescendant(desc, sig);
    }
  };

  for (const pid of unique) {
    signalTree(pid, "SIGTERM");
  }

  const waitUntilAllGone = async (list, budgetMs) => {
    const deadline = Date.now() + budgetMs;
    while (list.some((pid) => isTargetAlive(pid)) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 20));
    }
  };

  await waitUntilAllGone(unique, termGraceMs);

  // Re-snapshot once before SIGKILL for roots that are STILL alive so any
  // grandchild spawned during the SIGTERM grace window is also reaped (TP-0854).
  const liveRoots = unique.filter((pid) => isAlive(pid));
  if (liveRoots.length > 0) {
    captureDescendants(liveRoots);
  }

  const needKill = unique.filter((pid) => isTargetAlive(pid));
  for (const pid of needKill) {
    signalTree(pid, "SIGKILL");
  }

  if (needKill.length > 0 && killGraceMs > 0) {
    await waitUntilAllGone(needKill, killGraceMs);
  }

  const survivors = unique.filter((pid) => isTargetAlive(pid));
  const survivorSet = new Set(survivors);
  const reaped = unique.filter((pid) => !survivorSet.has(pid));
  const killed = needKill.filter((pid) => !survivorSet.has(pid));
  return { reaped, killed, survivors };
}

/**
 * Read-only detection of leaked session records and untracked orphaned agent
 * child processes for `doctor` and `status` (TP-0799).
 *
 * @param {{
 *   projects?: Record<string, object>|null,
 *   managedPids?: number[]|null,
 *   poolPid?: number|null,
 *   poolLive?: boolean,
 *   isAlive?: (pid: number) => boolean,
 *   startToken?: (pid: number) => string|null,
 *   listChildren?: (parentPid: number) => Array<{pid: number, ppid: number, command: string}>,
 *   nowMs?: number,
 * }} [input]
 * @returns {{total: number, leaked: object[], untracked: object[]}}
 */
export function detectOrphanedChildren(input = {}) {
  const projects = input.projects && typeof input.projects === "object" ? input.projects : {};
  const alive = typeof input.isAlive === "function" ? input.isAlive : pidAlive;
  const getToken =
    typeof input.startToken === "function"
      ? input.startToken
      : (pid) => processStartToken(pid, { noCache: true });
  const listChildren =
    typeof input.listChildren === "function" ? input.listChildren : listChildProcesses;
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();

  const leaked = [];
  const leakedPids = new Set();
  const activeTrackedPids = new Set();
  const runningSessionPids = new Set();
  const projectByPid = new Map();
  let derivedRunningSessions = 0;

  for (const [key, record] of Object.entries(projects)) {
    if (!record || typeof record !== "object") continue;
    const rawPid = Number(record.pid);
    const pid = Number.isInteger(rawPid) && rawPid > 1 ? rawPid : null;
    const pidStart =
      typeof record.pidStart === "string" && record.pidStart !== "" ? record.pidStart : null;
    const isLeakedFlag = record.leaked === true;
    const isClosedButAlive =
      !isLeakedFlag &&
      record.closedAt != null &&
      pid !== null &&
      pid !== process.pid &&
      pidMatches(pid, pidStart, { isAlive: alive, startToken: getToken });

    if (isLeakedFlag || isClosedButAlive) {
      const stillAlive =
        pid !== null &&
        pid !== process.pid &&
        pidMatches(pid, pidStart, { isAlive: alive, startToken: getToken });
      const since = record.leakedAt ?? record.closedAt ?? null;
      const at = since === null ? Number.NaN : Date.parse(String(since));
      leaked.push({
        key,
        kind: isLeakedFlag ? "leaked" : "closed_but_alive",
        pid,
        pid_start: pidStart,
        actor_kind: typeof record.actorKind === "string" ? record.actorKind : null,
        cwd: typeof record.cwd === "string" ? record.cwd : null,
        card: typeof record.card === "string" ? record.card : null,
        alive: stillAlive,
        since,
        age_ms: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
        error: typeof record.lastCloseError === "string" ? record.lastCloseError : null,
      });
      if (pid !== null) leakedPids.add(pid);
    } else if (pid !== null) {
      activeTrackedPids.add(pid);
      const isRunning = record.closedAt == null && record.status === SESSION_STATUS.RUNNING;
      const existing = projectByPid.get(pid);
      if (existing === undefined || (isRunning && existing.status !== SESSION_STATUS.RUNNING)) {
        projectByPid.set(pid, {
          key,
          status: typeof record.status === "string" ? record.status : null,
        });
      }
      if (isRunning) {
        derivedRunningSessions += 1;
        runningSessionPids.add(pid);
      }
    }
  }

  const untracked = [];
  const liveAgentChildren = [];
  let liveChildren = 0;
  const poolPid = Number(input.poolPid);
  // TP-0843: `managedPids` may only exempt shared multiplexed JSON-RPC servers
  // (`codex app-server` / `agy acp`); it must never hide detached per-session
  // children (`claude -p` / `pi --mode rpc`) that lack an active `projects` entry.
  const sharedManagedPids = new Set();
  if (Array.isArray(input.managedPids)) {
    for (const raw of input.managedPids) {
      const pid = Number(raw);
      if (Number.isInteger(pid) && pid > 1 && pid !== poolPid && !leakedPids.has(pid)) {
        sharedManagedPids.add(pid);
      }
    }
  }
  if (input.poolLive === true && Number.isInteger(poolPid) && poolPid > 0) {
    let children = [];
    try {
      children = listChildren(poolPid) ?? [];
    } catch {
      children = [];
    }
    for (const child of children) {
      const pid = Number(child?.pid);
      const ppid = Number(child?.ppid);
      if (!Number.isInteger(pid) || pid <= 1 || pid === poolPid) continue;
      if (ppid !== poolPid) continue;
      if (!isAgentCliCommand(child?.command)) continue;
      liveChildren += 1;
      const command = String(child.command ?? "").slice(0, 200);
      const trackedByProject = activeTrackedPids.has(pid);
      const trackedSharedServer =
        sharedManagedPids.has(pid) && isSharedAgentServerCommand(child?.command);
      const tracked = trackedByProject || trackedSharedServer;
      if (!tracked && !leakedPids.has(pid)) {
        const token =
          typeof child?.pidStart === "string" && child.pidStart !== ""
            ? child.pidStart
            : null;
        untracked.push({
          kind: "untracked",
          pid,
          ppid,
          command,
          process_name:
            typeof child?.processName === "string" && child.processName.trim() !== ""
              ? child.processName.trim()
              : processNameFromCommand(command),
          started_at:
            typeof child?.startedAt === "string" && child.startedAt.trim() !== ""
              ? child.startedAt.trim()
              : startTimeIsoFromToken(token),
        });
      }
      liveAgentChildren.push({
        pid,
        ppid,
        command,
        tracked,
        running: runningSessionPids.has(pid),
        project: projectByPid.get(pid) ?? null,
      });
    }
  }

  // TP-0854 — cover non-claude orphaned descendants (e.g. `docker buildx`,
  // `pytest`, subshells) via two fail-closed ownership proofs:
  //   1. recursive `ppid` descendants of alive leaked or untracked agent PIDs;
  //   2. live processes carrying a retired `MEERKAT_SESSION_TOKEN` (excluding
  //      any currently active session token).
  const descendants = [];
  const seenDescendantPids = new Set([
    ...leakedPids,
    ...untracked.map((item) => item.pid),
    ...activeTrackedPids,
  ]);
  const inspectProcInfo =
    typeof input.readProcessInfo === "function" ? input.readProcessInfo : null;
  const enrichDescendantMeta = (item) => {
    const pid = item.pid;
    let command =
      typeof item.command === "string" && item.command.trim() !== ""
        ? item.command.trim().slice(0, 200)
        : null;
    let processName =
      typeof item.processName === "string" && item.processName.trim() !== ""
        ? item.processName.trim()
        : processNameFromCommand(command);
    let pidStart =
      typeof item.pidStart === "string" && item.pidStart !== "" ? item.pidStart : null;
    let startedAt =
      typeof item.startedAt === "string" && item.startedAt.trim() !== ""
        ? item.startedAt.trim()
        : startTimeIsoFromToken(pidStart);
    if ((command === null || processName === null || startedAt === null) && inspectProcInfo !== null) {
      try {
        const info = inspectProcInfo(pid);
        if (info !== null && typeof info === "object") {
          if (command === null && typeof info.command === "string" && info.command.trim() !== "") {
            command = info.command.trim().slice(0, 200);
          }
          if (processName === null) {
            processName =
              typeof info.processName === "string" && info.processName.trim() !== ""
                ? info.processName.trim()
                : processNameFromCommand(command);
          }
          if (pidStart === null && typeof info.pidStart === "string" && info.pidStart !== "") {
            pidStart = info.pidStart;
          }
          if (startedAt === null) {
            startedAt =
              typeof info.startedAt === "string" && info.startedAt.trim() !== ""
                ? info.startedAt.trim()
                : startTimeIsoFromToken(pidStart);
          }
        }
      } catch {
        // Best-effort metadata enrichment.
      }
    }
    if (startedAt === null && pidStart === null && typeof input.startToken === "function") {
      try {
        const tok = getToken(pid);
        if (typeof tok === "string" && tok !== "") {
          pidStart = tok;
          startedAt = startTimeIsoFromToken(tok);
        }
      } catch {}
    }
    if (processName === null) processName = processNameFromCommand(command);
    return { command, processName, pidStart, startedAt };
  };

  const orphanRootInfo = new Map();
  for (const item of leaked) {
    if (item.alive === true && Number.isInteger(item.pid) && item.pid > 1) {
      orphanRootInfo.set(item.pid, { ownerKey: item.key ?? null, card: item.card ?? null });
    }
  }
  for (const item of untracked) {
    if (Number.isInteger(item.pid) && item.pid > 1 && !orphanRootInfo.has(item.pid)) {
      orphanRootInfo.set(item.pid, { ownerKey: null, card: null });
    }
  }
  const hasProcessTableSeam = typeof input.listProcessTable === "function";
  if (orphanRootInfo.size > 0 && (hasProcessTableSeam || process.platform !== "win32")) {
    const tableRows = snapshotPosixProcessTable({
      includeDetails: true,
      listProcessTable: input.listProcessTable,
    });
    if (tableRows.length > 0) {
      const treeDescendants = listDescendantPids([...orphanRootInfo.keys()], {
        listProcessTable: () => tableRows,
        startToken: typeof input.startToken === "function" ? getToken : undefined,
        captureStartTokens: !hasProcessTableSeam,
      });
      for (const desc of treeDescendants) {
        if (seenDescendantPids.has(desc.pid)) continue;
        seenDescendantPids.add(desc.pid);
        const owner = orphanRootInfo.get(desc.rootPid) ?? { ownerKey: null, card: null };
        const meta = enrichDescendantMeta(desc);
        descendants.push({
          kind: "descendant",
          pid: desc.pid,
          ppid: desc.ppid,
          pgid: desc.pgid ?? null,
          root_pid: desc.rootPid,
          proof: "ppid_tree",
          owner_key: owner.ownerKey,
          card: owner.card,
          process_name: meta.processName,
          started_at: meta.startedAt,
          pid_start: meta.pidStart,
          command: meta.command,
        });
      }
    }
  }

  const retiredEntries = Array.isArray(input.retiredTokens) ? input.retiredTokens : [];
  if (retiredEntries.length > 0) {
    const metaByToken = new Map();
    const tokenList = [];
    for (const entry of retiredEntries) {
      const tok =
        typeof entry === "string"
          ? entry.trim()
          : typeof entry?.token === "string"
            ? entry.token.trim()
            : "";
      if (tok === "" || metaByToken.has(tok)) continue;
      tokenList.push(tok);
      metaByToken.set(tok, typeof entry === "object" && entry !== null ? entry : {});
    }
    if (tokenList.length > 0) {
      const findByTokens =
        typeof input.findEnvTokenProcesses === "function"
          ? input.findEnvTokenProcesses
          : findProcessesByEnvTokens;
      let matched = [];
      try {
        matched =
          findByTokens(tokenList, {
            includeDetails: true,
            activeTokens: input.activeTokens ?? [],
            excludePids: seenDescendantPids,
            startToken: typeof input.startToken === "function" ? getToken : undefined,
            ...(typeof input.readProcessEnv === "function"
              ? { listProcessTable: input.listProcessTable, readProcessEnv: input.readProcessEnv }
              : {}),
          }) ?? [];
      } catch {
        matched = [];
      }
      for (const proc of matched) {
        const pid = Number(proc?.pid);
        if (!Number.isInteger(pid) || pid <= 1 || seenDescendantPids.has(pid)) continue;
        seenDescendantPids.add(pid);
        const owner = metaByToken.get(proc.token) ?? {};
        const meta = enrichDescendantMeta(proc);
        descendants.push({
          kind: "descendant",
          pid,
          ppid: Number.isInteger(Number(proc?.ppid)) ? Number(proc.ppid) : null,
          pgid: Number.isInteger(Number(proc?.pgid)) ? Number(proc.pgid) : null,
          root_pid: Number.isInteger(Number(owner?.pid)) ? Number(owner.pid) : null,
          proof: "session_token",
          owner_key: typeof owner?.key === "string" ? owner.key : null,
          card: typeof owner?.card === "string" ? owner.card : null,
          process_name: meta.processName,
          started_at: meta.startedAt,
          pid_start: meta.pidStart,
          command: meta.command,
        });
      }
    }
  }

  const runningSessions =
    Number.isInteger(input.runningSessions) && input.runningSessions >= 0
      ? input.runningSessions
      : derivedRunningSessions;
  const excessChildren =
    input.poolLive === true ? Math.max(0, liveChildren - runningSessions) : 0;
  const excess =
    excessChildren > 0
      ? liveAgentChildren
          .filter((child) => !child.running)
          .map((child) => ({
            kind: "excess",
            pid: child.pid,
            ppid: child.ppid,
            command: child.command,
            key: child.project?.key ?? null,
            status: child.project?.status ?? null,
            tracked: child.tracked,
          }))
      : [];
  const total = leaked.length + untracked.length + descendants.length;

  return {
    total,
    leaked,
    untracked,
    descendants,
    excess,
    live_children: liveChildren,
    running_sessions: runningSessions,
    excess_children: excessChildren,
    leaked_processes: Math.max(total, excessChildren),
  };
}
