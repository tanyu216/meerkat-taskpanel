#!/usr/bin/env node
/**
 * Agent-bundle file writer used by the per-agent-kind installers.
 *
 * The installers are thin bash orchestrators; everything that is fiddly to do in
 * `sh` — JSON merging, idempotent template rendering, delimited-block upserts —
 * lives here as three small subcommands. Node >= 22 is guaranteed by the
 * installer's own runtime check (`require_node`), so the whole file uses only
 * Node builtins.
 *
 * Subcommands:
 *
 *   emit           render a `{{TOKEN}}` template into a file, idempotently
 *   snippet        append (or replace) a delimited block inside an existing file
 *   merge-settings merge Claude's `~/.claude/settings.json` (env + SessionStart)
 *
 * Every subcommand is **idempotent**: re-running with the same inputs leaves the
 * destination byte-identical and reports `unchanged`. A file that already exists
 * with *different* content is left alone unless `--force` is passed — the same
 * "merge, never clobber" contract the installers enforce for the skill copy.
 *
 * Run with: node scripts/install/lib/apply.mjs <subcommand> ...
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `Usage: node scripts/install/lib/apply.mjs <subcommand> [options]

  emit <template> <dest> [--force] [--exec]
      Render a {{TOKEN}} template and write it to <dest>. Tokens are filled from
      the TP_* environment ({{AGENT}} <- TP_AGENT, {{REPO}} <- TP_REPO, …).

  snippet <file> <template> --marker <name> [--force]
      Append a <!-- name:begin -->…<!-- name:end --> block (rendered from the
      template) to <file>; replace it when --force is given.

  merge-settings <file> --agent <name> --hook <cmd> [--force]
      Merge env.TASKCTL_AGENT and a SessionStart hook into Claude settings.json,
      preserving every other key and hook.

All subcommands are idempotent and exit 0 on success (including "unchanged").
`;

// ---------------------------------------------------------------------------
// Rendering — replace every {{TOKEN}} with vars[TOKEN]
// ---------------------------------------------------------------------------

/**
 * @param {string} template
 * @param {Record<string, string>} vars
 * @returns {string}
 */
export function render(template, vars) {
  return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (whole, name) => {
    const value = vars[name];
    if (value === undefined) {
      throw new Error(`unknown template token {{${name}}}`);
    }
    return value;
  });
}

/** Collect TP_* environment variables into a vars map, keyed by token name. */
function tpVars(env = process.env) {
  const vars = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("TP_") && key.length > 3) vars[key.slice(3)] = value ?? "";
  }
  return vars;
}

// ---------------------------------------------------------------------------
// Idempotent file write
// ---------------------------------------------------------------------------

/**
 * Write `content` to `path` under the merge-never-clobber contract.
 *
 * @param {string} path
 * @param {string} content
 * @param {{force?: boolean, executable?: boolean}} [opts]
 * @returns {{status: "written"|"unchanged"|"skipped", detail: string}}
 */
