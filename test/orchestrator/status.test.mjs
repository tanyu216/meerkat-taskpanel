/**
 * The supervisor status probe and the one explicit session takeover.
 *
 * These are runtime facts, not guesses: a pool state file, the session lock,
 * the continue files, the subscriber state and the installed units. The take-
 * over starts only the pool (external control), and `--stop` only ever stops
 * the pool this command recorded.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { spawn as spawnChild } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { rmSyncSafe } from "../helpers/cross-platform.mjs";
import { pidAlive, processStartToken } from "../../src/foundation/daemon-state.mjs";
import { parseArgs } from "../../src/orchestrator/options.mjs";
import {
  main,
  probeSupervisor,
  probeUnits,
  stopSupervisor,
  takeOver,
} from "../../src/orchestrator/status.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-status-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSyncSafe(dir);
});

const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function optsFor(dir) {
  return parseArgs(
    [
      "--state", join(dir, "state.json"),
      "--config", join(dir, "config.env"),
      "--agent", "alice",
      "--actor-kind", "claude",
      "--home", dir,
    ],
    { HOME: dir },
  );
}

/** Every manager says "not loaded" unless the case says otherwise. */
function noUnits() {
  return (command) => ({
    status: 1,
    stdout: "",
    stderr: "",
    error: null,
    ...(command === "crontab" ? { stdout: "no crontab for test\n" } : {}),
  });
}

function writePool(dir, overrides = {}) {
  writeFileSync(
    join(dir, "sessions.state.json"),
    JSON.stringify({
      version: 1,
      poolPid: 4242,
      heartbeatAt: new Date(NOW).toISOString(),
      controlMode: "internal",
      ...overrides,
    }),
  );
}

