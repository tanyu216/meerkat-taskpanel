/**
 * The applied-rejection record has one shape and one reader.
 *
 * Two contracts in one file:
 *
 *   * **The shape** — every applied rework rejection posts exactly one `change`
 *     comment whose first line is `VERDICT: REJECT (review <ref>, round <round>).`
 *     The executor (`runners.mjs`) composes that line with
 *     `formatRejectRecordLine`; the guard counts it through
 *     `comments.countAppliedRejections`. The prefix and the formatter live in
 *     `foundation/reject-record.mjs`, and this test pins them to each other — a
 *     shape edit that splits the composer from the counter is the drift this
 *     file exists to catch.
 *
 *   * **The reader** — the rework budget's row counter (`meta.review_rejects`)
 *     is a migration mirror: the guard reads the record rows through
 *     `reviewRejectEpoch` alone. This test is the guard against a second
 *     interpreter of that key reappearing, exactly as
 *     `handoff-round-readers.test.mjs` guards its marker.
 *
 * The writer side is exempt on purpose: `runners.mjs` writes the mirror and
 * composes the record line through the one formatter, but interprets nothing.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  REJECT_RECORD_PREFIX,
  formatRejectRecordLine,
} from "../../src/foundation/reject-record.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** The reader itself — the one place the mirror is still interpreted. */
const ALLOW = new Set(["src/core/domain/workflow.mjs"]);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) out.push(...walk(path));
    else if (entry.endsWith(".mjs")) out.push(path);
  }
  return out;
}

/** The two shapes that interpreted the mirror before the record read existed. */
const INTERPRETATIONS = [
  /\b(?:intOrNull|Number|intOrZero)\s*\(\s*(?:task\??\.|original\??\.)?meta\??\.review_rejects\b/,
  /\bmeta\??\.review_rejects\b\s*(?:===|!==|==|!=|>=|<=|>|<)/,
];

describe("applied-rejection record", () => {
  it("keeps the prefix and the formatter one shape", () => {
    const line = formatRejectRecordLine({ reviewRef: "TP-0001", round: 3 });
    assert.equal(line, "VERDICT: REJECT (review TP-0001, round 3).");
    assert.ok(line.startsWith(REJECT_RECORD_PREFIX), "the formatter output must carry the prefix");

    // The annotation a counter reads is exactly the prefix: a body that merely
    // starts with it is a record row, whatever the findings below it say.
    assert.equal(REJECT_RECORD_PREFIX, "VERDICT: REJECT (review ");
  });

  it("only reviewRejectEpoch interprets the meta.review_rejects mirror", () => {
    const offenders = [];
    for (const file of walk(join(ROOT, "src"))) {
      const rel = relative(ROOT, file);
      if (ALLOW.has(rel)) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (INTERPRETATIONS.some((pattern) => pattern.test(lines[i]))) {
          offenders.push(`${rel}:${i + 1}`);
        }
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `a second reader of meta.review_rejects appeared; the guard reads the record rows through
       reviewRejectEpoch alone — route the new read through it`
        .replace(/\n\s+/g, " "),
    );
  });
});
