/**
 * Step 12: `issue` without `deliver` (A1/A5).
 *
 * `deliver` has its own file (`deliver.test.mjs`) because it is the milestone's
 * centre of gravity; everything else about a task lives here.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import {
  CLI,
  baseEnv,
  cleanupTempDirs,
  dataOf,
  errorOf,
  makeTempDir,
  withCli,
} from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

/** A file with `body` in it, for the file-only text channels. */
function textFile(body, name = "description.md") {
  const file = join(makeTempDir(), name);
  writeFileSync(file, body, "utf8");
  return file;
}

/** Seed one comment through the file-only body channel. */
function commentFromFile(run, ref, kind, body, options = {}) {
  const file = join(makeTempDir(), "comment.md");
  writeFileSync(file, body, "utf8");
  return run(["comment", "add", ref, "--kind", kind, "--file", file, "--json"], options);
}

/** A board with one project. */
async function board(fn) {
  return withCli(async (ctx) => {
    ctx.run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
    return fn(ctx);
  });
}

const createIssue = (run, extra = []) =>
  dataOf(run(["issue", "create", "--project", "demo", "--title", "Ship M2", ...extra, "--json"]));

/** Put a card in `in_review`; a review card may only be created for one. */
const deliverIssue = (run, ref) => {
  dataOf(run(["issue", "move", ref, "in_progress", "--json"]));
  return dataOf(
    run(["issue", "deliver", ref, "--report-file", "-", "--json"], {
      input: JSON.stringify({
        conclusion: "delivered",
        acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
        evidence: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "x" },
        ],
      }),
    }),
  );
};

describe("cli/issue — wait holds for the ladder", () => {
  it("returns answered when the card is released, without writing the board itself", async () => {
    await withCli(async ({ run, url, dataDir, token }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const created = dataOf(
        run([
          "issue", "create", "--project", "demo", "--title", "Ask",
          "--assignee", "alice", "--assignee-kind", "agent", "--json",
        ]),
      );
      const ref = created.task.identifier;
      dataOf(run(["issue", "claim", ref, "--agent", "alice", "--json"], { actorKind: "claude" }));
      const question = join(makeTempDir(), "question.md");
      writeFileSync(question, "Which option?", "utf8");
      const added = dataOf(
        run(
          ["comment", "add", ref, "--kind", "question", "--file", question, "--agent", "alice", "--json"],
          { actorKind: "claude" },
        ),
      );
      const questionId = added.comment.id;

      const env = {
        ...baseEnv(),
        TASKD_DATA_DIR: dataDir,
        TASKD_RUNTIME_POINTER: join(dataDir, "runtime.json"),
        TASKD_TOKEN: token,
        TASKD_NO_AUTOSTART: "1",
      };
      const child = spawn(
        process.execPath,
        [
          CLI, "--actor-kind", "claude", "--agent", "alice",
          "issue", "wait", ref, "--question", questionId,
          "--timeout", "5000", "--interval", "10", "--json", "--url", url,
        ],
        { env },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));

      // The director's protocol: a note, then the release.
      const decision = join(makeTempDir(), "decision.md");
      writeFileSync(decision, "decision: B", "utf8");
      dataOf(
        run(
          ["comment", "add", ref, "--kind", "note", "--file", decision, "--agent", "alice", "--json"],
          { actorKind: "claude" },
        ),
      );
      dataOf(run(["issue", "move", ref, "todo", "--agent", "alice", "--json"], { actorKind: "claude" }));

      const code = await exited;
      assert.equal(code, 0, stderr);
      const payload = JSON.parse(stdout);
      assert.equal(payload.ok, true);
      assert.equal(payload.data.outcome, "answered");
      // The note answers before the release: the wait may return on either
      // state, and both are correct — the release is the lane's settle, while
      // the worker may continue on the answer it already has.
      assert.ok(["in_progress", "todo"].includes(payload.data.status), payload.data.status);
      assert.match(payload.data.answer, /decision: B/);
    });
  });
});

describe("cli/issue — create, list, get", () => {
  it("creates a task with acceptance criteria and a free-text assignee", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, [
        "--acceptance", "cli works",
        "--acceptance", "gate visible",
        "--assignee", "linus",
        "--assignee-kind", "agent",
        "--priority", "high",
        "--label", "m2",
      ]);
      assert.equal(created.task.identifier, "DEMO-0001");
      assert.equal(created.task.status, "todo");
      assert.deepEqual(created.task.meta.acceptance, ["cli works", "gate visible"]);
      assert.equal(created.task.assignee.display_name, "linus");
      assert.equal(typeof created.task.assignee.id, "string");
      assert.deepEqual(created.task.labels, ["m2"]);
      assert.equal(created.task.priority, "high");
    });
  });

  it("signs a human-filed card with the configured human (the --as-human convention)", async () => {
    await board(async ({ run, dataDir }) => {
      // The harness injects the explicit human spelling; the name comes from
      // the config layer, exactly as the installed shim supplies it.
      const created = dataOf(
        run(["issue", "create", "--project", "demo", "--title", "Filed by the human", "--json"], {
          env: { TASKCTL_HUMAN: "Terry" },
        }),
      );
      assert.equal(created.task.reporter.display_name, "Terry");
      assert.equal(created.task.reporter.kind, "human");

      // The accepted cost of this convention: the write itself is the human's,
      // so the activity no longer names the agent that typed it.
      const db = new DatabaseSync(join(dataDir, "board.sqlite"), { readOnly: true });
      try {
        const row = db
          .prepare("SELECT actor_kind, actor_id FROM task_activities WHERE event = 'task_created'")
          .get();
        assert.equal(row.actor_kind, "human");
        assert.equal(row.actor_id, "Terry");
      } finally {
        db.close();
      }
    });
  });

  it("create accepts --review-of and --review-round end to end", async () => {
    await board(async ({ run }) => {
      const original = createIssue(run, ["--title", "Original"]);
      deliverIssue(run, original.task.identifier);
      const review = createIssue(run, [
        "--title", "Review",
        "--review-of", original.task.identifier,
        "--review-round", "1",
      ]);

      assert.equal(review.task.review_of_id, original.task.id);
      assert.equal(review.task.review_round, 1);
      assert.equal(review.task.meta.review_of, original.task.identifier);
      assert.equal(review.task.meta.review_round, 1);
    });
  });

  it("lists with filters, and prints one line per task", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      createIssue(run, ["--title", "Second", "--status", "blocked"]);

      const all = dataOf(run(["issue", "list", "--json"]));
      assert.equal(all.tasks.length, 2);

      const filtered = dataOf(run(["issue", "list", "--status", "blocked", "--json"]));
      assert.deepEqual(filtered.tasks.map((t) => t.title), ["Second"]);

      const two = dataOf(run(["issue", "list", "--status", "todo", "--status", "blocked", "--json"]));
      assert.equal(two.tasks.length, 2);

      const limited = dataOf(run(["issue", "list", "--limit", "1", "--json"]));
      assert.equal(limited.tasks.length, 1);

      // TP-0475 — a collection row is the summary shape: status and routing,
      // with the two derived facts, never the content.
      const row = all.tasks[0];
      assert.equal(row.title, "Ship M2");
      assert.equal(Object.hasOwn(row, "acceptance_count"), true);
      assert.equal(Object.hasOwn(row, "evolution_cadence"), true);
      for (const field of ["description", "acceptance", "evolution"]) {
        assert.equal(Object.hasOwn(row, field), false, `a summary must not carry ${field}`);
      }
      assert.equal(Object.hasOwn(row.meta, "acceptance"), false, "the meta seed is stripped");

      const human = run(["issue", "list"]);
      assert.match(human.stdout, /DEMO-0001\s+Ship M2\s+todo\s+medium/);
    });
  });

  it("gets a task by identifier and by id, and reports a miss as NOT_FOUND", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run);
      const byIdentifier = dataOf(run(["issue", "get", "DEMO-0001", "--json"]));
      assert.equal(byIdentifier.task.id, created.task.id);
      assert.deepEqual(byIdentifier.report_waivers, []);

      const byId = dataOf(run(["issue", "get", created.task.id, "--json"]));
      assert.equal(byId.task.identifier, "DEMO-0001");

      const human = run(["issue", "get", "DEMO-0001"]);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /^title\s+Ship M2$/m);

      const missing = run(["issue", "get", "NOPE-9999", "--json"]);
      assert.equal(missing.status, 4);
      assert.equal(JSON.parse(missing.stdout).error.code, "NOT_FOUND");
    });
  });

  it("shows the whole card in the human read — title, labels, meta, description, snapshot", async () => {
    await board(async ({ run }) => {
      createIssue(run, [
        "--acceptance", "cli works",
        "--acceptance", "gate visible",
        "--label", "infra",
        "--label", "m2",
        "--description-file", textFile("The long story."),
        "--meta", "team=panel",
        "--target", "repo-a",
      ]);

      const human = run(["issue", "get", "DEMO-0001"]);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /^title\s+Ship M2$/m);
      assert.match(human.stdout, /^labels\s+infra, m2$/m);
      assert.match(human.stdout, /^description\s+The long story\.$/m);
      assert.match(human.stdout, /^acceptance\s+1\) cli works; 2\) gate visible$/m);
      assert.match(human.stdout, /^acceptance_revision\s+1$/m);
      assert.match(human.stdout, /^parent\s+-$/m);
      assert.match(human.stdout, /^awaiting_reason\s+-$/m);
      assert.match(human.stdout, /^review_of\s+-$/m);
      const metaLine = human.stdout.split("\n").find((line) => line.startsWith("meta"));
      assert.ok(metaLine !== undefined, "meta is printed");
      assert.match(metaLine, /"team":"panel"/);
      assert.match(metaLine, /"target":"repo-a"/);
    });
  });

  it("prints the reviewed card's identifier, not its internal id", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      deliverIssue(run, "DEMO-0001");
      createIssue(run, ["--review-of", "DEMO-0001", "--review-round", "1"]);

      const human = run(["issue", "get", "DEMO-0002"]);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /^review_of\s+DEMO-0001$/m);
      assert.match(human.stdout, /^review_round\s+1$/m);
    });
  });

  it("gets the card's attachments in both output shapes", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assert.deepEqual(dataOf(run(["issue", "get", "DEMO-0001", "--json"])).attachments, []);

      const dir = makeTempDir();
      const file = join(dir, "notes.txt");
      writeFileSync(file, "hello", "utf8");
      const added = dataOf(run(["attachment", "add", "DEMO-0001", "--file", file, "--json"]));

      const got = dataOf(run(["issue", "get", "DEMO-0001", "--json"]));
      assert.equal(got.attachments.length, 1);
      assert.equal(got.attachments[0].id, added.attachment.id);
      assert.equal(got.attachments[0].filename, "notes.txt");

      const human = run(["issue", "get", "DEMO-0001"]);
      assert.match(human.stdout, /notes\.txt/);
      assert.match(human.stdout, /5 B/);
    });
  });

  it("re-uses the existing card for a repeated --idem, and --allow-dup overrides it", async () => {
    await board(async ({ run }) => {
      const first = createIssue(run, ["--idem", "k-cli-1"]);
      const again = createIssue(run, ["--idem", "k-cli-1", "--title", "Retry"]);
      assert.equal(again.task.id, first.task.id);
      assert.equal(again.task.identifier, first.task.identifier);

      const dup = createIssue(run, ["--idem", "k-cli-1", "--allow-dup"]);
      assert.notEqual(dup.task.id, first.task.id);

      const all = dataOf(run(["issue", "list", "--json"]));
      assert.equal(all.tasks.length, 2, "the reuse wrote nothing; the dup added one");
    });
  });

  // A pipe holds 64 KiB before it starts pushing back. `process.exit()` right
  // after a large `write()` drops everything still buffered, so the reader gets
  // a truncated — but exit-0 — stdout. The loop's board read is exactly this
  // call, and a truncated board is a loop that sees nothing.
  it("gives the pipe the whole list when the payload outgrows the pipe buffer", async () => {
    // TP-0475 — a list row is the summary shape, so the filler has to live in a
    // field the collection still carries: the title. The drain bug is about the
    // CLI's stdout, not about which field made the payload big.
    const filler = "lorem ipsum ".repeat(600);
    await board(async ({ run }) => {
      for (let index = 0; index < 12; index += 1) {
        createIssue(run, ["--title", `bulk ${index} ${filler}`]);
      }
      const listed = run(["issue", "list", "--limit", "500", "--json"]);
      assert.equal(listed.status, 0);
      assert.ok(
        listed.stdout.length > 65_536,
        `the payload must outgrow the pipe buffer to prove anything: ${listed.stdout.length} bytes`,
      );
      const body = JSON.parse(listed.stdout);
      assert.equal(body.ok, true);
      assert.equal(body.data.tasks.length, 12);
    });
  });

  // The other half of letting stdout drain: the reader may stop first. `… | head`
  // closes the pipe mid-document, and Node raises `EPIPE` on the stream — which
  // without a listener is an unhandled `'error'` event: a stack trace and exit 1
  // where a silent stop is the convention. The reader asked for no more, so the
  // CLI must not turn that into a crash.
  it("stops quietly when the reader closes the pipe early", async () => {
    await board(async ({ run, url, dataDir }) => {
      const card = createIssue(run, ["--title", "big", "--description-file", textFile("x".repeat(120_000))]);
      const child = spawn(
        process.execPath,
        [
          CLI,
          "--as-human=true",
          "issue",
          "get",
          card.task.identifier,
          "--json",
          "--url",
          url,
        ],
        {
          env: {
            ...baseEnv(),
            TASKD_DATA_DIR: dataDir,
            TASKD_RUNTIME_POINTER: join(dataDir, "runtime.json"),
            TASKD_PORT: "0",
            TASKD_NO_AUTOSTART: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      // Read one chunk (as much as the pipe held) and hang up, like `head` does.
      // The exit listener keeps a CLI that dies before writing from hanging the
      // test on a `data` event that will never come.
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        child.stdout.once("data", () => {
          child.stdout.destroy();
          done();
        });
        child.once("exit", done);
      });
      const code = await new Promise((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once("exit", resolve);
      });
      assert.equal(code, 0, `an early-closing reader must not crash the CLI: ${stderr}`);
      assert.equal(stderr.includes("EPIPE"), false, stderr);
      assert.equal(stderr.includes("ENOTCONN"), false, stderr);
      assert.equal(stderr.includes("process_crash"), false, stderr);
    });
  });
});

