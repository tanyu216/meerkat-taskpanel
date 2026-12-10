/**
 * `role list|sync|record|migrate` — the local role catalog and role placement.
 *
 * The supervisor publishes the roles it discovered through `role sync`; humans
 * and the `meerkat-cli` skill read them with `role list`. `role record` and
 * `role migrate` are meerkat-setup's writers: they persist the approved
 * placement and move one role between platforms. Every verb is **local by
 * construction** (`local: true`): no board, no token, no identity. The board
 * never learns roles — this file is host-local state, and the supervisor speaks
 * it through `taskctl` like every other board decision.
 *
 * The catalog is a **projection**: `installed_on` is the disk discovery and the
 * only routing input. `recorded_on` and `record.orphans` are the maintained
 * record; they are reconciled with disk, never a second routing source.
 *
 * `sync` is a full replacement of the discovered set, but it preserves the
 * record: the supervisor's poll must not erase what meerkat-setup recorded. An
 * unchanged sync leaves `updated_at` alone; a malformed or missing file is
 * rebuilt from the new discovery, which is how a hand-broken projection heals.
 */

import { homedir } from "node:os";

import { LOOP_ACTOR_KINDS, loopActorKindPipe } from "../../foundation/actor-kinds.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import {
  applyRoleRecord,
  buildRoleCatalog,
  catalogRecordReport,
  mergeDiscoveredCatalog,
  normalizeRoleCatalog,
  normalizeRoleRecordPayload,
  projectRole,
  roleRecordDrift,
  sameCatalog,
} from "../../foundation/role-catalog.mjs";
import {
  defaultRoleCatalogPath,
  readRoleCatalog,
  writeRoleCatalog,
} from "../../foundation/role-catalog-file.mjs";
import { migrateRole } from "../../foundation/role-migrate.mjs";
import { loadRoles } from "../../foundation/roles.mjs";
import { readTextSource } from "./text-source.mjs";
import { table } from "../output/human.mjs";

/** The kinds a role can live on, in the supervisor's fixed order. */
const LOOP_KINDS = LOOP_ACTOR_KINDS;

/** @param {string} message @param {string} [fix] */
function usageError(message, fix = "run `taskctl role --help`") {
  return new DomainError(ERROR_CODE.CLI_USAGE, { message, hint: { fix } });
}

/** @param {string} message */
function ioError(message) {
  return new DomainError(ERROR_CODE.CLI_IO, {
    message,
    hint: { fix: "check the path, or pipe a catalog with `--file -`" },
  });
}

/** The one catalog path every action uses. */
function catalogFile(ctx) {
  return defaultRoleCatalogPath(ctx.env ?? {}, { cwd: ctx.cwd });
}

/**
 * A read failure is reported as a warning and treated as absent: `list` still
 * answers ("nothing published"), and the next `sync` repairs the file. A malformed
 * projection must never be half-read into an assignee range.
 *
 * @param {ReturnType<typeof readRoleCatalog>} read
 * @returns {string[]}
 */
function readWarnings(read) {
  return read.ok ? [] : [`${read.code}: ${read.message}`];
}

/** The target home a local role operation reads and writes. */
export function homeOf(ctx) {
  if (typeof ctx.flags?.home === "string" && ctx.flags.home.trim() !== "") {
    return ctx.flags.home.trim();
  }
  const envHome = ctx.env?.HOME?.trim() || ctx.env?.USERPROFILE?.trim();
  return envHome || homedir();
}

/** The current disk discovery, in the shape `applyRoleRecord` expects. */
function diskRolesAt(home) {
  const loaded = loadRoles({ home, primaryKind: LOOP_KINDS[0], kindOrder: LOOP_KINDS });
  return {
    loaded,
    diskRoles: new Map(loaded.roles.map((role) => [role.id, projectRole(role)])),
  };
}

/**
 * A catalog built from disk, for the first record before any supervisor sync.
 * Its publish stamp stays null: this writer records placement, it does not
 * claim to have published a discovery.
 */
function diskCatalog(loaded) {
  return { ...buildRoleCatalog({ roleSet: loaded }), updated_at: null };
}

/** The record projection `list`/`record` expose, without the duplicated role list. */
function recordData(catalog) {
  const report = catalogRecordReport(catalog);
  return {
    recorded: report.recorded,
    updated_at: report.updated_at,
    updated_by: report.updated_by,
    orphans: report.orphans,
  };
}

