/**
 * Scheduling units the installer drops (T-20261010-013000).
 *
 * The loop is external to the board, so each bundle agent kind gets a scheduling unit
 * (launchd / systemd / cron), all merge-style and idempotent under an isolated
 * `--prefix` home. The units are *installed*, but a unit only starts when the user
 * loads it, so the installer prints the exact load command instead of running
 * `launchctl` / `systemctl` / `crontab`.
 *
 * The units name `taskctl run`, `taskctl pool` and `taskctl subscribe` — the loop ships
 * with the toolkit. What used to be
 * an agent-local copy of the execution body is gone (and a re-run removes one left by
 * an older install).
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { loadRoles } from "../../src/foundation/roles.mjs";
import { IS_POSIX, IS_WINDOWS, mergeEnv, prependPath, writeFakeCli } from "../helpers/cross-platform.mjs";
import { createInstallHarness } from "./helpers/install-harness.mjs";
import { buildNotificationSpec, dispatchNotification } from "../../scripts/install/templates/notify.mjs";

const { makeTempDir, kindConfigDirFor, runInstall, cleanup } = createInstallHarness({
  prefix: "meerkat-taskpanel-sched-",
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

after(cleanup);

function makeFakeCli(binDir, name) {
  return writeFakeCli(binDir, name, "process.exit(0);");
}

function installEnv(home, bin) {
  return mergeEnv(process.env, { MEERKAT_TASKPANEL_TARGET_HOME: home, PATH: prependPath(bin) });
}

// The taskd keepalive guard is skipped: it loads a real OS unit on install, and these
// cases are about the agent kind's *loop* units (which are written, never loaded — the rule
// the guard is the one exception to). `MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE` is the
// contract's test-only bypass; the guard's own cases live in `taskd-guard.test.mjs`.

/** Every scheduling artefact the installer is expected to drop for an agent kind. */
function scheduledPaths(home, agentDir, kind) {
  const base = join(home, agentDir);
  return {
    pingPlist: join(base, "scheduling", "launchd", "com.meerkat-taskpanel.ping.plist"),
    continuePlist: join(base, "scheduling", "launchd", "com.meerkat-taskpanel.continue.plist"),
    subscribePlist: join(base, "scheduling", "launchd", "com.meerkat-taskpanel.subscribe.plist"),
    sessionPlist: join(base, "scheduling", "launchd", "com.meerkat-taskpanel.session.plist"),
    pingService: join(base, "scheduling", "systemd", "meerkat-taskpanel-ping.service"),
    pingTimer: join(base, "scheduling", "systemd", "meerkat-taskpanel-ping.timer"),
    continueService: join(base, "scheduling", "systemd", "meerkat-taskpanel-continue.service"),
    continueTimer: join(base, "scheduling", "systemd", "meerkat-taskpanel-continue.timer"),
    subscribeService: join(base, "scheduling", "systemd", "meerkat-taskpanel-subscribe.service"),
    sessionService: join(base, "scheduling", "systemd", "meerkat-taskpanel-session.service"),
    cron: join(base, "scheduling", "cron", "meerkat-taskpanel.cron"),
    pingSchtasks: join(base, "scheduling", "schtasks", "meerkat-taskpanel-ping.xml"),
    continueSchtasks: join(base, "scheduling", "schtasks", "meerkat-taskpanel-continue.xml"),
    subscribeSchtasks: join(base, "scheduling", "schtasks", "meerkat-taskpanel-subscribe.xml"),
    sessionSchtasks: join(base, "scheduling", "schtasks", "meerkat-taskpanel-session.xml"),
  };
}

/** The scheduling *units* proper — the files a user loads into launchd / systemd / crontab. */
function unitPaths(home, agentDir, kind) {
  return scheduledPaths(home, agentDir, kind);
}

