/**
 * The interactive installer wizard.
 *
 * The helpers are pure Node.js ESM exports in `scripts/install/lib/wizard.mjs`
 * (no top-level side effects), so every unit case imports the module directly
 * with synthetic prompt streams. `--interactive` is the deterministic end-to-end
 * hook: it forces the wizard even on a pipe, so no pty is needed.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  createLineReader,
  runWizard,
  wizardInt,
  wizardMenu,
  wizardMulti,
  wizardShouldRun,
  wizardSupervisorDefault,
  wizardTargets,
  wizardText,
  wizardYesNo,
} from "../../scripts/install/lib/wizard.mjs";
import { launcherFileName } from "../../scripts/install/lib/server-install.mjs";
import { createInstallHarness } from "./helpers/install-harness.mjs";

const harness = createInstallHarness({ prefix: "meerkat-taskpanel-wizard-" });
after(() => harness.cleanup());

function makeIo(input = "", extra = {}) {
  let stderr = "";
  return {
    io: {
      readLine: createLineReader(input),
      writeErr: (s) => { stderr += s; },
      home: "/home/tester",
      ...extra,
    },
    get stderr() {
      return stderr;
    },
  };
}

const KIND_BY_DIR = { ".claude": "claude", ".codex": "codex", ".agents": "pi" };

function configOf(home, agentDir) {
  const kind = KIND_BY_DIR[agentDir] ?? agentDir;
  const path = join(harness.kindConfigDirFor(home), `.env.${kind}`);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

describe("wizardSupervisorDefault — the menu's prefilled answer", () => {
  it("is enable when nothing was chosen, and keeps `none` as the explicit opt-out", () => {
    assert.equal(wizardSupervisorDefault(""), "enable");
    assert.equal(wizardSupervisorDefault("none"), "none");
    for (const action of ["enable", "disable", "status"]) {
      assert.equal(wizardSupervisorDefault(action), action);
    }
  });
});

describe("wizardShouldRun — the one trigger decision", () => {
  it("starts for no arguments on a terminal", () => {
    assert.equal(wizardShouldRun({ noArgs: true, stdinIsTTY: true }), true);
  });

  it("never starts when stdin is not a terminal", () => {
    assert.equal(wizardShouldRun({ noArgs: true, stdinIsTTY: false }), false);
  });

  it("--interactive forces it even without a terminal", () => {
    assert.equal(wizardShouldRun({ interactive: true, noArgs: false, stdinIsTTY: false }), true);
  });

  it("--yes wins over --interactive", () => {
    assert.equal(wizardShouldRun({ interactive: true, yes: true, noArgs: false, stdinIsTTY: true }), false);
  });

  it("--dry-run never prompts", () => {
    assert.equal(wizardShouldRun({ interactive: true, dryRun: true, noArgs: false, stdinIsTTY: true }), false);
    assert.equal(wizardShouldRun({ dryRun: true, noArgs: true, stdinIsTTY: true }), false);
  });

  it("a flagged invocation without -i keeps the legacy path", () => {
    assert.equal(wizardShouldRun({ noArgs: false, stdinIsTTY: true }), false);
  });
});

describe("wizardYesNo", () => {
  const ask = (input, dflt = "yes") => {
    const bag = makeIo(input);
    const res = wizardYesNo("Proceed?", dflt, bag.io);
    return { out: res.value ?? "", code: res.cancelled ? 2 : 0, stderr: bag.stderr };
  };

  it("a blank line accepts the default", () => {
    assert.deepEqual(ask("\n").out, "yes");
    assert.deepEqual(ask("\n", "no").out, "no");
  });

  it("accepts y/yes/1 and n/no/0 case-insensitively", () => {
    assert.equal(ask("y\n").out, "yes");
    assert.equal(ask("YES\n").out, "yes");
    assert.equal(ask("1\n").out, "yes");
    assert.equal(ask("N\n").out, "no");
    assert.equal(ask("no\n").out, "no");
    assert.equal(ask("0\n").out, "no");
  });

  it("re-prompts after an invalid answer", () => {
    const result = ask("maybe\ny\n");
    assert.equal(result.code, 0);
    assert.equal(result.out, "yes");
    assert.match(result.stderr, /Please answer y or n/);
  });

  it("q cancels with status 2", () => {
    assert.equal(ask("q\n").code, 2);
  });

  it("EOF cancels with status 2 instead of looping", () => {
    const result = ask("");
    assert.equal(result.code, 2);
    assert.equal(result.out, "");
    assert.match(result.stderr, /Proceed\?/);
  });
});

describe("wizardInt", () => {
  const ask = (input, dflt = 60, min = 1) => {
    const bag = makeIo(input);
    const res = wizardInt("Seconds", dflt, min, bag.io);
    return { out: res.value ?? "", code: res.cancelled ? 2 : 0, stderr: bag.stderr };
  };

  it("a blank line accepts the default", () => {
    assert.equal(ask("\n").out, "60");
  });

  it("accepts a positive whole number", () => {
    assert.equal(ask("30\n").out, "30");
  });

  it("rejects zero, negatives, words and overflow, then accepts the retry", () => {
    for (const bad of ["0\n", "-1\n", "abc\n", "99999999999999999999\n"]) {
      const result = ask(`${bad}15\n`);
      assert.equal(result.code, 0, `${bad} should not cancel`);
      assert.equal(result.out, "15", `${bad} should re-prompt`);
      assert.match(result.stderr, /whole number|positive|>=\s*1/);
    }
  });

  it("honours a minimum above 1", () => {
    assert.equal(ask("5\n8\n", 10, 8).out, "8");
  });

  it("EOF cancels with status 2", () => {
    assert.equal(ask("").code, 2);
  });
});

describe("wizardText", () => {
  const ask = (prompt, dflt, kind, input) => {
    const bag = makeIo(input);
    const res = wizardText(prompt, dflt, kind, bag.io);
    return { out: res.value ?? "", code: res.cancelled ? 2 : 0, stderr: bag.stderr };
  };

  it("a blank line accepts the default", () => {
    assert.equal(ask("Name", "alice", "plain", "\n").out, "alice");
  });

  it("expands only a leading ~ or ~/", () => {
    assert.equal(ask("Home", "/tmp", "path", "~\n").out, "/home/tester");
    assert.equal(ask("Home", "/tmp", "path", "~/board\n").out, "/home/tester/board");
    assert.equal(ask("Home", "/tmp", "path", "~bob/x\n").out, "~bob/x");
  });

  it("trims surrounding whitespace", () => {
    assert.equal(ask("Name", "alice", "name", "  bob  \n").out, "bob");
  });

  it("a name treats q as a literal value", () => {
    const result = ask("Name", "alice", "name", "q\n");
    assert.equal(result.code, 0);
    assert.equal(result.out, "q");
  });

  it("q cancels a path question", () => {
    assert.equal(ask("Home", "/tmp", "path", "q\n").code, 2);
  });

  it("EOF cancels", () => {
    assert.equal(ask("Name", "alice", "plain", "").code, 2);
  });
});

describe("wizardMenu", () => {
  const ask = (input) => {
    const bag = makeIo(input);
    const res = wizardMenu(
      "auto",
      [
        { key: "auto", label: "auto-detect" },
        { key: "launchd", label: "launchd" },
        { key: "cron", label: "cron" },
      ],
      bag.io,
    );
    return { out: res.value ?? "", code: res.cancelled ? 2 : 0, stderr: bag.stderr };
  };

  it("renders numbered choices on stderr", () => {
    const result = ask("\n");
    assert.equal(result.code, 0);
    assert.match(result.stderr, /1\) auto-detect/);
    assert.match(result.stderr, /3\) cron/);
    assert.equal(result.out, "auto");
  });

  it("accepts an index or the key", () => {
    assert.equal(ask("2\n").out, "launchd");
    assert.equal(ask("cron\n").out, "cron");
  });

  it("re-prompts after an invalid index", () => {
    const result = ask("9\n3\n");
    assert.equal(result.out, "cron");
    assert.match(result.stderr, /Please choose 1-3/);
  });

  it("q and EOF cancel", () => {
    assert.equal(ask("q\n").code, 2);
    assert.equal(ask("").code, 2);
  });
});

describe("wizardMulti", () => {
  const ask = (input, dflt = "claude") => {
    const bag = makeIo(input);
    const res = wizardMulti(
      dflt,
      [
        { key: "claude", label: "Claude" },
        { key: "codex", label: "Codex" },
        { key: "pi", label: "Pi" },
      ],
      bag.io,
    );
    return { out: res.value ?? "", code: res.cancelled ? 2 : 0, stderr: bag.stderr };
  };

  it("a blank line accepts the default", () => {
    assert.equal(ask("\n").out, "claude");
  });

  it("accepts indices and keys in one comma-separated line", () => {
    assert.equal(ask("1,3\n").out, "claude,pi");
    assert.equal(ask("codex, pi\n").out, "codex,pi");
  });

  it("all and * select every entry in menu order", () => {
    assert.equal(ask("all\n").out, "claude,codex,pi");
    assert.equal(ask("*\n").out, "claude,codex,pi");
  });

  it("de-duplicates", () => {
    assert.equal(ask("1,1,2\n").out, "claude,codex");
  });

  it("rejects the whole line when any token is invalid", () => {
    const result = ask("bogus,1\n2\n");
    assert.equal(result.out, "codex");
    assert.match(result.stderr, /Unknown choice/);
  });

  it("re-prompts when nothing is selected", () => {
    const result = ask(",\n1\n");
    assert.equal(result.out, "claude");
    assert.match(result.stderr, /Select at least one/);
  });

  it("q and EOF cancel", () => {
    assert.equal(ask("q\n").code, 2);
    assert.equal(ask("").code, 2);
  });
});

describe("wizardTargets — two-step target selection", () => {
  const ask = (opts, input) => {
    const bag = makeIo(input);
    const res = wizardTargets(opts, bag.io);
    return { out: res.value ?? "", code: res.cancelled ? 2 : 0, stderr: bag.stderr };
  };

  it("full install: the server plus the selected agent kinds", () => {
    const result = ask({ defaultMode: "full", defaultAgents: "claude,codex,pi", noServer: false, prefix: "/tmp/home" }, "\n\n");
    assert.equal(result.code, 0);
    assert.equal(result.out, "server,claude,codex,pi");
    assert.match(result.stderr, /Install mode/);
    assert.match(result.stderr, /full install/);
  });

  it("skills only: the agent kinds, no server", () => {
    assert.equal(ask({ defaultMode: "skills", defaultAgents: "claude", noServer: false, prefix: "/tmp/home" }, "\n\n").out, "claude");
  });

  it("server only: skips the agent question", () => {
    const result = ask({ defaultMode: "server", defaultAgents: "claude", noServer: false, prefix: "/tmp/home" }, "\n");
    assert.equal(result.out, "server");
    assert.doesNotMatch(result.stderr, /Agent kinds/);
  });

  it("maps the mode and agent indices", () => {
    const result = ask({ defaultMode: "skills", defaultAgents: "claude", noServer: false, prefix: "/tmp/home" }, "1\n1,2\n");
    assert.equal(result.out, "server,claude,codex");
  });

  it("--no-server skips the mode question and installs agent skills", () => {
    const result = ask({ defaultMode: "full", defaultAgents: "claude", noServer: true, prefix: "/tmp/home" }, "\n");
    assert.equal(result.out, "claude");
    assert.match(result.stderr, /--no-server/);
    assert.doesNotMatch(result.stderr, /Install mode/);
  });

  it("server is not an agent choice", () => {
    const result = ask({ defaultMode: "skills", defaultAgents: "claude", noServer: false, prefix: "/tmp/home" }, "\nserver\n1\n");
    assert.equal(result.out, "claude");
    assert.match(result.stderr, /Unknown choice: server/);
  });

  it("offers the three personal-assistant skill hosts by name and index", () => {
    assert.equal(ask({ defaultMode: "skills", defaultAgents: "openclaw", noServer: false, prefix: "/tmp/home" }, "\n\n").out, "openclaw");
    const hosts = ask({ defaultMode: "skills", defaultAgents: "claude", noServer: false, prefix: "/tmp/home" }, "\n4,5,6\n");
    assert.equal(hosts.out, "openclaw,workbuddy,doubao-gui");
    assert.match(hosts.stderr, /skill host/);
  });
});

describe("runWizard — prefills", () => {
  // prefix, mode, agents, human, link, claim, recover, workflow, continue, supervisor
  const blanks = "\n\n\n\n\n\n\n\n\n\n";

  it("defaults the human name to the OS user", () => {
    const bag = makeIo(blanks, {
      env: { HOME: "/home/tester", USER: "tester", LOGNAME: "tester", MEERKAT_TASKPANEL_SUPERVISOR: "none" },
    });
    const res = runWizard({ prefixHome: "/tmp/home", target: "claude" }, bag.io);
    assert.equal(res.cancelled, false);
    assert.equal(res.values.humanName, "tester");
  });

  it("leaves the parsed agent name untouched (it is no longer asked)", () => {
    const state = { prefixHome: "/tmp/home", target: "claude", agentName: "bob" };
    const bag = makeIo(blanks, {
      env: { HOME: "/home/tester", USER: "tester", LOGNAME: "tester", MEERKAT_TASKPANEL_SUPERVISOR: "none" },
    });
    const res = runWizard(state, bag.io);
    assert.equal(res.cancelled, false);
    assert.equal(state.agentName, "bob");
  });
});

describe("install.sh --interactive end to end", () => {
  const runWizard = (args, input, env = {}) => harness.runInstallWithInput(args, input, env);
  const answers = (...lines) => lines.map((line) => `${line}\n`).join("");

  it("asks the remaining questions and installs the chosen shape", () => {
    const home = harness.makeTempDir();
    // prefix, mode, agents, human, link, claim, recover, workflow, continue, supervisor
    const run = runWizard(
      ["--interactive", "--target", "claude", "--prefix", home, "--skip-web-build"],
      answers("", "", "", "alice", "", "n", "", "", "", ""),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /interactive setup/);
    assert.ok(existsSync(join(home, ".claude", "skills", "meerkat-cli", "SKILL.md")));
    for (const absent of [".codex", ".agents", ".openclaw", ".meerkat-taskpanel"]) {
      assert.equal(existsSync(join(home, absent)), false, `${absent} must not be installed`);
    }

    const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    assert.equal(settings.env.TASKCTL_HUMAN, "alice");
    assert.equal(settings.env.TASKCTL_AGENT, "Worker");

    const config = configOf(home, ".claude");
    assert.ok(config !== null, ".claude/meerkat-taskpanel.env must exist");
    assert.match(config, /^MEERKAT_TASKPANEL_CLAIM_UNASSIGNED=no$/m);
    assert.match(config, /^MEERKAT_TASKPANEL_RECOVER_STALE=yes$/m);
    assert.match(config, /^MEERKAT_TASKPANEL_WORKFLOW=yes$/m);
    assert.match(config, /^MEERKAT_TASKPANEL_CONTINUE=yes$/m);
    assert.match(config, /^MEERKAT_TASKPANEL_PING_INTERVAL=60$/m);
    assert.match(config, /^MEERKAT_TASKPANEL_CONTINUE_INTERVAL=600$/m);
  });

  it("truncated input cancels before anything is written", () => {
    const home = harness.makeTempDir();
    const run = runWizard(["--interactive", "--target", "claude", "--prefix", home], answers("", ""));
    assert.equal(run.status, 2);
    assert.match(run.stderr, /cancelled/);
    assert.equal(existsSync(join(home, ".claude")), false);
  });

  it("q at a menu cancels with exit 2 and no writes", () => {
    const home = harness.makeTempDir();
    const run = runWizard(
      ["--interactive", "--target", "claude", "--prefix", home],
      answers("", "", "q"),
    );
    assert.equal(run.status, 2);
    assert.match(run.stderr, /cancelled/);
    assert.equal(existsSync(join(home, ".claude")), false);
  });

  it("an invalid agent line re-asks and the install continues", () => {
    const home = harness.makeTempDir();
    const run = runWizard(
      ["--interactive", "--target", "claude", "--prefix", home, "--skip-web-build"],
      answers("", "", "bogus", "1", "alice", "", "", "", "", "", ""),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /Unknown choice/);
    assert.ok(existsSync(join(home, ".claude", "skills", "meerkat-cli", "SKILL.md")));
  });

  it("--interactive under --dry-run never prompts", () => {
    const home = harness.makeTempDir();
    const run = runWizard(
      ["--interactive", "--dry-run", "--target", "claude", "--prefix", home],
      "",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /interactive setup/);
    assert.equal(existsSync(join(home, ".claude")), false);
  });

  it("--yes wins over --interactive", () => {
    const home = harness.makeTempDir();
    const run = runWizard(
      ["--interactive", "--yes", "--dry-run", "--target", "claude", "--prefix", home],
      "",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /interactive setup/);
  });

  it("zero arguments on a pipe never prompts (regression pin)", () => {
    const home = harness.makeTempDir();
    const run = runWizard([], "", {
      MEERKAT_TASKPANEL_DRY_RUN: "1",
      MEERKAT_TASKPANEL_TARGET_HOME: home,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /interactive setup/);
  });

  it("--no-server skips the mode question", () => {
    const home = harness.makeTempDir();
    // prefix, agents, human, link, claim, recover, workflow, continue, supervisor
    const run = runWizard(
      ["--no-server", "--interactive", "--target", "claude", "--prefix", home, "--skip-web-build"],
      answers("", "", "alice", "", "", "", "", "", ""),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /--no-server/);
    assert.doesNotMatch(run.stderr, /Install mode/);
    assert.equal(existsSync(join(home, ".meerkat-taskpanel")), false);
    assert.ok(existsSync(join(home, ".claude", "skills", "meerkat-cli", "SKILL.md")));
  });

  it("a server-only selection installs no agent skills but records the human name", () => {
    const home = harness.makeTempDir();
    // prefix, mode, human, web
    const run = runWizard(
      ["--interactive", "--target", "server", "--prefix", home, "--skip-web-build"],
      answers("", "", "alice", ""),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(join(home, ".claude")), false);
    assert.ok(existsSync(join(home, ".meerkat-taskpanel", "bin", launcherFileName("taskctl"))));
    const env = readFileSync(join(home, ".meerkat-taskpanel", ".env"), "utf8");
    assert.match(env, /^TASKCTL_HUMAN=alice$/m);
  });

  it("choosing full from a skills-only prefill installs the server too", () => {
    const home = harness.makeTempDir();
    // prefix, mode=1(full), agents, human, link, web, claim, recover, workflow, continue, supervisor
    const run = runWizard(
      ["--interactive", "--target", "claude", "--prefix", home, "--skip-web-build"],
      answers("", "1", "", "", "", "", "", "", "", "", ""),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(join(home, ".claude", "skills", "meerkat-cli", "SKILL.md")));
    assert.ok(existsSync(join(home, ".meerkat-taskpanel", "bin", launcherFileName("taskctl"))));
  });

  it("choosing server-only skips the agent questions", () => {
    const home = harness.makeTempDir();
    // prefix, mode=3(server), human, web
    const run = runWizard(
      ["--interactive", "--target", "claude", "--prefix", home, "--skip-web-build"],
      answers("", "3", "alice", ""),
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(join(home, ".claude")), false);
    assert.ok(existsSync(join(home, ".meerkat-taskpanel", "bin", launcherFileName("taskctl"))));
    assert.match(
      readFileSync(join(home, ".meerkat-taskpanel", ".env"), "utf8"),
      /^TASKCTL_HUMAN=alice$/m,
    );
  });

  it("leaves the removed options to their flags", () => {
    // Agent name and the two intervals are no longer wizard questions; an
    // explicit flag must still take effect.
    const home = harness.makeTempDir();
    const run = runWizard(
      [
        "--interactive",
        "--target",
        "claude",
        "--prefix",
        home,
        "--skip-web-build",
        "--agent-name",
        "Bob",
        "--ping-interval",
        "30",
        "--continue-interval",
        "120",
      ],
      answers("", "", "", "alice", "", "", "", "", "", ""),
    );
    assert.equal(run.status, 0, run.stderr);
    const config = configOf(home, ".claude");
    assert.match(config, /^MEERKAT_TASKPANEL_PING_INTERVAL=30$/m);
    assert.match(config, /^MEERKAT_TASKPANEL_CONTINUE_INTERVAL=120$/m);
    const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    assert.equal(settings.env.TASKCTL_AGENT, "Bob");
    assert.equal(settings.env.TASKCTL_HUMAN, "alice");
  });

  it("a prefilled claim flag is the default, and typing overrides it", () => {
    const prefilled = harness.makeTempDir();
    const kept = runWizard(
      ["--interactive", "--target", "claude", "--prefix", prefilled, "--claim-unassigned=no"],
      answers("", "", "", "", "", "", "", "", "", ""),
    );
    assert.equal(kept.status, 0, kept.stderr);
    assert.match(configOf(prefilled, ".claude"), /^MEERKAT_TASKPANEL_CLAIM_UNASSIGNED=no$/m);

    const overridden = harness.makeTempDir();
    const changed = runWizard(
      [
        "--interactive",
        "--target",
        "claude",
        "--prefix",
        overridden,
        "--claim-unassigned=no",
        "--skip-web-build",
      ],
      answers("", "", "", "", "", "y", "", "", "", ""),
    );
    assert.equal(changed.status, 0, changed.stderr);
    assert.match(configOf(overridden, ".claude"), /^MEERKAT_TASKPANEL_CLAIM_UNASSIGNED=yes$/m);
  });
});
