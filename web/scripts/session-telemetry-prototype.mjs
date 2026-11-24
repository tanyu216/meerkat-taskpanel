/**
 * Host-only browser leg for B16's session telemetry strip (TP-0415 · P0).
 *
 * The design round ships **no product code**: the strip lives in the prototype
 * (`design/prototype/index.html`, card TD-128's `[data-slot="agent-session"]`)
 * and its strings in the prototype's `MESSAGES`. So this leg opens the prototype
 * itself over `file://`, drives the real drawer — click the card, wait for the
 * drawer, press the Sessions tab — and asserts what a reviewer would see:
 *
 *   * four session rows, and the four label/value rows (Model / Tokens / Time /
 *     Skills) in each of the three rows that carry telemetry;
 *   * a missing value renders `—`, never `0`, with the reason on `title`;
 *   * two models cap at `+N`; more than five skills cap at `+N` after five chips;
 *   * a partial read shows its marker on the chip `title`;
 *   * the no-telemetry row carries **no** strip at all (and no empty skeleton);
 *   * zero console and page errors.
 *
 * Playwright is a host tool only (see `dom-smoke.mjs`); it is never installed
 * here. When it, Chromium or `design/prototype/` is absent the leg exits **2**
 * ("skip"), following the same "absent tool ⇒ SKIP, never FAIL" precedent.
 *
 * Usage: node web/scripts/session-telemetry-prototype.mjs
 * Exit:  0 pass · 1 assertion/console failure · 2 cannot run
 */

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolvePlaywright } from "./dom-smoke.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, "..");
const PROTOTYPE = resolve(WEB, "../design/prototype/index.html");

function skip(reason) {
  console.log(`SKIP: ${reason}`);
  process.exit(2);
}

const playwright = resolvePlaywright();
if (!playwright) skip("Playwright is not installed on this host");
if (!existsSync(PROTOTYPE)) skip("design/prototype/index.html is not present");

let browser;
try {
  browser = await playwright.chromium.launch({ headless: true });
} catch (err) {
  skip(`could not launch Chromium: ${err.message}`);
}

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

