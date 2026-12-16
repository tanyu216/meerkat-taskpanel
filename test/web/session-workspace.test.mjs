/**
 * TP-0500 — the Sessions tab's workspace block: the directory and lane branch a
 * conversation runs in.
 *
 * Three rules are worth pinning here:
 *
 *   * both values come from the row's `meta` (`cwd`, `branch`) — the loop's own
 *     observations — and from nothing else; the browser never runs git and never
 *     touches the local filesystem;
 *   * a row that records one of them renders that line only, and a row that
 *     records neither renders no block and no placeholder;
 *   * the drawer's markup binds the block to the view function, conditionally —
 *     the two states the card asks for are the presence and the absence of the
 *     hook in the rendered session row.
 *
 * Static text reading plus the pure view function — no browser, no build.
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { sessionWorkspace } from "../../web/src/lib/session-workspace.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const SRC = resolve(ROOT, "web/src");
const SESSIONS_TAB = resolve(SRC, "components/detail/DetailSessionsTab.vue");

/** Every `.vue` / `.js` file under `web/src`, recursively. */
function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith(".vue") || name.endsWith(".js")) out.push(path);
  }
  return out;
}

const CWD = "/repo/.worktrees/TP-0500-tab-workspace-agent-git";
const BRANCH = "lane/TP-0500-tab-workspace-agent-git";

describe("web/session-workspace — the view", () => {
  it("returns the recorded directory and branch", () => {
    assert.deepEqual(sessionWorkspace({ meta: { cwd: CWD, branch: BRANCH } }), {
      cwd: CWD,
      branch: BRANCH,
    });
  });

  it("keeps a line the row records alone", () => {
    assert.deepEqual(sessionWorkspace({ meta: { cwd: CWD } }), { cwd: CWD, branch: "" });
    assert.deepEqual(sessionWorkspace({ meta: { branch: BRANCH } }), { cwd: "", branch: BRANCH });
  });

  it("yields null when the row records no workspace — no placeholder", () => {
    for (const row of [
      { meta: {} },
      { meta: { native_session_id: "9dfec451-0087-423d-8160-29788a84718c" } },
      { meta: { cwd: "   ", branch: "" } },
      { meta: null },
      { meta: "cwd=/repo" },
      {},
      null,
      undefined,
      { meta: { cwd: 42, branch: ["lane/x"] } },
    ]) {
      assert.equal(sessionWorkspace(row), null, JSON.stringify(row));
    }
  });

  it("reads only `meta` — a row-level field is not a workspace", () => {
    assert.equal(sessionWorkspace({ cwd: CWD, branch: BRANCH }), null);
  });

  it("trims host-written text", () => {
    assert.deepEqual(sessionWorkspace({ meta: { cwd: `  ${CWD}\n`, branch: ` ${BRANCH} ` } }), {
      cwd: CWD,
      branch: BRANCH,
    });
  });
});

describe("web/session-workspace — the drawer's rendering", () => {
  /** @type {string} */
  const drawer = readFileSync(SESSIONS_TAB, "utf8");

  it("feeds every trail row through the view function", () => {
    const detailStore = readFileSync(
      new URL("../../web/src/stores/detail.js", import.meta.url),
      "utf8",
    );
    assert.match(
      detailStore,
      /workspace:\s*sessionWorkspace\(row\)/,
      "sessionTrail must carry `workspace: sessionWorkspace(row)`",
    );
  });

  it("renders the block only when the row records a workspace", () => {
    const block = drawer.match(/<dl v-if="row\.workspace"[^>]*data-session-workspace>/);
    assert.ok(block, "DetailSessionsTab.vue no longer guards the workspace block on row.workspace");
    assert.doesNotMatch(
      drawer,
      /data-session-workspace[^>]*>\s*(—|-|&mdash;)/,
      "the block must not render a placeholder",
    );
  });

  it("binds the directory and the branch, each guarded and copyable", () => {
    for (const [hook, field] of [
      ["data-session-workspace-dir", "cwd"],
      ["data-session-workspace-branch", "branch"],
    ]) {
      const line = drawer.match(new RegExp(`<div v-if="row\\.workspace\\.${field}"[^>]*>([\\s\\S]*?)</div>`));
      assert.ok(line, `no line guarded by row.workspace.${field}`);
      assert.match(line[1], new RegExp(`<span[^>]*${hook}[^>]*@click="copyText\\(row\\.workspace\\.${field}\\)"`), `${hook} is not a copy seat`);
      assert.match(line[1], /td-mono|td-st-mono/, `${hook} is not monospaced`);
    }
  });

  it("never touches the filesystem or a child process — the branch is board data", () => {
    const offenders = [];
    for (const path of sourceFiles(SRC)) {
      const text = readFileSync(path, "utf8");
      if (/node:child_process|node:fs|require\(["']child_process["']\)|require\(["']fs["']\)|\bexecSync\b|\bspawnSync\b|\brev-parse\b/.test(text)) {
        offenders.push(relative(ROOT, path));
      }
    }
    assert.deepEqual(offenders, [], "web/src must not run git or read the filesystem");
  });
});
