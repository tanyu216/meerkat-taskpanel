/**
 * Session telemetry's closed vocabularies and its one normaliser.
 *
 * The plan (§3.2–§3.4, §7.1) fixes the meaning of each field; this suite fixes
 * the refusals, because the CLI, the HTTP body and the repository all depend on
 * the same value being refused with the same code and field.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ROLE_SKILL_SOURCES,
  SESSION_SUMMARY_WINDOW_7D,
  SESSION_SUMMARY_WINDOW_MS,
  SESSION_SUMMARY_WINDOWS,
  TELEMETRY_FIELDS,
  TELEMETRY_LANE_FIELDS,
  TELEMETRY_RESET_FIELDS,
  TOKEN_SOURCES,
  asTelemetryList,
  decodeTelemetryList,
  normalizeSessionSummaryWindow,
  normalizeSessionTelemetry,
} from "../../../src/core/domain/session-telemetry.mjs";

/** Assert a refusal names the field and the code. */
function refuses(fn, field) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, "VALIDATION_FAILED");
    assert.equal(err.details?.field, `telemetry.${field}`);
    return true;
  });
}

describe("domain/session-telemetry — vocabularies", () => {
  it("names the two ways a role skill loads", () => {
    assert.deepEqual([...ROLE_SKILL_SOURCES], ["host-inject", "opener"]);
  });

  it("names the three token provenances", () => {
    assert.deepEqual([...TOKEN_SOURCES], ["runtime-report", "host-measured", "mixed"]);
  });

  it("resets every conversation-scoped field and keeps the lane-scoped ones", () => {
    assert.deepEqual([...TELEMETRY_LANE_FIELDS], ["roleSkill", "roleSkillSource"]);
    assert.equal(TELEMETRY_RESET_FIELDS.includes("usageSession"), false, "the id is replaced, not reset");
    assert.equal(TELEMETRY_RESET_FIELDS.includes("model"), true);
    assert.equal(TELEMETRY_RESET_FIELDS.includes("startedAt"), true);
    assert.equal(TELEMETRY_RESET_FIELDS.includes("activeMs"), true);
    assert.equal(TELEMETRY_RESET_FIELDS.includes("roleSkill"), false);
    assert.deepEqual(
      [...TELEMETRY_RESET_FIELDS].sort(),
      TELEMETRY_FIELDS.filter((f) => f !== "usageSession" && !TELEMETRY_LANE_FIELDS.includes(f)).sort(),
    );
  });
});

