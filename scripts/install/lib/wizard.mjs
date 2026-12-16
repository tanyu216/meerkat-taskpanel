/**
 * Interactive installer wizard — pure Node.js replacement for `_wizard.sh`.
 *
 * Every prompt, menu and warning goes to `stderr`; resolved values are returned
 * directly. Cancellation returns `{ cancelled: true }` (caller exits 2). EOF
 * cancels immediately and never loops.
 *
 * Node builtins only.
 */

import { readSync } from "node:fs";
import { homedir } from "node:os";

const CANCEL_WORDS = new Set(["q", "quit", "cancel"]);

/**
 * Single trigger decision for the interactive wizard.
 *
 * `--dry-run` never prompts; `--yes` wins over `--interactive`; otherwise `-i`
 * forces the wizard and an argument-free TTY run starts it.
 *
 * @param {{interactive?: boolean, yes?: boolean, dryRun?: boolean, noArgs?: boolean, stdinIsTTY?: boolean}} opts
 * @returns {boolean}
 */
export function wizardShouldRun({ interactive = false, yes = false, dryRun = false, noArgs = false, stdinIsTTY = false } = {}) {
  if (dryRun) return false;
  if (yes) return false;
  if (interactive) return true;
  return Boolean(noArgs && stdinIsTTY);
}

/**
 * Default prefill for the supervisor action menu.
 *
 * @param {string|undefined|null} value
 * @returns {"enable"|"disable"|"status"|"none"}
 */
export function wizardSupervisorDefault(value) {
  if (value === "enable" || value === "disable" || value === "status" || value === "none") {
    return value;
  }
  return "enable";
}

/**
 * Create a synchronous line reader over stdin (fd 0) or an injected array/string
 * of lines for deterministic unit tests.
 *
 * Reading one byte at a time from fd 0 avoids buffering unread stdin past the
 * end of a line and works identically for TTYs and piped input on macOS, Linux,
 * and Windows.
 *
 * @param {string|string[]|null} [input]
 * @returns {() => string|null}
 */
export function createLineReader(input = null) {
  if (typeof input === "string") {
    const lines = input === "" ? [] : input.replace(/\r\n/g, "\n").split("\n");
    // A trailing newline terminates the final line rather than creating an extra empty line.
    if (input.endsWith("\n")) lines.pop();
    let idx = 0;
    return () => (idx < lines.length ? lines[idx++] : null);
  }
  if (Array.isArray(input)) {
    let idx = 0;
    return () => (idx < input.length ? String(input[idx++]) : null);
  }

  const byte = Buffer.alloc(1);
  return () => {
    const chunks = [];
    let sawAny = false;
    while (true) {
      let n = 0;
      try {
        n = readSync(0, byte, 0, 1, null);
      } catch (err) {
        if (err?.code === "EAGAIN") continue;
        if (err?.code === "EOF") break;
        throw err;
      }
      if (n === 0) break;
      sawAny = true;
      if (byte[0] === 0x0a) break; // \n
      if (byte[0] === 0x0d) continue; // skip \r
      chunks.push(byte[0]);
    }
    if (!sawAny && chunks.length === 0) return null;
    return Buffer.from(chunks).toString("utf8");
  };
}

function defaultWriteErr(text) {
  process.stderr.write(text);
}

function readAnswer(prompt, readLine, writeErr) {
  writeErr(prompt);
  const line = readLine();
  if (line === null) {
    writeErr("\n");
    return null;
  }
  return line;
}

/**
 * @param {string} prompt
 * @param {"yes"|"no"} defaultValue
 * @param {{readLine?: () => string|null, writeErr?: (s: string) => void}} [io]
 * @returns {{cancelled: boolean, value: "yes"|"no"|null}}
 */