describe("cli/issue — `issue get` item read", () => {
  /**
   * Seed a trail straight over HTTP. 505 `taskctl comment add` processes would
   * dominate the suite for the same rows; the CLI's own reads are what this
   * case is about.
   */
  async function seedComments(url, token, ref, count) {
    for (let index = 1; index <= count; index += 1) {
      const response = await fetch(
        `${url}/api/v1/tasks/${encodeURIComponent(ref)}/comments`,
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ body: `c${index}` }),
        },
      );
      assert.equal(response.ok, true, `seed comment ${index}`);
    }
  }

  /** Seed one comment through the file-only body channel. */
  function seedComment(run, ref, kind, body) {
    const file = join(makeTempDir(), "seed-comment.md");
    writeFileSync(file, body, "utf8");
    run(["comment", "add", ref, "--kind", kind, "--file", file, "--json"]);
  }

  /** A card with comments, a report, a blocker edge and a session. */
  async function seeded(run) {
    const created = createIssue(run, ["--title", "Needs a progress answer"]);
    const ref = created.task.identifier;
    seedComment(run, ref, "note", "first note");
    seedComment(run, ref, "decision", "second note");
    const blocker = createIssue(run, ["--title", "Blocker"]);
    run(["relation", "add", blocker.task.identifier, "--type", "blocks", "--target", ref, "--json"]);
    run([
      "session", "set", ref, "--seg", "work", "--owner-kind", "claude", "--owner", "linus", "--json",
    ]);
    deliverIssue(run, ref);
    return { ref, blocker: blocker.task.identifier };
  }

  it("carries the card, its trail and every direct collection in one answer", async () => {
    await board(async ({ run }) => {
      const { ref } = await seeded(run);
      const got = dataOf(run(["issue", "get", ref, "--json"]));
      assert.deepEqual(Object.keys(got).sort(), [
        "attachments", "comments", "relations", "report_waivers", "reports",
        "sessions", "task", "token_source",
      ], "the item read carries the five collections; activities stays its own route");
      assert.equal(got.comments.length, 2);
      assert.equal(got.relations.blocked_by.length, 1);
      assert.equal(got.reports.length >= 1, true, "the delivery report is on the item");
      assert.equal(got.sessions.length, 1);
      assert.equal(Object.hasOwn(got, "activities"), false);
    });
  });

  it("returns exactly what each standalone read returns", async () => {
    await board(async ({ run }) => {
      const { ref } = await seeded(run);
      const got = dataOf(run(["issue", "get", ref, "--json"]));

      assert.deepEqual(
        got.comments,
        dataOf(run(["comment", "list", ref, "--limit", "50", "--json"])).comments,
      );
      assert.deepEqual(got.reports, dataOf(run(["report", "list", ref, "--json"])).reports);
      assert.deepEqual(got.sessions, dataOf(run(["session", "list", ref, "--json"])).sessions);

      // `relation list` is the same object minus the two keys the card read
      // already answers: `task_id` (it is `data.task.id`) and `token_source`.
      const { task_id: _taskId, token_source: _tokenSource, ...edges } =
        dataOf(run(["relation", "list", ref, "--json"]));
      assert.deepEqual(got.relations, edges);
    });
  });

  it("caps the comment trail with --limit, newest first; 0 means no cap", async () => {
    await board(async ({ run }) => {
      const { ref } = await seeded(run);
      const one = dataOf(run(["issue", "get", ref, "--json", "--limit", "1"]));
      assert.equal(one.comments.length, 1);
      assert.equal(one.comments[0].body, "second note");

      const none = dataOf(run(["issue", "get", ref, "--json", "--limit", "0"]));
      assert.equal(none.comments.length, 2, "0 means no cap");
    });
  });

  it("reads --limit 0 as the whole trail, past the 500-row storage default", async () => {
    await board(async ({ run, url, token }) => {
      const created = createIssue(run, ["--title", "Trail past 500"]);
      await seedComments(url, token, created.task.identifier, 505);

      const all = dataOf(
        run(["issue", "get", created.task.identifier, "--json", "--limit", "0"]),
      );
      assert.equal(all.comments.length, 505, "0 is no cap, not the 500-row default");

      const byDefault = dataOf(run(["issue", "get", created.task.identifier, "--json"]));
      assert.equal(byDefault.comments.length, 50, "the default is still the newest 50");

      const explicit = dataOf(
        run(["issue", "get", created.task.identifier, "--json", "--limit", "505"]),
      );
      assert.equal(explicit.comments.length, 505);
    });
  });

  it("refuses the removed --include flag as an unknown option (exit 5)", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const bogus = run(["issue", "get", "DEMO-0001", "--json", "--include", "comments"]);
      assert.equal(bogus.status, 5);
      assert.equal(errorOf(bogus).code, "CLI_USAGE");
      assert.match(JSON.stringify(errorOf(bogus)), /--include/);
    });
  });

  it("summarises the collections in the human read", async () => {
    await board(async ({ run }) => {
      const { ref } = await seeded(run);
      const human = run(["issue", "get", ref]);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /2 comments/);
      assert.match(human.stdout, /1 report/);
      assert.match(human.stdout, /1 blockers, 0 children/);
      assert.match(human.stdout, /1 session/);
    });
  });
});

describe("cli/issue — update, move, assign, archive", () => {
  it("updates metadata and acceptance, and refuses an empty update locally", async () => {
    await board(async ({ run }) => {
      createIssue(run);

      const updated = dataOf(run(["issue", "update", "DEMO-0001", "--acceptance", "a", "--acceptance", "b", "--json"]));
      assert.deepEqual(updated.task.acceptance, ["a", "b"], "the frozen baseline is the authority");

      const merged = dataOf(run(["issue", "update", "DEMO-0001", "--meta", "team=panel", "--json"]));
      assert.equal(merged.task.meta.team, "panel");
      assert.deepEqual(merged.task.acceptance, ["a", "b"], "a meta merge keeps the baseline");

      const nothing = run(["issue", "update", "DEMO-0001"]);
      assert.equal(nothing.status, 0, "nothing to do is not an error");
      assert.equal(nothing.stdout, "");
      assert.match(nothing.stderr, /nothing to update/);

      // The guard is not a change of its own: a call that carries only a fresh
      // --if-version has nothing to write, and still refuses locally.
      const version = dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task.version;
      const casOnly = run(["issue", "update", "DEMO-0001", "--if-version", String(version)]);
      assert.equal(casOnly.status, 0, "a guard with nothing to change is not a write");
      assert.equal(casOnly.stdout, "");
      assert.match(casOnly.stderr, /nothing to update/);
    });
  });

  it("derives the acceptance list in one PATCH on a claimed card, preserving meta", async () => {
    await board(async ({ run }) => {
      createIssue(run, ["--target", "src/x", "--meta", "epic_triage=off"]);
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));

      const updated = dataOf(
        run([
          "issue", "update", "DEMO-0001",
          "--acceptance", "a", "--acceptance", "b",
          "--meta", "acceptance_derived=yes", "--json",
        ]),
      );

      assert.equal(updated.task.status, "in_progress");
      assert.deepEqual(updated.task.acceptance, ["a", "b"]);
      assert.equal(updated.task.meta.acceptance_derived, "yes");
      assert.equal(updated.task.meta.target, "src/x");
      assert.equal(updated.task.meta.epic_triage, "off");
    });
  });

  it("never lets --status through update: it points at move/deliver", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const result = run(["issue", "update", "DEMO-0001", "--json"]);
      assert.equal(result.status, 0);

      // `--status` is not a declared flag on update, so it is a usage error with
      // the fix named in the help; the service refusal is covered in
      // test/server/routes.test.mjs.
      const withStatus = run(["issue", "update", "DEMO-0001", "--status", "done", "--json"]);
      assert.equal(withStatus.status, 5);
      assert.match(JSON.parse(withStatus.stdout).error.message, /unknown option --status/);
    });
  });

  it("issue update forwards if_version and refuses a stale write", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      // The card moves from version 1 to 2, so version 1 is stale below.
      const first = dataOf(run(["issue", "update", "DEMO-0001", "--title", "T2", "--json"]));
      assert.equal(first.task.version, 2);
      assert.equal(first.task.title, "T2");

      const stale = run(["issue", "update", "DEMO-0001", "--title", "STALE", "--if-version", "1", "--json"]);
      assert.equal(stale.status, 5);
      assert.equal(errorOf(stale).code, "VERSION_CONFLICT");
      assert.equal(
        dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task.title,
        "T2",
        "a refused update writes nothing",
      );

      // The acceptance append is updateTask's first write; a stale caller CAS
      // must guard it too, not be bypassed by the append's own revision check.
      const acceptanceStale = run([
        "issue", "update", "DEMO-0001", "--acceptance", "a", "--if-version", "1", "--json",
      ]);
      assert.equal(acceptanceStale.status, 5);
      assert.equal(errorOf(acceptanceStale).code, "VERSION_CONFLICT");
      assert.deepEqual(
        dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task.acceptance,
        [],
        "no criterion was frozen",
      );

      const fresh = dataOf(run(["issue", "update", "DEMO-0001", "--title", "T3", "--if-version", "2", "--json"]));
      assert.equal(fresh.task.title, "T3");
      assert.equal(fresh.task.version, 3);
    });
  });

  it("moves a task, and reports an illegal transition as INVALID_TRANSITION", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const moved = dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));
      assert.equal(moved.task.status, "in_progress");

      const illegal = run(["issue", "move", "DEMO-0001", "done", "--json"]);
      assert.equal(illegal.status, 5);
      const error = JSON.parse(illegal.stdout).error;
      assert.equal(error.code, "INVALID_TRANSITION");
      assert.equal(error.http, 409);
    });
  });

  it("assigns by free text and by id, and resolves the dictionary", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const assigned = dataOf(run(["issue", "assign", "DEMO-0001", "--assignee", "Linus", "--json"]));
      assert.equal(assigned.task.assignee.display_name, "Linus");

      const entries = dataOf(run(["actors", "list", "--json"]));
      // Two rows: the human writer, recorded as the reporter by the create
      // default, and the assignee this command just resolved.
      assert.equal(entries.entries.length, 2);
      const id = entries.entries.find((entry) => entry.display_name === "Linus").id;

      const byId = dataOf(run(["issue", "assign", "DEMO-0001", "--assignee-id", id, "--json"]));
      assert.equal(byId.task.assignee.id, id, "an exact id round-trips");

      const reporter = dataOf(run(["issue", "assign", "DEMO-0001", "--reporter", "elon", "--json"]));
      assert.equal(reporter.task.reporter.display_name, "elon");
      assert.equal(reporter.task.reporter.id.length > 0, true);
    });
  });

  it("archives a finished task, and refuses one that is still open", async () => {
    await board(async ({ run }) => {
      createIssue(run);

      const tooEarly = run(["issue", "archive", "DEMO-0001", "--json"]);
      assert.equal(tooEarly.status, 5);
      assert.equal(JSON.parse(tooEarly.stdout).error.code, "ARCHIVE_NOT_TERMINAL");

      dataOf(run(["issue", "move", "DEMO-0001", "canceled", "--json"]));
      const refused = run(["issue", "archive", "DEMO-0001", "--json"]);
      assert.equal(refused.status, 5, "the 7-day window has not passed");

      const archived = dataOf(run(["issue", "archive", "DEMO-0001", "--days", "0", "--json"]));
      assert.equal(typeof archived.task.archived_at, "string");

      const listed = dataOf(run(["issue", "list", "--json"]));
      assert.equal(listed.tasks.length, 0, "archived tasks are hidden by default");
      const withArchived = dataOf(run(["issue", "list", "--include-archived", "--json"]));
      assert.equal(withArchived.tasks.length, 1);
    });
  });
});

