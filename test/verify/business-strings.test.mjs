/**
 * `scripts/verify/business-strings.mjs` — the gate that keeps a business string from growing a
 * second source.
 *
 * The checker has four jobs, and this file exercises each one where it can be seen to *fail*:
 *
 *   1. **Derive, never list.** The candidate values come from the modules that already own
 *      them (`enums.mjs`, `acceptance-mode.mjs`, `errors.mjs`, `constants.mjs`). A hand-written
 *      value list would be the second source this gate exists to prevent;
 *   2. **Classify.** A string literal is a business value; a comment, a module specifier, an
 *      object property key, a user-visible translation and a test description are not;
 *   3. **Compare against the committed baseline, in both directions.** One extra duplicate in a
 *      file is a failure that names the file and the value; an entry that has shrunk is stale
 *      but not a regression, because a baseline is a ceiling;
 *   4. **Be wired.** `npm run verify`, `.githooks/pre-push` and CI's static job must all call
 *      the same command, or the rule is a suggestion.
 *
 * The last test runs the gate against the real tree: a checker that only passes on a crafted
 * root proves nothing about the tree it ships in.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import {
  BASELINE_FILE,
  COPY_FILES,
  NAMED_MIRRORS,
  ROOT,
  analyze,
  candidateValues,
  literalsIn,
  scan,
  scriptText,
} from "../../scripts/verify/business-strings.mjs";
import * as enums from "../../src/core/domain/enums.mjs";
import * as boardVocabulary from "../../src/foundation/board-vocabulary.mjs";
import { LANDING_TIER, LANDING_TIERS } from "../../src/foundation/board-vocabulary.mjs";
import { DISK_STATUS } from "../../src/foundation/host-disk.mjs";
import { ROLE_LANE, ROLE_LANES } from "../../src/foundation/roles.mjs";

const roots = [];
function makeRoot({ files = {}, baseline = { counts: [] }, baselineText = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "business-strings-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  mkdirSync(dirname(join(root, BASELINE_FILE)), { recursive: true });
  writeFileSync(join(root, BASELINE_FILE), baselineText ?? JSON.stringify(baseline));
  return root;
}
after(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* a leftover temp dir is not worth failing a suite over */
    }
  }
});

