/**
 * The `meerkat-director` skill — the decision hub.
 *
 * The director is opened only for a content decision: a worker question, an unowned
 * card, an accepted card's required handoff, or an E1–E5 escalation. Its charter is
 * decisions only: `SKILL.md` plus its references, split into the shared core, one
 * file per decision, and the round method. The taskctl mechanics, the board's
 * scheduling, and the human console are other surfaces and must not be restated here.
 *
 * The second half of this file holds the board skill's own invariants (they used to
 * live beside the loop tests); a distributed skill's links must resolve where the
 * skill is installed, not where it was authored.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { readFrontmatterField } from "../../scripts/verify/lib/frontmatter.mjs";
import { acceptanceAllows } from "../../src/core/domain/acceptance-mode.mjs";
import {
  ALLOWED_TRANSITIONS,
  EPIC_ONLY_TRANSITIONS,
} from "../../src/core/domain/status.mjs";
import { STATUSES } from "../../src/core/domain/enums.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DIRECTOR_SKILL = join(ROOT, "skills", "director");
const DIRECTOR_SKILL_NAME = "director";

describe("director skill: single-file workflow charter", () => {
  it("carries only SKILL.md and no execution body or fragmented references", () => {
    assert.ok(existsSync(join(DIRECTOR_SKILL, "SKILL.md")), "the skill must keep its charter");
    assert.equal(existsSync(join(DIRECTOR_SKILL, "role.json")), false, "director is not a worker/reviewer role");
    for (const retired of ["references", "manifest.txt", "scripts", "templates", "src", "body"]) {
      assert.equal(
        existsSync(join(DIRECTOR_SKILL, retired)),
        false,
        `the director skill stays single-file and must not carry ${retired}`,
      );
    }
  });
});

describe("director skill: SKILL.md", () => {
  const text = readFileSync(join(DIRECTOR_SKILL, "SKILL.md"), "utf8");

  it("has frontmatter naming the skill with a real description", () => {
    assert.equal(readFrontmatterField(text, "name"), DIRECTOR_SKILL_NAME);
    const description = readFrontmatterField(text, "description");
    assert.ok(typeof description === "string" && description.length >= 20, "description must be substantial");
  });

  it("is command-only: the model may not invoke it by description", () => {
    assert.equal(readFrontmatterField(text, "disable-model-invocation"), "true");
  });

  it("takes no argument placeholder", () => {
    assert.equal(text.includes("$ARGUMENTS"), false);
  });

  it("names all decision types, the ladder, design principles and E1-E5 escalation", () => {
    assert.match(text, /\bIntake\b/);
    assert.match(text, /\bRoute\b/);
    assert.match(text, /\bQuestion\b/);
    assert.match(text, /\bTriage\b/);
    assert.match(text, /\bReplan\b/);
    assert.match(text, /\bCheckpoint\b/);
    assert.match(text, /worker\s+→\s+director\s+→\s+human/);
    assert.match(text, /six design principles/i);
    assert.match(text, /E1–E5/);
  });

  it("stays workflow-only without scheduler internals, taskctl commands or install prose", () => {
    assert.doesNotMatch(text, /\btaskctl\b/i);
    assert.doesNotMatch(text, /install\.sh|--supervisor=/);
    assert.match(text, /Read-only decision lane/i);
    assert.match(text, /never claim work cards/i);
  });

  it("states the protocol: the decision turn decides, and the work itself is a violation", () => {
    // TP-0594 — "the lane never implements" was a habit; the protocol clause is
    // the charter: decisions only, doing the work is the named violation, and
    // the guardrail (the lane's board surface refusing a work verb) is stated
    // beside it.
    assert.match(text, /## The protocol/);
    assert.match(text, /the work itself stays a\s+card's claim/);
    assert.match(text, /breaks the protocol/);
    assert.match(text, /decision whitelist/);
    assert.match(text, /a work verb comes back refused/);
    assert.match(text, /the card is the delegation/);
  });

  it("calls the meerkat-cli board skill without embedding raw CLI syntax", () => {
    assert.match(
      text,
      /Call the `meerkat-cli` board skill/,
      "uses the canonical runtime-neutral board skill call",
    );
    assert.doesNotMatch(text, /\btaskctl\b/i);
  });

  it("wires the project decision-policy hook, the facts-first unsure test, ADR 0038 E3 and reserved actions", () => {
    assert.match(text, /docs\/agents\/decision-policy\.md/, "reads the project refinement hook");
    assert.match(text, /item by item/i, "project overrides apply item by item");
    assert.match(text, /decider:\s*human/i);
    assert.match(text, /decider:\s*director/i);
    assert.match(text, /Record which source decided/i, "records default vs project policy");
    assert.match(
      text,
      /two or more answers stay defensible/i,
      "unsure requires checking facts first until >=2 answers stay defensible",
    );
    assert.match(
      text,
      /E3[\s\S]{0,140}(?:stays with the director|no default human backstop)/i,
      "ADR 0038: E3 has no default human backstop unless project policy sets decider: human",
    );
    assert.match(text, /destructive or irreversible/i, "destructive actions stay human-executed");
    assert.match(text, /release\/deploy/i, "release/deploy stays human-executed");
  });

  it("preserves deliverable-not-layer splitting (TP-0002), acceptance_mode defaults and todo status rule", () => {
    assert.match(text, /land\s+on\s+the\s+base\s+branch\s+alone/i);
    assert.match(text, /leave\s+the\s+tree\s+coherent/i);
    assert.match(text, /core,\s*CLI,\s*web,\s*docs\s+and\s+fixtures/i);
    assert.match(text, /never split[\s\S]{0,60}technical layer|not separate cards by technical layer/i);
    assert.match(text, /already delivered[\s\S]{0,80}new container/i);
    assert.match(text, /planning or design[\s\S]{0,120}`off`/i);
    assert.match(text, /`auto`/);
    assert.match(text, /docs\/agents\/create-card\.md/);
    assert.match(text, /`human`[\s\S]{0,120}never inferred/i);
    assert.match(text, /default(?:s)? to `todo`/i);
  });

  it("preserves intake evolution draft detection and confirm_request freeze flow (ADR 0027)", () => {
    assert.match(text, /every run/i);
    assert.match(text, /no bugs/i);
    assert.match(text, /production-ready/i);
    assert.match(text, /continuously improve/i);
    assert.match(text, /永远/);
    assert.match(text, /`backlog`\s+`?evolution`?\s+draft/i);
    assert.match(text, /verbatim/i);
    assert.match(text, /confirm_request/);
    assert.match(text, /evaluation method/i);
  });

  it("preserves triage meta.fixes deduplication and evolution replan boundaries (ADR 0036/0037)", () => {
    assert.match(text, /meta\.fixes/, "reuses already-filed defect follow-up cards at triage");
    assert.match(text, /handoff_consumed_round/);
    assert.match(text, /handoff_declined_round/);
    assert.match(text, /1\.\.3[\s\S]{0,80}criteri/i, "ADR 0037 bounded criterion append");
    assert.match(text, /three\s+one-shot[\s\S]{0,80}lens/i, "ADR 0036 bounded divergence lenses");
    assert.match(text, /no-progress/i, "escalates when no new plan can pass the no-progress guard");
  });
});

describe("board skill: the description covers indirect card operations", () => {
  const text = readFileSync(join(ROOT, "skills", "meerkat-cli", "SKILL.md"), "utf8");

  it("triggers on the briefing and delivery language the loop and roles use", () => {
    // A loop handoff or a role workflow rarely says "claim a card"; it says "read the
    // brief", "re-export card.md" or "deliver the card". The description is the only
    // trigger surface, so it must cover those phrasings, not just the direct commands.
    const description = readFrontmatterField(text, "description");
    assert.ok(typeof description === "string" && description.length > 0, "description exists");
    for (const anchor of [
      // The *format* is what a reader needs to recognise, not a filename:
      // `card.md` is the loop's location, and `export md --out` may name
      // anything. Accept any of the ways the description can say it.
      /card\.md|card file|export md/i,
      /re-export/i,
      /brief/i,
      /deliver/i,
      /heartbeat/i,
      /acceptance/i,
      /taskctl/i,
      /meerkat-director|handoff|role/i,
    ]) {
      assert.match(description, anchor, `the description must cover ${anchor}`);
    }
  });
});

describe("board skill: references resolve where the skill is installed", () => {
  const skillDir = join(ROOT, "skills/meerkat-cli");
  const references = readdirSync(join(skillDir, "references"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `references/${name}`);
  // The lifecycle pages are a second level; scanning it keeps the moved review page's own
  // links checked. Do not widen this to every deep directory: `cli/` and `scenarios/` carry
  // `../../` links by design, and this test forbids them.
  const lifecycle = readdirSync(join(skillDir, "references/lifecycle"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `references/lifecycle/${name}`);
  const files = ["SKILL.md", ...references, ...lifecycle];
  const read = (rel) => readFileSync(join(skillDir, rel), "utf8");

  it("has no link that climbs out of the skill into the repository root", () => {
    // `../../../docs/…` resolves in this checkout and dangles everywhere the skill is
    // actually installed — the plugin bundles carry `skills/<name>/` and nothing above it.
    // A distributed skill links out by absolute URL or not at all.
    for (const file of files) {
      const text = read(file);
      const climbing = [...text.matchAll(/\]\((\.\.\/[^)]*)\)/g)]
        .map((match) => match[1])
        .filter((target) => target.startsWith("../.."));
      assert.deepEqual(climbing, [], `${file}: links must not climb out of the skill`);
    }
  });

  it("has a real target for every relative link", () => {
    for (const file of files) {
      const text = read(file);
      const targets = [...text.matchAll(/\]\(([^)]+)\)/g)]
        .map((match) => match[1])
        .filter((target) => !/^(https?:|mailto:|#)/.test(target))
        .map((target) => target.split("#")[0])
        .filter((target) => target !== "");
      for (const target of targets) {
        assert.ok(
          existsSync(join(dirname(join(skillDir, file)), target)),
          `${file}: ${target} does not resolve`,
        );
      }
    }
  });

  it("resolves every #fragment against the target file's headings", () => {
    // GitHub's slug rules, as far as these pages use them: strip backticks and stars, keep
    // letters, digits, spaces, underscores and hyphens, then turn each space into a hyphen.
    // A punctuation run leaves the double hyphen that `policy × scope` produces.
    const slug = (heading) =>
      heading
        .trim()
        .toLowerCase()
        .replace(/[`*]/g, "")
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/ /g, "-");

    const headings = (text) => {
      const slugs = new Map();
      let fence = null;
      for (const line of text.split("\n")) {
        const marker = /^\s*(```|~~~)/.exec(line);
        if (marker !== null) {
          fence = fence === null ? marker[1] : fence === marker[1] ? null : fence;
          continue;
        }
        if (fence !== null) continue;
        const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
        if (heading === null) continue;
        const base = slug(heading[1]);
        const seen = slugs.get(base) ?? 0;
        slugs.set(base, seen + 1);
        if (seen > 0) slugs.set(`${base}-${seen}`, 1);
      }
      return slugs;
    };

    const cache = new Map();
    const slugsFor = (path) => {
      if (!cache.has(path)) cache.set(path, headings(readFileSync(path, "utf8")));
      return cache.get(path);
    };

    for (const file of files) {
      for (const match of read(file).matchAll(/\]\(([^)]+)\)/g)) {
        const target = match[1];
        if (/^(https?:|mailto:)/.test(target) || !target.includes("#")) continue;
        const [pathPart, fragment] = target.split("#");
        if (fragment === "") continue;
        const targetFile =
          pathPart === "" ? join(skillDir, file) : join(dirname(join(skillDir, file)), pathPart);
        assert.ok(existsSync(targetFile), `${file}: ${target} does not resolve`);
        assert.ok(slugsFor(targetFile).has(fragment), `${file}: ${target} is not a heading anchor`);
      }
    }
  });

  it("points the decision ownership it describes at the director skill", () => {
    const text = read("SKILL.md");
    assert.match(text, /\bdirector\b/);
    assert.equal(text.includes("scripts/supervisor.mjs]("), false, "no relative link to the executor");
  });

  it("teaches the review protocol in the main prompt, not only in a reference", () => {
    const text = read("SKILL.md");
    assert.match(text, /review_of_id/, "the structural review marker is named");
    assert.match(text, /VERDICT/, "the verdict line is named");
    assert.match(text, /flow B/i, "the flow vocabulary is present");
    assert.match(
      text,
      /references\/lifecycle\/review\.md/,
      "the main prompt links the full protocol",
    );
  });
});

describe("board skill: the status whitelist matches the domain", () => {
  const file = "references/lifecycle/transitions.md";

  function block(text, file) {
    const begin = text.indexOf("<!-- status-whitelist:begin -->");
    const end = text.indexOf("<!-- status-whitelist:end -->");
    assert.ok(begin >= 0 && end > begin, `${file}: missing status-whitelist markers`);
    return text.slice(begin, end);
  }

  function parse(raw, file) {
    const table = {};
    const epic = [];
    for (const line of raw.split("\n")) {
      if (!line.includes("→")) continue;
      const arrow = line.indexOf("→");
      const from = line
        .slice(0, arrow)
        .replace(/`/g, "")
        .trim()
        .split(/\s+/)[0];
      let right = line.slice(arrow + 1);
      const epicMatch = right.match(/\(an epic also →\s*([^)]+)\)/);
      if (epicMatch !== null) {
        epic.push([from, epicMatch[1].replace(/`/g, "").trim()]);
        right = right.replace(epicMatch[0], "");
      }
      if (/\(terminal\)/.test(right)) {
        table[from] = [];
        continue;
      }
      table[from] = right
        .split(",")
        .map((target) => target.replace(/`/g, "").trim())
        .filter((target) => target !== "");
    }
    assert.ok(Object.keys(table).length > 0, `${file}: no rows parsed`);
    return { table, epic };
  }

  it("has one home and re-encodes ALLOWED_TRANSITIONS with the epic overlay", () => {
    const skill = readFileSync(join(ROOT, "skills/meerkat-cli/SKILL.md"), "utf8");
    assert.equal(
      skill.includes("<!-- status-whitelist:begin -->"),
      false,
      "the whitelist has exactly one home (lifecycle/transitions.md §2)",
    );
    assert.match(skill, /lifecycle\/transitions\.md#2-the-whitelist/);

    const raw = block(readFileSync(join(ROOT, "skills/meerkat-cli", file), "utf8"), file);
    const { table, epic } = parse(raw, file);
    for (const status of STATUSES) {
      assert.deepEqual(
        [...table[status]].sort(),
        [...ALLOWED_TRANSITIONS[status]].sort(),
        `${status} row`,
      );
    }
    assert.deepEqual(table.done, ["todo"]);
    assert.deepEqual(table.canceled, ["todo"]);
    assert.equal(epic.length, 1, "exactly one epic-only overlay");
    const [from, to] = epic[0];
    assert.ok(EPIC_ONLY_TRANSITIONS[from]?.includes(to), `epic overlay ${from} → ${to}`);
  });
});

describe("board skill: the acceptance matrix has one home", () => {
  const BEGIN = "<!-- acceptance-matrix:begin -->";
  const END = "<!-- acceptance-matrix:end -->";
  const copies = [
    ["lifecycle/acceptance.md", join(ROOT, "skills/meerkat-cli/references/lifecycle/acceptance.md")],
    ["lifecycle/review.md", join(ROOT, "skills/meerkat-cli/references/lifecycle/review.md")],
    ["docs/acceptance.md", join(ROOT, "docs/acceptance.md")],
  ];

  /** The raw block between the markers, asserting the markers appear exactly once. */
  function marked(path) {
    const text = readFileSync(path, "utf8");
    const begin = text.indexOf(BEGIN);
    const end = text.indexOf(END);
    assert.ok(begin >= 0 && end > begin, `${path}: missing acceptance-matrix markers`);
    assert.equal(text.indexOf(BEGIN, begin + 1), -1, `${path}: more than one begin marker`);
    return text.slice(begin + BEGIN.length, end);
  }

  const cells = (line) =>
    line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());

  it("keeps every copy byte-identical after whitespace normalisation", () => {
    const blocks = copies.map(([, path]) => marked(path));
    for (let i = 1; i < blocks.length; i += 1) {
      assert.equal(
        blocks[i].replace(/\s+/g, " ").trim(),
        blocks[0].replace(/\s+/g, " ").trim(),
        `${copies[i][0]} and ${copies[0][0]} must agree`,
      );
    }
  });

  it("leaves the director skill a charter, not another copy", () => {
    const loopSkill = readFileSync(join(DIRECTOR_SKILL, "SKILL.md"), "utf8");
    assert.equal(loopSkill.includes(BEGIN), false, "the loop restates no matrix");
    assert.match(loopSkill, /execution, scheduling and\s+acceptance stay with the roles/i);
  });

  it("states the two defaults: planning/design off, every other card auto", () => {
    const text = readFileSync(copies[0][1], "utf8");
    assert.match(text, /planning or design card[\s\S]{0,200}`off`/, "a planning/design card is off");
    assert.match(text, /[Ee]very other card is `auto`/, "the rest is auto");
    assert.match(text, /`human` is never an agent's inference/, "human is a declared word");
  });

  it("re-encodes the board's acceptance modes", () => {
    const raw = marked(copies[0][1]);
    const rows = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("|") && !/^\|[\s:|-]+\|$/.test(line))
      .map(cells);
    assert.equal(rows.length, 5, "one header plus four modes");

    const data = rows.slice(1);
    const modes = data.map((row) => row[0].replace(/`/g, "").trim());
    assert.deepEqual(modes, ["off", "auto", "human", "a review card"]);

    // Each mode row's `done` cell is read against the domain's own predicate.
    // The two questions the matrix answers are "may a person?" and "may an agent
    // that is not the reviewer?" — the kind is no longer an allow-list.
    const cellAllows = (cell) => cell.replace(/`/g, "").toLowerCase();
    const admitsAnAgent = (cell) =>
      cell.includes("deliverer") || cell.includes("any actor kind") || cell.includes("anyone but the reviewer");
    for (const [index, mode] of ["off", "auto", "human"].entries()) {
      const cell = cellAllows(data[index][2]);
      assert.equal(cell.includes("human"), acceptanceAllows("human", mode), `${mode} × human`);
      assert.equal(
        admitsAnAgent(cell),
        acceptanceAllows("claude", mode, { actorId: "w1", verdictAuthorId: "r1" }),
        `${mode} × another agent`,
      );
    }

    const review = cellAllows(data[3][2]);
    assert.ok(review.includes("human") && review.includes("never"), "the verdict's author never closes it");
    assert.equal(
      acceptanceAllows("claude", "off", { reviewCard: true, actorId: "r1", verdictAuthorId: "r1" }),
      false,
      "never the reviewer",
    );
    assert.equal(
      acceptanceAllows("claude", "off", { reviewCard: true, actorId: "w1", verdictAuthorId: "r1" }),
      true,
      "another agent closes it after the verdict",
    );
  });
});