export function writeFileIdempotent(path, content, opts = {}) {
  const { force = false, executable = false } = opts;
  const next = content.endsWith("\n") ? content : `${content}\n`;

  if (existsSync(path)) {
    const current = readFileSync(path, "utf8");
    if (current === next) {
      return { status: "unchanged", detail: `unchanged ${path}` };
    }
    if (!force) {
      return { status: "skipped", detail: `exists (differs); left unchanged — use --force to overwrite: ${path}` };
    }
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
  if (executable && process.platform !== "win32") chmodSync(path, 0o755);
  return { status: "written", detail: `wrote ${path}` };
}

// ---------------------------------------------------------------------------
// emit
// ---------------------------------------------------------------------------

/** @param {string[]} argv */
export function cmdEmit(argv, env = process.env) {
  const opts = parseFlags(argv, {
    boolean: new Set(["force", "exec"]),
    positionals: ["template", "dest"],
  });

  const template = readFileSync(opts.template, "utf8");
  const content = render(template, tpVars(env));
  return writeFileIdempotent(opts.dest, content, {
    force: opts.force,
    executable: opts.exec,
  });
}

// ---------------------------------------------------------------------------
// snippet — a delimited block inside an existing (or new) file
// ---------------------------------------------------------------------------

/** @param {string[]} argv */
export function cmdSnippet(argv, env = process.env) {
  const opts = parseFlags(argv, {
    boolean: new Set(["force"]),
    valueFlags: new Set(["marker"]),
    positionals: ["file", "template"],
  });
  const marker = opts.marker;
  if (typeof marker !== "string" || marker === "") {
    throw new Error("snippet: --marker <name> is required");
  }

  const begin = `<!-- ${marker}:begin -->`;
  const end = `<!-- ${marker}:end -->`;

  const template = readFileSync(opts.template, "utf8");
  const body = render(template, tpVars(env)).replace(/\n$/, "");
  const block = `${begin}\n${body}\n${end}\n`;

  const current = existsSync(opts.file) ? readFileSync(opts.file, "utf8") : "";

  let next;
  if (!current.includes(begin)) {
    // Append as its own block, keeping whatever was there untouched.
    const separator = current === "" || current.endsWith("\n") ? "" : "\n";
    next = `${current}${separator}${block}`;
  } else if (opts.force) {
    const start = current.indexOf(begin);
    const endIndex = current.indexOf(end);
    const cut = endIndex === -1 ? current.length : endIndex + end.length;
    const tail = current.slice(cut).replace(/^\n+/, "");
    // `block` already ends in `\n`, so no extra `\n` before `tail` — an added one
    // would leave a blank line after the block on every forced re-render.
    next = `${current.slice(0, start).replace(/\n+$/, "\n")}${block}${tail}`;
  } else {
    return { status: "unchanged", detail: `block already present: ${opts.file}` };
  }

  return writeFileIdempotent(opts.file, next, { force: true });
}

// ---------------------------------------------------------------------------
// merge-settings — Claude ~/.claude/settings.json
// ---------------------------------------------------------------------------

/**
 * Merge the two managed keys into a Claude settings document.
 *
 * `env.TASKCTL_AGENT` is set (without --force, only when absent). A SessionStart
 * hook entry running `hookCommand` is appended unless an identical one exists;
 * with --force any entry already pointing at `hookCommand` is replaced.
 *
 * Every other key — including unrelated hooks — is preserved untouched.
 *
 * @param {object} data existing settings (parsed) or `{}`
 * @param {{agent: string, kind?: string, human?: string, hookCommand: string, force?: boolean}} [opts]
 * @returns {{data: object, changed: boolean}}
 */
export function mergeSettings(data, opts) {
  const { agent, kind, human, hookCommand, force = false } = opts;
  const out = structuredClone(data);
  let changed = false;

  // The three identity keys, each with a job:
  //
  //   TASKCTL_AGENT        which agent a write belongs to
  //   TASKCTL_ACTOR_KIND   *what* it is — `claude` here. Without it the session's
  //                        writes are attributed to nobody the board can place,
  //                        and the default it falls back to is `human`; a human's
  //                        `decision` is the one kind the board acts on (it goes
  //                        on the record, resumes an `awaiting` card, and counts
  //                        as the leader acting for the patrol). So a settings
  //                        file that names an agent but not its kind records
  //                        every one of that agent's writes as a person's.
  //   TASKCTL_HUMAN        the person `--as-human` signs as, so an agent recording
  //                        something the user said can put the right name on it
  //
  // Added when missing; `--force` overwrites. A key with no value is skipped
  // rather than written empty — an empty kind is worse than none, and the board
  // refuses one outright.
  const envIsObject = out.env === null || out.env === undefined || (typeof out.env === "object" && !Array.isArray(out.env));
  if (envIsObject) {
    const env = out.env && typeof out.env === "object" ? out.env : {};
    for (const [key, value] of Object.entries({
      TASKCTL_AGENT: agent,
      TASKCTL_ACTOR_KIND: kind,
      TASKCTL_HUMAN: human,
    })) {
      if (typeof value !== "string" || value === "") continue;
      if (force || env[key] === undefined) {
        if (env[key] !== value) {
          env[key] = value;
          changed = true;
        }
      }
    }
    if (Object.keys(env).length > 0) out.env = env;
  } else {
    // A malformed `env` (array/string/…) is left alone rather than clobbered.
    warn(`merge-settings: env has an unexpected shape; left untouched`);
  }

  // hooks.SessionStart — append our entry if absent; --force replaces ours.
  const hooksIsObject = out.hooks === null || out.hooks === undefined || (typeof out.hooks === "object" && !Array.isArray(out.hooks));
  if (hooksIsObject) {
    const hooks = out.hooks && typeof out.hooks === "object" ? out.hooks : {};

    const isManagedSessionStart = (cmd) =>
      typeof cmd === "string" &&
      (cmd === hookCommand ||
        (hookCommand.includes("meerkat-taskpanel-session-start.") &&
          /meerkat-taskpanel-session-start\.(?:sh|mjs)(?:["'])?$/.test(cmd)));

    const ours = (entry) =>
      Array.isArray(entry?.hooks) && entry.hooks.some((h) => h?.type === "command" && isManagedSessionStart(h?.command));

    const sessionStart = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : null;
    if (sessionStart === null && hooks.SessionStart !== undefined) {
      warn("merge-settings: hooks.SessionStart has an unexpected shape; left untouched");
    } else {
      const list = sessionStart ?? [];
      const has = list.some(ours);
      if (force) {
        const kept = list.filter((entry) => !ours(entry));
        kept.push({ matcher: "*", hooks: [{ type: "command", command: hookCommand }] });
        hooks.SessionStart = kept;
        changed = true;
      } else if (!has) {
        list.push({ matcher: "*", hooks: [{ type: "command", command: hookCommand }] });
        hooks.SessionStart = list;
        changed = true;
      }
      if (Object.keys(hooks).length > 0) out.hooks = hooks;
    }
  } else {
    warn("merge-settings: hooks has an unexpected shape; left untouched");
  }

  return { data: out, changed };
}

/** @param {string[]} argv */
export function cmdMergeSettings(argv) {
  const opts = parseFlags(argv, {
    boolean: new Set(["force"]),
    valueFlags: new Set(["agent", "kind", "human", "hook"]),
    positionals: ["file"],
  });
  if (typeof opts.agent !== "string" || opts.agent === "") {
    throw new Error("merge-settings: --agent <name> is required");
  }
  if (typeof opts.hook !== "string" || opts.hook === "") {
    throw new Error("merge-settings: --hook <cmd> is required");
  }
  // Required, not defaulted: a settings file that names an agent but not what it
  // is would leave every write in that session reading as a human's.
  if (typeof opts.kind !== "string" || opts.kind === "") {
    throw new Error("merge-settings: --kind <name> is required (the actor kind)");
  }

  let data = {};
  if (existsSync(opts.file)) {
    const raw = readFileSync(opts.file, "utf8");
    if (raw.trim() !== "") {
      try {
        data = JSON.parse(raw);
      } catch (err) {
        throw new Error(`merge-settings: ${opts.file} is not valid JSON; refusing to overwrite it (${err.message})`);
      }
    }
  }

  const { data: merged, changed } = mergeSettings(data, {
    agent: opts.agent,
    kind: opts.kind,
    human: opts.human,
    hookCommand: opts.hook,
    force: opts.force,
  });

  if (!changed) return { status: "unchanged", detail: `unchanged ${opts.file}` };

  const next = `${JSON.stringify(merged, null, 2)}\n`;
  return writeFileIdempotent(opts.file, next, { force: true });
}

// ---------------------------------------------------------------------------
// Argument parsing + dispatch
// ---------------------------------------------------------------------------

/**
 * @param {string[]} argv
 * @param {{boolean?: Set<string>, valueFlags?: Set<string>, positionals?: string[]}} [spec]
 */
function parseFlags(argv, spec = {}) {
  const boolean = spec.boolean ?? new Set();
  const valueFlags = spec.valueFlags ?? new Set();
  const positionals = spec.positionals ?? [];
  const out = { force: false, exec: false, positional: [] };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--force") out.force = true;
    else if (arg === "--exec") out.exec = true;
    else if (boolean.has(arg.slice(2)) && arg.startsWith("--")) out[arg.slice(2)] = true;
    else if (valueFlags.has(arg.slice(2)) && arg.startsWith("--")) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      out[arg.slice(2)] = value;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option ${arg}`);
    } else {
      out.positional.push(arg);
    }
  }

  for (let i = 0; i < positionals.length; i++) {
    out[positionals[i]] = out.positional[i];
  }
  return out;
}

/** Warn to stderr (used for "left untouched" notices, never fatal). */
function warn(message) {
  process.stderr.write(`${message}\n`);
}

function main() {
  const [subcommand, ...argv] = process.argv.slice(2);

  let result;
  try {
    switch (subcommand) {
      case "emit":
        result = cmdEmit(argv);
        break;
      case "snippet":
        result = cmdSnippet(argv);
        break;
      case "merge-settings":
        result = cmdMergeSettings(argv);
        break;
      case undefined:
      case "-h":
      case "--help":
        process.stdout.write(USAGE);
        return 0;
      default:
        throw new Error(`unknown subcommand: ${subcommand}`);
    }
  } catch (err) {
    process.stderr.write(`apply: ${err.message}\n`);
    return 1;
  }

  if (result.status === "skipped") {
    // Not an error: the merge-never-clobber contract, reported clearly.
    process.stdout.write(`${result.detail}\n`);
  } else {
    process.stdout.write(`${result.detail}\n`);
  }
  return 0;
}

/**
 * Canonical (symlink-free) form of a path, for the self-dispatch guard below.
 *
 * Both sides of the comparison must be in the *same* form. `argv[1]` is the path as
 * invoked and may still carry symlinks — `script_dir()` in `_common.sh` prints the
 * logical path (`cd … && pwd`), and on macOS `/tmp` is itself a symlink to
 * `/private/tmp` — while Node reports `import.meta.url` for the already-resolved
 * module. Comparing one form against the other made the guard silently false whenever
 * this file was reached through a symlink: `main()` never ran, so every subcommand
 * became a no-op that still exited 0 and printed nothing (T-20261012-175712).
 *
 * `realpathSync` resolves relative paths against the cwd, exactly like `resolve`, so
 * the relative-invocation case is unaffected. A path that cannot be resolved (it does
 * not exist) falls back to `resolve` — that can only make the guard under-fire, never
 * fire for a different file.
 *
 * @param {string} path
 * @returns {string}
 */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// Only run when executed directly, so tests can import the functions above.
if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  process.exit(main());
}

export { main as run };
