/**
 * The card body: `## Sections` and the little line formats inside them.
 *
 * The shapes are the card's canonical body. The export writes them; there is
 * no importer in this tree (the one-off markdown importer was removed), so the
 * parsers below are the test-facing inverse of each renderer.
 *
 *   ## Comments
 *   - 2026-10-08T15:43:04.955Z · decision · elon — text with \n escapes
 *
 *   ## Sessions
 *   - seg:seg1 · owner:linus · owner_kind:claude · id:<uuid> · goal:<one sentence> · phase:x · status:running · pid: · 2026-…
 *
 *   ## Report           (or `### R2 · <ts> · <author>` per round)
 *
 * Everything here is pure text work.
 */

import { ACCEPTANCE_STATUS, EVIDENCE_KIND } from "../../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../../foundation/errors.mjs";
import { ACCEPTANCE_STATUSES, EVIDENCE_KINDS } from "../../domain/enums.mjs";

/** The section order every card is written in. */
export const SECTION_ORDER = Object.freeze([
  "Background",
  // ADR 0027 — present only on an evolution card: the frozen brief the
  // acceptance section mirrors.
  "Evolution",
  "Acceptance",
  "Comments",
  "Sessions",
  "Attachments",
  "Report",
]);

/** Separators used inside comment and session lines. */
const FIELD_SEP = " · ";
const AUTHOR_SEP = " — ";

/**
 * Split a body into `##` sections.
 *
 * @param {string} body
 * @returns {{sections: Map<string, string>, extra: string}} `extra` is content
 *   before the first heading (kept, so nothing is silently dropped)
 */
export function splitSections(body) {
  const lines = String(body).replace(/\r\n/g, "\n").split("\n");
  const sections = new Map();
  const prelude = [];
  let current = null;
  let buffer = [];

  const flush = () => {
    if (current !== null) sections.set(current, trimBlank(buffer).join("\n"));
  };

  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      flush();
      current = heading[1];
      buffer = [];
      continue;
    }
    if (current === null) prelude.push(line);
    else buffer.push(line);
  }
  flush();

  return { sections, extra: trimBlank(prelude).join("\n") };
}

function trimBlank(lines) {
  const out = [...lines];
  while (out.length > 0 && out[0].trim() === "") out.shift();
  while (out.length > 0 && out.at(-1).trim() === "") out.pop();
  return out;
}

/**
 * Render sections back into a body, in canonical order.
 * @param {Map<string, string>} sections
 */
export function joinSections(sections) {
  const chunks = [];
  const names = [
    ...SECTION_ORDER.filter((name) => sections.has(name)),
    ...[...sections.keys()].filter((name) => !SECTION_ORDER.includes(name)),
  ];
  for (const name of names) {
    const text = sections.get(name);
    chunks.push(`## ${name}\n`);
    if (String(text).trim() !== "") chunks.push(`\n${String(text).replace(/\s+$/, "")}\n`);
  }
  return chunks.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ---------------------------------------------------------------------------
// Acceptance (checkbox list → meta, never a report)
// ---------------------------------------------------------------------------

/**
 * `- [ ] text` / `- [x] text`.
 *
 * A card is not the schema. A real `## Acceptance` section can carry prose, a
 * `>` annotation or an indented sub-bullet *next to* its checkboxes; aborting
 * the whole card on one such line was the single biggest source of "could not
 * be parsed" in the M5 drill (36 of 61 cards). So any non-checkbox, non-blank
 * line is recorded as a **notice** and skipped — the checkboxes that are there
 * are still kept, and nothing is dropped silently.
 *
 * @param {string} text
 * @param {{notices?: object[], section?: string}} [options] `notices`, when
 *   given, collects `{section, line, text}` for every tolerated line.
 * @returns {{text: string, checked: boolean}[]}
 */
export function parseAcceptanceBlock(text, options = {}) {
  const section = options.section ?? "Acceptance";
  const notices = options.notices ?? null;
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = /^\s*-\s*\[( |x|X)\]\s*(.*)$/.exec(line);
    if (match === null) {
      if (line.trim() !== "") {
        if (notices !== null) notices.push({ section, line: i + 1, text: line.trim() });
      }
      continue;
    }
    items.push({ text: match[2].trim(), checked: match[1].toLowerCase() === "x" });
  }
  return items;
}

