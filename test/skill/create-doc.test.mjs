/**
 * Creating a card, as the installed skill states it.
 *
 * A create is the moment two things are decided and neither used to be written down:
 *
 *   1. the card is **queued by the create itself** — `issue create` defaults to
 *      `todo`, the only claimable status, so there is no release step and nothing
 *      to poll. Without this the skill leaves a model asking whether to start.
 *   2. a plan that already exists is an **attachment**, not description prose —
 *      `issue create` carries no `--file`, so `attachment add` is the second call.
 *      The brief lists attachments; a pasted plan reaches the worker as neither.
 *
 * The page is the decision manual, so the test pins decisions rather than
 * sentences: the section exists before the claim workflow, it names the queue and
 * the second call, and it sends the human one line back. Command facts stay in
 * `references/cli.md`, which has to say the same second-call thing.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { readFrontmatterField } from "../../scripts/verify/lib/frontmatter.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL = readFileSync(join(ROOT, "skills/meerkat-cli/SKILL.md"), "utf8");
const CLI = readFileSync(join(ROOT, "skills/meerkat-cli/references/cli/files.md"), "utf8");

/** The minimal description template, in the reading order the create page teaches. */
const TEMPLATE = ["## 目标", "## 背景", "## 范围", "## 约束", "## 验收"];

/**
 * The text of one `##` section, up to the next `##` heading outside a fence.
 * The fence is skipped so a template's own `## 背景` lines stay inside the section
 * that shows them instead of ending it.
 */