describe("install.sh: scheduling units", () => {
  it("--dry-run previews the destinations and writes nothing", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "claude");
    const run = runInstall(
      ["--target", "claude", "--prefix", home, "--dry-run"],
      mergeEnv(process.env, { PATH: prependPath(bin) }),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /scheduling[\\/]launchd[\\/]com\.meerkat-taskpanel\.ping\.plist/);
    assert.equal(existsSync(join(home, ".claude")), false, "dry run must not write");
  });

  it("installs launchd + systemd + cron for claude", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "claude");
    const run = runInstall(["--target", "claude", "--agent-name", "alice"], installEnv(home, bin));
    assert.equal(run.status, 0, run.stderr);

    const paths = scheduledPaths(home, ".claude", "claude");
    for (const [name, path] of Object.entries(paths)) {
      assert.ok(existsSync(path), `${name} missing at ${path}`);
    }

    // One loop log and one loop state, at the config root the harness pinned; the
    // state is no longer under the agent kind.
    const configDir = kindConfigDirFor(home);
    const logPath = join(configDir, "logs", "supervisor.log");
    const stateDir = join(configDir, "loop");
    const notifierPath = join(configDir, "notify.mjs");
    // An agent-only install has no materialized runtime tree, so the unit names the
    // checkout's CLI entry. A combined install (`--target all`, npm/npx) points
    // `MEERKAT_TASKPANEL_REPO` at `~/.meerkat-taskpanel` instead — same template.
    const cliPath = join(ROOT, "src", "cli", "index.mjs");

    // launchd — ping every 60s, continue every 600s, both one-shot `taskctl run`.
    const pingPlist = readFileSync(paths.pingPlist, "utf8");
    assert.match(pingPlist, /<key>StartInterval<\/key>\s*<integer>60<\/integer>/);
    assert.ok(pingPlist.includes(cliPath), "the ping unit names the CLI entry");
    assert.ok(!pingPlist.includes("<string>loop</string>"), "the flat CLI has no loop prefix");
    assert.ok(pingPlist.includes("<string>run</string>"), "the ping unit runs the top-level run command");
    assert.ok(pingPlist.includes("--ping-once"), "the ping unit runs the liveness pass only");
    assert.ok(!pingPlist.includes("--once"), "the retired --once is gone");
    assert.ok(pingPlist.includes(logPath), "the fixed log path must be rendered in");
    assert.ok(pingPlist.includes(stateDir), "the state directory is at the config root");
    assert.ok(!pingPlist.includes("--notify"), "ping emits no alerts, so it carries no notifier");

    const continuePlist = readFileSync(paths.continuePlist, "utf8");
    assert.match(continuePlist, /<key>StartInterval<\/key>\s*<integer>600<\/integer>/);
    assert.ok(continuePlist.includes("--continue-once"), "the continue unit runs the judgment turn only");
    assert.ok(
      continuePlist.includes(`<string>--notify</string>\n    <string>${notifierPath}</string>`),
      "the continue turn runs patrol+workflow, so it carries the notifier",
    );

    // The event daemon: a long-lived unit, not an interval one.
    const subscribePlist = readFileSync(paths.subscribePlist, "utf8");
    assert.ok(subscribePlist.includes("<string>subscribe</string>"), "the subscriber runs the top-level subscribe command");
    assert.match(subscribePlist, /<key>KeepAlive<\/key>\s*<true\/>/);
    // launchd never gives up; 10 s is its floor, not a policy this project chose.
    assert.match(subscribePlist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
    assert.doesNotMatch(subscribePlist, /<key>StartInterval<\/key>/, "a daemon has no interval");

    // The resident session pool: another daemon, and the loop's dispatcher.
    const sessionPlist = readFileSync(paths.sessionPlist, "utf8");
    assert.ok(sessionPlist.includes("<string>pool</string>"), "the pool runs the top-level pool command");
    assert.ok(sessionPlist.includes(cliPath), "the pool names the CLI entry");
    assert.match(sessionPlist, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(sessionPlist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
    assert.doesNotMatch(sessionPlist, /<key>StartInterval<\/key>/, "a daemon has no interval");
    assert.doesNotMatch(sessionPlist, /--allow-all-tools/, "the unit carries no tool switch");
    assert.ok(
      sessionPlist.includes(`<string>--notify</string>\n    <string>${notifierPath}</string>`),
      "the pool runs the tick, so it carries the notifier",
    );
    assert.ok(!subscribePlist.includes("--notify"), "subscribe emits no alerts, so it carries no notifier");

    // systemd — oneshot services driven by timers, plus the subscriber service.
    assert.match(readFileSync(paths.pingTimer, "utf8"), /OnUnitActiveSec=60s/);
    assert.match(readFileSync(paths.continueTimer, "utf8"), /OnUnitActiveSec=600s/);
    assert.match(readFileSync(paths.pingService, "utf8"), /Type=oneshot/);
    assert.match(readFileSync(paths.pingService, "utf8"), / run --ping-once/);
    assert.ok(!readFileSync(paths.pingService, "utf8").includes("--notify"), "the ping service carries no notifier");
    assert.match(readFileSync(paths.continueService, "utf8"), / run --continue-once/);
    assert.match(readFileSync(paths.continueService, "utf8"), / --notify/);
    assert.match(readFileSync(paths.sessionService, "utf8"), / pool .* --notify/);
    const subscribeService = readFileSync(paths.subscribeService, "utf8");
    assert.match(subscribeService, / subscribe /);
    assert.match(subscribeService, /Type=simple/);
    assert.match(subscribeService, /Restart=always/);
    // Restart in 2 s and never give up: an explicit zero interval writes the
    // intent down, and exit 78 (a permanent fault) is not restarted at all.
    assert.match(subscribeService, /RestartSec=2/);
    assert.match(subscribeService, /StartLimitIntervalSec=0/);
    assert.match(subscribeService, /RestartPreventExitStatus=78/);
    const sessionService = readFileSync(paths.sessionService, "utf8");
    assert.match(sessionService, / pool /);
    assert.match(sessionService, /Type=simple/);
    assert.match(sessionService, /Restart=always/);
    assert.match(sessionService, /RestartSec=2/);
    assert.match(sessionService, /StartLimitIntervalSec=0/);
    assert.match(sessionService, /RestartPreventExitStatus=78/);
    assert.doesNotMatch(sessionService, /--allow-all-tools/);

    // cron — a 1-minute ping line and a 10-minute continue line.
    const cron = readFileSync(paths.cron, "utf8");
    assert.match(cron, /^\* \* \* \* \* .* run --ping-once/m);
    assert.match(cron, /^\*\/10 \* \* \* \* .* run --continue-once/m);
    assert.doesNotMatch(cron, /^.*run --ping-once.*--notify/m, "the cron ping line carries no notifier");
    assert.match(cron, /^.*run --continue-once.*--notify/m, "the cron continue line carries the notifier");
    assert.ok(cron.includes(cliPath));
    assert.ok(!cron.includes("--patrol-only"));
    assert.doesNotMatch(cron, /supervisor\.mjs/, "the retired executor must not be named");

    // Windows Task Scheduler (schtasks) — user-mode XML templates (no UAC, IgnoreNew,
    // battery-safe, hidden window; RegistrationTrigger + LogonTrigger for periodic clocks).
    const pingSchtasks = readFileSync(paths.pingSchtasks, "utf8");
    const continueSchtasks = readFileSync(paths.continueSchtasks, "utf8");
    const subscribeSchtasks = readFileSync(paths.subscribeSchtasks, "utf8");
    const sessionSchtasks = readFileSync(paths.sessionSchtasks, "utf8");

    for (const [name, xml] of [
      ["pingSchtasks", pingSchtasks],
      ["continueSchtasks", continueSchtasks],
      ["subscribeSchtasks", subscribeSchtasks],
      ["sessionSchtasks", sessionSchtasks],
    ]) {
      assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/, `${name} runs interactively in user mode`);
      assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/, `${name} requires no UAC elevation`);
      assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/, `${name} prevents overlaps`);
      assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/, `${name} starts on battery`);
      assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/, `${name} continues on battery`);
      assert.match(xml, /<Hidden>true<\/Hidden>/, `${name} runs hidden without flashing a console`);
      assert.ok(xml.includes(`<WorkingDirectory>${configDir}</WorkingDirectory>`), `${name} sets WorkingDirectory`);
      assert.ok(xml.includes(cliPath), `${name} names the CLI entry`);
      assert.ok(xml.includes(logPath), `${name} carries the shared log path`);
      assert.ok(xml.includes(stateDir), `${name} carries the state dir`);
    }

    // Long-lived schtasks daemons: unbounded execution time + RestartOnFailure.
    for (const [name, xml] of [
      ["sessionSchtasks", sessionSchtasks],
      ["subscribeSchtasks", subscribeSchtasks],
    ]) {
      assert.match(xml, /<LogonTrigger>\s*<Enabled>true<\/Enabled>\s*<\/LogonTrigger>/, `${name} starts at logon`);
      assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/, `${name} has no execution time cap`);
      assert.match(xml, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>\s*<Count>999<\/Count>\s*<\/RestartOnFailure>/, `${name} restarts on failure`);
    }
    assert.match(sessionSchtasks, / pool --actor-kind claude --agent alice/);
    assert.ok(sessionSchtasks.includes(`--notify "${notifierPath}"`), "sessionSchtasks carries the notifier");
    assert.match(subscribeSchtasks, / subscribe --actor-kind claude --agent alice/);
    assert.ok(!subscribeSchtasks.includes("--notify"), "subscribeSchtasks carries no notifier");

    // Periodic schtasks clocks: RegistrationTrigger (immediate in current session) + LogonTrigger.
    for (const [name, xml, interval, limit] of [
      ["pingSchtasks", pingSchtasks, "PT1M", "PT5M"],
      ["continueSchtasks", continueSchtasks, "PT10M", "PT10M"],
    ]) {
      assert.match(
        xml,
        new RegExp(`<RegistrationTrigger>[\\s\\S]*?<Enabled>true</Enabled>[\\s\\S]*?<Repetition>[\\s\\S]*?<Interval>${interval}</Interval>[\\s\\S]*?<StopAtDurationEnd>false</StopAtDurationEnd>[\\s\\S]*?</Repetition>[\\s\\S]*?</RegistrationTrigger>`),
        `${name} activates periodic repetition immediately on registration`,
      );
      assert.match(
        xml,
        new RegExp(`<LogonTrigger>[\\s\\S]*?<Enabled>true</Enabled>[\\s\\S]*?<Repetition>[\\s\\S]*?<Interval>${interval}</Interval>[\\s\\S]*?<StopAtDurationEnd>false</StopAtDurationEnd>[\\s\\S]*?</Repetition>[\\s\\S]*?</LogonTrigger>`),
        `${name} activates periodic repetition on future logons`,
      );
      assert.match(xml, new RegExp(`<ExecutionTimeLimit>${limit}</ExecutionTimeLimit>`), `${name} bounds one-shot run`);
      assert.doesNotMatch(xml, /<RestartOnFailure>/, `${name} is a periodic clock, not a restart daemon`);
    }
    assert.match(pingSchtasks, / run --ping-once --actor-kind claude --agent alice/);
    assert.ok(!pingSchtasks.includes("--notify"), "pingSchtasks carries no notifier");
    assert.match(continueSchtasks, / run --continue-once --actor-kind claude --agent alice/);
    assert.ok(continueSchtasks.includes(`--notify "${notifierPath}"`), "continueSchtasks carries the notifier");

    // The unit carries the loop's *writer* identity: launchd/systemd/cron/schtasks start
    // with a minimal environment, so without `--agent` the writes would fall back
    // to the OS user. The claimable set is discovered separately.
    for (const [name, body] of [
      ["pingPlist", pingPlist],
      ["continuePlist", continuePlist],
      ["subscribePlist", subscribePlist],
      ["sessionPlist", sessionPlist],
      ["pingService", readFileSync(paths.pingService, "utf8")],
      ["continueService", readFileSync(paths.continueService, "utf8")],
      ["subscribeService", subscribeService],
      ["sessionService", sessionService],
      ["cron", cron],
      ["pingSchtasks", pingSchtasks],
      ["continueSchtasks", continueSchtasks],
      ["subscribeSchtasks", subscribeSchtasks],
      ["sessionSchtasks", sessionSchtasks],
    ]) {
      assert.match(body, /--agent[\s\S]{0,40}?alice/, `${name} must carry the writer identity`);
    }
    assert.doesNotMatch(
      readFileSync(join(kindConfigDirFor(home), ".env.claude"), "utf8"),
      /^MEERKAT_TASKPANEL_AGENTS=/m,
      "the retired scan-set key is not seeded",
    );

    for (const [name, path] of Object.entries(unitPaths(home, ".claude", "claude"))) {
      const body = readFileSync(path, "utf8");
      assert.ok(!body.includes("{{"), `${name} must be fully rendered`);
      assert.ok(!body.includes("supervisor.mjs"), `${name} must not name the retired executor`);
    }

    // The alert notifier is emitted beside the units, before they point at it:
    // executable, fully rendered, appending to the config root's alerts.log.
    assert.ok(existsSync(notifierPath), `the notifier must exist at ${notifierPath}`);
    const notifier = readFileSync(notifierPath, "utf8");
    assert.ok(!notifier.includes("{{"), "the notifier must be fully rendered");
    assert.ok(
      notifier.includes(JSON.stringify(join(configDir, "logs", "alerts.log"))),
      "the notifier appends to the config root's alerts.log",
    );
    if (IS_POSIX) {
      assert.ok(statSync(notifierPath).mode & 0o111, "the notifier must be executable (a unit runs it by path)");
    }

    // The loop's state directory exists even though no body is copied into it.
    assert.ok(existsSync(stateDir), "the state directory must exist after install");

    // The old topology is gone from a fresh install.
    for (const legacy of [
      join(home, ".claude", "scheduling", "launchd", "com.meerkat-taskpanel.poll.plist"),
      join(home, ".claude", "scheduling", "launchd", "com.meerkat-taskpanel.patrol.plist"),
      join(home, ".claude", "scheduling", "systemd", "meerkat-taskpanel-poll.timer"),
      join(home, ".claude", "scheduling", "systemd", "meerkat-taskpanel-patrol.timer"),
    ]) {
      assert.equal(existsSync(legacy), false, `legacy unit must not be written: ${legacy}`);
    }

    // The exact load command is printed, not run.
    assert.match(run.stdout + run.stderr, /launchctl|systemctl|crontab/);
    assert.match(run.stdout + run.stderr, /schtasks \/Create/);
  });

  it("the rendered notifier delivers the alert and always exits 0", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "claude");
    const run = runInstall(["--target", "claude", "--agent-name", "alice"], installEnv(home, bin));
    assert.equal(run.status, 0, run.stderr);

    const configDir = kindConfigDirFor(home);
    const notifier = join(configDir, "notify.mjs");
    // One alert arrives as JSON on stdin; the durable record is the contract's
    // floor and the desktop notification is best-effort (a headless host has no
    // notification centre — the script must not care).
    const alert = JSON.stringify({ kind: "test", message: "notify path check" });
    const delivered = spawnSync(process.execPath, [notifier], { input: alert, encoding: "utf8" });
    assert.equal(delivered.status, 0, delivered.stderr);
    const recorded = readFileSync(join(configDir, "logs", "alerts.log"), "utf8").trimEnd();
    assert.ok(recorded.endsWith(alert), `alerts.log must carry the alert verbatim: ${recorded}`);

    // "Always exit 0" holds for input that is not JSON at all — a failed or
    // unreadable alert must never fail the loop pass.
    const garbage = spawnSync(process.execPath, [notifier], { input: "not json at all", encoding: "utf8" });
    assert.equal(garbage.status, 0, garbage.stderr);
    assert.ok(
      readFileSync(join(configDir, "logs", "alerts.log"), "utf8").includes("not json at all"),
      "even unreadable input is appended before the exit",
    );
  });

  it("dispatches desktop notifications by platform (darwin, linux, win32) and degrades silently when unavailable", () => {
    const mac = buildNotificationSpec("darwin", { title: "sla_breach", body: "card TP-1 overdue" });
    assert.equal(mac.command, "/usr/bin/osascript");
    assert.equal(mac.args[0], "-e");
    assert.match(mac.args[1], /display notification "card TP-1 overdue" with title "Meerkat" subtitle "sla_breach"/);

    const linux = buildNotificationSpec("linux", { title: "sla_breach", body: "card TP-1 overdue" });
    assert.equal(linux.command, "notify-send");
    assert.deepEqual(linux.args, ["--app-name=Meerkat", "--", "Meerkat: sla_breach", "card TP-1 overdue"]);

    const win = buildNotificationSpec("win32", { title: "sla <breach>", body: "card & alert", env: { PATH: "C:\\Windows" } });
    assert.equal(win.command, "powershell.exe");
    assert.ok(win.args.includes("-NoProfile"));
    assert.ok(win.args.includes("-WindowStyle"));
    assert.equal(win.options.windowsHide, true);
    assert.equal(win.options.env.MEERKAT_NOTIFY_TITLE, "sla <breach>");
    assert.equal(win.options.env.MEERKAT_NOTIFY_BODY, "card & alert");
    assert.match(win.args.at(-1), /ToastNotificationManager/);
    assert.match(win.args.at(-1), /SecurityElement\]::Escape/);

    assert.equal(buildNotificationSpec("freebsd", { title: "t", body: "b" }), null);

    // Mocked spawn confirms dispatch on all 3 platforms and silent degradation on error/ENOENT.
    const seen = [];
    for (const platform of ["darwin", "linux", "win32"]) {
      const ok = dispatchNotification({
        platform,
        title: "t",
        body: "b",
        spawn: (command, args, options) => {
          seen.push({ platform, command, args, options });
          return { status: 0, error: null };
        },
      });
      assert.equal(ok.dispatched, true, platform);
    }
    assert.deepEqual(seen.map((s) => s.command), ["/usr/bin/osascript", "notify-send", "powershell.exe"]);

    const missing = dispatchNotification({
      platform: "linux",
      title: "t",
      body: "b",
      spawn: () => ({ status: null, error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) }),
    });
    assert.equal(missing.dispatched, false);

    const throwing = dispatchNotification({
      platform: "win32",
      title: "t",
      body: "b",
      spawn: () => {
        throw new Error("powershell unavailable");
      },
    });
    assert.equal(throwing.dispatched, false);
    assert.equal(dispatchNotification({ platform: "freebsd", title: "t", body: "b" }).dispatched, false);
  });

  it("orders the taskd guard between the server and the agent kind's units (TP-0549)", () => {
    // A combined install: the guard step runs after the server tree and *before* the
    // agent kind writes/loads its loop units. A skipped guard is still a step in the
    // sequence — this suite never loads a real OS unit.
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "claude");
    const run = runInstall(
      ["--target", "server,claude", "--prefix", home],
      { ...installEnv(home, bin), MEERKAT_TASKPANEL_SKIP_WEB_BUILD: "1" },
    );
    assert.equal(run.status, 0, run.stderr);

    const serverAt = run.stdout.indexOf("install.sh: server");
    const guardAt = run.stdout.indexOf("taskd guard: skipped");
    const unitsAt = run.stdout.indexOf("claude: scheduling units installed under");
    assert.ok(serverAt !== -1 && guardAt !== -1 && unitsAt !== -1, run.stdout);
    assert.ok(serverAt < guardAt, "the server tree exists before the guard step");
    assert.ok(guardAt < unitsAt, "the board is owned before the agent kind's units are installed");
  });

  it("installs codex units", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "codex");
    const run = runInstall(["--target", "codex", "--agent-name", "alice"], installEnv(home, bin));
    assert.equal(run.status, 0, run.stderr);

    const paths = scheduledPaths(home, ".codex", "codex");
    assert.ok(existsSync(paths.pingPlist), "codex scheduling units missing");
  });

  it("installs pi units", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "pi", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);

    const paths = scheduledPaths(home, ".agents", "pi");
    assert.ok(existsSync(paths.pingPlist), "pi scheduling units missing");
    assert.ok(existsSync(join(kindConfigDirFor(home), ".env.pi")), "pi config missing");
  });

  it("--no-automation skips every codex automation artefact", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "codex");
    const run = runInstall(
      ["--target", "codex", "--agent-name", "alice", "--no-automation"],
      installEnv(home, bin),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(join(home, ".codex", "scheduling")), false);
    assert.equal(existsSync(join(home, ".codex", "meerkat-taskpanel-claim.sh")), false);
    // The skill, AGENTS.md and shim are unaffected.
    assert.ok(existsSync(join(home, ".codex", "skills", "meerkat-cli", "SKILL.md")));
    assert.ok(existsSync(join(home, ".codex", "AGENTS.md")));
  });

  it("the bypass's environment form skips exactly the same artefacts through the dispatcher", () => {
    // `MEERKAT_TASKPANEL_NO_AUTOMATION=1` is the environment spelling of
    // `--no-automation` (docs/ops/install.md). It travels through install.sh, so the
    // dispatcher must not overwrite the caller's value with its own empty one —
    // the failure that would make the documented form skip nothing.
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "codex");
    const run = runInstall(
      ["--target", "codex", "--agent-name", "alice"],
      { ...installEnv(home, bin), MEERKAT_TASKPANEL_NO_AUTOMATION: "1" },
    );

    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(join(home, ".codex", "scheduling")), false, "no scheduling units");
    assert.equal(existsSync(join(home, ".codex", "meerkat-taskpanel-claim.sh")), false, "no claim trigger");
    assert.ok(existsSync(join(home, ".codex", "skills", "meerkat-cli", "SKILL.md")), "the skill is unaffected");
  });

  it("is idempotent: a re-run changes no scheduling file", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "claude");
    const env = installEnv(home, bin);
    assert.equal(runInstall(["--target", "claude", "--agent-name", "alice"], env).status, 0);

    const paths = scheduledPaths(home, ".claude", "claude");
    const before = readFileSync(paths.pingPlist, "utf8");
    const again = runInstall(["--target", "claude", "--agent-name", "alice"], env);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(paths.pingPlist, "utf8"), before);
  });

  it("writes no scan-set key — the claimable set is discovered — and keeps operator keys", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "claude");
    const env = installEnv(home, bin);
    assert.equal(runInstall(["--target", "claude", "--agent-name", "alice"], env).status, 0);

    const configPath = join(kindConfigDirFor(home), ".env.claude");
    const text = readFileSync(configPath, "utf8");
    assert.doesNotMatch(text, /^MEERKAT_TASKPANEL_AGENTS=/m, "the retired key is not seeded");
    assert.match(text, /^MEERKAT_TASKPANEL_AGENT_KIND_ORDER=claude$/m);

    // A key the installer does not own is the operator's; a reinstall keeps it.
    writeFileSync(configPath, `${text}MEERKAT_TASKPANEL_AGENTS=Jobs,Linus,Turing\n`, "utf8");
    assert.equal(runInstall(["--target", "claude", "--agent-name", "alice"], env).status, 0);
    assert.match(
      readFileSync(configPath, "utf8"),
      /^MEERKAT_TASKPANEL_AGENTS=Jobs,Linus,Turing$/m,
      "a hand-written key survives a reinstall",
    );
  });
});

