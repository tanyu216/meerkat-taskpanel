/**
 * Step 10: report content validation (card A8, V7).
 *
 * One reject case per rule, each asserting the exact `issues[].path` — an agent
 * fixing a rejected report should be told *which field* to fix, not that
 * "something was invalid".
 */

import assert from "node:assert/strict";
import test, { describe, it } from "node:test";

import {
  REPORT_MAX_BYTES,
  REPORT_MAX_CONCLUSION_CHARS,
  REPORT_MAX_ITEMS,
  ROLLUP_NO_EVIDENCE_NOTE,
} from "../../../src/foundation/constants.mjs";
import {
  OPEN_ACCEPTANCE_STATUSES,
  acceptanceFromJson,
  boundEvidence,
  evidenceFromJson,
  evidenceHasCommand,
  normalizeImportedReport,
  normalizeReportCreate,
  reportFromRow,
  representativeAnchor,
  serializeAcceptance,
  serializeEvidence,
  validateReport,
} from "../../../src/core/domain/report.mjs";

const NOW = "2026-10-08T00:00:00.000Z";
const CONTEXT = { taskRound: 1, now: NOW };

/** A minimal report that passes. `overrides` replaces top-level keys. */
function good(overrides = {}) {
  return {
    conclusion: "M1 core is implemented and verified.",
    acceptance: [{ text: "domain has no Node I/O", status: "met", note: "purity test" }],
    evidence: [{ kind: "commit", sha: "dcd7d15" }],
    author: { kind: "agent", id: "linus" },
    ...overrides,
  };
}

/** @returns {string[]} the issue paths, in order */
function paths(input, context = {}) {
  const report = { ...good(), ...input };
  const result = validateReport(report, { ...CONTEXT, ...context });
  assert.equal(result.ok, false, "expected the report to be rejected");
  return result.issues.map((issue) => issue.path);
}

describe("domain/report — conclusion", () => {
  it("accepts a well-formed report", () => {
    const result = validateReport(good(), CONTEXT);
    assert.equal(result.ok, true);
    assert.deepEqual(result.issues, []);
    assert.equal(result.report.conclusion, "M1 core is implemented and verified.");
    assert.equal(result.report.round, 1, "the round defaults to the task's current round");
  });

  it("rejects an empty, blank or over-long conclusion", () => {
    assert.deepEqual(paths({ conclusion: "" }), ["conclusion"]);
    assert.deepEqual(paths({ conclusion: "   " }), ["conclusion"]);
    assert.deepEqual(paths({ conclusion: null }), ["conclusion"]);
    assert.deepEqual(paths({ conclusion: "x".repeat(REPORT_MAX_CONCLUSION_CHARS + 1) }), ["conclusion"]);
  });
});

describe("domain/report — acceptance", () => {
  it("requires an array with at least one criterion", () => {
    assert.deepEqual(paths({ acceptance: undefined }), ["acceptance"]);
    assert.deepEqual(paths({ acceptance: "met" }), ["acceptance"]);
    assert.deepEqual(paths({ acceptance: [] }), ["acceptance"]);
  });

  it("requires text and a known status on every item", () => {
    assert.deepEqual(paths({ acceptance: [{}] }), ["acceptance[0].text", "acceptance[0].status"]);
    assert.deepEqual(paths({ acceptance: [{ text: "x", status: "done" }] }), ["acceptance[0].status"]);
    assert.deepEqual(paths({ acceptance: [{ text: "", status: "met" }] }), ["acceptance[0].text"]);
    assert.deepEqual(paths({ acceptance: [null] }), ["acceptance[0]"]);
    assert.deepEqual(paths({ acceptance: [{ text: "x", status: "met", note: 7 }] }), [
      "acceptance[0].note",
    ]);
  });

  it("accepts the four statuses; not_applicable needs a note", () => {
    for (const status of ["met", "partial", "not_met"]) {
      const report = good({ acceptance: [{ text: "x", status }] });
      if (status === "partial" || status === "not_met") report.leftovers = "still open";
      assert.equal(validateReport(report, CONTEXT).ok, true, status);
    }
    assert.equal(
      validateReport(good({ acceptance: [{ text: "x", status: "not_applicable" }] }), CONTEXT).ok,
      false,
    );
    assert.equal(
      validateReport(
        good({ acceptance: [{ text: "x", status: "not_applicable", note: "canceled by the operator" }] }),
        CONTEXT,
      ).ok,
      true,
    );
  });

  it("rejects more than the item cap", () => {
    const many = Array.from({ length: REPORT_MAX_ITEMS + 1 }, (_, i) => ({ text: `c${i}`, status: "met" }));
    assert.deepEqual(paths({ acceptance: many }), ["acceptance"]);
  });
});