describe("cli/issue — every flag the command declares", () => {
  it("create carries description, status, kind, labels, meta and both dictionary kinds", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, [
        "--description-file", textFile("a longer story"),
        "--status", "backlog",
        "--kind", "epic",
        "--priority", "urgent",
        "--label", "x",
        "--meta", "team=panel",
        "--assignee", "linus",
        "--assignee-kind", "agent",
        "--reporter", "elon",
        "--reporter-kind", "human",
        "--force-create",
      ]);
      assert.equal(created.task.status, "backlog");
      assert.equal(created.task.kind, "epic");
      assert.equal(created.task.description, "a longer story");
      assert.equal(created.task.priority, "urgent");
      assert.deepEqual(created.task.labels, ["x"]);
      assert.equal(created.task.meta.team, "panel");
      assert.equal(created.task.reporter.display_name, "elon");
      assert.equal(created.task.reporter.kind, "human");
    });
  });

  it("create can pick an assignee by id", async () => {
    await board(async ({ run }) => {
      createIssue(run, ["--assignee", "linus"]);
      const id = dataOf(run(["actors", "list", "--json"])).entries[0].id;
      const created = createIssue(run, ["--title", "Second", "--assignee-id", id]);
      assert.equal(created.task.assignee.id, id);
    });
  });

  it("update carries description, priority, kind and labels", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const updated = dataOf(
        run([
          "issue", "update", "DEMO-0001",
          "--description-file", textFile("d"),
          "--priority", "low",
          "--kind", "epic",
          "--label", "one", "--label", "two",
          "--json",
        ]),
      );
      assert.equal(updated.task.description, "d");
      assert.equal(updated.task.priority, "low");
      assert.equal(updated.task.kind, "epic");
      assert.deepEqual(updated.task.labels, ["one", "two"]);
    });
  });

  it("list filters by assignee and includes archived rows on request", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, ["--assignee", "linus"]);
      const id = created.task.assignee.id;
      assert.equal(dataOf(run(["issue", "list", "--assignee-id", id, "--json"])).tasks.length, 1);
      assert.equal(dataOf(run(["issue", "list", "--assignee-id", "nobody", "--json"])).tasks.length, 0);

      dataOf(run(["issue", "move", "DEMO-0001", "canceled", "--json"]));
      dataOf(run(["issue", "archive", "DEMO-0001", "--days", "0", "--json"]));
      assert.equal(dataOf(run(["issue", "list", "--include-archived", "--json"])).tasks.length, 1);
    });
  });

  it("list pushes parent, kind, label, target and meta filters through to the board", async () => {
    await board(async ({ run }) => {
      // Only an epic may be a parent (`tr_rel_parent_epic`).
      const parent = createIssue(run, ["--title", "Parent", "--kind", "epic"]);
      const child = createIssue(run, [
        "--title", "Child",
        "--label", "ui",
        "--meta", "flow=review",
        "--target", "app",
      ]);
      const other = createIssue(run, ["--title", "Other", "--label", "api", "--assignee", "grace"]);
      dataOf(
        run(["relation", "add", parent.task.identifier, "--type", "parent", "--target", child.task.identifier, "--json"]),
      );

      const refs = (result) => result.tasks.map((task) => task.identifier);
      assert.deepEqual(refs(dataOf(run(["issue", "list", "--parent", parent.task.identifier, "--json"]))), [child.task.identifier]);
      assert.deepEqual(
        refs(dataOf(run(["issue", "list", "--kind", "task", "--json"]))).sort(),
        [child.task.identifier, other.task.identifier].sort(),
      );
      assert.deepEqual(refs(dataOf(run(["issue", "list", "--kind", "epic", "--json"]))), [parent.task.identifier]);
      assert.deepEqual(refs(dataOf(run(["issue", "list", "--label", "ui", "--json"]))), [child.task.identifier]);
      assert.deepEqual(refs(dataOf(run(["issue", "list", "--label", "ui", "--label", "api", "--json"]))), []);
      assert.deepEqual(refs(dataOf(run(["issue", "list", "--target", "app", "--json"]))), [child.task.identifier]);
      assert.deepEqual(
        refs(dataOf(run(["issue", "list", "--meta", "flow=review", "--json"]))),
        [child.task.identifier],
      );
      assert.deepEqual(refs(dataOf(run(["issue", "list", "--meta", "flow=nope", "--json"]))), []);
      // The dictionary spelling of the assignee filter, not the id one.
      assert.deepEqual(refs(dataOf(run(["issue", "list", "--assignee", "grace", "--json"]))), [other.task.identifier]);
      assert.deepEqual(refs(dataOf(run(["issue", "list", "--assignee", "nobody", "--json"]))), []);

      const both = run(["issue", "list", "--assignee", "grace", "--assignee-id", "x", "--json"]);
      assert.equal(both.status, 5);
      assert.equal(errorOf(both).code, "VALIDATION_FAILED");
    });
  });

  it("reads --kind literally, and creates a review through --review-of", async () => {
    await board(async ({ run }) => {
      const original = createIssue(run, ["--title", "Original"]);
      deliverIssue(run, original.task.identifier);
      const review = createIssue(run, [
        "--title", "Review",
        "--review-of", original.task.identifier,
        "--review-round", "1",
      ]);
      const plain = createIssue(run, ["--title", "Plain"]);
      assert.equal(review.task.kind, "review", "--review-of lands the review kind");

      const listed = dataOf(run(["issue", "list", "--kind", "review", "--json"]));
      assert.deepEqual(listed.tasks.map((task) => task.identifier), [review.task.identifier]);
      assert.equal(listed.tasks[0].role, "review");

      // ADR 0014 — `kind=task` is the stored type, read literally.
      const tasks = dataOf(run(["issue", "list", "--kind", "task", "--json"]));
      assert.deepEqual(
        tasks.tasks.map((task) => task.identifier).sort(),
        [original.task.identifier, plain.task.identifier].sort(),
      );
      assert.equal(tasks.tasks.find((task) => task.identifier === plain.task.identifier).role, "task");

      // An explicit review kind is accepted only with its marker.
      const explicit = createIssue(run, [
        "--title", "Explicit review",
        "--kind", "review",
        "--review-of", original.task.identifier,
        "--review-round", "1",
      ]);
      assert.equal(explicit.task.kind, "review");

      const refused = run(["issue", "create", "--project", "demo", "--title", "Nope", "--kind", "review", "--json"]);
      assert.equal(refused.status, 5);
      assert.equal(errorOf(refused).code, "VALIDATION_FAILED");
      assert.equal(errorOf(refused).details.field, "kind");
    });
  });

  it("list filters by the card being reviewed", async () => {
    await board(async ({ run }) => {
      const original = createIssue(run);
      deliverIssue(run, original.task.identifier);
      const review = createIssue(run, [
        "--title", "Review",
        "--review-of", "DEMO-0001",
        "--review-round", "1",
        "--assignee", "linus",
      ]);
      createIssue(run, ["--title", "Unrelated"]);

      const byIdentifier = dataOf(run(["issue", "list", "--review-of", "DEMO-0001", "--json"]));
      assert.deepEqual(byIdentifier.tasks.map((task) => task.identifier), [review.task.identifier]);

      const byId = dataOf(run(["issue", "list", "--review-of", original.task.id, "--json"]));
      assert.deepEqual(byId.tasks.map((task) => task.identifier), [review.task.identifier]);

      const byAssignee = dataOf(
        run(["issue", "list", "--review-of", "DEMO-0001", "--assignee-id", review.task.assignee.id, "--json"]),
      );
      assert.deepEqual(byAssignee.tasks.map((task) => task.identifier), [review.task.identifier]);

      const byStatus = dataOf(run(["issue", "list", "--review-of", "DEMO-0001", "--status", "done", "--json"]));
      assert.deepEqual(byStatus.tasks, []);

      dataOf(run(["issue", "move", review.task.identifier, "canceled", "--json"]));
      dataOf(run(["issue", "archive", review.task.identifier, "--days", "0", "--json"]));
      assert.equal(dataOf(run(["issue", "list", "--review-of", "DEMO-0001", "--json"])).tasks.length, 0);
      assert.equal(
        dataOf(run(["issue", "list", "--review-of", "DEMO-0001", "--include-archived", "--json"])).tasks.length,
        1,
      );

      const missing = run(["issue", "list", "--review-of", "NOPE-9999", "--json"]);
      assert.equal(missing.status, 4);
      assert.equal(errorOf(missing).code, "NOT_FOUND");
    });
  });

  it("move and assign accept if_version and force-create", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const task = dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task;
      const moved = dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--if-version", String(task.version), "--json"]));
      assert.equal(moved.task.status, "in_progress");

      const conflicts = run(["issue", "move", "DEMO-0001", "blocked", "--if-version", "1", "--json"]);
      assert.equal(conflicts.status, 5);
      assert.equal(JSON.parse(conflicts.stdout).error.code, "VERSION_CONFLICT");

      const assigned = dataOf(run(["issue", "assign", "DEMO-0001", "--assignee", "lin", "--force-create", "--json"]));
      assert.equal(assigned.task.assignee.display_name, "lin");

      // `assign` is `update` with the dictionary in play, so its CAS is the same
      // wire guard. `task.version` is the pre-move version 1; the move and the
      // assign above have both bumped it.
      const assignStale = run([
        "issue", "assign", "DEMO-0001",
        "--assignee-id", assigned.task.assignee.id,
        "--if-version", String(task.version),
        "--json",
      ]);
      assert.equal(assignStale.status, 5);
      assert.equal(errorOf(assignStale).code, "VERSION_CONFLICT");

      const assignFresh = dataOf(run([
        "issue", "assign", "DEMO-0001",
        "--assignee-id", assigned.task.assignee.id,
        "--if-version", String(assigned.task.version),
        "--json",
      ]));
      assert.equal(assignFresh.task.version, assigned.task.version + 1);
    });
  });

  it("deliver records seg and session, and takes an if_version guard", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));
      const report = {
        conclusion: "done",
        acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
        evidence: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "x" },
        ],
      };
      const delivered = dataOf(
        run(["issue", "deliver", "DEMO-0001", "--report-file", "-", "--seg", "seg2", "--actor-kind", "claude", "--session-id", "session-2", "--json"], {
          input: JSON.stringify(report),
        }),
      );
      assert.equal(delivered.report.seg, "seg2");
      assert.equal(delivered.report.session_id, "session-2");
      assert.equal(delivered.report.acceptance.length, 1);
    });
  });

  it("prints a task with its waiver line when one is on record", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));
      dataOf(run(["issue", "move", "DEMO-0001", "in_review", "--no-report", "--reason", "hotfix: later", "--json"]));
      const human = run(["issue", "get", "DEMO-0001"]);
      assert.match(human.stdout, /waiver\s+round 1: hotfix: later/);
      assert.match(human.stdout, /waivers\s+1 on record/);
    });
  });
});

describe("cli/issue — the evolution kind (ADR 0027)", () => {
  it("creates a human's evolution, reads the brief back and lists it by kind", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, [
        "--kind", "evolution",
        "--goal", "the goal is reached",
        "--criterion", "first criterion",
        "--criterion", "second criterion",
        "--max-rounds", "20",
      ]);
      assert.equal(created.task.kind, "evolution");
      assert.equal(created.task.role, "evolution");
      assert.equal(created.task.evolution.goal, "the goal is reached");
      assert.deepEqual(created.task.evolution.criteria, ["first criterion", "second criterion"]);
      assert.equal(created.task.evolution.max_rounds, 20);
      assert.ok(
        typeof created.task.evolution.frozen_by === "string" && created.task.evolution.frozen_by !== "",
        "the freeze names the person",
      );
      assert.deepEqual(created.task.acceptance, created.task.evolution.criteria);

      const got = dataOf(run(["issue", "get", created.task.identifier, "--json"]));
      assert.equal(got.task.evolution.goal, "the goal is reached");
      assert.match(
        run(["issue", "get", created.task.identifier]).stdout,
        /the goal is reached/,
        "the human view prints the brief",
      );

      const listed = dataOf(run(["issue", "list", "--kind", "evolution", "--json"]));
      assert.deepEqual(listed.tasks.map((task) => task.identifier), [created.task.identifier]);
    });
  });

  it("updates the brief — a director's slice cadence, a human's goal and criterion", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, [
        "--kind", "evolution", "--goal", "the goal", "--criterion", "one",
      ]);
      const sliced = dataOf(
        run(
          ["issue", "update", created.task.identifier, "--evolution-slice-rounds", "6", "--json"],
          { actorKind: "agent" },
        ),
      );
      assert.equal(sliced.task.evolution.slice_rounds, 6);

      const appended = dataOf(
        run(["issue", "update", created.task.identifier, "--criterion", "two", "--json"]),
      );
      assert.deepEqual(appended.task.evolution.criteria, ["one", "two"]);
      assert.deepEqual(appended.task.acceptance, ["one", "two"], "the baseline grows with the brief");

      const agentAim = run(
        ["issue", "update", created.task.identifier, "--goal", "an agent's goal", "--json"],
        { actorKind: "agent" },
      );
      assert.equal(errorOf(agentAim).code, "VALIDATION_FAILED");
    });
  });

  it("carries an agent's intake draft to a frozen, released evolution", async () => {
    await board(async ({ run }) => {
      const draft = dataOf(
        run(
          [
            "issue", "create", "--project", "demo", "--title", "An outcome",
            "--kind", "evolution", "--status", "backlog",
            "--meta", "intake_request=IN-1",
            "--goal", "the outcome", "--criterion", "the person's criterion", "--json",
          ],
          { actorKind: "agent" },
        ),
      );
      assert.equal(draft.task.status, "backlog");
      assert.equal(draft.task.evolution.frozen_at, undefined);

      commentFromFile(run, draft.task.identifier, "confirm_request", "confirm?", { actorKind: "agent" });
      const early = run(
        ["issue", "update", draft.task.identifier, "--evolution-freeze", "--json"],
        { actorKind: "agent" },
      );
      assert.equal(errorOf(early).code, "VALIDATION_FAILED");

      commentFromFile(run, draft.task.identifier, "confirm", "confirmed");
      const frozen = dataOf(
        run(["issue", "update", draft.task.identifier, "--evolution-freeze", "--json"], {
          actorKind: "agent",
        }),
      );
      assert.ok(frozen.task.evolution.frozen_at);
      assert.ok(
        typeof frozen.task.evolution.frozen_by === "string" && frozen.task.evolution.frozen_by !== "",
        "the freeze names the person who confirmed",
      );

      const released = dataOf(
        run(
          ["issue", "move", draft.task.identifier, "todo", "--if-version", String(frozen.task.version), "--json"],
          { actorKind: "agent" },
        ),
      );
      assert.equal(released.task.status, "todo");
    });
  });

  it("lets a human raise the safety cap but not an agent", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, [
        "--kind", "evolution", "--goal", "a goal", "--criterion", "one",
      ]);
      const raised = dataOf(
        run(["issue", "update", created.task.identifier, "--evolution-max-rounds", "40", "--json"]),
      );
      assert.equal(raised.task.evolution.max_rounds, 40);
      const refused = run(
        ["issue", "update", created.task.identifier, "--evolution-max-rounds", "40", "--json"],
        { actorKind: "agent" },
      );
      assert.equal(errorOf(refused).code, "VALIDATION_FAILED");
    });
  });

  it("refuses an agent the human's brief, and every kind change", async () => {
    await board(async ({ run }) => {
      const refused = run(
        [
          "issue", "create", "--project", "demo", "--title", "draft",
          "--kind", "evolution", "--goal", "x", "--criterion", "c", "--json",
        ],
        { actorKind: "agent" },
      );
      assert.equal(errorOf(refused).code, "VALIDATION_FAILED");

      const evolution = createIssue(run, [
        "--kind", "evolution", "--goal", "a goal", "--criterion", "one",
      ]);
      const intoEvolution = run([
        "issue", "update", evolution.task.identifier, "--kind", "evolution", "--json",
      ]);
      assert.equal(errorOf(intoEvolution).code, "VALIDATION_FAILED");
      assert.equal(errorOf(intoEvolution).details.field, "kind");
    });
  });
});

describe("cli/issue — an empty board reads as 'no tasks'", () => {
  it("says so instead of printing an empty table", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assert.equal(run(["issue", "list", "--status", "canceled"]).stdout.trim(), "no tasks");
      assert.match(run(["comment", "list", "DEMO-0001"]).stdout, /no comments|created_at/);
      assert.equal(run(["session", "list", "DEMO-0001"]).stdout.trim(), "no sessions");
      assert.equal(run(["relation", "list", "DEMO-0001"]).stdout.trim(), "no relations");
    });
  });
});

describe("cli/issue — the actor recorded on a report", () => {
  it("uses the caller as the author when the report does not name one, and honours it when it does", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));
      const report = {
        conclusion: "done",
        acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
        evidence: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "x" },
        ],
      };

      // No author in the payload: the CLI fills it in from the actor flags.
      const anonymous = dataOf(
        run(["issue", "deliver", "DEMO-0001", "--report-file", "-", "--agent", "linus", "--json"], {
          input: JSON.stringify(report),
        }),
      );
      assert.equal(anonymous.report.author.display_name, "linus");

      // An explicit `author: null` is the same as omitting it.
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));
      const explicitNull = dataOf(
        run(["issue", "deliver", "DEMO-0001", "--report-file", "-", "--agent", "terry", "--json"], {
          input: JSON.stringify({ ...report, author: null }),
        }),
      );
      assert.equal(explicitNull.report.author.display_name, "terry");

      // A named author wins.
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));
      const named = dataOf(
        run(["issue", "deliver", "DEMO-0001", "--report-file", "-", "--agent", "terry", "--json"], {
          input: JSON.stringify({ ...report, author: { kind: "agent", id: "linus" } }),
        }),
      );
      assert.equal(named.report.author.display_name, "linus");
    });
  });
});