/**
 * An evolution's frozen brief → the `## Evolution` body.
 *
 * One `- key: value` line per fact, and one line per criterion / evaluation so
 * a long list stays readable in a diff. The acceptance section right below is
 * the same strings: `criteria` is the frozen key list, `acceptance` the
 * coverage authority.
 *
 * @param {object} evolution a Task DTO's `evolution` object
 */
export function renderEvolutionBlock(evolution) {
  const criteria = Array.isArray(evolution.criteria) ? evolution.criteria : [];
  const evaluation = evolution.evaluation ?? {};
  const lines = [`- goal: ${escapeInline(evolution.goal ?? "")}`];
  for (const criterion of criteria) lines.push(`- criterion: ${escapeInline(criterion)}`);
  for (const criterion of criteria) {
    lines.push(`- evaluation: ${escapeInline(criterion)} → ${escapeInline(evaluation[criterion] ?? "review")}`);
  }
  lines.push(`- slice_rounds: ${evolution.slice_rounds}`);
  lines.push(`- max_rounds: ${evolution.max_rounds}`);
  lines.push(`- frozen_by: ${escapeInline(evolution.frozen_by ?? "")}`);
  lines.push(`- frozen_at: ${escapeInline(evolution.frozen_at ?? "")}`);
  return lines.join("\n");
}

/** @param {{text: string, checked: boolean}[]} items */
export function renderAcceptanceBlock(items) {
  return items.map((item) => `- [${item.checked ? "x" : " "}] ${item.text}`).join("\n");
}

/**
 * Modern acceptance items (`meta.acceptance`, a string list) → plain bullets.
 *
 * There is no per-item checked state here, so none is invented; an imported
 * card's `meta.acceptance_legacy` keeps its checkboxes through
 * `renderAcceptanceBlock`. `escapeInline` keeps one criterion on one line, so a
 * newline in the text cannot inject a second bullet or a heading.
 *
 * @param {unknown[]} items
 */
export function renderAcceptanceList(items) {
  return items.map((item) => `- ${escapeInline(item)}`).join("\n");
}

// ---------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------

/** Escape a body so it survives one line of markdown. */
export function escapeInline(text) {
  return String(text).replace(/\r\n/g, "\n").replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

/** The inverse of `escapeInline`. */
export function unescapeInline(text) {
  return String(text).replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
}

/**
 * `- <ts> · <kind> · <author> — <body>`
 *
 * The team's cards are hand-written, so a `## Comments` section can carry a
 * line that is not a comment: a wrapped body continuation, a stray bullet, a
 * table row. A malformed line is recorded as a notice and skipped; every
 * well-formed comment is kept and the card is not aborted.
 *
 * @param {string} text
 * @param {{notices?: object[], section?: string}} [options]
 */
export function parseCommentsBlock(text, options = {}) {
  const section = options.section ?? "Comments";
  const notices = options.notices ?? null;
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const comments = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const notice = () => {
      if (notices !== null) notices.push({ section, line: i + 1, text: trimmed });
    };
    const match = /^-\s*(.*)$/.exec(trimmed);
    if (match === null) {
      notice();
      continue;
    }
    const rest = match[1];
    const authorAt = rest.indexOf(AUTHOR_SEP);
    if (authorAt === -1) {
      notice();
      continue;
    }
    const head = rest.slice(0, authorAt);
    const body = rest.slice(authorAt + AUTHOR_SEP.length);
    const parts = head.split(FIELD_SEP);
    if (parts.length < 3) {
      notice();
      continue;
    }
    comments.push({
      ts: parts[0].trim(),
      kind: parts[1].trim(),
      authorId: parts.slice(2).join(FIELD_SEP).trim(),
      body: unescapeInline(body).replace(/\s+$/, ""),
    });
  }
  return comments;
}

