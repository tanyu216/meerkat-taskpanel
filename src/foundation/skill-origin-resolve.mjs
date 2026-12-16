/**
 * The skill origin resolver — turns a recorded `origin{type,url,path,ref}`
 * into the upstream content and its hash, or a named refusal.
 *
 * The guard runs **before** this module (`skill-origin.mjs`
 * `planSkillRefresh`): a refused refresh never reaches resolution, so a
 * hand-edited record costs no request. What reaches here is a record whose
 * type, url and local hash already checked out — the only questions left are
 * whether the source is alive and what it hashes now.
 *
 * Git is the one implemented type: a shallow clone into a private temp dir,
 * the recorded subpath hashed with the one `skillFingerprint` definition, the
 * temp dir returned for the caller to own. A **local** upstream (a path, as
 * the tests use) answers without any network; a remote one costs one shallow
 * fetch — this command is a human's explicit `taskctl skill verify|refresh`,
 * never a loop step.
 *
 * Node builtins only; `git` is the only external process, spawned with
 * prompts disabled so a private remote cannot hang the command.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmSyncWithRetry } from "./fs-atomic.mjs";
import { skillFingerprint } from "./roles.mjs";
import { SKILL_ORIGIN_TYPES } from "./skill-origin.mjs";

/** One clone must never hold the command longer than this. */
export const SKILL_ORIGIN_CLONE_TIMEOUT_MS = 120_000;

/**
 * Resolve a git origin: `git clone --depth 1 [--branch <ref>] <url> <tmp>`,
 * then hash the recorded subpath with `skillFingerprint`.
 *
 * @param {{type: "git", url: string, path: string|null, ref: string|null}} origin
 * @param {{
 *   spawn?: typeof spawnSync,
 *   gitBin?: string,
 *   timeoutMs?: number,
 *   tempRoot?: string,
 * }} [deps]
 * @returns {{ok: true, hash: string, root: string, dir: string}
 *   | {ok: false, reason: string}}
 *
 * `root` is the private temp dir — the caller owns its cleanup; `dir` is the
 * resolved subtree inside it (`root` itself when no subpath was recorded).
 */
export function resolveGitOrigin(origin, deps = {}) {
  const spawn = deps.spawn ?? spawnSync;
  const gitBin = deps.gitBin ?? "git";
  const timeoutMs = deps.timeoutMs ?? SKILL_ORIGIN_CLONE_TIMEOUT_MS;
  const root = mkdtempSync(join(deps.tempRoot ?? tmpdir(), "meerkat-skill-origin-"));

  const args = [
    "-c", "advice.detachedHead=false",
    "-c", "core.autocrlf=false",
    "-c", "core.eol=lf",
    "clone",
    "--quiet",
    "--depth", "1",
    "--single-branch",
  ];
  if (typeof origin.ref === "string" && origin.ref !== "") args.push("--branch", origin.ref);
  args.push("--", origin.url, root);

  const run = spawn(gitBin, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (run.error !== undefined && run.error !== null) {
    rmSyncWithRetry(root);
    return { ok: false, reason: `git is unavailable (${run.error.code ?? run.error.message})` };
  }
  if (run.status !== 0) {
    const detail = (run.stderr ?? "").trim().split("\n").slice(-1)[0] ?? "";
    rmSyncWithRetry(root);
    return { ok: false, reason: `the origin did not resolve: ${detail || `git exited ${run.status}`}` };
  }

  const dir = typeof origin.path === "string" && origin.path !== "" ? join(root, origin.path) : root;
  const hash = skillFingerprint(dir);
  if (hash === null) {
    rmSyncWithRetry(root);
    return { ok: false, reason: `the recorded path does not exist or carries no content: ${origin.path ?? "(repo root)"}` };
  }
  return { ok: true, hash, root, dir };
}

/**
 * Dispatch on the origin's type. An unknown type refuses here — the same
 * closed set the ledger validates on write, so this answer only fires for a
 * hand-edited in-memory record.
 *
 * @param {object} origin
 * @param {object} [deps] passed through to the type's resolver
 */
export function resolveSkillOrigin(origin, deps = {}) {
  if (origin === null || typeof origin !== "object" || !SKILL_ORIGIN_TYPES.includes(origin.type)) {
    return { ok: false, reason: `unknown origin type: ${origin?.type ?? "(none)"}` };
  }
  return resolveGitOrigin(origin, deps);
}
