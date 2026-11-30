/**
 * `report template <id>` (A4, §F-D).
 *
 * The point of this command is friction: writing a report should be *filling
 * one in*, not remembering a schema. It produces a document that `deliver`
 * accepts immediately.
 *
 * Three decisions, all of them deliberate:
 *
 *   * **`status: "not_met"` by default.** A template must never assert that work
 *     passed — the whole reason the gate exists is that "no empty reports" is
 *     the rule, and a template that said `met` would be an empty report wearing
 *     a costume. `leftovers` gets a TODO placeholder so the shape is still valid.
 *   * **acceptance comes from the card**: `meta.acceptance` first (written by
 *     `issue create --acceptance`), then `meta.acceptance_legacy` (the checkbox
 *     list carried by an imported card), then nothing plus a warning. `checked` is
 *     *not* consulted: a ticked box on an imported card is not evidence.
 *   * **evidence anchors are explicit first, guessed second, never invented**:
 *     `--commit`/`--path`/`--command`/`--coverage` become anchors verbatim; with
 *     no flags the command asks git (read-only); if git is not there — a
 *     container has no `.git` — it degrades silently to a placeholder path
 *     rather than failing or emitting an evidence-free report.
 */

import { spawnSync } from "node:child_process";

import { ACCEPTANCE_STATUS, EVIDENCE_KIND, TASK_KIND } from "../../foundation/board-vocabulary.mjs";
import { ROLLUP_NO_EVIDENCE_NOTE, UNKNOWN_VALUE } from "../../foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { TODO_PLACEHOLDER } from "../../foundation/report-warning.mjs";
import { rollupEvidenceOf } from "../../core/domain/acceptance.mjs";
import { STATUS } from "../../core/domain/enums.mjs";
import { representativeAnchor } from "../../core/domain/report.mjs";
import { table } from "../output/human.mjs";

