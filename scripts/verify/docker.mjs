#!/usr/bin/env node
/**
 * One-click containerized verification (`npm run verify:docker`).
 *
 * Runs entirely through Docker so nothing touches the host: no host Node, no host
 * install, no host ports left open. Three phases:
 *
 *   1. build the image from docker/Dockerfile
 *   2. run the full suite inside it (docker/verify-in-container.sh)
 *   3. smoke-test the compose deploy: bring `taskd` up, wait for its /health
 *      healthcheck to report `healthy`, then tear it down
 *
 * Teardown lives in a `finally` block: a failure in phase 3 must never leave a
 * container or volume behind.
 *
 * Every docker invocation passes an argument array to spawnSync — never a shell string.
 *
 * Prerequisite: a running Docker daemon. The Dockerfile's base image is
 * preflighted against the local image store before anything is built: a cached
 * image means the run never touches the network, and a missing one means a single
 * explicit `docker pull` (forbidden under MEERKAT_TASKPANEL_OFFLINE=1). The build
 * itself is given the builder's no-pull flag, so it cannot re-fetch implicitly.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { sleepSync } from "../../src/foundation/fs-atomic.mjs";
import { preflightBaseImages, resolvePullFlag } from "./lib/base-image.mjs";
import {
  buildArgs,
  composeDownArgs,
  composeFile,
  composeProjectName,
  composePsArgs,
  composeUpArgs,
  healthInspectArgs,
  imageTag,
  runVerifyInContainerArgs,
} from "./lib/docker-plan.mjs";

const COMPOSE_SERVICE = "taskd";

/**
 * The compose project for **this checkout**.
 *
 * Named explicitly so two worktrees can verify at the same time — see
 * `composeProjectName` for what happens without it. Derived from the repository
 * root (this file lives in `scripts/verify/`), not from `process.cwd()`, so it is
 * the same name however the runner was reached.
 */
const COMPOSE_PROJECT = composeProjectName(resolve(import.meta.dirname, "../.."));
const DOCKERFILE_PATH = resolve(import.meta.dirname, "../../docker/Dockerfile");
// Overridable so the failure path can be exercised without a 60s wall-clock wait.
const HEALTH_TIMEOUT_MS = Number(process.env.MEERKAT_TASKPANEL_HEALTH_TIMEOUT_MS ?? 60_000);
const HEALTH_POLL_MS = 2_000;
// Refuse even the preflight's one-time pull: the run must work from the local
// image store alone (an air-gapped host, or a deliberately offline gate).
const OFFLINE = process.env.MEERKAT_TASKPANEL_OFFLINE === "1";

/** @type {Array<{name: string, ok: boolean, detail: string, ms: number}>} */
const steps = [];

function run(command, args, opts = {}) {
  return spawnSync(command, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...opts });
}

function tail(text, lines = 12) {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return "";
  return trimmed.split("\n").slice(-lines).join("\n");
}

/**
 * Run one named phase, record its outcome, and return the spawn result.
 */
function phase(name, fn) {
  const startedAt = Date.now();
  process.stdout.write(`\n== ${name} ==\n`);
  const result = fn();
  const ms = Date.now() - startedAt;

  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);

  const ok = result.ok === true;
  steps.push({
    name,
    ok,
    detail: ok ? `${ms}ms` : tail(result.detail ?? result.stderr ?? "", 12),
    ms,
  });
  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Phase 0 — is there a daemon at all?
// ---------------------------------------------------------------------------

const daemon = run("docker", ["version", "--format", "{{.Server.Version}}"]);

if (daemon.error || daemon.status !== 0) {
  process.stderr.write(
    "verify:docker — cannot reach the Docker daemon.\n" +
      `  command: docker version --format {{.Server.Version}}\n` +
      `  ${daemon.error?.message ?? tail(daemon.stderr, 4)}\n\n` +
      "Start Docker (or colima) and re-run. Nothing was changed.\n",
  );
  process.exit(1);
}

process.stdout.write(`verify:docker — docker server ${(daemon.stdout ?? "").trim()}\n`);

// Name of the container compose creates, discovered after `up` (it depends on the
// compose project name, which is derived from the directory).
let container = null;

