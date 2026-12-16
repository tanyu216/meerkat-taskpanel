/**
 * The loop's logger keeps its old calling convention (`log(line)`) and its
 * `supervisor: ` prefix, but now gets levels, a timestamp, rotation and
 * redaction from `foundation/log.mjs`.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe, it } from "node:test";

import { createLogger } from "../../src/orchestrator/runtime.mjs";

const tempDir = () => mkdtempSync(join(tmpdir(), "tp-loop-log-"));

/** Collect what the loop writes to stderr (its logger writes there directly). */
function captureStderr(fn) {
  const original = process.stderr.write;
  let text = "";
  process.stderr.write = (chunk) => {
    text += String(chunk);
    return true;
  };
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return text;
}

describe("orchestrator/logging — the loop's line logger", () => {
  it("names the loop in a `component=` field on stderr", () => {
    const dir = tempDir();
    const log = createLogger({
      log: join(dir, "supervisor.log"),
      logLevel: "info",
      actorKind: "claude",
    });
    const text = captureStderr(() => log("tick: patrol 0 workflow 0 poll 0"));
    assert.match(
      text,
      /^time=\d{4}-\d{2}-\d{2}T\S+ level=info component=supervisor msg="tick: patrol 0 workflow 0 poll 0"/m,
    );
  });

  it("names the actor kind on every line, because the file is shared", () => {
    const dir = tempDir();
    const log = createLogger({
      log: join(dir, "supervisor.log"),
      logLevel: "info",
      actorKind: "codex",
    });
    const text = captureStderr(() => log("tick"));
    assert.match(text, / actor_kind=codex$/m);
  });

  it("still names a kind when the caller has none", () => {
    const dir = tempDir();
    const log = createLogger({ log: join(dir, "supervisor.log"), logLevel: "info" });
    const text = captureStderr(() => log("tick"));
    assert.match(text, / actor_kind=unknown$/m);
  });

  it("appends a timestamped, levelled line to the loop log", () => {
    const dir = tempDir();
    const path = join(dir, "supervisor.log");
    const log = createLogger({ log: path, logLevel: "info", actorKind: "claude" });
    captureStderr(() => log("continue: would run: claude"));
    log.close();
    assert.match(
      readFileSync(path, "utf8"),
      /^time=\d{4}-\d{2}-\d{2}T\S+ level=info component=supervisor msg="continue: would run: claude" actor_kind=claude$/m,
    );
  });

  it("honours a failure level given as the second argument", () => {
    const dir = tempDir();
    const log = createLogger({ log: join(dir, "supervisor.log"), logLevel: "info" });
    const text = captureStderr(() => log("patrol failed", { level: "warn" }));
    assert.match(text, / level=warn component=supervisor msg="patrol failed"/);
  });

  it("carries the fields a caller names into the rendered logfmt line", () => {
    const dir = tempDir();
    const log = createLogger({
      log: join(dir, "supervisor.log"),
      logLevel: "info",
      actorKind: "claude",
    });
    const text = captureStderr(() =>
      log("session: worker:T-1:r1 opened with /linus", {
        event: "skill_opener",
        key: "worker:T-1:r1",
        command: "/linus",
        outcome: "ok",
        duration_ms: 12,
      }),
    );
    assert.match(text, / event=skill_opener /);
    assert.match(text, / key=worker:T-1:r1 /);
    assert.match(text, / command=\/linus /);
    assert.match(text, / outcome=ok /);
    assert.match(text, /\bduration_ms=12\b/);
  });

  it("renders a named error as its own field, not inside the message", () => {
    const dir = tempDir();
    const log = createLogger({ log: join(dir, "supervisor.log"), logLevel: "info" });
    const text = captureStderr(() =>
      log("session: worker:T-1:r1 skill opener failed", {
        level: "warn",
        event: "skill_opener",
        outcome: "failed",
        duration_ms: 600_001,
        error: "turn timed out after 600000ms",
      }),
    );
    assert.match(text, / level=warn /);
    assert.match(text, / error="turn timed out after 600000ms"/);
    assert.doesNotMatch(text, /msg="[^"]*turn timed out/);
  });

  it("writes no file during a dry run", () => {
    const dir = tempDir();
    const path = join(dir, "supervisor.log");
    const log = createLogger({ log: path, dryRun: true });
    captureStderr(() => log("dry"));
    log.close();
    assert.equal(existsSync(path), false);
  });

  it("redacts a token that reaches the loop log", () => {
    const dir = tempDir();
    const path = join(dir, "supervisor.log");
    const log = createLogger({ log: path, logLevel: "info" });
    const token = `td_${"c".repeat(64)}`;
    captureStderr(() => log(`token ${token}`));
    log.close();
    assert.doesNotMatch(readFileSync(path, "utf8"), /td_cccc/);
    assert.match(readFileSync(path, "utf8"), /td_\*\*\*\*/);
  });

  it("reads shared .env log settings and supports setLevel and setSinkParams hot updates", async () => {
    const { writeFileSync } = await import("node:fs");
    const dir = tempDir();
    const path = join(dir, "supervisor.log");
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "TASKD_LOG_LEVEL=warn\nTASKD_LOG_MAX_BYTES=4096\nTASKD_LOG_KEEP=3\n");
    const log = createLogger({ log: path, envFile }, {});
    assert.equal(log.level, "warn");
    assert.deepEqual(log.sinkParams(), { maxBytes: 4096, keep: 3 });

    log.setLevel("debug");
    log.setSinkParams({ maxBytes: 8192, keep: 7 });
    assert.equal(log.level, "debug");
    assert.deepEqual(log.sinkParams(), { maxBytes: 8192, keep: 7 });
    log.close();
  });
});