export function wizardYesNo(prompt, defaultValue, io = {}) {
  const readLine = io.readLine ?? createLineReader();
  const writeErr = io.writeErr ?? defaultWriteErr;
  const hint = defaultValue === "no" ? "[y/N]" : "[Y/n]";

  while (true) {
    const raw = readAnswer(`${prompt} ${hint} `, readLine, writeErr);
    if (raw === null) return { cancelled: true, value: null };
    const answer = raw.trim().toLowerCase();
    if (answer === "") return { cancelled: false, value: defaultValue };
    if (answer === "y" || answer === "yes" || answer === "1") return { cancelled: false, value: "yes" };
    if (answer === "n" || answer === "no" || answer === "0") return { cancelled: false, value: "no" };
    if (CANCEL_WORDS.has(answer)) return { cancelled: true, value: null };
    writeErr("  Please answer y or n.\n");
  }
}

/**
 * @param {string} prompt
 * @param {number|string} defaultValue
 * @param {number|string} minimum
 * @param {{readLine?: () => string|null, writeErr?: (s: string) => void}} [io]
 * @returns {{cancelled: boolean, value: string|null}}
 */
export function wizardInt(prompt, defaultValue, minimum, io = {}) {
  const readLine = io.readLine ?? createLineReader();
  const writeErr = io.writeErr ?? defaultWriteErr;
  const minNum = Number(minimum);

  while (true) {
    const raw = readAnswer(`${prompt} [${defaultValue}] `, readLine, writeErr);
    if (raw === null) return { cancelled: true, value: null };
    let answer = raw.trim();
    if (CANCEL_WORDS.has(answer.toLowerCase())) return { cancelled: true, value: null };
    if (answer === "") answer = String(defaultValue);

    if (!/^[0-9]+$/.test(answer)) {
      writeErr("  Please enter a whole number.\n");
      continue;
    }
    const digits = answer.replace(/^0+/, "") || "0";
    if (digits.length > 9 || Number(digits) < minNum) {
      writeErr(`  Please enter a number >= ${minimum}.\n`);
      continue;
    }
    return { cancelled: false, value: digits };
  }
}

/**
 * @param {string} prompt
 * @param {string} defaultValue
 * @param {"plain"|"path"|"name"} kind
 * @param {{readLine?: () => string|null, writeErr?: (s: string) => void, home?: string}} [io]
 * @returns {{cancelled: boolean, value: string|null}}
 */
export function wizardText(prompt, defaultValue, kind = "plain", io = {}) {
  const readLine = io.readLine ?? createLineReader();
  const writeErr = io.writeErr ?? defaultWriteErr;
  const home = io.home || process.env.HOME || process.env.USERPROFILE || homedir();
  const display = defaultValue !== "" ? `${prompt} [${defaultValue}]` : prompt;

  const raw = readAnswer(`${display} `, readLine, writeErr);
  if (raw === null) return { cancelled: true, value: null };
  let answer = raw.trim();

  if (kind !== "name" && CANCEL_WORDS.has(answer.toLowerCase())) {
    return { cancelled: true, value: null };
  }
  if (answer === "") answer = defaultValue;

  if (kind === "path") {
    if (answer === "~") {
      answer = home;
    } else if (answer.startsWith("~/") || answer.startsWith("~\\")) {
      answer = `${home}${answer.slice(1)}`;
    }
  }

  return { cancelled: false, value: answer };
}

/**
 * @param {string} defaultKey
 * @param {Array<{key: string, label: string}>} choices
 * @param {{readLine?: () => string|null, writeErr?: (s: string) => void}} [io]
 * @returns {{cancelled: boolean, value: string|null}}
 */
export function wizardMenu(defaultKey, choices, io = {}) {
  const readLine = io.readLine ?? createLineReader();
  const writeErr = io.writeErr ?? defaultWriteErr;
  const keys = choices.map((c) => c.key);

  choices.forEach((choice, index) => {
    writeErr(`  ${index + 1}) ${choice.label}\n`);
  });

  while (true) {
    const raw = readAnswer(`Select [${defaultKey}]: `, readLine, writeErr);
    if (raw === null) return { cancelled: true, value: null };
    const answer = raw.trim();
    if (answer === "") return { cancelled: false, value: defaultKey };
    if (CANCEL_WORDS.has(answer.toLowerCase())) return { cancelled: true, value: null };

    if (/^[0-9]+$/.test(answer) && answer.length <= 3) {
      const idx = Number(answer);
      if (idx >= 1 && idx <= keys.length) {
        return { cancelled: false, value: keys[idx - 1] };
      }
    }
    if (keys.includes(answer)) {
      return { cancelled: false, value: answer };
    }
    writeErr(`  Please choose 1-${keys.length}.\n`);
  }
}

