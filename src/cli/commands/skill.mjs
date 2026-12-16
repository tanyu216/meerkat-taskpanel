/**
 * `skill list|record|verify|refresh|forget` — the foreign-skill origin ledger
 * (TP-0589 · BM-15).
 *
 * A foreign skill is a snapshot of some upstream tree; the ledger records
 * `origin{type,url}` + the content hash at record time so three questions have
 * answers: did upstream move (`upstream_update`), did a hand edit fork the
 * copy (`local_fork`), and is the source still alive (`source_dead`).
 *
 * Every verb is **local by construction** (`local: true`): no board, no token,
 * no identity. The ledger is host-local state at the config root
 * (`skills.json`, beside `roles.json`), `taskctl` is its single writer, and
 * the board never learns skills — the same rule the role catalog follows.
 *
 * The trust posture is minimal: no signing, no review, no registry. Refresh
 * refuses before any request when the record no longer describes the local
 * copy (a hand edit included) — an intentional fork is adopted by re-recording,
 * never overwritten. A skill whose origin this ledger records is someone else's
 * content: `verify` and `refresh` resolve it only when a human or agent runs
 * this command, never as a loop step.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { renameSyncWithRetry, rmSyncWithRetry } from "../../foundation/fs-atomic.mjs";
import { skillFingerprint } from "../../foundation/roles.mjs";
import {
  SKILL_ORIGIN_WRITE_SCHEMA,
  applySkillOriginWrite,
  applySkillRefresh,
  normalizeSkillOriginWrite,
  planSkillRefresh,
  verifySkillEntry,
} from "../../foundation/skill-origin.mjs";
import {
  defaultSkillOriginPath,
  readSkillOriginLedger,
  writeSkillOriginLedger,
} from "../../foundation/skill-origin-file.mjs";
import { resolveSkillOrigin } from "../../foundation/skill-origin-resolve.mjs";
import { table } from "../output/human.mjs";

/** @param {string} message @param {string} [fix] */
function usageError(message, fix = "run `taskctl skill --help`") {
  return new DomainError(ERROR_CODE.CLI_USAGE, { message, hint: { fix } });
}

/** @param {string} message @param {Record<string, string>} [hint] */
function refused(message, hint) {
  return new DomainError(ERROR_CODE.VALIDATION_FAILED, { message, hint });
}

/** @param {string} name */
function notFound(name) {
  return new DomainError(ERROR_CODE.NOT_FOUND, {
    message: `skill ${JSON.stringify(name)} is not recorded`,
    hint: { fix: "`taskctl skill list` names the recorded skills; `skill record <dir>` adds one" },
  });
}

/** The one ledger path every verb uses. */
function ledgerFile(ctx) {
  return defaultSkillOriginPath(ctx.env ?? {}, { cwd: ctx.cwd });
}

/**
 * Read the ledger; a malformed or broken file is a warning and reads as
 * absent — the next write heals it, the same rule the role catalog follows.
 *
 * @returns {{ledger: object|null, file: string, warning: string|null}}
 */
function readLedger(ctx) {
  const file = ledgerFile(ctx);
  const read = readSkillOriginLedger(file);
  if (read.ok) return { ledger: read.ledger, file, warning: read.present ? null : null };
  return { ledger: null, file, warning: `${read.code}: ${read.message} — treated as absent` };
}

/** The skill dir carries its document? */
function hasSkillDocument(dir) {
  try {
    return statSync(join(dir, "SKILL.md")).isFile();
  } catch {
    return false;
  }
}

/** The local content hash, or `null` when the dir cannot be fingerprinted. */
function localHashOf(dir) {
  return skillFingerprint(dir);
}

/** A display hash: the leading 12 hex characters, or `—` for none. */
function shortHash(hash) {
  return typeof hash === "string" && hash.length >= 12 ? hash.slice(0, 12) : "—";
}

/** Persist one write; a failed write is the CLI's I/O error. */
function persist(ctx, ledger) {
  const written = writeSkillOriginLedger(ledgerFile(ctx), ledger);
  if (!written.ok) {
    throw new DomainError(ERROR_CODE.CLI_IO, { message: written.message, hint: { fix: "check the config root's permissions" } });
  }
  return written;
}

const REFRESH_REASON = Object.freeze({
  unknown_type: "the record names an origin type this taskctl does not speak",
  missing_url: "the record carries no origin url",
  missing_dir: "the skill dir no longer carries a SKILL.md",
  local_drift:
    "the local copy differs from the recorded hash — refresh would destroy a fork",
});

