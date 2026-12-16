/**
 * B16 · the Sessions tab's telemetry strip — the values behind the drawer
 * (TP-0416 · P1, TP-0417 · P2, TP-0418 · P3).
 *
 * The strip is a definition list of four rows (Model / Tokens / Time / Skills).
 * The structure and copy are TP-0415's; these cases pin the formatting and the
 * states the browser leg cannot reach cheaply: missing vs zero, the `+N` caps,
 * the partial-read marker, the model-set order, the token split and the two
 * runtimes' token semantics (cumulative vs per message — never mixed into a
 * total).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SKILL_CHIP_LIMIT,
  formatCompactNumber,
  formatDuration,
  formatSince,
  sessionTelemetryView,
  telemetryDurationView,
  telemetryModelView,
  telemetryRoutingView,
  telemetrySkillView,
  telemetryTokensView,
} from "../../web/src/lib/session-telemetry.js";

describe("web/session-telemetry — compact numbers", () => {
  it("keeps small values exact and one decimal at k and M", () => {
    assert.equal(formatCompactNumber(0), "0");
    assert.equal(formatCompactNumber(999), "999");
    assert.equal(formatCompactNumber(1000), "1.0k");
    assert.equal(formatCompactNumber(1200), "1.2k");
    assert.equal(formatCompactNumber(187_776), "187.8k");
    assert.equal(formatCompactNumber(43_526_272), "43.5M");
  });

  it("never rounds a positive value to zero, and rejects nonsense", () => {
    assert.equal(formatCompactNumber(1), "1");
    assert.equal(formatCompactNumber(-1), null);
    assert.equal(formatCompactNumber("12"), null);
    assert.equal(formatCompactNumber(null), null);
    assert.equal(formatCompactNumber(Number.NaN), null);
  });
});

describe("web/session-telemetry — durations", () => {
  it("prints at most two units", () => {
    assert.equal(formatDuration(0), "<1m");
    assert.equal(formatDuration(59_000), "<1m");
    assert.equal(formatDuration(4 * 60_000), "4m");
    assert.equal(formatDuration((2 * 60 + 14) * 60_000), "2h 14m");
    assert.equal(formatDuration(2 * 60 * 60_000), "2h");
    assert.equal(formatDuration((3 * 24 + 4) * 60 * 60_000), "3d 4h");
    assert.equal(formatDuration(3 * 24 * 60 * 60_000), "3d");
  });

  it("keeps an unknown value unknown", () => {
    assert.equal(formatDuration(null), null);
    assert.equal(formatDuration(-5), null);
    assert.equal(formatDuration("4m"), null);
  });

  it("formats the `since` stamp, and refuses an unparseable one", () => {
    assert.match(formatSince("2026-11-24T18:49:49.294Z"), /^\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal(formatSince("yesterday"), null);
    assert.equal(formatSince(null), null);
  });
});

describe("web/session-telemetry — the model set", () => {
  it("leads with the primary and counts the rest", () => {
    assert.deepEqual(telemetryModelView({ models: ["deepseek-flash", "gpt-4o-mini"] }), {
      primary: "deepseek-flash",
      more: 1,
      title: "deepseek-flash · gpt-4o-mini",
    });
    assert.deepEqual(telemetryModelView({ models: ["claude-opus-5-5"] }), {
      primary: "claude-opus-5-5",
      more: 0,
      title: "claude-opus-5-5",
    });
  });

  it("falls back to the single model field, and reports nothing when neither exists", () => {
    assert.equal(telemetryModelView({ model: "claude-opus-5-5" }).primary, "claude-opus-5-5");
    assert.equal(telemetryModelView({}), null);
    assert.equal(telemetryModelView(null), null);
  });

  it("never invents a model from a harness — the field is the only source", () => {
    assert.equal(telemetryModelView({ models: [], model: null }), null);
  });
});

describe("web/session-telemetry — skills", () => {
  it("leads with the role skill and its load source", () => {
    const view = telemetrySkillView({ role_skill: "linus", role_skill_source: "host-inject" });
    assert.equal(view.chips.length, 1);
    assert.equal(view.chips[0].name, "linus");
    assert.equal(view.chips[0].sourceKey, "skillsInjected");
    assert.equal(view.chips[0].sources, "host-inject");
    assert.equal(view.more, 0);
    assert.equal(
      view.titleKey,
      "drawer.session.skillsNotExhaustive",
      "the tooltip caveat is localized from the catalogue",
    );
  });

  it("marks the opener source and merges evidence into the role chip", () => {
    const view = telemetrySkillView({
      role_skill: "linus",
      role_skill_source: "opener",
      skills: [{ name: "linus", sources: ["file-read"], reads: 2 }],
    });
    assert.equal(view.chips.length, 1, "one skill is one chip");
    assert.equal(view.chips[0].sourceKey, "skillsOpener");
    assert.equal(view.chips[0].sources, "opener file-read");
    assert.match(view.chips[0].title, /read 2/);
  });

  it("carries an invocation count, a read, and the partial marker in the title", () => {
    const view = telemetrySkillView({
      skills: [
        { name: "meerkat-cli", sources: ["skill-tool", "file-read"], invocations: 2, reads: 1, last_at: "2026-11-24T19:08:00.000Z", via: ["main"], catalog: true },
        { name: "pdf", sources: ["file-read"], reads: 1, partial_reads: 1, catalog: true },
      ],
    });
    assert.equal(view.chips[0].sourceKey, "skillsInvoked");
    assert.equal(view.chips[0].count, 2);
    assert.match(view.chips[0].title, /invoked 2/);
    assert.match(view.chips[0].title, /read 1/);
    assert.equal(view.chips[1].sourceKey, "skillsPartial", "a partial read still reads, and says so");
    assert.equal(view.chips[1].partial, true);
    assert.match(view.chips[1].title, /partial reads 1/);
  });

  it("caps at five chips and counts the rest", () => {
    const skills = Array.from({ length: 7 }, (_, i) => ({ name: `s${i}`, sources: ["skill-tool"], invocations: 1 }));
    const view = telemetrySkillView({ skills });
    assert.equal(view.chips.length, SKILL_CHIP_LIMIT);
    assert.equal(view.more, 2);
  });

  it("drops a failed call and keeps a skill outside the catalog with its note", () => {
    const view = telemetrySkillView({
      skills: [
        { name: "ghost", sources: ["skill-tool"], invocations: 1, failed: true },
        { name: "local", sources: ["file-read"], reads: 1, catalog: false },
      ],
    });
    assert.deepEqual(view.chips.map((chip) => chip.name), ["local"]);
    assert.match(view.chips[0].title, /outside catalog/);
  });

  it("reports nothing when the row observed no skill", () => {
    assert.equal(telemetrySkillView({ skills: [] }), null);
    assert.equal(telemetrySkillView(null), null);
  });
});

describe("web/session-telemetry — the token counters (TP-0417 · P2)", () => {
  const reported = {
    tokens: { input: 187_776, output: 132_206, cache_read: 43_526_272, cache_write: 0 },
    cost_usd: 1.23,
    token_source: "runtime-report",
  };

  it("splits the counters and never renders the cost estimate (TP-0483)", () => {
    const view = telemetryTokensView(reported);
    assert.deepEqual(view.segments, [
      { key: "tokensIn", value: "187.8k" },
      { key: "tokensOut", value: "132.2k" },
      { key: "tokensCached", value: "43.5M" },
    ]);
    // The wire still carries `cost_usd`; the row deliberately does not read it.
    const shown = view.segments.map((segment) => segment.value).join(" ");
    assert.doesNotMatch(shown, /\$|est\./, "a cost estimate reached the Tokens row");
    assert.equal(
      view.segments.some((segment) => segment.key === "costEstimate"),
      false,
      "the Tokens row has no cost seat",
    );
  });

  it("carries the four exact counters (cache write included) and the source on the title", () => {
    assert.equal(
      telemetryTokensView(reported).title,
      "input 187776 · output 132206 · cache read 43526272 · cache write 0 · runtime-report",
    );
  });

  it("renders a real zero as 0 and an unreported counter as null", () => {
    const view = telemetryTokensView({
      tokens: { input: 29_765, output: 26, cache_read: 0, cache_write: null },
      cost_usd: 0.149475,
    });
    assert.deepEqual(view.segments, [
      { key: "tokensIn", value: "29.8k" },
      { key: "tokensOut", value: "26" },
      { key: "tokensCached", value: "0" },
    ]);
    assert.match(view.title, /cache read 0 · cache write not reported/);
  });

  it("keeps each unknown counter null so the drawer renders an em dash", () => {
    const view = telemetryTokensView({
      tokens: { input: 26_400, output: null, cache_read: null, cache_write: null },
      cost_usd: null,
      token_source: "runtime-report",
    });
    assert.equal(view.segments[0].value, "26.4k");
    assert.equal(view.segments[1].value, null);
    assert.equal(view.segments[2].value, null);
    assert.equal(view.segments.length, 3);
    assert.equal(view.title, "input 26400 · output not reported · cache read not reported · cache write not reported · runtime-report");
  });

  it("reports nothing when no counter was ever observed", () => {
    assert.equal(telemetryTokensView({ tokens: { input: null, output: null, cache_read: null, cache_write: null } }), null);
    assert.equal(telemetryTokensView({ tokens: {} , cost_usd: null }), null);
    // A cost alone no longer draws a row: the row is the counters, nothing else.
    assert.equal(telemetryTokensView({ tokens: {}, cost_usd: 1.23 }), null);
    assert.equal(telemetryTokensView(null), null);
  });
});

describe("web/session-telemetry — durations, state-dependent", () => {
  const telemetry = {
    duration: { started_at: "2026-11-24T18:49:49.294Z", active_ms: 1_260_000, last_turn_ms: 240_000, turns: 7 },
  };

  it("shows active · since while running", () => {
    const view = telemetryDurationView(telemetry, { status: "running" });
    assert.deepEqual(view.segments.map((s) => s.key), ["durationActive", "durationSince"]);
    assert.equal(view.segments[0].value, "21m");
    assert.match(view.segments[1].value, /^\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.match(view.title, /7 turns/);
  });

  it("shows active · last turn · last active once closed", () => {
    const view = telemetryDurationView(telemetry, { status: "closed", ts: "2026-11-24T20:00:00.000Z", now: Date.parse("2026-11-24T22:00:00.000Z") });
    assert.deepEqual(view.segments.map((s) => s.key), ["durationActive", "durationLastTurn", "durationLastActive"]);
    assert.equal(view.segments[1].value, "4m");
    assert.equal(view.segments[2].value.time.key, "time.hoursAgo");
  });

  it("keeps a missing reading as null so the caller renders an em dash, never 0", () => {
    const view = telemetryDurationView({ duration: { active_ms: 180_000 } }, { status: "closed" });
    assert.equal(view.segments[0].value, "3m");
    assert.equal(view.segments[1].value, null);
    assert.equal(view.segments[2].value, null);
  });

  it("reports nothing when no duration was ever recorded", () => {
    assert.equal(telemetryDurationView({ duration: {} }, { status: "closed" }), null);
  });
});

describe("web/session-telemetry — tokens (TP-0418)", () => {
  const closed = {
    tokens: { input: 187_776, output: 132_206, cache_read: 43_526_272, cache_write: 0 },
    cost_usd: 1.23,
    token_source: "runtime-report",
  };

  it("splits the counters into the prototype's in / out / cached, with no cost estimate", () => {
    const view = telemetryTokensView(closed);
    assert.deepEqual(view.segments.map((segment) => segment.key), [
      "tokensIn",
      "tokensOut",
      "tokensCached",
    ]);
    assert.deepEqual(view.segments.map((segment) => segment.value), [
      "187.8k",
      "132.2k",
      "43.5M",
    ]);
    assert.equal(
      view.title,
      "input 187776 · output 132206 · cache read 43526272 · cache write 0 · runtime-report",
      "the exact values and the provenance live on the title",
    );
  });

  it("renders an unreported counter as null (the drawer's —), never 0 — and keeps a real 0", () => {
    const partial = telemetryTokensView({
      tokens: { input: 26_400, output: null, cache_read: null, cache_write: null },
      cost_usd: null,
      token_source: "runtime-report",
    });
    assert.deepEqual(partial.segments.map((segment) => segment.value), ["26.4k", null, null]);
    assert.match(partial.title, /output not reported/);
    assert.match(partial.title, /cache read not reported/);
    assert.match(partial.title, /cache write not reported/);

    const zeros = telemetryTokensView({
      tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      cost_usd: 0,
      token_source: "runtime-report",
    });
    assert.deepEqual(zeros.segments.map((segment) => segment.value), ["0", "0", "0"]);
  });

  it("returns null when the runtime reported no token value at all", () => {
    assert.equal(
      telemetryTokensView({
        tokens: { input: null, output: null, cache_read: null, cache_write: null },
        cost_usd: null,
      }),
      null,
    );
    assert.equal(telemetryTokensView({}), null);
  });

  it("formats each runtime's row on its own — no cross-runtime total", () => {
    const codex = telemetryTokensView({
      tokens: { input: 26_400, output: 18_900, cache_read: null, cache_write: null },
      cost_usd: null,
      token_source: "runtime-report",
    });
    const pi = telemetryTokensView({
      tokens: { input: 6_928, output: 33, cache_read: 512, cache_write: 0 },
      cost_usd: 0,
      token_source: "runtime-report",
    });
    assert.equal("total" in codex, false, "the strip never computes a scalar total");
    assert.equal("total" in pi, false);
    assert.equal(codex.segments[0].value, "26.4k", "each row keeps its own counters");
    assert.equal(pi.segments[0].value, "6.9k");
    assert.notEqual(codex.title, pi.title, "the titles are the rows' own values, not an aggregate");
  });
});

describe("web/session-telemetry — the whole strip", () => {
  const session = {
    status: "running",
    ts: "2026-11-24T20:00:00.000Z",
    telemetry: {
      models: ["deepseek-flash"],
      role_skill: "linus",
      role_skill_source: "host-inject",
      skills: [],
      tokens: { input: 187_776, output: 132_206, cache_read: 43_526_272, cache_write: 0 },
      cost_usd: 1.23,
      token_source: "runtime-report",
      duration: { started_at: "2026-11-24T18:49:49.294Z", active_ms: 1_260_000 },
    },
  };

  it("returns the four rows for a row with telemetry", () => {
    const view = sessionTelemetryView(session);
    assert.equal(view.model.primary, "deepseek-flash");
    assert.equal(view.tokens.segments.length, 3);
    assert.equal(view.tokens.segments.some((segment) => segment.key === "costEstimate"), false);
    // Even a row whose runtime reported no tokens keeps the four-row seat.
    const noTokens = sessionTelemetryView({
      ...session,
      telemetry: { ...session.telemetry, tokens: null, cost_usd: null },
    });
    assert.equal(noTokens.tokens, null, "a runtime that reported no tokens still has the row seat");
    assert.equal(view.skills.chips[0].name, "linus");
    assert.equal(view.duration.segments[0].value, "21m");
  });

  it("keeps the strip alive when only tokens were reported", () => {
    const view = sessionTelemetryView({
      status: "closed",
      telemetry: { tokens: { input: 5, output: 3, cache_read: null, cache_write: null }, cost_usd: null },
    });
    assert.equal(view.model, null);
    assert.equal(view.tokens.segments[0].value, "5");
    assert.equal(view.duration, null);
    assert.equal(view.skills, null);
  });

  it("returns null — no strip — for a row without telemetry", () => {
    assert.equal(sessionTelemetryView({ ...session, telemetry: null }), null);
    assert.equal(sessionTelemetryView({ status: "closed" }), null);
    assert.equal(sessionTelemetryView(null), null);
  });

  it("returns null when the telemetry object carries no value at all", () => {
    assert.equal(
      sessionTelemetryView({
        status: "closed",
        telemetry: { models: [], skills: [], duration: { started_at: null, active_ms: null, last_turn_ms: null, turns: null } },
      }),
      null,
    );
  });

  it("projects B16 routing provenance when requested_model or routing_rule_id is set and stays null otherwise (TP-0750)", () => {
    assert.equal(telemetryRoutingView(session), null);
    assert.equal(sessionTelemetryView(session).routing, null);

    const rankMap = new Map([
      ["rule_01", 1],
      ["rule_02", 2],
    ]);
    const routed = {
      ...session,
      requested_model: "claude-opus-4-6",
      routing_rule_id: "rule_02",
      routing_reason: "Matched SQLite trigger and concurrency lock complexity",
    };
    const withRank = sessionTelemetryView(routed, { ruleRankById: rankMap });
    assert.deepEqual(withRank.routing, {
      ruleId: "rule_02",
      labelArg: "#2",
      title: "Requested: claude-opus-4-6 · Rule #2 · Matched SQLite trigger and concurrency lock complexity",
    });

    const withoutRank = telemetryRoutingView({
      requested_model: "gpt-5.3-codex",
      routing_rule_id: "rule_custom",
      routing_reason: "Kind = review pre-filter",
    });
    assert.deepEqual(withoutRank, {
      ruleId: "rule_custom",
      labelArg: "rule_custom",
      title: "Requested: gpt-5.3-codex · Rule rule_custom · Kind = review pre-filter",
    });

    const requestedOnly = telemetryRoutingView({
      requested_model: "gateway/qwen-3-max",
      routing_rule_id: null,
      routing_reason: "manual override",
    });
    assert.deepEqual(requestedOnly, {
      ruleId: "",
      labelArg: "gateway/qwen-3-max",
      title: "Requested: gateway/qwen-3-max · manual override",
    });

    // No-telemetry row stays null even if routing fields exist — never renders an empty telemetry skeleton.
    assert.equal(
      sessionTelemetryView({
        status: "closed",
        requested_model: "claude-opus-4-6",
        routing_rule_id: "rule_02",
        routing_reason: "no telemetry",
        telemetry: null,
      }),
      null,
    );
  });
});
