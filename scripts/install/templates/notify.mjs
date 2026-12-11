#!/usr/bin/env node
/**
 * Meerkat alert notifier — the command the supervisor runs with `--notify`.
 *
 * One alert arrives as JSON on stdin. It is appended to `logs/alerts.log` (the
 * durable record a human can read) and raised as a desktop notification across
 * macOS (`osascript`), Linux (`notify-send`), and Windows (PowerShell Toast),
 * silently degrading to the log when the platform notifier is unavailable.
 * It always exits 0 — a failed notification must never fail the loop pass.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LOG = resolve(String.raw`{{CONFIG_DIR}}/logs/alerts.log`);

const WIN32_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  "$t = [System.Security.SecurityElement]::Escape([string]$env:MEERKAT_NOTIFY_TITLE);",
  "$b = [System.Security.SecurityElement]::Escape([string]$env:MEERKAT_NOTIFY_BODY);",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null;",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument;",
  "$xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>Meerkat: $t</text><text id='2'>$b</text></binding></visual></toast>\");",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml);",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Meerkat TaskPanel').Show($toast);",
].join(" ");

/**
 * Build the platform-specific desktop notification command specification, or
 * `null` on a platform with no supported notifier.
 *
 * @param {string} platform
 * @param {object} input
 * @returns {object|null}
 */
export function buildNotificationSpec(platform, input) {
  const title = String(input?.title ?? "meerkat");
  const body = String(input?.body ?? "alert");
  const env = input?.env ?? process.env;

  if (platform === "darwin") {
    const script =
      `display notification ${JSON.stringify(body)} with title ${JSON.stringify("Meerkat")}` +
      ` subtitle ${JSON.stringify(title)}`;
    return {
      command: "/usr/bin/osascript",
      args: ["-e", script],
      options: { timeout: 5000, stdio: "ignore" },
    };
  }

  if (platform === "linux") {
    return {
      command: "notify-send",
      args: ["--app-name=Meerkat", "--", `Meerkat: ${title}`, body],
      options: { timeout: 5000, stdio: "ignore" },
    };
  }

  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WIN32_TOAST_SCRIPT],
      options: {
        timeout: 5000,
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...env,
          MEERKAT_NOTIFY_TITLE: title,
          MEERKAT_NOTIFY_BODY: body,
        },
      },
    };
  }

  return null;
}

/**
 * Best-effort desktop notification dispatch. Never throws: unavailable tools
 * or headless sessions degrade silently while `alerts.log` keeps the record.
 *
 * @param {object} input
 * @returns {object}
 */
export function dispatchNotification(input) {
  const platform = input?.platform ?? process.platform;
  const spawn = typeof input?.spawn === "function" ? input.spawn : spawnSync;
  const spec = buildNotificationSpec(platform, input);
  if (spec === null) {
    return { dispatched: false, command: null, status: null };
  }
  try {
    const res = spawn(spec.command, spec.args, spec.options);
    return {
      dispatched: !res?.error && res?.status === 0,
      command: spec.command,
      status: res?.status ?? null,
    };
  } catch {
    return { dispatched: false, command: spec.command, status: null };
  }
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

async function main() {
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

  dispatchNotification({ title, body });
  process.exit(0);
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  await main();
}
