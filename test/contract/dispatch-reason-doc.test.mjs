/**
 * The dispatch reject codes, as the frozen documents state them (TP-0601).
 *
 * `docs/scheduling.md` is the operator's table of the rejection vocabulary; `wire.md`'s
 * `meta` row is where a held card's `loop_hold_code` crosses the card wire. This test pins
 * the two to the code — the enum is the authority, the documents answer to it, exactly as
 * `md-blocked-reason.test.mjs` pins the blocked-reason page.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { DISPATCH_REJECT_REASON } from "../../src/foundation/loop-state.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SCHEDULING = readFileSync(join(ROOT, "docs/scheduling.md"), "utf8");
const WIRE = readFileSync(
  join(ROOT, "skills/meerkat-cli/references/schema/wire.md"),
  "utf8",
);
const ADR = readFileSync(
  join(ROOT, "docs/adr/0046-dispatch-reject-codes-are-decided-at-the-branch.md"),
  "utf8",
);

/** The codes in the scheduling.md rejection table, first column. */
function tableCodes(doc) {
  const start = doc.indexOf("### Dispatch rejection codes");
  assert.notEqual(start, -1, "scheduling.md has the rejection-codes section");
  const stop = doc.indexOf("## Where the supervisor runs", start);
  assert.notEqual(stop, -1, "the section ends where the supervisor section begins");
  return [...doc.slice(start, stop).matchAll(/^\| `([A-Z][A-Z0-9_]*)` \|/gm)].map((m) => m[1]);
}

describe("dispatch reject reason — the documents answer to the enum", () => {
  it("the scheduling.md table names exactly the enum members, in the enum's order", () => {
    const members = Object.values(DISPATCH_REJECT_REASON);
    const documented = tableCodes(SCHEDULING);
    assert.deepEqual([...documented].sort(), [...members].sort(), "one row per member, no extras");
    // The order is the enum's: admission, dispatch, session recovery, then gating — the
    // table is the reading order an operator scans.
    assert.deepEqual(documented, members, "the table keeps the enum's order");
  });

  it("wire.md's meta row names the loop-hold marker the card carries", () => {
    const metaRow = WIRE.split("\n").find((line) => line.startsWith("| `meta` |"));
    assert.notEqual(metaRow, undefined, "wire.md has a meta row");
    assert.match(metaRow, /`loop_hold_code`/, "the marker is named on the wire");
    assert.match(metaRow, /`loop_hold_at`/, "the crash witness is named beside it");
    assert.match(metaRow, /DISPATCH_REJECT_REASON/, "the vocabulary is cited, not re-spelled");
  });

  it("the ADR states the branch-point rule and the fallback", () => {
    assert.match(ADR, /decides the refusal|at the branch that decides/i);
    assert.match(ADR, /ADMISSION_FAILED/);
    assert.match(ADR, /DISPATCH_REJECT_REASON/);
  });
});
