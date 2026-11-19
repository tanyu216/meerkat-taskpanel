/**
 * Step 13: `report template` (A4, V6).
 *
 * The template has to be *usable*: its acceptance list comes off the card, its
 * evidence anchors are real, and what it prints is accepted by `deliver` without
 * editing. Two behaviours get explicit cover because they are the ones a
 * careless implementation gets wrong:
 *
 *   * it never claims `met` — an untouched template must not be a passing report;
 *   * it never fails because git is missing (a container has no `.git`).
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { acceptanceFrom, evidenceFor, parseReport, runSync } from "../../src/cli/commands/report.mjs";
import { cleanupTempDirs, dataOf, withCli } from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

async function boardWithIssue(fn, extra = []) {
  return withCli(async (ctx) => {
    ctx.run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
    ctx.run(["issue", "create", "--project", "demo", "--title", "Ship M2", ...extra, "--json"]);
    return fn(ctx);
  });
}

describe("cli/report template", () => {
  it("lists the card's acceptance criteria one by one, all not_met", async () => {
    await boardWithIssue(
      async ({ run }) => {
        const data = dataOf(run(["report", "template", "DEMO-0001", "--commit", "dcd7d15", "--json"]));
        assert.equal(data.acceptance_source, "acceptance_json");
        assert.deepEqual(
          data.report.acceptance.map((item) => [item.text, item.status]),
          [["cli works", "not_met"], ["gate visible", "not_met"]],
        );
        assert.match(data.report.leftovers, /TODO/);
        assert.match(data.report.conclusion, /^TODO/);
      },
      ["--acceptance", "cli works", "--acceptance", "gate visible"],
    );
  });

  it("flags a worker-derived acceptance list without treating it as evidence", () => {
    const derived = acceptanceFrom({ acceptance: ["a", "b"], meta: { acceptance_derived: "yes" } });
    assert.equal(derived.source, "acceptance_json");
    assert.match(derived.warning, /derived at claim/);
    const human = acceptanceFrom({ acceptance: ["a"], meta: {} });
    assert.equal(human.warning, null);
  });

  it("warns on the template when the acceptance list was derived", async () => {
    await boardWithIssue(async ({ run }) => {
      run([
        "issue", "update", "DEMO-0001",
        "--acceptance", "a", "--acceptance", "b",
        "--meta", "acceptance_derived=yes", "--json",
      ]);
      const result = run(["report", "template", "DEMO-0001", "--commit", "dcd7d15", "--json"]);
      assert.match(result.stderr, /derived at claim/);
      const data = dataOf(result);
      assert.deepEqual(data.report.acceptance.map((item) => item.text), ["a", "b"]);
      assert.deepEqual(data.report.acceptance.map((item) => item.status), ["not_met", "not_met"]);
    });
  });

  it("falls back to the imported card's acceptance checkboxes, and says so", () => {
    // The legacy list is carried by an imported card, so it is asserted against
    // the real shape rather than round-tripped through `--meta` (whose values
    // are strings).
    const legacy = acceptanceFrom({
      meta: {
        acceptance_legacy: [
          { text: "box one", checked: true },
          { text: "box two", checked: false },
        ],
      },
    });
    assert.equal(legacy.source, "meta.acceptance_legacy");
    // `checked: true` must NOT become `met`: a tick on an imported card is the
    // author's intent, not this delivery's evidence.
    assert.deepEqual(legacy.items.map((item) => [item.text, item.status]), [
      ["box one", "not_met"],
      ["box two", "not_met"],
    ]);
    assert.match(legacy.warning, /not evidence/);

    // Modern `meta.acceptance` wins over the legacy list; with no frozen
    // snapshot it is a seed, and the template says so.
    const modern = acceptanceFrom({ meta: { acceptance: ["a"], acceptance_legacy: [{ text: "b" }] } });
    assert.equal(modern.source, "meta.acceptance (no frozen baseline)");
    assert.deepEqual(modern.items.map((i) => i.text), ["a"]);

    for (const task of [{ meta: {} }, { meta: { acceptance: [] } }, { meta: { acceptance_legacy: [] } }]) {
      const empty = acceptanceFrom(task);
      assert.equal(empty.source, "none");
      assert.deepEqual(empty.items, []);
      assert.match(empty.warning, /no acceptance items/);
    }
  });

  it("guesses evidence from git, and degrades without it", () => {
    const task = { identifier: "DEMO-0001", source_path: null };
    const cleanGit = (_cmd, args) => (args[0] === "status" ? "" : "0123abc\n");
    const fromGit = evidenceFor({ task, run: cleanGit });
    assert.equal(fromGit.source, "git");
    assert.deepEqual(fromGit.anchors, [{ kind: "commit", sha: "0123abc" }]);

    // A dirty tree must not stamp HEAD: HEAD names the previous commit, and the
    // delivery contract refuses a path anchor without a commit. The template
    // degrades to a path anchor and tells the author to commit first.
    const dirtyGit = (_cmd, args) => (args[0] === "status" ? " M src/a.mjs\n" : "0123abc\n");
    const dirty = evidenceFor({ task: { ...task, source_path: "cards/demo.md" }, run: dirtyGit });
    assert.equal(dirty.source, "dirty-tree");
    assert.deepEqual(dirty.anchors, [{ kind: "path", path: "cards/demo.md" }]);
    const dirtyNoSource = evidenceFor({ task, run: dirtyGit });
    assert.equal(dirtyNoSource.source, "dirty-tree");
    assert.equal(dirtyNoSource.anchors[0].kind, "path");

    // No git at all (a container has none): fall through to the task's source
    // path, then to a placeholder — never an empty list.
    const fromSource = evidenceFor({ task: { ...task, source_path: "cards/demo.md" }, run: () => null });
    assert.equal(fromSource.source, "source_path");
    assert.deepEqual(fromSource.anchors, [{ kind: "path", path: "cards/demo.md" }]);

    const placeholder = evidenceFor({ task, run: () => null });
    assert.equal(placeholder.source, "placeholder");
    assert.equal(placeholder.anchors.length, 1);

    // A nonsense git answer is not a commit.
    assert.equal(evidenceFor({ task, run: () => "not a sha" }).source, "placeholder");

    const explicit = evidenceFor({ task, commit: "abcdef1", run: () => "should-not-run" });
    assert.equal(explicit.source, "flags");
    assert.deepEqual(explicit.anchors, [{ kind: "commit", sha: "abcdef1" }]);
  });

  it("warns when the card carries no acceptance at all, and still produces a valid report", async () => {
    await boardWithIssue(async ({ run }) => {
      const result = run(["report", "template", "DEMO-0001", "--commit", "dcd7d15", "--json"]);
      assert.equal(result.status, 0);
      assert.match(result.stderr, /no acceptance items on this task/);
      const data = dataOf(result);
      assert.equal(data.acceptance_source, "none");
      assert.equal(data.report.acceptance.length, 1, "the title stands in, so the shape stays valid");
      assert.equal(data.report.acceptance[0].status, "not_met");
    });
  });

  it("turns explicit flags into anchors, verbatim", async () => {
    await boardWithIssue(async ({ run }) => {
      const data = dataOf(
        run([
          "report", "template", "DEMO-0001",
          "--commit", "abcdef1",
          "--path", "src/cli/index.mjs",
          "--path", "src/server/index.mjs",
          "--command", "node --test:0",
          "--command", "npm run check:1",
          "--coverage", "91.5@src/cli",
          "--json",
        ]),
      );
      assert.equal(data.evidence_source, "flags");
      assert.deepEqual(data.report.evidence, [
        { kind: "commit", sha: "abcdef1" },
        { kind: "path", path: "src/cli/index.mjs" },
        { kind: "path", path: "src/server/index.mjs" },
        { kind: "command", cmd: "node --test", exit_code: 0 },
        { kind: "command", cmd: "npm run check", exit_code: 1 },
        { kind: "coverage", lines: 91.5, scope: "src/cli" },
      ]);
    });
  });

  it("degrades without git instead of failing, and says the anchor is a placeholder", async () => {
    await boardWithIssue(async ({ run }) => {
      // No --commit and no --path: the command asks git. Whether git answers
      // depends on where the suite runs (a container has no .git), so assert the
      // *contract* — an exit of 0 and at least one anchor either way.
      const result = run(["report", "template", "DEMO-0001", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      const data = dataOf(result);
      assert.ok(data.report.evidence.length >= 1, "a report with no evidence would be refused by deliver");
      assert.ok(["git", "source_path", "placeholder", "dirty-tree"].includes(data.evidence_source));
      if (data.evidence_source === "placeholder") {
        assert.match(result.stderr, /placeholder you must replace/);
      }
      if (data.evidence_source === "dirty-tree") {
        assert.match(result.stderr, /uncommitted changes/);
      }
    });
  });

  it("builds an epic template from its children, one `ref` item each", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const epic = dataOf(
        run(["issue", "create", "--project", "demo", "--title", "Epic", "--kind", "epic", "--json"]),
      ).task;
      const one = dataOf(
        run(["issue", "create", "--project", "demo", "--title", "One", "--allow-dup", "--json"]),
      ).task;
      const two = dataOf(
        run(["issue", "create", "--project", "demo", "--title", "Two", "--allow-dup", "--json"]),
      ).task;
      for (const child of [one, two]) {
        run([
          "relation", "add", epic.identifier,
          "--type", "parent", "--target", child.identifier, "--json",
        ]);
      }
      run(["issue", "move", two.identifier, "canceled", "--json"]);

      const data = dataOf(run(["report", "template", epic.identifier, "--commit", "dcd7d15", "--json"]));
      assert.equal(data.acceptance_source, "children (rollup)");
      assert.deepEqual(
        data.report.acceptance.map((item) => [item.ref, item.status]),
        [
          [one.identifier, "not_met"],
          [two.identifier, "not_applicable"],
        ],
        "an untouched template never claims met — even for a canceled child",
      );
      assert.match(data.report.acceptance[0].text, new RegExp(`^${one.identifier} One \\(todo\\)`));
      assert.match(data.report.acceptance[1].text, /\(canceled\)$/);
      assert.match(data.report.acceptance[1].note, /TODO/);
    });
  });

  it("pre-fills the done child's own anchor, and the filled rollup delivers", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const epic = dataOf(
        run(["issue", "create", "--project", "demo", "--title", "Epic", "--kind", "epic", "--json"]),
      ).task;
      const child = dataOf(
        run([
          "issue", "create", "--project", "demo", "--title", "One",
          "--acceptance-mode", "off", "--json",
        ]),
      ).task;
      run([
        "relation", "add", epic.identifier,
        "--type", "parent", "--target", child.identifier, "--json",
      ]);
      run(["issue", "move", child.identifier, "in_progress", "--json"], { actorKind: "agent" });
      run(["issue", "deliver", child.identifier, "--report-file", "-", "--to", "done", "--json"], {
        actorKind: "agent",
        input: JSON.stringify({
          conclusion: "child delivered",
          acceptance: [{ text: "child works", status: "met", note: "evidence[1]" }],
          evidence: [{ kind: "commit", sha: "abc1234" }],
        }),
      });
      assert.equal(
        dataOf(run(["issue", "get", child.identifier, "--json"])).task.status,
        "done",
        "the child landed with its report",
      );

      // The last child closed the epic automatically; rework it to write the
      // rollup by hand, which is the path a human uses.
      assert.equal(
        dataOf(run(["issue", "get", epic.identifier, "--json"])).task.status,
        "in_review",
      );
      run(["issue", "move", epic.identifier, "in_progress", "--json"], { actorKind: "agent" });

      const template = dataOf(run(["report", "template", epic.identifier, "--json"]));
      assert.equal(template.evidence_source, "children (rollup)");
      assert.deepEqual(template.report.evidence, [{ kind: "commit", sha: "abc1234" }]);
      const [item] = template.report.acceptance;
      assert.equal(item.status, "not_met", "the template never claims the rollup passed");
      assert.match(item.note, /evidence\[1\]/, "the note names the child's own anchor");

      const delivered = dataOf(
        run(["issue", "deliver", epic.identifier, "--report-file", "-", "--json"], {
          actorKind: "agent",
          input: JSON.stringify({
            ...template.report,
            conclusion: "rollup complete",
            acceptance: [{ ...item, status: "met" }],
          }),
        }),
      );
      assert.equal(delivered.task.status, "in_review");
    });
  });

  it("builds an evolution template from its increment and its frozen criteria", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const evolution = dataOf(
        run([
          "issue", "create", "--project", "demo", "--title", "Reach the goal",
          "--kind", "evolution", "--goal", "the goal is reached",
          "--criterion", "criterion one", "--criterion", "criterion two", "--json",
        ]),
      ).task;
      const child = dataOf(
        run(["issue", "create", "--project", "demo", "--title", "Increment", "--allow-dup", "--json"]),
      ).task;
      run([
        "relation", "add", evolution.identifier,
        "--type", "parent", "--target", child.identifier, "--json",
      ]);

      const data = dataOf(
        run(["report", "template", evolution.identifier, "--commit", "dcd7d15", "--json"]),
      );
      assert.equal(data.acceptance_source, "children and criteria (rollup)");
      const childLines = data.report.acceptance.filter((item) => typeof item.ref === "string");
      const criterionLines = data.report.acceptance.filter((item) => item.ref === undefined);
      assert.deepEqual(
        childLines.map((item) => item.ref),
        [child.identifier],
        "the increment's children are lines the rollup must answer",
      );
      assert.deepEqual(
        criterionLines.map((item) => item.text),
        ["criterion one", "criterion two"],
        "every frozen criterion is a line, and none carries a ref",
      );
      for (const line of criterionLines) {
        assert.equal(line.status, "not_met", "an untouched template never claims a criterion is met");
        assert.match(line.note, /TODO/);
      }
    });
  });

  it("pre-fills the explicit no-evidence marker for a waived done child", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const epic = dataOf(
        run(["issue", "create", "--project", "demo", "--title", "Epic", "--kind", "epic", "--json"]),
      ).task;
      const child = dataOf(
        run([
          "issue", "create", "--project", "demo", "--title", "One",
          "--acceptance-mode", "off", "--json",
        ]),
      ).task;
      run([
        "relation", "add", epic.identifier,
        "--type", "parent", "--target", child.identifier, "--json",
      ]);
      run(["issue", "move", child.identifier, "in_progress", "--json"], { actorKind: "agent" });
      run(
        [
          "issue", "move", child.identifier, "in_review",
          "--no-report", "--reason", "audited waiver, no commit", "--json",
        ],
        { actorKind: "agent" },
      );
      run(["issue", "move", child.identifier, "done", "--json"], { actorKind: "agent" });
      assert.equal(
        dataOf(run(["issue", "get", epic.identifier, "--json"])).task.status,
        "in_progress",
        "a waived child leaves the container without evidence to roll up",
      );

      const template = dataOf(
        run(["report", "template", epic.identifier, "--commit", "dcd7d15", "--json"]),
      );
      assert.equal(template.acceptance_source, "children (rollup)");
      assert.equal(
        template.evidence_source,
        "flags",
        "no child anchor, so the template falls back to the given evidence",
      );
      assert.deepEqual(template.report.evidence, [{ kind: "commit", sha: "dcd7d15" }]);
      const [item] = template.report.acceptance;
      assert.equal(item.status, "not_met", "the template never claims the rollup passed");
      assert.match(item.note, /no delivery evidence on the child card/);
    });
  });

  it("prints something a human can edit, and what it prints delivers", async () => {
    await boardWithIssue(
      async ({ run }) => {
        run(["issue", "move", "DEMO-0001", "in_progress", "--json"]);
        const human = run(["report", "template", "DEMO-0001", "--commit", "dcd7d15"]);
        assert.equal(human.status, 0);
        assert.match(human.stdout, /"status": "not_met"/);
        assert.match(
          human.stdout,
          /evidence\[1\]/,
          "the note seed asks for the anchor the claim rests on",
        );
        assert.match(human.stderr, /replace every TODO line before delivering \(DEMO-0001\)/);
        // Redirecting stdout gives a file `deliver` accepts, with no editing of
        // the command line — the guidance went to stderr for exactly this.
        const redirected = JSON.parse(human.stdout);
        assert.equal(redirected.acceptance[0].status, "not_met");

        const delivered = run(["issue", "deliver", "DEMO-0001", "--report-file", "-", "--json"], {
          input: human.stdout,
        });
        assert.equal(delivered.status, 0, delivered.stderr);
        assert.equal(dataOf(delivered).status, "in_review");
      },
      ["--acceptance", "cli works"],
    );
  });
});

describe("cli/report list", () => {
  function reportJson(conclusion) {
    return JSON.stringify({
      conclusion,
      acceptance: [{ text: "cli works", status: "met", note: "ran it (evidence[1])" }],
      evidence: [
        { kind: "commit", sha: "abc1234" },
        { kind: "path", path: "src/cli/index.mjs" },
      ],
      leftovers: null,
    });
  }

  it("lists every round, and narrows to the current one with --round", async () => {
    await boardWithIssue(
      async ({ run }) => {
        run(["issue", "move", "DEMO-0001", "in_progress", "--json"]);
        const first = run(["issue", "deliver", "DEMO-0001", "--report-file", "-", "--json"], {
          input: reportJson("VERDICT: REJECT — the gate is untested"),
        });
        assert.equal(first.status, 0, first.stderr);
        // Reworking bumps the delivery round, so the second report is round 2.
        run(["issue", "move", "DEMO-0001", "in_progress", "--json"]);
        const second = run(["issue", "deliver", "DEMO-0001", "--report-file", "-", "--json"], {
          input: reportJson("VERDICT: APPROVE"),
        });
        assert.equal(second.status, 0, second.stderr);

        const all = dataOf(run(["report", "list", "DEMO-0001", "--json"]));
        assert.equal(all.ref, "DEMO-0001");
        assert.deepEqual(all.reports.map((r) => r.round), [1, 2]);
        assert.match(all.reports[0].conclusion, /^VERDICT: REJECT/);
        assert.equal(all.reports[1].conclusion, "VERDICT: APPROVE");

        const current = dataOf(run(["report", "list", "DEMO-0001", "--round", "2", "--json"]));
        assert.deepEqual(current.reports.map((r) => r.conclusion), ["VERDICT: APPROVE"]);

        const human = run(["report", "list", "DEMO-0001"]);
        assert.equal(human.status, 0);
        assert.match(human.stdout, /VERDICT: APPROVE/);
        assert.match(human.stdout, /VERDICT: REJECT/);
      },
      ["--acceptance", "cli works"],
    );
  });

  it("says so when a card has no reports (and for a round with none)", async () => {
    await boardWithIssue(async ({ run }) => {
      const empty = run(["report", "list", "DEMO-0001", "--json"]);
      assert.equal(empty.status, 0, empty.stderr);
      assert.deepEqual(dataOf(empty).reports, []);

      const human = run(["report", "list", "DEMO-0001"]);
      assert.equal(human.stdout.trim(), "no reports");

      assert.deepEqual(dataOf(run(["report", "list", "DEMO-0001", "--round", "7", "--json"])).reports, []);
    });
  });
});

describe("cli/report — the parse and probe edges", () => {
  it("refuses a report that is not a JSON object", () => {
    assert.throws(() => parseReport("{oops"), (err) => err.code === "CLI_IO" && /not valid JSON/.test(err.message));
    assert.throws(() => parseReport("[1,2]"), (err) => err.code === "CLI_IO" && /must be a JSON object/.test(err.message));
    assert.throws(() => parseReport("null"), (err) => err.code === "CLI_IO");
    assert.deepEqual(parseReport('{"a":1}'), { a: 1 });
  });

  it("turns a --command without an exit code, and a --coverage without a scope, into valid anchors", () => {
    const anchors = evidenceFor({ task: { identifier: "X" }, commands: ["npm test"], coverage: ["91.5"] }).anchors;
    assert.deepEqual(anchors, [
      { kind: "command", cmd: "npm test", exit_code: 0 },
      { kind: "coverage", lines: 91.5 },
    ]);
  });

  it("probes a command and treats every kind of failure as 'no answer'", () => {
    // Node itself is the one binary that is certainly present here — the
    // verification image is slim and has no git, which is precisely the case the
    // probe is built to survive.
    assert.equal(typeof runSync(process.execPath, ["--version"]), "string", "a working binary answers");
    assert.equal(runSync(process.execPath, ["-e", "process.exit(3)"]), null, "a non-zero exit is no answer");
    assert.equal(runSync("meerkat-taskpanel-not-a-real-binary-xyz", ["--version"]), null, "a missing binary is no answer");
  });

  it("falls back to the placeholder when git is missing entirely (the image case)", () => {
    const task = { identifier: "X", source_path: null };
    // What the container sees: no `.git` anywhere, so the probe answers nothing.
    const evidence = evidenceFor({ task, run: () => null });
    assert.equal(evidence.source, "placeholder");
    assert.equal(evidence.anchors[0].path, "<the files you changed>");
  });
});