describe("supervisor status", () => {
  it("is absent when nothing is loaded and nothing is running", () => {
    const dir = tempDir();
    const report = probeSupervisor(optsFor(dir), {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
    });
    assert.equal(report.verdict, "absent");
    assert.equal(report.pool.live, false);
    assert.equal(report.units.any, false);
  });

  it("is running when the pool heartbeat is fresh, and reports the control mode", () => {
    const dir = tempDir();
    writePool(dir, { controlMode: "external" });
    const report = probeSupervisor(optsFor(dir), {
      isAlive: (pid) => pid === 4242,
      now: () => NOW,
      run: noUnits(),
    });
    assert.equal(report.verdict, "running");
    assert.equal(report.pool.poolPid, 4242);
    assert.equal(report.pool.controlMode, "external");
  });

  it("reports the shared pool verdict: running, unresponsive and wedged are all live", () => {
    const dir = tempDir();
    writePool(dir, { heartbeatAt: new Date(NOW).toISOString() });
    const running = probeSupervisor(optsFor(dir), { isAlive: (pid) => pid === 4242, now: () => NOW, run: noUnits() });
    assert.equal(running.verdict, "running");
    assert.equal(running.pool.live, true);

    writePool(dir, { heartbeatAt: new Date(NOW - 10 * 60_000).toISOString() });
    const stale = probeSupervisor(optsFor(dir), { isAlive: (pid) => pid === 4242, now: () => NOW, run: noUnits() });
    assert.equal(stale.verdict, "unresponsive", "a stale heartbeat is not an absent supervisor");
    assert.equal(stale.pool.live, true);

    writePool(dir, { phase: "starting", startStartedAt: new Date(NOW - 10 * 60_000).toISOString() });
    const wedged = probeSupervisor(optsFor(dir), { isAlive: (pid) => pid === 4242, now: () => NOW, run: noUnits() });
    assert.equal(wedged.verdict, "wedged");
    assert.equal(wedged.pool.live, true);
  });

  it("is busy while a one-shot tick holds the lock", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "continue.state.json"),
      JSON.stringify({ pid: 4242, startedAt: new Date(NOW).toISOString() }),
    );
    const report = probeSupervisor(optsFor(dir), {
      isAlive: () => true,
      now: () => NOW,
      run: noUnits(),
    });
    assert.equal(report.verdict, "busy");
    assert.equal(report.continue.oneShot.pid, 4242);
  });

  it("is configured-idle when the units are loaded but the pool is not", () => {
    const dir = tempDir();
    const run = (command, args) => {
      const loaded =
        command === "launchctl" && args.join(" ").includes("com.meerkat-taskpanel.alice.claude.session");
      return { status: loaded ? 0 : 1, stdout: "", stderr: "", error: null };
    };
    const report = probeSupervisor(optsFor(dir), {
      platform: "darwin",
      isAlive: () => false,
      now: () => NOW,
      run,
    });
    assert.equal(report.verdict, "configured-idle");
    assert.equal(report.units.launchd.any, true);
  });

  it("reports the scan set discovery produces — every worker and reviewer role", () => {
    // A team install has one question status must answer: can the role my card is
    // assigned to ever be claimed? That is every discovered role in the worker or
    // reviewer lane; a name outside it strands its cards.
    const dir = tempDir();
    for (const [skill, agent, lanes] of [
      ["jobs", "Jobs", ["worker"]],
      ["linus", "Linus", ["worker"]],
      ["turing", "Turing", ["worker"]],
      ["reviewer", "Reviewer", ["reviewer"]],
    ]) {
      const roleDir = join(dir, ".claude", "skills", skill);
      mkdirSync(roleDir, { recursive: true });
      writeFileSync(join(roleDir, "SKILL.md"), `---\nname: ${skill}\n---\n`);
      writeFileSync(
        join(roleDir, "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: skill, agent, lanes }),
      );
    }

    const report = probeSupervisor(optsFor(dir), {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
    });

    assert.deepEqual(
      [...report.agents].sort(),
      ["Jobs", "Linus", "Turing", "Reviewer"].sort(),
    );
  });

  it("reports an empty scan set when no role skill is installed", () => {
    // `--agent alice` names the units (the writer), never the claim set: a writer
    // with no role skill can write, but its cards are never claimed.
    const dir = tempDir();
    const report = probeSupervisor(optsFor(dir), {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
    });

    assert.deepEqual(report.agents, []);
  });

  it("reports the configured kind order, normalized to every loop kind", () => {
    const dir = tempDir();
    // Written before `optsFor`: `parseArgs` reads the config once, at parse time.
    writeFileSync(join(dir, "config.env"), "MEERKAT_TASKPANEL_AGENT_KIND_ORDER=codex,claude\n");
    const report = probeSupervisor(optsFor(dir), {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
    });
    assert.deepEqual(report.kindOrder, ["codex", "claude", "pi", "antigravity"]);
  });

  it("names the agent platform it answered for", () => {
    // A machine may run more than one loop kind, each with its own units and scan set.
    // The verdict is for one of them, so it must say which.
    const dir = tempDir();
    assert.equal(
      probeSupervisor(optsFor(dir), { isAlive: () => false, now: () => NOW, run: noUnits() }).platform,
      "claude",
    );
    const codex = probeSupervisor(
      parseArgs(
        [
          "--state", join(dir, "state.json"),
          "--config", join(dir, "config.env"),
          "--actor-kind", "codex",
          "--home", dir,
        ],
        { HOME: dir },
      ),
      { isAlive: () => false, now: () => NOW, run: noUnits() },
    );
    assert.equal(codex.platform, "codex");
  });

  it("prints the platform and the scan set in the human report", async () => {
    const dir = tempDir();
    const roleDir = join(dir, ".codex", "skills", "jobs");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "SKILL.md"), "---\nname: jobs\n---\n");
    writeFileSync(
      join(roleDir, "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "jobs", agent: "Jobs", lanes: ["worker"] }),
    );
    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "codex",
        "--home", dir,
      ],
      { HOME: dir },
      { isAlive: () => false, now: () => NOW, run: noUnits(), cpuPct: null },
      { out: (text) => out.push(text), err: () => {} },
    );

    assert.equal(code, 0);
    const text = out.join("");
    assert.match(text, /^supervisor: absent$/m);
    assert.match(text, /^ {2}platform: {2}codex \(~\/\.codex\)$/m);
    assert.match(text, /^ {2}scan set: {2}Jobs$/m);
  });

  it("reports the boot ledger and the heartbeat age", async () => {
    const dir = tempDir();
    writePool(dir, { heartbeatAt: new Date(NOW - 12_000).toISOString() });
    const lastCrash = new Date(NOW - 90_000).toISOString();
    writeFileSync(
      join(dir, "supervisor.health.json"),
      JSON.stringify({
        startedAt: new Date(NOW - 60_000).toISOString(),
        pid: 4242,
        version: "0.2.0",
        lastCrash,
        starts: [new Date(NOW - 120_000).toISOString(), new Date(NOW - 60_000).toISOString()],
        bootFailures: 3,
      }),
    );

    const report = probeSupervisor(optsFor(dir), {
      isAlive: (pid) => pid === 4242,
      now: () => NOW,
      run: noUnits(),
    });
    assert.equal(report.verdict, "running");
    assert.equal(report.pool.heartbeatAgeMs, 12_000);
    assert.equal(report.health.lastCrash, lastCrash);
    assert.equal(report.health.bootFailures, 3, "the consecutive failed-start streak");
    assert.equal(report.health.starts.length, 2);

    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { isAlive: (pid) => pid === 4242, now: () => NOW, run: noUnits(), cpuPct: null },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    const text = out.join("");
    assert.match(text, /^ {2}pool: {6}running \(pid 4242, heartbeat 12s\)$/m);
    assert.match(text, new RegExp(`last crash ${lastCrash}`));
    assert.match(text, /3 consecutive failed starts/);
  });

  it("says there is no boot ledger when none was written", () => {
    const dir = tempDir();
    const report = probeSupervisor(optsFor(dir), {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
    });
    assert.equal(report.health, null);
  });

  it("splits card sessions by lane in the human report", async () => {
    const dir = tempDir();
    writePool(dir, {
      projects: {
        "worker:T-1:r1": { kind: "worker-session", role: "worker", status: "running" },
        "worker:R-1:r1": { kind: "worker-session", role: "reviewer", status: "idle" },
      },
    });
    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { isAlive: (pid) => pid === 4242, now: () => NOW, run: noUnits(), cpuPct: null },
      { out: (text) => out.push(text), err: () => {} },
    );

    assert.equal(code, 0);
    const text = out.join("");
    assert.match(text, /^ {2}sessions: {2}1 running \/ 2 total · reviewer 0\/1$/m);
  });

  it("reports each discovered role with where it is installed and where it runs", async () => {
    const dir = tempDir();
    // A role skill on the primary kind; detection reports it without a pool.
    const skill = join(dir, ".claude", "skills", "jobs");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: jobs\n---\n");
    writeFileSync(
      join(skill, "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "jobs", agent: "Jobs", lanes: ["worker"], shapes: ["product brief"] }),
    );
    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { isAlive: () => false, now: () => NOW, run: noUnits(), cpuPct: null },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    const text = out.join("");
    assert.match(text, /^ {2}role Jobs: installed on claude; dispatch /m);
  });

  it("is partial when only the subscriber is alive", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "subscribe.state.json"),
      JSON.stringify({ version: 1, pid: 4242, connectedAt: new Date(NOW).toISOString() }),
    );
    const report = probeSupervisor(optsFor(dir), {
      isAlive: (pid) => pid === 4242,
      now: () => NOW,
      run: noUnits(),
    });
    assert.equal(report.verdict, "partial");
    assert.equal(report.subscribe.live, true);
  });

  it("detects the cron marker for the agent directory on Linux without probing launchctl or schtasks", () => {
    const dir = tempDir();
    const called = [];
    const run = (command) => {
      called.push(command);
      return command === "crontab"
        ? {
            status: 0,
            stdout: "# >>> meerkat-taskpanel (~/.claude) >>>\n* * * * * node x\n",
            stderr: "",
            error: null,
          }
        : { status: 1, stdout: "", stderr: "", error: null };
    };
    const units = probeUnits(optsFor(dir), { run, platform: "linux" });
    assert.equal(units.cron.any, true);
    assert.equal(units.cron.loaded.block, true);
    assert.equal(called.includes("launchctl"), false, "linux never probes launchctl");
    assert.equal(called.includes("schtasks"), false, "linux never probes schtasks");
    assert.ok(called.includes("systemctl"));
    assert.ok(called.includes("crontab"));
  });

  it("probes only launchctl on macOS and only schtasks on Windows", async () => {
    const dir = tempDir();
    const macCalls = [];
    const macUnits = probeUnits(optsFor(dir), {
      platform: "darwin",
      uid: 501,
      run: (command, args) => {
        macCalls.push([command, ...args]);
        return { status: 1, stdout: "", stderr: "", error: null };
      },
    });
    assert.equal(macUnits.any, false);
    assert.ok(macCalls.every(([cmd]) => cmd === "launchctl"));

    const winCalls = [];
    const winRun = (command, args) => {
      winCalls.push([command, ...args]);
      const loaded = command === "schtasks" && args.includes("MeerkatTaskPanel.alice.claude.session");
      return { status: loaded ? 0 : 1, stdout: "", stderr: "", error: null };
    };
    const winReport = probeSupervisor(optsFor(dir), {
      platform: "win32",
      isAlive: () => false,
      now: () => NOW,
      run: winRun,
    });
    assert.equal(winReport.verdict, "configured-idle");
    assert.equal(winReport.units.schtasks.any, true);
    assert.equal(winReport.units.schtasks.loaded.session, true);
    assert.ok(winCalls.length > 0 && winCalls.every(([cmd]) => cmd === "schtasks"));

    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { platform: "win32", isAlive: () => false, now: () => NOW, run: winRun, cpuPct: null },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    assert.match(out.join(""), /schtasks:session=loaded/);
  });
});

