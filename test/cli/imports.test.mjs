/**
 * The layering rules, machine-enforced (V12).
 *
 * Two structural promises are only worth anything if they are checked rather
 * than documented:
 *
 *   1. `src/cli/**` is an **HTTP client** — it must not reach into
 *      `src/core/storage/**` and it must never open SQLite itself. Anything it
 *      needs from the board it asks for over HTTP. (This is what makes the
 *      service the single writer, F-A1.)
 *   2. `src/server/**` must not import `src/cli/**` — the dependency direction
 *      is `cli|server -> core -> shared`, never sideways.
 *   3. the one `src/core` module `src/cli` *does* read — the command-input
 *      declaration, whose two projections the CLI builds its flags and body
 *      from — is a storage-free leaf, checked transitively rather than by
 *      specifier (the barrel would satisfy a specifier check and still drag
 *      `node:sqlite` in).
 *
 * Every direction is asserted against the *source text*, so a violation is
 * caught even in a file nothing imports yet.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe, it } from "node:test";

import { importedSpecifiers, listModuleFiles, readSource } from "../helpers/source-scan.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Every module `src/cli` promises to ship. The transport seam
 * (`client/index|http|autostart`, `runtime`, `token`, `actor`, `errors`) is no
 * longer listed: it moved to `src/foundation/transport/**` (see
 * `test/foundation/transport-imports.test.mjs`). A missing module must fail, not
 * scan empty.
 */
const PLANNED_CLI = [
  "index.mjs",
  "usage.mjs",
  "argv.mjs",
  "output/index.mjs",
  "output/json.mjs",
  "output/human.mjs",
  "commands/index.mjs",
  "commands/board.mjs",
  "commands/project.mjs",
  "commands/issue.mjs",
  "commands/task-input.mjs",
  "commands/report.mjs",
  "commands/comment.mjs",
  "commands/relation.mjs",
  "commands/session.mjs",
  "commands/dict.mjs",
  "commands/labels.mjs",
  "commands/export.mjs",
  "commands/token.mjs",
  "commands/loop.mjs",
  "commands/role.mjs",
];

const PLANNED_SERVER = [
  "index.mjs",
  "main.mjs",
  "router.mjs",
  "auth.mjs",
  "cidr.mjs",
  "sse.mjs",
  "static.mjs",
  "routes/projects.mjs",
  "routes/tasks.mjs",
  "routes/activities.mjs",
  "routes/attachments.mjs",
  "routes/comments.mjs",
  "routes/relations.mjs",
  "routes/sessions.mjs",
  "routes/dictionary.mjs",
  "routes/labels.mjs",
  "routes/export.mjs",
  "routes/token.mjs",
];

function filesUnder(rel) {
  return listModuleFiles(join(ROOT, rel));
}

/**
 * Walk every module reachable from `entry` by static import, recording anything
 * `src/cli` must never reach. Relative specifiers are followed; a bare one is a
 * builtin or a package, and the builtin allow-list is the other test's business.
 */
function walkInto(entry, violations, seen = new Set()) {
  const file = existsSync(entry) ? entry : `${entry}.mjs`;
  if (seen.has(file) || !existsSync(file)) return;
  seen.add(file);
  for (const specifier of importedSpecifiers(readSource(file))) {
    if (/^node:sqlite$/.test(specifier) || /core\/storage/.test(specifier)) {
      violations.push(`${file.slice(ROOT.length + 1)} imports ${specifier}`);
    }
    if (specifier.startsWith(".")) walkInto(resolve(dirname(file), specifier), violations, seen);
  }
}