try {
  // -------------------------------------------------------------------------
  // Base image preflight — local cache first, one explicit pull only if absent
  // -------------------------------------------------------------------------

  phase("base image preflight (local image store first; network only if absent)", () => {
    const result = preflightBaseImages({
      run,
      dockerfileText: readFileSync(DOCKERFILE_PATH, "utf8"),
      offline: OFFLINE,
    });
    const output = result.lines.map((line) => `  ${line}\n`).join("");
    return result.ok
      ? { ok: true, status: 0, stdout: output }
      : { ok: false, status: 1, stdout: output, detail: result.error };
  });

  if (!steps.at(-1).ok) {
    throw new Error("base image preflight failed — no build was attempted");
  }

  // The builder's own no-pull form; `null` means the probe failed and the flag is
  // omitted (the preflight above is then the guarantee).
  const pullFlag = resolvePullFlag({ run });

  // Every run rebuilds the frontend stage: the gate compares `web/dist`'s build time
  // with the sources' mtimes, and a cached layer plus a fresh checkout is exactly the
  // pair that makes that comparison lie.
  const nonce = String(Date.now());

  phase(`docker build -t ${imageTag()}${pullFlag ? ` (${pullFlag})` : ""}`, () => {
    const res = run("docker", buildArgs(".", { pullFlag, nonce }));
    return { ...res, ok: !res.error && res.status === 0, detail: res.error?.message ?? tail(res.stderr) };
  });

  if (!steps.at(-1).ok) {
    throw new Error("image build failed — skipping the remaining phases");
  }

  phase("docker run --rm (full in-container suite)", () => {
    const res = run("docker", runVerifyInContainerArgs());
    return { ...res, ok: !res.error && res.status === 0, detail: res.error?.message ?? tail(res.stderr) };
  });

  if (!steps.at(-1).ok) {
    throw new Error("in-container verification failed — skipping the compose smoke test");
  }

  // -------------------------------------------------------------------------
  // Compose smoke test
  // -------------------------------------------------------------------------

  phase(`docker compose -p ${COMPOSE_PROJECT} up -d --build (${composeFile()})`, () => {
    const res = run("docker", composeUpArgs(COMPOSE_PROJECT));
    return { ...res, ok: !res.error && res.status === 0, detail: res.error?.message ?? tail(res.stderr) };
  });

  if (steps.at(-1).ok) {
    const ps = run("docker", composePsArgs(COMPOSE_PROJECT, COMPOSE_SERVICE));
    container = (ps.stdout ?? "").trim().split("\n").filter(Boolean)[0] ?? null;

    phase(`healthcheck: ${COMPOSE_SERVICE} → healthy (≤ ${HEALTH_TIMEOUT_MS / 1000}s)`, () => {
      if (!container) {
        return { ok: false, status: 1, detail: `no container found for service "${COMPOSE_SERVICE}"` };
      }

      const deadline = Date.now() + HEALTH_TIMEOUT_MS;
      let status = "";

      while (Date.now() < deadline) {
        const res = run("docker", healthInspectArgs(container));
        status = (res.stdout ?? "").trim();

        if (status === "healthy") return { ok: true, status: 0, detail: `${container}: healthy` };
        if (status === "unhealthy") return { ok: false, status: 1, detail: `${container}: unhealthy` };
        if (res.error) return { ok: false, status: 1, detail: res.error.message };

        // Wait synchronously; this phase is not on the hot path.
        sleepSync(HEALTH_POLL_MS);
      }

      const logs = run("docker", ["logs", "--tail", "20", container]);
      return {
        ok: false,
        status: 1,
        detail: `timed out after ${HEALTH_TIMEOUT_MS / 1000}s (last status: ${status || "<none>"})\n${tail(logs.stdout ?? logs.stderr, 10)}`,
      };
    });
  }
} catch (err) {
  steps.push({ name: "aborted", ok: false, detail: err.message, ms: 0 });
} finally {
  // Always tear down, even after a failure or an exception.
  if (container || steps.some((s) => s.name.startsWith("docker compose -p"))) {
    phase(`${composeDownArgs(COMPOSE_PROJECT).join(" ")}`, () => {
      const res = run("docker", composeDownArgs(COMPOSE_PROJECT));
      return { ...res, ok: !res.error && res.status === 0, detail: res.error?.message ?? tail(res.stderr) };
    });
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

process.stdout.write("\n== SUMMARY ==\n");
for (const step of steps) {
  process.stdout.write(`${step.ok ? "PASS" : "FAIL"}  ${step.name}\n`);
  if (!step.ok) process.stdout.write(`      ${step.detail}\n`);
}

const failed = steps.filter((s) => !s.ok);
process.stdout.write(`\n${steps.length - failed.length}/${steps.length} passed\n`);

if (container) {
  process.stdout.write(`(container ${container} was removed by compose down -v)\n`);
}

// Set exitCode rather than calling process.exit() so buffered stdout drains
// completely when stdout is piped (e.g., CI logs) instead of truncating tail.
process.exitCode = failed.length === 0 ? 0 : 1;
