/**
 * The evolution brief, as pure functions (ADR 0027).
 *
 * The database enforces the same shape (`test/contract/evolution-shape.test.mjs`);
 * these cases pin the service's half: the normalisation, the ceilings and the
 * defaults a caller gets when it says nothing.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  appendEvolutionCriteria,
  buildEvolution,
  EVOLUTION_CRITERIA_MAX,
  EVOLUTION_MAX_ROUNDS_CAP,
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_MAX,
  evolutionCriteriaOf,
  evolutionFromJson,
  evolutionIsFrozen,
  freezeEvolution,
  normalizeBoundedInteger,
  normalizeEvolutionCriteria,
  withEvolutionAim,
  withEvolutionMaxRounds,
  withEvolutionSliceRounds,
} from "../../../src/core/domain/evolution.mjs";

describe("core/domain/evolution — criteria normalisation", () => {
  it("trims, NFKC-normalises, drops blanks and de-dupes by acceptance key", () => {
    assert.deepEqual(
      normalizeEvolutionCriteria(["  one  ", "TWO", "one", "  ", "two\n", "three"]),
      ["one", "TWO", "three"],
    );
  });

  it("refuses an empty list and more than 20 criteria", () => {
    assert.throws(() => normalizeEvolutionCriteria([]), { code: "VALIDATION_FAILED" });
    assert.throws(() => normalizeEvolutionCriteria([" "]), { code: "VALIDATION_FAILED" });
    const many = Array.from({ length: EVOLUTION_CRITERIA_MAX + 1 }, (_, i) => `c${i}`);
    assert.throws(() => normalizeEvolutionCriteria(many), { code: "VALIDATION_FAILED" });
    assert.equal(normalizeEvolutionCriteria(many.slice(1)).length, EVOLUTION_CRITERIA_MAX);
  });

  it("refuses a non-array", () => {
    assert.throws(() => normalizeEvolutionCriteria("one"), { code: "VALIDATION_FAILED" });
  });
});

describe("core/domain/evolution — bounded integers", () => {
  it("takes a number or its string spelling, and applies the default when absent", () => {
    assert.equal(normalizeBoundedInteger(undefined, { field: "x", min: 1, max: 3, fallback: 2 }), 2);
    assert.equal(normalizeBoundedInteger("3", { field: "x", min: 1, max: 3, fallback: 2 }), 3);
    assert.equal(normalizeBoundedInteger(1, { field: "x", min: 1, max: 3, fallback: 2 }), 1);
  });

  it("refuses out of range and non-integers rather than clamping", () => {
    for (const value of [0, 4, 1.5, "x"]) {
      assert.throws(
        () => normalizeBoundedInteger(value, { field: "x", min: 1, max: 3, fallback: 2 }),
        { code: "VALIDATION_FAILED" },
        String(value),
      );
    }
  });
});

describe("core/domain/evolution — buildEvolution", () => {
  it("fills the defaults and gives every criterion the review evaluation", () => {
    const evolution = buildEvolution({
      aim: "  reach the goal  ",
      criteria: ["one", "two"],
      frozenBy: "Terry",
      frozenAt: "2026-11-17T00:00:00.000Z",
    });
    assert.equal(evolution.aim, "reach the goal");
    assert.deepEqual(evolution.criteria, ["one", "two"]);
    assert.deepEqual(evolution.evaluation, { one: "review", two: "review" });
    assert.equal(evolution.slice_rounds, EVOLUTION_SLICE_ROUNDS_DEFAULT);
    assert.equal(evolution.max_rounds, EVOLUTION_MAX_ROUNDS_DEFAULT);
    assert.equal(evolution.frozen_by, "Terry");
    assert.equal(evolutionIsFrozen(evolution), true);
  });

  it("builds an unfrozen intake draft when no person has frozen it", () => {
    const draft = buildEvolution({
      aim: "the goal",
      criteria: ["one"],
    });
    assert.equal(evolutionIsFrozen(draft), false);
    assert.equal(Object.hasOwn(draft, "frozen_by"), false, "a draft carries no freeze stamp");
    assert.equal(Object.hasOwn(draft, "frozen_at"), false, "a draft carries no freeze stamp");
    assert.equal(draft.max_rounds, EVOLUTION_MAX_ROUNDS_DEFAULT);
  });

  it("refuses a missing aim", () => {
    for (const aim of [undefined, "", "   ", 42]) {
      assert.throws(
        () => buildEvolution({ aim, criteria: ["one"], frozenBy: "Terry", frozenAt: "x" }),
        { code: "VALIDATION_FAILED" },
        String(aim),
      );
    }
  });

  it("refuses the hard safety cap and the slice ceiling", () => {
    assert.throws(
      () =>
        buildEvolution({
          aim: "goal",
          criteria: ["one"],
          maxRounds: EVOLUTION_MAX_ROUNDS_CAP + 1,
          frozenBy: "Terry",
          frozenAt: "x",
        }),
      { code: "VALIDATION_FAILED" },
    );
    assert.throws(
      () =>
        buildEvolution({
          aim: "goal",
          criteria: ["one"],
          sliceRounds: EVOLUTION_SLICE_ROUNDS_MAX + 1,
          frozenBy: "Terry",
          frozenAt: "x",
        }),
      { code: "VALIDATION_FAILED" },
    );
    const capped = buildEvolution({
      aim: "goal",
      criteria: ["one"],
      maxRounds: EVOLUTION_MAX_ROUNDS_CAP,
      frozenBy: "Terry",
      frozenAt: "x",
    });
    assert.equal(capped.max_rounds, EVOLUTION_MAX_ROUNDS_CAP);
  });
});

describe("core/domain/evolution — edits", () => {
  const base = buildEvolution({
    aim: "goal",
    criteria: ["one"],
    frozenBy: "Terry",
    frozenAt: "x",
  });

  it("appends criteria without touching the existing text or evaluation", () => {
    const next = appendEvolutionCriteria(base, ["two", "one", "Three"]);
    assert.deepEqual(next.criteria, ["one", "two", "Three"]);
    assert.deepEqual(next.evaluation, { one: "review", two: "review", Three: "review" });
    assert.equal(base.criteria.length, 1, "the input is not mutated");
  });

  it("refuses an append that would exceed the ceiling", () => {
    const many = Array.from({ length: EVOLUTION_CRITERIA_MAX }, (_, i) => `c${i}`);
    const full = buildEvolution({
      aim: "goal",
      criteria: many,
      frozenBy: "Terry",
      frozenAt: "x",
    });
    assert.throws(() => appendEvolutionCriteria(full, ["one-more"]), { code: "VALIDATION_FAILED" });
  });

  it("replaces the aim and the slice cadence, leaving criteria alone", () => {
    const aimed = withEvolutionAim(base, "  a better goal ");
    assert.equal(aimed.aim, "a better goal");
    assert.deepEqual(aimed.criteria, base.criteria);
    const sliced = withEvolutionSliceRounds(base, 6);
    assert.equal(sliced.slice_rounds, 6);
    assert.deepEqual(sliced.criteria, base.criteria);
    assert.throws(() => withEvolutionAim(base, ""), { code: "VALIDATION_FAILED" });
    assert.throws(() => withEvolutionSliceRounds(base, 13), { code: "VALIDATION_FAILED" });
  });

  it("raises the safety cap only within the same hard bound", () => {
    const raised = withEvolutionMaxRounds(base, "40");
    assert.equal(raised.max_rounds, 40);
    assert.deepEqual(raised.criteria, base.criteria, "the cap is the only field that moves");
    assert.equal(withEvolutionMaxRounds(base, EVOLUTION_MAX_ROUNDS_CAP).max_rounds, EVOLUTION_MAX_ROUNDS_CAP);
    for (const value of [0, EVOLUTION_MAX_ROUNDS_CAP + 1, 1.5, "x"]) {
      assert.throws(() => withEvolutionMaxRounds(base, value), { code: "VALIDATION_FAILED" }, String(value));
    }
  });

  it("stamps the freeze once and refuses a second one", () => {
    const draft = buildEvolution({ aim: "goal", criteria: ["one"] });
    const frozen = freezeEvolution(draft, { frozenBy: "Terry", frozenAt: "2026-11-17T00:00:00.000Z" });
    assert.equal(evolutionIsFrozen(frozen), true);
    assert.equal(frozen.frozen_by, "Terry");
    assert.deepEqual(frozen.criteria, draft.criteria);
    assert.throws(
      () => freezeEvolution(frozen, { frozenBy: "Terry", frozenAt: "2026-11-18T00:00:00.000Z" }),
      { code: "VALIDATION_FAILED" },
    );
    assert.throws(
      () => freezeEvolution(draft, { frozenBy: "  ", frozenAt: "2026-11-17T00:00:00.000Z" }),
      { code: "VALIDATION_FAILED" },
    );
  });

  it("reads a stored brief defensively", () => {
    assert.deepEqual(evolutionFromJson("{}"), {});
    assert.deepEqual(evolutionFromJson("not json"), {});
    assert.deepEqual(evolutionFromJson("[]"), {});
    assert.deepEqual(evolutionFromJson(null), {});
    assert.deepEqual(evolutionFromJson('{"aim":"x"}'), { aim: "x" });
    assert.deepEqual(evolutionCriteriaOf({ criteria: ["a", 2, "b"] }), ["a", "b"]);
    assert.deepEqual(evolutionCriteriaOf({}), []);
  });
});