describe("cli/imports — the layering rules", () => {
  it("ships every planned CLI module (an empty scan must not pass)", () => {
    const missing = PLANNED_CLI.filter((rel) => !existsSync(join(ROOT, "src/cli", rel)));
    assert.deepEqual(missing, [], `missing CLI modules: ${missing.join(", ")}`);
  });

  it("ships every planned server module", () => {
    const missing = PLANNED_SERVER.filter((rel) => !existsSync(join(ROOT, "src/server", rel)));
    assert.deepEqual(missing, [], `missing server modules: ${missing.join(", ")}`);
  });

  it("src/cli never touches core/storage or node:sqlite", () => {
    const files = filesUnder("src/cli");
    assert.ok(files.length >= PLANNED_CLI.length, `expected ≥ ${PLANNED_CLI.length} CLI modules, found ${files.length}`);

    const violations = [];
    for (const file of files) {
      for (const specifier of importedSpecifiers(readSource(file))) {
        const rel = file.slice(ROOT.length + 1);
        if (/^node:sqlite$/.test(specifier) || /core\/storage/.test(specifier)) {
          violations.push(`${rel} imports ${specifier}`);
        }
        if (/^node:/.test(specifier) && !/^node:(util|path|url|os|fs|child_process|process|crypto|stream|net|http|https|timers)$/.test(specifier)) {
          violations.push(`${rel} imports the unexpected builtin ${specifier}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  it("src/server never imports src/cli", () => {
    const violations = [];
    for (const file of filesUnder("src/server")) {
      for (const specifier of importedSpecifiers(readSource(file))) {
        if (/(^|\/)cli\//.test(specifier)) violations.push(`${file.slice(ROOT.length + 1)} imports ${specifier}`);
      }
    }
    assert.deepEqual(violations, []);
  });

  it("src/cli does not import src/server statically — the server is spawned", () => {
    const violations = [];
    for (const file of filesUnder("src/cli")) {
      for (const specifier of importedSpecifiers(readSource(file))) {
        if (/(^|\/)server\//.test(specifier)) violations.push(`${file.slice(ROOT.length + 1)} imports ${specifier}`);
      }
    }
    assert.deepEqual(violations, []);
  });

  it("any src/core module src/cli reads is a storage-free leaf, transitively", () => {
    // `src/cli` reads exactly one `src/core` module — the command-input
    // declaration — and only because that module imports nothing beyond
    // `shared/` and `domain/`. The specifier rule above cannot see the danger it
    // guards against: importing the core *barrel* would pass it while dragging
    // `node:sqlite` into a process whose whole point is that it talks to the
    // board over HTTP. So the property is asserted over the whole reach, not the
    // one specifier.
    const violations = [];
    for (const file of filesUnder("src/cli")) {
      for (const specifier of importedSpecifiers(readSource(file))) {
        if (!/core\//.test(specifier)) continue;
        walkInto(resolve(dirname(file), specifier), violations);
      }
    }
    assert.deepEqual(violations, []);
  });

  it("the autostart module spawns the daemon entry, and only that", () => {
    const source = readSource(join(ROOT, "src/foundation/transport/autostart.mjs"));
    // `src/server/index.mjs` is the *library* (`createTaskd`); the program is
    // `main.mjs`. The CLI must spawn the program — spawning the library would
    // import and exit.
    assert.match(source, /"src",\s*"server",\s*"main\.mjs"/);
    assert.match(source, /detached:\s*true/);
    assert.equal(/(^|\/)server\/index\.mjs/.test(source), false, "the CLI must not spawn the library entry");
  });
});

/**
 * The orchestrator boundary: the loop is a *consumer* of the board's public
 * surface (`taskctl` / HTTP / the shared SDK), never a co-owner of its
 * implementation. `src/foundation/` is the SDK both sides may import; the board's
 * core, CLI and server are not.
 */
describe("cli/imports — the loop consumes the toolkit, it does not implement it", () => {
  /** A path normalized to POSIX repo-relative form so assertions stay cross-platform. */
  function repoRel(absPath) {
    return relative(ROOT, absPath).replace(/\\/g, "/");
  }

  /** A relative specifier resolved against the importing file, as a repo-relative path. */
  function specifierTarget(file, specifier) {
    if (!specifier.startsWith(".")) return null;
    const resolved = resolve(dirname(file), specifier);
    const rel = repoRel(resolved);
    return rel !== "" && !rel.startsWith("..") ? rel : resolved.replace(/\\/g, "/");
  }

  it("src/orchestrator never imports src/core, src/cli or src/server", () => {
    const files = listModuleFiles(join(ROOT, "src/orchestrator"));
    assert.ok(files.length >= 5, `expected the loop module set, found ${files.length}`);

    const violations = [];
    for (const file of files) {
      for (const specifier of importedSpecifiers(readSource(file))) {
        const target = specifierTarget(file, specifier);
        if (target === null) continue;
        if (/^src\/(core|cli|server)\//.test(target)) {
          violations.push(`${repoRel(file)} imports ${specifier}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  it("only the loop command reaches the orchestrator, and the orchestrator reaches no command", () => {
    // One seam in each direction: `src/cli/commands/loop.mjs` imports the
    // orchestrator; the orchestrator imports no `src/cli/**` at all.
    const callers = filesUnder("src/cli").filter((file) =>
      importedSpecifiers(readSource(file)).some(
        (specifier) => specifierTarget(file, specifier)?.startsWith("src/orchestrator/") === true,
      ),
    );
    assert.deepEqual(callers.map((file) => repoRel(file)), ["src/cli/commands/loop.mjs"]);
  });

  it("the board imports the SLA engine only through its one command, and never the loop's clocks", () => {
    // `scheduling.mjs` (the loop's clocks/wake) stays loop policy for every
    // board module. `sla-patrol.mjs` changed sides: the board *computes* the
    // SLA rows now (`GET /api/v1/sla`), so `src/core` and `src/server` may
    // import it — but `src/cli` is a thin HTTP client and must not, and one
    // core module is the single entry. Keeping the set explicit means a new
    // caller has to say so here.
    const boardFiles = [
      ...filesUnder("src/core"),
      ...filesUnder("src/cli"),
      ...filesUnder("src/server"),
    ];
    const violations = [];
    const slaImporters = [];
    for (const file of boardFiles) {
      const rel = repoRel(file);
      for (const specifier of importedSpecifiers(readSource(file))) {
        const target = specifierTarget(file, specifier);
        if (target === "src/foundation/scheduling.mjs") {
          violations.push(`${rel} imports ${specifier}`);
        }
        if (target === "src/foundation/sla-patrol.mjs") {
          slaImporters.push(rel);
          if (rel.startsWith("src/cli/")) violations.push(`${rel} imports ${specifier}`);
        }
      }
    }
    assert.deepEqual(violations, []);
    assert.deepEqual(slaImporters, ["src/core/commands/sla.mjs"]);
  });

  it("src/foundation imports nothing from src/core, src/cli or src/server", () => {
    // The SDK is the bottom of the tree. A shared module reaching upward would
    // make the loop (which vendors shared) carry a board dependency.
    const violations = [];
    for (const file of filesUnder("src/foundation")) {
      for (const specifier of importedSpecifiers(readSource(file))) {
        const target = specifierTarget(file, specifier);
        if (target !== null && /^src\/(core|cli|server)\//.test(target)) {
          violations.push(`${repoRel(file)} imports ${specifier}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  it("no shipped skill imports the board's implementation", () => {
    // An installed skill and the board's source tree are not co-located.
    // `skills/**` may only use Node builtins and relative links inside its own
    // tree. Reaching `src/core|cli|server` would resolve in a checkout and fail
    // on a host.
    const files = listModuleFiles(join(ROOT, "skills"));
    assert.ok(files.length >= 3, `expected the shipped skill modules, found ${files.length}`);

    const violations = [];
    for (const file of files) {
      for (const specifier of importedSpecifiers(readSource(file))) {
        const target = specifierTarget(file, specifier);
        if (target !== null && /^src\/(core|cli|server)\//.test(target)) {
          violations.push(`${repoRel(file)} imports ${specifier}`);
        }
      }
    }
    assert.deepEqual(violations, []);

    // The director and the chat console are part of the toolkit now, so their
    // skills carry docs only. A reintroduced `scripts/` or `src/` tree under
    // either would mean a second implementation shipped beside the real one.
    for (const skill of ["meerkat-director", "meerkat-chat"]) {
      for (const dir of ["scripts", "templates", "src", "manifest.txt"]) {
        assert.equal(
          existsSync(join(ROOT, "skills", skill, dir)),
          false,
          `${skill} must not carry ${dir}`,
        );
      }
    }
    assert.equal(
      existsSync(join(ROOT, "skills/meerkat-loop")),
      false,
      "the retired meerkat-loop skill has no directory in the tree",
    );
  });

  it("orchestrator leaf seams (board-port and runtime) never import passes, runners, board, or session", () => {
    const leaves = ["src/orchestrator/board-port.mjs", "src/orchestrator/runtime.mjs"];
    const forbidden = /^src\/orchestrator\/(passes|runners|board|session)\.mjs$/;
    const violations = [];
    for (const rel of leaves) {
      const abs = join(ROOT, rel);
      assert.equal(existsSync(abs), true, `missing orchestrator leaf: ${rel}`);
      for (const specifier of importedSpecifiers(readSource(abs))) {
        const target = specifierTarget(abs, specifier);
        if (target !== null && forbidden.test(target)) {
          violations.push(`${rel} imports ${specifier}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  it("core orchestrator modules form an acyclic DAG (zero circular imports across passes/board/runners/session/holds/board-port/runtime)", () => {
    const nodes = [
      "src/orchestrator/passes.mjs",
      "src/orchestrator/board.mjs",
      "src/orchestrator/runners.mjs",
      "src/orchestrator/session.mjs",
      "src/orchestrator/session-telemetry.mjs",
      "src/orchestrator/session-drains.mjs",
      "src/orchestrator/question-lane.mjs",
      "src/orchestrator/loop-store.mjs",
      "src/orchestrator/holds.mjs",
      "src/orchestrator/board-port.mjs",
      "src/orchestrator/runtime.mjs",
    ];
    const nodeSet = new Set(nodes);
    const adj = new Map();
    for (const rel of nodes) {
      const abs = join(ROOT, rel);
      const edges = [];
      for (const specifier of importedSpecifiers(readSource(abs))) {
        const target = specifierTarget(abs, specifier);
        if (target !== null && nodeSet.has(target)) edges.push(target);
      }
      adj.set(rel, edges);
    }

    const color = new Map(); // 0=unvisited, 1=visiting, 2=done
    const cycles = [];
    const stack = [];
    function dfs(u) {
      color.set(u, 1);
      stack.push(u);
      for (const v of adj.get(u) ?? []) {
        if (color.get(v) === 1) {
          const idx = stack.indexOf(v);
          cycles.push([...stack.slice(idx), v].join(" -> "));
        } else if (!color.has(v)) {
          dfs(v);
        }
      }
      stack.pop();
      color.set(u, 2);
    }
    for (const rel of nodes) {
      if (!color.has(rel)) dfs(rel);
    }
    assert.deepEqual(cycles, [], `circular imports found: ${cycles.join("; ")}`);
  });
});