describe("domain/report — evidence anchors", () => {
  it("requires at least one anchor", () => {
    assert.deepEqual(paths({ evidence: undefined }), ["evidence"]);
    assert.deepEqual(paths({ evidence: [] }), ["evidence"]);
    assert.deepEqual(paths({ evidence: "commit" }), ["evidence"]);
  });

  it("accepts each of the four anchor kinds", () => {
    const anchors = [
      { kind: "commit", sha: "a".repeat(40) },
      { kind: "commit", sha: "0123456" },
      { kind: "path", path: "src/core/domain/report.mjs" },
      { kind: "command", cmd: "node --test test/contract", exit_code: 0 },
      { kind: "coverage", lines: 92.5, scope: "src/core/**" },
    ];
    for (const anchor of anchors) {
      assert.equal(validateReport(good({ evidence: [anchor] }), CONTEXT).ok, true, JSON.stringify(anchor));
    }
  });

  it("rejects an anchor with a missing or unknown kind", () => {
    assert.deepEqual(paths({ evidence: [{ sha: "abc1234" }] }), ["evidence[0].kind"]);
    assert.deepEqual(paths({ evidence: [{ kind: "screenshot", path: "x.png" }] }), ["evidence[0].kind"]);
    assert.deepEqual(paths({ evidence: [null] }), ["evidence[0]"]);
  });

  it("pins the required fields of each anchor kind", () => {
    assert.deepEqual(paths({ evidence: [{ kind: "commit", sha: "ZZZ" }] }), ["evidence[0].sha"]);
    assert.deepEqual(paths({ evidence: [{ kind: "commit", sha: "abc" }] }), ["evidence[0].sha"]);
    assert.deepEqual(paths({ evidence: [{ kind: "commit", sha: "ABCDEF1" }] }), ["evidence[0].sha"]);
    assert.deepEqual(paths({ evidence: [{ kind: "path", path: "  " }] }), ["evidence[0].path"]);
    assert.deepEqual(paths({ evidence: [{ kind: "command", cmd: "node --test" }] }), [
      "evidence[0].exit_code",
    ]);
    assert.deepEqual(paths({ evidence: [{ kind: "command", cmd: "", exit_code: 1.5 }] }), [
      "evidence[0].cmd",
      "evidence[0].exit_code",
    ]);
    assert.deepEqual(paths({ evidence: [{ kind: "coverage", lines: 101 }] }), ["evidence[0].lines"]);
    assert.deepEqual(paths({ evidence: [{ kind: "coverage", lines: "high" }] }), ["evidence[0].lines"]);
    assert.deepEqual(paths({ evidence: [{ kind: "coverage", lines: 50, scope: 7 }] }), [
      "evidence[0].scope",
    ]);
  });

  it("rejects more than the anchor cap", () => {
    const many = Array.from({ length: REPORT_MAX_ITEMS + 1 }, () => ({ kind: "path", path: "x" }));
    assert.deepEqual(paths({ evidence: many }), ["evidence"]);
  });
});

