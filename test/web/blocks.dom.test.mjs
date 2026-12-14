/**
 * The browser layer (L2) of the block contract, behind a skip guard.
 *
 * The real work lives in two host-side legs, both kept out of `test/**` so
 * `node --test` never collects them as suites: `web/scripts/dom-smoke.mjs` (the
 * block contract's DOM rules) and `web/scripts/combo-menu-geometry.mjs` (the
 * combobox popup's box and row metrics, C-COMBO-1). This wrapper runs each and:
 *
 *   * **skips** with a printed reason when a leg reports "cannot run" (exit 2)
 *     — no `web/dist`, no Playwright, no launchable Chromium, or (for the parity
 *     leg) no `design/prototype/index.html` to compare against. That is the
 *     container's normal state: the image carries no browser, and rendering is a
 *     host-allowed exception (plan §9.1 exception 4; `docs/maintenance/docker.md`).
 *   * **fails** on any other non-zero exit — a contract rule, a console error, a
 *     page error, a viewport overflow, a broken interaction, or a geometry
 *     assertion that does not hold.
 *
 * **Why the legs share one file.** They are the only checks in the suite that
 * launch a browser, and they run one after the other here on purpose: a second
 * browser-spawning *file* would put two Chromiums on the machine at the same
 * time, and that was measured (2026-10-15, T-20261015-065331) to flake this very
 * file — the whole `test/web` subset failed its `[data-nav]` wait with a second
 * browser in the run, and passed with that leg moved out of `test/**`.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe, it } from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const SCRIPT = resolve(ROOT, "web/scripts/dom-smoke.mjs");
const COMBO_SCRIPT = resolve(ROOT, "web/scripts/combo-menu-geometry.mjs");
const TELEMETRY_SCRIPT = resolve(ROOT, "web/scripts/session-telemetry-prototype.mjs");
const LLM_ROUTING_SCRIPT = resolve(ROOT, "web/scripts/llm-routing-dom.mjs");
const RUN_STEERING_SCRIPT = resolve(ROOT, "web/scripts/run-steering-dom.mjs");
const HAS_DIST = existsSync(resolve(ROOT, "web/dist/index.html"));

/**
 * Run one host-side leg and translate its exit code into skip / fail / pass.
 *
 * `requiresDist` is per leg because they do not read the same document: the two
 * shipped-app legs need `web/dist`, while TP-0415's design leg opens
 * `design/prototype/index.html` over `file://` and must still run where the app
 * has never been built (a fresh worktree, the normal state of a design round).
 */
function runLeg(t, script, label, { requiresDist = true } = {}) {
  if (!existsSync(script)) return t.skip(`${script} is missing`);
  if (requiresDist && !HAS_DIST) return t.skip("web/dist is not built — run `npm -w web run build`");

  const result = spawnSync(process.execPath, [script], { cwd: ROOT, encoding: "utf8", timeout: 180_000 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;

  if (result.status === 2) {
    // The leg could not find a browser; that is a skip, not a failure.
    return t.skip(output.trim() || "browser unavailable");
  }
  t.diagnostic(output.trim());
  assert.equal(result.status, 0, `${label} failed:\n${output}`);
}

describe("web/blocks.dom — the browser layer", () => {
  it("passes every DOM rule, console/page error and viewport check", (t) => {
    runLeg(t, SCRIPT, "the DOM harness");
  });

  it("holds the combo popup's box and row metrics on both surfaces", (t) => {
    runLeg(t, COMBO_SCRIPT, "the combo-menu geometry leg");
  });

  it("renders B16's session telemetry strip on the prototype (TP-0415)", (t) => {
    runLeg(t, TELEMETRY_SCRIPT, "the B16 session telemetry leg", { requiresDist: false });
  });

  it("verifies B28 routing rules editor, model combobox, SSE sync, empty-state bootstrap and B16 drawer provenance (TP-0750 / TP-0751)", (t) => {
    runLeg(t, LLM_ROUTING_SCRIPT, "the B28 routing rules, empty-state bootstrap & B16 provenance leg");
  });

  it("verifies BM-12 Run Steering panel, UUID idem, 4-state SSE receipts, quota cap, en/zh switch and unsupported preflight (TP-0804)", (t) => {
    runLeg(t, RUN_STEERING_SCRIPT, "the BM-12 Run Steering leg");
  });
});