function runRoleList(ctx) {
  const file = catalogFile(ctx);
  const read = readRoleCatalog(file);
  const warnings = readWarnings(read);
  const catalog = read.ok && read.present ? read.catalog : null;
  const roles = (catalog?.roles ?? []).map((role) => ({
    ...role,
    drift: roleRecordDrift(role),
  }));
  const source = catalog?.source ?? null;
  const updatedAt = catalog?.updated_at ?? null;
  const record = catalog === null ? null : recordData(catalog);

  const human = roles.length === 0
    ? [`no roles in ${file}`, ...warnings].join("\n")
    : [
        `role catalog: ${file}${source === null ? "" : ` (source: ${source}${updatedAt === null ? "" : `, updated: ${updatedAt}`})`}`,
        table(
          ["agent", "id", "title", "lanes", "installed_on", "recorded_on", "drift"],
          roles.map((role) => [
            role.agent,
            role.id,
            role.title === "" ? "-" : role.title,
            role.lanes.length === 0 ? "-" : role.lanes.join(","),
            role.installed_on.length === 0 ? "-" : role.installed_on.join(","),
            role.recorded_on.length === 0 ? "-" : role.recorded_on.join(","),
            role.drift.state,
          ]),
        ),
        ...(record !== null && record.orphans.length > 0
          ? [`orphans (recorded, not installed): ${record.orphans.map((orphan) => `${orphan.id} (${orphan.recorded_on.join(",")})`).join(", ")}`]
          : []),
        ...warnings,
      ].join("\n");

  return {
    data: {
      file,
      present: read.ok ? read.present : true,
      source,
      updated_at: updatedAt,
      record,
      roles,
    },
    ...(warnings.length > 0 ? { warnings } : {}),
    human,
  };
}

