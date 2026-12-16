/**
 * The logging facility: level parsing, the text line format, redaction, sink
 * injection, the rotating file sink and the async correlation context.
 *
 * These are the only unit tests `src/foundation/log.mjs` gets, so every branch
 * that decides whether a line is emitted, how it renders, or what it leaks is
 * covered here.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe, it } from "node:test";

import {
  EVENT_LEVELS,
  LOG_LEVELS,
  createFileSink,
  createLogger,
  currentLogContext,
  envPositiveInt,
  formatLogRecord,
  levelFromEnv,
  parseLogLevel,
  withLogContext,
} from "../../src/foundation/log.mjs";
import { ACTIVITY_EVENTS } from "../../src/core/domain/enums.mjs";
import { assertPosixMode } from "../helpers/cross-platform.mjs";

const FIXED = new Date("2026-01-02T03:04:05.678Z");

/** The `level=` field, parsed the way a logfmt reader would. */
const levelOf = (line) => /(?:^| )level=(\w+)/.exec(line)?.[1];

/** A logger whose sink collects lines and whose clock is frozen. */
function capture(options = {}) {
  const lines = [];
  const logger = createLogger({
    clock: () => FIXED,
    sinks: [(line) => lines.push(line)],
    ...options,
  });
  return { lines, logger };
}

describe("log — level vocabulary", () => {
  it("ranks the four levels and `off`", () => {
    assert.deepEqual(LOG_LEVELS, { debug: 10, info: 20, warn: 30, error: 40, off: Infinity });
  });

  it("parses levels case-insensitively and accepts the aliases", () => {
    assert.equal(parseLogLevel("DEBUG"), "debug");
    assert.equal(parseLogLevel(" info "), "info");
    assert.equal(parseLogLevel("warning"), "warn");
    assert.equal(parseLogLevel("none"), "off");
    assert.equal(parseLogLevel("silent"), "off");
  });

  it("returns null for anything that is not a level", () => {
    assert.equal(parseLogLevel("verbose"), null);
    assert.equal(parseLogLevel(""), null);
    assert.equal(parseLogLevel(undefined), null);
    assert.equal(parseLogLevel(42), null);
  });

  it("reads the level from the environment, reporting an invalid value", () => {
    assert.deepEqual(levelFromEnv({}), { level: "info", raw: null, valid: true });
    assert.deepEqual(levelFromEnv({ TASKD_LOG_LEVEL: "warn" }), {
      level: "warn",
      raw: "warn",
      valid: true,
    });
    assert.deepEqual(levelFromEnv({ TASKD_LOG_LEVEL: "loud" }), {
      level: "info",
      raw: "loud",
      valid: false,
    });
    assert.equal(levelFromEnv({}, "off").level, "off");
  });
});

