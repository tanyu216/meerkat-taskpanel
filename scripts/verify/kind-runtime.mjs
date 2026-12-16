#!/usr/bin/env node
/**
 * Agent-kind runtime claim-path verification — the offline mock harness.
 *
 * `scripts/verify/profiles.mjs` proves the *install* landed (skill paths, frontmatter,
 * wrapper, detector contract). It never runs what the install *generated*. This probe
 * closes that gap: it drives the generated runtime entry points — the Claude SessionStart
 * hook — against a **fake `taskctl` shim**, so the "hook → claim" path is executed and
 * asserted without a board or a network.
 *
 *   node scripts/verify/kind-runtime.mjs [--home <dir>] [--actor-kind <kind>] [--quiet]
 *
 * How it works (all throwaway, never `$HOME`):
 *
 *   1. a temp *prefix* is the install root and the `HOME` of every spawned process;
 *   2. `install.sh --target <actor-kind> --prefix <tmp> --agent-name alice --skip-node-check`
 *      generates the real bundle from the real templates;
 *   3. the generated `taskctl` shim is replaced by a *canned* shim (the board boundary)
 *      that records its argv, so assertions read the *actual* invocation, never just the
 *      exit code;
 *   4. each scenario runs the generated script and asserts exit code + recorded argv +
 *      stdout.
 *
 * Deterministic and offline by construction: no clock, no randomness, no sockets — the
 * only nondeterminism is the temp dir, which `--home` pins for byte-identical re-runs.
 *
 * What is *not* covered here (honest boundary): the real agent CLIs' own behaviour (see
 * the supplementary `scripts/verify/kind-cli.mjs`, which skips when a CLI is absent) and
 * the real board's claim semantics (`docker/verify-in-container.sh` +
 * `scripts/verify/install-e2e.sh` drive the real `taskctl`/`taskd`). This probe pins the
 * *generated shell entry points* between them.
 *
 * Exits 0 only when every assertion passes.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** agent name every install is rendered with; the shim / hook must carry it. */
const AGENT = "alice";

/** Actor kind → {dot-dir, has detection of which generated forms exist}. */
const KINDS = {
  claude: { dir: ".claude", hook: ".claude/hooks/meerkat-taskpanel-session-start.mjs", shim: ".claude/bin/taskctl" },
  codex: { dir: ".codex", hook: null, shim: ".codex/bin/taskctl" },
  pi: { dir: ".agents", hook: null, shim: ".agents/bin/taskctl" },
};

/**
 * The canned board shim. Replaces `<home>/<agent-dir>/bin/taskctl` after install: it records
 * every argv and answers `issue list` / `issue candidates` from env, so a scenario can
 * put the hook in front of a held card, a foreign held card, or an empty pool.
 */
const FAKE_SHIM = `#!/usr/bin/env node
// Canned taskctl shim written by scripts/verify/kind-runtime.mjs — not the real shim.
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (process.env.FAKE_SHIM_LOG) appendFileSync(process.env.FAKE_SHIM_LOG, JSON.stringify(argv) + "\\n");
const exit = Number(process.env.FAKE_SHIM_EXIT || "0");
if (exit !== 0) process.exit(exit);
const write = (v) => process.stdout.write(JSON.stringify(v));
if (argv.includes("list")) {
  const held = process.env.FAKE_SHIM_HELD === "1";
  write({ ok: true, data: { tasks: held ? [{ identifier: "T-HELD", assignee: { display_name: process.env.FAKE_SHIM_HELD_NAME || "Alice" } }] : [] } });
} else if (argv.includes("candidates")) {
  const ids = String(process.env.FAKE_SHIM_CANDIDATES || "").split(",").map((s) => s.trim()).filter(Boolean);
  write({ ok: true, data: { candidates: ids.map((identifier) => ({ identifier })) } });
} else {
  write({ ok: true, data: {} });
}
`;

// ---------------------------------------------------------------------------
// Result collection
// ---------------------------------------------------------------------------

/** @type {Array<{section: string, name: string, ok: boolean, detail: string}>} */
const results = [];
let failures = 0;

/**
 * Run one assertion. `fn` returns an error string (or throws) on failure, `null`/undefined
 * on success; `detail` is a short note shown on the PASS line for evidence.
 */
function check(section, name, fn, detail = "") {
  let error = null;
  try {
    error = fn() ?? null;
  } catch (err) {
    error = err?.message ?? String(err);
  }
  const ok = !error;
  if (!ok) failures += 1;
  results.push({ section, name, ok, detail: ok ? detail : error });
  return ok;
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

function baseEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // Never inherit a caller's agent identity: the rendered {{AGENT}} must be the only
  // source, so a scenario can assert on a known name.
  delete env.TASKCTL_AGENT;
  return { ...env, ...extra };
}

