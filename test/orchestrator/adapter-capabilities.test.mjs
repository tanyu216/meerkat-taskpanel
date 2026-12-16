/**
 * BM-11 (TP-0584) contract tests for the fail-closed adapter capability seam
 * (`src/orchestrator/adapter-capabilities.mjs` and `src/orchestrator/kind-session.mjs`).
 *
 * Covers:
 *   1. Nil = fail-closed semantics for Supplement, TerminalObserved, ResumeRejected, Interrupt.
 *   2. Defense-in-depth fail-closed handling on thrown errors and malformed verdicts.
 *   3. Opt-in undetectable list (`RESUME_REJECTION_UNDETECTABLE_KINDS`) keeping `pi` fail-closed.
 *   4. Backends outside the opt-in list distinguishing `not_rejected` vs `unknown` vs `rejected`.
 *   5. Declared capability matrix across all 4 resident adapters (`claude`, `codex`, `antigravity`, `pi`).
 *   6. Undeclared custom per-session and JSON-RPC adapters taking fail-closed branches end-to-end.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { writeFakeCli } from "../helpers/cross-platform.mjs";

import {
  CAPABILITY_REASON,
  RESUME_REJECTION_UNDETECTABLE_KINDS,
  RESUME_VERDICT,
  SESSION_CAPABILITIES,
  createSessionCapabilities,
  describeSessionCapabilities,
  invokeInterrupt,
  invokeResumeRejected,
  invokeSupplement,
  invokeTerminalObserved,
  isResumeRejectionUndetectable,
} from "../../src/orchestrator/adapter-capabilities.mjs";
import {
  createJsonRpcAdapter,
  createKindPool,
  createPerSessionAdapter,
} from "../../src/orchestrator/kind-session.mjs";

const temps = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-adapter-caps-"));
  temps.push(dir);
  return dir;
}

function makeFakeCli(dir, name, body) {
  return writeFakeCli(dir, name, body);
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("adapter-capabilities — contract constants and opt-in undetectable list", () => {
  it("freezes the four capability keys, tri-state resume verdict, and opt-in undetectable list", () => {
    assert.deepEqual(SESSION_CAPABILITIES, {
      SUPPLEMENT: "supplement",
      TERMINAL_OBSERVED: "terminalObserved",
      RESUME_REJECTED: "resumeRejected",
      INTERRUPT: "interrupt",
    });
    assert.deepEqual(RESUME_VERDICT, {
      REJECTED: "rejected",
      NOT_REJECTED: "not_rejected",
      UNKNOWN: "unknown",
    });
    assert.equal(RESUME_REJECTION_UNDETECTABLE_KINDS.has("pi"), true);
    assert.equal(isResumeRejectionUndetectable("pi"), true);
    assert.equal(isResumeRejectionUndetectable("claude"), false);
    assert.equal(isResumeRejectionUndetectable("codex"), false);
    assert.equal(isResumeRejectionUndetectable("antigravity"), false);
    assert.equal(isResumeRejectionUndetectable("custom-backend"), false);
    assert.equal(isResumeRejectionUndetectable(null), false);
  });
});

describe("adapter-capabilities — Nil = fail-closed for every optional callback", () => {
  it("normalizes omitted or non-function callbacks to null and reports all false in summary", () => {
    const caps = createSessionCapabilities({
      supplement: "not-a-fn",
      terminalObserved: true,
      resumeRejected: undefined,
      interrupt: null,
    });
    assert.equal(Object.isFrozen(caps), true);
    assert.equal(caps.supplement, null);
    assert.equal(caps.terminalObserved, null);
    assert.equal(caps.resumeRejected, null);
    assert.equal(caps.interrupt, null);
    assert.deepEqual(describeSessionCapabilities(caps), {
      supplement: false,
      terminalObserved: false,
      resumeRejected: false,
      interrupt: false,
    });
  });

  it("fails closed on all four invokers when capabilities are null or absent on the handle", async () => {
    const handles = [
      null,
      undefined,
      {},
      { actorKind: "custom-minimal", capabilities: createSessionCapabilities({}) },
    ];

    for (const handle of handles) {
      const sup = await invokeSupplement(handle, { text: "steer" });
      assert.equal(sup.ok, false);
      assert.equal(sup.supported, false);
      assert.equal(sup.reason, CAPABILITY_REASON.CAPABILITY_UNSUPPORTED);

      const term = invokeTerminalObserved(handle);
      assert.equal(term.observed, false);
      assert.equal(term.supported, false);
      assert.equal(term.reason, CAPABILITY_REASON.CAPABILITY_UNSUPPORTED);

      const res = invokeResumeRejected(handle);
      assert.equal(res.verdict, RESUME_VERDICT.UNKNOWN);
      assert.equal(res.checked, false);
      assert.equal(res.rejected, false);
      assert.equal(res.supported, false);
      assert.equal(res.optInUndetectable, false);
      assert.equal(res.reason, CAPABILITY_REASON.CAPABILITY_UNSUPPORTED);

      const intr = await invokeInterrupt(handle);
      assert.equal(intr.ok, false);
      assert.equal(intr.supported, false);
      assert.equal(intr.reason, CAPABILITY_REASON.CAPABILITY_UNSUPPORTED);
    }
  });

  it("fails closed when a declared callback throws, rejects, or returns an invalid verdict", async () => {
    const throwingHandle = {
      actorKind: "codex",
      capabilities: createSessionCapabilities({
        supplement: async () => {
          throw new Error("pipe broken");
        },
        terminalObserved: () => {
          throw new Error("state corrupt");
        },
        resumeRejected: () => {
          throw new Error("probe crash");
        },
        interrupt: async () => {
          throw new Error("cancel failed");
        },
      }),
    };

    const sup = await invokeSupplement(throwingHandle, { text: "hi" });
    assert.equal(sup.ok, false);
    assert.equal(sup.supported, true);
    assert.equal(sup.reason, CAPABILITY_REASON.CAPABILITY_ERROR);
    assert.match(sup.error, /pipe broken/);

    const term = invokeTerminalObserved(throwingHandle);
    assert.equal(term.observed, false);
    assert.equal(term.supported, true);
    assert.equal(term.reason, CAPABILITY_REASON.CAPABILITY_ERROR);

    const res = invokeResumeRejected(throwingHandle);
    assert.equal(res.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(res.checked, false);
    assert.equal(res.rejected, false);
    assert.equal(res.supported, true);
    assert.equal(res.reason, CAPABILITY_REASON.CAPABILITY_ERROR);

    const intr = await invokeInterrupt(throwingHandle);
    assert.equal(intr.ok, false);
    assert.equal(intr.supported, true);
    assert.equal(intr.reason, CAPABILITY_REASON.CAPABILITY_ERROR);

    const badVerdictHandle = {
      actorKind: "codex",
      capabilities: createSessionCapabilities({
        terminalObserved: () => "truthy-string",
        resumeRejected: () => ({ verdict: "maybe" }),
      }),
    };
    assert.equal(invokeTerminalObserved(badVerdictHandle).observed, false);
    const invalid = invokeResumeRejected(badVerdictHandle);
    assert.equal(invalid.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(invalid.checked, false);
    assert.equal(invalid.rejected, false);
    assert.equal(invalid.reason, CAPABILITY_REASON.INVALID_VERDICT);
  });

  it("handles declared happy paths, structured refusals, string verdicts, and null inputs", async () => {
    assert.deepEqual(describeSessionCapabilities(null), {
      supplement: false,
      terminalObserved: false,
      resumeRejected: false,
      interrupt: false,
    });
    assert.equal(createSessionCapabilities(null).supplement, null);

    let supplementReturn = { ok: true, delivered: true };
    let interruptReturn = undefined;
    let verdictReturn = RESUME_VERDICT.NOT_REJECTED;
    const handle = {
      actorKind: "codex",
      capabilities: createSessionCapabilities(
        {
          supplement: async () => supplementReturn,
          terminalObserved: () => true,
          resumeRejected: () => verdictReturn,
          interrupt: async () => interruptReturn,
        },
        { actorKind: "codex" },
      ),
    };
    assert.deepEqual(describeSessionCapabilities(handle), {
      supplement: true,
      terminalObserved: true,
      resumeRejected: true,
      interrupt: true,
    });

    const supOk = await invokeSupplement(handle, { text: "steer" });
    assert.equal(supOk.ok, true);
    assert.equal(supOk.supported, true);
    assert.equal(supOk.delivered, true);

    supplementReturn = { ok: false, retryable: true, reason: "turn_not_ready", error: "starting" };
    const supRetry = await invokeSupplement(handle, { text: "steer" });
    assert.equal(supRetry.ok, false);
    assert.equal(supRetry.supported, true);
    assert.equal(supRetry.retryable, true);
    assert.equal(supRetry.reason, "turn_not_ready");

    supplementReturn = { ok: false, reason: "queue_full", error: "buffer full" };
    const supDenied = await invokeSupplement(handle, { text: "steer" });
    assert.equal(supDenied.ok, false);
    assert.equal(supDenied.supported, true);
    assert.equal(supDenied.retryable, false);
    assert.equal(supDenied.reason, "queue_full");
    assert.equal(supDenied.error, "buffer full");

    supplementReturn = { ok: false };
    const supDefaultErr = await invokeSupplement(handle, { text: "steer" });
    assert.equal(supDefaultErr.ok, false);
    assert.equal(supDefaultErr.reason, CAPABILITY_REASON.CAPABILITY_ERROR);

    assert.equal(invokeTerminalObserved(handle).observed, true);

    const strVerdict = invokeResumeRejected(handle);
    assert.equal(strVerdict.verdict, RESUME_VERDICT.NOT_REJECTED);
    assert.equal(strVerdict.checked, true);
    assert.equal(strVerdict.reason, null);

    const intrOk = await invokeInterrupt(handle);
    assert.equal(intrOk.ok, true);
    assert.equal(intrOk.supported, true);

    interruptReturn = { ok: false, reason: CAPABILITY_REASON.SESSION_CLOSED, error: "already closed" };
    const intrClosed = await invokeInterrupt(handle);
    assert.equal(intrClosed.ok, false);
    assert.equal(intrClosed.supported, true);
    assert.equal(intrClosed.reason, CAPABILITY_REASON.SESSION_CLOSED);
    assert.equal(intrClosed.error, "already closed");

    interruptReturn = { ok: false };
    const intrDefaultErr = await invokeInterrupt(handle);
    assert.equal(intrDefaultErr.ok, false);
    assert.equal(intrDefaultErr.reason, CAPABILITY_REASON.CAPABILITY_ERROR);
  });
});

describe("adapter-capabilities — opt-in undetectable list vs tri-state backends outside the list", () => {
  it("forces opt-in undetectable backends (pi) to fail closed even if a callback is supplied", () => {
    const caps = createSessionCapabilities(
      {
        resumeRejected: () => ({ verdict: RESUME_VERDICT.NOT_REJECTED, reason: "optimistic" }),
      },
      { actorKind: "pi" },
    );
    assert.equal(caps.resumeRejected, null, "opt-in undetectable kind must strip resumeRejected callback");

    // Defense-in-depth: even bypassing createSessionCapabilities cannot make pi optimistic.
    const bypassed = {
      actorKind: "pi",
      capabilities: {
        supplement: null,
        terminalObserved: null,
        resumeRejected: () => ({ verdict: RESUME_VERDICT.NOT_REJECTED }),
        interrupt: null,
      },
    };
    const res = invokeResumeRejected(bypassed);
    assert.equal(res.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(res.checked, false);
    assert.equal(res.rejected, false);
    assert.equal(res.supported, false);
    assert.equal(res.optInUndetectable, true);
    assert.equal(res.reason, CAPABILITY_REASON.BACKEND_UNDETECTABLE_OPT_IN);
  });

  it("distinguishes checked not_rejected from unknown and rejected on backends outside the opt-in list", () => {
    let state = { verdict: RESUME_VERDICT.UNKNOWN, reason: CAPABILITY_REASON.RESUME_NOT_VERIFIED };
    const handle = {
      actorKind: "codex",
      capabilities: createSessionCapabilities(
        {
          resumeRejected: () => state,
        },
        { actorKind: "codex" },
      ),
    };

    const unknownVerdict = invokeResumeRejected(handle);
    assert.equal(unknownVerdict.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(unknownVerdict.checked, false);
    assert.equal(unknownVerdict.rejected, false);
    assert.equal(unknownVerdict.supported, true);
    assert.equal(unknownVerdict.optInUndetectable, false);
    assert.equal(unknownVerdict.reason, CAPABILITY_REASON.RESUME_NOT_VERIFIED);

    state = { verdict: RESUME_VERDICT.NOT_REJECTED, reason: CAPABILITY_REASON.RESUME_CONFIRMED };
    const notRejected = invokeResumeRejected(handle);
    assert.equal(notRejected.verdict, RESUME_VERDICT.NOT_REJECTED);
    assert.equal(notRejected.checked, true);
    assert.equal(notRejected.rejected, false);
    assert.equal(notRejected.supported, true);
    assert.equal(notRejected.optInUndetectable, false);
    assert.equal(notRejected.reason, CAPABILITY_REASON.RESUME_CONFIRMED);

    // Explicitly distinguishable: not_rejected vs unknown differ on both verdict and checked.
    assert.notEqual(notRejected.verdict, unknownVerdict.verdict);
    assert.notEqual(notRejected.checked, unknownVerdict.checked);

    state = { verdict: RESUME_VERDICT.REJECTED, reason: CAPABILITY_REASON.RESUME_RPC_REJECTED };
    const rejected = invokeResumeRejected(handle);
    assert.equal(rejected.verdict, RESUME_VERDICT.REJECTED);
    assert.equal(rejected.checked, true);
    assert.equal(rejected.rejected, true);
    assert.equal(rejected.supported, true);
    assert.equal(rejected.optInUndetectable, false);
    assert.equal(rejected.reason, CAPABILITY_REASON.RESUME_RPC_REJECTED);
  });
});

describe("adapter-capabilities — existing resident adapter declarations", () => {
  it("declares honest capability matrices for claude, codex, antigravity, and pi (BM-12)", async () => {
    const expected = {
      claude: {
        supplement: true,
        terminalObserved: true,
        resumeRejected: true,
        interrupt: true,
        resumeRejectionUndetectable: false,
      },
      codex: {
        supplement: true,
        terminalObserved: true,
        resumeRejected: true,
        interrupt: true,
        resumeRejectionUndetectable: false,
      },
      antigravity: {
        supplement: false,
        terminalObserved: true,
        resumeRejected: true,
        interrupt: true,
        resumeRejectionUndetectable: false,
      },
      pi: {
        supplement: true,
        terminalObserved: true,
        resumeRejected: false,
        interrupt: true,
        resumeRejectionUndetectable: true,
      },
    };

    for (const [kind, want] of Object.entries(expected)) {
      const pool = createKindPool({ actorKind: kind, opts: {}, log: () => {} });
      assert.deepEqual(pool.declaredCapabilities, want, `${kind} declaredCapabilities`);
      await pool.close();
    }
  });
});

describe("adapter-capabilities — undeclared factory adapters fail closed end-to-end", () => {
  it("fails closed on all 4 callbacks for an undeclared per-session adapter even after a settled turn", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "bare-per-session.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "done", sessionId: "s-1", result: "ok" }));
      });
      `,
    );
    const createBarePool = createPerSessionAdapter({
      actorKind: "bare-per-session",
      defaultBin: "bare-per-session",
      args: () => [],
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(msg, ctx) {
        if (msg.sessionId) ctx.learnSessionId(msg.sessionId);
        if (msg.type === "done") ctx.finish({ ok: true, terminal: true, result: msg.result });
      },
    });

    const pool = createBarePool({ opts: {}, log: () => {}, bin });
    assert.deepEqual(pool.declaredCapabilities, {
      supplement: false,
      terminalObserved: false,
      resumeRejected: false,
      interrupt: false,
      resumeRejectionUndetectable: false,
    });

    const handle = pool.openSession({ cwd: dir, sessionId: "s-1" });
    assert.equal(handle.actorKind, "bare-per-session");
    assert.equal(handle.capabilities.supplement, null);
    assert.equal(handle.capabilities.terminalObserved, null);
    assert.equal(handle.capabilities.resumeRejected, null);
    assert.equal(handle.capabilities.interrupt, null);

    const outcome = await handle.send("hello");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.terminalObserved, false, "undeclared terminalObserved must fail closed to false");
    assert.equal(outcome.resumeVerdict, RESUME_VERDICT.UNKNOWN, "undeclared resumeRejected must fail closed to unknown");

    const sup = await invokeSupplement(handle, { text: "steer" });
    assert.equal(sup.ok, false);
    assert.equal(sup.supported, false);

    const term = invokeTerminalObserved(handle);
    assert.equal(term.observed, false);
    assert.equal(term.supported, false);

    const res = invokeResumeRejected(handle);
    assert.equal(res.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(res.checked, false);
    assert.equal(res.supported, false);

    const intr = await invokeInterrupt(handle);
    assert.equal(intr.ok, false);
    assert.equal(intr.supported, false);

    await pool.close();
  });

  it("fails closed on all 4 callbacks for an undeclared JSON-RPC adapter", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "bare-rpc.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "r-1" } }));
        } else if (msg.method === "prompt") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "done" } }));
        }
      });
      `,
    );

    const createBareRpcPool = createJsonRpcAdapter({
      actorKind: "bare-rpc",
      defaultBin: "bare-rpc",
      serverArgs: () => [],
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      routeKey: (_m, p) => p?.sid,
      async open({ cwd, sessionId }, ctx) {
        const res = await ctx.rpc.request("open", { cwd, sessionId });
        ctx.setRouteId(res.sid);
        ctx.learnSessionId(res.sid, { strict: true });
      },
      send(prompt, ctx) {
        return ctx.rpc
          .request("prompt", { sid: ctx.sessionId, prompt })
          .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }));
      },
      onNotification() {},
    });

    const pool = createBareRpcPool({ opts: {}, log: () => {}, bin });
    assert.deepEqual(pool.declaredCapabilities, {
      supplement: false,
      terminalObserved: false,
      resumeRejected: false,
      interrupt: false,
      resumeRejectionUndetectable: false,
    });

    const handle = pool.openSession({ cwd: dir, sessionId: "r-1" });
    const outcome = await handle.send("hello");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.terminalObserved, false);
    assert.equal(outcome.resumeVerdict, RESUME_VERDICT.UNKNOWN);

    assert.equal((await invokeSupplement(handle, { text: "x" })).supported, false);
    assert.equal(invokeTerminalObserved(handle).supported, false);
    assert.equal(invokeResumeRejected(handle).supported, false);
    assert.equal((await invokeInterrupt(handle)).supported, false);

    await pool.close();
  });
});
