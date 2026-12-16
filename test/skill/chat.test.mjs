/**
 * The `meerkat-chat` skill — the human's console.
 *
 * The supervisor keeps the board moving and the director makes the decisions the
 * loop cannot. This skill is the conversation a human has with the board: progress,
 * the questions waiting on them, the cards waiting for acceptance, the loop's health
 * and the abnormal cards. It writes only what the human says, after showing the exact
 * write.
 *
 * The manual-mode content used to live in `meerkat-director`; these tests hold the
 * split: the director keeps decisions, the chat skill owns the human front end.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { readFrontmatterField } from "../../scripts/verify/lib/frontmatter.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CHAT_SKILL = join(ROOT, "skills", "meerkat-chat");
const DIRECTOR_SKILL = join(ROOT, "skills", "director");

describe("chat skill: shape", () => {
  it("carries SKILL.md and its references, and no execution body", () => {
    assert.ok(existsSync(join(CHAT_SKILL, "SKILL.md")), "the skill must carry its charter");
    for (const rel of [
      "references/status.md",
      "references/answer.md",
      "references/accept.md",
      "references/health.md",
      "references/edit.md",
      "references/console.md",
      "references/watch.md",
    ]) {
      assert.ok(existsSync(join(CHAT_SKILL, rel)), `${rel} must land`);
    }
    for (const retired of ["manifest.txt", "scripts", "templates", "src", "body"]) {
      assert.equal(
        existsSync(join(CHAT_SKILL, retired)),
        false,
        `the chat skill is prose and commands; it must not carry ${retired}`,
      );
    }
  });

  it("has frontmatter naming the skill with a real, model-invocable description", () => {
    const text = readFileSync(join(CHAT_SKILL, "SKILL.md"), "utf8");
    assert.equal(readFrontmatterField(text, "name"), "meerkat-chat");
    const description = readFrontmatterField(text, "description");
    assert.ok(typeof description === "string" && description.length >= 20, "description must be substantial");
    assert.notEqual(
      readFrontmatterField(text, "disable-model-invocation"),
      "true",
      "the human's console must be invocable by the model, not command-only",
    );
    assert.equal(text.includes("$ARGUMENTS"), false, "the skill takes no argument placeholder");
  });

  it("folds the old answering and acceptance pages into the new ones", () => {
    // One home per rule: the two old pages were merged into answer.md / accept.md and
    // retired, and no numbered operation section is left in the entry.
    for (const retired of ["references/answering.md", "references/acceptance.md"]) {
      assert.equal(existsSync(join(CHAT_SKILL, retired)), false, `${retired} is folded away`);
    }
    const entry = readFileSync(join(CHAT_SKILL, "SKILL.md"), "utf8");
    assert.equal(/^## \d\./m.test(entry), false, "the operations live in references, not the entry");
  });

  it("stays a router inside the 6 KB entry budget", () => {
    // The entry is paid once per session; the operations live in references. The cap is
    // the card's frozen budget, and every operation's page must be reachable from here.
    const file = join(CHAT_SKILL, "SKILL.md");
    assert.ok(statSync(file).size <= 6_000, `SKILL.md is ${statSync(file).size} B (≤ 6,000)`);
    const text = readFileSync(file, "utf8");
    for (const page of [
      "references/status.md",
      "references/answer.md",
      "references/accept.md",
      "references/health.md",
      "references/edit.md",
      "references/console.md",
      "references/watch.md",
    ]) {
      assert.ok(text.includes(page), `the router reaches ${page}`);
    }
  });
});

describe("chat skill: the description reaches the human's questions", () => {
  const text = readFileSync(join(CHAT_SKILL, "SKILL.md"), "utf8");
  const description = readFrontmatterField(text, "description");

  it("covers progress, questions, acceptance and loop health", () => {
    // The description is the only trigger surface. A human rarely says "meerkat-chat";
    // they ask what is happening, what needs them, or why a card is stuck. Every one of
    // those phrasings has to point here rather than at the board's mechanics.
    for (const anchor of [
      /progress|status/i,
      /what is left|remaining|next/i,
      /awaiting|waiting/i,
      /question/i,
      /acceptance|in_review|done/i,
      /doctor|health/i,
      /stuck|blocked|abnormal|looping/i,
      /review/i,
    ]) {
      assert.match(description, anchor, `the description must cover ${anchor}`);
    }
  });

  it("triggers in any language without carrying language-specific keywords", () => {
    assert.match(description, /any language|Chinese, English/i);
    assert.match(description, /bare card id or title/i);
  });

  it("reaches a request to watch the waiting queue", () => {
    // "watch" / "keep checking" / "notify me" are the phrasings a human uses
    // for a standing request; without them the description never routes here.
    assert.match(description, /watch|keep checking|notify/i);
  });

  it("hands board mechanics and decisions to their own skills", () => {
    assert.match(description, /`?meerkat-cli`? skill|board operations/i);
    assert.match(description, /director/i);
  });
});

describe("chat skill: the shipped files are language-neutral", () => {
  // The skill is authored in English so it reads the same to every model. Reply
  // language is decided from the human's own messages, never from a phrase list
  // baked into the skill; a CJK example or trigger word would make one language
  // look like the default.
  const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

  function filesUnder(dir) {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...filesUnder(path));
      else out.push(path);
    }
    return out;
  }

  it("contains no CJK characters in any shipped file", () => {
    const shipped = filesUnder(CHAT_SKILL);
    assert.ok(shipped.length >= 5, "the walk must see the skill, its references and the evals");
    for (const file of shipped) {
      const content = readFileSync(file, "utf8");
      assert.equal(
        CJK.test(content),
        false,
        `${file.slice(ROOT.length + 1)} must stay language-neutral`,
      );
    }
  });
});

describe("chat skill: the four things a human asks for", () => {
  const text = readFileSync(join(CHAT_SKILL, "SKILL.md"), "utf8");
  const page = (name) => readFileSync(join(CHAT_SKILL, "references", name), "utf8");

  it("opens the board once with the two read-only reads", () => {
    assert.match(text, /taskctl doctor --json/);
    assert.match(text, /taskctl console --json/);
    assert.match(text, /read-only|writes nothing|never writes/i);
  });

  it("reads a card with its trail before summarising progress", () => {
    const status = page("status.md");
    assert.match(status, /issue get <ref> --json/);
    assert.match(status, /comments, reports, relations and sessions/);
    assert.match(status, /acceptance\[/);
    assert.match(status, /report/i);
    assert.match(status, /assignee/);
    assert.match(status, /next act|next actor|what is left|next step/i);
  });

  it("keeps a waiting register for questions and pending acceptance", () => {
    const status = page("status.md");
    assert.match(status, /questions\[\]/);
    assert.match(status, /pending_acceptance/);
    assert.match(status, /one card at a time/i);
    assert.match(status, /awaiting/);
    assert.match(status, /in_review/);
  });

  it("answers a question in the human's own words, after showing them", () => {
    const answer = page("answer.md");
    assert.match(answer, /comment add <ref>/);
    assert.match(answer, /--as-human/);
    assert.match(answer, /show .*before|before .*write|show the exact/i);
    assert.match(answer, /never paraphrase/i);
    assert.match(answer, /you decide|go with your recommendation/i, "delegation is a yes, not a licence to invent");
  });

  it("mirrors the human's language instead of defaulting to English", () => {
    // The skill is written in English, but English is not the reply default: the
    // first writer sets the board's language, and that writer is the human.
    assert.match(text, /human's language/i);
    assert.match(text, /do not default to English|not .{0,20}default/i);
    assert.match(text, /mirror the language/i);
  });

  it("distinguishes an awaiting answer from an agent question on a live card", () => {
    // An `awaiting` card requeues itself when a human comments; an `in_progress`
    // agent question does not, so the chat skill has to move that one to `todo`
    // after recording the answer or the stopped worker's card is left behind.
    const answer = page("answer.md");
    assert.match(answer, /awaiting[^\n]*todo|todo[^\n]*awaiting/i);
    assert.match(answer, /in_progress[^\n]*todo|todo[^\n]*in_progress/i);
    assert.match(answer, /do not move it again|never move it again/i);
  });

  it("accepts only a delivered, evidenced card in the mode the card names", () => {
    const accept = page("accept.md");
    assert.match(accept, /acceptance_mode/);
    assert.match(accept, /issue move <ref> done/);
    assert.match(accept, /current (delivery )?round/i);
    assert.match(accept, /ACCEPTANCE_FORBIDDEN|REVIEW_PENDING|ACCEPTANCE_INCOMPLETE/);
    assert.match(accept, /never .*cancel|not .*cancel/i);
  });

  it("reports the loop's health and the abnormal cards without changing them", () => {
    const health = page("health.md");
    assert.match(health, /attention_reasons/);
    assert.match(health, /stuck_cards/);
    assert.match(health, /blocked_acceptance/);
    assert.match(health, /unlanded/);
    assert.match(health, /looping/);
    assert.match(health, /blocked_reason/);
    assert.match(health, /report only|never .*behind the human|do not .*unblock/i);
  });

  it("uses scoped active and counts queries instead of full-board local counting", () => {
    const status = page("status.md");
    assert.match(status, /issue list --active --json/);
    assert.match(status, /issue list --counts --limit 0 --json/);
    assert.doesNotMatch(status, /no stats command/i, "issue list --counts provides exact SQL counts");
  });

  it("documents pending_intake, dispatch, evolution rows and landing conflicts in console.md", () => {
    const consoleDoc = page("console.md");
    for (const field of ["pending_intake", "dispatch", "evolution-confirm", "evolution-stopped", "conflicts"]) {
      assert.ok(consoleDoc.includes(field), `console.md documents ${field}`);
    }
  });

  it("covers blocked and evolution dedupe keys in watch.md", () => {
    const watch = page("watch.md");
    for (const key of ["blocked-decision:", "blocked-external:", "evolution-confirm:", "evolution-stopped:"]) {
      assert.ok(watch.includes(key), `watch.md documents ${key}`);
    }
  });

  it("routes card creation and evolution confirmation through edit.md", () => {
    const edit = page("edit.md");
    assert.match(text, /create a card|intake/i, "SKILL.md routes card creation/intake");
    assert.match(edit, /--evolution-freeze/, "edit.md shows evolution freeze command");
    assert.match(edit, /scenarios\/create\.md/, "edit.md routes card creation to meerkat-cli create.md");
  });
});

describe("chat skill: watch mode on the waiting queue", () => {
  const text = readFileSync(join(CHAT_SKILL, "SKILL.md"), "utf8");
  const watchText = () => readFileSync(join(CHAT_SKILL, "references", "watch.md"), "utf8");

  it("enters on request with a ten-minute hold and a console safety read", () => {
    assert.match(text, /watch mode/i);
    assert.match(watchText(), /keep checking|notify me when a card needs me/i);
    assert.match(watchText(), /taskctl events follow/);
    assert.match(watchText(), /--after <rev>/);
    assert.match(watchText(), /--hold 600000/);
    assert.match(watchText(), /ten minutes/i);
    assert.match(watchText(), /taskctl console --json/);
  });

  it("watches questions, acceptance and stall notices, and leaves doctor one-shot", () => {
    const watch = watchText();
    assert.match(watch, /questions\[\]/);
    assert.match(watch, /pending_acceptance/);
    assert.match(watch, /stall/i);
    assert.match(watch, /taskctl doctor/);
    assert.match(watch, /one-shot|on request|not part of/i);
  });

  it("names the stall notice and the reasons that stay out of the reminder", () => {
    // A stall row is a watchdog notice, not a question: the console and the skill
    // must say so, and the allowlist principle must be written down where a future
    // watchdog reason is added.
    const status = readFileSync(join(CHAT_SKILL, "references", "status.md"), "utf8");
    const consoleDoc = readFileSync(join(CHAT_SKILL, "references", "console.md"), "utf8");
    assert.match(status, /kind: "stall"/);
    assert.match(consoleDoc, /kind: "stall"/);
    assert.match(consoleDoc, /blocked_dependency/);
    assert.match(consoleDoc, /allowlist|next actor is the human|next act.*human/i);
  });

  it("notifies and never writes, and is not a second dispatcher", () => {
    const watch = watchText();
    assert.match(watch, /never (write|accept|claim|move|heartbeat|deliver)/i);
    assert.match(watch, /second dispatcher|not .*scheduler/i);
  });

  it("dedupes with the three keys and invalidates on the board's events", () => {
    const watch = watchText();
    assert.match(watch, /awaiting:<ref>:<awaiting_reason \?\? "-">:<asked_at \?\? sha1\(question\)>/);
    assert.match(watch, /agent-question:<ref>:<asked_at \?\? sha1\(question\)>:<sha1\(question\)>/);
    assert.match(watch, /acceptance:<ref>:<delivery_round>/);
    assert.match(watch, /stall:<ref>:<reason>:<since/);
    assert.match(watch, /task_resumed/);
    assert.match(watch, /task_delivered/);
    assert.match(watch, /report_written/);
  });

  it("confirms a resolution, and never resolves on a failed read", () => {
    const watch = watchText();
    assert.match(watch, /resolved/i);
    assert.match(watch, /issue get <ref>/);
    assert.match(watch, /errors\[\]/);
    assert.match(watch, /degraded/i);
  });

  it("hands the human's answer and acceptance to the existing flows", () => {
    const watch = watchText();
    assert.match(watch, /answer\.md/);
    assert.match(watch, /accept\.md/);
    assert.match(watch, /show-then-write/i);
  });

  it("holds on one filtered one-shot wait instead of polling", () => {
    const watch = watchText();
    assert.match(watch, /one-shot wait/i);
    assert.match(watch, /--event task_moved:changes\.to=awaiting/);
    assert.match(watch, /--event comment_added:changes\.kind=question/);
    assert.match(watch, /--event task_delivered/);
    assert.match(watch, /--event task_updated:changes\.fields=meta/);
    assert.match(watch, /15-second heartbeat/i);
    assert.match(watch, /never part of the\s+hold/i);
    assert.match(watch, /ten minutes/i);
  });

  it("owns one session, answers first, and never delegates or keeps state", () => {
    const watch = watchText();
    assert.match(watch, /dedicated session/i);
    assert.match(watch, /suspend the watch/i);
    assert.match(watch, /never talk over the human/i);
    assert.match(watch, /answer them first/i);
    assert.match(watch, /never delegate the watch to a subagent or a background script/i);
    assert.match(watch, /one-shot\s+read/i);
    assert.match(watch, /taskctl patrol/);
    assert.match(watch, /taskctl subscribe/);
    assert.match(watch, /never start one of those/i);
    assert.match(watch, /never run two holds at once/i);
    assert.match(watch, /Stopping the watch stops the running hold/i);
    assert.match(watch, /lost its place/i);
    assert.match(watch, /announce the current queue once/i);
    assert.match(watch, /never add a state file/i);
    assert.match(watch, /dedicated session/i);
    assert.match(watch, /never delegate the watch/i);
    assert.match(watch, /lost its place/i);
  });
});

describe("chat skill: boundaries", () => {
  const text = readFileSync(join(CHAT_SKILL, "SKILL.md"), "utf8");

  it("never becomes the worker, the director or the supervisor", () => {
    assert.match(text, /never claim|does not claim|no claim/i);
    assert.match(text, /never .*deliver|not .*deliver/i);
    assert.match(text, /E1[–-]E5/);
    assert.match(text, /not the supervisor|never .*supervisor/i);
    assert.match(text, /never merge|not the integrator|git merge/i);
    assert.match(text, /--as-human/);
  });

  it("re-reads after every write and handles the two retryable refusals", () => {
    assert.match(text, /re-read|read (it )?back/i);
    assert.match(text, /VERSION_CONFLICT/);
    assert.match(text, /DB_BUSY/);
  });

  it("leaves backlog release and small edits to the human's request", () => {
    assert.match(text, /backlog/);
    assert.match(text, /only (when|if) the human|on request/i);
  });
});

describe("chat skill: references resolve where the skill is installed", () => {
  const skillDir = CHAT_SKILL;
  const files = [
    "SKILL.md",
    "references/status.md",
    "references/answer.md",
    "references/accept.md",
    "references/health.md",
    "references/edit.md",
    "references/console.md",
    "references/watch.md",
  ];
  const read = (rel) => readFileSync(join(skillDir, rel), "utf8");

  it("has no link that climbs out of the bundled skills (meerkat-chat + meerkat-cli)", () => {
    for (const file of files) {
      // Skill hosts (openclaw/workbuddy/doubao-gui) install only `meerkat-cli` and
      // `meerkat-chat`, without `director`. Relative file links must stay inside
      // this skill or its bundled `meerkat-cli` sibling so no link dangles there.
      const climbing = [...read(file).matchAll(/\]\((\.\.\/[^)]*)\)/g)]
        .map((match) => match[1])
        .filter((target) => !/^(\.\.\/){1,2}meerkat-cli\//.test(target));
      assert.deepEqual(climbing, [], `${file}: links must stay inside meerkat-chat or meerkat-cli`);
    }
  });

  it("has a real target and heading for every relative link", () => {
    const slug = (heading) =>
      heading
        .trim()
        .toLowerCase()
        .replace(/[`*]/g, "")
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/ /g, "-");
    const headingsOf = (doc) => {
      const out = new Set();
      let fence = null;
      for (const line of doc.split("\n")) {
        const m = /^\s*(```|~~~)/.exec(line);
        if (m) {
          fence = fence === null ? m[1] : fence === m[1] ? null : fence;
          continue;
        }
        if (fence) continue;
        const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
        if (h) out.add(slug(h[1]));
      }
      return out;
    };
    for (const file of files) {
      const targets = [...read(file).matchAll(/\]\(([^)]+)\)/g)]
        .map((match) => match[1])
        .filter((target) => !/^(https?:|mailto:)/.test(target));
      for (const raw of targets) {
        const [pathPart, fragment] = raw.split("#");
        const dest = pathPart
          ? resolve(dirname(join(skillDir, file)), pathPart)
          : join(skillDir, file);
        assert.ok(
          existsSync(dest) && statSync(dest).isFile(),
          `${file}: ${raw} does not resolve to a file`,
        );
        if (fragment) {
          assert.ok(
            headingsOf(readFileSync(dest, "utf8")).has(fragment),
            `${file}: ${raw} heading #${fragment} does not exist`,
          );
        }
      }
    }
  });

  it("points at the board skill and names director without a dangling file link", () => {
    const text = read("SKILL.md");
    assert.match(text, /\.\.\/meerkat-cli\/SKILL\.md/);
    assert.match(text, /director/i);
    assert.doesNotMatch(text, /\.\.\/director\/SKILL\.md/, "director is not installed on skill hosts");
    assert.equal(text.includes("src/"), false, "the skill runs taskctl, not repository code");
  });
});

describe("chat skill: the manual front end has one home", () => {
  it("the director carries no manual-mode or console content", () => {
    const skill = readFileSync(join(DIRECTOR_SKILL, "SKILL.md"), "utf8");
    assert.equal(/^## Manual mode/m.test(skill), false, "the director keeps no manual agenda");
    assert.doesNotMatch(skill, /meerkat-chat|human console|--as-human|TASKCTL_HUMAN/i);
    assert.equal(
      existsSync(join(DIRECTOR_SKILL, "references", "operation.md")),
      false,
      "the operator mechanics are not the director's",
    );
  });

  it("the console fields live with the console", () => {
    const consoleDoc = readFileSync(
      join(ROOT, "skills", "meerkat-chat", "references", "console.md"),
      "utf8",
    );
    assert.match(consoleDoc, /age_ms/);
    assert.match(consoleDoc, /answered_pending_release/);
  });

  it("keeps the director skill focused on decision workflows without console clutter", () => {
    const director = readFileSync(join(DIRECTOR_SKILL, "SKILL.md"), "utf8");
    assert.match(director, /worker\s+→\s+director\s+→\s+human/);
    assert.match(director, /E1–E5/);
  });
});