function run(args, root) {
  const script = join(ROOT, "scripts", "verify", "business-strings.mjs");
  return spawnSync(process.execPath, [script, ...args, ...(root ? ["--root", root] : [])], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

describe("business-strings — the candidate values are derived", () => {
  it("takes the statuses, kinds and activity events from the domain enumerations", () => {
    const values = candidateValues();
    for (const value of ["blocked", "in_progress", "todo", "awaiting", "epic", "review", "evolution", "task_moved"]) {
      assert.ok(values.has(value), `${value} must come from enums.mjs`);
      assert.ok(values.get(value).has("src/core/domain/enums.mjs"), `${value} must be owned by enums.mjs`);
    }
  });

  it("names constants.mjs as the home of the status wire values", () => {
    // TP-0491 — the eight status literals are spelled once, in the constants
    // module (TS-11); `enums.mjs` composes the closed enumeration from them
    // (TS-12). Both modules own the value, so neither literal counts as a copy.
    const values = candidateValues();
    for (const value of [
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "blocked",
      "done",
      "canceled",
      "awaiting",
    ]) {
      assert.ok(values.get(value)?.has("src/foundation/constants.mjs"), `${value} must be owned by constants.mjs`);
    }
  });

  it("takes the error codes — the keys, not the messages", () => {
    const values = candidateValues();
    assert.ok(values.has("VALIDATION_FAILED"));
    assert.ok(values.get("VALIDATION_FAILED").has("src/foundation/errors.mjs"));
    // The message half is prose, not a value a second module would spell.
    assert.equal(values.has("Report content is invalid."), false);
  });

  it("takes the configuration inventory and the CLI name", () => {
    const values = candidateValues();
    for (const value of ["TASKD_PORT", "TASKD_DB", "taskctl", "meerkat-cli"]) {
      assert.ok(values.has(value), `${value} must come from constants.mjs`);
      assert.ok(values.get(value).has("src/foundation/constants.mjs"));
    }
  });

  it("takes the acceptance vocabulary from its own definition module (TS-12)", () => {
    const values = candidateValues();
    for (const value of ["off", "auto", "human"]) {
      assert.ok(values.has(value), `${value} must come from acceptance-mode.mjs`);
      assert.ok(values.get(value).has("src/core/domain/acceptance-mode.mjs"));
    }
  });

  it("names only files that exist", () => {
    for (const [, owners] of candidateValues()) {
      for (const owner of owners) assert.ok(existsSync(join(ROOT, owner)), `${owner} must exist`);
    }
  });

  it("also owns a value in the foundation module the orchestrator imports", () => {
    // `src/orchestrator/**` may import only `src/foundation/**`, so a shared wire value's
    // literal home is a foundation vocabulary and the core enumeration derives from it.
    // Both modules are legitimate owners: the enumeration is the definition, foundation the
    // one place the literal is written.
    const values = candidateValues();
    const ownedBy = (value, file) => values.get(value)?.has(file) ?? false;
    for (const value of ["task", "review", "change", "note", "external", "resource", "off", "pending"]) {
      assert.ok(ownedBy(value, "src/foundation/board-vocabulary.mjs"), `${value} from board-vocabulary.mjs`);
    }
    for (const value of ["task_created", "task_moved", "import_completed", "report_waived"]) {
      assert.ok(ownedBy(value, "src/foundation/board-vocabulary.mjs"), `${value} from the activity vocabulary`);
    }
    for (const value of ["external", "running", "partial", "pending", "failed", "question"]) {
      assert.ok(ownedBy(value, "src/foundation/loop-state.mjs"), `${value} from loop-state.mjs`);
    }
    assert.ok(ownedBy("unknown", "src/foundation/constants.mjs"), "the display fallback's own source");
  });

  it("does not make a foundation-only word a candidate", () => {
    // The candidate set is the domain's declared values, not "every word a vocabulary
    // happens to spell". Extending the source model must not turn queue/ledger internals
    // (`processing`, `spawned`, `handoff`, …) into a fresh sweep the gate now polices.
    const values = candidateValues();
    for (const value of ["processing", "spawned", "completed", "handoff", "internal", "absent", "configured-idle"]) {
      assert.equal(values.has(value), false, `${value} is not a domain-declared business value`);
    }
    // TP-0522 — the role-lane vocabulary spells `reviewer`, but the domain declares no
    // value of that name; registering the lane source must not sweep it.
    assert.equal(values.has("reviewer"), false, "reviewer is a role lane, not a domain-declared value");
  });

  it("registers the foundation declarations of every cross-layer domain vocabulary", () => {
    // TP-0522 — core owns the enumeration (TS-12), but the literal lives in
    // `foundation/board-vocabulary.mjs` because `src/orchestrator/**` may import only
    // `src/foundation/**`. Both modules are owners; neither literal is a copy.
    const values = candidateValues();
    const ownedBy = (value, file) => values.get(value)?.has(file) ?? false;
    const foundation = "src/foundation/board-vocabulary.mjs";
    const families = {
      "session status": ["running", "closed", "failed"],
      "dictionary kind": ["assignee", "reporter"],
      "evidence kind": ["commit", "path", "command", "coverage"],
      "attachment kind": ["inline", "attachment"],
      "acceptance status": ["met", "partial", "not_met", "not_applicable"],
      "awaiting reason": ["E1", "E2", "E3", "E4", "E5"],
      priority: ["low", "medium", "high", "urgent"],
      "relation type": ["parent", "blocks", "related"],
      "landing tier": ["assignee", "worker", "human"],
    };
    for (const [family, members] of Object.entries(families)) {
      for (const value of members) {
        assert.ok(ownedBy(value, foundation), `${family} value "${value}" must be owned by board-vocabulary.mjs`);
      }
    }
  });

  it("records the declarations a foundation module already hosts, and stops self-counting them", () => {
    // TP-0522 — `HUMAN_KIND = "human"` in constants.mjs is the one source of the actor
    // kind; before the owner registration the gate counted that declaration as a copy.
    const values = candidateValues();
    assert.ok(values.get("human")?.has("src/foundation/constants.mjs"), "HUMAN_KIND owns `human`");
    const { rows } = scan(ROOT);
    assert.equal(rows.has(`human\0src/foundation/constants.mjs`), false, "the owner's own declaration is exempt");
  });

  it("binds the label-GC switch word to its declaring constant (TP-0605)", () => {
    // `LABEL_GC_OFF` is the one spelling of the `TASKD_LABEL_GC=off` switch word. The word
    // is also the acceptance mode's `off` — a different meaning — so the switch carries its
    // own constant beside `LABEL_GC_ENV` and is registered as a co-owner, exactly like
    // `HUMAN_KIND` above. Before the registration the gate counted constants.mjs's own
    // declaration as a copy and the call sites spelled the word again.
    const values = candidateValues();
    assert.ok(values.get("off")?.has("src/foundation/constants.mjs"), "LABEL_GC_OFF owns the GC switch's `off`");
    const { rows } = scan(ROOT);
    assert.equal(rows.has(`off\0src/foundation/constants.mjs`), false, "the owner's own declaration is exempt");
    assert.equal(rows.has(`off\0src/server/index.mjs`), false, "the GC call sites reference the constant, not the word");
  });

  it("derives the core enumerations from the foundation literals (TS-12)", () => {
    // The definition stays in core (membership, order, unknown-value policy); the literal
    // is the foundation object, so a re-export must be the *same* frozen array.
    for (const name of [
      "SESSION_STATUSES",
      "DICTIONARY_KINDS",
      "EVIDENCE_KINDS",
      "ATTACHMENT_KINDS",
      "ACCEPTANCE_STATUSES",
      "AWAITING_REASONS",
      "PRIORITIES",
      "RELATION_TYPES",
      "LANDING_TIERS",
    ]) {
      assert.equal(enums[name], boardVocabulary[name], `${name} must derive from foundation`);
    }
    assert.equal(enums.PRIORITY, boardVocabulary.PRIORITY);
    assert.equal(enums.RELATION_TYPE, boardVocabulary.RELATION_TYPE);
    assert.equal(enums.LANDING_TIER, boardVocabulary.LANDING_TIER);
  });

  it("makes the landing tier's `worker` a measured candidate, with the role lane as its own source", () => {
    // TP-0522 — `worker` was not a candidate before; binding it means the gate now counts
    // a re-spelling anywhere. The role-lane meaning has its own constant (ROLE_LANE), so
    // one spelling carries two declared meanings without either being a copy.
    const values = candidateValues();
    assert.ok(values.has("worker"), "`worker` must now be a candidate");
    assert.ok(values.get("worker").has("src/foundation/board-vocabulary.mjs"), "the landing tier owns it");
    assert.deepEqual([...LANDING_TIERS], ["assignee", "worker", "human"]);
    assert.deepEqual([...ROLE_LANES], ["worker", "reviewer"]);
    assert.equal(ROLE_LANE.WORKER, LANDING_TIER.WORKER, "same spelling");
  });

  it("owns TURN_OUTCOME in board-vocabulary without widening candidates or counting board-session (TP-0611)", () => {
    const values = candidateValues();
    assert.deepEqual([...boardVocabulary.TURN_OUTCOMES], ["completed", "failed", "interrupted"]);
    assert.ok(values.get("failed")?.has("src/foundation/board-vocabulary.mjs"), "board-vocabulary owns failed");
    assert.equal(values.has("completed"), false, "completed stays foundation-only");
    assert.equal(values.has("interrupted"), false, "interrupted stays foundation-only");
    const { rows } = scan(ROOT);
    assert.equal(
      rows.has(`failed\0src/orchestrator/board-session.mjs`),
      false,
      "board-session imports TURN_OUTCOME instead of re-spelling failed",
    );
    assert.equal(
      rows.has(`failed\0src/foundation/board-vocabulary.mjs`),
      false,
      "the declaring foundation module is never self-counted",
    );
  });

  it("owns DISK_STATUS in host-disk without widening candidates or counting host-disk-patrol (TP-0826)", () => {
    const values = candidateValues();
    assert.deepEqual(Object.values(DISK_STATUS), ["ok", "low", "unknown", "disabled"]);
    assert.ok(values.get("low")?.has("src/foundation/host-disk.mjs"), "host-disk owns DISK_STATUS.LOW");
    assert.equal(values.has("ok"), false, "ok stays foundation-only");
    assert.equal(values.has("disabled"), false, "disabled stays foundation-only");
    const { rows } = scan(ROOT);
    assert.equal(rows.has(`low\0src/foundation/host-disk.mjs`), false, "host-disk declaration is exempt");
    assert.equal(rows.has(`unknown\0src/foundation/host-disk.mjs`), false, "host-disk uses UNKNOWN_VALUE");
    assert.equal(rows.has(`unknown\0src/orchestrator/host-disk-patrol.mjs`), false, "host-disk-patrol uses DISK_ALERT_ACTION");
  });
});

describe("business-strings — a new vocabulary's source module is not self-counted", () => {
  it("does not count the foundation module that declares a new vocabulary", () => {
    // The declaration is the one source. A scan that counted it would make the model
    // unusable: every added vocabulary would fail on its own declaration.
    const root = makeRoot({
      files: {
        "src/foundation/board-vocabulary.mjs": `export const LANDING_TIERS = Object.freeze(["worker"]);\n`,
      },
    });
    assert.deepEqual(analyze(root).problems, []);
  });

  it("measures a new candidate's call site, and stops counting it once bound", () => {
    const spelled = makeRoot({
      files: { "src/orchestrator/lane.mjs": `const lane = "worker";\n` },
      baseline: { counts: [] },
    });
    const failed = analyze(spelled);
    assert.equal(failed.ok, false);
    assert.ok(failed.problems.some((problem) => problem.includes('"worker"') && problem.includes("src/orchestrator/lane.mjs")));

    writeFileSync(join(spelled, "src/orchestrator/lane.mjs"), `const lane = ROLE_LANE.WORKER;\n`);
    assert.equal(analyze(spelled).ok, true);
  });
});

describe("business-strings — what counts as a literal", () => {
  const file = "src/example.mjs";

  it("counts a plain string and a static template", () => {
    assert.deepEqual(literalsIn(file, `const a = "blocked";\nconst b = 'todo';\nconst c = \`done\`;\n`), [
      "blocked",
      "todo",
      "done",
    ]);
  });

  it("ignores comments — a JSDoc example is not a second source", () => {
    const text = `// "blocked" is a status\n/* 'todo' too */\nconst a = "done";\n`;
    assert.deepEqual(literalsIn(file, text), ["done"]);
  });

  it("skips a shebang line, so a block comment after it is still a comment", () => {
    // The shebang's `/` used to open a regex, which swallowed the `/**` opener and left the
    // comment body to be scanned as code — its backticked error code counted as a literal.
    const text = [
      "#!/usr/bin/env node",
      "/**",
      " * `CLI_USAGE` is prose here, not a second source.",
      " */",
      'const a = "done";',
      "",
    ].join("\n");
    assert.deepEqual(literalsIn("src/cli/index.mjs", text), ["done"]);
  });

  it("ignores a module specifier — a path is a location, not a business value", () => {
    assert.deepEqual(literalsIn(file, `import { STATUS } from "./status.mjs";\nimport "blocked";\n`), []);
  });

  it("ignores an object property key but keeps a ternary's values", () => {
    assert.deepEqual(literalsIn(file, `const m = { "blocked": 1, "todo": 2 };\n`), []);
    assert.deepEqual(literalsIn(file, `const s = cond ? "blocked" : "todo";\n`), ["blocked", "todo"]);
  });

  it("ignores a regex body", () => {
    assert.deepEqual(literalsIn(file, `const re = /"blocked"/;\nconst a = "done";\n`), ["done"]);
  });

  it("keeps the copy that is the object's value in a named translation file", () => {
    const copyFile = COPY_FILES[0];
    assert.deepEqual(literalsIn(copyFile, `{ "kind.epic": "epic" }\n`), []);
    // ...while a code literal in the same file is still a duplicate.
    assert.deepEqual(literalsIn(copyFile, `const kind = "epic";\n`), ["epic"]);
  });

  it("reads only the script block of a Vue single-file component", () => {
    const sfc = `<template><span data-kind="epic">epic</span></template>\n<script setup>\nconst kind = "epic";\n</script>\n<style>.x { content: "epic"; }</style>\n`;
    assert.deepEqual(literalsIn("web/src/components/Card.vue", sfc), ["epic"]);
    assert.equal(scriptText("web/src/components/Card.vue", sfc).includes("<template>"), false);
  });
});

describe("business-strings — the baseline, in both directions", () => {
  it("passes a tree whose duplicated literal is at its baseline", () => {
    const root = makeRoot({
      files: { "src/core/domain/task.mjs": `const s = "blocked";\n` },
      baseline: { counts: [{ value: "blocked", file: "src/core/domain/task.mjs", count: 1 }] },
    });
    const result = analyze(root);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
  });

  it("fails one extra duplicate, naming the file and the value", () => {
    const root = makeRoot({ files: { "src/core/domain/task.mjs": `const s = "blocked";\n` } });
    const result = analyze(root);
    assert.equal(result.ok, false);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /src\/core\/domain\/task\.mjs/);
    assert.match(result.problems[0], /"blocked"/);
    assert.match(result.problems[0], /baseline 0/);
  });

  it("does not count the source module itself", () => {
    // `enums.mjs` is where the value is declared; the declaration is the first source.
    const root = makeRoot({
      files: { "src/core/domain/enums.mjs": `export const STATUSES = Object.freeze(["blocked"]);\n` },
    });
    assert.equal(analyze(root).ok, true);
  });

  it("does not count the named browser mirror's declaration of the domain values", () => {
    const mirror = NAMED_MIRRORS[0];
    const root = makeRoot({ files: { [mirror.file]: `export const STATUSES = Object.freeze(["blocked"]);\n` } });
    const result = analyze(root);
    assert.deepEqual(result.problems, []);
  });

  it("reports a baseline entry that has shrunk as stale, not as a regression", () => {
    const root = makeRoot({
      files: { "src/a.mjs": `const s = "blocked";\n` },
      baseline: { counts: [{ value: "blocked", file: "src/a.mjs", count: 3 }] },
    });
    const result = analyze(root);
    assert.equal(result.ok, true);
    assert.equal(result.stale.length, 1);
  });

  it("fails a malformed baseline rather than treating it as empty", () => {
    const root = makeRoot({ files: { "src/a.mjs": `const s = "blocked";\n` }, baselineText: "{ not json" });
    const result = analyze(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((problem) => problem.includes(BASELINE_FILE)));
  });

  it("does not scan test descriptions — this file names the values on purpose", () => {
    const root = makeRoot({ files: { "test/example.test.mjs": `it("blocked", () => "todo");\n` } });
    assert.equal(analyze(root).ok, true);
  });
});

describe("business-strings — the observable failure path", () => {
  it("exits 1 naming the injected literal, then 0 once it is removed", () => {
    const root = makeRoot({
      files: { "src/core/domain/task.mjs": `const s = "blocked";\n` },
      baseline: { counts: [] },
    });
    const failed = run([], root);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /src\/core\/domain\/task\.mjs/);
    assert.match(failed.stderr, /"blocked"/);

    writeFileSync(join(root, "src/core/domain/task.mjs"), `const s = STATUS.BLOCKED;\n`);
    const passed = run([], root);
    assert.equal(passed.status, 0, passed.stderr);
  });

  it("refuses to raise the baseline without the explicit flag", () => {
    const root = makeRoot({
      files: { "src/a.mjs": `const s = "blocked";\n` },
      baseline: { counts: [] },
    });
    const refused = run(["--update"], root);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /--allow-increase/);

    const allowed = run(["--update", "--allow-increase"], root);
    assert.equal(allowed.status, 0, allowed.stderr);
    const written = JSON.parse(readFileSync(join(root, BASELINE_FILE), "utf8"));
    assert.deepEqual(written.counts, [{ value: "blocked", file: "src/a.mjs", count: 1 }]);
  });
});

