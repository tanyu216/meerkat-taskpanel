/**
 * Step 7/15: the pieces a black-box CLI test cannot reach.
 *
 * `index.mjs` exposes `run(argv, io)` — the whole program with the streams
 * injected — so the dispatch path, the error path and the two tiny helpers
 * (`wantsJson`, `readStdin`) can be driven without a process boundary. The
 * renderers and the registry get the same treatment: they are pure, and their
 * edges (a command with no options, a boolean flag in help, an empty list) are
 * exactly the ones a real invocation rarely hits.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after, describe, it } from "node:test";

import { createContext, installCliStreamGuard, readStdin, run, wantsJson } from "../../src/cli/index.mjs";
import { COMMANDS as tokenCommands } from "../../src/cli/commands/token.mjs";
import { allCommands, commandPath, groups, registry, topLevel } from "../../src/cli/commands/index.mjs";
import { BOOLEAN_FLAGS, tokenize } from "../../src/cli/argv.mjs";
import { actorLabel, fields, table, taskLine } from "../../src/cli/output/human.mjs";
import { commandSynopsis, flagSynopsis, commandUsage, groupUsage, topLevelUsage, versionLine } from "../../src/cli/usage.mjs";
import { CONTRACT_SCHEMA_VERSION, VERSION } from "../../src/foundation/constants.mjs";

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A capture pair for `run(argv, io)`. */
function capture() {
  const out = [];
  const err = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

describe("cli/index — the program, with injected streams", () => {
  it("recognises --json in both spellings", () => {
    assert.equal(wantsJson(["--json"]), true);
    assert.equal(wantsJson(["--json=true"]), true);
    assert.equal(wantsJson(["issue", "get", "X", "--json"]), true);
    assert.equal(wantsJson(["issue", "get", "X"]), false);
  });

  it("reads stdin to the end", async () => {
    assert.equal(await readStdin(Readable.from(["a", "b", "c"])), "abc");
    assert.equal(await readStdin(Readable.from([])), "");
  });

  it("builds a command context from the parsed flags", () => {
    const parsed = { flags: { actorKind: "claude", sessionId: "s-1" }, commandArgs: { ref: "X" } };
    const ctx = createContext(parsed, {
      client: { get() {} },
      env: {},
      cwd: "/tmp",
      stdin: async () => "hi",
      readFile: () => "file",
    });
    // Identity is separate from attribution: `--actor-kind` says *what* is
    // writing and the session id rides on `ctx.session`, never on the actor id.
    assert.deepEqual(ctx.actor, { kind: "claude", id: "local" });
    assert.equal(ctx.session, "s-1");
    assert.deepEqual(ctx.args, { ref: "X" });
    assert.equal(ctx.cwd, "/tmp");
  });

  it("prints the version and exits 0, with no board anywhere", async () => {
    const cap = capture();
    assert.equal(await run(["--version"], cap.io), 0);
    assert.equal(cap.out.join(""), `${VERSION}\n`);
    assert.deepEqual(cap.err, []);
  });

  it("publishes the contract schema_version on --version --json, board-free", async () => {
    // The version leg a client's drift gate reads. No env, no pointer, no board:
    // a version negotiation must not depend on the thing it is validating — and
    // an env that would make a board call fail must prove the path never takes one.
    const cap = capture();
    const env = { TASKD_NO_AUTOSTART: "1", TASKD_DATA_DIR: "/nonexistent/board-nowhere" };
    assert.equal(await run(["--version", "--json"], { ...cap.io, env }), 0);

    const envelope = JSON.parse(cap.out.join(""));
    assert.equal(envelope.ok, true);
    assert.deepEqual(Object.keys(envelope.data).sort(), ["schema_version", "version"]);
    assert.equal(envelope.data.version, VERSION);
    assert.equal(envelope.data.schema_version, CONTRACT_SCHEMA_VERSION);
    assert.deepEqual(cap.err, [], "the JSON document is the whole answer");
  });

  it("prints help for the whole CLI, a group and a command, all exit 0", async () => {
    for (const argv of [[], ["--help"], ["issue"], ["issue", "--help"], ["issue", "deliver", "--help"]]) {
      const cap = capture();
      assert.equal(await run(argv, cap.io), 0, argv.join(" "));
      assert.match(cap.out.join(""), /^Usage: taskctl /);
    }
  });

  it("reports a usage failure on the chosen stream, with the right exit code", async () => {
    const human = capture();
    assert.equal(await run(["nope"], human.io), 5);
    assert.match(human.err.join(""), /^CLI_USAGE: /);

    const json = capture();
    assert.equal(await run(["nope", "--json"], json.io), 5);
    assert.equal(json.err.join(""), "");
    assert.equal(JSON.parse(json.out.join("")).error.code, "CLI_USAGE");
  });

  it("reports a runtime failure on the chosen stream, exit 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-unit-"));
    tempDirs.push(dir);
    const emptyEnvFile = join(dir, "empty.env");
    writeFileSync(emptyEnvFile, "");
    const env = {
      TASKD_NO_AUTOSTART: "1",
      TASKD_DATA_DIR: dir,
      TASKD_RUNTIME_POINTER: join(dir, "runtime.json"),
      TASKCTL_ACTOR_KIND: "claude",
      MEERKAT_TASKPANEL_ENV_FILE: emptyEnvFile,
    };

    const human = capture();
    assert.equal(await run(["project", "list"], { ...human.io, env }), 2);
    assert.match(human.err.join(""), /^CLI_IO: /);

    const json = capture();
    assert.equal(await run(["project", "list", "--json"], { ...json.io, env }), 2);
    const envelope = JSON.parse(json.out.join(""));
    assert.equal(envelope.error.code, "CLI_IO");
    assert.equal(envelope.error.details.token_source, "none");
  });

  it("requires an identity on every command except help/version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-unit-"));
    tempDirs.push(dir);
    const emptyEnvFile = join(dir, "empty.env");
    writeFileSync(emptyEnvFile, "");
    const base = {
      TASKD_NO_AUTOSTART: "1",
      TASKD_DATA_DIR: dir,
      TASKD_RUNTIME_POINTER: join(dir, "runtime.json"),
      MEERKAT_TASKPANEL_ENV_FILE: emptyEnvFile,
    };

    const missing = capture();
    assert.equal(await run(["project", "list", "--json"], { ...missing.io, env: base }), 5);
    const error = JSON.parse(missing.out.join("")).error;
    assert.equal(error.code, "CLI_USAGE");
    assert.match(error.message, /--actor-kind is required/);

    // `--as-human` is the explicit human spelling and satisfies the requirement.
    const asHuman = capture();
    assert.equal(await run(["project", "list", "--json", "--as-human=true"], { ...asHuman.io, env: base }), 2);
    assert.equal(JSON.parse(asHuman.out.join("")).error.code, "CLI_IO");

    // Declaring the reserved kind is still refused.
    const reserved = capture();
    assert.equal(await run(["project", "list", "--json", "--actor-kind", "human"], { ...reserved.io, env: base }), 5);
    assert.equal(JSON.parse(reserved.out.join("")).error.code, "VALIDATION_FAILED");
  });

  it("reads --env-file before resolving the board, and help/version never read it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-unit-"));
    tempDirs.push(dir);
    const envFile = join(dir, ".env");
    writeFileSync(
      envFile,
      `TASKD_NO_AUTOSTART=1\nTASKD_DATA_DIR=${dir}\nTASKD_RUNTIME_POINTER=${join(dir, "runtime.json")}\nTASKCTL_AGENT=jobs\n`,
    );

    const cap = capture();
    assert.equal(
      await run(["project", "list", "--json", "--actor-kind", "claude", "--env-file", envFile], {
        ...cap.io,
        env: {},
      }),
       2,
    );
    const error = JSON.parse(cap.out.join("")).error;
    assert.equal(error.code, "CLI_IO");
    assert.equal(error.details.noAutostart, true, "the file's TASKD_NO_AUTOSTART was read");

    const help = capture();
    assert.equal(await run(["--help", "--env-file", "/nonexistent/taskctl.env"], help.io), 0);
    const version = capture();
    assert.equal(await run(["--version", "--env-file", "/nonexistent/taskctl.env"], version.io), 0);
  });

  it("exits 0 quietly on EPIPE and ENOTCONN for one-shot commands, swallows for long-lived, and re-throws others", () => {
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const exits = [];
    let longLived = false;
    const guard = installCliStreamGuard({
      streams: [stdout, stderr],
      exit: (code) => exits.push(code),
      longLived: () => longLived,
    });

    try {
      stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      stderr.emit("error", Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN" }));
      stdout.emit("error", Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN" }));
      assert.deepEqual(exits, [0, 0, 0], "one-shot CLI exits 0 on EPIPE and ENOTCONN");

      longLived = true;
      stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      stderr.emit("error", Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN" }));
      assert.deepEqual(exits, [0, 0, 0], "long-lived entry swallows closed-pipe errors without exiting");

      const other = Object.assign(new Error("bad file descriptor"), { code: "EBADF" });
      assert.throws(() => stdout.emit("error", other), /bad file descriptor/);
      assert.deepEqual(exits, [0, 0, 0], "other stream errors re-throw instead of exiting 0");
    } finally {
      guard.uninstall();
    }

    assert.throws(
      () => stdout.emit("error", Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN" })),
      /write ENOTCONN/,
      "uninstall removes the stream listener",
    );
  });

  it("combines crash-guard and CLI stream guard cleanly on ENOTCONN vs non-pipe errors in a child process", async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const cliUrl = pathToFileURL(join(root, "src", "cli", "index.mjs")).href;
    const guardUrl = pathToFileURL(join(root, "src", "foundation", "crash-guard.mjs")).href;

    const runScript = (script) =>
      new Promise((resolveRun) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("exit", (code, signal) => resolveRun({ code, signal, stdout, stderr }));
      });

    // One-shot CLI: ENOTCONN exits 0 quietly without triggering process_crash.
    const oneShot = await runScript(`
      import { installEntryCrashGuard } from ${JSON.stringify(guardUrl)};
      import { installCliStreamGuard } from ${JSON.stringify(cliUrl)};
      installEntryCrashGuard("taskctl");
      installCliStreamGuard();
      process.stdout.emit("error", Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN" }));
      process.exit(99);
    `);
    assert.equal(oneShot.signal, null);
    assert.equal(oneShot.code, 0, oneShot.stderr);
    assert.equal(oneShot.stderr, "");

    // Long-lived entry dispatched via CLI: ENOTCONN is swallowed and execution continues.
    const longLived = await runScript(`
      import { installEntryCrashGuard, registerLongLivedEntry } from ${JSON.stringify(guardUrl)};
      import { installCliStreamGuard } from ${JSON.stringify(cliUrl)};
      installEntryCrashGuard("taskctl");
      installCliStreamGuard();
      registerLongLivedEntry();
      process.stderr.emit("error", Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN" }));
      process.stdout.write("SURVIVED\\n");
      process.exit(0);
    `);
    assert.equal(longLived.signal, null);
    assert.equal(longLived.code, 0, longLived.stderr);
    assert.equal(longLived.stdout.trim(), "SURVIVED");
    assert.equal(longLived.stderr, "");

    // Non-pipe stream error: still crashes with process_crash and exit 1.
    const crash = await runScript(`
      import { installEntryCrashGuard } from ${JSON.stringify(guardUrl)};
      import { installCliStreamGuard } from ${JSON.stringify(cliUrl)};
      installEntryCrashGuard("taskctl");
      installCliStreamGuard();
      process.stdout.emit("error", Object.assign(new Error("bad fd"), { code: "EBADF" }));
    `);
    assert.equal(crash.signal, null);
    assert.equal(crash.code, 1);
    assert.match(crash.stderr, /event=process_crash/);
  });
});