describe("supervisor status — the host CPU gate", () => {
  const HEALTHY_DISK = {
    path: "/data",
    free_bytes: 20 * 1024 * 1024 * 1024,
    total_bytes: 100 * 1024 * 1024 * 1024,
  };
  const HEALTHY_DISK_FIELDS = {
    disk_path: "/data",
    disk_free_bytes: 20 * 1024 * 1024 * 1024,
    disk_free_gb: 20,
    disk_total_bytes: 100 * 1024 * 1024 * 1024,
    disk_total_gb: 100,
    disk_warn_free_gb: 5,
    disk_low: false,
    disk_status: "ok",
  };

  it("reports the injected reading, the threshold and the paused verdict", () => {
    const dir = tempDir();
    const over = probeSupervisor(optsFor(dir), {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
      cpuPct: 94,
      disk: HEALTHY_DISK,
    });
    assert.deepEqual(over.host, {
      cpu_pct: 94,
      cpu_pause_pct: 90,
      cpu_paused: true,
      ...HEALTHY_DISK_FIELDS,
      disk_pause_free_gb: 2,
      disk_resume_free_gb: 4,
      disk_paused: false,
    });

    const under = probeSupervisor(optsFor(dir), {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
      cpuPct: 41,
      disk: HEALTHY_DISK,
    });
    assert.deepEqual(under.host, {
      cpu_pct: 41,
      cpu_pause_pct: 90,
      cpu_paused: false,
      ...HEALTHY_DISK_FIELDS,
      disk_pause_free_gb: 2,
      disk_resume_free_gb: 4,
      disk_paused: false,
    });

    // Not sampled: console/doctor reuse the probe without a reading, and a
    // missing reading is null, never a fabricated zero.
    const unsampled = probeSupervisor(optsFor(dir), {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
      diskFreeGb: null,
    });
    assert.deepEqual(unsampled.host, {
      cpu_pct: null,
      cpu_pause_pct: 90,
      cpu_paused: false,
      disk_path: null,
      disk_free_bytes: null,
      disk_free_gb: null,
      disk_total_bytes: null,
      disk_total_gb: null,
      disk_warn_free_gb: 5,
      disk_low: false,
      disk_status: "unknown",
      disk_pause_free_gb: 2,
      disk_resume_free_gb: 4,
      disk_paused: false,
    });
  });

  it("reports low host disk space, configured threshold and disk line in human output (TP-0826)", async () => {
    const dir = tempDir();
    const out = [];
    const lowDisk = {
      path: dir,
      free_bytes: 2 * 1024 * 1024 * 1024,
      total_bytes: 100 * 1024 * 1024 * 1024,
    };
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir, MEERKAT_TASKPANEL_DISK_WARN_FREE_GB: "10" },
      { isAlive: () => false, now: () => NOW, run: noUnits(), cpuPct: 25, disk: lowDisk },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    assert.match(
      out.join(""),
      /^ {2}disk: {6}disk 2 GB free \(warn < 10 GB\) — LOW · pause < 2 GB, resume >= 4 GB$/m,
    );

    const jsonOut = [];
    const jsonCode = await main(
      [
        "--json",
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir, MEERKAT_TASKPANEL_DISK_WARN_FREE_GB: "10" },
      { isAlive: () => false, now: () => NOW, run: noUnits(), cpuPct: 25, disk: lowDisk },
      { out: (text) => jsonOut.push(text), err: () => {} },
    );
    assert.equal(jsonCode, 0);
    const parsed = JSON.parse(jsonOut.join(""));
    assert.equal(parsed.host.disk_free_gb, 2);
    assert.equal(parsed.host.disk_warn_free_gb, 10);
    assert.equal(parsed.host.disk_low, true);
    assert.equal(parsed.host.disk_status, "low");
  });

  it("reports disk low-water backpressure and hysteresis in host state and human output", async () => {
    const dir = tempDir();
    const opts = parseArgs(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      {
        HOME: dir,
        MEERKAT_TASKPANEL_DISK_PAUSE_FREE_GB: "2",
        MEERKAT_TASKPANEL_DISK_RESUME_FREE_GB: "4",
      },
    );
    const low = probeSupervisor(opts, {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
      cpuPct: 30,
      diskFreeGb: 1.5,
    });
    assert.equal(low.host.disk_free_gb, 1.5);
    assert.equal(low.host.disk_pause_free_gb, 2);
    assert.equal(low.host.disk_resume_free_gb, 4);
    assert.equal(low.host.disk_paused, true);

    // Persisted disk-gate pause keeps disk_paused=true inside hysteresis band [2, 4)
    writeFileSync(join(dir, "disk-gate.json"), JSON.stringify({ version: 1, paused: true }));
    const inBand = probeSupervisor(opts, {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
      cpuPct: 30,
      diskFreeGb: 3.2,
    });
    assert.equal(inBand.host.disk_paused, true);

    const recovered = probeSupervisor(opts, {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
      cpuPct: 30,
      diskFreeGb: 4.5,
    });
    assert.equal(recovered.host.disk_paused, false);

    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { isAlive: () => false, now: () => NOW, run: noUnits(), cpuPct: 30, diskFreeGb: 1.5 },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    assert.match(
      out.join(""),
      /^ {2}disk: {6}disk 1\.5 GB free \(warn < 5 GB\) — LOW · pause < 2 GB, resume >= 4 GB — paused$/m,
    );
  });

  it("uses the configured threshold in both the verdict and the report", async () => {
    const dir = tempDir();
    const opts = parseArgs(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir, MEERKAT_TASKPANEL_CPU_PAUSE_PCT: "80" },
    );
    const report = probeSupervisor(opts, {
      isAlive: () => false,
      now: () => NOW,
      run: noUnits(),
      cpuPct: 85,
    });
    assert.equal(report.host.cpu_pause_pct, 80);
    assert.equal(report.host.cpu_paused, true);

    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir, MEERKAT_TASKPANEL_CPU_PAUSE_PCT: "80" },
      { isAlive: () => false, now: () => NOW, run: noUnits(), cpuPct: 85 },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    assert.match(out.join(""), /^ {2}host: {6}cpu 85% \(pause at 80%\) — paused$/m);
  });

  it("says cpu unknown when nothing was sampled", async () => {
    const dir = tempDir();
    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { isAlive: () => false, now: () => NOW, run: noUnits(), cpuPct: null },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    assert.match(out.join(""), /^ {2}host: {6}cpu unknown \(pause at 90%\)$/m);
  });
});

