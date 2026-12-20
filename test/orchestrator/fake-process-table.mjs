/**
 * Layer 2 reusable fake OS process table and zero-leak invariant fixture
 * (TP-0847).
 *
 * Models an in-memory OS process table with PID, PPID, PGID, start tokens,
 * POSIX process-group signaling (`-pgid`), PID reuse (`reusePid`), stubborn
 * SIGTERM/SIGKILL behavior, and fake `kindPool` adapters wired into the table.
 *
 * `assertNoProcessLeak` verifies end-to-end process accounting invariants:
 *   1. `managedPids` contains zero dead PIDs.
 *   2. `sessions` Map and per-session `kindPool` handles stay consistent
 *      (no dangling live handles).
 *   3. Book-to-reality consistency: every live managed process in the table is
 *      accounted for by either an active `sessions` entry, an active shared
 *      server in `kindPools`, or (when permitted) a persisted `leaked: true`
 *      tombstone carrying matching `pid` and `pidStart`.
 *   4. After `pool.stop()`, zero live processes remain unless accounted for by
 *      a persisted `leaked: true` tombstone (`allowLeakedTombstones: true`).
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { DomainError, ERROR_CODE } from "../../src/foundation/errors.mjs";

const DEFAULT_COMMAND_BY_KIND = Object.freeze({
  claude: "claude -p --input-format stream-json --output-format stream-json",
  codex: "codex app-server --listen stdio://",
  pi: "pi --mode rpc --approve",
  antigravity: "agy acp --stdio",
});

/**
 * Create a deterministic in-memory fake OS process table for orchestrator tests.
 *
 * @param {{
 *   startPid?: number,
 *   poolPid?: number,
 *   poolPgid?: number,
 * }} [options]
 */