try {
  const context = await browser.newContext({ viewport: { width: 1512, height: 950 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.goto(pathToFileURL(PROTOTYPE).href);

  /* The sample card, its drawer, then the Sessions tab — the real route a
     reviewer takes, not a template read. */
  await page.waitForSelector('[data-card][data-identifier="TD-128"]', { timeout: 15_000 });
  await page.click('[data-card][data-identifier="TD-128"]');
  await page.waitForSelector('[data-detail-drawer][data-state="open"]', { timeout: 15_000 });
  await page.waitForSelector('[data-detail-tab="sessions"]:not([hidden])', { timeout: 15_000 });
  await page.click('[data-detail-tab="sessions"]');
  await page.waitForSelector('[data-detail-panel="sessions"]:not([hidden])', { timeout: 15_000 });

  const rows = page.locator("[data-detail-agent-session-body] [data-agent-session]");
  const rowCount = await rows.count();
  check(rowCount === 4, `expected 4 session rows in the B16 sample, measured ${rowCount}`);

  const strips = page.locator("[data-detail-agent-session-body] [data-session-telemetry]");
  const stripCount = await strips.count();
  check(stripCount === 3, `expected 3 telemetry strips (running, closed, partial), measured ${stripCount}`);

  /* Each shipped row states the same four labels, in the plan's order. */
  const expectedLabels = ["Model", "Tokens", "Time", "Skills"];
  for (let index = 0; index < Math.min(3, rowCount); index += 1) {
    const labels = await rows.nth(index).locator("[data-session-telemetry] dt").allTextContents();
    const trimmed = labels.map((text) => text.trim());
    check(
      JSON.stringify(trimmed) === JSON.stringify(expectedLabels),
      `row ${index + 1}: labels are ${JSON.stringify(trimmed)}, expected ${JSON.stringify(expectedLabels)}`,
    );
    for (const seat of ["[data-session-model]", "[data-session-tokens]", "[data-session-duration]", "[data-session-skills]"]) {
      const count = await rows.nth(index).locator(seat).count();
      check(count === 1, `row ${index + 1}: expected one ${seat} seat, measured ${count}`);
    }
  }

  /* running — a two-model set caps at +1; more than five skills cap at +2. */
  const running = rows.nth(0);
  const runningModel = (await running.locator("[data-session-model]").textContent())?.trim() ?? "";
  check(runningModel.includes("+1"), `running row: the two-model set does not state +1 (read ${JSON.stringify(runningModel)})`);
  const runningSkills = (await running.locator("[data-session-skills]").textContent())?.trim() ?? "";
  check(runningSkills.includes("+2"), `running row: seven skills do not cap at +2 (read ${JSON.stringify(runningSkills)})`);
  const chipCount = await running.locator("[data-session-skill]").count();
  check(chipCount === 5, `running row: expected five skill chips plus +2, measured ${chipCount} chips`);
  const chipTitles = await running.locator("[data-session-skill]").evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("title") ?? ""),
  );
  check(
    chipTitles.some((title) => title.includes("partial")),
    "running row: no skill chip marks a partial read on its title",
  );
  const sourceHooks = await running
    .locator("[data-session-skill]")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-skill-sources") ?? ""));
  check(
    sourceHooks.every((value) => value.length > 0),
    "running row: a skill chip carries no data-skill-sources evidence",
  );

  /* closed — one model, no +N cap. */
  const closed = rows.nth(1);
  const closedModel = (await closed.locator("[data-session-model]").textContent())?.trim() ?? "";
  check(!closedModel.includes("+"), `closed row: a single-model row states a +N cap (read ${JSON.stringify(closedModel)})`);
  const closedDuration = (await closed.locator("[data-session-duration]").textContent())?.trim() ?? "";
  check(
    closedDuration.includes("last turn") && closedDuration.includes("last active"),
    `closed row: the duration line is ${JSON.stringify(closedDuration)}, expected active · last turn · last active`,
  );

  /* partial — the present fields render, every missing one is an em dash whose
     title names the runtime, and no value collapses to 0. */
  const partial = rows.nth(2);
  const partialTokens = (await partial.locator("[data-session-tokens]").textContent())?.trim() ?? "";
  check(partialTokens.includes("—"), `partial row: no em dash in the tokens line (read ${JSON.stringify(partialTokens)})`);
  const partialSkills = (await partial.locator("[data-session-skills]").textContent())?.trim() ?? "";
  check(partialSkills.includes("—"), `partial row: no em dash in the skills line (read ${JSON.stringify(partialSkills)})`);
  const missingTitles = await partial
    .locator("[data-session-telemetry] [data-i18n-title]")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("title") ?? ""));
  check(missingTitles.length > 0, "partial row: no missing-value seat carries the not-reported title");
  check(
    missingTitles.every((title) => title.trim().length > 0),
    "partial row: an em dash carries no title explaining the missing value",
  );
  const partialZero = await partial.locator("[data-session-telemetry]").textContent();
  check(
    !/(^|\s)0(\s|$)/.test(partialZero ?? ""),
    "partial row: a missing value rendered as 0 instead of —",
  );

  /* no-telemetry — the strip is absent, not an empty shell. */
  const last = rows.nth(3);
  const lastStrips = await last.locator("[data-session-telemetry]").count();
  check(lastStrips === 0, `no-telemetry row: expected no strip, measured ${lastStrips}`);
  const lastRows = await last.locator("[data-session-telemetry] [data-session-model]").count();
  check(lastRows === 0, "no-telemetry row: an empty four-row skeleton was rendered");

  check(consoleErrors.length === 0, `console errors: ${consoleErrors.join(" | ")}`);
  check(pageErrors.length === 0, `page errors: ${pageErrors.join(" | ")}`);

  await context.close();
} finally {
  await browser.close();
}

if (failures.length > 0) {
  console.error(`B16 session telemetry — ${failures.length} failure(s):`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}

console.log(
  "B16 session telemetry — four session rows cover running / closed / partial / no-telemetry; " +
    "four label rows each; missing values are — with a title; +N caps and the partial marker hold; no console or page errors",
);
