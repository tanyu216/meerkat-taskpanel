/**
 * Step 15: `comment list|add`.
 *
 * Comments are append-only at the database level, so the two things worth
 * pinning are that `--kind` is honoured (a `decision` is what a reviewer reads)
 * and that there is nowhere to edit one. Since TP-0563 the body's only source
 * is `--file <path|->` — the inline `--body` flag is gone.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import {
  cleanupTempDirs, dataOf, errorOf, makeTempDir, withCli,
} from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

describe("cli/comment", () => {
  it("appends a comment and lists it back", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const body = join(makeTempDir(), "body.md");
      writeFileSync(body, "looks good", "utf8");
      const added = dataOf(run(["comment", "add", "DEMO-0001", "--file", body, "--kind", "decision", "--json"]));
      assert.equal(added.comment.kind, "decision");
      assert.equal(added.comment.body, "looks good");
      assert.equal(added.comment.author_kind, "human", "an unnamed caller is a local human");

      const listed = dataOf(run(["comment", "list", "DEMO-0001", "--json"]));
      assert.equal(listed.comments.length, 1);
      // The wire carries an `author` ref beside the id (Phase 7).
      assert.equal(added.comment.author.kind, "human");
      assert.equal(typeof added.comment.author.display_name, "string");

      const filtered = dataOf(run(["comment", "list", "DEMO-0001", "--kind", "note", "--json"]));
      assert.equal(filtered.comments.length, 0);

      // The rendered author column names the author, not the actor id: since
      // 0020 `author_id` is a uuid, and the table shows the ref's display name.
      const rendered = run(["comment", "list", "DEMO-0001"]).stdout;
      assert.match(rendered, /decision\s+.* \(human\)\s+looks good/);
      assert.ok(rendered.includes(`${added.comment.author.display_name} (human)`), rendered);
      assert.ok(!rendered.includes(added.comment.author_id), "the table names the author, not the id");
    });
  });

  it("lists newest first, so --limit takes the newest N", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const first = join(makeTempDir(), "first.md");
      const second = join(makeTempDir(), "second.md");
      writeFileSync(first, "first", "utf8");
      writeFileSync(second, "second", "utf8");
      run(["comment", "add", "DEMO-0001", "--file", first, "--kind", "note", "--json"]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      run(["comment", "add", "DEMO-0001", "--file", second, "--kind", "note", "--json"]);

      const listed = dataOf(run(["comment", "list", "DEMO-0001", "--json"]));
      assert.deepEqual(listed.comments.map((c) => c.body), ["second", "first"]);

      const newest = dataOf(run(["comment", "list", "DEMO-0001", "--limit", "1", "--json"]));
      assert.deepEqual(newest.comments.map((c) => c.body), ["second"], "--limit takes the newest N");
    });
  });

  it("reads the body only from --file <path|->, which is required", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const file = join(makeTempDir(), "body.md");
      writeFileSync(file, "from a file", "utf8");
      const fromFile = dataOf(run(["comment", "add", "DEMO-0001", "--file", file, "--json"]));
      assert.equal(fromFile.comment.body, "from a file");

      const fromStdin = dataOf(
        run(["comment", "add", "DEMO-0001", "--file", "-", "--json"], { input: "from stdin" }),
      );
      assert.equal(fromStdin.comment.body, "from stdin");

      const neither = run(["comment", "add", "DEMO-0001", "--json"]);
      assert.equal(neither.status, 2, "a comment with no --file is a usage error");
      assert.equal(errorOf(neither).code, "CLI_USAGE");

      // The inline channel is gone, not optional: `--body` is an unknown flag.
      const inline = run(["comment", "add", "DEMO-0001", "--body", "x", "--json"]);
      assert.equal(inline.status, 2, "--body is no longer a flag");
      assert.equal(errorOf(inline).code, "CLI_USAGE");
    });
  });

  it("attaches repeatable --ref values to the comment's wire refs", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const body = join(makeTempDir(), "body.md");
      writeFileSync(body, "see the two anchors", "utf8");
      const added = dataOf(run([
        "comment", "add", "DEMO-0001",
        "--file", body,
        "--ref", "issue:DEMO-0002",
        "--ref", "commit:abc1234",
        "--json",
      ]));
      assert.deepEqual(added.comment.refs, ["issue:DEMO-0002", "commit:abc1234"]);
    });
  });

  it("accepts the confirm_request kind", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const body = join(makeTempDir(), "body.md");
      writeFileSync(body, "docs/plan.md is ready — please confirm the open items", "utf8");
      const added = dataOf(run([
        "comment", "add", "DEMO-0001",
        "--file", body,
        "--kind", "confirm_request",
        "--json",
      ]));
      assert.equal(added.comment.kind, "confirm_request");

      const filtered = dataOf(run(["comment", "list", "DEMO-0001", "--kind", "confirm_request", "--json"]));
      assert.equal(filtered.comments.length, 1);
    });
  });

  it("reads the body from stdin, and records the agent that wrote it", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const added = dataOf(
        run(
          ["comment", "add", "DEMO-0001", "--file", "-", "--kind", "change", "--json"],
          { input: "body from stdin\n", env: {} },
        ),
      );
      assert.equal(added.comment.body, "body from stdin\n");

      const stdinBody = join(makeTempDir(), "hi.md");
      writeFileSync(stdinBody, "hi", "utf8");
      const asAgent = dataOf(
        run(["comment", "add", "DEMO-0001", "--file", stdinBody, "--agent", "linus", "--json"]),
      );
      assert.equal(asAgent.comment.author.display_name, "linus");
    });
  });

  it("refuses an unknown kind, and has no edit path", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const body = join(dataDir, "body.md");
      writeFileSync(body, "x", "utf8");
      const bad = run(["comment", "add", "DEMO-0001", "--file", body, "--kind", "nonsense", "--json"]);
      assert.equal(bad.status, 1);
      assert.equal(errorOf(bad).code, "VALIDATION_FAILED");

      for (const verb of ["edit", "update", "delete", "rm"]) {
        assert.equal(run(["comment", verb, "DEMO-0001"]).status, 2, `comment ${verb} must not exist`);
      }
    });
  });
});

describe("cli/comment — reading the body from a file", () => {
  it("reads --file from a real path, and refuses a missing one as CLI_IO with the path", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      run(["issue", "create", "--project", "demo", "--title", "T", "--json"]);

      const fs = await import("node:fs");
      const file = `${dataDir}/body.md`;
      fs.writeFileSync(file, "# from a file\n");
      const added = dataOf(run(["comment", "add", "DEMO-0001", "--file", file, "--json"]));
      assert.equal(added.comment.body, "# from a file\n");

      // A `--file` that is not there is a named IO failure, not a silent empty
      // body — the path is in the message (the parseReport precedent).
      const missing = run(["comment", "add", "DEMO-0001", "--file", `${dataDir}/nope.md`, "--json"]);
      assert.equal(missing.status, 1);
      assert.equal(errorOf(missing).code, "CLI_IO");
      assert.match(errorOf(missing).message, /nope\.md/);
      assert.match(errorOf(missing).message, /comment body/);
    });
  });
});
