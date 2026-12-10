/**
 * Four-platform CLI model catalog discovery & content-hash idempotent sync tests (TP-0749 / ADR 0055).
 *
 * Uses executable fake Node CLI stubs for codex, antigravity, pi, and claude so
 * every probe path (success, timeout, offline/not-installed, fallback, and
 * content-hash unchanged skip) runs deterministically and offline.
 *
 * Run with: node --test test/orchestrator/model-catalog.test.mjs
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  MODEL_PROBE_TIMEOUT_MS,
  modelCatalogHash,
  parseCodexConfigModel,
  parsePiListModelsOutput,
  probeAntigravityModels,
  probeClaudeModels,
  probeCodexModels,
  probePiModels,
  syncModelCatalog,
} from "../../src/orchestrator/model-catalog.mjs";

function writeFakeBin(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, "utf8");
  chmodSync(file, 0o755);
  return file;
}

const FAKE_CODEX = `
import { createInterface } from "node:readline";
const mode = process.env.FAKE_CODEX_MODE || "ok";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
    return;
  }
  if (msg.method === "model/list") {
    if (mode === "hang") return;
    if (mode === "error") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not logged in" } }) + "\\n");
      return;
    }
    const data = mode === "reordered"
      ? [
          { id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", isDefault: false },
          { id: "o3", displayName: "OpenAI o3", isDefault: true },
        ]
      : [
          { id: "o3", displayName: "OpenAI o3", isDefault: true },
          { id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", isDefault: false },
          { id: "--evil-flag", displayName: "Injected", isDefault: false },
        ];
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data } }) + "\\n");
  }
});
`;

const FAKE_AGY = `
import { createInterface } from "node:readline";
const mode = process.env.FAKE_AGY_MODE || "ok";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    if (mode === "offline") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "auth required" } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    if (mode === "hang") return;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "agy-probe-1",
        models: {
          currentModelId: "gemini-3-pro",
          availableModels: [
            { modelId: "gemini-3-pro", name: "Gemini 3 Pro" },
            { modelId: "gemini-3-flash", name: "Gemini 3 Flash" },
            { modelId: "-bad-flag", name: "Bad" },
          ],
        },
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`;

const FAKE_PI = `
const mode = process.env.FAKE_PI_MODE || "ok";
if (mode === "hang") {
  setInterval(() => {}, 10_000);
} else if (mode === "error") {
  process.stderr.write("not configured\\n");
  process.exit(1);
} else {
  process.stdout.write([
    "provider    model                context",
    "anthropic   claude-sonnet-4-6    200k (default)",
    "openai      gpt-5.3-codex        200k",
    "evil        --disallowed         100k",
  ].join("\\n") + "\\n");
}
`;

describe("model-catalog — parsers & sanitization", () => {
  it("parses top-level codex config.toml model and ignores section keys or flags", () => {
    assert.equal(parseCodexConfigModel('model = "gpt-5.3-codex"\n[profiles.fast]\nmodel = "o4-mini"\n'), "gpt-5.3-codex");
    assert.equal(parseCodexConfigModel("[profiles.fast]\nmodel = 'o4-mini'\n"), null);
    assert.equal(parseCodexConfigModel('model = "--inject"\n'), null);
  });

  it("parses tabular and JSON pi --list-models output while dropping invalid ids", () => {
    const tab = parsePiListModelsOutput(
      "provider  model  context\nanthropic  claude-sonnet-4-6  200k (default)\nopenai  o3  200k\n",
    );
    assert.deepEqual(
      tab.map((m) => [m.model_id, m.is_default]),
      [
        ["claude-sonnet-4-6", true],
        ["o3", false],
      ],
    );

    const json = parsePiListModelsOutput(
      JSON.stringify({ models: [{ id: "gemini-3-pro", is_default: true }, { id: "--bad" }] }),
    );
    assert.deepEqual(json.map((m) => m.model_id), ["gemini-3-pro"]);
  });

  it("produces order-independent content hashes", () => {
    const h1 = modelCatalogHash("codex", [
      { model_id: "o3", source: "cli_probe", is_default: true },
      { model_id: "gpt-5.3-codex", source: "cli_probe" },
    ]);
    const h2 = modelCatalogHash("codex", [
      { model_id: "gpt-5.3-codex", source: "cli_probe" },
      { model_id: "o3", source: "cli_probe", is_default: true },
    ]);
    assert.equal(h1, h2);
  });
});

describe("model-catalog — four-platform CLI probes", () => {
  it("probes codex via JSON-RPC model/list, falls back to config.toml on timeout/offline, and drops leading hyphens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-codex-"));
    try {
      const codexBin = writeFakeBin(dir, "codex", FAKE_CODEX);
      mkdirSync(join(dir, ".codex"), { recursive: true });
      writeFileSync(join(dir, ".codex", "config.toml"), 'model = "o4-mini"\n', "utf8");

      // 1. Success path
      const ok = await probeCodexModels({ bin: codexBin, home: dir, installed: true, timeoutMs: 10_000 });
      assert.equal(ok.ok, true);
      assert.equal(ok.status, "probed");
      assert.deepEqual(
        ok.models.map((m) => [m.model_id, m.source, m.is_default, m.available]),
        [
          ["gpt-5.3-codex", "cli_probe", false, true],
          ["o3", "cli_probe", true, true],
          ["o4-mini", "config", true, true],
        ],
      );

      // 2. Timeout -> config fallback
      const timed = await probeCodexModels({
        bin: codexBin,
        home: dir,
        installed: true,
        timeoutMs: 120,
        env: { ...process.env, FAKE_CODEX_MODE: "hang" },
      });
      assert.equal(timed.timedOut, true);
      assert.equal(timed.status, "timeout");
      assert.deepEqual(
        timed.models.map((m) => [m.model_id, m.source, m.available]),
        [["o4-mini", "config", true]],
      );

      // 3. Not installed -> config fallback marked unavailable
      const missing = await probeCodexModels({
        bin: join(dir, "nonexistent-codex"),
        home: dir,
        installed: false,
      });
      assert.equal(missing.status, "not_installed");
      assert.deepEqual(
        missing.models.map((m) => [m.model_id, m.source, m.available]),
        [["o4-mini", "config", false]],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes antigravity via ACP availableModels and retains previous snapshot marked available=false on timeout/offline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-agy-"));
    try {
      const agyBin = writeFakeBin(dir, "agy", FAKE_AGY);

      // 1. Success path
      const ok = await probeAntigravityModels({ bin: agyBin, installed: true, timeoutMs: 10_000 });
      assert.equal(ok.ok, true);
      assert.equal(ok.status, "probed");
      assert.deepEqual(
        ok.models.map((m) => [m.model_id, m.is_default, m.source, m.available]),
        [
          ["gemini-3-flash", false, "cli_probe", true],
          ["gemini-3-pro", true, "cli_probe", true],
        ],
      );

      // 2. Offline / auth required -> retains previous snapshot with available=false
      const offline = await probeAntigravityModels({
        bin: agyBin,
        installed: true,
        timeoutMs: 10_000,
        env: { ...process.env, FAKE_AGY_MODE: "offline" },
        previousModels: ok.models,
      });
      assert.equal(offline.ok, false);
      assert.equal(offline.status, "offline");
      assert.deepEqual(
        offline.models.map((m) => [m.model_id, m.available]),
        [
          ["gemini-3-flash", false],
          ["gemini-3-pro", false],
        ],
      );

      // 3. Timeout -> retains previous snapshot with available=false
      const timed = await probeAntigravityModels({
        bin: agyBin,
        installed: true,
        timeoutMs: 120,
        env: { ...process.env, FAKE_AGY_MODE: "hang" },
        previousModels: ok.models,
      });
      assert.equal(timed.timedOut, true);
      assert.equal(timed.status, "timeout");
      assert.equal(timed.models.every((m) => m.available === false), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes pi via --list-models and falls back to local config on timeout/not-installed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-pi-"));
    try {
      const piBin = writeFakeBin(dir, "pi", FAKE_PI);
      mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
      writeFileSync(
        join(dir, ".pi", "agent", "settings.json"),
        JSON.stringify({ defaultModel: "claude-opus-4-6" }),
        "utf8",
      );

      // 1. Success path
      const ok = await probePiModels({ bin: piBin, home: dir, installed: true, timeoutMs: 10_000 });
      assert.equal(ok.ok, true);
      assert.equal(ok.status, "probed");
      assert.deepEqual(
        ok.models.map((m) => [m.model_id, m.source]),
        [
          ["claude-opus-4-6", "config"],
          ["claude-sonnet-4-6", "cli_probe"],
          ["gpt-5.3-codex", "cli_probe"],
        ],
      );

      // 2. Timeout -> local config fallback
      const timed = await probePiModels({
        bin: piBin,
        home: dir,
        installed: true,
        timeoutMs: 120,
        env: { ...process.env, FAKE_PI_MODE: "hang" },
      });
      assert.equal(timed.timedOut, true);
      assert.deepEqual(
        timed.models.map((m) => [m.model_id, m.source, m.available]),
        [["claude-opus-4-6", "config", true]],
      );

      // 3. Not installed -> config fallback with available=false
      const missing = await probePiModels({ bin: join(dir, "missing-pi"), home: dir, installed: false });
      assert.equal(missing.status, "not_installed");
      assert.deepEqual(
        missing.models.map((m) => [m.model_id, m.available]),
        [["claude-opus-4-6", false]],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes claude from settings.json + builtin aliases + observed claude-* models", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-claude-"));
    try {
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "settings.json"),
        JSON.stringify({ model: "claude-sonnet-4-6" }),
        "utf8",
      );

      const res = await probeClaudeModels({
        home: dir,
        installed: true,
        observedModels: ["claude-opus-4-6", "claude-sonnet-4-6", "gpt-5.3-codex", "--bad"],
      });
      assert.equal(res.ok, true);
      assert.deepEqual(
        res.models.map((m) => [m.model_id, m.source, m.is_default, m.available]),
        [
          ["claude-opus-4-6", "observed", false, true],
          ["claude-sonnet-4-6", "config", true, true],
          ["haiku", "builtin", false, true],
          ["opus", "builtin", false, true],
          ["opusplan", "builtin", false, true],
          ["sonnet", "builtin", false, true],
        ],
      );

      // Not installed marks all entries available=false
      const offline = await probeClaudeModels({ home: dir, installed: false, observedModels: [] });
      assert.equal(offline.status, "not_installed");
      assert.equal(offline.models.every((m) => m.available === false), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("model-catalog — syncModelCatalog content-hash idempotency", () => {
  it("syncs all four platforms on first run, skips unchanged on second run, and re-syncs only changed platforms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-sync-"));
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }), "utf8");
    const codexBin = writeFakeBin(dir, "codex", FAKE_CODEX);
    const agyBin = writeFakeBin(dir, "agy", FAKE_AGY);
    const piBin = writeFakeBin(dir, "pi", FAKE_PI);

    const cliCalls = [];
    const runAsync = async (_opts, agent, args, extra) => {
      cliCalls.push({ agent, args, input: extra?.input, actorKind: extra?.actorKind });
      return { ok: true, data: { changed: true } };
    };

    try {
      assert.equal(MODEL_PROBE_TIMEOUT_MS, 5_000);
      const common = {
        stateDir,
        home: dir,
        bins: { codex: codexBin, antigravity: agyBin, pi: piBin },
        installed: { claude: true, codex: true, pi: true, antigravity: true },
        observedClaudeModels: ["claude-opus-4-6"],
        timeoutMs: 10_000,
        runAsync,
      };

      // Run 1: all 4 platforms sync via `taskctl llm models sync --kind <k> --file -`
      const first = await syncModelCatalog(common);
      assert.equal(first.ok, true);
      assert.equal(first.synced, 4);
      assert.equal(first.unchanged, 0);
      assert.equal(cliCalls.length, 4);
      for (const call of cliCalls) {
        assert.equal(call.agent, "Board");
        assert.equal(call.actorKind, "system");
        assert.equal(call.args[0], "llm");
        assert.equal(call.args[1], "models");
        assert.equal(call.args[2], "sync");
        assert.equal(call.args[3], "--kind");
        assert.equal(call.args[5], "--file");
        assert.equal(call.args[6], "-");
        const body = JSON.parse(call.input);
        assert.equal(body.actor_kind, call.args[4]);
        assert.ok(Array.isArray(body.models));
      }

      // Run 2: codex returns models in reversed order -> identical content hash -> 0 sync calls!
      cliCalls.length = 0;
      const second = await syncModelCatalog({
        ...common,
        env: { ...process.env, FAKE_CODEX_MODE: "reordered" },
      });
      assert.equal(second.ok, true);
      assert.equal(second.synced, 0);
      assert.equal(second.unchanged, 4);
      assert.equal(cliCalls.length, 0);

      // Run 3: antigravity goes offline -> only antigravity hash flips (available=false) -> exactly 1 sync call!
      cliCalls.length = 0;
      const third = await syncModelCatalog({
        ...common,
        env: { ...process.env, FAKE_AGY_MODE: "offline" },
      });
      assert.equal(third.ok, true);
      assert.equal(third.synced, 1);
      assert.equal(third.unchanged, 3);
      assert.equal(cliCalls.length, 1);
      assert.equal(cliCalls[0].args[4], "antigravity");
      const agyPayload = JSON.parse(cliCalls[0].input);
      assert.equal(agyPayload.models.length, 2);
      assert.equal(agyPayload.models.every((m) => m.available === false), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers observed claude-* models from real sessionToWire telemetry.model and telemetry.models", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-sync-observed-"));
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }), "utf8");

    const syncPayloads = [];
    let sessionListArgs = null;
    const runAsync = async (_opts, _agent, args, extra) => {
      if (args[0] === "session" && args[1] === "list") {
        sessionListArgs = args;
        return {
          ok: true,
          data: {
            sessions: [
              // Real `sessionToWire` shape: models live under `session.telemetry`, NOT top-level.
              {
                id: "sess-1",
                owner_kind: "claude",
                requested_model: "claude-should-not-be-observed",
                telemetry: {
                  model: "claude-opus-4-6",
                  models: ["claude-sonnet-4-6", "claude-haiku-4-5", "gpt-5.3-codex", "--bad"],
                },
              },
              {
                id: "sess-2",
                owner_kind: "claude",
                telemetry: null,
              },
              // Top-level compatibility fallback
              {
                id: "sess-3",
                owner_kind: "claude",
                model: "claude-3-7-sonnet",
              },
            ],
          },
        };
      }
      if (args[0] === "llm" && args[1] === "models" && args[2] === "sync") {
        syncPayloads.push(JSON.parse(extra.input));
        return { ok: true, data: { changed: true } };
      }
      return { ok: true, data: {} };
    };

    try {
      const res = await syncModelCatalog({
        opts: { dryRun: false },
        stateDir,
        home: dir,
        kinds: ["claude"],
        installed: { claude: true },
        timeoutMs: 5_000,
        runAsync,
      });

      assert.equal(res.ok, true);
      assert.equal(res.synced, 1);
      assert.deepEqual(sessionListArgs, ["session", "list", "--owner-kind", "claude", "--limit", "200"]);
      assert.equal(syncPayloads.length, 1);
      const observedIds = syncPayloads[0].models
        .filter((m) => m.source === "observed")
        .map((m) => m.model_id);
      assert.deepEqual(observedIds, [
        "claude-3-7-sonnet",
        "claude-haiku-4-5",
        "claude-opus-4-6",
        "claude-sonnet-4-6",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
