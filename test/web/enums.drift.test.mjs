/**
 * The board's closed vocabularies have one definition each, and the browser's
 * copy is held to it — `docs/tech-spec.md`, structure and enumerations.
 *
 * `web/` cannot import `src/` (a different build, and only `web/dist` crosses into
 * the runtime image), so the board's statuses, awaiting categories, acceptance
 * modes and priorities are declared once in `web/src/lib/board-enums.js` and once
 * in the domain. This test is the link between them: a value added on one side
 * and not the other fails here instead of surfacing as a card that renders in no
 * column.
 *
 * Static only — both modules are plain ESM with no Vue import, so this runs in the
 * container without a browser (the image has no Chromium).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CARD_ACCEPTANCE_MODES } from "../../src/core/domain/acceptance-mode.mjs";
import { EVOLUTION_EVALUATION_REVIEW } from "../../src/core/domain/evolution.mjs";
import { AWAITING_REASONS, PRIORITIES, STATUSES, STATUS } from "../../src/core/domain/enums.mjs";
import { TERMINAL_STATUSES as DOMAIN_TERMINAL_STATUSES } from "../../src/core/domain/status.mjs";
import * as boardVocabulary from "../../src/foundation/board-vocabulary.mjs";
import { HUMAN_KIND } from "../../src/foundation/constants.mjs";
import { ERROR_CODE } from "../../src/foundation/errors.mjs";
import {
  ACCEPTANCE_MODE,
  ACCEPTANCE_MODES,
  ACCEPTANCE_STATUS,
  ACCEPTANCE_STATUSES,
  ACTIVITY_EVENT,
  ACTIVITY_EVENTS,
  AWAITING,
  AWAITING_CATEGORIES,
  BLOCKED_REASON,
  BLOCKED_REASONS,
  COLUMN_STATUSES,
  COMMENT_KIND,
  COMMENT_KINDS,
  ERROR_CODE as WEB_ERROR_CODE,
  EVOLUTION_EVALUATION_REVIEW as WEB_EVOLUTION_EVALUATION_REVIEW,
  HUMAN_KIND as WEB_HUMAN_KIND,
  INTAKE_STATUS,
  INTAKE_STATUSES,
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCE,
  LLM_MODEL_SOURCES,
  LLM_ROUTING_BOOTSTRAP_LANG,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_BOOTSTRAP_STATUSES,
  LLM_ROUTING_TARGET_AUTO,
  LLM_ROUTING_TARGET_KINDS,
  NON_TERMINAL_STATUSES,
  PRIORITIES as WEB_PRIORITIES,
  PRIORITY,
  PROJECT_STATUS,
  PROJECT_STATUSES,
  RELATION_TYPE,
  RELATION_TYPES,
  SESSION_STATUS,
  SESSION_STATUSES,
  STATUS as WEB_STATUS,
  STATUSES as WEB_STATUSES,
  SUPPLEMENT_FAILURE_REASON,
  SUPPLEMENT_FAILURE_REASONS,
  SUPPLEMENT_STATUS,
  SUPPLEMENT_STATUSES,
  TASK_KIND,
  TASK_KINDS,
  TERMINAL_STATUSES as WEB_TERMINAL_STATUSES,
} from "../../web/src/lib/board-enums.js";

describe("web/enums.drift — the browser's copies of the board's closed sets", () => {
  it("lists the same statuses, in the same board order", () => {
    assert.deepEqual([...WEB_STATUSES], [...STATUSES]);
  });

  it("keeps `awaiting` out of the columns — it is an overlay, not an eighth column", () => {
    assert.equal(AWAITING, STATUS.AWAITING);
    assert.deepEqual(
      [...COLUMN_STATUSES],
      [...STATUSES].filter((status) => status !== STATUS.AWAITING),
    );
  });

  it("names the same awaiting categories", () => {
    assert.deepEqual([...AWAITING_CATEGORIES], [...AWAITING_REASONS]);
  });

  it("names the same card acceptance modes", () => {
    assert.deepEqual([...ACCEPTANCE_MODES], [...CARD_ACCEPTANCE_MODES]);
  });

  it("pins the terminal set to the domain's, and derives the non-terminal complement", () => {
    assert.deepEqual([...WEB_TERMINAL_STATUSES], [...DOMAIN_TERMINAL_STATUSES]);
    assert.deepEqual(
      [...NON_TERMINAL_STATUSES],
      [...STATUSES].filter((status) => !DOMAIN_TERMINAL_STATUSES.includes(status)),
      "the supplement read asks for exactly the non-terminal statuses",
    );
    for (const status of WEB_TERMINAL_STATUSES) assert.ok(WEB_STATUSES.includes(status));
    assert.equal(NON_TERMINAL_STATUSES.includes(AWAITING), true, "awaiting is active, not terminal");
  });

  it("covers every canonical priority, plus the display-only `none` band last", () => {
    const web = [...WEB_PRIORITIES];
    assert.equal(web.at(-1), "none", "`none` is the UI band for an unset priority and sorts last");
    assert.deepEqual(
      new Set(web.filter((priority) => priority !== "none")),
      new Set(PRIORITIES),
      "the browser's priorities drifted from src/core/domain/enums.mjs",
    );
  });

  // ---- TP-0524 — the widened mirror: every closed vocabulary the browser reads ---------------

  it("names the same card statuses as the domain's STATUS object", () => {
    assert.deepEqual({ ...WEB_STATUS }, { ...STATUS });
  });

  it("names the same priorities and acceptance modes as the foundation's objects", () => {
    assert.deepEqual({ ...PRIORITY }, { ...boardVocabulary.PRIORITY });
    assert.deepEqual({ ...ACCEPTANCE_MODE }, { ...boardVocabulary.ACCEPTANCE_MODE });
  });

  for (const [label, webValue, domainValue] of [
    ["task kinds", TASK_KIND, boardVocabulary.TASK_KIND],
    ["project statuses", PROJECT_STATUS, boardVocabulary.PROJECT_STATUS],
    ["comment kinds", COMMENT_KIND, boardVocabulary.COMMENT_KIND],
    ["blocked reasons", BLOCKED_REASON, boardVocabulary.BLOCKED_REASON],
    ["session statuses", SESSION_STATUS, boardVocabulary.SESSION_STATUS],
    ["relation types", RELATION_TYPE, boardVocabulary.RELATION_TYPE],
    ["acceptance statuses", ACCEPTANCE_STATUS, boardVocabulary.ACCEPTANCE_STATUS],
    ["intake statuses", INTAKE_STATUS, boardVocabulary.INTAKE_STATUS],
    ["activity events", ACTIVITY_EVENT, boardVocabulary.ACTIVITY_EVENT],
    ["supplement statuses", SUPPLEMENT_STATUS, boardVocabulary.SUPPLEMENT_STATUS],
    ["supplement failure reasons", SUPPLEMENT_FAILURE_REASON, boardVocabulary.SUPPLEMENT_FAILURE_REASON],
  ]) {
    it(`mirrors the ${label}, name for name`, () => {
      assert.deepEqual({ ...webValue }, { ...domainValue });
    });
  }

  it("derives each mirrored array from its object, in the same order", () => {
    for (const [values, object] of [
      [TASK_KINDS, TASK_KIND],
      [PROJECT_STATUSES, PROJECT_STATUS],
      [COMMENT_KINDS, COMMENT_KIND],
      [BLOCKED_REASONS, BLOCKED_REASON],
      [SESSION_STATUSES, SESSION_STATUS],
      [RELATION_TYPES, RELATION_TYPE],
      [ACCEPTANCE_STATUSES, ACCEPTANCE_STATUS],
      [INTAKE_STATUSES, INTAKE_STATUS],
      [ACTIVITY_EVENTS, ACTIVITY_EVENT],
      [SUPPLEMENT_STATUSES, SUPPLEMENT_STATUS],
      [SUPPLEMENT_FAILURE_REASONS, SUPPLEMENT_FAILURE_REASON],
    ]) {
      assert.deepEqual([...values], Object.values(object));
    }
  });

  it("reserves the same actor kind word", () => {
    assert.equal(WEB_HUMAN_KIND, HUMAN_KIND);
  });

  it("mirrors only real error codes, under the domain's own names", () => {
    const web = Object.entries(WEB_ERROR_CODE);
    assert.ok(web.length > 0, "the browser's error-code mirror is empty");
    for (const [name, value] of web) {
      assert.equal(value, name, `the mirror entry ${name} must hold its own code`);
      assert.equal(ERROR_CODE[name], value, `ERROR_CODES has no code ${name}`);
    }
  });

  it("names the evolution evaluation word the domain stores", () => {
    assert.equal(WEB_EVOLUTION_EVALUATION_REVIEW, EVOLUTION_EVALUATION_REVIEW);
  });

  it("mirrors the LLM routing vocabularies (0017 / ADR 0055)", () => {
    assert.deepEqual({ ...LLM_MODEL_SOURCE }, { ...boardVocabulary.LLM_MODEL_SOURCE });
    assert.deepEqual([...LLM_MODEL_SOURCES], [...boardVocabulary.LLM_MODEL_SOURCES]);
    assert.deepEqual([...LLM_MODEL_ACTOR_KINDS], [...boardVocabulary.LLM_MODEL_ACTOR_KINDS]);
    assert.equal(LLM_ROUTING_TARGET_AUTO, boardVocabulary.LLM_ROUTING_TARGET_AUTO);
    assert.deepEqual([...LLM_ROUTING_TARGET_KINDS], [...boardVocabulary.LLM_ROUTING_TARGET_KINDS]);
    assert.deepEqual(LLM_ROUTING_BOOTSTRAP_STATUS, boardVocabulary.LLM_ROUTING_BOOTSTRAP_STATUS);
    assert.deepEqual([...LLM_ROUTING_BOOTSTRAP_STATUSES], [...boardVocabulary.LLM_ROUTING_BOOTSTRAP_STATUSES]);
    assert.deepEqual(LLM_ROUTING_BOOTSTRAP_LANG, boardVocabulary.LLM_ROUTING_BOOTSTRAP_LANG);
    assert.deepEqual([...LLM_ROUTING_BOOTSTRAP_LANGS], [...boardVocabulary.LLM_ROUTING_BOOTSTRAP_LANGS]);
  });
});