describe("cli/commands — the registry", () => {
  it("names the card's groups, and no dictionary/label management command", () => {
    assert.deepEqual(
      groups.map((group) => group.name),
      // `attachment` is T-20261014-212017-4's group: the drawer's file surface
      // needed a writer and the CLI is the board's second front door. It sits
      // beside `relation` because both are per-card edge/sidecar writes.
      // `sla` is the board's computed SLA read — the taskctl patrol's transport
      // and a read-only surface for a human. `events` is the live activity
      // stream the loop's subscriber consumes; it is the one NDJSON command.
      // `role` is the local role catalog the supervisor publishes for humans and
      // the `meerkat-cli` skill: host-local state, never a board request.
      // `worktree` is the session half of the loop's isolation: local git state,
      // never a board request.
      // `intake` is 0007's free-text work request: the web composer's write, the
      // supervisor's pending scan and the decision lane's two answers.
      // `skill` is BM-15's foreign-skill origin ledger (TP-0589): host-local state,
      // never a board request, beside `role`.
      ["project", "issue", "comment", "relation", "intake", "attachment", "session", "supplement", "actors", "labels", "report", "export", "token", "sla", "events", "role", "skill", "worktree", "llm"],
    );
    for (const { group, command } of allCommands()) {
      assert.equal(
        /^(add|rm|remove|rename|create|delete|set)$/.test(command.name) && /actors|labels/.test(group?.name ?? ""),
        false,
      );
    }
  });

  it("keeps top-level commands out of every group, and their names unique", () => {
    // `taskctl board` and the ten runtime commands are one word each: none may
    // be a group, and the parser's group lookup must never shadow one (or the
    // reverse).
    const groupNames = new Set(groups.map((group) => group.name));
    const names = topLevel.map((command) => command.name);
    for (const name of names) {
      assert.equal(groupNames.has(name), false, `${name} is both a top-level command and a group`);
    }
    assert.equal(new Set(names).size, names.length, "a top-level name repeats");
  });

  it("flattens the runtime commands to the card's eleven top-level names", () => {
    // The registry order is the help order: the board read first, then the
    // loop's ten verbs in their documented order.
    assert.deepEqual(topLevel.map((command) => command.name), [
      "board",
      "patrol",
      "workflow",
      "poll",
      "tick",
      "console",
      "doctor",
      "loop",
      "run",
      "subscribe",
      "pool",
      "steer",
    ]);
    assert.equal(groups.some((group) => group.name === "loop"), false, "the loop group must be gone");
  });

  it("has a run handler and a summary for every command", () => {
    for (const { group, command } of allCommands()) {
      const path = commandPath(group, command);
      assert.equal(typeof command.run, "function", `${path} has no run()`);
      assert.equal(typeof command.summary, "string");
      assert.ok(command.summary.length > 0);
      assert.equal(typeof command.usage, "string");
    }
  });

  it("never lets a command redeclare a global flag", () => {
    const globalNames = new Set(registry.globals.map((spec) => spec.flag));
    for (const { group, command } of allCommands()) {
      const path = commandPath(group, command);
      for (const spec of command.flags ?? []) {
        assert.equal(globalNames.has(spec.flag), false, `${path} redeclares --${spec.flag}`);
        assert.equal(typeof spec.key, "string", `${path} --${spec.flag} has no key`);
      }
    }
  });

  it("declares each flag at most once per command", () => {
    for (const { group, command } of allCommands()) {
      const names = (command.flags ?? []).map((spec) => spec.flag);
      assert.equal(new Set(names).size, names.length, `${commandPath(group, command)} repeats a flag`);
    }
  });
});