describe("cli/issue — candidates (the poll read)", () => {
  it("lists claimable cards and excludes unmet deps and epics", async () => {
    await board(async ({ run }) => {
      // `--allow-dup` keeps the cards distinct: they share one assignee, so
      // the creation idempotency key would otherwise converge them onto one card.
      const ready = createIssue(run, ["--title", "Ready", "--assignee", "pollbot", "--assignee-kind", "agent", "--allow-dup"]);
      createIssue(run, ["--title", "Epic", "--kind", "epic", "--assignee", "pollbot", "--assignee-kind", "agent", "--allow-dup"]);
      const blocked = createIssue(run, ["--title", "Blocked", "--assignee", "pollbot", "--assignee-kind", "agent", "--allow-dup"]);
      const blocker = createIssue(run, ["--title", "Blocker", "--assignee", "pollbot", "--assignee-kind", "agent", "--allow-dup"]);
      // `blocks` source = blocker, target = blocked — the blocked card's depends_on.
      dataOf(run(["relation", "add", blocker.task.identifier, "--type", "blocks", "--target", blocked.task.identifier, "--json"]));

      const candidates = dataOf(run(["issue", "candidates", "--assignee", "pollbot", "--json"]));
      // Weight-ordered by default, so the two survivors may arrive in either
      // order; the assertion's point is the exclusion.
      assert.deepEqual(
        candidates.candidates.map((c) => c.identifier).sort(),
        [ready.task.identifier, blocker.task.identifier].sort(),
        "the blocked card is excluded (depends_on unmet) and so is the epic",
      );
      assert.equal(candidates.candidates[0].status, "todo");
      assert.equal(candidates.candidates[0].project, "demo");
      assert.equal(candidates.candidates[0].reason, "ready");

      const human = run(["issue", "candidates", "--assignee", "pollbot"]);
      assert.match(human.stdout, new RegExp(`${ready.task.identifier}\\s+todo\\s+medium`));
      assert.match(human.stdout, new RegExp(`${blocker.task.identifier}\\s+todo\\s+medium`));

      // 0038 — the kind is retired: no read special-cases it, and a create that
      // asks for it is refused at the flag layer (CLI_USAGE; the HTTP body path
      // answers VALIDATION_FAILED for the same value).
      const retired = run(["issue", "create", "--title", "Rebuild dist", "--kind", "deploy", "--assignee", "pollbot", "--assignee-kind", "agent", "--json"]);
      assert.equal(errorOf(retired).code, "CLI_USAGE");
    });
  });

  it("--include-unassigned adds the unassigned public pool (supervisor policy)", async () => {
    await board(async ({ run }) => {
      const assigned = createIssue(run, ["--title", "Assigned", "--assignee", "pollbot", "--assignee-kind", "agent", "--allow-dup"]);
      const pool = createIssue(run, ["--title", "Public pool", "--allow-dup"]);
      createIssue(run, ["--title", "Someone else", "--assignee", "terry", "--assignee-kind", "agent", "--allow-dup"]);
      createIssue(run, ["--title", "Pool epic", "--kind", "epic", "--allow-dup"]);

      const without = dataOf(run(["issue", "candidates", "--assignee", "pollbot", "--json"]));
      assert.deepEqual(without.candidates.map((c) => c.identifier), [assigned.task.identifier]);

      const withPool = dataOf(
        run(["issue", "candidates", "--assignee", "pollbot", "--include-unassigned", "--json"]),
      );
      assert.deepEqual(
        withPool.candidates.map((c) => c.identifier),
        [assigned.task.identifier, pool.task.identifier],
        "the public pool admits an unassigned card — but not the epic in it",
      );
      assert.equal(withPool.candidates[1].reason, "unassigned");
    });
  });

  it("refuses a missing --assignee as a usage error", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const missing = run(["issue", "candidates", "--json"]);
      assert.equal(missing.status, 5);
      assert.match(JSON.parse(missing.stdout).error.message, /--assignee is required/);
    });
  });
});

describe("cli/issue — move enforces the assignee (T-20261009-230500)", () => {
  const assignLinus = (run) =>
    dataOf(run(["issue", "assign", "DEMO-0001", "--assignee", "Linus", "--json"]));

  it("lets the assignee move their own card to in_progress", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assignLinus(run);
      const moved = dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--agent", "linus", "--json"]));
      assert.equal(moved.task.status, "in_progress");
      // `norm` folds the case, so the claimant `linus` is the assignee actor row
      // `Linus` — the spelling the dictionary saw first wins.
      assert.equal(moved.task.claimed_by_actor.display_name, "Linus");
    });
  });

  it("refuses a different actor with not_assignee (409)", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assignLinus(run);
      const refused = run(["issue", "move", "DEMO-0001", "in_progress", "--json"]);
      assert.equal(refused.status, 5);
      const error = JSON.parse(refused.stdout).error;
      assert.equal(error.code, "not_assignee");
      assert.equal(error.http, 409);
      assert.match(error.hint.fix, /--allow-steal/);
    });
  });

  it("takes it with --allow-steal --reason, and the takeover is readable", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assignLinus(run);
      const moved = dataOf(
        run([
          "issue", "move", "DEMO-0001", "in_progress",
          "--allow-steal", "--reason", "linus is on another card",
          "--agent", "elon", "--json",
        ]),
      );
      assert.equal(moved.task.claimed_by_actor.display_name, "elon");

      const comments = dataOf(run(["comment", "list", "DEMO-0001", "--json"])).comments;
      assert.equal(comments.length, 1);
      assert.equal(comments[0].kind, "change");
      assert.match(comments[0].body, /elon/);
      assert.match(comments[0].body, /linus/);
    });
  });

  it("refuses --allow-steal without a real reason, as a usage error (exit 5)", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assignLinus(run);

      const missing = run(["issue", "move", "DEMO-0001", "in_progress", "--allow-steal", "--json"]);
      assert.equal(missing.status, 5);
      assert.equal(JSON.parse(missing.stdout).error.code, "CLI_USAGE");

      const short = run([
        "issue", "move", "DEMO-0001", "in_progress",
        "--allow-steal", "--reason", "short", "--json",
      ]);
      assert.equal(short.status, 5);
      assert.match(JSON.parse(short.stdout).error.message, /--reason/);
    });
  });
});

describe("cli/issue — `issue heartbeat` (T-20261017-063818)", () => {
  // Until this command existed the rule "keep the heartbeat fresh (≤10 minutes)"
  // named no command at all, and the only way to reset the clock was to re-claim
  // the card. The board has no background pulse: whoever holds the claim is the
  // only thing that knows the work is still going, so the pulse is the holder's
  // to send — and these legs are the proof the holder can.
  const assignLinus = (run) => dataOf(run(["issue", "assign", "DEMO-0001", "--assignee", "Linus", "--json"]));

  it("pulses a claimed card without moving it, and prints the refreshed heartbeat", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assignLinus(run);
      const before = dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--agent", "linus", "--json"]));

      const pulsed = dataOf(run(["issue", "heartbeat", "DEMO-0001", "--agent", "linus", "--json"]));
      assert.equal(pulsed.task.status, "in_progress", "a pulse never moves the card");
      assert.equal(pulsed.task.claimed_by_actor.display_name, "Linus", "…nor changes who holds it");
      assert.equal(pulsed.task.claimed_at, before.task.claimed_at, "the claim itself is not re-stamped");
      assert.equal(pulsed.task.version, before.task.version + 1, "the pulse is exactly one write");

      // A separate process reads it back, so the pulse is on the card.
      const read = dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task;
      assert.equal(read.heartbeat_at, pulsed.task.heartbeat_at);

      const human = run(["issue", "heartbeat", "DEMO-0001", "--agent", "linus"]);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /DEMO-0001/);
      assert.match(human.stdout, /in_progress/);
    });
  });

  it("refuses a card that is not in_progress — there is nothing to pulse", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const refused = run(["issue", "heartbeat", "DEMO-0001", "--agent", "linus", "--json"]);
      assert.equal(refused.status, 5);
      const error = JSON.parse(refused.stdout).error;
      assert.equal(error.code, "INVALID_TRANSITION");
      assert.equal(error.http, 409);
      assert.match(error.message, /nothing to pulse/);
    });
  });

  it("refuses a non-holder with EXECUTION_ACTIVE, naming the holder", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assignLinus(run);
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--agent", "linus", "--json"]));

      const refused = run(["issue", "heartbeat", "DEMO-0001", "--agent", "elon", "--json"]);
      assert.equal(refused.status, 5);
      const error = JSON.parse(refused.stdout).error;
      assert.equal(error.code, "EXECUTION_ACTIVE");
      assert.equal(error.http, 409);
      assert.match(error.message, /Linus/);
    });
  });

  it("supports explicit hold-while-waiting via --waiting yes/no and --waiting-reason (TP-0862)", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      assignLinus(run);
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--agent", "linus", "--json"]));

      const enter = dataOf(
        run([
          "issue",
          "heartbeat",
          "DEMO-0001",
          "--waiting",
          "yes",
          "--waiting-reason",
          "waiting for docker buildx gate",
          "--agent",
          "linus",
          "--json",
        ]),
      );
      assert.equal(enter.task.status, "in_progress");
      assert.equal(enter.task.meta.heartbeat_waiting, "yes");
      assert.equal(enter.task.meta.heartbeat_waiting_reason, "waiting for docker buildx gate");
      assert.ok(enter.task.meta.heartbeat_waiting_since);

      // Plain heartbeat preserves waiting state and renders waiting=yes in human output
      const human = run(["issue", "heartbeat", "DEMO-0001", "--agent", "linus"]);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /waiting=yes/);

      const afterPlain = dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task;
      assert.equal(afterPlain.meta.heartbeat_waiting, "yes");
      assert.equal(afterPlain.meta.heartbeat_waiting_reason, "waiting for docker buildx gate");

      // Clearing via --waiting no removes all heartbeat_waiting markers
      const cleared = dataOf(
        run(["issue", "heartbeat", "DEMO-0001", "--waiting", "no", "--agent", "linus", "--json"]),
      );
      assert.equal(cleared.task.meta.heartbeat_waiting, undefined);
      assert.equal(cleared.task.meta.heartbeat_waiting_since, undefined);
      assert.equal(cleared.task.meta.heartbeat_waiting_reason, undefined);

      // Invalid --waiting value is refused with VALIDATION_FAILED
      const bad = run(["issue", "heartbeat", "DEMO-0001", "--waiting", "maybe", "--agent", "linus", "--json"]);
      assert.notEqual(bad.status, 0);
      const err = JSON.parse(bad.stdout).error;
      assert.equal(err.code, "VALIDATION_FAILED");
    });
  });
});

describe("cli/issue — `issue move --blocked-reason` (0016)", () => {
  // The CLI half of the write path. The column itself is asserted over HTTP in
  // test/server/routes.test.mjs; the point here is that the flag exists, that it
  // reaches the board, and that the *vocabulary* — not a locally invented list —
  // is what refuses a bad value.
  it("writes the class on a move into `blocked`, and clears it on the move out", async () => {
    await board(async ({ run }) => {
      createIssue(run);

      const blocked = dataOf(
        run(["issue", "move", "DEMO-0001", "blocked", "--blocked-reason", "dependency", "--json"]),
      );
      assert.equal(blocked.task.status, "blocked");
      assert.equal(blocked.task.blocked_reason, "dependency");

      // A separate process reads it back, so the value is on the card and not
      // merely in the response the writer happened to receive.
      assert.equal(dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task.blocked_reason, "dependency");

      const back = dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));
      assert.equal(back.task.status, "in_progress");
      assert.equal(back.task.blocked_reason, null);
      assert.equal(dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task.blocked_reason, null);
    });
  });

  it("is optional — a card blocked without a class is legal", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const blocked = dataOf(run(["issue", "move", "DEMO-0001", "blocked", "--json"]));
      assert.equal(blocked.task.status, "blocked");
      assert.equal(blocked.task.blocked_reason, null);
    });
  });

  it("refuses a value outside the eight literals with VALIDATION_FAILED", async () => {
    await board(async ({ run }) => {
      createIssue(run);

      for (const bad of ["deps", "Dependency", "free text"]) {
        const refused = run(["issue", "move", "DEMO-0001", "blocked", "--blocked-reason", bad, "--json"]);
        assert.equal(refused.status, 5, `${bad}: ${refused.stdout}${refused.stderr}`);
        const error = errorOf(refused);
        assert.equal(error.code, "VALIDATION_FAILED");
        assert.equal(error.details.field, "blocked_reason");
        assert.equal(error.http, 400);
      }

      // The refused moves wrote nothing: the card never left `todo`.
      assert.equal(dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task.status, "todo");
    });
  });

  it("writes the same column the HTTP body does — one card, two entry points", async () => {
    await board(async ({ run, url, token }) => {
      createIssue(run);

      // HTTP in, CLI out: the flag and the body are two spellings of one write.
      const moved = await fetch(`${url}/api/v1/tasks/DEMO-0001/move`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ to: "blocked", blocked_reason: "defect" }),
      });
      assert.equal(moved.status, 200);
      assert.equal((await moved.json()).data.task.blocked_reason, "defect");
      assert.equal(dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task.blocked_reason, "defect");

      // And back out through the CLI — the column is cleared by whichever entry
      // performed the move, since both go through the same command layer.
      dataOf(run(["issue", "move", "DEMO-0001", "in_progress", "--json"]));
      const read = await fetch(`${url}/api/v1/tasks/DEMO-0001`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal((await read.json()).data.task.blocked_reason, null);
    });
  });
});

