/**
 * Step 15: `session set|close|list`.
 *
 * The session id is deterministic from `(task, owner, seg)`, which is the point:
 * a resumed conversation keeps its id. So the same three inputs must resolve to
 * the same row however the task was addressed.
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { sessionId as deriveSessionId } from "../../src/foundation/ids.mjs";
import { cleanupTempDirs, dataOf, errorOf, withCli } from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

describe("cli/session", () => {
  it("registers a session, lists it, closes it", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const registered = dataOf(
        run([
          "session", "set", "DEMO-0001", "--seg", "seg2", "--owner-kind", "claude", "--owner", "linus",
          "--goal", "ship the drawer ordering",
          "--meta", "harness=claude", "--meta", "thread_id=t1",
          "--json",
        ]),
      );
      assert.equal(registered.session.seg, "seg2");
      assert.equal(registered.session.owner, "linus");
      assert.equal(registered.session.status, "running");
      assert.equal(registered.session.goal, "ship the drawer ordering");
      assert.deepEqual(registered.session.meta, { harness: "claude", thread_id: "t1" });

      // Re-registering without --goal keeps the sentence already recorded; a
      // partial --meta merges into the recorded object.
      run([
        "session", "set", "DEMO-0001", "--seg", "seg2", "--owner-kind", "claude", "--owner", "linus",
        "--meta", "log=/tmp/t1.log",
        "--json",
      ]);

      const listed = dataOf(run(["session", "list", "DEMO-0001", "--json"]));
      assert.equal(listed.sessions.length, 1);
      assert.equal(listed.sessions[0].goal, "ship the drawer ordering");
      assert.deepEqual(listed.sessions[0].meta, { harness: "claude", thread_id: "t1", log: "/tmp/t1.log" });
      assert.match(run(["session", "list", "DEMO-0001"]).stdout, /seg2\s+linus\s+claude\s+running/);
      assert.match(run(["session", "list", "DEMO-0001"]).stdout, /ship the drawer ordering/);

      const closed = dataOf(run(["session", "close", "DEMO-0001", registered.session.id, "--json"]));
      assert.equal(closed.session.status, "closed");
      const failed = dataOf(
        run(["session", "set", "DEMO-0001", "--seg", "seg3", "--owner-kind", "codex", "--json"]),
      );
      assert.equal(dataOf(run(["session", "close", "DEMO-0001", failed.session.id, "--failed", "--json"])).session.status, "failed");
    });
  });

  it("closes a session by its (task, seg, owner) key, and refuses an ambiguous close", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const registered = dataOf(
        run(["session", "set", "DEMO-0001", "--seg", "s1", "--owner-kind", "claude", "--owner", "linus", "--json"]),
      );
      const closed = dataOf(
        run(["session", "close", "DEMO-0001", "--seg", "s1", "--owner", "linus", "--json"]),
      );
      assert.equal(closed.session.id, registered.session.id);
      assert.equal(closed.session.status, "closed");

      // Exactly one identity: a row id and --seg together is ambiguous.
      const both = run(["session", "close", "DEMO-0001", registered.session.id, "--seg", "s1"]);
      assert.equal(both.status, 5);
      assert.match(both.stderr, /exactly one/);

      // Neither is the same mistake, one argument apart.
      const neither = run(["session", "close", "DEMO-0001"]);
      assert.equal(neither.status, 5);
      assert.match(neither.stderr, /exactly one/);

      const missing = run(["session", "close", "DEMO-0001", "--seg", "nope", "--owner", "linus", "--json"]);
      assert.equal(missing.status, 4);
      assert.equal(JSON.parse(missing.stdout).error.code, "NOT_FOUND");
    });
  });

  it("isolates cross-platform sessions on the same (task, seg, owner) and closes by --owner-kind (ADR 0052)", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const claude = dataOf(
        run([
          "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "claude", "--owner", "Linus",
          "--model", "claude-opus-4-6", "--turns", "2", "--json",
        ]),
      ).session;

      // While claude is running, a concurrent running session on another platform is refused (ADR 0048 / 0014).
      const concurrent = run([
        "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "codex", "--owner", "Linus",
        "--model", "gpt-5.4", "--turns", "3", "--json",
      ]);
      assert.equal(concurrent.status, 5);
      assert.equal(JSON.parse(concurrent.stdout).error.code, "SESSION_IN_FLIGHT");

      // Closing claude by --owner-kind frees the in-flight slot while keeping claude's telemetry row.
      const closedClaude = dataOf(
        run([
          "session", "close", "DEMO-0001", "--seg", "worker", "--owner", "Linus", "--owner-kind", "claude", "--json",
        ]),
      ).session;
      assert.equal(closedClaude.id, claude.id);
      assert.equal(closedClaude.status, "closed");

      // Sequential fallback/rework on codex creates an isolated row without clobbering claude.
      const codex = dataOf(
        run([
          "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "codex", "--owner", "Linus",
          "--model", "gpt-5.4", "--turns", "3", "--json",
        ]),
      ).session;
      assert.notEqual(claude.id, codex.id);

      const listed = dataOf(run(["session", "list", "DEMO-0001", "--json"])).sessions;
      assert.equal(listed.length, 2);

      const closedCodex = dataOf(
        run([
          "session", "close", "DEMO-0001", "--seg", "worker", "--owner", "Linus", "--owner-kind", "codex", "--json",
        ]),
      ).session;
      assert.equal(closedCodex.id, codex.id);
      assert.equal(closedCodex.status, "closed");

      const after = dataOf(run(["session", "list", "DEMO-0001", "--json"])).sessions;
      const claudeRow = after.find((s) => s.owner_kind === "claude");
      const codexRow = after.find((s) => s.owner_kind === "codex");
      assert.equal(claudeRow.status, "closed");
      assert.equal(claudeRow.telemetry.model, "claude-opus-4-6");
      assert.equal(codexRow.status, "closed");
      assert.equal(codexRow.telemetry.model, "gpt-5.4");

      const badFlag = run(["session", "close", "DEMO-0001", claude.id, "--owner-kind", "claude"]);
      assert.equal(badFlag.status, 5);
      assert.match(badFlag.stderr, /--owner-kind is only meaningful with --seg/);
    });
  });

  it("lists the board's sessions by owner/status, and refuses an unbounded read", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "U", "--json"]);
      run(["session", "set", "DEMO-0001", "--seg", "s1", "--owner-kind", "claude", "--owner", "linus", "--json"]);
      run(["session", "set", "DEMO-0002", "--seg", "s1", "--owner-kind", "codex", "--owner", "terry", "--json"]);

      const byOwner = dataOf(run(["session", "list", "--owner", "linus", "--json"]));
      assert.equal(byOwner.sessions.length, 1);
      assert.equal(byOwner.sessions[0].owner, "linus");

      const running = dataOf(run(["session", "list", "--status", "running", "--json"]));
      assert.equal(running.sessions.length, 2);

      const unbounded = run(["session", "list"]);
      assert.equal(unbounded.status, 5);
      assert.match(unbounded.stderr, /--owner/);
    });
  });

  it("derives the same session id from the identifier and from the uuid", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const task = dataOf(run(["issue", "create", "--project", "demo", "--title", "T", "--json"])).task;

      const byIdentifier = dataOf(
        run(["session", "set", "DEMO-0001", "--seg", "s1", "--owner-kind", "claude", "--owner", "linus", "--json"]),
      );
      const byId = dataOf(
        run(["session", "set", task.id, "--seg", "s1", "--owner-kind", "claude", "--owner", "linus", "--json"]),
      );
      assert.equal(byId.session.id, byIdentifier.session.id, "one session, not two");
      assert.equal(byIdentifier.session.session_id, deriveSessionId(task.id, "linus", "s1"));
      assert.equal(dataOf(run(["session", "list", "DEMO-0001", "--json"])).sessions.length, 1);
    });
  });

  it("requires --seg and --owner-kind", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);
      const missing = run(["session", "set", "DEMO-0001", "--seg", "s1"]);
      assert.equal(missing.status, 5);
      assert.match(missing.stderr, /--owner-kind is required/);
    });
  });

  it("derives the id without registering a session", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const task = dataOf(run(["issue", "create", "--project", "demo", "--title", "T", "--json"])).task;

      const derived = dataOf(
        run(["session", "id", "DEMO-0001", "--seg", "s1", "--owner", "linus", "--json"]),
      );
      assert.equal(derived.session_id, deriveSessionId(task.id, "linus", "s1"));
      assert.equal(derived.task_id, task.id);
      assert.equal(derived.task_identifier, "DEMO-0001");
      assert.equal(derived.derived_from, task.id);
      assert.equal(derived.owner, "linus");
      assert.equal(derived.seg, "s1");

      assert.equal(dataOf(run(["session", "list", "DEMO-0001", "--json"])).sessions.length, 0);
    });
  });

  it("matches the value session set writes, by identifier and by uuid", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const task = dataOf(run(["issue", "create", "--project", "demo", "--title", "T", "--json"])).task;

      const stored = dataOf(
        run(["session", "set", "DEMO-0001", "--seg", "s1", "--owner-kind", "claude", "--owner", "linus", "--json"]),
      ).session.session_id;
      const byIdentifier = dataOf(
        run(["session", "id", "DEMO-0001", "--seg", "s1", "--owner", "linus", "--json"]),
      ).session_id;
      const byId = dataOf(
        run(["session", "id", task.id, "--seg", "s1", "--owner", "linus", "--json"]),
      ).session_id;

      assert.equal(byIdentifier, stored);
      assert.equal(byId, stored);
    });
  });

  it("defaults the owner exactly as session set does", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const stored = dataOf(
        run(["session", "set", "DEMO-0001", "--seg", "s1", "--owner-kind", "human", "--json"]),
      ).session;
      const derived = dataOf(run(["session", "id", "DEMO-0001", "--seg", "s1", "--json"]));
      assert.equal(derived.owner, stored.owner);
      assert.equal(derived.session_id, stored.session_id);
    });
  });

  it("lets --session replace the task the id is derived from", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);
      const second = dataOf(
        run(["issue", "create", "--project", "demo", "--title", "Second", "--json"]),
      ).task;

      const derived = dataOf(
        run([
          "session", "id", "DEMO-0001", "--seg", "s1", "--owner", "linus",
          "--session", second.id, "--json",
        ]),
      );
      assert.equal(derived.derived_from, second.id);
      assert.equal(derived.session_id, deriveSessionId(second.id, "linus", "s1"));
      assert.equal(derived.task_identifier, "DEMO-0001");

      const stored = dataOf(
        run([
          "session", "set", "DEMO-0001", "--seg", "s1", "--owner-kind", "claude", "--owner", "linus",
          "--session", second.id, "--json",
        ]),
      ).session.session_id;
      assert.equal(stored, derived.session_id);
    });
  });

  it("refuses missing or empty inputs, and reports an unknown ref", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const missingSeg = run(["session", "id", "DEMO-0001", "--owner", "linus"]);
      assert.equal(missingSeg.status, 5);
      assert.match(missingSeg.stderr, /--seg is required/);

      assert.equal(run(["session", "id", "DEMO-0001", "--seg", "", "--owner", "linus"]).status, 5);
      assert.equal(run(["session", "id", "DEMO-0001", "--seg", "s1", "--owner", ""]).status, 5);

      const unknown = run(["session", "id", "NOPE-9999", "--seg", "s1", "--json"]);
      assert.equal(unknown.status, 4);
      assert.equal(errorOf(unknown).code, "NOT_FOUND");
    });
  });

  it("prints the bare uuid without --json", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const task = dataOf(run(["issue", "create", "--project", "demo", "--title", "T", "--json"])).task;

      const human = run(["session", "id", "DEMO-0001", "--seg", "s1", "--owner", "linus"]);
      assert.equal(human.status, 0, human.stderr);
      assert.equal(human.stdout, `${deriveSessionId(task.id, "linus", "s1")}\n`);
    });
  });
});

describe("cli/session — telemetry flags (TP-0416)", () => {
  it("sends one telemetry object on set, merges on set, and writes the final snapshot on close", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const set = dataOf(
        run([
          "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "claude", "--owner", "linus",
          "--model", "deepseek-flash", "--model", "gpt-4o-mini",
          "--role-skill", "linus", "--role-skill-source", "host-inject",
          "--usage-session", "native-1",
          "--started-at", "2026-11-24T18:49:49.294Z",
          "--active-ms", "60000", "--last-turn-ms", "30000", "--turns", "1",
          "--json",
        ]),
      );
      assert.equal(set.session.telemetry.usage_session, "native-1");
      assert.equal(set.session.telemetry.model, "deepseek-flash");
      assert.deepEqual(set.session.telemetry.models, ["deepseek-flash", "gpt-4o-mini"]);
      assert.equal(set.session.telemetry.role_skill, "linus");
      assert.equal(set.session.telemetry.role_skill_source, "host-inject");
      assert.equal(set.session.telemetry.duration.active_ms, 60_000);

      // A second set carries only what changed; the omitted fields merge.
      const merged = dataOf(
        run([
          "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "claude", "--owner", "linus",
          "--active-ms", "120000", "--turns", "2",
          "--json",
        ]),
      );
      assert.equal(merged.session.telemetry.duration.active_ms, 120_000);
      assert.equal(merged.session.telemetry.usage_session, "native-1");
      assert.equal(merged.session.telemetry.role_skill, "linus");

      const closed = dataOf(
        run([
          "session", "close", "DEMO-0001", "--seg", "worker", "--owner", "linus",
          "--last-turn-ms", "60000", "--turns", "3",
          "--meta", "role=linus", "--meta", "outcome=completed",
          "--json",
        ]),
      );
      assert.equal(closed.session.status, "closed");
      assert.equal(closed.session.telemetry.duration.turns, 3);
      assert.equal(closed.session.telemetry.duration.last_turn_ms, 60_000);
      assert.equal(closed.session.telemetry.duration.active_ms, 120_000, "close merges the recorded total");
      // TP-0611 — the settle analytics ride the close's --meta and merge over
      // the registration keys.
      assert.deepEqual(closed.session.meta, { role: "linus", outcome: "completed" });
    });
  });

  it("parses --skills as JSON and refuses a non-array as a usage error", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const set = dataOf(
        run([
          "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "claude", "--owner", "linus",
          "--skills", '[{"name":"meerkat-cli","sources":["skill-tool"],"invocations":2}]',
          "--json",
        ]),
      );
      assert.deepEqual(set.session.telemetry.skills, [
        { name: "meerkat-cli", sources: ["skill-tool"], invocations: 2, reads: 0, partial_reads: 0, last_at: null, via: [], catalog: true, hash: null },
      ]);

      for (const bad of ["not-json", '{"name":"x"}']) {
        const refused = run([
          "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "claude", "--owner", "linus",
          "--skills", bad, "--json",
        ]);
        assert.equal(refused.status, 5, `${bad} is a usage error`);
        assert.equal(errorOf(refused).code, "CLI_USAGE");
        assert.match(errorOf(refused).message, /--skills must be a JSON array/);
      }
    });
  });

  it("refuses an invalid snapshot with the server's VALIDATION_FAILED", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);
      const refused = run([
        "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "claude", "--owner", "linus",
        "--role-skill-source", "pasted", "--json",
      ]);
      assert.equal(refused.status, 5);
      assert.equal(errorOf(refused).code, "VALIDATION_FAILED");
      assert.equal(errorOf(refused).details.field, "telemetry.role_skill_source");
    });
  });

  it("passes routing provenance flags (--requested-model, --routing-rule-id, --routing-reason) on session set", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "Route provenance", "--json"]);

      const set = dataOf(
        run([
          "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "claude", "--owner", "Linus",
          "--requested-model", "claude-opus-4-6",
          "--routing-rule-id", "r-complex",
          "--routing-reason", "Matched SQLite trigger rule",
          "--json",
        ]),
      );
      assert.equal(set.session.requested_model, "claude-opus-4-6");
      assert.equal(set.session.routing_rule_id, "r-complex");
      assert.equal(set.session.routing_reason, "Matched SQLite trigger rule");
      assert.equal(set.session.telemetry, null, "routing provenance stays separate from runtime telemetry");

      const bad = run([
        "session", "set", "DEMO-0001", "--seg", "worker", "--owner-kind", "claude", "--owner", "Linus",
        "--requested-model=--evil-flag",
        "--json",
      ]);
      assert.equal(bad.status, 5);
      assert.equal(errorOf(bad).code, "VALIDATION_FAILED");
    });
  });
});
