/**
 * The agent-install vocabulary: agent directories, the one config root, and the
 * per-kind config file under it. Shared by the orchestrator, the CLI, the
 * transport session and the installer, so a rename cannot leave one of them
 * reading a file nobody writes.
 */

import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test, { describe, it } from "node:test";

import {
  AGENT_DIRS,
  agentPaths,
  legacyLoopStateDir,
  loopLogPath,
  resolveConfigDir,
  resolveKindConfigPath,
} from "../../src/foundation/agent-paths.mjs";
import { CONFIG_DIR_ENV, DIRECTOR_SKILL_NAME } from "../../src/foundation/constants.mjs";

describe("agent-paths — the installed agent's directories", () => {
  it("names the four agent directories", () => {
    assert.deepEqual(AGENT_DIRS, {
      claude: ".claude",
      codex: ".codex",
      pi: ".agents",
      antigravity: ".gemini/config",
    });
  });

  it("derives one agent's skill paths from its home", () => {
    const paths = agentPaths("/home/op", "claude");
    assert.equal(paths.agentDir, ".claude");
    assert.equal(paths.directorSkill, join("/home/op", ".claude", "skills", DIRECTOR_SKILL_NAME));
    assert.equal(paths.boardSkill, join("/home/op", ".claude", "skills", "meerkat-cli"));
    // The loop state is not an agent-home path anymore; it lives at the config root.
    assert.equal(Object.hasOwn(paths, "state"), false);
    assert.equal(Object.hasOwn(paths, "stateDir"), false);

    const agy = agentPaths("/home/op", "antigravity");
    assert.equal(agy.agentDir, ".gemini/config");
    assert.equal(agy.directorSkill, join("/home/op", ".gemini/config", "skills", DIRECTOR_SKILL_NAME));
    assert.equal(agy.boardSkill, join("/home/op", ".gemini/config", "skills", "meerkat-cli"));
  });

  it("is not where the loop log lives — the log is one file for every kind", () => {
    const claude = agentPaths("/home/op", "claude");
    const codex = agentPaths("/home/op", "codex");
    assert.equal(Object.hasOwn(claude, "log"), false);
    assert.equal(Object.hasOwn(claude, "stateDir"), false);
    assert.equal(Object.hasOwn(codex, "stateDir"), false);
  });

  it("keeps the legacy state path per kind, for migration and read fallback", () => {
    assert.equal(legacyLoopStateDir("/home/op", "claude"), join("/home/op", ".claude", "meerkat-taskpanel"));
    assert.equal(legacyLoopStateDir("/home/op", "codex"), join("/home/op", ".codex", "meerkat-taskpanel"));
    assert.equal(legacyLoopStateDir("/home/op", "pi"), join("/home/op", ".agents", "meerkat-taskpanel"));
    assert.equal(legacyLoopStateDir("/home/op", "antigravity"), join("/home/op", ".gemini/config", "meerkat-taskpanel"));
    assert.equal(legacyLoopStateDir("/home/op", "nope"), null);
  });

  it("does not derive the machine-local project map from the agent home", () => {
    const paths = agentPaths("/home/op", "claude");
    assert.equal(Object.hasOwn(paths, "projectsJson"), false);
  });
});

describe("loopLogPath — one loop log, under the config root", () => {
  it("puts supervisor.log in logs/ at the config root", () => {
    assert.equal(loopLogPath("/opt/tree"), join("/opt/tree", "logs", "supervisor.log"));
  });

  it("takes no actor kind, so every kind writes the same file", () => {
    // The signature is the guarantee: a kind argument would fork the path again.
    assert.equal(loopLogPath.length, 1);
  });
});

describe("resolveConfigDir — one machine-local config directory", () => {
  it("uses the injected program root", () => {
    assert.equal(resolveConfigDir({ root: "/opt/tree", env: {} }), resolve("/opt/tree"));
  });

  it("lets MEERKAT_TASKPANEL_CONFIG_DIR replace the program root", () => {
    assert.equal(
      resolveConfigDir({
        root: "/opt/tree",
        env: { [CONFIG_DIR_ENV]: "/srv/tp-config" },
      }),
      resolve("/srv/tp-config"),
    );
  });

  it("resolves a relative override against cwd", () => {
    assert.equal(
      resolveConfigDir({ root: "/opt/tree", env: { [CONFIG_DIR_ENV]: "config" }, cwd: "/work" }),
      resolve("/work", "config"),
    );
  });

  it("falls back to the program root for a blank override", () => {
    assert.equal(
      resolveConfigDir({ root: "/opt/tree", env: { [CONFIG_DIR_ENV]: "   " } }),
      resolve("/opt/tree"),
    );
  });
});

describe("resolveKindConfigPath — one config per actor kind at the config root", () => {
  it("names .env.<kind> under an injected program root", () => {
    for (const kind of ["claude", "codex", "pi"]) {
      assert.equal(
        resolveKindConfigPath({ actorKind: kind, root: "/opt/tree", env: {} }),
        join(resolve("/opt/tree"), `.env.${kind}`),
      );
    }
  });

  it("lets MEERKAT_TASKPANEL_CONFIG_DIR replace the program root", () => {
    assert.equal(
      resolveKindConfigPath({
        actorKind: "codex",
        root: "/opt/tree",
        env: { [CONFIG_DIR_ENV]: "/srv/tp-config" },
      }),
      join(resolve("/srv/tp-config"), ".env.codex"),
    );
  });

  it("resolves a relative override against cwd", () => {
    assert.equal(
      resolveKindConfigPath({
        actorKind: "pi",
        root: "/opt/tree",
        env: { [CONFIG_DIR_ENV]: "config" },
        cwd: "/work",
      }),
      join(resolve("/work", "config"), ".env.pi"),
    );
  });

  it("accepts any safe kind token, not just the installed three", () => {
    assert.equal(
      resolveKindConfigPath({ actorKind: "system", root: "/opt/tree", env: {} }),
      join(resolve("/opt/tree"), ".env.system"),
    );
    assert.equal(
      resolveKindConfigPath({ actorKind: "openclaw", root: "/opt/tree", env: {} }),
      join(resolve("/opt/tree"), ".env.openclaw"),
    );
  });

  it("has no file for the human or an absent kind", () => {
    assert.equal(resolveKindConfigPath({ actorKind: "human", env: {} }), null);
    assert.equal(resolveKindConfigPath({ actorKind: "", env: {} }), null);
    assert.equal(resolveKindConfigPath({ env: {} }), null);
  });

  it("refuses a token that is not a plain file-name segment", () => {
    for (const kind of ["../escape", "a/b", "two words", "."]) {
      assert.throws(
        () => resolveKindConfigPath({ actorKind: kind, root: "/opt/tree", env: {} }),
        /invalid actor kind/,
      );
    }
  });
});