describe("cli/issue — the container recipe, run exactly as `SKILL.md` spells it", () => {
  const REPORT = {
    conclusion: "Rolled up: both pieces delivered, nothing outstanding.",
    acceptance: [{ text: "the container is whole", status: "met" }],
    evidence: [{ kind: "commit", sha: "dcd7d15" }],
  };
  // Rule 8: every write carries the agent's attribution, so the claim below is
  // made *by* the card's assignee rather than by whatever actor the agent defaulted to.
  const AS = ["--agent", "linus"];
  // 0038 — the container recipe's cards are the trusted path: no review, the
  // agent closes its own child and the board closes the container.
  const forLinus = ["--assignee", "linus", "--assignee-kind", "agent", "--acceptance-mode", "off", ...AS];

  const childReport = (sha) => ({
    conclusion: `Piece delivered (${sha}).`,
    acceptance: [{ text: "the piece works", status: "met" }],
    evidence: [{ kind: "commit", sha }],
  });

  /** Claim, deliver with a report, and accept — the whole life of one child. */
  const finishChild = (run, identifier, sha) => {
    dataOf(run(["issue", "move", identifier, "in_progress", ...AS, "--json"]));
    dataOf(run(["issue", "deliver", identifier, "--report-file", "-", ...AS, "--json"], {
      input: JSON.stringify(childReport(sha)),
    }));
    // A child card is accepted by a non-human writer under every policy; the
    // worker's own attribution is what closes it.
    dataOf(run(["issue", "move", identifier, "done", "--actor-kind", "agent", ...AS, "--json"]));
  };

  it("closes the container itself when its last child is accepted", async () => {
    await board(async ({ run }) => {
      // 1. the card is in hand and claimed — while it is still a `task`
      const card = createIssue(run, forLinus);
      dataOf(run(["issue", "move", card.task.identifier, "in_progress", ...AS, "--json"]));

      // 2. promote it in place: the kind changes, the status does not
      const promoted = dataOf(run(["issue", "update", card.task.identifier, "--kind", "epic", ...AS, "--json"]));
      assert.equal(promoted.task.kind, "epic");
      assert.equal(promoted.task.status, "in_progress");

      // 3. one create per deliverable, each naming its own `target` — the retry
      //    guard would otherwise read two children for one owner as one card
      const first = createIssue(run, ["--title", "Piece one", "--target", "src/a", ...forLinus]);
      const second = createIssue(run, ["--title", "Piece two", "--target", "src/b", ...forLinus]);
      assert.notEqual(first.task.identifier, second.task.identifier);

      // 4. the edge is its own command — `issue create` links nothing
      for (const child of [first, second]) {
        dataOf(run(["relation", "add", card.task.identifier, "--type", "parent", "--target", child.task.identifier, ...AS, "--json"]));
      }
      assert.equal(dataOf(run(["relation", "list", card.task.identifier, "--json"])).children.length, 2);

      // 5. work the children. No parking move: the container is delivered out of
      //    whichever status the claim left it in (0024).
      finishChild(run, first.task.identifier, "abc1234");
      assert.equal(
        dataOf(run(["issue", "get", card.task.identifier, "--json"])).task.status,
        "in_progress",
        "one child is not the whole set",
      );

      finishChild(run, second.task.identifier, "def5678");

      // 6. the board closed the container itself: the transition is spent, so a
      //    second, manual delivery is refused.
      const closed = dataOf(run(["issue", "get", card.task.identifier, "--json"])).task;
      assert.equal(closed.status, "in_review", "a human accepts the container to done");
      const again = run(["issue", "deliver", card.task.identifier, "--report-file", "-", ...AS, "--json"], {
        input: JSON.stringify(REPORT),
      });
      assert.equal(again.status, 5);
      assert.equal(JSON.parse(again.stdout).error.code, "INVALID_TRANSITION");
    });
  });

  it("leaves the container open when its children were all waived, so a human can close it", async () => {
    await board(async ({ run }) => {
      const card = createIssue(run, forLinus);
      dataOf(run(["issue", "update", card.task.identifier, "--kind", "epic", ...AS, "--json"]));
      const child = createIssue(run, ["--title", "Waived piece", "--target", "src/w", ...forLinus]);
      dataOf(run(["relation", "add", card.task.identifier, "--type", "parent", "--target", child.task.identifier, ...AS, "--json"]));

      // A waiver leaves no report, so there is no evidence to roll up.
      dataOf(run(["issue", "move", child.task.identifier, "in_progress", ...AS, "--json"]));
      dataOf(run(["issue", "move", child.task.identifier, "in_review", "--no-report", "--reason", "audited waiver, no commit", ...AS, "--json"]));
      dataOf(run(["issue", "move", child.task.identifier, "done", "--actor-kind", "agent", "--json"]));

      assert.equal(
        dataOf(run(["issue", "get", card.task.identifier, "--json"])).task.status,
        "in_progress",
        "the container started when its child did; there is no evidence to deliver it",
      );

      // The manual path still works — the container is a human's to close here.
      // 0033: the report on an epic is its rollup, so it must name the child.
      // The child was waived, so its line carries the explicit no-evidence
      // marker rather than a citation the rollup cannot supply.
      const delivered = dataOf(
        run(["issue", "deliver", card.task.identifier, "--report-file", "-", ...AS, "--json"], {
          input: JSON.stringify({
            ...REPORT,
            acceptance: [
              {
                text: `${child.task.identifier} delivered`,
                status: "met",
                note: "no delivery evidence on the child card",
                ref: child.task.identifier,
              },
            ],
          }),
        }),
      );
      assert.equal(delivered.task.status, "in_review");
      assert.equal(delivered.report.round, 1);
      assert.equal(delivered.report.is_rollup, true, "a report on an epic is its rollup");
    });
  });

  it("collapses two creates for one owner — which is why a child names its own target", async () => {
    await board(async ({ run }) => {
      const asked = createIssue(run, ["--title", "Piece one", ...forLinus]);
      const again = createIssue(run, ["--title", "Piece two", ...forLinus]);
      assert.equal(
        again.task.identifier,
        asked.task.identifier,
        "same kind, assignee, source and target: the second create is a retry of the first, not a sibling",
      );
    });
  });
});

describe("cli/issue — `issue meta` is a merge, not a replace", () => {
  it("writes one key and leaves the rest of the metadata — and its types — intact", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, [
        "--acceptance", "cli works",
        "--target", "src/x",
        "--meta", "flow=A",
      ]);
      const merged = dataOf(
        run(["issue", "meta", created.task.identifier, "--meta", "accepted_by=loop-review", "--meta", "accepted_round=1", "--json"]),
      );
      assert.deepEqual(merged.task.meta.acceptance, ["cli works"], "the acceptance list survives as a list");
      assert.equal(merged.task.meta.target, "src/x");
      assert.equal(merged.task.meta.flow, "A");
      assert.equal(merged.task.meta.accepted_by, "loop-review");
      assert.equal(merged.task.meta.accepted_round, "1");

      const again = dataOf(run(["issue", "meta", created.task.identifier, "--meta", "rework_round=2", "--json"]));
      assert.equal(again.task.meta.rework_round, "2");
      assert.deepEqual(again.task.meta.acceptance, ["cli works"], "a second merge is still additive");
      assert.equal(again.task.meta.accepted_by, "loop-review");
    });
  });

  it("refuses a stale --if-version instead of re-reading and writing anyway", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, [
        "--acceptance", "cli works",
        "--target", "src/x",
        "--meta", "flow=A",
      ]);
      const stale = created.task.version;
      // Any write bumps the row: the caller's read is now out of date.
      dataOf(run(["issue", "update", created.task.identifier, "--title", "moved on", "--json"]));

      const refused = run([
        "issue", "meta", created.task.identifier,
        "--meta", "accepted_by=loop-review",
        "--if-version", String(stale),
        "--json",
      ]);
      assert.equal(refused.status, 5, "a stale guard must not silently succeed");
      assert.equal(errorOf(refused).code, "VERSION_CONFLICT");

      const after = dataOf(run(["issue", "get", created.task.identifier, "--json"])).task;
      assert.equal(after.meta.accepted_by, undefined, "the refused write did not land");
      assert.equal(after.meta.flow, "A", "the untouched metadata is still there");
      assert.equal(after.meta.target, "src/x");
      assert.deepEqual(after.meta.acceptance, ["cli works"]);

      // Retry with the current version: the same merge now lands.
      const fresh = dataOf(run([
        "issue", "meta", created.task.identifier,
        "--meta", "accepted_by=loop-review",
        "--if-version", String(after.version),
        "--json",
      ]));
      assert.equal(fresh.task.meta.accepted_by, "loop-review");
      assert.equal(fresh.task.meta.flow, "A", "a guarded merge still preserves the other keys");
      assert.equal(fresh.task.meta.target, "src/x");
      assert.deepEqual(fresh.task.meta.acceptance, ["cli works"], "and their value types");
    });
  });
});

describe("cli/issue — `issue hold` and `issue settle` merge meta rather than replacing it (TP-0839)", () => {
  it("preserves Delta review meta and acceptance across issue hold and issue settle", async () => {
    await board(async ({ run }) => {
      const orig = createIssue(run, [
        "--acceptance", "a",
        "--target", "src/core",
        "--meta", "flow=B",
        "--acceptance-mode", "human",
      ]);
      deliverIssue(run, orig.task.identifier);

      const rev = createIssue(run, [
        "--title", "Delta review",
        "--review-of", orig.task.identifier,
        "--review-round", "1",
        "--assignee", "reviewer",
        "--assignee-kind", "agent",
        "--target", "src/core",
        "--meta", "review_scope=merge_resolution",
        "--meta", "landing_resolution_ref=DEMO-0099",
        "--meta", "landing_resolution_round=1",
        "--meta", "review_lane=lane/DEMO-0099",
        "--meta", "review_base_sha=1111111",
        "--meta", "review_target_sha=2222222",
        "--meta", "flow=B",
      ]);
      dataOf(run(["issue", "claim", rev.task.identifier, "--agent", "reviewer", "--json"]));

      const held = dataOf(
        run([
          "issue", "hold", rev.task.identifier,
          "--code", "agent_no_delivery",
          "--blocked-reason", "resource",
          "--body", "No delivery produced.",
          "--hold-at", "2026-12-18T10:00:00.000Z",
          "--json",
        ]),
      ).task;

      assert.equal(held.status, "blocked");
      assert.equal(held.meta.loop_hold_code, "agent_no_delivery");
      assert.equal(held.meta.loop_hold_at, "2026-12-18T10:00:00.000Z");
      assert.equal(held.meta.review_of, orig.task.identifier);
      assert.equal(held.meta.review_round, 1);
      assert.equal(held.meta.review_scope, "merge_resolution");
      assert.equal(held.meta.landing_resolution_ref, "DEMO-0099");
      assert.equal(held.meta.landing_resolution_round, "1");
      assert.equal(held.meta.review_lane, "lane/DEMO-0099");
      assert.equal(held.meta.review_base_sha, "1111111");
      assert.equal(held.meta.review_target_sha, "2222222");
      assert.equal(held.meta.flow, "B");
      assert.equal(held.meta.target, "src/core");

      // Regular card with frozen acceptance + target also survives `issue hold`.
      const regular = createIssue(run, [
        "--title", "Regular card",
        "--acceptance", "keep acceptance",
        "--target", "src/cli",
        "--meta", "stage_handoff=required",
        "--allow-dup",
      ]);
      dataOf(run(["issue", "move", regular.task.identifier, "in_progress", "--json"]));
      const heldRegular = dataOf(
        run([
          "issue", "hold", regular.task.identifier,
          "--code", "HANDOFF_FAILED",
          "--hold-at", "2026-12-18T10:15:00.000Z",
          "--json",
        ]),
      ).task;
      assert.deepEqual(heldRegular.meta.acceptance, ["keep acceptance"]);
      assert.equal(heldRegular.meta.target, "src/cli");
      assert.equal(heldRegular.meta.stage_handoff, "required");
      assert.equal(heldRegular.meta.loop_hold_code, "HANDOFF_FAILED");
      assert.equal(heldRegular.meta.loop_hold_at, "2026-12-18T10:15:00.000Z");

      // `issue settle` on the original card preserves existing meta alongside verdict keys.
      const settled = dataOf(
        run([
          "issue", "settle", orig.task.identifier,
          "--outcome", "record_verdict",
          "--meta", "review_verdict=approve",
          "--meta", "review_verdict_round=1",
          "--body", "Verdict recorded via CLI.",
          "--json",
        ]),
      ).task;
      assert.equal(settled.status, "in_review");
      assert.deepEqual(settled.meta.acceptance, ["a"]);
      assert.equal(settled.meta.target, "src/core");
      assert.equal(settled.meta.flow, "B");
      assert.equal(settled.meta.review_verdict, "approve");
      assert.equal(settled.meta.review_verdict_round, "1");
    });
  });
});