describe("cli/argv — the tokenizer's switch set matches the command table", () => {
  /**
   * Every flag the surface declares, with `as` defaulted exactly as `bindFlags`
   * does. Generated flags (create/update/move/claim) are already materialized in
   * each command's `flags`, so walking the registry covers them too.
   */
  const declared = [
    ...registry.globals.map((spec) => ({ where: "(global)", ...spec })),
    ...allCommands().flatMap(({ group, command }) =>
      (command.flags ?? []).map((spec) => ({ where: commandPath(group, command), ...spec })),
    ),
  ].map((spec) => ({ ...spec, as: spec.as ?? "string" }));

  const booleanNames = [...new Set(declared.filter((s) => s.as === "boolean").map((s) => s.flag))].sort();
  const valuedNames = new Set(declared.filter((s) => s.as !== "boolean").map((s) => s.flag));

  // `workflow` is the one deliberate dual-type name: a switch on `issue
  // reconcile` (`issue.mjs`), a value on every `loop` verb (`--workflow yes`).
  // One global tokenizer cannot treat it as both, so the Set omits it and the
  // loop keeps its value form. Any *new* conflict fails the first test instead
  // of silently changing a command's parsing.
  const DUAL_TYPE = ["workflow"];

  it("has exactly the one known dual-type name", () => {
    const conflicts = booleanNames.filter((name) => valuedNames.has(name)).sort();
    assert.deepEqual(conflicts, DUAL_TYPE);
  });

  it("knows every other declared boolean flag", () => {
    const missing = booleanNames
      .filter((name) => !DUAL_TYPE.includes(name) && !BOOLEAN_FLAGS.has(name))
      .sort();
    assert.deepEqual(missing, [], "a boolean flag missing from the Set would consume its next token");
  });

  it("carries no stale switch", () => {
    const stale = [...BOOLEAN_FLAGS].filter((name) => !booleanNames.includes(name)).sort();
    assert.deepEqual(stale, [], "a removed flag left in the Set is a tokenizer lie");
  });

  it("never lets a switch consume the token after it", () => {
    for (const name of booleanNames) {
      if (DUAL_TYPE.includes(name)) continue;
      const { positionals, flags } = tokenize([`--${name}`, "NEXT"]);
      assert.deepEqual(positionals, ["NEXT"], `--${name} consumed the next token`);
      assert.deepEqual(flags.get(name), [true], `--${name} did not bind as a switch`);
    }
  });

  it("keeps the workflow exception's two forms (loop value, reconcile switch)", () => {
    // The exception is only safe while the loop's value form still works: if
    // `workflow` ever entered the Set, `yes` would become a stray positional.
    const loop = tokenize(["--workflow", "yes"]);
    assert.deepEqual(loop.positionals, []);
    assert.deepEqual(loop.flags.get("workflow"), ["yes"]);
    assert.deepEqual(
      tokenize(["issue", "reconcile", "--workflow"]).flags.get("workflow"),
      [true],
    );
  });
});

