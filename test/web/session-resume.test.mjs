/**
 * The drawer's copyable resume command (`web/src/lib/session-resume.js`).
 *
 * Three rules are worth pinning here:
 *
 *   * the command is built from `meta.native_session_id` — the runtime's own
 *     conversation id — never from the row's `session_id`, which is the board's
 *     derived key and resumes nothing;
 *   * each runtime gets its own spelling (`claude --resume`, `codex resume`,
 *     `pi --session-id`);
 *   * an id that is not safe to paste into a shell yields **no** command, not a
 *     quoted one.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  interactiveResumeCommands,
} from "../../src/foundation/actor-kinds.mjs";
import {
  RESUME_COMMANDS,
  canResume,
  resumeCommand,
} from "../../web/src/lib/session-resume.js";

const ID = "9dfec451-0087-423d-8160-29788a84718c";

describe("session resume command", () => {
  it("spells each runtime's resume with the recorded native id", () => {
    for (const kind of ["claude", "codex", "pi", "antigravity"]) {
      const command = resumeCommand({ owner_kind: kind, meta: { native_session_id: ID } });
      assert.equal(command, `${RESUME_COMMANDS[kind]} ${ID}`, kind);
    }
    assert.match(resumeCommand({ owner_kind: "claude", meta: { native_session_id: ID } }), /^claude --resume /);
    assert.match(resumeCommand({ owner_kind: "codex", meta: { native_session_id: ID } }), /^codex resume /);
    assert.match(resumeCommand({ owner_kind: "pi", meta: { native_session_id: ID } }), /^pi --session-id /);
    assert.match(resumeCommand({ owner_kind: "antigravity", meta: { native_session_id: ID } }), /^agy --resume /);
  });

  it("never builds a command from the board's derived session id", () => {
    assert.equal(resumeCommand({ owner_kind: "claude", session_id: ID }), "");
    assert.equal(resumeCommand({ owner_kind: "claude", session_id: ID, meta: {} }), "");
  });

  it("cds into the recorded directory first", () => {
    assert.equal(
      resumeCommand({
        owner_kind: "claude",
        meta: { native_session_id: ID, cwd: "/repo/.worktrees/TP-1" },
      }),
      `cd /repo/.worktrees/TP-1 && claude --resume ${ID}`,
    );
  });

  it("quotes a directory that needs it and keeps a quote literal", () => {
    assert.equal(
      resumeCommand({
        owner_kind: "codex",
        meta: { native_session_id: ID, cwd: "/tmp/with space" },
      }),
      `cd '/tmp/with space' && codex resume ${ID}`,
    );
    assert.equal(
      resumeCommand({
        owner_kind: "codex",
        meta: { native_session_id: ID, cwd: "/tmp/it's here" },
      }),
      `cd '/tmp/it'\\''s here' && codex resume ${ID}`,
    );
  });

  it("yields no command without a native id, an unknown kind, or a bad id", () => {
    assert.equal(resumeCommand({ owner_kind: "claude" }), "");
    assert.equal(resumeCommand({ owner_kind: "claude", meta: { native_session_id: "  " } }), "");
    assert.equal(resumeCommand({ owner_kind: "system", meta: { native_session_id: ID } }), "");
    assert.equal(resumeCommand({ owner_kind: "claude", meta: { native_session_id: "id; rm -rf ~" } }), "");
    assert.equal(resumeCommand({ owner_kind: "claude", meta: { native_session_id: "$(whoami)" } }), "");
  });

  it("reads the kind case-insensitively and knows which kinds it can resume", () => {
    assert.equal(
      resumeCommand({ owner_kind: "Claude", meta: { native_session_id: ID } }),
      `claude --resume ${ID}`,
    );
    assert.equal(canResume("claude"), true);
    assert.equal(canResume("Claude"), true);
    assert.equal(canResume("system"), false);
    assert.equal(canResume(""), false);
  });

  it("stays in lockstep with foundation/actor-kinds interactive resume prefixes", () => {
    assert.deepEqual({ ...RESUME_COMMANDS }, interactiveResumeCommands());
  });
});