describe("cli/issue — claim and stale recovery", () => {
  /** Age a card's heartbeat directly; no CLI verb exists for making one stale. */
  function ageHeartbeat(dataDir, identifier, iso) {
    const db = new DatabaseSync(join(dataDir, "board.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("UPDATE tasks SET heartbeat_at = ? WHERE identifier = ?").run(iso, identifier);
    } finally {
      db.close();
    }
  }

  const forLinus = ["--assignee", "linus", "--assignee-kind", "agent"];
  const asLinus = ["--agent", "linus", "--actor-kind", "claude"];

  it("claims a ready card and reuses the same holder's fresh claim", async () => {
    await board(async ({ run }) => {
      const card = createIssue(run, forLinus);
      const first = dataOf(run(["issue", "claim", card.task.identifier, ...asLinus, "--json"]));
      assert.equal(first.task.status, "in_progress");
      assert.equal(first.reused, false);
      assert.equal(first.stole, false);

      const again = dataOf(run(["issue", "claim", card.task.identifier, ...asLinus, "--json"]));
      assert.equal(again.reused, true, "a second claim by the same holder keeps the claim");
      assert.equal(again.task.status, "in_progress");
    });
  });

  it("claims an unassigned card as a name the board has never seen, and records the route", async () => {
    // No meerkat-setup, no team: the only thing a fresh agent has is its own
    // name. An empty assignee is the open pool, so the claim must be accepted —
    // and it records the claimant as the route, so a claimed card is never left
    // unowned. (A card already routed elsewhere keeps its assignee.)
    await board(async ({ run }) => {
      const card = createIssue(run);
      const claimed = dataOf(
        run(["issue", "claim", card.task.identifier, "--agent", "ghost", "--actor-kind", "claude", "--json"]),
      );
      assert.equal(claimed.task.status, "in_progress");
      assert.equal(claimed.task.claimed_by_actor.display_name, "ghost");
      assert.equal(claimed.task.assignee.display_name, "ghost", "the public-pool claim records the route");
      assert.equal(claimed.task.assignee.kind, "claude", "…under the platform the claim was made on");
    });
  });

  it("re-claims a stale claim for its holder — the one thing `move` cannot do", async () => {
    await board(async ({ run, dataDir }) => {
      const card = createIssue(run, forLinus);
      dataOf(run(["issue", "claim", card.task.identifier, ...asLinus, "--json"]));
      ageHeartbeat(dataDir, card.task.identifier, "2020-01-01T00:00:00.000Z");

      // Same status is not a transition: the move route refuses it.
      const viaMove = run(["issue", "move", card.task.identifier, "in_progress", ...asLinus, "--json"]);
      assert.equal(viaMove.status, 5);
      assert.equal(errorOf(viaMove).code, "INVALID_TRANSITION");

      const recovered = dataOf(run(["issue", "claim", card.task.identifier, ...asLinus, "--json"]));
      assert.equal(recovered.task.status, "in_progress");
      assert.equal(recovered.reused, false, "the stale lock is re-taken, not reused");
    });
  });

  it("lets another agent discover a stale card, but a bare takeover is not_assignee", async () => {
    await board(async ({ run, dataDir }) => {
      const card = createIssue(run, forLinus);
      dataOf(run(["issue", "claim", card.task.identifier, ...asLinus, "--json"]));
      ageHeartbeat(dataDir, card.task.identifier, "2020-01-01T00:00:00.000Z");

      // The recovery pool is not scoped to the asker: jobs has never seen this card.
      const candidates = dataOf(run(["issue", "candidates", "--assignee", "jobs", "--stale", "--json"])).candidates;
      const entry = candidates.find((candidate) => candidate.identifier === card.task.identifier);
      assert.ok(entry, "the six-hour takeover must be discoverable by any agent");
      assert.equal(entry.reason, "stale_any");
      assert.equal(entry.assignee, "linus", "the route travels with the candidate");
      assert.equal(entry.assignee_kind, "agent");
      assert.equal(typeof entry.assignee_id, "string");

      // The lock rotted, but the route did not: a non-assignee needs the
      // explicit, reasoned override.
      const bare = run(["issue", "claim", card.task.identifier, "--agent", "jobs", "--actor-kind", "claude", "--json"]);
      assert.equal(bare.status, 5);
      assert.equal(errorOf(bare).code, "not_assignee");
      assert.match(errorOf(bare).hint.fix, /taskctl issue claim .*--allow-steal --reason/);

      const took = dataOf(
        run([
          "issue", "claim", card.task.identifier, "--agent", "jobs", "--actor-kind", "claude",
          "--allow-steal", "--reason", "linus is unavailable", "--json",
        ]),
      );
      assert.equal(took.stole, true);
      assert.equal(took.task.claimed_by_actor.display_name, "jobs");
      assert.equal(took.task.assignee.display_name, "linus", "the takeover does not rewrite the route");

      // The override is audited as a change comment naming the assignee and the reason.
      const comments = dataOf(run(["comment", "list", card.task.identifier, "--json"])).comments;
      assert.ok(
        comments.some(
          (comment) =>
            comment.kind === "change" && /linus/i.test(comment.body) && /linus is unavailable/.test(comment.body),
        ),
      );
    });
  });

  it("lets the assignee re-claim its own rotten claim without an override", async () => {
    await board(async ({ run, dataDir }) => {
      const card = createIssue(run, forLinus);
      dataOf(run(["issue", "claim", card.task.identifier, ...asLinus, "--json"]));
      ageHeartbeat(dataDir, card.task.identifier, "2020-01-01T00:00:00.000Z");

      const recovered = dataOf(run(["issue", "claim", card.task.identifier, ...asLinus, "--json"]));
      assert.equal(recovered.stole, true, "the takeover is still audited");
      assert.equal(recovered.task.claimed_by_actor.display_name, "linus");
    });
  });

  it("refuses --allow-steal without a real reason, as a usage error", async () => {
    await board(async ({ run }) => {
      const card = createIssue(run);
      const refused = run(["issue", "claim", card.task.identifier, "--allow-steal", "--json"]);
      assert.equal(refused.status, 5);
      assert.equal(errorOf(refused).code, "CLI_USAGE");
    });
  });
});

describe("cli/issue — acceptance authority", () => {
  const report = JSON.stringify({
    conclusion: "delivered",
    acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
    evidence: [
      { kind: "commit", sha: "abc1234" },
      { kind: "path", path: "x" },
    ],
  });

  it("refuses an agent closing its own delivery, and a human may close it", async () => {
    await board(async ({ run }) => {
      // Explicit human: an unresolved card is now `auto`, whose close needs a review.
      const card = createIssue(run, ["--acceptance-mode", "human"]);
      dataOf(run(["issue", "move", card.task.identifier, "in_progress", "--agent", "linus", "--actor-kind", "claude", "--json"]));
      dataOf(
        run(["issue", "deliver", card.task.identifier, "--report-file", "-", "--agent", "linus", "--actor-kind", "claude", "--json"], {
          input: report,
        }),
      );

      const refused = run([
        "issue", "move", card.task.identifier, "done",
        "--agent", "linus", "--actor-kind", "claude", "--json",
      ]);
      assert.equal(refused.status, 5);
      const error = errorOf(refused);
      assert.equal(error.code, "ACCEPTANCE_FORBIDDEN");
      assert.equal(error.http, 409);
      assert.match(error.hint.fix, /in_review/);
      assert.equal(
        dataOf(run(["issue", "get", card.task.identifier, "--json"])).task.status,
        "in_review",
        "the refusal moves nothing",
      );

      // 0002 — the review must finish before the person closes. Record an
      // APPROVE on a current-round review card, then close the review.
      const review = dataOf(
        run([
          "issue", "create", "--project", "demo", "--title", "Review", "--allow-dup",
          "--review-of", card.task.identifier, "--review-round", "1",
          "--assignee", "Reviewer", "--json",
        ]),
      );
      dataOf(
        run([
          "issue", "move", review.task.identifier, "in_progress",
          "--agent", "Reviewer", "--actor-kind", "claude", "--json",
        ]),
      );
      dataOf(
        run([
          "issue", "deliver", review.task.identifier, "--report-file", "-",
          "--agent", "Reviewer", "--actor-kind", "claude", "--json",
        ], {
          input: JSON.stringify({
            conclusion: "VERDICT: APPROVE\nlooks good",
            acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
            evidence: [
              { kind: "commit", sha: "abc1234" },
              { kind: "command", cmd: "node --test test/io.test.mjs", exit_code: 0 },
            ],
          }),
        }),
      );
      dataOf(run(["issue", "move", review.task.identifier, "done", "--json"]));

      const accepted = dataOf(run(["issue", "move", card.task.identifier, "done", "--json"]));
      assert.equal(accepted.task.status, "done");
    });
  });
});

describe("cli/issue — the loop's two lifecycle counter-proofs", () => {
  const report = (conclusion = "delivered") =>
    JSON.stringify({
      conclusion,
      acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
      evidence: [
        { kind: "commit", sha: "abc1234" },
        { kind: "path", path: "x" },
      ],
    });

  it("re-closes a reopened epic unless a fix child exists first (the safe rejection path)", async () => {
    await board(async ({ run }) => {
      const epic = createIssue(run, ["--title", "Container", "--kind", "epic", "--allow-dup"]);
      const child = createIssue(run, ["--title", "Piece", "--allow-dup", "--acceptance-mode", "off"]);
      dataOf(run(["relation", "add", epic.task.identifier, "--type", "parent", "--target", child.task.identifier, "--json"]));
      dataOf(run(["issue", "move", child.task.identifier, "in_progress", "--json"]));
      dataOf(run(["issue", "deliver", child.task.identifier, "--report-file", "-", "--json"], { input: report() }));
      dataOf(run(["issue", "move", child.task.identifier, "done", "--actor-kind", "agent", "--json"]));
      assert.equal(
        dataOf(run(["issue", "get", epic.task.identifier, "--json"])).task.status,
        "in_review",
        "the board rolled the container up",
      );

      // Reopening without creating anything new: reconcile closes it straight back.
      // This is why a rejection must create the fix child BEFORE it reopens.
      dataOf(run(["issue", "move", epic.task.identifier, "in_progress", "--json"]));
      const unsafe = dataOf(run(["issue", "reconcile", "--json"]));
      const unsafeAction = unsafe.actions.find((entry) => entry.epic === epic.task.identifier);
      assert.equal(unsafeAction.action, "close");
      assert.equal(unsafeAction.reason, "all_children_terminal");
      assert.equal(
        dataOf(run(["issue", "get", epic.task.identifier, "--json"])).task.status,
        "in_review",
        "without a fix child the sweep immediately re-closes the container",
      );

      // The safe path: a non-terminal fix child holds the container open.
      dataOf(run(["issue", "move", epic.task.identifier, "in_progress", "--json"]));
      const fix = createIssue(run, ["--title", "Fix the gap", "--allow-dup"]);
      dataOf(run(["relation", "add", epic.task.identifier, "--type", "parent", "--target", fix.task.identifier, "--json"]));

      const safe = dataOf(run(["issue", "reconcile", "--json"]));
      const safeAction = safe.actions.find((entry) => entry.epic === epic.task.identifier);
      assert.equal(safeAction.action, "none");
      assert.equal(safeAction.reason, "children_unfinished");
      assert.deepEqual(safeAction.blocking, [{ identifier: fix.task.identifier, status: "todo" }]);
      assert.equal(
        dataOf(run(["issue", "get", epic.task.identifier, "--json"])).task.status,
        "in_progress",
        "with a fix child in flight the container stays open",
      );
    });
  });

  it("cannot skip in_review: a review card goes in_progress → in_review → done", async () => {
    await board(async ({ run }) => {
      // 0025 resolves `review_of` to a real card at creation; the original must
      // be in_review first.
      const original = createIssue(run, ["--title", "Original"]);
      deliverIssue(run, original.task.identifier);
      const review = createIssue(run, [
        "--title", `Review ${original.task.identifier}`,
        "--meta", `review_of=${original.task.identifier}`,
        "--meta", "flow=B",
        "--meta", "review_round=1",
        "--target", `review:${original.task.identifier}:r1`,
        "--allow-dup",
      ]);
      dataOf(run(["issue", "move", review.task.identifier, "in_progress", "--json"]));

      const refused = run(["issue", "move", review.task.identifier, "done", "--json"]);
      assert.equal(refused.status, 5, "done is reachable only from in_review");
      assert.equal(errorOf(refused).code, "INVALID_TRANSITION");

      const delivered = dataOf(
        run(["issue", "deliver", review.task.identifier, "--report-file", "-", "--json"], {
          input: report("VERDICT: APPROVE"),
        }),
      );
      assert.equal(delivered.task.status, "in_review", "the verdict report is the evidence");

      const accepted = dataOf(run(["issue", "move", review.task.identifier, "done", "--json"]));
      assert.equal(accepted.task.status, "done");
    });
  });
});

describe("cli/issue — reconcile (the container backstop)", () => {
  it("returns the board's workflow plan when asked", async () => {
    await board(async ({ run }) => {
      const data = dataOf(run(["issue", "reconcile", "--workflow", "--json"]));
      assert.equal(data.dry_run, false);
      assert.deepEqual(data.workflow.actions, []);
      assert.equal(data.workflow.summary.actions, 0);
      // The human form says the workflow half ran too; the JSON shape above is
      // what the loop consumes.
      const human = run(["issue", "reconcile", "--workflow", "--dry-run"]);
      assert.match(human.stdout, /workflow/i);
    });
  });

  it("plans a missed closure with --dry-run, applies it once, and is idempotent", async () => {
    await board(async ({ run }) => {
      // A child finished with no container above it: the event path never saw a
      // parent, and the epic below is attached after the fact (`relation add`
      // fires no status hook by design). This is the missed-event shape the
      // sweep exists for.
      const child = createIssue(run, ["--title", "Child", "--acceptance-mode", "off"]);
      dataOf(run(["issue", "move", child.task.identifier, "in_progress", "--json"]));
      dataOf(
        run(["issue", "deliver", child.task.identifier, "--report-file", "-", "--json"], {
          input: JSON.stringify({
            conclusion: "done",
            acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
            evidence: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "x" },
        ],
          }),
        }),
      );
      dataOf(run(["issue", "move", child.task.identifier, "done", "--json"]));

      const epic = createIssue(run, ["--title", "Container", "--kind", "epic", "--allow-dup"]);
      dataOf(
        run(["relation", "add", epic.task.identifier, "--type", "parent", "--target", child.task.identifier, "--json"]),
      );
      assert.equal(dataOf(run(["issue", "get", epic.task.identifier, "--json"])).task.status, "todo");

      const dry = dataOf(run(["issue", "reconcile", "--dry-run", "--json"]));
      assert.equal(dry.dry_run, true);
      assert.equal(dry.actions.find((entry) => entry.epic === epic.task.identifier).action, "close");
      assert.equal(
        dataOf(run(["issue", "get", epic.task.identifier, "--json"])).task.status,
        "todo",
        "a dry run writes nothing",
      );

      const applied = dataOf(run(["issue", "reconcile", "--json"]));
      assert.equal(applied.actions.find((entry) => entry.epic === epic.task.identifier).action, "close");
      assert.equal(dataOf(run(["issue", "get", epic.task.identifier, "--json"])).task.status, "in_review");

      const comments = dataOf(run(["comment", "list", epic.task.identifier, "--json"])).comments;
      assert.equal(comments.length, 1);
      assert.equal(comments[0].kind, "note");
      assert.match(comments[0].body, /^Auto-rollup \(sweep\): 1\/1 child card\(s\) terminal /);

      // A second sweep sees a container already waiting for a human and writes
      // nothing: same state, same answer.
      const again = dataOf(run(["issue", "reconcile", "--json"]));
      assert.equal(again.actions.find((entry) => entry.epic === epic.task.identifier).action, "none");
      assert.equal(dataOf(run(["comment", "list", epic.task.identifier, "--json"])).comments.length, 1);
    });
  });

  it("names the child holding a container open in the human report too", async () => {
    await board(async ({ run }) => {
      // The epic is started by the first child, then a second child is attached
      // afterwards: the container is in_progress with work still outstanding.
      const epic = createIssue(run, ["--title", "Container", "--kind", "epic", "--allow-dup"]);
      const done = createIssue(run, ["--title", "Done", "--acceptance-mode", "off"]);
      const pending = createIssue(run, ["--title", "Pending", "--allow-dup"]);
      dataOf(
        run(["relation", "add", epic.task.identifier, "--type", "parent", "--target", done.task.identifier, "--json"]),
      );
      // The claim starts the container; the second child is attached after that,
      // so the container is in_progress with work still outstanding.
      dataOf(run(["issue", "move", done.task.identifier, "in_progress", "--json"]));
      dataOf(
        run(["relation", "add", epic.task.identifier, "--type", "parent", "--target", pending.task.identifier, "--json"]),
      );
      dataOf(
        run(["issue", "deliver", done.task.identifier, "--report-file", "-", "--json"], {
          input: JSON.stringify({
            conclusion: "done",
            acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
            evidence: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "x" },
        ],
          }),
        }),
      );
      dataOf(run(["issue", "move", done.task.identifier, "done", "--actor-kind", "agent", "--json"]));

      const human = run(["issue", "reconcile", "--dry-run"]);
      assert.match(human.stdout, /children_unfinished/);
      assert.ok(
        human.stdout.includes(`${pending.task.identifier} (todo)`),
        `the report must name the child, got:\n${human.stdout}`,
      );
      assert.ok(!human.stdout.includes(`${done.task.identifier} (done)`), "a finished child is not blocking");
    });
  });
});