export function createFakeProcessTable(options = {}) {
  let nextPid = Number.isInteger(options.startPid) && options.startPid > 1000 ? options.startPid : 50_000;
  let tokenSeq = 0;
  const poolPid = Number.isInteger(options.poolPid) ? options.poolPid : process.pid;
  const poolPgid = Number.isInteger(options.poolPgid) ? options.poolPgid : poolPid;

  /** @type {Map<number, object>} */
  const procs = new Map();
  /** @type {Array<{target: number, sig: string}>} */
  const signals = [];

  const allocPid = () => {
    let candidate = nextPid;
    nextPid += 1;
    while (candidate === process.pid || candidate === poolPid || procs.has(candidate)) {
      candidate = nextPid;
      nextPid += 1;
    }
    return candidate;
  };

  const makeToken = (pid) => `fake-tok-${pid}-${(tokenSeq += 1)}`;

  /**
   * Spawn a fake process into the table.
   *
   * @param {{
   *   pid?: number,
   *   ppid?: number,
   *   pgid?: number,
   *   detached?: boolean,
   *   pidStart?: string,
   *   command?: string,
   *   cwd?: string|null,
   *   actorKind?: string|null,
   *   shared?: boolean,
   *   ignoreSigterm?: boolean,
   *   ignoreSigkill?: boolean,
   *   trackedByFixture?: boolean,
   * }} [spec]
   */
  function spawnProcess(spec = {}) {
    const pid = Number.isInteger(spec.pid) && spec.pid > 1 ? spec.pid : allocPid();
    const ppid = Number.isInteger(spec.ppid) ? spec.ppid : poolPid;
    const pgid = Number.isInteger(spec.pgid)
      ? spec.pgid
      : spec.detached === false
        ? poolPgid
        : pid;
    const actorKind = spec.actorKind ?? null;
    const command =
      typeof spec.command === "string" && spec.command !== ""
        ? spec.command
        : (DEFAULT_COMMAND_BY_KIND[actorKind] ?? DEFAULT_COMMAND_BY_KIND.claude);
    const proc = {
      pid,
      ppid,
      pgid,
      pidStart: typeof spec.pidStart === "string" && spec.pidStart !== "" ? spec.pidStart : makeToken(pid),
      command,
      cwd: spec.cwd ?? null,
      actorKind,
      shared: spec.shared === true,
      alive: true,
      ignoreSigterm: spec.ignoreSigterm === true,
      ignoreSigkill: spec.ignoreSigkill === true,
      trackedByFixture: spec.trackedByFixture !== false,
      receivedSignals: [],
    };
    procs.set(pid, proc);
    return proc;
  }

  /**
   * Replace an exited (or killed) PID with a brand-new unrelated process carrying
   * a fresh `pidStart`, simulating OS PID reuse.
   */
  function reusePid(pid, spec = {}) {
    const fresh = spawnProcess({
      ...spec,
      pid,
      pidStart: spec.pidStart ?? `reused-tok-${pid}-${(tokenSeq += 1)}`,
      command: spec.command ?? "node unrelated-service.mjs",
      trackedByFixture: spec.trackedByFixture ?? false,
    });
    return fresh;
  }

  function exitProcess(pid) {
    const proc = procs.get(pid);
    if (!proc || !proc.alive) return false;
    proc.alive = false;
    // Reparent surviving direct children to PID 1, matching POSIX init adoption.
    for (const other of procs.values()) {
      if (other.alive && other.ppid === pid) {
        other.ppid = 1;
      }
    }
    return true;
  }

  function deliverSignal(proc, sig) {
    proc.receivedSignals.push(sig);
    if (sig === "SIGTERM" && !proc.ignoreSigterm) {
      exitProcess(proc.pid);
    } else if (sig === "SIGKILL" && !proc.ignoreSigkill) {
      exitProcess(proc.pid);
    }
  }

  function kill(target, sig = "SIGTERM") {
    if (!Number.isInteger(target) || target === 0 || target === 1 || target === -1 || Math.abs(target) === process.pid) {
      throw new Error(`unsafe kill target in fake process table: ${target}`);
    }
    signals.push({ target, sig });
    if (target < 0) {
      const pgid = -target;
      const members = [...procs.values()].filter((p) => p.alive && p.pgid === pgid);
      if (members.length === 0) {
        const err = new Error(`ESRCH: no such process group -${pgid}`);
        err.code = "ESRCH";
        throw err;
      }
      for (const member of members) {
        deliverSignal(member, sig);
      }
      return;
    }
    const proc = procs.get(target);
    if (!proc || !proc.alive) {
      const err = new Error(`ESRCH: no such process ${target}`);
      err.code = "ESRCH";
      throw err;
    }
    deliverSignal(proc, sig);
  }

  const isAlive = (pid) => {
    const proc = procs.get(Number(pid));
    return proc !== undefined && proc.alive === true;
  };

  const isGroupAlive = (pid) => {
    const pgid = Number(pid);
    if (!Number.isInteger(pgid) || pgid <= 1) return false;
    for (const proc of procs.values()) {
      if (proc.alive && proc.pgid === pgid) return true;
    }
    return false;
  };

  const startToken = (pid) => {
    const proc = procs.get(Number(pid));
    return proc && proc.alive ? proc.pidStart : null;
  };

  const readProcessInfo = (pid) => {
    const proc = procs.get(Number(pid));
    if (!proc || !proc.alive) return null;
    return {
      pid: proc.pid,
      ppid: proc.ppid,
      pgid: proc.pgid,
      pidStart: proc.pidStart,
      command: proc.command,
      cwd: proc.cwd,
    };
  };

  const listChildProcesses = (ppid) => {
    const parent = Number(ppid);
    const out = [];
    for (const proc of procs.values()) {
      if (!proc.alive || proc.ppid !== parent) continue;
      out.push({
        pid: proc.pid,
        ppid: proc.ppid,
        pgid: proc.pgid,
        command: proc.command,
        pidStart: proc.pidStart,
        cwd: proc.cwd,
      });
    }
    return out;
  };

  const listProcessTable = () => {
    const rows = [
      { pid: poolPid, ppid: 1, pgid: poolPgid, pidStart: `pool-${poolPid}` },
    ];
    for (const proc of procs.values()) {
      if (!proc.alive) continue;
      rows.push({
        pid: proc.pid,
        ppid: proc.ppid,
        pgid: proc.pgid,
        pidStart: proc.pidStart,
      });
    }
    return rows;
  };

  const processInspector = {
    startToken,
    readProcessInfo,
    listChildProcesses,
    listProcessTable,
    isGroupAlive,
    kill,
  };

  /**
   * Build a fake per-session `kindPool` backed by this process table.
   */
  function createPerSessionKindPool(poolOpts = {}) {
    const actorKind = poolOpts.actorKind ?? "claude";
    const handles = new Set();
    let sidSeq = 0;

    return {
      actorKind,
      ownsProcess: true,
      sharedProcess: false,
      listSessions() {
        return [...handles];
      },
      get pids() {
        return [...handles]
          .filter((h) => !h.closed && !h.exited && isAlive(h.pid))
          .map((h) => h.pid);
      },
      get size() {
        return handles.size;
      },
      openSession(openOpts = {}) {
        const proc = spawnProcess({
          actorKind,
          cwd: openOpts.cwd ?? null,
          shared: false,
          ignoreSigterm: poolOpts.ignoreSigterm === true,
          ignoreSigkill: poolOpts.ignoreSigkill === true,
        });
        const sid = openOpts.sessionId ?? `sid-${actorKind}-${(sidSeq += 1)}`;
        let closed = false;
        const handle = {
          actorKind,
          cwd: openOpts.cwd ?? null,
          ownsProcess: true,
          sharedProcess: false,
          sessionId: sid,
          resumeMismatch: false,
          get pid() {
            return proc.pid;
          },
          get exited() {
            return !proc.alive;
          },
          get closed() {
            return closed;
          },
          set closed(v) {
            closed = Boolean(v);
          },
          async send(prompt) {
            if (typeof poolOpts.onSend === "function") {
              return poolOpts.onSend({ prompt, handle, proc, openOpts });
            }
            return { ok: true, result: "ok", sessionId: sid, cwd: openOpts.cwd ?? null };
          },
          async interrupt() {
            if (typeof poolOpts.onInterrupt === "function") {
              return poolOpts.onInterrupt({ handle, proc });
            }
            return { ok: true };
          },
          async close() {
            if (typeof poolOpts.shouldFailClose === "function" && poolOpts.shouldFailClose(proc, handle)) {
              handles.delete(handle);
              closed = true;
              throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
                message: `fake ${actorKind} child pid=${proc.pid} refused to exit`,
                details: { pid: proc.pid, method: "leaked" },
              });
            }
            if (typeof poolOpts.shouldHangClose === "function" && poolOpts.shouldHangClose(proc, handle)) {
              return new Promise(() => {});
            }
            if (proc.alive) {
              try {
                kill(-proc.pgid, "SIGTERM");
              } catch {
                // Already dead.
              }
              if (proc.alive) {
                try {
                  kill(-proc.pgid, "SIGKILL");
                } catch {
                  // Already dead.
                }
              }
            }
            closed = true;
            handles.delete(handle);
            if (proc.alive) {
              throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
                message: `fake ${actorKind} child pid=${proc.pid} survived SIGKILL`,
                details: { pid: proc.pid, method: "leaked" },
              });
            }
            return { ok: true, exited: true, method: proc.receivedSignals.includes("SIGKILL") ? "sigkill" : "clean" };
          },
        };
        handles.add(handle);
        return handle;
      },
      async invalidate() {
        return { ok: true, actorKind, closed: 0, draining: 0, serversClosed: 0, serversDraining: 0 };
      },
      async close() {
        const errors = [];
        for (const h of [...handles]) {
          try {
            await h.close();
          } catch (err) {
            errors.push(err);
          }
        }
        if (errors.length > 0) throw errors[0];
      },
    };
  }

  /**
   * Build a fake shared JSON-RPC `kindPool` (`codex` / `antigravity`) backed by
   * this process table.
   */
  function createSharedServerKindPool(poolOpts = {}) {
    const actorKind = poolOpts.actorKind ?? "codex";
    let activeServer = null;
    const leakedServers = new Set();
    let sidSeq = 0;

    const ensureServer = (cwd) => {
      if (activeServer !== null && activeServer.proc.alive) return activeServer;
      const proc = spawnProcess({
        actorKind,
        cwd: cwd ?? process.cwd(),
        shared: true,
        ignoreSigterm: poolOpts.ignoreSigterm === true,
        ignoreSigkill: poolOpts.ignoreSigkill === true,
      });
      activeServer = { proc, sessions: new Set() };
      return activeServer;
    };

    const closeServer = async (srv) => {
      if (!srv || !srv.proc.alive) return { ok: true };
      if (typeof poolOpts.shouldFailServerClose === "function" && poolOpts.shouldFailServerClose(srv.proc)) {
        leakedServers.add(srv);
        throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
          message: `${actorKind}[server] pid=${srv.proc.pid} did not exit`,
          details: { pid: srv.proc.pid, method: "leaked" },
        });
      }
      try {
        kill(-srv.proc.pgid, "SIGTERM");
      } catch {
        // Already exited.
      }
      if (srv.proc.alive) {
        try {
          kill(-srv.proc.pgid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      if (srv.proc.alive) {
        leakedServers.add(srv);
        throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
          message: `${actorKind}[server] pid=${srv.proc.pid} survived SIGKILL`,
          details: { pid: srv.proc.pid, method: "leaked" },
        });
      }
      leakedServers.delete(srv);
      return { ok: true };
    };

    const pool = {
      actorKind,
      ownsProcess: false,
      sharedProcess: true,
      onServerLeaked: poolOpts.onServerLeaked ?? null,
      get pid() {
        return activeServer && activeServer.proc.alive ? activeServer.proc.pid : null;
      },
      get pids() {
        const out = new Set();
        if (activeServer && activeServer.proc.alive) out.add(activeServer.proc.pid);
        for (const srv of leakedServers) {
          if (srv.proc.alive) out.add(srv.proc.pid);
        }
        return [...out];
      },
      get size() {
        return activeServer ? activeServer.sessions.size : 0;
      },
      openSession(openOpts = {}) {
        const srv = ensureServer(openOpts.cwd);
        const sid = openOpts.sessionId ?? `sid-${actorKind}-${(sidSeq += 1)}`;
        let closed = false;
        const handle = {
          actorKind,
          cwd: openOpts.cwd ?? null,
          ownsProcess: false,
          sharedProcess: true,
          sessionId: sid,
          get pid() {
            return srv.proc.pid;
          },
          get exited() {
            return !srv.proc.alive;
          },
          get closed() {
            return closed;
          },
          async send(prompt) {
            if (typeof poolOpts.onSend === "function") {
              return poolOpts.onSend({ prompt, handle, proc: srv.proc, openOpts });
            }
            return { ok: true, result: "ok", sessionId: sid, cwd: openOpts.cwd ?? null };
          },
          async interrupt() {
            return { ok: true };
          },
          async close() {
            closed = true;
            srv.sessions.delete(handle);
            return { ok: true, exited: false, sharedProcess: true, method: "clean" };
          },
        };
        srv.sessions.add(handle);
        return handle;
      },
      async invalidate() {
        const srv = activeServer;
        activeServer = null;
        const leaked = [];
        let serversClosed = 0;
        if (srv && srv.proc.alive) {
          try {
            await closeServer(srv);
            serversClosed += 1;
          } catch (err) {
            const info = {
              actorKind,
              pid: srv.proc.pid,
              error: err?.message ?? String(err),
            };
            leaked.push(info);
            pool.onServerLeaked?.(info);
          }
        }
        return {
          ok: true,
          actorKind,
          closed: 0,
          draining: 0,
          serversClosed,
          serversDraining: 0,
          leakedServers: leaked,
        };
      },
      async close() {
        const targets = [];
        if (activeServer) {
          targets.push(activeServer);
          activeServer = null;
        }
        for (const srv of [...leakedServers]) {
          if (!targets.includes(srv)) targets.push(srv);
        }
        const errors = [];
        for (const srv of targets) {
          try {
            await closeServer(srv);
          } catch (err) {
            errors.push(err);
          }
        }
        if (errors.length > 0) throw errors[0];
      },
    };
    return pool;
  }

  function liveTrackedProcesses() {
    return [...procs.values()].filter((p) => p.alive && p.trackedByFixture);
  }

  /**
   * Assert zero process leaks and book-to-reality consistency across the fake
   * OS process table, `pool.sessions`, `kindPools`, and persisted state.
   *
   * @param {object} pool
   * @param {{
   *   stateDir?: string|null,
   *   kindPools?: object[],
   *   allowLeakedTombstones?: boolean,
   *   stopped?: boolean,
   *   enospcOpen?: boolean,
   *   label?: string,
   * }} [check]
   */
  function assertNoProcessLeak(pool, check = {}) {
    const label = check.label ? `[${check.label}] ` : "";
    const stopped = check.stopped === true;
    const allowLeakedTombstones = check.allowLeakedTombstones === true;
    const enospcOpen = check.enospcOpen === true || pool?.isEnospcOpen?.() === true;
    const kindPools = Array.isArray(check.kindPools) ? check.kindPools : [];

    let persisted = null;
    if (typeof check.stateDir === "string" && check.stateDir !== "") {
      const stateFile = join(check.stateDir, "sessions.state.json");
      if (existsSync(stateFile)) {
        persisted = JSON.parse(readFileSync(stateFile, "utf8"));
      }
    }
    const statusProjects = pool?.status?.()?.projects ?? null;
    const projects = enospcOpen && statusProjects !== null ? statusProjects : (persisted?.projects ?? statusProjects ?? {});

    // 1. Persisted `managedPids` must never contain dead PIDs (and must be empty when stopped).
    if (persisted !== null && !enospcOpen) {
      const managed = Array.isArray(persisted.managedPids) ? persisted.managedPids : [];
      if (stopped) {
        assert.deepEqual(managed, [], `${label}stopped pool must publish empty managedPids`);
      } else {
        const deadManaged = managed.filter((pid) => !isAlive(pid));
        assert.deepEqual(
          deadManaged,
          [],
          `${label}managedPids contains dead PID(s): ${JSON.stringify(deadManaged)}`,
        );
      }
    }

    // 2. Collect accounted PIDs from active `sessions`, active shared `kindPools`, and `leaked: true` tombstones.
    const activeSessionHandles = new Set();
    const activeSessionPids = new Set();
    const sessionsMap = pool?.sessions;
    if (sessionsMap instanceof Map) {
      if (stopped) {
        assert.equal(sessionsMap.size, 0, `${label}stopped pool must have 0 entries in pool.sessions`);
      }
      for (const [key, entry] of sessionsMap.entries()) {
        if (entry?.handle) activeSessionHandles.add(entry.handle);
        const pid = Number(entry?.handle?.pid);
        if (Number.isInteger(pid) && pid > 1) {
          activeSessionPids.add(pid);
          if (entry.handle?.ownsProcess !== false && entry.handle?.closed !== true) {
            assert.equal(
              isAlive(pid),
              true,
              `${label}active session ${key} points to dead pid=${pid}`,
            );
          }
        }
      }
    }

    // 3. `sessions` <-> per-session `kindPool` dual-table consistency.
    const activeSharedPids = new Set();
    if (!stopped) {
      for (const kp of kindPools) {
        if (!kp || typeof kp !== "object") continue;
        if (kp.ownsProcess === true || kp.sharedProcess === false) {
          if (typeof kp.listSessions === "function") {
            for (const handle of kp.listSessions()) {
              if (handle.closed === true || handle.exited === true) continue;
              assert.ok(
                activeSessionHandles.has(handle),
                `${label}dangling live handle pid=${handle.pid} in per-session kindPool missing from pool.sessions`,
              );
            }
          }
        } else if (Array.isArray(kp.pids)) {
          for (const pid of kp.pids) {
            if (isAlive(pid)) activeSharedPids.add(pid);
          }
        }
      }
    }

    // 4. Collect `leaked: true` tombstones from projects.
    const leakedTombstones = new Map();
    for (const [key, rec] of Object.entries(projects)) {
      if (rec?.leaked === true && Number.isInteger(Number(rec?.pid)) && Number(rec.pid) > 1) {
        leakedTombstones.set(Number(rec.pid), { key, rec });
      }
    }

    // 5. Book-to-reality consistency: every alive fixture-managed process must be accounted for.
    const aliveProcs = liveTrackedProcesses();
    const unaccounted = [];
    for (const proc of aliveProcs) {
      if (!stopped && activeSessionPids.has(proc.pid)) continue;
      if (!stopped && activeSharedPids.has(proc.pid) && !leakedTombstones.has(proc.pid)) continue;
      const tomb = leakedTombstones.get(proc.pid);
      if (tomb !== undefined) {
        assert.equal(
          allowLeakedTombstones,
          true,
          `${label}unexpected leaked process pid=${proc.pid} (${tomb.key}); pass allowLeakedTombstones: true if intentional`,
        );
        assert.equal(
          tomb.rec.pidStart,
          proc.pidStart,
          `${label}leaked tombstone ${tomb.key} must record matching pidStart`,
        );
        continue;
      }
      unaccounted.push({ pid: proc.pid, ppid: proc.ppid, pgid: proc.pgid, command: proc.command });
    }
    assert.deepEqual(
      unaccounted,
      [],
      `${label}unaccounted live process leak(s) detected: ${JSON.stringify(unaccounted)}`,
    );
  }

  return {
    procs,
    signals,
    spawnProcess,
    reusePid,
    exitProcess,
    kill,
    isAlive,
    isGroupAlive,
    startToken,
    readProcessInfo,
    listChildProcesses,
    listProcessTable,
    processInspector,
    createPerSessionKindPool,
    createSharedServerKindPool,
    liveTrackedProcesses,
    assertNoProcessLeak,
  };
}
