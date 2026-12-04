#!/usr/bin/env node
/**
 * Meerkat alert notifier — the command the supervisor runs with `--notify`.
 *
 * One alert arrives as JSON on stdin. It is appended to logs/alerts.log (the
 * durable record a human can read) and raised as a macOS notification
 * (best-effort: a launchd agent may not hold notification permission).
 * It always exits 0 — a failed notification must never fail the loop pass.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";

const LOG = "{{CONFIG_DIR}}/logs/alerts.log";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const text = input.trim();

try {
  // The first alert may arrive before the loop's logger has made the directory.
  mkdirSync(dirname(LOG), { recursive: true });
  appendFileSync(LOG, `${new Date().toISOString()} ${text}\n`);
} catch {
  // Never fail the loop for the log.
}

let alert = null;
try {
  alert = JSON.parse(text);
} catch {
  alert = null;
}

const title = String(alert?.kind ?? alert?.sla_row ?? alert?.event ?? "meerkat");
const body = String(
  alert?.message ?? alert?.alert_id ?? alert?.ref ?? alert?.reason ?? text ?? "alert",
);

try {
  const script =
    `display notification ${JSON.stringify(body)} with title ${JSON.stringify("Meerkat")}` +
    ` subtitle ${JSON.stringify(title)}`;
  spawnSync("/usr/bin/osascript", ["-e", script], { timeout: 5000 });
} catch {
  // Best effort only.
}

process.exit(0);