describe("cli/issue — `issue reopen` (done/canceled → todo)", () => {
  /** A card accepted the normal way, so the reopen edge has something to leave. */
  function doneCard(run) {
    const created = createIssue(run, ["--acceptance-mode", "off"]);
    const ref = created.task.identifier;
    dataOf(run(["issue", "move", ref, "in_progress", "--json"]));
    dataOf(
      run(["issue", "move", ref, "in_review", "--no-report", "--reason", "no report for this fixture", "--json"]),
    );
    dataOf(run(["issue", "move", ref, "done", "--json"]));
    return ref;
  }

  it("reopens a done card, requires a reason, and starts a new round", async () => {
    await board(async ({ run }) => {
      const ref = doneCard(run);

      const missing = run(["issue", "reopen", ref, "--json"]);
      assert.equal(missing.status, 5);
      assert.equal(JSON.parse(missing.stdout).error.code, "CLI_USAGE");

      const short = run(["issue", "reopen", ref, "--reason", "short", "--json"]);
      assert.equal(short.status, 5);
      assert.match(JSON.parse(short.stdout).error.message, /--reason/);

      const reopened = dataOf(
        run(["issue", "reopen", ref, "--reason", "customer found a regression", "--json"]),
      );
      assert.equal(reopened.task.status, "todo");
      assert.equal(reopened.task.delivery_round, 2);
      assert.equal(reopened.task.archived_at, null);
    });
  });

  it("refuses to reopen an already-open card", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run);
      const refused = run([
        "issue", "reopen", created.task.identifier, "--reason", "not finished yet", "--json",
      ]);
      assert.equal(refused.status, 5);
      assert.equal(JSON.parse(refused.stdout).error.code, "INVALID_TRANSITION");
    });
  });
});

// ---------------------------------------------------------------------------
// 0031 — the per-card review decision
// ---------------------------------------------------------------------------

describe("cli/issue — acceptance mode (0038)", () => {
  it("carries --acceptance-mode on create, and refuses the retired --review alias", async () => {
    await board(async ({ run }) => {
      const auto = createIssue(run, ["--acceptance-mode", "auto"]);
      assert.equal(auto.task.acceptance_mode, "auto");
      const off = createIssue(run, ["--acceptance-mode", "off"]);
      assert.equal(off.task.acceptance_mode, "off");

      for (const value of ["yes", "no"]) {
        const retired = run([
          "issue", "create", "--project", "demo", "--title", "alias",
          "--review", value, "--json",
        ]);
        assert.equal(retired.status, 5, "--review is no longer a flag");
        assert.equal(errorOf(retired).code, "CLI_USAGE");
      }
    });
  });

  it("falls an unresolved card back to auto", async () => {
    await board(async ({ run }) => {
      const result = createIssue(run, ["--title", "decide"]);
      assert.equal(result.task.acceptance_mode, "auto");
      const epic = createIssue(run, ["--title", "container", "--kind", "epic", "--allow-dup"]);
      assert.equal(epic.task.acceptance_mode, "auto", "a container is reviewed too");
    });
  });

  it("changes the mode through issue update, with a reason when leaving auto", async () => {
    await board(async ({ run }) => {
      const created = createIssue(run, ["--acceptance-mode", "off"]);

      const escalated = dataOf(
        run(["issue", "update", created.task.identifier, "--acceptance-mode", "auto", "--json"]),
      );
      assert.equal(escalated.task.acceptance_mode, "auto");

      const missingReason = run([
        "issue", "update", created.task.identifier, "--acceptance-mode", "off", "--json",
      ]);
      assert.equal(missingReason.status, 5);
      assert.equal(errorOf(missingReason).code, "VALIDATION_FAILED");

      const waived = dataOf(
        run([
          "issue", "update", created.task.identifier, "--acceptance-mode", "off",
          "--reason", "documentation only", "--json",
        ]),
      );
      assert.equal(waived.task.acceptance_mode, "off");
    });
  });

  it("uses the explicit card value; there is no project default to inherit", async () => {
    await board(async ({ run }) => {
      const result = createIssue(run, ["--acceptance-mode", "off"]);
      assert.equal(result.task.acceptance_mode, "off");
    });
  });
});

describe("cli/issue — asking a question in awaiting (0034)", () => {
  const AS = ["--agent", "linus", "--actor-kind", "claude"];

  it("writes --question as a question comment, and needs one from an agent", async () => {
    await board(async ({ run }) => {
      const card = createIssue(run, ["--title", "Ask", "--assignee", "linus", "--assignee-kind", "agent"]);
      run(["issue", "move", card.task.identifier, "in_progress", ...AS, "--json"]);

      const refused = run([
        "issue", "move", card.task.identifier, "awaiting",
        "--awaiting-reason", "E2", ...AS, "--json",
      ]);
      assert.equal(refused.status, 5);
      assert.equal(JSON.parse(refused.stdout).error.code, "QUESTION_REQUIRED");

      const waiting = dataOf(
        run([
          "issue", "move", card.task.identifier, "awaiting",
          "--awaiting-reason", "E2", "--question", "which schema?", ...AS, "--json",
        ]),
      );
      assert.equal(waiting.status, "awaiting");
      const comments = dataOf(
        run(["comment", "list", card.task.identifier, "--kind", "question", "--json"]),
      );
      assert.deepEqual(comments.comments.map((comment) => comment.body), ["which schema?"]);

      // The human's decision re-queues the card automatically — a separate
      // command, not a second move.
      dataOf(
        // No identity flags: the harness injects `--as-human`, and the board
        // treats that as the human's decision.
        commentFromFile(run, card.task.identifier, "confirm", "v2"),
      );
      const after = dataOf(run(["issue", "get", card.task.identifier, "--json"]));
      assert.equal(after.task.status, "todo");
      assert.equal(after.task.delivery_round, 1, "an answer is not a reopen");
      assert.equal(after.task.claimed_by, null, "the dormant claim is released");
    });
  });
});

describe("cli/issue — the description rides a file (TP-0563)", () => {
  it("create reads the description from stdin with `-`", async () => {
    await board(async ({ run }) => {
      const created = dataOf(
        run(
          ["issue", "create", "--project", "demo", "--title", "Piped", "--description-file", "-", "--json"],
          { input: "described over stdin" },
        ),
      );
      assert.equal(created.task.description, "described over stdin");
    });
  });

  it("an empty file clears the description, and an absent flag leaves it untouched", async () => {
    await board(async ({ run }) => {
      createIssue(run, ["--description-file", textFile("first story")]);
      assert.equal(dataOf(run(["issue", "get", "DEMO-0001", "--json"])).task.description, "first story");

      const cleared = dataOf(
        run(["issue", "update", "DEMO-0001", "--description-file", textFile(""), "--json"]),
      );
      assert.equal(cleared.task.description, "", "an empty file means an empty description");

      const untouched = dataOf(run(["issue", "update", "DEMO-0001", "--title", "Renamed", "--json"]));
      assert.equal(untouched.task.description, "", "no flag, no description key on the wire");
      assert.equal(untouched.task.title, "Renamed");
    });
  });

  it("refuses the inline --description flag, and a missing file is CLI_IO", async () => {
    await board(async ({ run }) => {
      createIssue(run);
      const inline = run(["issue", "update", "DEMO-0001", "--description", "d", "--json"]);
      assert.equal(inline.status, 5, "--description is no longer a flag");
      assert.equal(errorOf(inline).code, "CLI_USAGE");

      const missing = run(
        ["issue", "update", "DEMO-0001", "--description-file", "nope.md", "--json"],
      );
      assert.equal(missing.status, 2);
      assert.equal(errorOf(missing).code, "CLI_IO");
      assert.match(errorOf(missing).message, /nope\.md/);
      assert.match(errorOf(missing).message, /description/);
    });
  });
});

describe("cli/issue — claim --check-blockers (opt-in dependency re-read)", () => {
  it("is off by default, and refuses a blocked card when asked", async () => {
    await board(async ({ run }) => {
      const blocker = createIssue(run, ["--title", "Blocker"]);
      const blocked = createIssue(run, ["--title", "Blocked"]);
      const ready = createIssue(run, ["--title", "Ready"]);
      dataOf(
        run(["relation", "add", blocker.task.identifier, "--type", "blocks", "--target", blocked.task.identifier, "--json"]),
      );

      // Default: unchanged — the claim goes through, because the poll already
      // withholds blocked cards and the caller owns the move path.
      const trusted = dataOf(run(["issue", "claim", ready.task.identifier, "--json"]));
      assert.equal(trusted.task.status, "in_progress");

      const refused = run(["issue", "claim", blocked.task.identifier, "--check-blockers", "--json"]);
      assert.equal(refused.status, 5);
      const error = errorOf(refused);
      assert.equal(error.code, "BLOCKED_BY_PREDECESSOR");
      assert.deepEqual(error.details.blockers.map((entry) => entry.identifier), [blocker.task.identifier]);
      assert.equal(dataOf(run(["issue", "get", blocked.task.identifier, "--json"])).task.status, "todo");
    });
  });
});

