import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ACTOR_KIND_CATALOG,
  LOOP_ACTOR_KINDS,
  SKILL_HOST_TARGETS,
  actorKindDescriptor,
  agentDirs,
  buildWakeCommand,
  interactiveResumeCommands,
  isLoopActorKind,
  isSkillHostTarget,
  kindCommands,
  loopActorKindPipe,
  nativeAgentPaths,
  projectSkillRoots,
  readOnlyDeniedToolsTable,
} from "../../src/foundation/actor-kinds.mjs";
import { DomainError, ERROR_CODE } from "../../src/foundation/errors.mjs";

describe("foundation/actor-kinds — canonical descriptor seam", () => {
  it("partitions loop-capable actor kinds and personal-assistant skill hosts cleanly", () => {
    assert.deepEqual(LOOP_ACTOR_KINDS, ["claude", "codex", "pi", "antigravity"]);
    assert.deepEqual(SKILL_HOST_TARGETS, ["openclaw", "workbuddy", "doubao-gui"]);
    assert.equal(loopActorKindPipe(), "claude|codex|pi|antigravity");

    for (const kind of LOOP_ACTOR_KINDS) {
      assert.equal(isLoopActorKind(kind), true);
      assert.equal(isSkillHostTarget(kind), false);
      const desc = actorKindDescriptor(kind);
      assert.ok(desc !== null);
      assert.equal(desc.loop, true);
      assert.equal(desc.skillHost, false);
    }

    for (const host of SKILL_HOST_TARGETS) {
      assert.equal(isLoopActorKind(host), false);
      assert.equal(isSkillHostTarget(host), true);
      const desc = actorKindDescriptor(host);
      assert.ok(desc !== null);
      assert.equal(desc.loop, false);
      assert.equal(desc.skillHost, true);
    }

    assert.equal(actorKindDescriptor("human"), null);
    assert.equal(actorKindDescriptor("system"), null);
    assert.equal(actorKindDescriptor("unknown"), null);
    assert.equal(Object.isFrozen(ACTOR_KIND_CATALOG), true);
  });

  it("projects home directories, native agent paths, CLI commands, tool denies, project roots and resume prefixes", () => {
    assert.deepEqual(agentDirs(), {
      claude: ".claude",
      codex: ".codex",
      pi: ".agents",
      antigravity: ".gemini/config",
    });

    assert.deepEqual(nativeAgentPaths(), {
      claude: { dir: ".claude/agents", ext: "md" },
      codex: { dir: ".codex/agents", ext: "toml" },
      pi: { dir: ".pi/agent/agents", ext: "md" },
    });

    assert.deepEqual(kindCommands(), {
      claude: "claude",
      codex: "codex",
      pi: "pi",
      antigravity: "agy",
    });

    assert.deepEqual(readOnlyDeniedToolsTable(), {
      claude: "Edit,Write,NotebookEdit",
      pi: "edit,write",
    });

    assert.deepEqual(projectSkillRoots(), [
      ".claude/skills",
      ".pi/skills",
      ".agents/skills",
      ".gemini/skills",
    ]);

    assert.deepEqual(interactiveResumeCommands(), {
      claude: "claude --resume",
      codex: "codex resume",
      pi: "pi --session-id",
      antigravity: "agy --resume",
    });

    assert.equal(actorKindDescriptor("openclaw")?.agentDir, ".openclaw");
    assert.equal(actorKindDescriptor("workbuddy")?.agentDir, ".workbuddy");
    assert.equal(actorKindDescriptor("doubao-gui")?.agentDir, null);
  });

  it("derives fresh and resumed wake commands for every loop actor kind and refuses unknown or skill-host kinds", () => {
    assert.deepEqual(buildWakeCommand({ actorKind: "claude", prompt: "go" }), {
      command: "claude",
      args: ["-p", "go"],
    });
    assert.deepEqual(buildWakeCommand({ actorKind: "claude", prompt: "go", resumeSid: "sid-1" }), {
      command: "claude",
      args: ["-p", "go", "--resume", "sid-1"],
    });

    assert.deepEqual(buildWakeCommand({ actorKind: "codex", prompt: "go" }), {
      command: "codex",
      args: ["exec", "go"],
    });
    assert.deepEqual(buildWakeCommand({ actorKind: "codex", prompt: "go", resumeSid: "sid-2" }), {
      command: "codex",
      args: ["exec", "resume", "sid-2", "go"],
    });

    assert.deepEqual(buildWakeCommand({ actorKind: "pi", prompt: "go" }), {
      command: "pi",
      args: ["--print", "go"],
    });
    assert.deepEqual(buildWakeCommand({ actorKind: "pi", prompt: "go", resumeSid: "sid-3" }), {
      command: "pi",
      args: ["--print", "--session", "sid-3", "go"],
    });

    assert.deepEqual(buildWakeCommand({ actorKind: "antigravity", prompt: "go" }), {
      command: "agy",
      args: ["-p", "go"],
    });
    assert.deepEqual(buildWakeCommand({ actorKind: "antigravity", prompt: "go", resumeSid: "sid-4" }), {
      command: "agy",
      args: ["-p", "go", "--resume", "sid-4"],
    });

    assert.throws(
      () => buildWakeCommand({ actorKind: "openclaw", prompt: "go" }),
      (err) =>
        err instanceof DomainError &&
        err.code === ERROR_CODE.VALIDATION_FAILED &&
        err.hint?.fix === "--actor-kind claude|codex|pi|antigravity",
    );
  });
});
