#!/usr/bin/env node
/**
 * TP-0804 · BM-12 Run Steering panel — real-browser verification leg run inside
 * `test/web/blocks.dom.test.mjs`.
 *
 * Host-only (Chromium/Playwright); exits 2 when `web/dist` or Playwright is
 * absent so `test/web/blocks.dom.test.mjs` records a skip in browserless
 * containers. Boots a real in-process `createTaskd` server (SQLite + 0019 +
 * real SSE) serving `web/dist`, and verifies:
 *   1. Steerable live `claude` session (`can_supplement=true`): Run Steering
 *      panel renders in Sessions tab with quota `0 / 3`, UUID `idem` submit,
 *      immediate `pending` badge & quota bump `1 / 3`.
 *   2. Real SSE partial refresh: server-side CAS receipt transitions
 *      (`retryable` -> `delivered`, and a second item -> `failed`) live-update
 *      badges and native hover `title` without a page reload.
 *   3. Quota cap reached (`3 / 3`): form hides and cap-reached notice renders.
 *   4. Reactive `en` / `zh` language switching updates panel copy.
 *   5. Unsupported live `antigravity` session (`can_supplement=false`): form
 *      is withheld and unsupported notice names `antigravity`.
 *   6. Zero console errors and zero page errors.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTaskd } from "../../src/server/index.mjs";
import { DIST, resolvePlaywright } from "./dom-smoke.mjs";

if (!existsSync(join(DIST, "index.html"))) {
  console.error("web/dist is not built — run `npm -w web run build`");
  process.exit(2);
}

const pw = await resolvePlaywright();
if (!pw) {
  console.error("Playwright not installed on this host — skipping browser leg");
  process.exit(2);
}

const failures = [];
const check = (ok, msg) => {
  if (!ok) failures.push(msg);
};

const dir = mkdtempSync(join(tmpdir(), "tp0804-steer-dom-"));
const daemon = await createTaskd({
  dataDir: dir,
  host: "127.0.0.1",
  port: 0,
  staticDir: DIST,
  ssePollMs: 40,
  env: { TASKCTL_HUMAN: "Terry" },
});

let browser = null;

try {
  const baseUrl = daemon.url;
  const api = async (method, path, body, headers = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = await res.json();
    if (!res.ok || json.ok !== true) {
      throw new Error(`${method} ${path} failed (${res.status}): ${JSON.stringify(json)}`);
    }
    return json.data;
  };
  const actorHeader = (kind, id) => ({ "x-taskctl-actor": JSON.stringify({ kind, id }) });
  const boardHeaders = actorHeader("system", "Board");
  const claudeHeaders = actorHeader("claude", "Developer");
  const agyHeaders = actorHeader("antigravity", "Tester");

  await api("POST", "/api/v1/projects", { id: "SD", name: "SteerDemo" });

  // Card 1: live steerable claude session
  const { task: t1 } = await api("POST", "/api/v1/tasks", {
    project_id: "SD",
    title: "Steerable live task",
    description: "Verify mid-run steering UI",
    assignee: "Developer",
    assignee_kind: "claude",
    status: "todo",
    acceptance: ["Steering works end-to-end"],
  });
  await api("POST", `/api/v1/tasks/${t1.identifier}/claim`, {}, claudeHeaders);
  await api(
    "POST",
    `/api/v1/tasks/${t1.identifier}/sessions`,
    {
      owner: "Developer",
      owner_kind: "claude",
      seg: "worker",
      session_id: "sess-claude-dom-1",
      pid: process.pid,
      meta: { can_supplement: "true", loop_id: "loop-dom-test" },
    },
    boardHeaders,
  );

  // Card 2: live unsupported antigravity session
  const { task: t2 } = await api("POST", "/api/v1/tasks", {
    project_id: "SD",
    title: "Unsupported antigravity task",
    description: "Verify fail-closed preflight notice",
    assignee: "Tester",
    assignee_kind: "antigravity",
    status: "todo",
    acceptance: ["Unsupported notice shown"],
  });
  await api("POST", `/api/v1/tasks/${t2.identifier}/claim`, {}, agyHeaders);
  await api(
    "POST",
    `/api/v1/tasks/${t2.identifier}/sessions`,
    {
      owner: "Tester",
      owner_kind: "antigravity",
      seg: "worker",
      session_id: "sess-agy-dom-1",
      pid: process.pid,
      meta: { can_supplement: "false", loop_id: "loop-dom-test" },
    },
    boardHeaders,
  );

  try {
    browser = await pw.chromium.launch({ headless: true });
  } catch (err) {
    console.error(`Chromium unavailable: ${err.message}`);
    process.exit(2);
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const postedIdems = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes("/supplements")) {
      try {
        const body = JSON.parse(req.postData() ?? "{}");
        if (body.idem) postedIdems.push(body.idem);
      } catch {
        // ignore non-json
      }
    }
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  // Ensure English first for predictable assertions
  await page.waitForSelector(`[data-card][data-identifier="${t1.identifier}"]`);

  // 1. Open steerable card SD-1 -> Sessions tab
  await page.click(`[data-card][data-identifier="${t1.identifier}"]`);
  await page.waitForSelector('[data-detail-tab="sessions"]:not([hidden])');
  await page.click('[data-detail-tab="sessions"]');
  await page.waitForSelector("[data-run-steering]");

  const beforeSubmit = await page.evaluate(() => ({
    quota: document.querySelector("[data-steer-quota]")?.textContent?.trim() ?? "",
    hasForm: document.querySelector("[data-steer-form]") !== null,
    hasUnsupported: document.querySelector("[data-steer-unsupported]") !== null,
    hasCapReached: document.querySelector("[data-steer-cap-reached]") !== null,
    submitDisabled: document.querySelector("[data-steer-submit]")?.disabled ?? null,
    textareaClass: document.querySelector("[data-steer-input]")?.className ?? "",
  }));
  check(beforeSubmit.hasForm === true && !beforeSubmit.hasUnsupported && !beforeSubmit.hasCapReached, `expected steerable form, got ${JSON.stringify(beforeSubmit)}`);
  check(beforeSubmit.quota.includes("0 / 3"), `expected initial quota 0 / 3, got ${beforeSubmit.quota}`);
  check(beforeSubmit.submitDisabled === true, "submit must be disabled when draft is empty");
  check(beforeSubmit.textareaClass.includes("td-textarea"), `textarea must use td-textarea, got ${beforeSubmit.textareaClass}`);

  // 2. Submit supplement #1
  await page.fill("[data-steer-input]", "Please keep API error codes backwards-compatible.");
  await page.click("[data-steer-submit]");
  await page.waitForSelector('[data-steer-item][data-steer-status="pending"]');

  const firstItemId = await page.getAttribute("[data-steer-item]", "data-steer-id");
  const quotaAfter1 = await page.textContent("[data-steer-quota]");
  check(Boolean(firstItemId), "first supplement item must carry data-steer-id");
  check(quotaAfter1?.includes("1 / 3"), `expected quota 1 / 3 after first submit, got ${quotaAfter1}`);
  check(
    postedIdems.length === 1 && /^[0-9a-f-]{20,}$/i.test(postedIdems[0]),
    `expected UUID idem on POST, got ${JSON.stringify(postedIdems)}`,
  );

  // 3. Server transitions #1 -> retryable via receipt -> verify SSE updates DOM live
  await api(
    "POST",
    `/api/v1/supplements/${firstItemId}/receipt`,
    {
      status: "retryable",
      dispatch_gen: 1,
      reason: "turn_not_ready",
      error: "awaiting active turn",
    },
    boardHeaders,
  );
  await page.waitForSelector(`[data-steer-id="${firstItemId}"][data-steer-status="retryable"]`, { timeout: 5_000 });
  const retryableTitle = await page.getAttribute(`[data-steer-id="${firstItemId}"] [data-steer-status-badge]`, "title");
  check(
    Boolean(retryableTitle && retryableTitle.includes("awaiting active turn")),
    `retryable badge title must carry detail, got ${JSON.stringify(retryableTitle)}`,
  );

  // 4. Server transitions #1 -> delivered -> verify SSE updates DOM live
  await api(
    "POST",
    `/api/v1/supplements/${firstItemId}/receipt`,
    {
      status: "delivered",
      dispatch_gen: 1,
    },
    boardHeaders,
  );
  await page.waitForSelector(`[data-steer-id="${firstItemId}"][data-steer-status="delivered"]`, { timeout: 5_000 });

  // 5. Submit #2 and transition -> failed -> verify badge & title
  await page.fill("[data-steer-input]", "Second note to exercise failed receipt");
  await page.click("[data-steer-submit]");
  await page.waitForFunction(() => document.querySelectorAll("[data-steer-item]").length === 2);
  const secondItemId = await page.evaluate(() => {
    const items = [...document.querySelectorAll("[data-steer-item]")];
    return items.at(-1)?.getAttribute("data-steer-id") ?? null;
  });
  await api(
    "POST",
    `/api/v1/supplements/${secondItemId}/receipt`,
    {
      status: "failed",
      dispatch_gen: 1,
      reason: "timeout",
      error: "turn timed out",
    },
    boardHeaders,
  );
  await page.waitForSelector(`[data-steer-id="${secondItemId}"][data-steer-status="failed"]`, { timeout: 5_000 });
  const failedTitle = await page.getAttribute(`[data-steer-id="${secondItemId}"] [data-steer-status-badge]`, "title");
  check(
    Boolean(failedTitle && failedTitle.includes("turn timed out")),
    `failed badge title must include error detail, got ${JSON.stringify(failedTitle)}`,
  );

  // 6. Failed supplement #2 refunds its quota slot (used === 1 / 3);
  //    submit #3 (2 / 3) and #4 (3 / 3) -> cap reached!
  const quotaAfterFail = await page.textContent("[data-steer-quota]");
  check(quotaAfterFail?.includes("1 / 3"), `failed supplement must refund quota to 1 / 3, got ${quotaAfterFail}`);

  await page.fill("[data-steer-input]", "Third note takes slot 2 / 3");
  await page.click("[data-steer-submit]");
  await page.waitForFunction(() => document.querySelectorAll("[data-steer-item]").length === 3);

  await page.fill("[data-steer-input]", "Fourth note hits cap 3 / 3");
  await page.click("[data-steer-submit]");
  await page.waitForSelector("[data-steer-cap-reached]", { timeout: 5_000 });
  const capState = await page.evaluate(() => ({
    quota: document.querySelector("[data-steer-quota]")?.textContent?.trim() ?? "",
    hasForm: document.querySelector("[data-steer-form]") !== null,
    capText: document.querySelector("[data-steer-cap-reached]")?.textContent?.trim() ?? "",
    itemCount: document.querySelectorAll("[data-steer-item]").length,
  }));
  check(capState.quota.includes("3 / 3") && !capState.hasForm && capState.itemCount === 4, `expected cap reached state, got ${JSON.stringify(capState)}`);

  // 7. Language toggle zh <-> en updates Run Steering copy reactively
  await page.keyboard.press("Escape");
  await page.click("[data-lang-select]");
  await page.click('[data-lang-option="zh"]');
  await page.click(`[data-card][data-identifier="${t1.identifier}"]`);
  await page.waitForSelector('[data-detail-tab="sessions"]:not([hidden])');
  await page.click('[data-detail-tab="sessions"]');
  await page.waitForSelector("[data-steer-cap-reached]");
  const zhTitle = await page.textContent('[data-run-steering] [data-i18n="drawer.steer.title"]');
  const zhCap = await page.textContent("[data-steer-cap-reached]");
  check(zhTitle?.trim() === "运行中引导", `expected zh title 运行中引导, got ${JSON.stringify(zhTitle)}`);
  check(zhCap?.includes("已达引导上限"), `expected zh cap notice, got ${JSON.stringify(zhCap)}`);

  await page.keyboard.press("Escape");
  await page.click("[data-lang-select]");
  await page.click('[data-lang-option="en"]');

  // 8. Switch to unsupported antigravity card SD-2 -> verify preflight notice
  await page.click(`[data-card][data-identifier="${t2.identifier}"]`);
  await page.waitForSelector('[data-detail-tab="sessions"]:not([hidden])');
  await page.click('[data-detail-tab="sessions"]');
  await page.waitForSelector("[data-steer-unsupported]", { timeout: 5_000 });
  const agyState = await page.evaluate(() => ({
    title: document.querySelector('[data-run-steering] [data-i18n="drawer.steer.title"]')?.textContent?.trim() ?? "",
    hasForm: document.querySelector("[data-steer-form]") !== null,
    notice: document.querySelector("[data-steer-unsupported]")?.textContent?.trim() ?? "",
  }));
  check(
    agyState.title === "Mid-run guidance",
    `expected en title Mid-run guidance, got ${JSON.stringify(agyState.title)}`,
  );
  check(
    !agyState.hasForm && agyState.notice.includes("antigravity"),
    `expected antigravity unsupported notice with no form, got ${JSON.stringify(agyState)}`,
  );

  check(consoleErrors.length === 0, `console errors: ${JSON.stringify(consoleErrors)}`);
  check(pageErrors.length === 0, `page errors: ${JSON.stringify(pageErrors)}`);

  if (failures.length > 0) {
    console.error("run-steering-dom FAILED:\n" + failures.map((f) => `  - ${f}`).join("\n"));
    process.exitCode = 1;
  } else {
    console.log("run-steering-dom OK (steerable, UUID idem, 4-state SSE receipts, cap-reached, en/zh, unsupported preflight, 0 errors)");
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  await daemon.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