function runSkillList(ctx) {
  const { ledger, file, warning } = readLedger(ctx);
  const skills = ledger?.skills ?? [];
  const human = skills.length === 0
    ? `no recorded skills in ${file}${warning === null ? "" : `\n${warning}`}`
    : table(
        ["name", "origin", "hash", "recorded", "refreshed", "dir"],
        skills.map((skill) => [
          skill.name,
          `${skill.origin.type} ${skill.origin.url}`,
          shortHash(skill.hash),
          skill.recorded_at ?? "—",
          skill.refreshed_at ?? "—",
          skill.dir,
        ]),
      );
  return {
    data: { present: skills.length > 0, file, skills },
    human: warning !== null && skills.length > 0 ? `${human}\n${warning}` : human,
  };
}

function runSkillRecord(ctx) {
  const dir = resolve(ctx.args.dir ?? "");
  if (!hasSkillDocument(dir)) {
    throw refused(`skill record: ${dir} does not carry a SKILL.md`, {
      fix: "pass the skill directory (the one whose name the runtime discovers)",
    });
  }
  const hash = skillFingerprint(dir);
  if (hash === null) {
    throw refused(`skill record: ${dir} carries no readable content`, {});
  }
  const type = ctx.flags.type ?? "git";
  const payload = normalizeSkillOriginWrite({
    schema: SKILL_ORIGIN_WRITE_SCHEMA,
    records: [{
      name: basename(dir),
      dir,
      origin: { type, url: ctx.flags.origin, path: ctx.flags.path ?? null, ref: ctx.flags.ref ?? null },
      hash,
    }],
    forget: [],
    updated_by: ctx.flags.updatedBy ?? "",
  });
  if (!payload.ok) {
    throw refused(`skill record: ${payload.message}`, { fix: "check --type, --origin, --path and --ref" });
  }
  const { ledger: prior, file, warning } = readLedger(ctx);
  const { ledger } = applySkillOriginWrite({
    ledger: prior,
    records: payload.payload.records,
    now: new Date(),
    updatedBy: payload.payload.updated_by,
  });
  persist(ctx, ledger);
  const skill = ledger.skills.find((entry) => entry.name === payload.payload.records[0].name);
  const lines = [
    `recorded ${skill.name} (${shortHash(skill.hash)}) → ${file}`,
    "re-record after an intentional edit adopts the current content as the baseline",
  ];
  if (warning !== null) lines.push(warning);
  return { data: { skill, file }, human: lines.join("\n") };
}

function runSkillVerify(ctx) {
  const { ledger, file, warning } = readLedger(ctx);
  const wanted = ctx.args.name;
  const entries = ledger?.skills ?? [];
  if (wanted !== undefined && !entries.some((entry) => entry.name === wanted)) throw notFound(wanted);

  // The resolver hands back a temp root the caller owns; verify only needs
  // the hash, so every root it collects is removed when the rows are done.
  const roots = [];
  const rows = (wanted === undefined ? entries : entries.filter((entry) => entry.name === wanted)).map(
    (entry) => {
      const hasDoc = hasSkillDocument(entry.dir);
      return verifySkillEntry(entry, {
        skillDir: entry.dir,
        hasSkillDocument: hasDoc,
        localHash: hasDoc ? localHashOf(entry.dir) : null,
        resolveOrigin: (origin) => {
          const resolved = resolveSkillOrigin(origin);
          if (resolved.ok !== true) return resolved;
          roots.push(resolved.root);
          return { ok: true, hash: resolved.hash };
        },
      });
    },
  );
  for (const root of roots) {
    try {
      rmSyncWithRetry(root);
    } catch {
      /* temp clone cleanup is best-effort */
    }
  }

  const human = rows.length === 0
    ? `no recorded skills in ${file}`
    : table(
        ["name", "state", "recorded", "local", "upstream"],
        rows.map((row) => [row.name, row.state, shortHash(row.recorded), shortHash(row.local), shortHash(row.upstream)]),
      );
  return {
    data: { file, skills: rows },
    human: warning !== null ? `${human}\n${warning}` : human,
  };
}