/** Spawn a script with a controlled PATH (fake bin first) and a throwaway HOME. */
function run(args, { env = {}, cwd = ROOT } = {}) {
  const res = spawnSync(args[0], args.slice(1), {
    cwd,
    encoding: "utf8",
    env: baseEnv({
      HOME: ctx.home,
      PATH: process.env.PATH,
      NO_COLOR: "1",
      CI: "1",
      ...env,
    }),
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error };
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  if (!text) return [];
  return text.split("\n").map((line) => JSON.parse(line));
}

/** Fresh per-scenario log file so recorded argv never leaks between scenarios. */
function freshLog(name) {
  const path = join(ctx.tmp, `log-${name}.jsonl`);
  writeFileSync(path, "");
  return path;
}

// ---------------------------------------------------------------------------
// Install bring-up (once per run, per selected agent kind)
// ---------------------------------------------------------------------------

function installKind(kind) {
  const res = run(
    [process.execPath, join(ROOT, "scripts", "install", "cli.mjs"), "--target", kind, "--prefix", ctx.home, "--agent-name", AGENT, "--skip-node-check"],
    {
      env: {
        MEERKAT_TASKPANEL_TARGET_HOME: ctx.home,
        // The taskd keepalive guard loads a real OS unit at install; this harness is
        // offline and must not. The bypass is the contract's own (`docs/scheduling.md`),
        // and the guard's install behaviour is verified in `test/install/taskd-guard.test.mjs`.
        MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE: "1",
        // Same for the loop supervisor, which the installer enables by default.
        MEERKAT_TASKPANEL_SUPERVISOR: "none",
        // Agent-only installs keep the per-kind config out of the checkout.
        MEERKAT_TASKPANEL_CONFIG_DIR: join(ctx.home, "kind-config"),
        MEERKAT_TASKPANEL_ENV_FILE: join(ctx.home, "kind-config", ".env"),
      },
    },
  );
  if (res.status !== 0) {
    throw new Error(`install.sh --target ${kind} exited ${res.status}\n${res.stdout}\n${res.stderr}`);
  }
  // Swap in the canned shim at the boundary the generated entry points call.
  const spec = KINDS[kind];
  if (spec.shim) {
    const shimPath = join(ctx.home, spec.shim);
    mkdirSync(dirname(shimPath), { recursive: true });
    writeFileSync(shimPath, FAKE_SHIM);
    chmodSync(shimPath, 0o755);
  }
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

/** Claude: the SessionStart hook (claimable list + the eight rules), non-fatal. */
function checkSessionStart() {
  const section = "session-start (claude)";
  const hookPath = join(ctx.home, KINDS.claude.hook);
  const shimPath = join(ctx.home, KINDS.claude.shim);

  check(section, "hook installed and executable", () => {
    if (!existsSync(hookPath)) return `missing ${hookPath}`;
    return null;
  }, KINDS.claude.hook);

  check(section, "lists candidates through the shim (argv + output) and prints the eight rules", () => {
    const log = freshLog("session-start");
    const res = run([process.execPath, hookPath], { env: { FAKE_SHIM_LOG: log, FAKE_SHIM_CANDIDATES: "T-1,T-2" } });
    if (res.status !== 0) return `exit ${res.status}; stderr=${JSON.stringify(res.stderr)}`;
    const calls = readJsonl(log);
    const want = ["issue", "candidates", "--assignee", AGENT];
    if (calls.length !== 1) return `want 1 shim call, got ${calls.length}: ${JSON.stringify(calls)}`;
    if (JSON.stringify(calls[0]) !== JSON.stringify(want)) return `shim argv ${JSON.stringify(calls[0])} != ${JSON.stringify(want)}`;
    if (!/claimable for alice/.test(res.stdout)) return "did not print the claimable header for the agent name";
    if (!res.stdout.includes("T-1") || !res.stdout.includes("T-2")) return "did not surface the candidates the shim returned";
    for (let n = 1; n <= 8; n += 1) {
      if (!new RegExp(`(^|\\n)${n}\\.`).test(res.stdout)) return `missing rule ${n}`;
    }
    if (!res.stdout.includes("the eight rules")) return "missing the rules header";
    return null;
  }, "shim argv = issue candidates --assignee alice; rules 1–8 printed");

  check(section, "non-fatal: a failing shim still exits 0", () => {
    const log = freshLog("session-start-fail");
    const res = run([process.execPath, hookPath], { env: { FAKE_SHIM_LOG: log, FAKE_SHIM_EXIT: "3" } });
    return res.status === 0 ? null : `exit ${res.status} (the hook must never block a session)`;
  }, "shim exit 3 → hook exit 0");

  check(section, "PATH-independent fallback when the shim is missing (still exit 0)", () => {
    const backup = `${shimPath}.bak`;
    // Simulate "not installed / not executable" without touching the real destination.
    writeFileSync(backup, readFileSync(shimPath));
    rmSync(shimPath);
    try {
      const res = run([process.execPath, hookPath]);
      if (res.status !== 0) return `exit ${res.status}; stderr=${JSON.stringify(res.stderr)}`;
      if (!/taskctl shim or node not found/.test(res.stdout)) return `fallback text absent: ${JSON.stringify(res.stdout)}`;
      if (!res.stdout.includes(shimPath)) return "fallback did not name the absolute shim path (must be PATH-independent)";
      if (!res.stdout.includes(join(ROOT, "src/cli/index.mjs"))) return "fallback did not offer the repo CLI path";
      return null;
    } finally {
      writeFileSync(shimPath, readFileSync(backup));
      chmodSync(shimPath, 0o755);
      rmSync(backup);
    }
  }, "names the absolute shim path; exit 0");
}

/** Actor kinds that ship neither form: assert the *absence* explicitly, with the reason. */
function checkAbsences() {
  check("coverage map", "claude ships no cron trigger (SessionStart hook instead)", () => {
    return existsSync(join(ctx.home, ".claude/meerkat-taskpanel-claim.sh")) ? "unexpected claude claim trigger" : null;
  }, "N/A — Claude uses the SessionStart hook");

  check("coverage map", "codex ships no SessionStart hook (scheduling units instead)", () => {
    return existsSync(join(ctx.home, ".codex/hooks")) ? "unexpected codex hooks dir" : null;
  }, "N/A — the bundle writes no Codex hooks; the scheduling units are the automation");

  // Pi is the agent kind where the **absence family** was conflated: this assertion used to read
  // "no hook, trigger **or shim**", with the shim lumped in beside the two *automation*
  // forms. The shim is not one of them — it is the identity wrapper around a command the
  // agent already runs itself, so it is orthogonal to which automation an agent kind has (see
  // `docs/ops/install.md`, where every agent kind gets one). Pi gets none of the automation from
  // this bundle; it does have a shim, and `KINDS.pi.shim` above says so.
  check("coverage map", "pi ships no hook or trigger in the bundle", () => {
    for (const rel of [".agents/hooks", ".agents/meerkat-taskpanel-claim.sh"]) {
      if (existsSync(join(ctx.home, rel))) return `unexpected ${rel}`;
    }
    return null;
  }, "N/A — the bundle writes no pi hook or claim trigger; only its external supervisor applies");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const ctx = { home: "", tmp: "" };

function setup(homeArg) {
  const tmp = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-kindruntime-"));
  ctx.tmp = tmp;
  ctx.home = homeArg ? resolve(homeArg) : join(tmp, "home");
  mkdirSync(ctx.home, { recursive: true });
  return { tmp };
}

function cleanup(tmp) {
  rmSync(tmp, { recursive: true, force: true });
}

async function main() {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      "actor-kind": { type: "string", multiple: true, short: "H" },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(
      "Usage: node scripts/verify/kind-runtime.mjs [--home <dir>] [--actor-kind <kind>] [--quiet]\n\n" +
        "  Offline mock harness: drives the generated SessionStart hook\n" +
        "  against a canned taskctl. Never touches $HOME, never uses the network.\n" +
        `  --actor-kind <kind>  only these agent kinds (${Object.keys(KINDS).join(", ")}); repeatable or comma-separated\n`,
    );
    return 0;
  }

  const wanted = (values["actor-kind"] ?? []).flatMap((v) => String(v).split(",")).map((v) => v.trim()).filter(Boolean);
  const kinds = wanted.length ? wanted : Object.keys(KINDS);
  const unknown = kinds.filter((k) => !(k in KINDS));
  if (unknown.length) {
    process.stderr.write(`kind-runtime: unknown actor kind(s): ${unknown.join(", ")} (expected ${Object.keys(KINDS).join(", ")})\n`);
    return 2;
  }

  const { tmp } = setup(values.home);
  let installError = null;
  try {
    process.stdout.write(`kind-runtime: home = ${ctx.home}\n`);
    for (const kind of kinds) {
      try {
        installKind(kind);
      } catch (err) {
        installError = err.message;
        failures += 1;
        results.push({ section: `install (${kind})`, name: "install.sh bring-up", ok: false, detail: err.message });
      }
    }

    if (!installError) {
      if (kinds.includes("claude")) checkSessionStart();
      checkAbsences();
    }
  } finally {
    cleanup(tmp);
  }

  if (!values.quiet) {
    let current = "";
    for (const row of results) {
      if (row.section !== current) {
        current = row.section;
        process.stdout.write(`\n${current}\n`);
      }
      process.stdout.write(`  ${row.ok ? "PASS" : "FAIL"}  ${row.name}${row.detail ? `  — ${row.detail}` : ""}\n`);
    }
  }

  const total = results.length;
  const passed = total - failures;
  process.stdout.write(`\nkind-runtime: ${passed}/${total} assertions passed (${kinds.join(", ")})\n`);
  return failures === 0 ? 0 : 1;
}

process.exit(await main());