describe("domain/report — leftovers and author", () => {
  it("demands leftovers whenever something is partial or not met", () => {
    for (const status of OPEN_ACCEPTANCE_STATUSES) {
      assert.deepEqual(paths({ acceptance: [{ text: "x", status }] }), ["leftovers"]);
      assert.deepEqual(paths({ acceptance: [{ text: "x", status }], leftovers: "  " }), ["leftovers"]);
      assert.equal(
        validateReport(
          good({ acceptance: [{ text: "x", status }], leftovers: "container run pending" }),
          CONTEXT,
        ).ok,
        true,
        status,
      );
    }
    assert.equal(validateReport(good({ acceptance: [{ text: "x", status: "met" }] }), CONTEXT).ok, true);
    assert.deepEqual(paths({ leftovers: 42 }), ["leftovers"]);
  });

  it("requires a named author", () => {
    assert.deepEqual(paths({ author: undefined }), ["author"]);
    assert.deepEqual(paths({ author: { id: "linus" } }), ["author.kind"], "a missing kind is refused");
    assert.deepEqual(paths({ author: { kind: "agent" } }), ["author.id"]);
    // An *unfamiliar* kind is not an error: `robot` is a name this end has no
    // business editing, so only the empty id is wrong.
    assert.deepEqual(paths({ author: { kind: "robot", id: "" } }), ["author.id"]);
    assert.deepEqual(paths({ author: { kind: "  ", id: "x" } }), ["author.kind"], "blank is not a kind");
    // ...and a *platform* is a kind, so this report is accepted outright. (Read
    // through `validateReport` rather than `paths`, which asserts a rejection.)
    const platform = validateReport(
      { ...good(), author: { kind: "claude", id: "linus" } },
      CONTEXT,
    );
    assert.equal(platform.ok, true, platform.ok ? "" : JSON.stringify(platform.issues));
  });

  it("returns every problem at once", () => {
    const report = { conclusion: "", acceptance: [], evidence: [], author: null };
    const result = validateReport(report, CONTEXT);
    assert.deepEqual(
      result.issues.map((i) => i.path),
      ["conclusion", "acceptance", "evidence", "author"],
    );
    assert.equal(validateReport(null, CONTEXT).ok, false);
  });
});

describe("domain/report — round", () => {
  it("rejects a round that is not the current delivery round (F3)", () => {
    assert.throws(() => normalizeReportCreate(good({ round: 2 }), CONTEXT), (err) => {
      assert.equal(err.code, "REPORT_ROUND_MISMATCH");
      assert.equal(err.http, 409);
      assert.deepEqual(err.details, { field: "round", received: 2, taskRound: 1 });
      return true;
    });
    assert.equal(normalizeReportCreate(good({ round: 1 }), CONTEXT).round, 1);
    assert.equal(normalizeReportCreate(good(), { ...CONTEXT, taskRound: 3 }).round, 3);
  });
});

describe("domain/report — normalizeImportedReport (the relaxed read path)", () => {
  const narrative = {
    conclusion: "A free-form narrative that predates the structured report schema.",
    acceptance: [],
    evidence: [],
    author: { kind: "agent", id: "unknown" },
  };

  it("permits an empty acceptance and evidence, fabricating nothing", () => {
    const report = normalizeImportedReport(narrative, CONTEXT);
    assert.equal(report.conclusion, narrative.conclusion);
    assert.deepEqual(report.acceptance, []);
    assert.equal(report.acceptanceJson, "[]");
    assert.equal(report.evidenceJson, "[]");
    assert.deepEqual(report.evidence, { items: [], truncated: false, note: null });
    assert.equal(report.truncated, false);
    assert.equal(report.createdAt, NOW);
    assert.equal(report.round, 1);
  });

  it("still validates types, the author and the round", () => {
    assert.throws(() => normalizeImportedReport({ ...narrative, conclusion: "" }, CONTEXT), (err) => {
      assert.equal(err.code, "REPORT_INVALID");
      assert.deepEqual(err.details.issues, [{ path: "conclusion", message: "conclusion must be a non-empty string" }]);
      return true;
    });
    // A *blank* kind is the malformed case now — `nope` is a name this end has no
    // business editing, and refusing it was the closed vocabulary talking.
    assert.throws(
      () => normalizeImportedReport({ ...narrative, author: { kind: "  ", id: "x" } }, CONTEXT),
      (err) => err.code === "REPORT_INVALID",
    );
    assert.throws(() => normalizeImportedReport({ ...narrative, round: 2 }, CONTEXT), (err) => {
      assert.equal(err.code, "REPORT_ROUND_MISMATCH");
      return true;
    });
  });

  it("does NOT weaken the gate: normalizeReportCreate still rejects the same payload", () => {
    assert.throws(() => normalizeReportCreate(narrative, CONTEXT), (err) => {
      assert.equal(err.code, "REPORT_INVALID");
      assert.deepEqual(
        err.details.issues.map((issue) => issue.path),
        ["acceptance", "evidence"],
      );
      return true;
    });
  });
});