function runSkillRefresh(ctx) {
  const name = ctx.args.name;
  const { ledger: prior, file, warning } = readLedger(ctx);
  const entry = (prior?.skills ?? []).find((skill) => skill.name === name);
  if (entry === undefined) throw notFound(name);

  // 1 — the pre-network guard: a record that no longer describes its local
  // copy refuses here, before any request, the fork protected.
  const hasDoc = hasSkillDocument(entry.dir);
  const localHash = hasDoc ? localHashOf(entry.dir) : null;
  const guard = planSkillRefresh(entry, { localHash, hasSkillDocument: hasDoc });
  if (guard.ok !== true) {
    throw refused(`skill refresh: ${REFRESH_REASON[guard.reason] ?? guard.reason} (${guard.reason})`, {
      fix:
        guard.reason === "local_drift"
          ? "if the edit was intentional, re-record it: `taskctl skill record <dir> --origin <url>`"
          : "check `taskctl skill list` for what the record names",
    });
  }

  // 2 — resolve upstream; a dead source refuses with what git said.
  const resolved = resolveSkillOrigin(entry.origin);
  if (resolved.ok !== true) {
    throw refused(`skill refresh: the origin did not resolve (${resolved.reason})`, {
      fix: "`taskctl skill verify` shows the state; a dead source is a record to forget or re-point",
    });
  }

  // 3 — swap the content, never the identity: stage beside the skill dir,
  // then replace in one rename, so a failed copy leaves the old tree whole.
  const stamp = new Date();
  const staging = `${entry.dir}.refresh-${process.pid}`;
  try {
    rmSyncWithRetry(staging);
    cpSync(resolved.dir, staging, { recursive: true });
    rmSyncWithRetry(join(staging, ".git"));
    rmSyncWithRetry(entry.dir);
    renameSyncWithRetry(staging, entry.dir);
  } catch (err) {
    try {
      rmSyncWithRetry(staging);
    } catch {
      /* best-effort cleanup */
    }
    throw new DomainError(ERROR_CODE.CLI_IO, {
      message: `skill refresh: cannot replace ${entry.dir} (${err?.code ?? err?.message ?? "unknown error"})`,
      hint: { fix: "check the skill dir's permissions" },
    });
  } finally {
    try {
      rmSyncWithRetry(resolved.root);
    } catch {
      /* best-effort cleanup */
    }
  }

  const ledger = applySkillRefresh({ ledger: prior, name: entry.name, hash: resolved.hash, now: stamp });
  persist(ctx, ledger);
  const updated = ledger.skills.find((skill) => skill.name === name);
  return {
    data: { skill: updated, file },
    human: `refreshed ${name} (${shortHash(resolved.hash)}) from ${entry.origin.url} → ${file}`,
  };
}

function runSkillForget(ctx) {
  const name = ctx.args.name;
  const { ledger: prior, file, warning } = readLedger(ctx);
  if (prior === null || !prior.skills.some((skill) => skill.name === name)) throw notFound(name);
  const { ledger, unknown } = applySkillOriginWrite({
    ledger: prior,
    records: [],
    forget: [name],
    now: new Date(),
    updatedBy: ctx.flags.updatedBy ?? "",
  });
  if (unknown.length > 0) throw notFound(unknown[0]);
  persist(ctx, ledger);
  return { data: { file }, human: warning !== null ? `forgot ${name}\n${warning}` : `forgot ${name}` };
}

export const COMMANDS = [
  {
    name: "list",
    local: true,
    summary: "List the recorded foreign skills and their origins.",
    usage: "skill list [--json]",
    flags: [],
    run: runSkillList,
  },
  {
    name: "record",
    local: true,
    summary: "Record (or re-record) a foreign skill's origin and content hash.",
    usage: "skill record <dir> --origin <url> [--type git] [--path <sub>] [--ref <ref>] [--updated-by <name>]",
    positionals: [{ name: "dir", summary: "The installed skill directory (its basename is the skill's name)." }],
    flags: [
      { flag: "origin", key: "origin", as: "string", value: "<url>", required: true, summary: "The upstream origin url (for type git: a repository url)." },
      { flag: "type", key: "type", as: "string", value: "<type>", summary: "The origin type (default git)." },
      { flag: "path", key: "path", as: "string", value: "<sub>", summary: "The skill's subpath inside the source." },
      { flag: "ref", key: "ref", as: "string", value: "<ref>", summary: "The branch or tag to resolve (default: the source default)." },
      { flag: "updated-by", key: "updatedBy", as: "string", value: "<name>", summary: "Who recorded it (default: unset)." },
    ],
    run: runSkillRecord,
  },
  {
    name: "verify",
    local: true,
    summary: "Verify recorded skills against their origins: current / upstream_update / local_fork / source_dead / missing.",
    usage: "skill verify [<name>] [--json]",
    positionals: [{ name: "name", summary: "One recorded skill; omit to verify every record.", required: false }],
    flags: [],
    run: runSkillVerify,
  },
  {
    name: "refresh",
    local: true,
    summary: "Refresh a recorded skill from its origin — refused on local drift, before any request.",
    usage: "skill refresh <name>",
    positionals: [{ name: "name", summary: "The recorded skill to refresh." }],
    flags: [],
    run: runSkillRefresh,
  },
  {
    name: "forget",
    local: true,
    summary: "Forget a recorded skill (the entry only — the dir stays).",
    usage: "skill forget <name>",
    positionals: [{ name: "name", summary: "The recorded skill to forget." }],
    flags: [],
    run: runSkillForget,
  },
];