describe("cli/commands/token — the defensive branch", () => {
  const rotate = tokenCommands.find((command) => command.name === "rotate");

  it("reports no token when the service names no file", async () => {
    const result = await rotate.run({ client: { post: async () => ({ token_file: null }) }, flags: {} });
    assert.equal(result.data.token_file, null);
    assert.equal(result.data.token, null);
    assert.equal(result.data.rotated, true);
  });
});

describe("cli/usage", () => {
  it("writes a flag synopsis for every shape", () => {
    assert.equal(flagSynopsis({ flag: "json", as: "boolean" }), "--json");
    assert.equal(flagSynopsis({ flag: "help", as: "boolean", short: "-h" }), "-h, --help");
    assert.equal(flagSynopsis({ flag: "url" }), "--url <value>");
    assert.equal(flagSynopsis({ flag: "file", value: "<file|->" }), "--file <file|->");
  });

  it("renders a synopsis for required and optional positionals", () => {
    const group = { name: "issue" };
    assert.equal(
      commandSynopsis(group, { name: "get", positionals: [{ name: "ref" }] }),
      "taskctl issue get <ref> [options]",
    );
    assert.equal(
      commandSynopsis(group, { name: "list", positionals: [{ name: "x", required: false }] }),
      "taskctl issue list [<x>] [options]",
    );
    assert.equal(commandSynopsis(group, { name: "list" }), "taskctl issue list [options]");
  });

  it("prints the version line and a whole command's help", () => {
    assert.equal(versionLine(), `${VERSION}\n`);
    const text = commandUsage(
      { name: "issue" },
      {
        name: "get",
        summary: "Read one task.",
        positionals: [{ name: "ref", summary: "Task id." }],
        flags: [{ flag: "verbose", as: "boolean", summary: "Chatty." }],
      },
    );
    assert.match(text, /^Usage: taskctl issue get <ref> \[options\]/);
    assert.match(text, /Arguments:/);
    assert.match(text, /Options:/);
    assert.match(text, /Global options:/);

    // A command with nothing of its own still gets a usable page.
    const bare = commandUsage({ name: "context" }, { name: "current", summary: "Where am I?" });
    assert.match(bare, /Global options:/);
    assert.doesNotMatch(bare, /Arguments:/);
  });

  it("lists a group's commands", () => {
    const text = groupUsage({ name: "issue", summary: "Tasks.", commands: [{ name: "get", summary: "Read one.", positionals: [] }] });
    assert.match(text, /Commands:/);
    assert.match(text, /get/);
  });

  it("lists every group at the top level for every registry", () => {
    const text = topLevelUsage(registry);
    assert.match(text, /Groups:/);
    for (const group of groups) assert.match(text, new RegExp(group.name));
  });
});

describe("cli/output/human", () => {
  it("renders fields, tables and task lines", () => {
    assert.equal(fields([["a", 1], ["bb", null]]), "a   1\nbb  -");
    assert.equal(table(["only"], [["x"]]), "only\nx");
    assert.equal(table(["a", "b"], [[null, undefined]]), "a  b\n-  -");
    assert.equal(actorLabel({ id: "a", display_name: "linus" }), "linus#a");
    assert.equal(actorLabel({ id: "a" }), "a#a");
    assert.equal(actorLabel(null), "-");

    const line = taskLine({
      identifier: "DEMO-0001",
      status: "todo",
      priority: "high",
      assignee: null,
      reporter: { id: "r", display_name: "elon" },
    });
    assert.equal(line, "DEMO-0001  todo  high  -  elon#r");
  });
});
