#!/usr/bin/env node
/**
 * Cross-platform `npm` `prepare` hook: configure `core.hooksPath = .githooks`
 * when running inside a git checkout, and no-op cleanly otherwise (tarball
 * installs, containers without git, etc.).
 *
 * Pure Node builtins — never relies on `/dev/null` or POSIX shell `|| true`.
 */

import { spawnSync } from "node:child_process";

import { isEntryPoint } from "../src/foundation/entry-guard.mjs";

/**
 * Configure git hooks path when inside a git repository.
 *
 * @param {{run?: typeof spawnSync, cwd?: string}} [options]
 * @returns {{configured: boolean}}
 */
export function configureGitHooks(options = {}) {
  const run = typeof options.run === "function" ? options.run : spawnSync;
  const opts = {
    stdio: "ignore",
    ...(options.cwd ? { cwd: options.cwd } : {}),
  };
  const probe = run("git", ["rev-parse", "--git-dir"], opts);
  if (!probe || probe.error || probe.status !== 0) {
    return { configured: false };
  }
  const set = run("git", ["config", "core.hooksPath", ".githooks"], opts);
  return { configured: Boolean(set && !set.error && set.status === 0) };
}

if (isEntryPoint(import.meta.url)) {
  try {
    configureGitHooks();
  } catch {
    // Prepare must never fail an install outside a git checkout.
  }
}