describe("log — the callable contract", () => {
  it("accepts the legacy event object", () => {
    const { lines, logger } = capture();
    logger({ event: "label_gc", archived: 2 });
    assert.equal(
      lines[0],
      "time=2026-01-02T03:04:05.678Z level=info event=label_gc archived=2",
    );
  });

  it("accepts a free-form string", () => {
    const { lines, logger } = capture();
    logger("something happened");
    assert.equal(lines[0], 'time=2026-01-02T03:04:05.678Z level=info msg="something happened"');
  });

  it("lets a second-argument level override the default", () => {
    const { lines, logger } = capture();
    logger("careful", { level: "warn" });
    assert.equal(lines[0], "time=2026-01-02T03:04:05.678Z level=warn msg=careful");
  });

  it("honours an explicit level on an event object over EVENT_LEVELS", () => {
    const { lines, logger } = capture({ level: "debug" });
    logger({ event: "label_gc_failed", level: "debug", code: "X" });
    assert.equal(levelOf(lines[0]), "debug");
  });

  it("takes the event's level from the catalogue", () => {
    const { lines, logger } = capture();
    logger({ event: "label_gc_failed", code: "DB_BUSY" });
    assert.equal(levelOf(lines[0]), "error");
    assert.equal(EVENT_LEVELS.label_gc_failed, "error");
  });

  it("registers the boot-loop record at error", () => {
    // A boot that keeps failing is an exception boundary, not ordinary progress;
    // the event name is the one the health ladder emits before it delays a restart.
    assert.equal(EVENT_LEVELS.crash_loop, "error");
    const { lines, logger } = capture();
    logger({ event: "crash_loop", boot_failures: 4, delay_ms: 5000 });
    assert.equal(levelOf(lines[0]), "error");
  });

  it("catalogues the operational events and never as activities", () => {
    // The self-heal/observability vocabulary: each name is a log record with a
    // level, and none is board state — the activity trail is business facts.
    const operational = {
      process_crash: "error",
      pool_wedged: "error",
      pool_killed: "error",
      pool_start_failed: "error",
      reattach_timeout: "warn",
      turn_spawn_failed: "error",
      crash_loop: "error",
      event_loop_blocked: "error",
      board_unresponsive: "error",
      pool_heartbeat_failed: "error",
      health_probe_failed: "error",
      // TP-0344 — a declared resource bound was hit and the stream degraded: the
      // process carries on, so it is a warning, not an exception boundary.
      sse_stream_limited: "warn",
      // TP-0561 — the config hot reload: applying a change is ordinary progress,
      // a declined reload keeps the last applied values and says so at warn.
      config_watch_scheduled: "info",
      config_reloaded: "info",
      token_reloaded: "info",
      config_reload_failed: "warn",
      token_reload_failed: "warn",
    };
    for (const [name, level] of Object.entries(operational)) {
      assert.equal(EVENT_LEVELS[name], level, `${name} is catalogued at ${level}`);
      assert.equal(ACTIVITY_EVENTS.includes(name), false, `${name} is not an activity event`);
    }
  });

  it("exposes .info/.warn/.error/.debug methods", () => {
    const { lines, logger } = capture({ level: "debug" });
    logger.debug("d");
    logger.info("i");
    logger.warn({ event: "x" });
    logger.error("e");
    assert.deepEqual(lines.map(levelOf), ["debug", "info", "warn", "error"]);
  });

  it("records an Error as a quoted structured field", () => {
    const { lines, logger } = capture();
    const err = Object.assign(new Error("boom"), { code: "DB_BUSY" });
    logger.error(err);
    assert.match(lines[0], /level=error /);
    assert.match(lines[0], /error="\{/);
    assert.match(lines[0], /\\"code\\":\\"DB_BUSY\\"/);
  });

  it("records a string error as the message it already is", () => {
    const { lines, logger } = capture();
    logger({ event: "skill_opener", level: "warn", error: "turn timed out after 600000ms" });
    assert.match(lines[0], / error="turn timed out after 600000ms"/);
    assert.doesNotMatch(lines[0], /error="\{/);
  });

  it("adds the stack only when debug output is enabled", () => {
    const err = new Error("boom");
    const atInfo = capture();
    atInfo.logger.error(err);
    assert.doesNotMatch(atInfo.lines[0], /stack/);

    const atDebug = capture({ level: "debug" });
    atDebug.logger.error(err);
    assert.match(atDebug.lines[0], /stack/);
  });
});

describe("log — filtering", () => {
  it("drops lines below the threshold", () => {
    const { lines, logger } = capture({ level: "warn" });
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    assert.deepEqual(lines.map(levelOf), ["warn", "error"]);
  });

  it("emits nothing at all when level is off", () => {
    const { lines, logger } = capture({ level: "off" });
    logger.error("still nothing");
    assert.deepEqual(lines, []);
    assert.equal(logger.isLevelEnabled("error"), false);
  });

  it("reports what is enabled", () => {
    const { logger } = capture({ level: "info" });
    assert.equal(logger.isLevelEnabled("debug"), false);
    assert.equal(logger.isLevelEnabled("info"), true);
    assert.equal(logger.isLevelEnabled("error"), true);
  });

  it("falls back to info for an unknown record level", () => {
    const { lines, logger } = capture();
    logger({ event: "x", level: "chatty" });
    assert.equal(levelOf(lines[0]), "info");
  });

  it("setLevel moves the threshold a live reload asked for", () => {
    const { lines, logger } = capture({ level: "warn" });
    logger.info("before");
    logger.setLevel("debug");
    assert.equal(logger.level, "debug");
    assert.equal(logger.isLevelEnabled("debug"), true);
    logger.info("after");
    logger.debug("now-visible");
    logger.setLevel("off");
    logger.error("silenced");
    assert.equal(logger.level, "off");
    // The emitted line carries its own record level ("info"); the threshold
    // decides only whether it passes.
    assert.deepEqual(lines.map(levelOf), ["info", "debug"]);
  });

  it("setLevel re-evaluates the debug stack rule", () => {
    const { lines, logger } = capture({ level: "info" });
    logger.error({ event: "x", error: new Error("boom") });
    logger.setLevel("debug");
    logger.error({ event: "y", error: new Error("boom") });
    // The stack rides inside the quoted JSON `error` value.
    assert.ok(!lines[0].includes('"stack'), "no stack at the info threshold");
    assert.ok(lines[1].includes('"stack'), "the stack follows the debug threshold");
  });
});

describe("log — text format", () => {
  it("renders the conventional time/level prefix, then event, msg and fields", () => {
    const line = formatLogRecord(
      {
        ts: "2026-01-02T03:04:05.678Z",
        level: "info",
        event: "request",
        message: "done",
        method: "GET",
        path: "/api/v1/tasks",
        status: 200,
      },
      {},
    );
    assert.equal(
      line,
      "time=2026-01-02T03:04:05.678Z level=info event=request msg=done method=GET path=/api/v1/tasks status=200",
    );
  });

  it("quotes values that are not safe bare words", () => {
    const line = formatLogRecord(
      { ts: "t", level: "warn", event: "x", note: "two words", blank: "" },
      {},
    );
    assert.equal(line, 'time=t level=warn event=x note="two words" blank=""');
  });

  it("renders null, booleans, numbers and objects", () => {
    const line = formatLogRecord(
      { ts: "t", level: "info", event: "x", a: null, b: true, c: 3, d: { k: 1 } },
      {},
    );
    assert.equal(line, 'time=t level=info event=x a=null b=true c=3 d="{\\"k\\":1}"');
  });

  it("truncates a long value", () => {
    const line = formatLogRecord(
      { ts: "t", level: "info", event: "x", big: "a".repeat(50) },
      { maxValueChars: 10 },
    );
    assert.match(line, /big=aaaaaaaaaa…/);
    assert.ok(line.length < 60);
  });

  it("renders the component as a field, not as a custom prefix", () => {
    const line = formatLogRecord({ ts: "t", level: "info", message: "tick: patrol 0 workflow 0 poll 0" }, {
      component: "supervisor",
    });
    assert.equal(
      line,
      'time=t level=info component=supervisor msg="tick: patrol 0 workflow 0 poll 0"',
    );
  });

  it("normalises camelCase and kebab-case keys to snake_case", () => {
    const line = formatLogRecord(
      { ts: "t", level: "info", event: "x", labelId: "l1", useCount: 2, "held-by": "p" },
      {},
    );
    assert.equal(line, "time=t level=info event=x label_id=l1 use_count=2 held_by=p");
  });
});

describe("log — redaction", () => {
  it("never emits a token, whichever field it arrives in", () => {
    const token = `td_${"a".repeat(64)}`;
    const { lines, logger } = capture();
    logger({ event: "x", note: `bearer ${token}`, raw: token });
    assert.doesNotMatch(lines[0], /td_aaaa/);
    assert.match(lines[0], /td_\*\*\*\*/);
  });

  it("blanks a secret-named key but keeps token_source and token_file readable", () => {
    const { lines, logger } = capture();
    logger({ event: "x", token: "abc", token_source: "env", token_file: "/tmp/t" });
    assert.match(lines[0], /token=td_\*\*\*\*/);
    assert.match(lines[0], /token_source=env/);
    assert.match(lines[0], /token_file=\/tmp\/t/);
  });

  it("redacts a free-form message", () => {
    const { lines, logger } = capture();
    logger(`Authorization: Bearer ${"b".repeat(32)}`);
    assert.doesNotMatch(lines[0], /bbbb/);
  });
});

describe("log — sinks", () => {
  it("fans a line out to every sink", () => {
    const a = [];
    const b = [];
    const logger = createLogger({ clock: () => FIXED, sinks: [(l) => a.push(l), (l) => b.push(l)] });
    logger.info("both");
    assert.equal(a.length, 1);
    assert.deepEqual(a, b);
  });

  it("survives a sink that throws", () => {
    const kept = [];
    const logger = createLogger({
      clock: () => FIXED,
      sinks: [() => {
        throw new Error("sink is broken");
      }, (l) => kept.push(l)],
    });
    assert.doesNotThrow(() => logger.info("still logged"));
    assert.equal(kept.length, 1);
  });

  it("child() merges extra meta into every line", () => {
    const { lines, logger } = capture();
    logger.child({ request_id: "r1" }).info("hello");
    assert.equal(lines[0], "time=2026-01-02T03:04:05.678Z level=info msg=hello request_id=r1");
  });

  it("merges the ambient context into every line", () => {
    const { lines, logger } = capture();
    withLogContext({ request_id: "r2" }, () => logger.info("inside"));
    assert.equal(lines[0], "time=2026-01-02T03:04:05.678Z level=info msg=inside request_id=r2");
    assert.equal(currentLogContext(), null);
  });
});

describe("log — the rotating file sink", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "tp-log-"));

  it("appends lines and creates missing directories", () => {
    const root = dir();
    const path = join(root, "nested", "taskd.log");
    const sink = createFileSink({ path });
    sink("one");
    sink("two");
    assert.equal(readFileSync(path, "utf8"), "one\ntwo\n");
    assert.equal(sink.path, path);
  });

  it("creates the file owner-only", () => {
    const root = dir();
    const path = join(root, "taskd.log");
    createFileSink({ path })("secret");
    assertPosixMode(path, 0o600);
  });

  it("rotates at the size threshold", () => {
    const root = dir();
    const path = join(root, "taskd.log");
    const sink = createFileSink({ path, maxBytes: 10 });
    sink("12345");
    sink("67890");
    sink("abcde"); // would exceed 10 → the live file becomes .1
    assert.equal(readFileSync(`${path}.1`, "utf8"), "67890\n");
    assert.equal(readFileSync(`${path}.2`, "utf8"), "12345\n");
    assert.equal(readFileSync(path, "utf8"), "abcde\n");
  });

  it("keeps only the configured number of rotations", () => {
    const root = dir();
    const path = join(root, "taskd.log");
    const sink = createFileSink({ path, maxBytes: 4, keep: 2 });
    for (let i = 0; i < 6; i += 1) sink(`l${i}`);
    assert.equal(existsSync(`${path}.1`), true);
    assert.equal(existsSync(`${path}.2`), true);
    assert.equal(existsSync(`${path}.3`), false);
    assert.equal(readFileSync(path, "utf8"), "l5\n");
  });

  it("swallows write failures instead of taking the caller down", () => {
    const root = dir();
    const path = join(root, "blocked");
    writeFileSync(path, "i am a file, not a directory");
    const sink = createFileSink({ path: join(path, "taskd.log") });
    assert.doesNotThrow(() => sink("nope"));
  });

  it("setParams re-points rotation at a hot-reloaded value", () => {
    const root = dir();
    const path = join(root, "taskd.log");
    const sink = createFileSink({ path, maxBytes: 100, keep: 5 });
    sink("12345");
    // The config watcher's reload: the next write judges against the new bound.
    sink.setParams({ maxBytes: 10, keep: 1 });
    sink("67890");
    sink("abcde");
    assert.equal(readFileSync(`${path}.1`, "utf8"), "67890\n");
    assert.equal(readFileSync(path, "utf8"), "abcde\n");
    sink("fghij");
    sink("klmno");
    // keep: 1 holds exactly one rotated generation — the `.1` just rotated out.
    assert.equal(readFileSync(`${path}.1`, "utf8"), "fghij\n");
    assert.equal(existsSync(`${path}.2`), false);
    assert.equal(readFileSync(path, "utf8"), "klmno\n");
  });
});

describe("log — envPositiveInt", () => {
  it("accepts a positive integer string and rejects the rest", () => {
    assert.equal(envPositiveInt("42", 7), 42);
    assert.equal(envPositiveInt(" 42 ", 7), 42);
    assert.equal(envPositiveInt("0", 7), 7);
    assert.equal(envPositiveInt("-1", 7), 7);
    assert.equal(envPositiveInt("abc", 7), 7);
    assert.equal(envPositiveInt("12.5", 7), 7);
    assert.equal(envPositiveInt(undefined, 7), 7);
    assert.equal(envPositiveInt("", 7), 7);
  });
});