/**
 * @param {string} defaultValue
 * @param {Array<{key: string, label: string}>} choices
 * @param {{readLine?: () => string|null, writeErr?: (s: string) => void}} [io]
 * @returns {{cancelled: boolean, value: string|null}}
 */
export function wizardMulti(defaultValue, choices, io = {}) {
  const readLine = io.readLine ?? createLineReader();
  const writeErr = io.writeErr ?? defaultWriteErr;
  const keys = choices.map((c) => c.key);

  choices.forEach((choice, index) => {
    writeErr(`  ${index + 1}) ${choice.label}\n`);
  });

  while (true) {
    const raw = readAnswer(`Select one or more (comma-separated) [${defaultValue}]: `, readLine, writeErr);
    if (raw === null) return { cancelled: true, value: null };
    let answer = raw.trim();
    if (answer === "") answer = defaultValue;
    if (CANCEL_WORDS.has(answer.toLowerCase())) return { cancelled: true, value: null };

    const tokens = answer.split(/[,\s]+/).filter(Boolean);
    const selected = new Set();
    let invalid = null;

    for (const token of tokens) {
      if (token === "all" || token === "*") {
        for (const key of keys) selected.add(key);
        continue;
      }
      let wanted = null;
      if (/^[0-9]+$/.test(token) && token.length <= 3) {
        const idx = Number(token);
        if (idx >= 1 && idx <= keys.length) wanted = keys[idx - 1];
      }
      if (wanted === null && keys.includes(token)) {
        wanted = token;
      }
      if (wanted === null) {
        invalid = token;
        break;
      }
      selected.add(wanted);
    }

    if (invalid !== null) {
      writeErr(`  Unknown choice: ${invalid}. Please choose 1-${keys.length} or a name.\n`);
      continue;
    }
    if (selected.size === 0) {
      writeErr("  Select at least one.\n");
      continue;
    }

    const ordered = keys.filter((key) => selected.has(key));
    return { cancelled: false, value: ordered.join(",") };
  }
}

/**
 * Two-step target selection: install mode, then (unless server-only) agent kinds.
 */
export function wizardTargets({ defaultMode, defaultAgents, noServer = false, prefix }, io = {}) {
  const writeErr = io.writeErr ?? defaultWriteErr;
  let mode;

  if (noServer) {
    mode = "skills";
    writeErr("\n--no-server: agent skills only (no local server tree).\n");
  } else {
    writeErr("\nInstall mode — what this run installs\n");
    const picked = wizardMenu(
      defaultMode,
      [
        { key: "full", label: "full install — the runtime tree (taskd + taskctl) and the selected agent skills" },
        { key: "skills", label: "skills only — the selected agent skills, no local server" },
        { key: "server", label: "server only — the runtime tree and taskctl, no agent skills" },
      ],
      io,
    );
    if (picked.cancelled) return { cancelled: true, value: null };
    mode = picked.value;
  }

  if (mode === "server") {
    return { cancelled: false, value: "server" };
  }

  writeErr("\nAgent kinds — every loop kind gets meerkat-cli, interactive team skills\n");
  writeErr("(meerkat-chat, meerkat-setup, coding-init) and all role skills; the first\n");
  writeErr("loop kind you pick is the primary kind and gets director + the supervisor.\n");
  writeErr("A skill host (openclaw/workbuddy/doubao-gui) gets only meerkat-cli + meerkat-chat.\n");

  const pickedAgents = wizardMulti(
    defaultAgents,
    [
      { key: "claude", label: `claude     ${prefix}/.claude/skills (board, interactive, roles; director if primary)` },
      { key: "codex", label: `codex      ${prefix}/.codex/skills (board, interactive, roles; director if primary)` },
      { key: "pi", label: `pi         ${prefix}/.agents/skills (board, interactive, roles; director if primary)` },
      { key: "openclaw", label: `openclaw   ${prefix}/.openclaw/skills/{meerkat-cli,meerkat-chat} (skill host)` },
      { key: "workbuddy", label: `workbuddy  ${prefix}/.workbuddy/skills/{meerkat-cli,meerkat-chat} (skill host)` },
      {
        key: "doubao-gui",
        label: `doubao-gui ${prefix}/Library/Application Support/Doubao/<profile>/…/.user_skills (skill host)`,
      },
    ],
    io,
  );
  if (pickedAgents.cancelled) return { cancelled: true, value: null };

  const value = mode === "full" ? `server,${pickedAgents.value}` : pickedAgents.value;
  return { cancelled: false, value };
}