async function runRoleSync(ctx) {
  const target = ctx.flags.file;
  if (typeof target !== "string" || target.trim() === "") {
    throw usageError(
      "`role sync` needs --file <path|->",
      "pipe the discovered set: `taskctl role sync --file -`",
    );
  }

  let text;
  try {
    text = await readTextSource(ctx, target.trim());
  } catch (err) {
    throw ioError(`cannot read the role catalog payload (${err?.code ?? err?.message ?? "unknown error"})`);
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw ioError(`the role catalog payload is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }

  const normalized = normalizeRoleCatalog(raw);
  if (!normalized.ok) {
    throw usageError(`the role catalog payload is invalid: ${normalized.message}`);
  }

  // Read once, immediately before merging and writing: `role record` and
  // `role migrate` are the other writers, and the record they leave must survive
  // this poll. The sync time is the honest "last published" stamp.
  const file = catalogFile(ctx);
  const current = readRoleCatalog(file);
  const existing = current.ok && current.present ? current.catalog : null;
  const catalog = mergeDiscoveredCatalog({
    discovered: normalized.catalog,
    existing,
    now: new Date(),
  });

  if (existing !== null && sameCatalog(existing, catalog)) {
    return {
      data: {
        file,
        changed: false,
        roles: catalog.roles.length,
        source: catalog.source,
        primary_kind: catalog.primary_kind,
        updated_at: existing.updated_at,
        record: recordData(catalog),
      },
      human: `synced ${catalog.roles.length} role(s) (unchanged) — ${file}`,
    };
  }

  const written = writeRoleCatalog(file, catalog);
  if (!written.ok) {
    throw new DomainError(ERROR_CODE.CLI_IO, {
      message: written.message,
      hint: { fix: "point MEERKAT_TASKPANEL_CONFIG_DIR at a writable directory, or fix the file's permissions" },
    });
  }

  return {
    data: {
      file,
      changed: true,
      roles: catalog.roles.length,
      source: catalog.source,
      primary_kind: catalog.primary_kind,
      updated_at: catalog.updated_at,
      record: recordData(catalog),
    },
    human: `synced ${catalog.roles.length} role(s) (changed) — ${file}`,
  };
}

async function runRoleRecord(ctx) {
  const target = ctx.flags.file;
  if (typeof target !== "string" || target.trim() === "") {
    throw usageError(
      "`role record` needs --file <path|->",
      "pipe a placement payload: `detect.mjs --role-record-payload | taskctl role record --file -`",
    );
  }

  let text;
  try {
    text = await readTextSource(ctx, target.trim());
  } catch (err) {
    throw ioError(`cannot read the role record payload (${err?.code ?? err?.message ?? "unknown error"})`);
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw ioError(`the role record payload is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }

  const normalized = normalizeRoleRecordPayload(raw);
  if (!normalized.ok) {
    throw usageError(`the role record payload is invalid: ${normalized.message}`);
  }

  const home = homeOf(ctx);
  const { loaded, diskRoles } = diskRolesAt(home);
  const file = catalogFile(ctx);
  const current = readRoleCatalog(file);
  const warnings = readWarnings(current);
  // A missing or malformed catalog is rebuilt from disk, never half-applied.
  const existing = current.ok && current.present ? current.catalog : diskCatalog(loaded);

  const updatedBy = typeof ctx.flags.updatedBy === "string" && ctx.flags.updatedBy.trim() !== ""
    ? ctx.flags.updatedBy.trim()
    : normalized.payload.updated_by !== ""
      ? normalized.payload.updated_by
      : "taskctl role record";

  const result = applyRoleRecord({
    catalog: existing,
    entries: normalized.payload.roles,
    forget: normalized.payload.forget,
    diskRoles,
    updatedBy,
  });
  if (result.unknown.length > 0) {
    throw usageError(
      `unknown role(s): ${result.unknown.join(", ")}`,
      "name a role that is installed on this host or already in the catalog",
    );
  }

  const data = {
    file,
    changed: result.changed,
    record: recordData(result.catalog),
    roles: result.catalog.roles.map((role) => ({
      id: role.id,
      installed_on: role.installed_on,
      recorded_on: role.recorded_on,
      drift: roleRecordDrift(role),
    })),
  };

  if (ctx.flags.dryRun === true) {
    return {
      data: { ...data, dry_run: true },
      ...(warnings.length > 0 ? { warnings } : {}),
      human: `would record ${result.catalog.roles.length} role(s)${result.changed ? "" : " (unchanged)"} — ${file}`,
    };
  }
  if (!result.changed) {
    return {
      data,
      ...(warnings.length > 0 ? { warnings } : {}),
      human: `record unchanged — ${file}`,
    };
  }

  const written = writeRoleCatalog(file, result.catalog);
  if (!written.ok) {
    throw new DomainError(ERROR_CODE.CLI_IO, {
      message: written.message,
      hint: { fix: "point MEERKAT_TASKPANEL_CONFIG_DIR at a writable directory, or fix the file's permissions" },
    });
  }
  return {
    data,
    ...(warnings.length > 0 ? { warnings } : {}),
    human: `recorded ${result.catalog.roles.length} role(s) — ${file}`,
  };
}

async function runRoleMigrate(ctx) {
  const id = ctx.args.id;
  const to = ctx.flags.to;
  if (typeof to !== "string" || to.trim() === "") {
    throw usageError(
      `\`role migrate\` needs --to <${loopActorKindPipe()}>`,
      "name the target platform: `taskctl role migrate tester --from claude --to codex`",
    );
  }

  const home = homeOf(ctx);
  const report = migrateRole({
    home,
    id,
    to: to.trim(),
    from: typeof ctx.flags.from === "string" ? ctx.flags.from.trim() : null,
    dryRun: ctx.flags.dryRun === true,
    confirmRemove: ctx.flags.confirmRemove === true,
    force: ctx.flags.force === true,
  });
  if (!report.ok) {
    const fix = /target differs/.test(report.error)
      ? "pass --force to replace the differing target copy, or inspect it first"
      : "run `taskctl role list` to see the installed roles and kinds";
    const code = /unknown|--from|no kind carries|not installed on/.test(report.error)
      ? ERROR_CODE.CLI_USAGE
      : ERROR_CODE.CLI_IO;
    throw new DomainError(code, { message: report.error, hint: { fix } });
  }

  const followUp = `install.sh --target ${report.to}`;
  const record = { changed: false, error: null, recorded_on: null, file: null };
  if (ctx.flags.dryRun !== true) {
    // The move is the durable fact; a record write failure is a warning, not a
    // rolled-back move. The next setup Step 5 records the final placement.
    try {
      const { loaded, diskRoles } = diskRolesAt(home);
      const file = catalogFile(ctx);
      const current = readRoleCatalog(file);
      const existing = current.ok && current.present ? current.catalog : diskCatalog(loaded);
      const carriers = diskRoles.get(id)?.installed_on ?? [];
      const applied = applyRoleRecord({
        catalog: existing,
        entries: [{ id, recorded_on: carriers }],
        diskRoles,
        updatedBy: "taskctl role migrate",
      });
      record.file = file;
      record.recorded_on = carriers;
      if (applied.unknown.length > 0) {
        record.error = `the moved role is not discoverable at ${home}`;
      } else if (applied.changed) {
        const written = writeRoleCatalog(file, applied.catalog);
        record.error = written.ok ? null : written.message;
        record.changed = written.ok;
      }
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
    }
  }

  const human = [
    report.changed.length === 0
      ? `unchanged ${report.target}`
      : `${ctx.flags.dryRun === true ? "would copy" : "copied"} ${report.target}`,
    report.removed === null
      ? report.source === null ? null : `kept ${report.source}`
      : `removed ${report.removed}`,
    report.nativeRemoved === null ? null : `removed ${report.nativeRemoved}`,
    report.nativeKept === null ? null : `kept ${report.nativeKept}`,
    ...report.warnings,
    `next: ${followUp}`,
    record.error === null ? null : `record: ${record.error}`,
  ].filter((line) => line !== null).join("\n");

  return { data: { ...report, record, follow_up: followUp }, human };
}

export const COMMANDS = [
  {
    name: "list",
    summary: "List the roles the supervisor discovered (from the local roles.json).",
    usage: "role list",
    positionals: [],
    // Local by construction: the catalog is a host file, never board state.
    local: true,
    flags: [],
    run: runRoleList,
  },
  {
    name: "sync",
    summary: "Replace the local role catalog with a discovered role set (supervisor-only).",
    usage: "role sync --file <path|->",
    positionals: [],
    local: true,
    flags: [
      {
        flag: "file",
        key: "file",
        as: "string",
        value: "<path|->",
        summary: "The catalog payload; `-` reads stdin (the supervisor's form).",
      },
    ],
    run: runRoleSync,
  },
  {
    name: "record",
    summary: "Record the approved role placements without moving anything.",
    usage: "role record --file <path|-> [--home <dir>] [--updated-by <name>] [--dry-run]",
    positionals: [],
    local: true,
    flags: [
      {
        flag: "file",
        key: "file",
        as: "string",
        value: "<path|->",
        summary: "The `meerkat-role-record/1` payload; `-` reads stdin.",
      },
      {
        flag: "home",
        key: "home",
        as: "string",
        value: "<dir>",
        summary: "The agent home to discover (default: $HOME).",
      },
      {
        flag: "updated-by",
        key: "updatedBy",
        as: "string",
        value: "<name>",
        summary: "The writer recorded in roles.json (default: meerkat-setup).",
      },
      { flag: "dry-run", key: "dryRun", as: "boolean", summary: "Print the change and write nothing." },
    ],
    run: runRoleRecord,
  },
  {
    name: "migrate",
    summary: "Move one role skill to another agent platform and record the placement.",
    usage:
      "role migrate <id> --to <kind> [--from <kind>] [--home <dir>] [--force] [--confirm-remove] [--dry-run]",
    positionals: [{ name: "id", summary: "The role id to move (developer, tester, reviewer, worker, …)." }],
    local: true,
    flags: [
      {
        flag: "to",
        key: "to",
        as: "string",
        value: `<${loopActorKindPipe()}>`,
        summary: "The kind that should carry the role.",
        required: true,
      },
      {
        flag: "from",
        key: "from",
        as: "string",
        value: `<${loopActorKindPipe()}>`,
        summary: "The source kind; required when more than one kind carries the role.",
      },
      {
        flag: "home",
        key: "home",
        as: "string",
        value: "<dir>",
        summary: "The agent home to operate on (default: $HOME).",
      },
      {
        flag: "confirm-remove",
        key: "confirmRemove",
        as: "boolean",
        summary: "After the copy, delete the source skill and its generated native definition.",
      },
      { flag: "force", key: "force", as: "boolean", summary: "Replace a differing target copy." },
      { flag: "dry-run", key: "dryRun", as: "boolean", summary: "Print the plan and change nothing." },
    ],
    run: runRoleMigrate,
  },
];
