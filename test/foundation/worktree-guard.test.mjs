/**
 * The worktree guard policy (`src/foundation/worktree-guard.mjs`).
 *
 * One policy for Claude, Codex and pi. The important branches are the deny (a
 * write to the protected primary checkout), the allow (a linked worktree, an
 * exempt path, a project that never opted in), and the honest gaps: a shell
 * command is text, not an execution plan.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decideGuard, normalizeAction, denyReason } from "../../src/foundation/worktree-guard.mjs";

const ROOT = "/repo";

/** A git runner answering the two probes the guard makes. */
function git({ linked = false } = {}) {
  return (cmd, argv) => {
    const joined = argv.join(" ");
    if (joined.includes("--show-toplevel")) {
      return { status: 0, stdout: linked ? `${ROOT}/.worktrees/a` : `${ROOT}\n`, stderr: "" };
    }
    if (joined.includes("--git-dir")) {
      return { status: 0, stdout: linked ? `${ROOT}/.git/worktrees/a` : ".git\n", stderr: "" };
    }
    if (joined.includes("--git-common-dir")) {
      return { status: 0, stdout: ".git\n", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
}

const RULES = `${ROOT}/docs/agents/branch-worktree-workflow.md`;
const LEGACY_RULES = `${ROOT}/docs/agents/worktrees.md`;
const exists = (path) => path === RULES;

/** A Claude payload for one edit. */
const claudeEdit = (path) => ({
  tool_name: "Edit",
  tool_input: { file_path: path },
});

describe("normalizeAction", () => {
  it("normalizes each runtime's write tools", () => {
    assert.deepEqual(normalizeAction("claude", claudeEdit("/repo/a")), {
      kind: "edit",
      paths: ["/repo/a"],
    });
    assert.deepEqual(
      normalizeAction("pi", { toolName: "write", input: { path: "a" } }),
      { kind: "edit", paths: ["a"] },
    );
    assert.deepEqual(
      normalizeAction("codex", {
        tool_name: "apply_patch",
        tool_input: { input: "*** Begin Patch\n*** Update File: src/a.mjs\n*** End Patch" },
      }),
      { kind: "edit", paths: ["src/a.mjs"] },
    );
    assert.deepEqual(normalizeAction("claude", { tool_name: "Read", tool_input: {} }), null);
  });
});

describe("decideGuard", () => {
  it("denies an edit to the protected primary checkout", () => {
    const result = decideGuard({
      runtime: "claude",
      payload: claudeEdit(`${ROOT}/src/a.mjs`),
      cwd: ROOT,
      run: git(),
      exists,
    });
    assert.equal(result.decision, "deny");
    assert.match(result.reason, /primary checkout/);
    assert.match(result.reason, /taskctl worktree create/);
  });

  it("allows a linked worktree and exempt paths", () => {
    const linked = decideGuard({
      runtime: "claude",
      payload: claudeEdit(`${ROOT}/.worktrees/a/src/a.mjs`),
      cwd: `${ROOT}/.worktrees/a`,
      run: git({ linked: true }),
      exists,
    });
    assert.equal(linked.decision, "allow");

    for (const path of [
      `${ROOT}/node_modules/x.js`,
      `${ROOT}/.meerkat/TP-1/card.md`,
      RULES,
      LEGACY_RULES,
    ]) {
      const result = decideGuard({
        runtime: "claude",
        payload: claudeEdit(path),
        cwd: ROOT,
        run: git(),
        exists,
      });
      assert.equal(result.decision, "allow", `${path} is exempt`);
    }
  });

  it("allows when the project never opted in", () => {
    const result = decideGuard({
      runtime: "claude",
      payload: claudeEdit(`${ROOT}/src/a.mjs`),
      cwd: ROOT,
      run: git(),
      exists: () => false,
    });
    assert.equal(result.decision, "allow");
  });

  it("still honours the page's former name so an existing project keeps its guard", () => {
    const result = decideGuard({
      runtime: "claude",
      payload: claudeEdit(`${ROOT}/src/a.mjs`),
      cwd: ROOT,
      run: git(),
      exists: (path) => path === LEGACY_RULES,
    });
    assert.equal(result.decision, "deny", "the legacy marker is still an opt-in");
  });

  it("denies a write-like shell command in the checkout", () => {
    for (const command of [
      "sed -i s/a/b/ src/a.mjs",
      "echo x > README.md",
      "rm -rf src",
      // Removing a worktree is `taskctl worktree leave`, never a raw rm: the
      // registration would survive the directory.
      "rm -rf .worktrees/a",
    ]) {
      const result = decideGuard({
        runtime: "claude",
        payload: { tool_name: "Bash", tool_input: { command } },
        cwd: ROOT,
        run: git(),
        exists,
      });
      assert.equal(result.decision, "deny", command);
    }
  });

  it("allows reads and commands that only touch exempt roots", () => {
    for (const command of [
      "ls -la",
      "git status",
      "taskctl worktree create a",
      "cp /tmp/a /tmp/b",
    ]) {
      const result = decideGuard({
        runtime: "claude",
        payload: { tool_name: "Bash", tool_input: { command } },
        cwd: ROOT,
        run: git(),
        exists,
      });
      assert.equal(result.decision, "allow", command);
    }
  });

  it("applies the same decision to Codex and pi payloads", () => {
    const codex = decideGuard({
      runtime: "codex",
      payload: {
        tool_name: "apply_patch",
        tool_input: { input: "*** Update File: src/a.mjs" },
      },
      cwd: ROOT,
      run: git(),
      exists,
    });
    assert.equal(codex.decision, "deny");

    const pi = decideGuard({
      runtime: "pi",
      payload: { toolName: "edit", input: { path: "src/a.mjs" } },
      cwd: ROOT,
      run: git(),
      exists,
    });
    assert.equal(pi.decision, "deny");
  });

  it("denies a native EnterWorktree creation and allows entering a path", () => {
    const named = decideGuard({
      runtime: "claude",
      payload: { tool_name: "EnterWorktree", tool_input: { name: "feature" } },
      cwd: ROOT,
      run: git(),
      exists,
    });
    assert.equal(named.decision, "deny");
    assert.match(named.reason, /taskctl worktree create/);

    const pathed = decideGuard({
      runtime: "claude",
      payload: { tool_name: "EnterWorktree", tool_input: { path: `${ROOT}/.worktrees/feature` } },
      cwd: ROOT,
      run: git(),
      exists,
    });
    assert.equal(pathed.decision, "allow");
  });

  it("fails open when git cannot answer", () => {
    const result = decideGuard({
      runtime: "claude",
      payload: claudeEdit(`${ROOT}/src/a.mjs`),
      cwd: ROOT,
      run: () => null,
      exists,
      readFile: () => "",
    });
    assert.equal(result.decision, "allow");
  });
});

const SCOPE = `${ROOT}/docs/agents/worktree-scope.json`;

/** A project carrying the rules page and a scope file with raw text `body`. */
function scoped(body, { page = true, readFile = () => body } = {}) {
  return {
    exists: (path) => (page && path === RULES) || path === SCOPE,
    readFile,
  };
}

describe("decideGuard with a scope file", () => {
  it("disarms the project when enforce is false, even with the rules page", () => {
    const project = scoped(JSON.stringify({ enforce: false }));
    const result = decideGuard({
      runtime: "claude",
      payload: claudeEdit(`${ROOT}/src/a.mjs`),
      cwd: ROOT,
      run: git(),
      ...project,
    });
    assert.equal(result.decision, "allow");
    assert.match(result.reason, /scope/);
  });

  it("arms from the scope file alone, without the rules page", () => {
    const project = scoped(JSON.stringify({ enforce: true }), { page: false });
    const result = decideGuard({
      runtime: "claude",
      payload: claudeEdit(`${ROOT}/src/a.mjs`),
      cwd: ROOT,
      run: git(),
      ...project,
    });
    assert.equal(result.decision, "deny");
  });

  it("allows the free prefixes and denies the rest of the checkout", () => {
    const project = scoped(JSON.stringify({ enforce: true, free: ["strategies"] }));
    const decide = (path) =>
      decideGuard({
        runtime: "claude",
        payload: claudeEdit(path),
        cwd: ROOT,
        run: git(),
        ...project,
      });

    assert.equal(decide(`${ROOT}/strategies/x/src/signal.py`).decision, "allow");
    assert.equal(decide(`${ROOT}/quantstrat/data/a.py`).decision, "deny");
    assert.equal(
      decide(`${ROOT}/strategies-notes/a.md`).decision,
      "deny",
      "a free prefix matches whole path segments only",
    );
  });

  it("keeps the scope file itself unwritable for a guarded session", () => {
    const project = scoped(JSON.stringify({ enforce: true, free: ["strategies"] }));
    const result = decideGuard({
      runtime: "claude",
      payload: claudeEdit(SCOPE),
      cwd: ROOT,
      run: git(),
      ...project,
    });
    assert.equal(result.decision, "deny");

    const created = decideGuard({
      runtime: "claude",
      payload: claudeEdit(SCOPE),
      cwd: ROOT,
      run: git(),
      exists,
    });
    assert.equal(created.decision, "deny", "a page-armed project cannot create its own switch");
  });

  it("never lets a free prefix license the scope file itself", () => {
    const cases = [
      { body: JSON.stringify({ enforce: true, free: ["docs/agents"] }), siblingFree: true },
      { body: JSON.stringify({ enforce: true, free: ["docs"] }), siblingFree: true },
      {
        body: JSON.stringify({ enforce: true, free: ["docs/agents/worktree-scope.json"] }),
        siblingFree: false,
      },
    ];
    for (const { body, siblingFree } of cases) {
      const project = scoped(body);
      const decide = (payload, cwd = ROOT) =>
        decideGuard({ runtime: "claude", payload, cwd, run: git(), ...project });

      assert.equal(decide(claudeEdit(SCOPE)).decision, "deny", `edit: ${body}`);
      assert.equal(
        decide({ tool_name: "Bash", tool_input: { command: `echo x > ${SCOPE}` } }).decision,
        "deny",
        `absolute shell: ${body}`,
      );
      assert.equal(
        decide(
          { tool_name: "Bash", tool_input: { command: "echo x > worktree-scope.json" } },
          `${ROOT}/docs/agents`,
        ).decision,
        "deny",
        `relative shell from a free cwd: ${body}`,
      );
      assert.equal(
        decide(claudeEdit(`${ROOT}/docs/agents/notes.md`)).decision,
        siblingFree ? "allow" : "deny",
        `sibling write: ${body}`,
      );
    }
  });

  it("honours the free prefixes for shell cwd and absolute paths", () => {
    const project = scoped(JSON.stringify({ enforce: true, free: ["strategies"] }));
    const decide = (command, cwd = ROOT) =>
      decideGuard({
        runtime: "claude",
        payload: { tool_name: "Bash", tool_input: { command } },
        cwd,
        run: git(),
        ...project,
      });

    assert.equal(decide("echo x > a.py", `${ROOT}/strategies`).decision, "allow");
    assert.equal(decide(`cp /tmp/a ${ROOT}/strategies/a`).decision, "allow");
    assert.equal(decide("echo x > a.py").decision, "deny");
    assert.equal(
      decide(`echo x > ${ROOT}/quantstrat/data/a.py`, `${ROOT}/strategies`).decision,
      "deny",
      "a free cwd does not license an absolute path into the protected area",
    );
  });

  it("fails open on an unreadable, malformed or invalid scope file", () => {
    const bodies = [
      "{",
      "[]",
      "null",
      JSON.stringify({ free: [] }),
      JSON.stringify({ enforce: "yes" }),
      JSON.stringify({ enforce: true, free: "strategies" }),
      JSON.stringify({ enforce: true, free: [1] }),
      JSON.stringify({ enforce: true, free: ["../outside"] }),
      JSON.stringify({ enforce: true, free: ["/absolute"] }),
    ];
    for (const body of bodies) {
      const result = decideGuard({
        runtime: "claude",
        payload: claudeEdit(`${ROOT}/src/a.mjs`),
        cwd: ROOT,
        run: git(),
        ...scoped(body),
      });
      assert.equal(result.decision, "allow", body);
      assert.match(result.reason, /worktree-scope\.json/, body);
    }

    const unreadable = decideGuard({
      runtime: "claude",
      payload: claudeEdit(`${ROOT}/src/a.mjs`),
      cwd: ROOT,
      run: git(),
      ...scoped("{}", { readFile: () => { throw new Error("EACCES"); } }),
    });
    assert.equal(unreadable.decision, "allow");
    assert.match(unreadable.reason, /unreadable/);
  });
});

describe("denyReason", () => {
  it("names the runtime-specific next command", () => {
    const reason = denyReason({ root: ROOT, target: `${ROOT}/src/a.mjs` });
    assert.match(reason, /EnterWorktree/);
    assert.match(reason, /codex -C/);
    assert.match(reason, /cd "/);
  });
});