// ---------------------------------------------------------------------------
// The team skills: all loop platforms get interactive skills & all role skills;
// `director` remains primary-kind only (TP-0760).
//
// `meerkat-chat`, `meerkat-setup`, `coding-init` and every role skill
// (`developer`, `tester`, `reviewer`, `worker`) install on every loop kind in
// `--target` (`claude`, `codex`, `pi`, `antigravity`), with native agent
// definitions generated on `claude`, `codex` and `pi`. Only `director` stays on
// the primary kind. Install location no longer decides routing.
//
// The skill carries decisions, not an execution body: `taskctl run` is the body.
// ---------------------------------------------------------------------------

/** Agent kinds the installer can place a skill in, the dot-directory, and the CLI name. */
const LOOP_KINDS = [
  ["claude", ".claude", "claude"],
  ["codex", ".codex", "codex"],
  ["pi", ".agents", "pi"],
  ["antigravity", ".gemini/config", "agy"],
];

/** Native agent definition paths for kinds that support them. */
const NATIVE_AGENT_LOCATIONS = [
  ["claude", ".claude/agents", "md"],
  ["codex", ".codex/agents", "toml"],
  ["pi", ".pi/agent/agents", "md"],
];

/** A PATH carrying a fake CLI for every loop kind, so an --target all run is quiet. */
function allKindsEnv(home) {
  const bin = makeTempDir();
  for (const [, , cli] of LOOP_KINDS) makeFakeCli(bin, cli);
  return installEnv(home, bin);
}