describe("board skill: the acceptance list rule", () => {
  const text = readFileSync(join(ROOT, "skills/meerkat-cli/SKILL.md"), "utf8");

  it("reads the card as JSON and derives only when the list is empty", () => {
    assert.match(text, /issue get <ref> --json/);
    assert.match(text, /acceptance_derived=yes/);
    assert.match(text, /1[–-]6/);
    assert.match(text, /frozen/);
    assert.match(text, /never replace or remove/i);
  });

  it("says an epic's acceptance is its children", () => {
    const epic = readFileSync(
      join(ROOT, "skills/meerkat-cli/references/lifecycle/epic-splitting.md"),
      "utf8",
    );
    assert.match(epic, /epic[^\n]*child/i);
    assert.match(epic, /rollup/);
  });
});

describe("board skill: the language of a card", () => {
  const text = readFileSync(join(ROOT, "skills/meerkat-cli/SKILL.md"), "utf8");
  const section = text.slice(
    text.indexOf("## The language of a card"),
    text.indexOf("## Claim one card"),
  );

  it("follows the card's own body for card-surface text, not the conversation", () => {
    // A card is one trail of text. A Chinese card takes a Chinese report even when the
    // session is English; an English card takes an English comment even when the human
    // typed Chinese. The conversation only sets the language of a card being created.
    assert.ok(section.length > 0, "the skill has a language section before the write workflow");
    assert.match(section, /card'?s own (body|text)/i);
    assert.match(section, /not the default|never the default/i);
    assert.match(section, /not\s+the\s+authority/i);
    for (const surface of ["comment", "question", "report", "leftovers", "acceptance"]) {
      assert.match(section, new RegExp(surface, "i"), `the rule covers the ${surface}`);
    }
  });

  it("lets the first writer set the language of a card with no body yet", () => {
    // A new card has nothing to inherit, so the create needs a fallback chain; otherwise
    // the "no body" case silently becomes the English default again.
    assert.match(section, /creating|no body yet|first writer/i);
    assert.match(section, /the human/i);
    assert.match(section, /conversation/i);
    assert.match(section, /README|CLAUDE\.md|GLOSSARY/);
  });

  it("keeps the matching keys and the protocol literals verbatim", () => {
    // Acceptance coverage is matched by normalised text, so a translated item does not
    // match its baseline and the delivery is refused.
    assert.match(section, /matching key|matched[^.\n]*text/i);
    assert.match(section, /character for character|verbatim/i);
    assert.match(section, /VERDICT: APPROVE/);
    assert.match(section, /identifiers|command lines/i);
  });

  it("asks for plain words on the surfaces a person reads", () => {
    // Board shorthand in a comment is unreadable to the human who must act on it —
    // most of all a question, whose answer is the only way forward. The literal
    // escape hatch above still stands; this rule governs the words around it.
    assert.match(section, /write it plainly/i);
    assert.match(section, /everyday words/i);
    assert.match(section, /board\s+shorthand/i);
    assert.match(section, /claim, heartbeat, round/i);
    assert.match(section, /question especially/i);
  });

  it("keeps the fallback, the never-translated class and the frozen-text rule", () => {
    // TP-0410 round 2: compressing this section dropped three operative rules the card
    // freezes as not-reduced — the no-signal fallback, `field names` in the never-translated
    // list, and "another author's or frozen text stays as it is" — and narrowed the
    // shorthand examples. They are cheap to state and costly to lose.
    assert.match(section, /English only with no signal/i);
    assert.match(section, /never translated[\s\S]{0,160}field names/i);
    assert.match(section, /another author's or frozen text stays as it is/i);
    assert.match(section, /claim, heartbeat, round, baseline, gate, rollup, waiver/i);
  });

  it("carries the plain-words rule into the rework comment the board writes", () => {
    // A REJECT's findings after the verdict line are copied into the rework comment
    // word for word, so the reviewer — not the board — chooses the words the next
    // worker reads.
    const review = readFileSync(
      join(ROOT, "skills/meerkat-cli/references/lifecycle/review.md"),
      "utf8",
    );
    assert.match(review, /plain words/i);
    assert.match(review, /word for word/i);
  });
});

describe("board skill: the container decision", () => {
  const manual = readFileSync(
    join(ROOT, "skills/meerkat-cli/references/scenarios/create.md"),
    "utf8",
  );
  const lifecycle = readFileSync(
    join(ROOT, "skills/meerkat-cli/references/lifecycle/containers.md"),
    "utf8",
  );

  it("does not promote a card that already delivered", () => {
    assert.match(manual, /current-round report/i);
    assert.match(manual, /do \*\*not\*\* promote/i);
    assert.match(lifecycle, /terminal container never rolls up/i);
  });

  it("takes rollup evidence from the children only", () => {
    assert.match(lifecycle, /children's, not the container's/i);
    assert.match(lifecycle, /delivery report/i);
  });

  it("leaves the board-enforced container codes to the refusal", () => {
    assert.doesNotMatch(manual, /CHILDREN_OPEN/);
    assert.doesNotMatch(manual, /ROLLUP_REQUIRED|ROLLUP_STALE/);
    assert.match(manual, /lifecycle\/containers\.md#6-containers/);
  });

  it("names the shape limits where the card schema defines them", () => {
    const schema = readFileSync(
      join(ROOT, "skills/meerkat-cli/references/schema/records.md"),
      "utf8",
    );
    assert.match(schema, /\*\*32\*\*\s+children/);
    assert.match(schema, /\*\*8\*\*\s+deep/);
  });

  it("sizes a child by what can land alone, not by layer", () => {
    // TP-0002 cut "enforce a 1-4 character prefix on every create path" into core,
    // CLI, web, docs and a fixture sweep. Three children could not land alone and
    // a sixth card existed only to pay the split's debt. The rule names the test.
    assert.match(manual, /land on the base branch alone/i);
    assert.match(manual, /leave the tree coherent/i);
    assert.match(manual, /1-4 character project prefix/i);
    assert.match(manual, /core, CLI, web, docs and fixtures/);
    assert.match(manual, /not a technical layer/i);
    assert.match(lifecycle, /not schema-enforced/i);
    assert.match(lifecycle, /scenarios\/create\.md#a-child-is-a-deliverable-not-a-layer/);
  });
});