/** Parse the report JSON a caller handed us — the one place a bad file is named. */
export function parseReport(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new DomainError(ERROR_CODE.CLI_IO, {
      message: `the report is not valid JSON: ${err.message}`,
      hint: { fix: "`taskctl report template <id>` prints a report that is known to be valid" },
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DomainError(ERROR_CODE.CLI_IO, { message: "the report must be a JSON object" });
  }
  return parsed;
}

/**
 * Acceptance items for a task, and where they came from.
 *
 * @param {object} task a wire task
 * @returns {{items: {text: string, status: string, note?: string}[], source: string, warning: string|null}}
 */
export function acceptanceFrom(task) {
  const meta = task.meta ?? {};
  // 0032 — the frozen snapshot is the authority. The meta list is only a seed
  // (and the fallback for a grandfathered card whose snapshot is still empty).
  const snapshot = Array.isArray(task.acceptance) ? task.acceptance : null;
  if (snapshot !== null && snapshot.length > 0) {
    return {
      items: snapshot.map((text) => ({ text: String(text), status: ACCEPTANCE_STATUS.NOT_MET, note: "TODO: status + evidence[1] — what you saw" })),
      source: "acceptance_json",
      // The marker is a flag, not a verdict: it says the worker derived the list
      // at claim, so the reviewer may want to re-check its coverage.
      warning:
        meta.acceptance_derived === "yes"
          ? "these acceptance items were derived at claim (meta.acceptance_derived=yes); make sure your report answers each one"
          : null,
    };
  }

  const modern = Array.isArray(meta.acceptance) ? meta.acceptance : null;
  if (modern !== null && modern.length > 0) {
    return {
      items: modern.map((text) => ({ text: String(text), status: ACCEPTANCE_STATUS.NOT_MET, note: "TODO: status + evidence[1] — what you saw" })),
      source: "meta.acceptance (no frozen baseline)",
      warning:
        "this card has no frozen acceptance baseline; meta.acceptance is a seed and the card is treated as vacuously covered until it is reworked",
    };
  }

  const legacy = Array.isArray(meta.acceptance_legacy) ? meta.acceptance_legacy : null;
  if (legacy !== null && legacy.length > 0) {
    return {
      // `checked` is dropped on purpose: a ticked box on an imported card says
      // what the author intended, not what this delivery achieved.
      items: legacy.map((entry) => ({
        text: String(entry?.text ?? entry),
        status: ACCEPTANCE_STATUS.NOT_MET,
        note: "TODO: status + evidence[1] — what you saw",
      })),
      source: "meta.acceptance_legacy",
      warning: "acceptance came from the imported card's checkboxes; `checked` is not evidence, so every item starts not_met",
    };
  }

  return {
    items: [],
    source: "none",
    warning:
      "no acceptance items on this task; add them with `issue create/update --acceptance <text>`, or fill the list in by hand",
  };
}

/**
 * Evidence anchors: explicit flags first, then best-effort git, then a path
 * placeholder. Never returns an empty list — an evidence-free report would be
 * refused by `validateReport`, and "the tool produced something invalid" is a
 * worse failure than a placeholder.
 *
 * @param {{commit?: string, paths?: string[], commands?: string[], coverage?: string[], task?: object, run?: Function}} input
 */
export function evidenceFor(input) {
  const { commit, paths = [], commands = [], coverage = [], task = null, run = runSync } = input;
  const anchors = [];
  if (commit !== undefined) anchors.push({ kind: EVIDENCE_KIND.COMMIT, sha: commit });
  for (const path of paths) anchors.push({ kind: EVIDENCE_KIND.PATH, path });
  for (const command of commands) {
    // `--command "npm test:0"` — the exit code is what makes it evidence.
    const at = command.lastIndexOf(":");
    const exitCode = at === -1 ? 0 : Number.parseInt(command.slice(at + 1), 10);
    anchors.push(
      at === -1 || !Number.isInteger(exitCode)
        ? { kind: EVIDENCE_KIND.COMMAND, cmd: command, exit_code: 0 }
        : { kind: EVIDENCE_KIND.COMMAND, cmd: command.slice(0, at), exit_code: exitCode },
    );
  }
  for (const entry of coverage) {
    const [lines, scope] = String(entry).split("@");
    anchors.push({ kind: EVIDENCE_KIND.COVERAGE, lines: Number.parseFloat(lines), ...(scope === undefined ? {} : { scope }) });
  }
  if (anchors.length > 0) return { anchors, source: "flags" };

  const sha = run("git", ["rev-parse", "HEAD"]);
  if (sha !== null && /^[0-9a-f]{7,40}$/.test(sha.trim())) {
    // `rev-parse HEAD` succeeds on a dirty tree and names the *previous*
    // commit. Stamping that as the delivery sha is exactly the trap the
    // delivery contract closes: the report would cite a commit that does not
    // contain the work. Ask `status` too; a non-empty answer means "commit
    // first", never "HEAD is close enough".
    const status = run("git", ["status", "--porcelain"]);
    if (status === null || status.trim() === "") {
      anchors.push({ kind: EVIDENCE_KIND.COMMIT, sha: sha.trim() });
      return { anchors, source: "git" };
    }
    if (task?.source_path !== null && task?.source_path !== undefined) {
      anchors.push({ kind: EVIDENCE_KIND.PATH, path: task.source_path });
    } else {
      anchors.push({ kind: EVIDENCE_KIND.PATH, path: "<the files you changed>" });
    }
    return { anchors, source: "dirty-tree" };
  }

  if (task?.source_path !== null && task?.source_path !== undefined) {
    anchors.push({ kind: EVIDENCE_KIND.PATH, path: task.source_path });
    return { anchors, source: "source_path" };
  }

  return { anchors: [{ kind: EVIDENCE_KIND.PATH, path: "<the files you changed>" }], source: "placeholder" };
}

/**
 * Run a command for its stdout. Read-only, best effort: a missing `git` (the
 * container has none, and no `.git`) is a `null`, not an error.
 *
 * @param {string} cmd @param {string[]} args
 */
export function runSync(cmd, args) {
  try {
    const result = spawnSync(cmd, args, { encoding: "utf8", timeout: 2_000 });
    // A missing binary, a signal and a non-zero exit are all "no answer" — this
    // probe exists to fill in an anchor when it can, never to fail a command.
    if (result.error !== undefined && result.error !== null) return null;
    if (result.status !== 0) return null;
    return result.stdout ?? null;
  } catch {
    return null;
  }
}

/** The report a human fills in. */
export function buildTemplate(task, options = {}, context = {}) {
  // 0033 — an epic's report *is* its rollup: one item per child, joined by
  // `ref`. The template lists the live children so the author cannot deliver a
  // rollup that never mentions one.
  //
  // Each done child contributes its own representative anchor, pre-filled into
  // its line: the rollup's evidence is the children's, one pointer per child,
  // never a container-level list with no provenance. A child delivered under
  // `--no-report` has none, so its line says so explicitly instead.
  const children = Array.isArray(context.children) ? context.children : null;
  let acceptance = acceptanceFrom(task);
  let childEvidence = null;
  const isEvolution = task.kind === TASK_KIND.EVOLUTION;
  if ((task.kind === TASK_KIND.EPIC || isEvolution) && children !== null) {
    const { items, citations } = rollupEvidenceOf(
      children.map((child) => ({ ref: child.ref, anchor: child.anchor ?? null })),
    );
    const lines = children.map((child) => childTemplateItem(child, citations.get(child.ref) ?? null));
    if (isEvolution) {
      // ADR 0027 — an evolution's rollup answers two groups: one line per child
      // of the current increment (joined by `ref`) and one per frozen criterion
      // (**no `ref`** — a criterion is not a child). The gate reads both.
      for (const criterion of evolutionCriteria(task)) {
        lines.push(criterionTemplateItem(criterion));
      }
    }
    acceptance = {
      items: lines,
      source: isEvolution ? "children and criteria (rollup)" : "children (rollup)",
      warning: null,
    };
    if (items.length > 0) childEvidence = { anchors: items, source: "children (rollup)" };
  }
  const evidence = childEvidence ?? evidenceFor({ ...options, task });
  const warnings = [];
  if (acceptance.warning !== null) warnings.push(acceptance.warning);
  if (evidence.source === "placeholder") {
    warnings.push("no git and no --commit/--path: the evidence anchor is a placeholder you must replace");
  }
  if (evidence.source === "git") {
    warnings.push("evidence anchors were filled from `git rev-parse HEAD`; add --path/--command for real proof");
  }
  if (evidence.source === "dirty-tree") {
    warnings.push(
      "the working tree has uncommitted changes, so the template cannot name a commit — " +
        "commit the work, then pass --commit <sha>",
    );
  }
  if (evidence.source === "children (rollup)") {
    warnings.push(
      "each done child's line is pre-filled with that child's own anchor; flip it to met once you agree",
    );
  }
  if (isEvolution) {
    warnings.push(
      "each frozen criterion is its own line and carries no child ref: declare it met under acceptance mode off, " +
        "or partial with a pointer when the independent reviewer decides",
    );
  }

  const report = {
    conclusion: `TODO: one paragraph on what was done and how you know it works (${task.identifier})`,
    acceptance:
      acceptance.items.length > 0
        ? acceptance.items
        : [{ text: task.title, status: ACCEPTANCE_STATUS.NOT_MET, note: "TODO: status + evidence[1] — what you saw" }],
    evidence: evidence.anchors,
    leftovers: TODO_PLACEHOLDER,
  };
  return { report, warnings, acceptanceSource: acceptance.source, evidenceSource: evidence.source };
}

/**
 * One child line in an epic rollup template. `done` → `met` **only after the
 * author confirms it** — the template writes `not_met` like every other line,
 * because an untouched template must never be a passing report. When the child
 * has a representative anchor, the note is pre-filled with its index; a child
 * with none gets the explicit no-evidence marker. A `canceled` child is
 * `not_applicable` with a TODO note: the cancellation is a fact, the reason it
 * was acceptable is the author's to state.
 *
 * @param {{ref: string, title?: string, status?: string, anchor?: object|null}} child
 * @param {number|null} anchorIndex 1-based into the template's evidence list
 */
function evolutionCriteria(task) {
  const criteria = task?.evolution?.criteria;
  return Array.isArray(criteria) ? criteria.filter((text) => typeof text === "string") : [];
}

/**
 * One frozen criterion in an evolution rollup template: the text verbatim, and
 * **no `ref`** — the rollup gate reads a `ref` as a child line. Like every other
 * template line it starts `not_met`; the author's declaration (or the reviewer's
 * verdict) is what makes it pass.
 *
 * @param {string} text the frozen criterion
 */
function criterionTemplateItem(text) {
  return {
    text,
    status: ACCEPTANCE_STATUS.NOT_MET,
    note: "TODO: met (acceptance mode off) or partial + evidence[n] — the reviewer decides this criterion",
  };
}

function childTemplateItem(child, anchorIndex = null) {
  const label = `${child.ref} ${child.title ?? ""}`.trim();
  if (child.status === STATUS.CANCELED) {
    return {
      ref: child.ref,
      text: `${label} (canceled)`,
      status: ACCEPTANCE_STATUS.NOT_APPLICABLE,
      note: "TODO: why it was acceptable to finish without this child",
    };
  }
  const note =
    child.status === STATUS.DONE
      ? anchorIndex === null
        ? `TODO: flip to met — ${ROLLUP_NO_EVIDENCE_NOTE}`
        : `TODO: flip to met — evidence[${anchorIndex}]`
      : "TODO: met for a done child, or explain the state";
  return {
    ref: child.ref,
    text: `${label} (${child.status ?? UNKNOWN_VALUE})`,
    status: ACCEPTANCE_STATUS.NOT_MET,
    note,
  };
}

/**
 * The first line of a report's conclusion, which is where a review verdict
 * lives (`VERDICT: APPROVE|REJECT`). The human listing keeps it short; the JSON
 * keeps the whole report.
 *
 * @param {string} conclusion
 * @param {number} [limit]
 */
export function conclusionHeadline(conclusion, limit = 72) {
  const first = String(conclusion ?? "").split("\n")[0].trim();
  return first.length > limit ? `${first.slice(0, limit - 3)}...` : first;
}

export const COMMANDS = [
  {
    name: "list",
    summary: "List a task's delivery reports, newest round last.",
    usage: "report list <id|identifier> [--round <n>]",
    positionals: [{ name: "ref", summary: "Task id or identifier." }],
    flags: [
      {
        flag: "round",
        key: "round",
        as: "number",
        value: "<n>",
        summary: "Only reports for this delivery round.",
      },
    ],
    async run(ctx) {
      const { reports } = await ctx.client.get(
        `/api/v1/tasks/${encodeURIComponent(ctx.args.ref)}/reports`,
      );
      // The route serves every round; `--round` narrows locally rather than
      // growing the HTTP surface (a reviewer asks for the current round, and it
      // is one read either way).
      const filtered = ctx.flags.round === undefined
        ? reports
        : reports.filter((report) => report.round === ctx.flags.round);
      const human = filtered.length === 0
        ? "no reports"
        : table(
            ["round", "created_at", "author", "conclusion"],
            filtered.map((report) => [
              report.round,
              report.created_at,
              `${report.author?.display_name ?? report.author_id} (${report.author?.kind ?? report.author_kind})`,
              conclusionHeadline(report.conclusion),
            ]),
          );
      return { data: { ref: ctx.args.ref, reports: filtered }, human };
    },
  },

  {
    name: "template",
    summary:
      "Print a report template for a task, ready to fill in and deliver. " +
      "The conclusion, leftovers and acceptance notes are Markdown.",
    usage: "report template <id|identifier> [--commit <sha>] [--path <p>]…",
    positionals: [{ name: "ref", summary: "Task id or identifier." }],
    flags: [
      { flag: "commit", key: "commit", as: "string", value: "<sha>", summary: "Evidence: a commit sha." },
      { flag: "path", key: "paths", as: "string", value: "<path>", repeat: true, summary: "Evidence: a changed path; repeatable." },
      { flag: "command", key: "commands", as: "string", value: "<cmd:exit>", repeat: true, summary: "Evidence: a command and its exit code." },
      { flag: "coverage", key: "coverage", as: "string", value: "<pct[@scope]>", repeat: true, summary: "Evidence: a coverage percentage." },
    ],
    async run(ctx) {
      const task = (await ctx.client.get(`/api/v1/tasks/${encodeURIComponent(ctx.args.ref)}`)).task;
      // 0033 / ADR 0027 — a container template is a rollup over its children.
      // The relations route names them by id; the parent cap is 8, so resolving
      // each one is a bounded read, and the template needs the identifier +
      // title + state. A done child also lends its current-round report's
      // representative anchor, so its line can pre-fill the citation the gate
      // will require. An evolution's increment is the same read; its frozen
      // criteria are added to the lines by `buildTemplate`.
      let children = null;
      if (task.kind === TASK_KIND.EPIC || task.kind === TASK_KIND.EVOLUTION) {
        const relations = await ctx.client.get(
          `/api/v1/tasks/${encodeURIComponent(task.id)}/relations`,
        );
        children = [];
        for (const edge of relations.children) {
          const child = (await ctx.client.get(`/api/v1/tasks/${encodeURIComponent(edge.target)}`)).task;
          let anchor = null;
          if (child.status === STATUS.DONE) {
            const { reports } = await ctx.client.get(
              `/api/v1/tasks/${encodeURIComponent(child.id)}/reports`,
            );
            const report = reports.find((candidate) => candidate.round === child.delivery_round);
            anchor =
              report === undefined
                ? null
                : representativeAnchor(Array.isArray(report.evidence) ? report.evidence : []);
          }
          children.push({
            ref: child.identifier,
            title: child.title,
            status: child.status,
            anchor,
          });
        }
      }
      const template = buildTemplate(
        task,
        {
          commit: ctx.flags.commit,
          paths: ctx.flags.paths,
          commands: ctx.flags.commands,
          coverage: ctx.flags.coverage,
        },
        { children },
      );
      return {
        data: { report: template.report, acceptance_source: template.acceptanceSource, evidence_source: template.evidenceSource, ref: task.identifier },
        // The human output is *exactly* the report, so the obvious thing a user
        // types — `taskctl report template X > report.json` — produces a file
        // `deliver` accepts. The guidance goes to stderr, where it cannot
        // corrupt the document.
        human: `${JSON.stringify(template.report, null, 2)}\n`,
        warnings: [
          ...template.warnings,
          `replace every TODO line before delivering (${task.identifier})`,
        ],
      };
    },
  },
];