/** @param {{ts: string, kind: string, authorId: string, body: string}[]} comments */
export function renderCommentsBlock(comments) {
  return comments
    .map((comment) => `- ${comment.ts}${FIELD_SEP}${comment.kind}${FIELD_SEP}${comment.authorId}${AUTHOR_SEP}${escapeInline(comment.body)}`)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

const SESSION_FIELDS = ["seg", "owner", "owner_kind", "id", "goal", "phase", "status", "pid"];

/**
 * The goal is free prose inside a line whose fields are separated by ` · `, so
 * it gets its own escape set. One pass, because a two-pass backslash escape
 * would corrupt a literal `·`: `\\` is handled by the same regex as `\\n`.
 */
const SESSION_ESCAPES = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "·": "\\u00b7" };
const SESSION_UNESCAPES = { "\\\\": "\\", "\\n": "\n", "\\r": "\r", "\\u00b7": "·" };

/**
 * Escape a value so it stays inside one ` · `-separated field.
 * @param {string} text
 */
export function escapeField(text) {
  return String(text).replace(/[\\\n\r·]/g, (ch) => SESSION_ESCAPES[ch]);
}

/** @param {string} text */
function unescapeSessionField(text) {
  return String(text).replace(/\\(?:u00b7|n|r|\\)/g, (match) => SESSION_UNESCAPES[match]);
}

/**
 * `- seg:x · owner:y · owner_kind:z · id:<uuid> · goal:g · phase:p · status:s · pid:n · <ts>`
 *
 * Tolerant like its siblings. A real card keeps the unedited template
 * placeholder comment in `## Sessions` (11 of the M5 drill's cards did), and a
 * hand-written card can carry a comment-shaped line where a session record was
 * meant. A blank line, an HTML comment (single line or spanning several), or
 * any line that is not a well-formed session record is recorded as a notice and
 * skipped — one stray line never aborts the whole card, and nothing is dropped
 * silently.
 *
 * @param {string} text
 * @param {{notices?: object[], section?: string}} [options] `notices`, when
 *   given, collects `{section, line, text}` for every tolerated line.
 */
export function parseSessionsBlock(text, options = {}) {
  const section = options.section ?? "Sessions";
  const notices = options.notices ?? null;
  const sessions = [];
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  let inComment = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const notice = () => {
      if (notices !== null) notices.push({ section, line: i + 1, text: trimmed });
    };
    // An HTML comment — the template placeholder, or a comment block that spans
    // several lines — is not a session record.
    if (inComment) {
      if (trimmed.includes("-->")) inComment = false;
      notice();
      continue;
    }
    if (trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) inComment = true;
      notice();
      continue;
    }
    const match = /^-\s*(.*)$/.exec(trimmed);
    if (match === null) {
      notice();
      continue;
    }
    const parts = match[1].split(FIELD_SEP);
    const last = parts.at(-1).trim();
    if (!/^\d{4}-\d{2}-\d{2}T/.test(last)) {
      notice();
      continue;
    }
    const entry = { ts: last };
    let wellFormed = true;
    for (const part of parts.slice(0, -1)) {
      const colon = part.indexOf(":");
      if (colon === -1) {
        wellFormed = false;
        break;
      }
      const name = part.slice(0, colon).trim();
      if (!SESSION_FIELDS.includes(name)) {
        wellFormed = false;
        break;
      }
      const value = part.slice(colon + 1).trim();
      entry[name] = name === "goal" ? unescapeSessionField(value) : value;
    }
    if (!wellFormed) {
      notice();
      continue;
    }
    for (const field of SESSION_FIELDS) if (entry[field] === undefined) entry[field] = "";
    sessions.push(entry);
  }
  return sessions;
}