describe("business-strings — the gate runs where it claims to", () => {
  it("is in npm run verify", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.match(pkg.scripts.verify, /scripts\/verify\/business-strings\.mjs/);
  });

  it("is in the pre-push static gates", () => {
    const hook = readFileSync(join(ROOT, ".githooks", "pre-push"), "utf8");
    assert.match(hook, /node scripts\/verify\/business-strings\.mjs/);
  });

  it("is in CI's static job", () => {
    const workflow = readFileSync(join(ROOT, ".github", "workflows", "check.yml"), "utf8");
    assert.match(workflow, /node scripts\/verify\/business-strings\.mjs/);
  });

  it("is named in the hooks README", () => {
    const readme = readFileSync(join(ROOT, ".githooks", "README.md"), "utf8");
    assert.match(readme, /business-strings\.mjs/);
  });
});

describe("business-strings — the rule document", () => {
  const doc = () => readFileSync(join(ROOT, "docs", "agents", "string-literals.md"), "utf8");

  it("names the four language-necessary exemption categories", () => {
    const text = doc().toLowerCase();
    for (const phrase of ["import specifier", "object property key", "sql text", "test description", "user-visible copy"]) {
      assert.ok(text.includes(phrase), `the rule doc must name "${phrase}"`);
    }
  });

  it("names the single browser mirror and the over-abstraction criterion", () => {
    const text = doc();
    assert.match(text, /web\/src\/lib\/board-enums\.js/);
    assert.match(text, /over-abstraction/i);
  });

  it("is reachable from CONTRIBUTING.md", () => {
    const contributing = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8");
    assert.match(contributing, /docs\/agents\/string-literals\.md/);
  });

  it("carries the vocabulary ownership map and the same-spelling do-not-bind list (TP-0522)", () => {
    const text = doc();
    assert.match(text, /## The ownership map/);
    assert.match(text, /## Same spelling, different meaning — the do-not-bind list/);
    // The distinctions the card requires the page to spell out, by name.
    for (const phrase of [
      "QUEUE_STATUS.FAILED",
      "LEDGER_STATUS.FAILED",
      "SESSION_STATUSES.FAILED",
      "HUMAN_KIND",
      "ACCEPTANCE_MODE.HUMAN",
      "LANDING_TIER.HUMAN",
      "DICTIONARY_KIND.ASSIGNEE",
      "UNKNOWN_VALUE",
      "BLOCKED_REASON.UNKNOWN",
      "EVIDENCE_KIND.PATH",
      "EVIDENCE_KIND.COMMAND",
      "ROLE_LANE.WORKER",
    ]) {
      assert.ok(text.includes(phrase), `the do-not-bind list must name "${phrase}"`);
    }
  });
});

describe("business-strings — the per-pair register (TP-0531)", () => {
  const rowsOf = () => {
    const text = readFileSync(join(ROOT, "docs", "agents", "string-literals.md"), "utf8");
    const section = /<!-- register:start -->([\s\S]*?)<!-- register:end -->/.exec(text);
    assert.ok(section !== null, "the rule doc carries the register between its markers");
    const lines = section[1].split("\n").filter((line) => line.startsWith("| `"));
    const rows = lines
      .map((line) => /^\| `([^`]+)` \| `([^`]+)` \| ([^|]*) \| ([^|]*) \|$/.exec(line))
      .filter((match) => match !== null)
      .map((match) => ({ value: match[1], file: match[2], meaning: match[3].trim(), decision: match[4].trim() }));
    assert.equal(rows.length, lines.length, "every register row is a four-cell (value, file, meaning, decision) row");
    return rows;
  };

  it("gives every committed baseline pair a per-(value, file) decision", () => {
    const baseline = JSON.parse(readFileSync(join(ROOT, BASELINE_FILE), "utf8"));
    const registered = new Set(rowsOf().map((row) => `${row.value}\0${row.file}`));
    const missing = baseline.counts
      .filter((row) => !registered.has(`${row.value}\0${row.file}`))
      .map((row) => `"${row.value}" @ ${row.file}`);
    assert.deepEqual(missing, [], "every baseline pair is bound or exempt — 'next round' is not a disposition");
  });

  it("states a meaning and one of the three decisions on every row", () => {
    const rows = rowsOf();
    assert.ok(rows.length >= 303, `the register covers the baseline (${rows.length} row(s))`);
    for (const row of rows) {
      assert.notEqual(row.meaning, "", `a row without a meaning: ${row.value} @ ${row.file}`);
      assert.match(
        row.decision,
        /^(?:bind `[^`]+`(?: .*)?|exempt — .+|bound in this card: .+)$/,
        `a row without a decision: ${row.value} @ ${row.file}`,
      );
    }
  });
});

describe("business-strings — the real tree", () => {
  it("is at or below its committed baseline, and prints the per-value totals", () => {
    const result = analyze(ROOT);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);

    const baseline = JSON.parse(readFileSync(join(ROOT, BASELINE_FILE), "utf8"));
    assert.match(baseline.generated, /^\d{4}-\d{2}-\d{2}$/, "the baseline records the round's date");
    assert.ok(baseline.counts.length > 0, "the baseline measures the tree it ships with");
    assert.ok(result.totals.get("blocked") > 0, "the scan reaches the real sources");
  });

  it("prints a per-value total on success", () => {
    const ok = run([]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^blocked\t\d+$/m, "the success output carries the per-value totals");
  });
});

describe("business-strings — TP-0513's swept orchestrator pairs stay swept", () => {
  // The shebang-lexer fix (TP-0511) exposed these 25 non-card-status pairs. Each now names a
  // foundation constant; a regression re-spelling the literal in the same file brings the pair
  // back and fails here, not only in the ceiling check.
  const swept = [
    ["src/orchestrator/board.mjs", "off"],
    ["src/orchestrator/board.mjs", "pending"],
    ["src/orchestrator/board.mjs", "review"],
    ["src/orchestrator/board.mjs", "task"],
    ["src/orchestrator/doctor.mjs", "failed"],
    ["src/orchestrator/passes.mjs", "change"],
    ["src/orchestrator/passes.mjs", "external"],
    ["src/orchestrator/passes.mjs", "note"],
    ["src/orchestrator/passes.mjs", "pending"],
    ["src/orchestrator/passes.mjs", "question"],
    ["src/orchestrator/passes.mjs", "resource"],
    ["src/orchestrator/passes.mjs", "unknown"],
    ["src/orchestrator/status.mjs", "external"],
    ["src/orchestrator/status.mjs", "partial"],
    ["src/orchestrator/status.mjs", "running"],
    ["src/orchestrator/subscribe.mjs", "import_completed"],
    ["src/orchestrator/subscribe.mjs", "relation_added"],
    ["src/orchestrator/subscribe.mjs", "relation_removed"],
    ["src/orchestrator/subscribe.mjs", "report_waived"],
    ["src/orchestrator/subscribe.mjs", "report_written"],
    ["src/orchestrator/subscribe.mjs", "task_created"],
    ["src/orchestrator/subscribe.mjs", "task_delivered"],
    ["src/orchestrator/subscribe.mjs", "task_moved"],
    ["src/orchestrator/subscribe.mjs", "task_reopened"],
    ["src/orchestrator/subscribe.mjs", "task_resumed"],
  ];

  it("reports no row for any of the 25 pairs", () => {
    const { rows } = scan(ROOT);
    const found = swept.filter(([file, value]) => rows.has(`${value}\0${file}`));
    assert.deepEqual(found, [], "a swept pair was re-spelled");
  });
});