describe("install.sh: the team skills' distribution", () => {
  const INTERACTIVE_SKILLS = ["meerkat-chat", "meerkat-setup", "coding-init"];
  const ROLE_SKILLS = ["developer", "tester", "reviewer", "worker"];
  for (const [kind, agentDir, cli] of LOOP_KINDS) {
    it(`installs the team skills for ${kind}`, () => {
      const home = makeTempDir();
      const bin = makeTempDir();
      makeFakeCli(bin, cli);
      const run = runInstall(["--target", kind], installEnv(home, bin));
      assert.equal(run.status, 0, run.stderr);

      const dest = join(home, agentDir, "skills", "director");
      assert.ok(existsSync(join(dest, "SKILL.md")), `${kind}: the director's SKILL.md must land`);
      assert.equal(
        existsSync(join(dest, "references", "operation.md")),
        false,
        `${kind}: the operator mechanics are not the director's`,
      );

      const chat = join(home, agentDir, "skills", "meerkat-chat");
      assert.ok(existsSync(join(chat, "SKILL.md")), `${kind}: the human console's SKILL.md must land`);
      assert.ok(existsSync(join(chat, "references", "console.md")), `${kind}: its references must land`);
      for (const role of ROLE_SKILLS) {
        const roleDir = join(home, agentDir, "skills", role);
        assert.ok(existsSync(join(roleDir, "SKILL.md")), `${kind}: the ${role} skill must land`);
        assert.ok(existsSync(join(roleDir, "role.json")), `${kind}: ${role} role.json must land`);
      }

      // The director is a charter, not an execution body.
      for (const retired of ["manifest.txt", "scripts", "templates", "src", "body"]) {
        assert.equal(
          existsSync(join(dest, retired)),
          false,
          `${kind}: the director skill must not carry ${retired}`,
        );
      }
      assert.equal(
        existsSync(join(home, agentDir, "meerkat-taskpanel", "scripts")),
        false,
        `${kind}: no execution body may be copied into the agent directory`,
      );
      assert.ok(
        existsSync(join(home, agentDir, "bin", IS_WINDOWS ? "taskctl.cmd" : "taskctl")),
        `${kind}: the taskctl shim must land`,
      );

      const setup = join(home, agentDir, "skills", "meerkat-setup");
      assert.ok(existsSync(setup), `${kind}: meerkat-setup must land`);
      assert.ok(existsSync(join(setup, "scripts", "detect.mjs")), `${kind}: the setup scripts must land`);
      assert.ok(existsSync(join(setup, "evals", "evals.json")), `${kind}: the setup evals must land`);
      const codingInit = join(home, agentDir, "skills", "coding-init");
      assert.ok(existsSync(join(codingInit, "SKILL.md")), `${kind}: coding-init must land`);
      assert.ok(
        existsSync(join(codingInit, "scripts", "security-tools.mjs")),
        `${kind}: the coding-init toolchain check must land`,
      );
      assert.equal(
        existsSync(join(setup, "assets", "team")),
        false,
        `${kind}: role prose lives in the standalone role skills, not a team template`,
      );
    });
  }

  it("--target all installs interactive skills, all role skills and native definitions across all loop kinds, with director primary-only", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "all", "--no-server", "--prefix", home], allKindsEnv(home));
    assert.equal(run.status, 0, run.stderr);

    assert.match(run.stdout, /install\.sh: primary agent kind: claude/);
    assert.match(run.stdout, /install\.sh: roles:/);

    // director lands on primaryKind (claude) only.
    assert.ok(existsSync(join(home, ".claude", "skills", "director", "SKILL.md")), ".claude must carry director");
    for (const [, agentDir] of LOOP_KINDS.filter(([kind]) => kind !== "claude")) {
      assert.equal(
        existsSync(join(home, agentDir, "skills", "director")),
        false,
        `${agentDir} must not receive director: only primaryKind gets director`,
      );
    }

    // Board skill, interactive skills and all 4 role skills land on every loop kind.
    for (const [kind, agentDir] of LOOP_KINDS) {
      for (const skill of ["meerkat-cli", ...INTERACTIVE_SKILLS, ...ROLE_SKILLS]) {
        assert.ok(
          existsSync(join(home, agentDir, "skills", skill, "SKILL.md")),
          `${kind} (${agentDir}) must carry ${skill}`,
        );
      }
    }

    // Native agent definitions for all 4 roles are generated on claude, codex, pi.
    for (const [kind, nativeDir, ext] of NATIVE_AGENT_LOCATIONS) {
      for (const role of ROLE_SKILLS) {
        assert.ok(
          existsSync(join(home, nativeDir, `${role}.${ext}`)),
          `${kind} must carry native agent definition ${role}.${ext}`,
        );
      }
    }

    // loadRoles() discovers all 4 roles with installedOn covering every installed loop platform.
    const discovered = loadRoles({ home, primaryKind: "claude" });
    assert.equal(discovered.ok, true);
    assert.deepEqual(
      discovered.roles.map((r) => r.id).sort(),
      [...ROLE_SKILLS].sort(),
    );
    for (const role of discovered.roles) {
      assert.deepEqual(
        role.installedOn,
        ["claude", "codex", "pi", "antigravity"],
        `role ${role.id} installedOn must cover all 4 loop platforms`,
      );
    }

    assert.equal(existsSync(join(home, ".openclaw")), false, ".openclaw is not an install target");
  });

  it("--target codex,pi makes codex the primary kind and installs interactive + role skills on both", () => {
    const home = makeTempDir();
    const run = runInstall(
      ["--target", "codex,pi", "--no-server", "--prefix", home],
      allKindsEnv(home),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /install\.sh: primary agent kind: codex/);

    // director lands on primary kind (codex) only.
    assert.ok(existsSync(join(home, ".codex", "skills", "director", "SKILL.md")), ".codex director");
    assert.equal(existsSync(join(home, ".agents", "skills", "director")), false, ".agents must not carry director");

    // Interactive skills + all 4 role skills + native definitions land on both codex and pi.
    for (const skill of [...INTERACTIVE_SKILLS, ...ROLE_SKILLS]) {
      assert.ok(existsSync(join(home, ".codex", "skills", skill, "SKILL.md")), `.codex ${skill}`);
      assert.ok(existsSync(join(home, ".agents", "skills", skill, "SKILL.md")), `.agents ${skill}`);
    }
    for (const role of ROLE_SKILLS) {
      assert.ok(existsSync(join(home, ".codex", "agents", `${role}.toml`)), `codex native ${role}.toml`);
      assert.ok(existsSync(join(home, ".pi", "agent", "agents", `${role}.md`)), `pi native ${role}.md`);
    }

    const discovered = loadRoles({ home, primaryKind: "codex" });
    for (const role of discovered.roles) {
      assert.deepEqual(role.installedOn, ["codex", "pi"], `role ${role.id} installedOn must match installed targets`);
    }

    assert.equal(existsSync(join(home, ".claude")), false, "claude is not in --target");
    assert.equal(existsSync(join(home, ".gemini")), false, "antigravity is not in --target");
  });

  it("an upgrade keeps existing copies and installs role + interactive skills across all loop kinds in --target", () => {
    const home = makeTempDir();
    const env = allKindsEnv(home);
    assert.equal(runInstall(["--target", "codex", "--no-server", "--prefix", home], env).status, 0);

    const again = runInstall(["--target", "all", "--no-server", "--prefix", home], env);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already installed: .*\.codex[/\\]skills[/\\]developer/, "the codex copy is kept");
    for (const [, agentDir] of LOOP_KINDS) {
      for (const skill of [...INTERACTIVE_SKILLS, ...ROLE_SKILLS]) {
        assert.ok(
          existsSync(join(home, agentDir, "skills", skill, "SKILL.md")),
          `${agentDir} receives ${skill} on --target all upgrade`,
        );
      }
    }
    assert.ok(
      existsSync(join(home, ".claude", "skills", "director", "SKILL.md")),
      "director lands on the primary kind",
    );
    assert.match(again.stderr, /install\.sh: note: director also exists on codex/);
  });

  it("refreshes existing interactive team skills on a non-primary kind, while keeping director primary-only", () => {
    const home = makeTempDir();
    const env = allKindsEnv(home);
    assert.equal(runInstall(["--target", "codex", "--no-server", "--prefix", home], env).status, 0);

    // Plant stale content in codex's copies before switching primary kind to claude.
    for (const skill of ["director", "meerkat-chat", "meerkat-setup", "coding-init"]) {
      writeFileSync(join(home, ".codex", "skills", skill, "SKILL.md"), "# stale\n", "utf8");
    }

    const run = runInstall(["--target", "all", "--no-server", "--force", "--prefix", home], env);
    assert.equal(run.status, 0, run.stderr);
    for (const skill of ["meerkat-chat", "meerkat-setup", "coding-init"]) {
      assert.notEqual(
        readFileSync(join(home, ".codex", "skills", skill, "SKILL.md"), "utf8"),
        "# stale\n",
        `codex's existing ${skill} copy must be refreshed on --force`,
      );
    }
    assert.equal(
      readFileSync(join(home, ".codex", "skills", "director", "SKILL.md"), "utf8"),
      "# stale\n",
      "non-primary director copy is left untouched",
    );
    assert.match(run.stderr, /install\.sh: note: director also exists on codex/);
    assert.doesNotMatch(run.stderr, /meerkat-chat.*also exists on codex/);
  });

  it("restores missing role skills onto every loop kind in --target on upgrade", () => {
    const home = makeTempDir();
    const env = allKindsEnv(home);
    assert.equal(runInstall(["--target", "codex", "--no-server", "--prefix", home], env).status, 0);

    for (const role of ["tester", "reviewer", "worker"]) {
      rmSync(join(home, ".codex", "skills", role), { recursive: true, force: true });
    }
    const run = runInstall(["--target", "all", "--no-server", "--prefix", home], env);
    assert.equal(run.status, 0, run.stderr);

    for (const [, agentDir] of LOOP_KINDS) {
      for (const role of ROLE_SKILLS) {
        assert.ok(
          existsSync(join(home, agentDir, "skills", role, "SKILL.md")),
          `${role} is present on ${agentDir}`,
        );
      }
    }
  });

  it("reports a role copy outside --target and never writes outside --target", () => {
    const home = makeTempDir();
    const env = allKindsEnv(home);
    assert.equal(runInstall(["--target", "codex", "--no-server", "--prefix", home], env).status, 0);

    const run = runInstall(
      ["--target", "claude", "--no-server", "--prefix", home, "--dry-run"],
      env,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /developer .*codex.*not in --target/);
    assert.equal(run.stdout.includes(join(home, ".codex", "skills", "developer")), false, "no cross-target write");
    assert.ok(
      run.stdout.includes(join(home, ".claude", "skills", "developer")),
      "claude (in --target) receives developer",
    );
    assert.ok(
      run.stdout.includes(join(home, ".claude", "skills", "director")),
      "the director is still previewed for the primary kind",
    );
  });

  it("refreshes every copy of a role across all loop kinds in --target", () => {
    const home = makeTempDir();
    const env = allKindsEnv(home);
    assert.equal(runInstall(["--target", "claude", "--no-server", "--prefix", home], env).status, 0);

    const codexCopy = join(home, ".codex", "skills", "developer");
    mkdirSync(dirname(codexCopy), { recursive: true });
    cpSync(join(home, ".claude", "skills", "developer"), codexCopy, { recursive: true });

    const run = runInstall(
      ["--target", "all", "--no-server", "--prefix", home, "--dry-run"],
      env,
    );
    assert.equal(run.status, 0, run.stderr);
    for (const [, agentDir] of LOOP_KINDS) {
      assert.ok(run.stdout.includes(join(home, agentDir, "skills", "developer")), `${agentDir} copy previewed`);
    }
  });

  it("copies the director and role skills even under --link, which names the board skill only", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "claude");
    const run = runInstall(["--target", "claude", "--link"], installEnv(home, bin));
    assert.equal(run.status, 0, run.stderr);

    const board = join(home, ".claude", "skills", "meerkat-cli");

    // The board skill is the one --link names: a symlink, because the docs recommend it
    // for a checkout (the wrapper resolves the CLI relative to itself).
    assert.ok(lstatSync(board).isSymbolicLink(), "--link must symlink the board skill");

    // The director and roles must be real directories. A symlinked skill would put the
    // checkout back into the load path of the very thing the split exists to avoid.
    for (const skill of [
      "director",
      "meerkat-chat",
      "developer",
      "tester",
      "reviewer",
      "worker",
    ]) {
      const dir = join(home, ".claude", "skills", skill);
      assert.ok(lstatSync(dir).isDirectory(), `--link must NOT symlink ${skill}`);
      assert.equal(lstatSync(dir).isSymbolicLink(), false);
      assert.ok(existsSync(join(dir, "SKILL.md")));
    }
  });

  it("--dry-run announces the director and role skills and writes nothing", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeCli(bin, "claude");
    const run = runInstall(
      ["--target", "claude", "--prefix", home, "--dry-run"],
      mergeEnv(process.env, { PATH: prependPath(bin) }),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.ok(
      run.stdout.includes(join(home, ".claude", "skills", "director")),
      "the dry run must preview the director's destination",
    );
    assert.ok(
      run.stdout.includes(join(home, ".claude", "skills", "tester")),
      "the dry run must preview a role skill's destination",
    );
    assert.ok(
      run.stdout.includes(join(home, ".claude", "skills", "meerkat-chat")),
      "the dry run must preview the human console's destination",
    );
    assert.equal(existsSync(join(home, ".claude")), false, "a dry run must not write");
  });
});