/** @param {{seg: string, owner: string, ownerKind?: string, owner_kind?: string, sessionId: string, goal?: string|null, phase?: string|null, status: string, pid?: number|null, ts: string}[]} sessions */
export function renderSessionsBlock(sessions) {
  return sessions
    .map((session) =>
      `- ${[
        `seg:${session.seg}`,
        `owner:${session.owner}`,
        // The parser produces `owner_kind`; database rows produce `ownerKind`.
        `owner_kind:${session.ownerKind ?? session.owner_kind ?? ""}`,
        // The parser produces `id`; rows from the database produce `sessionId`.
        `id:${session.sessionId ?? session.id ?? ""}`,
        `goal:${escapeField(session.goal ?? "")}`,
        `phase:${session.phase ?? ""}`,
        `status:${session.status}`,
        `pid:${session.pid ?? ""}`,
        session.ts,
      ].join(FIELD_SEP)}`,
    )
    .join("\n");
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/**
 * One ` · `-separated field list per attachment row.
 *
 * The filename is escaped with `escapeField` so a hand-named file cannot inject
 * a heading, a new record, or split the line on ` · `. `comment_id` is appended
 * only when the attachment belongs to a comment — the common case is a
 * card-level file.
 *
 * @param {{id: string, filename: string, contentType?: string|null, size: number, commentId?: string|null, createdAt: string}[]} attachments
 */
export function renderAttachmentsBlock(attachments) {
  return attachments
    .map((attachment) => {
      const fields = [
        `id:${attachment.id}`,
        `filename:${escapeField(attachment.filename)}`,
        `type:${escapeField(attachment.contentType ?? "")}`,
        `size:${attachment.size}`,
        `created_at:${attachment.createdAt}`,
      ];
      if (attachment.commentId !== null && attachment.commentId !== undefined) {
        fields.push(`comment_id:${attachment.commentId}`);
      }
      return `- ${fields.join(FIELD_SEP)}`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const REPORT_HEADING = /^###\s+R(\d+)(?:\s*·\s*(.*?))?(?:\s*·\s*(.*))?$/;
const SUB_BLOCK = /^(acceptance|evidence|leftovers):\s*$/;

/**
 * Parse the `## Report` section: either the single legacy body (round 1) or one
 * `### R<n> · <ts> · <author>` block per round.
 *
 * The shapes inside a block are as unforgiving as the schema, but real cards
 * are not: a report's acceptance sub-block can carry a markdown table row or a
 * nested bullet, and an evidence sub-block can carry an anchor kind this reader
 * does not know. Those lines are recorded as notices and skipped rather than
 * aborting the whole card. A block with **no** acceptance items and **no**
 * evidence anchors is flagged `narrative: true` so the importer can map a
 * historical free-form report (fix ②) instead of rejecting it.
 *
 * @param {string} text
 * @param {{notices?: object[], section?: string}} [options]
 * @returns {object[]} one entry per round, in order
 */
export function parseReportBlock(text, options = {}) {
  const notices = options.notices ?? null;
  const section = options.section ?? "Report";
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let current = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = REPORT_HEADING.exec(line.trim());
    if (heading !== null) {
      if (current !== null) blocks.push(current);
      current = { round: Number(heading[1]), ts: heading[2]?.trim() ?? null, authorId: heading[3]?.trim() ?? null, lines: [] };
      continue;
    }
    if (current === null) {
      if (line.trim() === "") continue;
      current = { round: 1, ts: null, authorId: null, lines: [] };
    }
    current.lines.push({ text: line, line: i + 1 });
  }
  if (current !== null) blocks.push(current);

  return blocks.map((block) => parseReportBody(block, { notices, section }));
}

function parseReportBody(block, options = {}) {
  const notices = options.notices ?? null;
  const section = options.section ?? "Report";
  const blockNotices = [];
  const record = (lineNo, raw) => {
    const notice = { section, line: lineNo, text: String(raw).trim() };
    blockNotices.push(notice);
    if (notices !== null) notices.push(notice);
  };

  const acceptance = [];
  const evidence = [];
  const conclusion = [];
  let leftovers = "";
  let mode = "conclusion";
  let isRollup = null;

  for (const entry of block.lines) {
    const text = typeof entry === "string" ? entry : entry.text;
    const lineNo = typeof entry === "string" ? 0 : entry.line;
    const trimmed = text.trim();
    // 0033 — the block's own markers, before any prose. Recognised only in the
    // conclusion mode so an acceptance item can never be mistaken for one.
    if (mode === "conclusion" && trimmed === "rollup: yes") {
      isRollup = true;
      continue;
    }
    // 0035 removed report provenance, but cards exported before it still carry
    // this line. Swallow it instead of reading it as conclusion prose; it is not
    // reproduced on the next export.
    if (mode === "conclusion" && trimmed === "origin: import") {
      continue;
    }
    if (SUB_BLOCK.test(trimmed)) {
      mode = SUB_BLOCK.exec(trimmed)[1];
      continue;
    }
    if (trimmed === "") {
      if (mode === "conclusion") conclusion.push("");
      else if (mode === "leftovers") leftovers += "\n";
      continue;
    }
    if (mode === "conclusion") {
      const item = /^-\s*\[([a-z_]+)\]\s*(.*)$/.exec(trimmed);
      if (item !== null) {
        mode = "acceptance";
        acceptance.push(splitNote(item[1], item[2]));
        continue;
      }
      conclusion.push(trimmed);
      continue;
    }
    if (mode === "acceptance") {
      const item = /^-\s*\[([a-z_]+)\]\s*(.*)$/.exec(trimmed);
      if (item === null) {
        record(lineNo, text);
        continue;
      }
      acceptance.push(splitNote(item[1], item[2]));
      continue;
    }
    if (mode === "evidence") {
      if (trimmed.startsWith("leftovers:")) {
        mode = "leftovers";
        leftovers += trimmed.slice("leftovers:".length).trim();
        continue;
      }
      try {
        evidence.push(parseEvidenceLine(trimmed));
      } catch {
        record(lineNo, text);
      }
      continue;
    }
    if (mode === "leftovers") leftovers += `${leftovers === "" ? "" : "\n"}${trimmed}`;
  }

  return {
    round: block.round,
    ts: block.ts,
    authorId: block.authorId,
    conclusion: conclusion.join("\n").trim(),
    acceptance,
    evidence,
    leftovers: leftovers.trim() === "" ? null : leftovers.trim(),
    // No structured fields at all → a historical free-form narrative (fix ②).
    narrative: acceptance.length === 0 && evidence.length === 0,
    // Only when the block carried the marker, so an old card round-trips to the
    // same object it parsed from.
    ...(isRollup === null ? {} : { isRollup }),
    notices: blockNotices,
  };
}

function splitNote(status, rest) {
  const at = rest.indexOf(" — ");
  const head = at === -1 ? rest : rest.slice(0, at);
  const note = at === -1 ? null : rest.slice(at + 3);
  // 0033 — ` · ref: <child>` is a rollup item's join key, not prose. It sits
  // between the text and the note, exactly where the renderer puts it.
  const refAt = head.lastIndexOf(" · ref: ");
  const ref = refAt === -1 ? null : head.slice(refAt + " · ref: ".length).trim();
  const text = refAt === -1 ? head : head.slice(0, refAt);
  return {
    status,
    text: text.trim(),
    ...(ref === null || ref === "" ? {} : { ref }),
    ...(note === null ? {} : { note: note.trim() }),
  };
}

function parseEvidenceLine(line) {
  const rest = line.replace(/^-\s*/, "");
  const [kind, ...tail] = rest.split(" ");
  if (!EVIDENCE_KINDS.includes(kind)) {
    throw new DomainError(ERROR_CODE.MD_PARSE_ERROR, {
      message: `unknown evidence anchor ${JSON.stringify(kind)}`,
      details: { section: "Report", allowed: EVIDENCE_KINDS, found: line },
    });
  }
  const remainder = tail.join(" ");
  if (kind === EVIDENCE_KIND.COMMIT) return { kind, sha: remainder.trim() };
  if (kind === EVIDENCE_KIND.PATH) return { kind, path: remainder.trim() };
  if (kind === EVIDENCE_KIND.COVERAGE) {
    const [lines, scope] = remainder.split(" · ");
    return { kind, lines: Number(lines), ...(scope === undefined ? {} : { scope: scope.trim() }) };
  }
  const match = /^exit\s+(-?\d+)\s*·\s*(.*)$/.exec(remainder.trim());
  if (match === null) {
    throw new DomainError(ERROR_CODE.MD_PARSE_ERROR, {
      message: `command anchors look like 'command exit 0 · <cmd>': ${JSON.stringify(line)}`,
      details: { section: "Report", found: line },
    });
  }
  return { kind: EVIDENCE_KIND.COMMAND, exit_code: Number(match[1]), cmd: match[2].trim() };
}

/**
 * @param {{round: number, ts: string, authorId: string, conclusion: string, acceptance: object[], evidence: object[], leftovers: string|null}[]} reports
 */
export function renderReportBlock(reports) {
  const chunks = [];
  for (const report of reports) {
    chunks.push(`### R${report.round} · ${report.ts} · ${report.authorId}`);
    chunks.push("");
    // 0033 — the one fact a reader cannot infer from the content. (0035 removed
    // `origin`; an old card's line is parsed and ignored, never re-emitted.)
    if (report.isRollup === true) chunks.push("rollup: yes");
    if (report.isRollup === true) chunks.push("");
    if (report.conclusion.trim() !== "") {
      chunks.push(report.conclusion.trim());
      chunks.push("");
    }
    if (report.acceptance.length > 0) {
      chunks.push("acceptance:");
      for (const item of report.acceptance) {
        const status = ACCEPTANCE_STATUSES.includes(item.status) ? item.status : ACCEPTANCE_STATUS.NOT_MET;
        const ref = typeof item.ref === "string" && item.ref.trim() !== "" ? ` · ref: ${item.ref}` : "";
        chunks.push(`- [${status}] ${item.text}${ref}${item.note ? ` — ${item.note}` : ""}`);
      }
      chunks.push("");
    }
    if (report.evidence?.items !== undefined && report.evidence.items.length > 0) {
      chunks.push("evidence:");
      for (const anchor of report.evidence.items) chunks.push(renderEvidenceLine(anchor));
      chunks.push("");
    }
    if (report.leftovers !== null && report.leftovers !== undefined && report.leftovers !== "") {
      chunks.push(`leftovers: ${report.leftovers}`);
      chunks.push("");
    }
  }
  return chunks.join("\n").trimEnd();
}

function renderEvidenceLine(anchor) {
  switch (anchor.kind) {
    case EVIDENCE_KIND.COMMIT:
      return `- commit ${anchor.sha}`;
    case EVIDENCE_KIND.PATH:
      return `- path ${anchor.path}`;
    case EVIDENCE_KIND.COMMAND:
      return `- command exit ${anchor.exit_code} · ${anchor.cmd}`;
    case EVIDENCE_KIND.COVERAGE:
      return `- coverage ${anchor.lines}${anchor.scope ? ` · ${anchor.scope}` : ""}`;
    default:
      throw new DomainError(ERROR_CODE.REPORT_INVALID, {
        message: `cannot render evidence anchor ${JSON.stringify(anchor.kind)}`,
        details: { anchor },
      });
  }
}