describe("domain/report — bounds and truncation", () => {
  it("wraps validateReport failures in REPORT_INVALID with the issue list", () => {
    assert.throws(() => normalizeReportCreate({ ...good(), conclusion: "" }, CONTEXT), (err) => {
      assert.equal(err.code, "REPORT_INVALID");
      assert.equal(err.http, 422);
      assert.deepEqual(err.details.issues, [{ path: "conclusion", message: "conclusion must be a non-empty string" }]);
      return true;
    });
  });

  it("truncates an oversized payload and marks it, instead of failing", () => {
    const big = {
      ...good(),
      acceptance: [{ text: "criterion", status: "met", note: "n".repeat(REPORT_MAX_BYTES) }],
      evidence: [{ kind: "path", path: "p".repeat(REPORT_MAX_BYTES) }],
    };
    assert.equal(validateReport(big, CONTEXT).ok, true, "bounds are not a validation failure");

    const report = normalizeReportCreate(big, CONTEXT);
    assert.equal(report.truncated, true);
    assert.equal(report.evidence.truncated, true);
    assert.match(report.evidence.note, new RegExp(String(REPORT_MAX_BYTES)));
    assert.match(report.evidence.items[0].path, /…$/, "long strings are shortened");
    assert.equal(report.acceptance[0].note, undefined, "prose is dropped before evidence");

    // 0032's invariant outranks the size saving: a not_applicable note must
    // survive truncation, or the report could never be written.
    const notApplicable = normalizeReportCreate(
      {
        ...good(),
        acceptance: [
          { text: "criterion", status: "not_applicable", note: "n".repeat(REPORT_MAX_BYTES) },
        ],
        evidence: [{ kind: "path", path: "p".repeat(REPORT_MAX_BYTES) }],
      },
      CONTEXT,
    );
    assert.equal(typeof notApplicable.acceptance[0].note, "string");
    assert.match(notApplicable.acceptance[0].note, /…$/, "shortened, not dropped");
    const size =
      new TextEncoder().encode(report.acceptanceJson).length +
      new TextEncoder().encode(report.evidenceJson).length;
    assert.ok(size <= REPORT_MAX_BYTES, `still ${size} bytes`);
  });

  it("refuses a payload that cannot be shrunk under the cap", () => {
    const many = Array.from({ length: REPORT_MAX_ITEMS }, (_, i) => ({
      kind: "path",
      path: `${i}-`.padEnd(2000, "x"),
    }));
    // The acceptance list is never dropped, so a cap smaller than it is fatal.
    assert.throws(
      () => normalizeReportCreate(good({ evidence: many }), { ...CONTEXT, maxBytes: 20 }),
      (err) => {
        assert.equal(err.code, "REPORT_TOO_LARGE");
        assert.equal(err.http, 413);
        return true;
      },
    );
    // ...and truncation may not empty the evidence list either.
    assert.throws(
      () => normalizeReportCreate(good({ evidence: many }), { ...CONTEXT, maxBytes: 250 }),
      (err) => err.code === "REPORT_TOO_LARGE",
    );
    const bounded = boundEvidence(
      [],
      Array.from({ length: REPORT_MAX_ITEMS }, () => ({ kind: "path", path: "y".repeat(500) })),
      { maxBytes: 50 },
    );
    assert.equal(bounded.fits, false);
    assert.deepEqual(bounded.evidence, [], "nothing fits, so nothing is kept");
  });

  it("keeps a met item's claim note when the payload must shrink", () => {
    const bounded = boundEvidence(
      [{ text: "criterion", status: "met", note: `evidence[1] — ${"n".repeat(40_000)}` }],
      [{ kind: "path", path: "p".repeat(40_000) }],
    );
    assert.match(bounded.acceptance[0].note, /^evidence\[1\]/);
    assert.match(bounded.acceptance[0].note, /…$/, "shortened, not dropped");

    // The citation may sit past the truncation point: it is the claim, so the
    // shortened note restates it.
    const trailing = boundEvidence(
      [{ text: "criterion", status: "met", note: `${"n".repeat(40_000)} evidence[2]` }],
      [{ kind: "path", path: "p".repeat(40_000) }],
    );
    assert.match(trailing.acceptance[0].note, /evidence\[2\]$/);

    // The rollup's no-evidence marker is the other load-bearing note: it must
    // survive the same shrink, or a waived child's line would lose its claim.
    const marker = boundEvidence(
      [{ text: "criterion", status: "met", note: `${"n".repeat(40_000)} ${ROLLUP_NO_EVIDENCE_NOTE}` }],
      [{ kind: "path", path: "p".repeat(40_000) }],
    );
    assert.match(marker.acceptance[0].note, new RegExp(`${ROLLUP_NO_EVIDENCE_NOTE}$`));
  });

  it("serialises arrays plainly and truncated payloads as an object", () => {
    assert.equal(serializeAcceptance([{ text: "x", status: "met" }]), '[{"text":"x","status":"met"}]');
    assert.equal(serializeEvidence([{ kind: "commit", sha: "abc1234" }]), '[{"kind":"commit","sha":"abc1234"}]');
    assert.match(serializeEvidence([], { truncated: true, note: "why" }), /"truncated":true/);
  });
});