describe("cli/issue — the delivery artifact contract", () => {
  it("refuses a path-only delivery end to end", async () => {
    await board(async ({ run }) => {
      const card = createIssue(run);
      dataOf(run(["issue", "move", card.task.identifier, "in_progress", "--json"]));
      const refused = run(["issue", "deliver", card.task.identifier, "--report-file", "-", "--json"], {
        input: JSON.stringify({
          conclusion: "done",
          acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
          evidence: [{ kind: "path", path: "src/x.mjs" }],
        }),
      });
      assert.equal(refused.status, 5);
      const error = errorOf(refused);
      assert.equal(error.code, "DELIVERY_NEEDS_COMMIT");
      assert.deepEqual(error.details.pathAnchors, ["src/x.mjs"]);
      assert.equal(
        dataOf(run(["issue", "get", card.task.identifier, "--json"])).task.status,
        "in_progress",
        "the refused delivery moves nothing",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// The assignee range is the local role catalog (a CLI guard, never board state)
// ---------------------------------------------------------------------------

describe("cli/issue — the assignee range is the local role catalog", () => {
  const role = (id, agent, extra = {}) => ({
    id,
    agent,
    title: "",
    summary: "",
    lanes: ["worker"],
    shapes: [],
    responsibilities: [],
    boundaries: [],
    installed_on: ["claude"],
    default_reviewer: false,
    ...extra,
  });

  function seedCatalog(dir, roles) {
    writeFileSync(
      join(dir, "roles.json"),
      JSON.stringify({
        schema: "meerkat-role-catalog/1",
        source: "skills",
        primary_kind: "claude",
        updated_at: "2026-01-01T00:00:00.000Z",
        roles,
      }),
      "utf8",
    );
  }

  const envFor = (dir) => ({ env: { MEERKAT_TASKPANEL_CONFIG_DIR: dir } });
  const create = (run, extra, env) =>
    run(["issue", "create", "--project", "demo", "--title", "Catalog card", ...extra, "--json"], env);

  it("refuses an unknown assignee before the board write, naming the catalog", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs")]);

      const refused = create(run, ["--assignee", "Nobody"], envFor(dir));
      assert.equal(refused.status, 5);
      const error = errorOf(refused);
      assert.equal(error.code, "ASSIGNEE_NOT_IN_CATALOG");
      assert.equal(error.details.field, "assignee");
      assert.deepEqual(error.details.roles, ["Jobs"]);
      assert.match(error.hint.fix, /taskctl role list/);
      assert.match(error.hint.fix, /--force-create/);
      assert.deepEqual(
        dataOf(run(["issue", "list", "--project", "demo", "--json"], envFor(dir))).tasks,
        [],
        "the refusal happens before the card exists",
      );
    });
  });

  it("admits a discovered role by agent or id, case-insensitively", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs")]);
      for (const name of ["Jobs", "jobs", "JOBS"]) {
        const created = dataOf(create(run, ["--assignee", name], envFor(dir)));
        assert.equal(created.task.assignee.display_name, "Jobs");
      }
    });
  });

  it("escapes with --force-create, a human assignee, an empty or absent catalog", async () => {
    await board(async ({ run }) => {
      const forcedDir = makeTempDir();
      seedCatalog(forcedDir, [role("jobs", "Jobs")]);
      const forced = dataOf(create(run, ["--assignee", "Nobody", "--force-create"], envFor(forcedDir)));
      assert.equal(forced.task.assignee.display_name, "Nobody");

      const humanDir = makeTempDir();
      seedCatalog(humanDir, [role("jobs", "Jobs")]);
      const human = dataOf(
        create(run, ["--assignee", "Terry", "--assignee-kind", "human"], envFor(humanDir)),
      );
      assert.equal(human.task.assignee.display_name, "Terry");

      const emptyDir = makeTempDir();
      seedCatalog(emptyDir, []);
      assert.ok(dataOf(create(run, ["--assignee", "Anyone"], envFor(emptyDir))).task.identifier);

      // No file at all is the bootstrap state: the range is open until a poll
      // publishes a catalog.
      const absentDir = makeTempDir();
      assert.ok(dataOf(create(run, ["--assignee", "Anyone"], envFor(absentDir))).task.identifier);
    });
  });

  it("exempts the structural --assignee-id spelling", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs")]);
      // Materialize an actor outside the catalog with the documented escape, then
      // address it structurally — the id path is explicitly exempt.
      const first = dataOf(create(run, ["--assignee", "Nobody", "--force-create"], envFor(dir)));
      const actorId = first.task.assignee.id;
      const second = dataOf(create(run, ["--assignee-id", actorId], envFor(dir)));
      assert.equal(second.task.assignee.id, actorId);
    });
  });

  it("applies to reassignment as well as creation", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs"), role("turing", "Turing")]);
      const card = dataOf(create(run, ["--assignee", "Jobs"], envFor(dir)));
      const ref = card.task.identifier;

      const refused = run(["issue", "assign", ref, "--assignee", "Nobody", "--json"], envFor(dir));
      assert.equal(refused.status, 5);
      assert.equal(errorOf(refused).code, "ASSIGNEE_NOT_IN_CATALOG");

      const moved = dataOf(run(["issue", "assign", ref, "--assignee", "Turing", "--json"], envFor(dir)));
      assert.equal(moved.task.assignee.display_name, "Turing");
    });
  });

  // TP-0441 — the assignee kind is a snapshot of the assignment, and the local
  // catalog is the most specific fact the CLI can know at that moment: a role
  // installed on exactly one platform records that platform, anything else
  // records the honest category `agent`.
  it("writes the platform a single-platform role is installed on", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs", { installed_on: ["claude"] })]);
      const card = dataOf(create(run, ["--assignee", "Jobs"], envFor(dir)));
      assert.equal(card.task.assignee.kind, "claude");
    });
  });

  it("writes `agent` when the role is installed on several platforms — never guesses", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs", { installed_on: ["claude", "codex"] })]);
      const card = dataOf(create(run, ["--assignee", "Jobs"], envFor(dir)));
      assert.equal(card.task.assignee.kind, "agent");
    });
  });

  it("lets an explicit --assignee-kind override the catalog derivation", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs", { installed_on: ["claude"] })]);

      const platform = dataOf(
        create(run, ["--assignee", "Jobs", "--assignee-kind", "codex", "--allow-dup"], envFor(dir)),
      );
      assert.equal(platform.task.assignee.kind, "codex", "the explicit platform wins");

      const human = dataOf(
        create(run, ["--assignee", "Jobs", "--assignee-kind", "human", "--allow-dup"], envFor(dir)),
      );
      assert.equal(human.task.assignee.kind, "human", "the explicit human spelling wins");
    });
  });

  it("writes `agent` with no catalog, an empty one, or a role with no platform", async () => {
    await board(async ({ run }) => {
      const absent = makeTempDir();
      assert.equal(
        dataOf(create(run, ["--assignee", "Anyone", "--allow-dup"], envFor(absent))).task.assignee.kind,
        "agent",
      );

      const empty = makeTempDir();
      seedCatalog(empty, []);
      assert.equal(
        dataOf(create(run, ["--assignee", "Anyone2", "--allow-dup"], envFor(empty))).task.assignee.kind,
        "agent",
      );

      const uninstalled = makeTempDir();
      seedCatalog(uninstalled, [role("jobs", "Jobs", { installed_on: [] })]);
      assert.equal(
        dataOf(create(run, ["--assignee", "Jobs", "--allow-dup"], envFor(uninstalled))).task.assignee.kind,
        "agent",
      );
    });
  });

  it("derives the kind on issue assign exactly as on create, and takes an explicit one", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs", { installed_on: ["claude"] }), role("turing", "Turing", { installed_on: ["codex"] })]);
      const card = dataOf(create(run, ["--assignee", "Jobs"], envFor(dir)));
      const ref = card.task.identifier;
      assert.equal(card.task.assignee.kind, "claude");

      const moved = dataOf(run(["issue", "assign", ref, "--assignee", "Turing", "--json"], envFor(dir)));
      assert.equal(moved.task.assignee.kind, "codex", "the reassignment writes the new role's platform");

      const explicit = dataOf(
        run(["issue", "assign", ref, "--assignee", "Jobs", "--assignee-kind", "pi", "--json"], envFor(dir)),
      );
      assert.equal(explicit.task.assignee.kind, "pi", "the explicit --assignee-kind wins on assign too");
    });
  });

  // Round 1 review — `--assignee-id` is a way to assign, not a way to skip the
  // snapshot. The stated kind travels with the id, and with none stated the old
  // snapshot is replaced by `agent` (the honest unknown) instead of lingering.
  it("writes the kind on the --assignee-id path, and overwrites the old snapshot there too", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [
        role("jobs", "Jobs", { installed_on: ["claude"] }),
        role("turing", "Turing", { installed_on: ["codex"] }),
      ]);
      const card = dataOf(create(run, ["--assignee", "Jobs"], envFor(dir)));
      const ref = card.task.identifier;
      const jobsId = card.task.assignee.id;
      assert.equal(card.task.assignee.kind, "claude");

      const turingId = dataOf(create(run, ["--assignee", "Turing", "--allow-dup"], envFor(dir))).task.assignee.id;

      const explicit = dataOf(
        run(["issue", "assign", ref, "--assignee-id", turingId, "--assignee-kind", "codex", "--json"], envFor(dir)),
      );
      assert.equal(explicit.task.assignee.id, turingId);
      assert.equal(explicit.task.assignee.kind, "codex", "an explicit kind is not dropped on the id path");

      const unknown = dataOf(run(["issue", "assign", ref, "--assignee-id", jobsId, "--json"], envFor(dir)));
      assert.equal(unknown.task.assignee.id, jobsId);
      assert.equal(
        unknown.task.assignee.kind,
        "agent",
        "an id-only reassignment records the honest unknown, not the replaced snapshot",
      );
    });
  });

  it("records agent for a create by --assignee-id with no kind, and the stated kind otherwise", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs", { installed_on: ["claude"] })]);
      const jobsId = dataOf(create(run, ["--assignee", "Jobs"], envFor(dir))).task.assignee.id;

      const unknown = dataOf(create(run, ["--assignee-id", jobsId, "--allow-dup"], envFor(dir)));
      assert.equal(unknown.task.assignee.id, jobsId);
      assert.equal(unknown.task.assignee.kind, "agent");

      const stated = dataOf(
        create(run, ["--assignee-id", jobsId, "--assignee-kind", "codex", "--allow-dup"], envFor(dir)),
      );
      assert.equal(stated.task.assignee.kind, "codex");
    });
  });

  it("derives a review card's kind from the reviewer role's catalog record", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [
        role("jobs", "Jobs"),
        role("reviewer", "Reviewer", {
          lanes: ["reviewer"],
          default_reviewer: true,
          installed_on: ["codex"],
        }),
      ]);
      const original = createIssue(run, ["--title", "Original"]);
      const ref = original.task.identifier;
      deliverIssue(run, ref);

      const created = dataOf(create(run, ["--review-of", ref, "--review-round", "1"], envFor(dir)));
      assert.equal(created.task.assignee.display_name, "Reviewer");
      assert.equal(created.task.assignee.kind, "codex");
    });
  });

  it("never checks the writer identity — a system writer naming a worker is checked", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("jobs", "Jobs")]);
      const refused = run(
        ["issue", "create", "--project", "demo", "--title", "System writer", "--assignee", "Nobody", "--json"],
        { ...envFor(dir), actorKind: "system" },
      );
      assert.equal(refused.status, 5);
      assert.equal(errorOf(refused).code, "ASSIGNEE_NOT_IN_CATALOG");
    });
  });

  it("defaults a review card to the catalog's reviewer and refuses a worker-lane assignee", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [
        role("jobs", "Jobs"),
        role("reviewer", "Reviewer", { lanes: ["reviewer"], default_reviewer: true }),
      ]);
      const original = createIssue(run, ["--title", "Original"]);
      const ref = original.task.identifier;
      deliverIssue(run, ref);

      const created = dataOf(create(run, ["--review-of", ref, "--review-round", "1"], envFor(dir)));
      assert.equal(created.task.assignee.display_name, "Reviewer");

      const refused = create(
        run,
        ["--review-of", ref, "--review-round", "1", "--assignee", "Jobs"],
        envFor(dir),
      );
      assert.equal(refused.status, 5);
      assert.equal(errorOf(refused).code, "ASSIGNEE_NOT_REVIEWER");
      assert.equal(errorOf(refused).details.field, "assignee");
    });
  });

  it("refuses the structural escapes on a review card", async () => {
    await board(async ({ run }) => {
      const dir = makeTempDir();
      seedCatalog(dir, [role("reviewer", "Reviewer", { lanes: ["reviewer"], default_reviewer: true })]);
      const original = createIssue(run, ["--title", "Original"]);
      const ref = original.task.identifier;
      deliverIssue(run, ref);

      for (const extra of [
        ["--assignee", "Terry", "--assignee-kind", "human"],
        ["--assignee-id", "abc"],
        ["--assignee", "Reviewer", "--force-create"],
      ]) {
        const refused = create(run, ["--review-of", ref, "--review-round", "1", ...extra], envFor(dir));
        assert.equal(refused.status, 5, `refused: ${extra.join(" ")}`);
        assert.equal(errorOf(refused).code, "ASSIGNEE_NOT_REVIEWER");
      }
    });
  });
});

describe("cli/issue list — the scoped read's totals (TP-0212)", () => {
  it("forwards total/active_total and the aggregate opt-ins", async () => {
    await board(async ({ run }) => {
      const first = createIssue(run, ["--title", "one"]);
      const second = createIssue(run, ["--title", "two"]);
      dataOf(run(["issue", "move", first.task.identifier, "canceled", "--json"]));

      const list = dataOf(run(["issue", "list", "--project", "demo", "--limit", "1", "--json"]));
      assert.equal(list.total, 2, "the route's whole-scoped-set total reaches the caller");
      assert.equal(list.active_total, 1);
      assert.equal(list.tasks.length, 1);

      const counts = dataOf(
        run(["issue", "list", "--project", "demo", "--counts", "--limit", "0", "--json"]),
      );
      assert.deepEqual(counts.counts, { canceled: 1, todo: 1 }, "the aggregate, not the page");
      assert.deepEqual(counts.tasks, []);

      const active = dataOf(run(["issue", "list", "--project", "demo", "--active", "--json"]));
      assert.deepEqual(active.tasks.map((task) => task.identifier), [second.task.identifier]);

      const named = dataOf(
        run(["issue", "list", "--identifier", first.task.identifier, "--json"]),
      );
      assert.deepEqual(named.tasks.map((task) => task.identifier), [first.task.identifier]);
    });
  });
});

describe("cli/issue move — canceling a predecessor with open dependents (TP-0859)", () => {
  it("warns with DEPENDENTS_OPEN, returns open_dependents in JSON, and leaves a note on dependents", async () => {
    await board(async ({ run }) => {
      const pred = createIssue(run, ["--title", "Predecessor", "--acceptance-mode", "off"]);
      const dep = createIssue(run, ["--title", "Dependent", "--acceptance-mode", "off"]);
      const standalone = createIssue(run, ["--title", "Standalone", "--acceptance-mode", "off"]);
      const rel = dataOf(
        run(["relation", "add", pred.task.identifier, "--type", "blocks", "--target", dep.task.identifier, "--json"]),
      );

      const moved = run(["issue", "move", pred.task.identifier, "canceled", "--json"]);
      assert.equal(moved.status, 0);
      assert.match(moved.stderr, /warning: DEPENDENTS_OPEN:/);
      assert.match(moved.stderr, new RegExp(dep.task.identifier));
      const payload = dataOf(moved);
      assert.equal(payload.status, "canceled");
      assert.deepEqual(payload.open_dependents, [
        {
          id: dep.task.id,
          identifier: dep.task.identifier,
          status: "todo",
          relation_id: rel.relation.id,
        },
      ]);
      assert.ok(Array.isArray(payload.warnings) && payload.warnings.some((w) => /DEPENDENTS_OPEN/.test(w)));

      const comments = dataOf(run(["comment", "list", dep.task.identifier, "--json"])).comments;
      assert.equal(comments.length, 1);
      assert.match(comments[0].body, /DEPENDENTS_OPEN/);

      // Canceling a card without open dependents stays quiet
      const clean = run(["issue", "move", standalone.task.identifier, "canceled", "--json"]);
      assert.equal(clean.status, 0);
      assert.doesNotMatch(clean.stderr, /DEPENDENTS_OPEN/);
      const cleanPayload = dataOf(clean);
      assert.equal(cleanPayload.open_dependents, undefined);
      assert.equal(cleanPayload.warnings, undefined);
    });
  });
});

describe("cli/issue — move/hold/release/settle/heartbeat usage & happy-path coverage", () => {
  it("validates required/mutually-exclusive flags and exercises release & waiting heartbeat without reason", async () => {
    await withCli(async ({ run }) => {
      dataOf(run(["project", "create", "--id", "demo", "--name", "Demo", "--prefix", "DEMO", "--json"]));
      const created = dataOf(run(["issue", "create", "--project", "demo", "--title", "Branch coverage card", "--json"]));
      const ref = created.task.identifier;

      // move awaiting without --awaiting-reason -> CLI usage error
      const badAwaiting = run(["issue", "move", ref, "awaiting", "--json"]);
      assert.notEqual(badAwaiting.status, 0);
      assert.match(badAwaiting.stdout + badAwaiting.stderr, /--awaiting-reason/);

      // hold without --code, and hold with both --body and --file
      const holdNoCode = run(["issue", "hold", ref, "--json"]);
      assert.notEqual(holdNoCode.status, 0);
      assert.match(holdNoCode.stdout + holdNoCode.stderr, /--code/);

      const holdBoth = run(["issue", "hold", ref, "--code", "HANDOFF_FAILED", "--body", "a", "--file", "-", "--json"]);
      assert.notEqual(holdBoth.status, 0);
      assert.match(holdBoth.stdout + holdBoth.stderr, /mutually exclusive/);

      // settle without --outcome, and settle with both --body and --file
      const settleNoOutcome = run(["issue", "settle", ref, "--json"]);
      assert.notEqual(settleNoOutcome.status, 0);
      assert.match(settleNoOutcome.stdout + settleNoOutcome.stderr, /--outcome/);

      const settleBoth = run(["issue", "settle", ref, "--outcome", "approve", "--body", "a", "--file", "-", "--json"]);
      assert.notEqual(settleBoth.status, 0);
      assert.match(settleBoth.stdout + settleBoth.stderr, /mutually exclusive/);

      // release with both --body and --file
      const releaseBoth = run(["issue", "release", ref, "--body", "a", "--file", "-", "--json"]);
      assert.notEqual(releaseBoth.status, 0);
      assert.match(releaseBoth.stdout + releaseBoth.stderr, /mutually exclusive/);

      // claim -> heartbeat --waiting yes (without --waiting-reason) -> hold -> release (human output)
      dataOf(run(["issue", "claim", ref, "--agent", "linus", "--json"]));
      const hbWaiting = run(["issue", "heartbeat", ref, "--waiting", "yes", "--agent", "linus"]);
      assert.equal(hbWaiting.status, 0, hbWaiting.stderr);
      assert.match(hbWaiting.stdout, /waiting=yes(?! \()/);

      dataOf(
        run([
          "issue",
          "hold",
          ref,
          "--code",
          "WORKER_NO_DELIVERY",
          "--blocked-reason",
          "worker_no_delivery",
          "--body",
          "holding before release",
          "--agent",
          "linus",
          "--json",
        ]),
      );

      const released = run(["issue", "release", ref, "--reason", "retry", "--body", "retrying card", "--agent", "linus"]);
      assert.equal(released.status, 0, released.stderr);
      assert.match(released.stdout, new RegExp(`released ${ref} → todo`));
    });
  });
});