function section(text, heading) {
  const start = text.indexOf(`## ${heading}`);
  assert.notEqual(start, -1, `the skill has no "## ${heading}" section`);
  const lines = text.slice(start).split("\n");
  let fence = null;
  for (let index = 1; index < lines.length; index += 1) {
    const marker = /^\s*(```|~~~)/.exec(lines[index]);
    if (marker !== null) {
      fence = fence === null ? marker[1] : fence === marker[1] ? null : fence;
      continue;
    }
    if (fence === null && lines[index].startsWith("## ")) {
      return lines.slice(0, index).join("\n");
    }
  }
  return text.slice(start);
}

describe("board skill: creating a card", () => {
  const create = readFileSync(
    join(ROOT, "skills/meerkat-cli/references/scenarios/create.md"),
    "utf8",
  );
  const splitting = readFileSync(
    join(ROOT, "skills/meerkat-cli/references/lifecycle/epic-splitting.md"),
    "utf8",
  );

  it("keeps the section ahead of the claim workflow", () => {
    assert.ok(
      SKILL.indexOf("## Creating a card") < SKILL.indexOf("## Claim one card"),
      "creation is read before claiming — the order a reader works in",
    );
  });

  it("resolves the kind before acceptance and does not let the noun decide it", () => {
    const kind = create.indexOf("## Resolve the kind");
    assert.ok(kind !== -1, "the kind decision has its own step");
    assert.ok(kind < create.indexOf("## Resolve the acceptance mode"), "kind precedes acceptance");
    assert.ok(kind < create.indexOf("## The create"), "kind precedes the create call");
    assert.match(create, /before you write acceptance items/i, "acceptance follows the kind");
    assert.match(create, /every run or every input/i, "the universal-signal test is named");
    assert.match(create, /永远/, "the signal is shown in the language people use");
    assert.match(create, /create-only/i, "the kind is irreversible");
    assert.match(create, /one question, not the default/i, "ambiguity is a question, not a default");
    assert.match(create, /asking is not amending/i, "asking does not take the person's decision");
    assert.match(create, /omitting `--kind` stores `task`/i, "the mechanical default is named");
    assert.match(create, /--kind task --assignee <role>/, "the route example names the kind");
    assert.match(create, /bug-free/i, "the bug-free outcome is an example");
    assert.match(create, /production-releasable|production-ready/i, "release readiness is an example");
    assert.match(create, /continuously improve/i, "continuous improvement is an example");
    assert.match(create, /没有 bug|持续优化|发布生产/, "the example is shown in the language people use");
  });

  it("sends a create for a project this machine does not carry through intake", () => {
    // The remote-project branch: a local `issue create` would put a card on the
    // board that no supervisor here can work, so the create is submitted as an
    // intake request and the board routes it by project id to the supervisor
    // that carries the project.
    const heading = "## When the target project is not local";
    const body = section(create, heading.slice(3));
    assert.ok(
      create.indexOf(heading) < create.indexOf("## Resolve the kind"),
      "the remote/target check is made before the local create's decisions",
    );
    for (const phrase of [
      "taskctl project dir <id> --json",
      "PROJECT_DIR_UNMAPPED",
      "`dir: null`",
      "does not exist",
      "taskctl intake create",
      "POST /api/v1/intake",
      "project_id",
      "idem",
      "intake_requested",
      "projects.json",
      "supervisor",
      "issue create",
      "failed",
      "taskctl intake get",
    ]) {
      assert.ok(body.includes(phrase), `the branch names ${phrase}`);
    }
    assert.match(body, /do\s+not\s+call\s+`issue create`/i);
    assert.match(body, /consumed/, "the success terminal state is named");
  });

  it("tests the goal against the criteria once, at the freeze", () => {
    // The criterion list is the only definition of "done" an evolution has. A list
    // that leaves a goal-implied property unmeasured makes the card reach `done`
    // early; the test is the creator's job, at the freeze, and the person confirms.
    const heading = "## Test the goal against the criteria";
    const body = section(create, heading.slice(3));
    assert.ok(
      create.indexOf(heading) < create.indexOf("## The create"),
      "the goal test sits between the kind decision and the create call",
    );
    assert.match(body, /goal/i, "the goal is the input");
    assert.match(body, /criterion/i, "each promise maps to a criterion");
    assert.match(body, /evaluation method/i, "a criterion carries how it is judged");
    assert.match(body, /command:/i, "the command form is named");
    assert.match(body, /person confirms/i, "the person freezes the proposal");
    assert.match(body, /once/, "the red team runs at the freeze, not every round");
  });

  it("states the epic creation and child-splitting principles", () => {
    assert.match(create, /## When the work is an epic/);
    assert.match(create, /## A child is a deliverable, not a layer/);
    assert.match(create, /sum of the work/i, "the title is the sum, not one deliverable");
    assert.match(create, /listed now|listable now/i, "the deliverables are known before work starts");
    assert.match(create, /never claimable/i, "the container holds no claim");
    assert.match(create, /base branch alone/i, "the first splitting question");
    assert.match(create, /tree coherent|tree stays coherent/i, "the landing leaves the tree coherent");
    assert.match(create, /outcome visible|visible result/i, "the child is a visible outcome");
    assert.match(create, /cleanup card/i, "no child owes a cleanup card");
    assert.match(create, /layers of one change/i, "the layers are scope, not children");
    assert.match(create, /role handoff/i, "a role handoff is not a technical layer");
    assert.match(create, /blocks. edge|blocks. edges/i, "dependencies are blocks edges");
  });

  it("names both container kinds as never claimable", () => {
    const transitions = readFileSync(
      join(ROOT, "skills/meerkat-cli/references/lifecycle/transitions.md"),
      "utf8",
    );
    assert.match(transitions, /`epic` and `evolution` are never claimable/);
  });

  it("says the create itself queues the card in todo", () => {
    assert.match(create, /issue create/);
    assert.match(create, /`todo`/, "the default status is named");
    assert.match(create, /queue/i, "the queue is what the card lands in");
    assert.match(create, /backlog/, "the one deliberate exception is named");
  });

  it("routes a team card at creation instead of leaving it unowned", () => {
    // The root of the loop defect: `issue create` is the handoff, but the canonical
    // examples left the assignee off, so every card landed in the public pool and no
    // role workflow could ever load. The create must read the role skill whose shapes
    // fit the work and name the one accountable role in the same call.
    assert.match(create, /role skill/i, "the role skill is the routing source at the create");
    assert.match(create, /SKILL\.md/, "the role workflow it is read from is named");
    assert.match(create, /--assignee <role>/, "the create carries the accountable role");
    // TP-0441/ADR 0041 — the kind is a snapshot the CLI derives from the role
    // catalog. A page that still teaches an explicit `agent` would override that
    // derivation and write the category where the platform is known.
    assert.doesNotMatch(create, /--assignee-kind agent/, "the explicit category is not the rule any more");
    assert.match(create, /installed on exactly one/, "the derivation rule is named");
    assert.match(create, /unowned|not a handoff/i, "an unassigned team card is named as unowned");
    assert.match(create, /no role installed/i, "the no-team case is stated");
    assert.match(create, /invent|do not guess|private role name/i, "no role is invented without a guide");
  });

  it("discovers the project's card-creation guidance before choosing the word", () => {
    assert.match(create, /docs\/agents\/create-card\.md/, "the project document is named");
    assert.match(create, /taskctl project dir <id> --json/, "the working directory is resolved first");
    assert.match(create, /explicit instruction from the human\s+wins/i, "the human's word outranks the document");
    assert.match(create, /fallback when the mode is omitted/, "the unresolved card falls back to auto");
    assert.match(create, /never invent a project default/i, "the document is not a board default");
  });

  it("defaults planning and design cards to off and every other card to auto", () => {
    // Two defaults, one exception: a product planning or design deliverable is not
    // worth a second review, so it closes without one; the rest is reviewed.
    assert.match(create, /planning or design card[^.]{0,200}`off`/, "a planning/design card is off");
    assert.match(create, /[Ee]very other card is `auto`/, "the rest is auto");
    assert.match(create, /`human` is never your own inference/, "human is declared, never inferred");
    assert.match(create, /Product acceptance[^.]{0,80}verification/i, "acceptance is verification, not design");
  });

  it("requires no classification meta and points at the project graph", () => {
    // The generic layer must not carry the research vocabulary: a project's
    // multi-role shape lives in its `docs/agents/epic-graphs.md`, and the board
    // skill owns only the mechanics.
    assert.doesNotMatch(create, /## Set the stage marker/, "the stage-marker section is gone");
    assert.doesNotMatch(create, /design_stage|product_change/, "no classification meta at the create");
    assert.doesNotMatch(create, /unclassified/i, "a card with no meta is not a defect");
    assert.match(create, /docs\/agents\/epic-graphs\.md/, "the project graph is the content source");
    assert.match(
      create,
      /lifecycle\/epic-splitting\.md/,
      "the mechanics have one deep source",
    );
    const doc = readFileSync(join(ROOT, "docs/agents/create-card.md"), "utf8");
    assert.doesNotMatch(doc, /## When this project uses an epic/, "the epic section moved out");
    assert.doesNotMatch(doc, /epic-splitting boundary|epic patterns/i);
  });

  it("files a defect follow-up in todo with the source reference", () => {
    // `backlog` is a deliberate hold, never a create's default: a follow-up whose
    // filer was not told to hold it lands in `todo` like every other card.
    const body = section(create, "File a defect follow-up");
    assert.ok(
      create.indexOf("## File a defect follow-up") < create.indexOf("<!-- read-next:begin -->"),
      "the recipe precedes read-next",
    );
    for (const phrase of [
      "--label bug",
      "--meta fixes=<source>",
      '--acceptance "<repro>"',
      "--idem",
      "kind=defect",
      "lands in `todo`",
      "human asked for the follow-up to be held back",
    ]) {
      assert.ok(body.includes(phrase), `the recipe names ${phrase}`);
    }
    assert.ok(
      !/--status backlog --label/.test(body),
      "the create command does not hold the follow-up in backlog",
    );
    assert.doesNotMatch(
      body,
      /--parent|--as-human/,
      "the follow-up is neither a child nor a human-filed card",
    );
  });

  it("ships this project's card-creation guidance", () => {
    const doc = readFileSync(join(ROOT, "docs/agents/create-card.md"), "utf8");
    for (const word of ["off", "auto", "human"]) {
      assert.match(doc, new RegExp("`" + word + "`"), `the document names ${word}`);
    }
  });

  it("writes the description as Markdown and carries the minimal template", () => {
    // A description is rendered Markdown in the drawer and the CLI keeps any
    // string; without a written rule a create lands as one wall of plain text.
    // The rule names the required shape and the template every create copies.
    const body = section(create, "Write the description as Markdown");
    assert.match(body, /Markdown/, "the description's format is stated");
    assert.match(body, /`##` heading/, "at least one heading is required");
    assert.match(body, /list|table|code block/i, "a block form accompanies the heading");
    assert.match(body, /fenced code/i, "commands, paths and logs are fenced");
    assert.match(body, /```md/, "the template is a fenced block, not page headings");
    assert.match(body, /never HTML|no HTML/i, "HTML is refused by the contract");
    assert.match(body, /plain text/i, "the plain-text wall is named");
    // The template's order is the reading order of a decision: what, why, where
    // it stops, what bounds it, how it is proven.
    let cursor = -1;
    for (const anchor of TEMPLATE) {
      const at = body.indexOf(anchor, cursor + 1);
      assert.ok(at > cursor, `the template carries ${anchor} in order`);
      cursor = at;
    }
  });

  it("keeps the description rule an author contract, not data validation", () => {
    // Any string is still a legal description: the CLI stores it and taskd never
    // rejects one. The project page records the choice and says who it binds.
    const body = section(create, "Write the description as Markdown");
    assert.match(body, /any string/i, "the skill does not turn the rule into a validator");
    const doc = readFileSync(join(ROOT, "docs/agents/create-card.md"), "utf8");
    assert.match(doc, /## The description is Markdown/, "the project document records the choice");
    assert.match(doc, /any string is still (?:a )?(?:legal|valid) description/i);
    assert.match(doc, /author contract/i, "the rule binds the author, not the tool");
    let cursor = -1;
    for (const anchor of TEMPLATE) {
      const at = doc.indexOf(anchor, cursor + 1);
      assert.ok(at > cursor, `the project template carries ${anchor} in order`);
      cursor = at;
    }
  });

  it("attaches an existing document right after the create", () => {
    assert.match(create, /attachment add <ref> --file/, "the second call is spelled out");
    assert.match(create, /--name plan\.md/, "the plan is stored under its one fixed name");
    // TP-0563: the create's own file flag is the description's text read, not an
    // upload — the why is stated once, on the deep page (the `CLI` pin below).
    assert.doesNotMatch(create, /create has no .{0,3}--file/, "the false why stays dead");
    assert.doesNotMatch(create, /\$\(cat/, "the inline workaround stays dead (TP-0563)");
    assert.match(create, /not retyped|rather than (?:a )?retype/i, "a plan is not re-typed");
    assert.match(create, /--description-file/, "the description's file channel is the pointer");
  });

  it("treats pointing at a file as the instruction, not a request to upload", () => {
    // A human says "the doc is at … , read it closely", not "attach it". The trigger is
    // the pointer, because a path named only in the conversation reaches no worker.
    assert.match(create, /points at a file/i);
    assert.match(create, /nobody says .{0,3}upload it/i);
    assert.match(create, /never this conversation|reads the card/i);
  });

  it("keeps the offer inside the conversation instead of scanning the tree", () => {
    assert.match(create, /named without a path/i);
    assert.match(create, /never go hunting|nobody named/i, "no scan for an unnamed document");
  });

  it("reports the outcome in one line and does not ask whether to start", () => {
    assert.match(create, /one line/i);
    assert.match(create, /identifier/);
    assert.match(create, /queued|已排队/);
    assert.match(create, /do not ask whether to start/i);
  });

  it("reaches the trigger surface: the description names the attachment", () => {
    const description = readFrontmatterField(SKILL, "description");
    assert.match(description, /attachment/i, "a plan-bearing create is a trigger, not a side note");
  });

  it("gates --as-human on a human conversation or an explicit human instruction", () => {
    // The two triggers are alternatives, not a conjunction: either talking to
    // the human, or a create that explicitly carries their instruction (even
    // from a handoff). The anti-triggers keep the loop's and the agent's own
    // cards out of the human's name.
    assert.match(create, /interactive session with the human/i, "the conversational trigger is named");
    assert.match(
      create,
      /,\s*or\s+when the instruction to create this card comes explicitly from them/i,
      "the explicit-instruction trigger is joined with `or`, not `and`",
    );
    assert.match(create, /either one is enough/i, "one trigger suffices");
    assert.match(create, /loop handoff/i, "the loop's own execution is an anti-trigger");
    assert.match(create, /card brief/i);
    assert.match(create, /file a card yourself|decide to file/i, "a self-initiated card outside a conversation");
    assert.match(create, /claim, heartbeat, delivery or review/i, "the agent's own writes are excluded");
    assert.match(create, /--reporter <name>/, "the fallback is named");
  });

  it("states the parallel build-and-test pattern with its landing precondition", () => {
    assert.match(splitting, /## Epic patterns/, "the pattern section is present");
    assert.match(splitting, /test-design/, "the test-design child is named");
    assert.match(splitting, /test-execution/, "the execution child is named");
    assert.match(splitting, /--type blocks/, "the dependency direction is spelled out");
    assert.match(splitting, /land green with `dev` absent/i, "the split is only legal while test-design can land without the feature");
    assert.match(splitting, /fold that work into `dev`|author and run the tests after `dev`/i, "the honest alternative is stated");
  });
});

describe("board skill: cli.md states the second call", () => {
  it("uploads a pre-existing file immediately after the create", () => {
    assert.match(CLI, /after `issue create`/);
    assert.match(CLI, /`--description-file` \(the card's text\), not an upload/);
  });
});