describe("domain/report — the rollup's representative anchor", () => {
  it("picks the strongest kind: commit > path > command > coverage", () => {
    assert.deepEqual(
      representativeAnchor([
        { kind: "coverage", lines: 91 },
        { kind: "command", cmd: "npm test", exit_code: 0 },
        { kind: "path", path: "src/x.mjs" },
        { kind: "commit", sha: "abc1234" },
      ]),
      { kind: "commit", sha: "abc1234" },
    );
    assert.deepEqual(
      representativeAnchor([
        { kind: "coverage", lines: 91 },
        { kind: "command", cmd: "npm test", exit_code: 0 },
      ]),
      { kind: "command", cmd: "npm test", exit_code: 0 },
    );
  });

  it("keeps the first anchor of the strongest kind and ignores junk", () => {
    assert.deepEqual(
      representativeAnchor([
        { kind: "commit", sha: "abc1234" },
        { kind: "commit", sha: "def5678" },
        null,
        "junk",
        { kind: "unknown" },
      ]),
      { kind: "commit", sha: "abc1234" },
    );
    assert.equal(representativeAnchor([]), null);
    assert.equal(representativeAnchor(undefined), null);
  });
});

describe("domain/report — decoding", () => {
  it("reads both evidence shapes and never throws on junk", () => {
    assert.deepEqual(evidenceFromJson('[{"kind":"path","path":"x"}]'), {
      items: [{ kind: "path", path: "x" }],
      truncated: false,
      note: null,
    });
    const bounded = evidenceFromJson({ truncated: true, items: [{ kind: "path", path: "x" }], note: "n" });
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.note, "n");
    assert.deepEqual(evidenceFromJson("{not json"), { items: [], truncated: false, note: null });
    assert.deepEqual(evidenceFromJson(null), { items: [], truncated: false, note: null });
    assert.deepEqual(acceptanceFromJson('[{"text":"x","status":"met"}]'), [{ text: "x", status: "met" }]);
    assert.deepEqual(acceptanceFromJson("nope"), []);
  });

  it("maps a row to a report DTO", () => {
    const report = reportFromRow({
      id: 1,
      task_id: "task-1",
      round: 2,
      seg: "seg2",
      session_id: "s",
      conclusion: "done",
      acceptance_json: '[{"text":"x","status":"met"}]',
      evidence_json: '[{"kind":"commit","sha":"abc1234"}]',
      leftovers: null,
      author_kind: "agent",
      author_id: "linus",
      source_seq: null,
      created_at: NOW,
    });
    assert.equal(report.taskId, "task-1");
    assert.equal(report.round, 2);
    assert.deepEqual(report.acceptance, [{ text: "x", status: "met" }]);
    assert.deepEqual(report.evidence.items, [{ kind: "commit", sha: "abc1234" }]);
    assert.equal(reportFromRow(null), null);
  });
});

describe("domain/report — reproducible evidence", () => {
  it("counts only a command anchor with an exit code as a run", () => {
    assert.equal(evidenceHasCommand([{ kind: "commit", sha: "abc1234" }]), false);
    assert.equal(evidenceHasCommand([{ kind: "path", path: "src/x.mjs" }]), false);
    assert.equal(evidenceHasCommand([]), false);
    assert.equal(evidenceHasCommand(null), false);
    assert.equal(
      evidenceHasCommand([
        { kind: "path", path: "src/x.mjs" },
        { kind: "command", cmd: "node --test test/x.test.mjs", exit_code: 0 },
      ]),
      true,
    );
    assert.equal(
      evidenceHasCommand([{ kind: "command", cmd: "node --test test/x.test.mjs", exit_code: "0" }]),
      false,
      "an exit code that is not a number is not a run",
    );
  });
});