describe("domain/session-telemetry — normalise", () => {
  it("treats an absent object as 'no telemetry in this call'", () => {
    assert.equal(normalizeSessionTelemetry(undefined), undefined);
    assert.equal(normalizeSessionTelemetry(null), undefined);
  });

  it("maps the wire shape to the DTO and derives the primary model from the set", () => {
    const out = normalizeSessionTelemetry({
      usage_session: "564e7afe",
      models: ["deepseek-flash", "gpt-4o-mini"],
      role_skill: "linus",
      role_skill_source: "host-inject",
      started_at: "2026-11-24T18:49:49.294Z",
      active_ms: 1260000,
      last_turn_ms: 240000,
      turns: 7,
      runtime_version: "2.1.292",
    });
    assert.deepEqual(out, {
      usageSession: "564e7afe",
      models: ["deepseek-flash", "gpt-4o-mini"],
      model: "deepseek-flash",
      roleSkill: "linus",
      roleSkillSource: "host-inject",
      startedAt: "2026-11-24T18:49:49.294Z",
      activeMs: 1260000,
      lastTurnMs: 240000,
      turns: 7,
      runtimeVersion: "2.1.292",
    });
  });

  it("keeps a model without a set, and deduplicates a repeated one", () => {
    assert.equal(normalizeSessionTelemetry({ model: "claude-opus-5-5" }).model, "claude-opus-5-5");
    assert.deepEqual(normalizeSessionTelemetry({ models: ["a", "a", "b"] }).models, ["a", "b"]);
  });

  it("normalises skill evidence to the documented members and drops duplicates", () => {
    const out = normalizeSessionTelemetry({
      skills: [
        {
          name: "meerkat-cli",
          sources: ["skill-tool", "file-read", "skill-tool"],
          invocations: 2,
          reads: 1,
          partial_reads: 0,
          last_at: "2026-11-24T19:08:00.000Z",
          via: ["main"],
          catalog: true,
          hash: "a".repeat(64),
          extra: "dropped",
        },
        { name: "meerkat-cli", sources: ["file-read"] },
      ],
    });
    assert.deepEqual(out.skills, [
      {
        name: "meerkat-cli",
        sources: ["skill-tool", "file-read"],
        invocations: 2,
        reads: 1,
        partial_reads: 0,
        last_at: "2026-11-24T19:08:00.000Z",
        via: ["main"],
        catalog: true,
        hash: "a".repeat(64),
      },
    ]);
  });

  it("defaults a skill's counters, catalog flag and delivery hash", () => {
    const out = normalizeSessionTelemetry({ skills: [{ name: "pdf" }] });
    assert.deepEqual(out.skills, [
      { name: "pdf", sources: [], invocations: 0, reads: 0, partial_reads: 0, last_at: null, via: [], catalog: true, hash: null },
    ]);
  });

  it("a delivery hash is the sha256 hex the skill fingerprint emits, or nothing", () => {
    // TP-0589 — the hash is the one `skillFingerprint` definition; anything else
    // cannot be compared against the origin ledger, so it is refused.
    refuses(() => normalizeSessionTelemetry({ skills: [{ name: "x", hash: "deadbeef" }] }), "skills[0].hash");
    refuses(() => normalizeSessionTelemetry({ skills: [{ name: "x", hash: 42 }] }), "skills[0].hash");
    const out = normalizeSessionTelemetry({ skills: [{ name: "x", hash: null }] });
    assert.equal(out.skills[0].hash, null);
  });

  it("accepts a real zero and never invents one", () => {
    const out = normalizeSessionTelemetry({ tokens_input: 0, active_ms: 0, turns: 0 });
    assert.equal(out.tokensInput, 0);
    assert.equal(out.activeMs, 0);
    assert.equal(out.turns, 0);
    assert.equal("tokensOutput" in out, false, "an omitted counter stays absent (merge keeps the value)");
  });

  it("refuses a scalar where an object belongs", () => {
    refuses(() => normalizeSessionTelemetry("nope"), "telemetry");
    refuses(() => normalizeSessionTelemetry([]), "telemetry");
  });

  it("refuses malformed values, naming the field", () => {
    refuses(() => normalizeSessionTelemetry({ usage_session: 5 }), "usage_session");
    refuses(() => normalizeSessionTelemetry({ models: "claude" }), "models");
    refuses(() => normalizeSessionTelemetry({ models: ["ok", ""] }), "models");
    refuses(() => normalizeSessionTelemetry({ role_skill_source: "pasted" }), "role_skill_source");
    refuses(() => normalizeSessionTelemetry({ token_source: "guess" }), "token_source");
    refuses(() => normalizeSessionTelemetry({ tokens_input: -1 }), "tokens_input");
    refuses(() => normalizeSessionTelemetry({ tokens_output: 1.5 }), "tokens_output");
    refuses(() => normalizeSessionTelemetry({ cost_usd: -0.01 }), "cost_usd");
    refuses(() => normalizeSessionTelemetry({ active_ms: "12" }), "active_ms");
    refuses(() => normalizeSessionTelemetry({ started_at: "yesterday" }), "started_at");
    refuses(() => normalizeSessionTelemetry({ skills: [{ name: "x", invocations: -1 }] }), "skills[0].invocations");
    refuses(() => normalizeSessionTelemetry({ skills: [{ name: "" }] }), "skills[0].name");
    refuses(() => normalizeSessionTelemetry({ skills: [{ name: "x", sources: [1] }] }), "skills[0].sources");
    refuses(() => normalizeSessionTelemetry({ skills: [{ name: "x", hash: "zz" }] }), "skills[0].hash");
  });
});

describe("domain/session-telemetry — stored lists", () => {
  it("reads a JSON list, and a broken value as an empty list", () => {
    assert.deepEqual(decodeTelemetryList('["a"]'), ["a"]);
    assert.deepEqual(decodeTelemetryList("not json"), []);
    assert.deepEqual(decodeTelemetryList('{"a":1}'), []);
    assert.deepEqual(decodeTelemetryList(null), []);
  });

  it("coerces a non-array DTO value to an empty list", () => {
    assert.deepEqual(asTelemetryList(["a"]), ["a"]);
    assert.deepEqual(asTelemetryList(null), []);
  });
});

describe("domain/session-telemetry — summary window (TP-0612)", () => {
  it("pins the fixed 7d window vocabulary and duration", () => {
    assert.equal(SESSION_SUMMARY_WINDOW_7D, "7d");
    assert.deepEqual([...SESSION_SUMMARY_WINDOWS], ["7d"]);
    assert.equal(SESSION_SUMMARY_WINDOW_MS["7d"], 7 * 24 * 60 * 60 * 1000);
  });

  it("defaults absent or blank window to 7d and accepts 7d", () => {
    assert.equal(normalizeSessionSummaryWindow(undefined), "7d");
    assert.equal(normalizeSessionSummaryWindow(null), "7d");
    assert.equal(normalizeSessionSummaryWindow(""), "7d");
    assert.equal(normalizeSessionSummaryWindow("   "), "7d");
    assert.equal(normalizeSessionSummaryWindow("7d"), "7d");
    assert.equal(normalizeSessionSummaryWindow(" 7d "), "7d");
  });

  it("refuses any window other than 7d with VALIDATION_FAILED naming field=window", () => {
    for (const bad of ["1d", "30d", "7D", "all", 7, {}]) {
      assert.throws(
        () => normalizeSessionSummaryWindow(bad),
        (err) => {
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.equal(err.details?.field, "window");
          assert.deepEqual(err.details?.allowed, ["7d"]);
          return true;
        },
        `expected refusal for ${JSON.stringify(bad)}`,
      );
    }
  });
});
