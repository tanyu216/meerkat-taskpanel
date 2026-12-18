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
import { resolve } from "node:path";

import { SESSION_STATUS } from "../foundation/board-vocabulary.mjs";
import { pidAlive, pidMatches, processStartToken } from "../foundation/daemon-state.mjs";

/** Default grace period after `SIGTERM` before escalating to `SIGKILL`. */
export const DEFAULT_REAP_TERM_GRACE_MS = 2_000;

/** Default verification wait after `SIGKILL`. */
export const DEFAULT_REAP_KILL_GRACE_MS = 2_000;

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

  const matchesClaude = () =>
    (/--input-format(?:=|\s+)stream-json\b/.test(cmd) && /--output-format(?:=|\s+)stream-json\b/.test(cmd)) ||
    (/\bclaude\b/i.test(cmd) && /(?:^|\s)-p(?:\s|$)/.test(cmd) && /stream-json/.test(cmd));
  const matchesCodex = () =>
    /\bapp-server\b/.test(cmd) && /--listen(?:=|\s+)stdio:\/\//.test(cmd);
  const matchesPi = () =>
    /--mode(?:=|\s+)rpc\b/.test(cmd) && /--approve\b/.test(cmd);
  const matchesAntigravity = () =>
    /\bacp\b/.test(cmd) && /--stdio\b/.test(cmd);

  if (kind === "claude") return matchesClaude();
  if (kind === "codex") return matchesCodex();
  if (kind === "pi") return matchesPi();
  if (kind === "antigravity") return matchesAntigravity();
  return matchesClaude() || matchesCodex() || matchesPi() || matchesAntigravity();
}

/**
 * Parse `/proc/<pid>/stat` into `{ ppid, pidStart }`.
 *
 * @param {string} statText
 * @returns {{ppid: number, pidStart: string|null}|null}
 */
function parseLinuxProcStat(statText) {
  const end = statText.lastIndexOf(")");
  if (end === -1) return null;
  const fields = statText.slice(end + 2).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  if (!Number.isInteger(ppid) || ppid < 0) return null;
  const pidStart = typeof fields[19] === "string" && fields[19] !== "" ? fields[19] : null;
  return { ppid, pidStart };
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
    return { pid: numPid, ppid, pidStart, command, cwd };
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
    return { pid: numPid, ppid, pidStart, command, cwd };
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
 * @param {number[]} pids
 * @param {{
 *   termGraceMs?: number,
 *   killGraceMs?: number,
 *   isAlive?: (pid: number) => boolean,
 *   kill?: (pid: number, signal: string) => void,
 * }} [options]
 * @returns {Promise<{reaped: number[], killed: number[], survivors: number[]}>}
 */
export async function reapVerifiedPids(pids, options = {}) {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid))];
  if (unique.length === 0) return { reaped: [], killed: [], survivors: [] };

  const isAlive = typeof options.isAlive === "function" ? options.isAlive : pidAlive;
  const sendKill = typeof options.kill === "function" ? options.kill : (pid, sig) => process.kill(pid, sig);
  const termGraceMs =
    Number.isFinite(Number(options.termGraceMs)) && Number(options.termGraceMs) >= 0
      ? Number(options.termGraceMs)
      : DEFAULT_REAP_TERM_GRACE_MS;
  const killGraceMs =
    Number.isFinite(Number(options.killGraceMs)) && Number(options.killGraceMs) >= 0
      ? Number(options.killGraceMs)
      : DEFAULT_REAP_KILL_GRACE_MS;

  for (const pid of unique) {
    try {
      sendKill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }

  const waitUntilAllGone = async (list, budgetMs) => {
    const deadline = Date.now() + budgetMs;
    while (list.some((pid) => isAlive(pid)) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 20));
    }
  };

  await waitUntilAllGone(unique, termGraceMs);

  const needKill = unique.filter((pid) => isAlive(pid));
  for (const pid of needKill) {
    try {
      sendKill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }

  if (needKill.length > 0 && killGraceMs > 0) {
    await waitUntilAllGone(needKill, killGraceMs);
  }

  const survivors = unique.filter((pid) => isAlive(pid));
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
      if (record.closedAt == null && record.status === SESSION_STATUS.RUNNING) {
        derivedRunningSessions += 1;
      }
    }
  }

  const untracked = [];
  let liveChildren = 0;
  const poolPid = Number(input.poolPid);
  if (Array.isArray(input.managedPids)) {
    for (const raw of input.managedPids) {
      const pid = Number(raw);
      if (Number.isInteger(pid) && pid > 1 && pid !== poolPid && !leakedPids.has(pid)) {
        activeTrackedPids.add(pid);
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
      if (activeTrackedPids.has(pid) || leakedPids.has(pid)) continue;
      untracked.push({
        kind: "untracked",
        pid,
        ppid,
        command: String(child.command ?? "").slice(0, 200),
      });
    }
  }

  const runningSessions =
    Number.isInteger(input.runningSessions) && input.runningSessions >= 0
      ? input.runningSessions
      : derivedRunningSessions;
  const excessChildren =
    input.poolLive === true ? Math.max(0, liveChildren - runningSessions) : 0;
  const total = leaked.length + untracked.length;

  return {
    total,
    leaked,
    untracked,
    live_children: liveChildren,
    running_sessions: runningSessions,
    excess_children: excessChildren,
    leaked_processes: Math.max(total, excessChildren),
  };
}