function defaultYes(value) {
  return value === "no" ? "no" : "yes";
}

/**
 * Run the full interactive wizard and return updated option values, or `{ cancelled: true }`.
 */
export function runWizard(state, io = {}) {
  const readLine = io.readLine ?? createLineReader();
  const writeErr = io.writeErr ?? defaultWriteErr;
  const env = io.env ?? process.env;
  const home = io.home || env.HOME || env.USERPROFILE || homedir();
  const sharedIo = { readLine, writeErr, home };

  const defaultPrefix = state.prefixHome || env.MEERKAT_TASKPANEL_TARGET_HOME || home;

  let defaultAgents = [];
  let sawServer = false;
  const rawTarget = state.target || "all";
  for (const raw of rawTarget.split(",")) {
    const entry = raw.trim();
    if (entry === "") continue;
    if (entry === "all") {
      defaultAgents = ["claude", "codex", "pi"];
      sawServer = true;
    } else if (entry === "server") {
      sawServer = true;
    } else {
      defaultAgents.push(entry);
    }
  }

  let defaultMode = sawServer ? "full" : "skills";
  if (defaultAgents.length === 0 && sawServer) defaultMode = "server";
  if (defaultAgents.length === 0 && !sawServer) defaultAgents = ["claude", "codex", "pi"];
  if (state.noServer) {
    defaultMode = "skills";
    if (defaultAgents.length === 0) defaultAgents = ["claude", "codex", "pi"];
  }

  writeErr("\nMeerkat TaskPanel installer — interactive setup\n");
  writeErr("Press Enter to accept a default; q cancels.\n\n");

  const prefixRes = wizardText(
    "Install root (the server tree and agent skills live under it)",
    defaultPrefix,
    "path",
    sharedIo,
  );
  if (prefixRes.cancelled) return { cancelled: true };
  const prefixHome = prefixRes.value;

  const targetsRes = wizardTargets(
    {
      defaultMode,
      defaultAgents: defaultAgents.join(","),
      noServer: Boolean(state.noServer),
      prefix: prefixHome,
    },
    sharedIo,
  );
  if (targetsRes.cancelled) return { cancelled: true };
  const target = targetsRes.value;

  const targetList = target.split(",").map((t) => t.trim()).filter(Boolean);
  const hasAgent = targetList.some((t) => t === "claude" || t === "codex" || t === "pi" || t === "antigravity");
  const hasLoop = hasAgent;
  const hasServer = targetList.includes("server");

  const defaultHuman = state.humanName || (typeof io.defaultHumanName === "function" ? io.defaultHumanName(prefixHome) : "") || env.USER || env.LOGNAME || env.USERNAME || state.agentName || "Worker";
  const humanRes = wizardText(
    "Your name on the board (the human these writes are attributed to)",
    defaultHuman,
    "plain",
    sharedIo,
  );
  if (humanRes.cancelled) return { cancelled: true };
  const humanName = humanRes.value;

  let link = Boolean(state.link);
  if (hasAgent) {
    writeErr("\nBoard skill install style\n");
    const linkRes = wizardMenu(
      link ? "link" : "copy",
      [
        { key: "copy", label: "copy — a stable snapshot (recommended)" },
        { key: "link", label: "symlink — live edits from this checkout (development)" },
      ],
      sharedIo,
    );
    if (linkRes.cancelled) return { cancelled: true };
    link = linkRes.value === "link";
  }

  let skipWebBuild = Boolean(state.skipWebBuild);
  if (hasServer) {
    const webRes = wizardYesNo(
      "Build the board UI (web/dist) if it is missing? (no = API-only server)",
      skipWebBuild ? "no" : "yes",
      sharedIo,
    );
    if (webRes.cancelled) return { cancelled: true };
    skipWebBuild = webRes.value === "no";
  }

  let claimUnassigned = state.claimUnassigned || "";
  let recoverStale = state.recoverStale || "";
  let workflow = state.workflow || "";
  let continueFlag = state.continueFlag || "";
  let supervisor = state.supervisor || "";
  let scheduler = state.scheduler || "";

  if (hasLoop) {
    const claimRes = wizardYesNo(
      "Allow claiming unassigned cards from the public pool? (no = only cards assigned to this agent)",
      defaultYes(claimUnassigned || env.MEERKAT_TASKPANEL_CLAIM_UNASSIGNED),
      sharedIo,
    );
    if (claimRes.cancelled) return { cancelled: true };
    claimUnassigned = claimRes.value;

    const recoverRes = wizardYesNo(
      "Automatically recover stale in_progress cards? (no = SLA alert only)",
      defaultYes(recoverStale || env.MEERKAT_TASKPANEL_RECOVER_STALE),
      sharedIo,
    );
    if (recoverRes.cancelled) return { cancelled: true };
    recoverStale = recoverRes.value;

    const workflowRes = wizardYesNo(
      "Run the supervisor workflow pass? (no = no reconcile, review dispatch or verdicts)",
      defaultYes(workflow || env.MEERKAT_TASKPANEL_WORKFLOW),
      sharedIo,
    );
    if (workflowRes.cancelled) return { cancelled: true };
    workflow = workflowRes.value;

    const continueRes = wizardYesNo(
      "Enable the continue turn? (no = only the ping clock runs)",
      defaultYes(continueFlag || env.MEERKAT_TASKPANEL_CONTINUE),
      sharedIo,
    );
    if (continueRes.cancelled) return { cancelled: true };
    continueFlag = continueRes.value;

    writeErr("\nSupervisor daemon\n");
    const supRes = wizardMenu(
      wizardSupervisorDefault(supervisor || env.MEERKAT_TASKPANEL_SUPERVISOR),
      [
        { key: "none", label: "leave it alone — write the units and print the load command" },
        { key: "enable", label: "enable now — load the daemon and its clocks" },
        { key: "disable", label: "disable now — unload and remove the units" },
        { key: "status", label: "report status — change nothing" },
      ],
      sharedIo,
    );
    if (supRes.cancelled) return { cancelled: true };
    supervisor = supRes.value;

    if (supervisor !== "" && supervisor !== "none") {
      writeErr("\nScheduler for the supervisor\n");
      const schedRes = wizardMenu(
        scheduler || env.MEERKAT_TASKPANEL_SCHEDULER || "auto",
        [
          { key: "auto", label: "auto-detect (launchd on macOS, systemd on Linux, cron elsewhere)" },
          { key: "launchd", label: "launchd (macOS)" },
          { key: "systemd", label: "systemd --user (Linux)" },
          { key: "cron", label: "cron (other systems)" },
        ],
        sharedIo,
      );
      if (schedRes.cancelled) return { cancelled: true };
      scheduler = schedRes.value;
    }
  }

  writeErr(`\ninstall.sh: targets ${target}; prefix ${prefixHome}\n`);
  writeErr(`install.sh: human ${humanName}\n`);
  writeErr(`install.sh: claim ${claimUnassigned}; recover ${recoverStale}; workflow ${workflow}\n`);
  writeErr(`install.sh: continue ${continueFlag}; supervisor ${supervisor || "none"}; scheduler ${scheduler || "auto"}\n\n`);

  return {
    cancelled: false,
    values: {
      prefixHome,
      target,
      humanName,
      link,
      skipWebBuild,
      claimUnassigned,
      recoverStale,
      workflow,
      continueFlag,
      supervisor,
      scheduler,
    },
  };
}