describe("session takeover", () => {
  it("refuses when anything could already own the loop", async () => {
    const dir = tempDir();
    writePool(dir);
    const result = await takeOver(optsFor(dir), {
      isAlive: (pid) => pid === 4242,
      now: () => NOW,
      run: noUnits(),
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /running/);
  });

  it("starts only the pool, in external-control mode, and records its pid", async () => {
    const dir = tempDir();
    let argv = null;
    let spawnOpts = null;
    const child = {
      pid: 4242,
      unref() {},
    };
    const result = await takeOver(optsFor(dir), {
      isAlive: (pid) => pid === 4242,
      now: () => NOW,
      run: noUnits(),
      spawn: (command, args, options) => {
        argv = [command, ...args];
        spawnOpts = options;
        writePool(dir, { controlMode: "external" });
        return child;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.poolPid, 4242);
    assert.equal(spawnOpts.detached, true);
    assert.equal(spawnOpts.windowsHide, true);
    assert.ok(argv.includes("--session"));
    assert.ok(argv.includes("--control=external"));
    assert.equal(argv.includes("--once"), false);

    const record = JSON.parse(
      readFileSync(join(dir, "supervisor.session.json"), "utf8"),
    );
    assert.equal(record.poolPid, 4242);
    assert.equal(record.controlMode, "external");
  });

  it("reports a pool that never comes up and rolls back the spawned child", async () => {
    const dir = tempDir();
    let t = 0;
    let alive = true;
    const signals = [];
    const result = await takeOver(optsFor(dir), {
      platform: "linux",
      isAlive: (pid) => pid === 4242 && alive,
      kill: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === "SIGKILL") alive = false;
      },
      now: () => (t += 1_000),
      sleep: async () => {},
      waitMs: 3_000,
      rollbackWaitMs: 1_000,
      killWaitMs: 1_000,
      run: noUnits(),
      spawn: () => ({ pid: 4242, unref() {} }),
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /did not come up/);
    assert.equal(result.poolPid, 4242);
    assert.deepEqual(signals, [
      [4242, "SIGTERM"],
      [4242, "SIGKILL"],
    ]);
    assert.equal(exists(join(dir, "supervisor.session.json")), false, "stale takeover record is cleaned up");
  });

  it("rolls back a real detached child that ignores SIGTERM on takeover timeout without leaving an orphan", async () => {
    const dir = tempDir();
    let spawnedPid = null;
    try {
      const result = await takeOver(optsFor(dir), {
        waitMs: 80,
        rollbackWaitMs: 120,
        killWaitMs: 500,
        pollMs: 20,
        run: noUnits(),
        spawn: () => {
          const child = spawnChild(
            process.execPath,
            ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
            { detached: true, windowsHide: true, stdio: "ignore" },
          );
          spawnedPid = child.pid;
          return child;
        },
      });
      assert.equal(result.ok, false);
      assert.equal(result.poolPid, spawnedPid);
      assert.equal(pidAlive(spawnedPid), false, "timed-out takeover child must be terminated");
      assert.equal(exists(join(dir, "supervisor.session.json")), false);
    } finally {
      if (Number.isInteger(spawnedPid) && spawnedPid > 1) {
        try {
          process.kill(spawnedPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });

  it("does not signal a reused PID during takeover rollback when pidStart mismatches", async () => {
    assert.notEqual(processStartToken(process.pid), null, "current host reports a real start token");
    const dir = tempDir();
    let t = 0;
    const signals = [];
    const result = await takeOver(optsFor(dir), {
      isAlive: (pid) => pid === process.pid,
      startToken: () => "stale-pid-start-token-mismatch",
      kill: (pid, sig) => signals.push([pid, sig]),
      now: () => (t += 1_000),
      sleep: async () => {},
      waitMs: 2_000,
      run: noUnits(),
      spawn: () => ({ pid: process.pid, unref() {} }),
    });
    assert.equal(result.ok, false);
    assert.deepEqual(signals, [], "mismatched pidStart must not send any signal to a reused PID");
    assert.equal(exists(join(dir, "supervisor.session.json")), false);
  });

  it("stops only the pool it recorded", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "supervisor.session.json"),
      JSON.stringify({ version: 1, poolPid: 4242, controlMode: "external" }),
    );
    let alive = true;
    let signal = null;
    const result = await stopSupervisor(optsFor(dir), {
      platform: "linux",
      isAlive: () => alive,
      kill: (pid, sig) => {
        signal = [pid, sig];
        alive = false;
      },
      now: (() => {
        let t = 0;
        return () => (t += 1_000);
      })(),
      sleep: async () => {},
    });
    assert.equal(result.ok, true);
    assert.deepEqual(signal, [4242, "SIGTERM"]);
    assert.equal(exists(join(dir, "supervisor.session.json")), false);
  });

  it("escalates SIGTERM to SIGKILL on POSIX when the recorded pool does not exit", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "supervisor.session.json"),
      JSON.stringify({ version: 1, poolPid: 4242, pidStart: null, controlMode: "external" }),
    );
    let alive = true;
    const signals = [];
    let t = 0;
    const result = await stopSupervisor(optsFor(dir), {
      platform: "linux",
      isAlive: () => alive,
      kill: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === "SIGKILL") alive = false;
      },
      now: () => (t += 1_000),
      sleep: async () => {},
      waitMs: 2_000,
      killWaitMs: 2_000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.method, "force-kill");
    assert.deepEqual(signals, [
      [4242, "SIGTERM"],
      [4242, "SIGKILL"],
    ]);
    assert.equal(exists(join(dir, "supervisor.session.json")), false);
  });

  it("skips signaling on POSIX when the recorded pidStart does not match the live process (PID reuse)", async () => {
    assert.notEqual(processStartToken(process.pid), null, "current host reports a real start token");
    const dir = tempDir();
    writeFileSync(
      join(dir, "supervisor.session.json"),
      JSON.stringify({
        version: 1,
        poolPid: process.pid,
        pidStart: "stale-pid-start-token-mismatch",
        controlMode: "external",
      }),
    );
    const signals = [];
    const result = await stopSupervisor(optsFor(dir), {
      platform: "linux",
      isAlive: () => true,
      kill: (pid, sig) => signals.push([pid, sig]),
      waitMs: 50,
      sleep: async () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.already, true);
    assert.equal(result.method, "already-gone");
    assert.deepEqual(signals, [], "must never signal an unrelated process after PID reuse");
    assert.equal(exists(join(dir, "supervisor.session.json")), false);
  });

  it("refuses to stop when this session started nothing", async () => {
    const dir = tempDir();
    const result = await stopSupervisor(optsFor(dir), { isAlive: () => false });
    assert.equal(result.ok, false);
    assert.match(result.reason, /no session-started supervisor/);
  });

  it("stops the recorded pool gracefully via control file on win32 before escalating", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "supervisor.session.json"),
      JSON.stringify({ version: 1, poolPid: 4242, pidStart: null, controlMode: "external" }),
    );
    let alive = true;
    const signals = [];
    const { watchShutdownControl } = await import("../../src/foundation/shutdown-control.mjs");
    const watcher = watchShutdownControl({
      dir,
      name: "session",
      pid: 4242,
      pidStart: null,
      pollMs: 15,
      onShutdown: () => {
        alive = false;
      },
    });
    try {
      const result = await stopSupervisor(optsFor(dir), {
        platform: "win32",
        isAlive: () => alive,
        kill: (pid, sig) => signals.push([pid, sig]),
        waitMs: 500,
        pollMs: 15,
      });
      assert.equal(result.ok, true);
      assert.equal(result.method, "control-file");
      assert.deepEqual(signals, [], "graceful win32 stop never sends force-kill");
      assert.equal(exists(join(dir, "supervisor.session.json")), false);
    } finally {
      watcher.stop();
    }
  });
});

describe("the loop's default paths", () => {
  const argv = (dir, kind) => [
    "--config", join(dir, "config.env"),
    "--agent", "alice",
    "--actor-kind", kind,
    "--home", dir,
  ];

  it("gives every actor kind the same log and the same state directory at the config root", () => {
    const dir = tempDir();
    const env = { HOME: dir, MEERKAT_TASKPANEL_CONFIG_DIR: dir };
    const claude = parseArgs(argv(dir, "claude"), env);
    const codex = parseArgs(argv(dir, "codex"), env);

    assert.equal(claude.log, codex.log);
    assert.match(claude.log, /[/\\]logs[/\\]supervisor\.log$/);
    // One supervisor, one queue, one lock per board installation; session records
    // inside carry the actor kind.
    assert.equal(dirname(claude.state), dirname(codex.state));
    assert.equal(dirname(claude.state), join(dir, "loop"));
    assert.match(claude.state, /[/\\]loop[/\\]supervisor\.state\.json$/);
  });

  it("still lets --log override the one file", () => {
    const dir = tempDir();
    const explicit = join(dir, "elsewhere.log");
    const opts = parseArgs([...argv(dir, "claude"), "--log", explicit], { HOME: dir });
    assert.equal(opts.log, explicit);
  });
});

function exists(path) {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
