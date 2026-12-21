/**
 * Step 11: `project` (A1, V8).
 *
 * Real CLI process, real board. A project is created, listed, updated and its
 * readme round-tripped. Since O3 the board holds **no directory** for a project:
 * `--workspace-path` is gone, and there is no `context current` to resolve a
 * working directory. Which local directory maps to which project is decided on
 * the machine side (the config-root `projects.json`, via `taskctl project map`).
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { cleanupTempDirs, dataOf, withCli } from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

describe("cli/project", () => {
  it("creates a project with metadata and labels, and lists it", async () => {
    await withCli(async ({ run }) => {
      const created = dataOf(
        run([
          "project", "create",
          "--id", "demo",
          "--name", "Demo",
          "--meta", "team=panel",
          "--meta", "tier=1",
          "--label", "m2",
          "--json",
        ]),
      );
      assert.equal(created.project.id, "demo");
      assert.deepEqual(created.project.meta, { team: "panel", tier: "1" });
      assert.deepEqual(created.project.labels, ["m2"]);
      assert.equal(
        Object.hasOwn(created.project, "workspace_path"),
        false,
        "a project carries no directory",
      );

      const listed = dataOf(run(["project", "list", "--json"]));
      assert.deepEqual(listed.projects.map((p) => p.id), ["demo"]);
      assert.equal(Object.hasOwn(listed.projects[0], "workspace_path"), false);
    });
  });

  it("ensures idempotently: creates once, then returns the existing project untouched", async () => {
    await withCli(async ({ run }) => {
      const first = dataOf(run([
        "project", "ensure", "demo",
        "--name", "Demo",
        "--meta", "team=panel",
        "--json",
      ]));
      assert.equal(first.created, true);
      assert.equal(first.project.id, "demo");
      assert.equal(first.project.name, "Demo");
      assert.deepEqual(first.project.meta, { team: "panel" });

      // The second call is a read: a different name/meta is ignored.
      const second = dataOf(run([
        "project", "ensure", "demo",
        "--name", "Renamed",
        "--meta", "team=other",
        "--json",
      ]));
      assert.equal(second.created, false);
      assert.equal(second.project.name, "Demo", "an existing project is not updated");
      assert.deepEqual(second.project.meta, { team: "panel" });

      // No name is needed when the project already exists.
      const bare = dataOf(run(["project", "ensure", "demo", "--json"]));
      assert.equal(bare.created, false);
      assert.equal(bare.project.name, "Demo");

      const listed = dataOf(run(["project", "list", "--json"]));
      assert.deepEqual(listed.projects.map((p) => p.id), ["demo"], "one row, not two");
    });
  });

  it("no longer accepts --workspace-path (O3: the board holds no directory)", async () => {
    await withCli(async ({ run }) => {
      const result = run([
        "project", "create", "--id", "demo", "--name", "Demo", "--workspace-path", "/tmp/demo", "--json",
      ]);
      assert.equal(result.status, 5, "an unknown option is a usage error");
      assert.equal(result.stderr, "");
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.error.code, "CLI_USAGE");
      assert.match(envelope.error.message, /unknown option --workspace-path/);
    });
  });

  it("updates a project, and refuses an update that changes nothing", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const updated = dataOf(run(["project", "update", "demo", "--name", "Renamed", "--meta", "k=v", "--json"]));
      assert.equal(updated.project.name, "Renamed");
      assert.deepEqual(updated.project.meta, { k: "v" });

      const nothing = run(["project", "update", "demo", "--json"]);
      assert.equal(nothing.status, 5);
      assert.equal(JSON.parse(nothing.stdout).error.code, "VALIDATION_FAILED");
    });
  });

  it("round-trips the readme through --set, --file and stdin", async () => {
    await withCli(async ({ run, dataDir }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);

      const empty = dataOf(run(["project", "readme", "demo", "--json"]));
      assert.equal(empty.readme, null);

      assert.equal(dataOf(run(["project", "readme", "demo", "--set", "# Hello", "--json"])).readme, "# Hello");
      assert.equal(dataOf(run(["project", "readme", "demo", "--json"])).readme, "# Hello");

      const stdin = dataOf(run(["project", "readme", "demo", "--file", "-", "--json"], { input: "# From stdin\n" }));
      assert.equal(stdin.readme, "# From stdin\n");

      const file = `${dataDir}/readme.md`;
      const fs = await import("node:fs");
      fs.writeFileSync(file, "# From a file\n");
      assert.equal(dataOf(run(["project", "readme", "demo", "--file", file, "--json"])).readme, "# From a file\n");

      // Human output prints the readme itself, with no decoration.
      const human = run(["project", "readme", "demo"]);
      assert.equal(human.status, 0);
      assert.equal(human.stdout, "# From a file\n");
    });
  });
});

describe("cli/project — the remaining flags", () => {
  it("create carries labels and a readme; update carries labels and readme", async () => {
    await withCli(async ({ run }) => {
      const created = dataOf(
        run([
          "project", "create", "--id", "demo", "--name", "Demo",
          "--label", "one", "--label", "two", "--readme", "# hi", "--json",
        ]),
      );
      assert.deepEqual(created.project.labels, ["one", "two"]);
      assert.equal(created.project.readme, "# hi");

      const updated = dataOf(
        run([
          "project", "update", "demo",
          "--label", "three",
          "--readme", "# bye",
          "--json",
        ]),
      );
      assert.deepEqual(updated.project.labels, ["three"]);
      assert.equal(updated.project.readme, "# bye");

      assert.equal(dataOf(run(["project", "update", "demo", "--meta", "k=v", "--json"])).project.meta.k, "v");
    });
  });

  it("prints 'no projects' rather than an empty table, and can include archived rows", async () => {
    await withCli(async ({ run }) => {
      assert.equal(run(["project", "list"]).stdout.trim(), "no projects");
      assert.equal(dataOf(run(["project", "list", "--include-archived", "--json"])).projects.length, 0);
      assert.match(run(["project", "list"]).stdout, /no projects/);
    });
  });

  it("has no `context` group to resolve a working directory", async () => {
    await withCli(async ({ run }) => {
      const result = run(["context", "current", "--json"]);
      assert.equal(result.status, 5, "the group is gone, so this is a usage error");
      assert.equal(JSON.parse(result.stdout).error.code, "CLI_USAGE");
    });
  });
});

describe("cli/project — the identifier prefix (C-PREFIX-1)", () => {
  it("numbers off --id, and off --meta prefix=… when one is declared", async () => {
    await withCli(async ({ run }) => {
      // No prefix declared: the id is the prefix source (C3). M8 requires that
      // id to normalize to 1-4 [A-Z0-9], so the fixture uses `demo`, not the
      // pre-M8 `demo_x` fold example.
      run(["project", "create", "--id", "demo", "--name", "Demo X", "--json"]);
      const fallback = dataOf(run(["issue", "create", "--project", "demo", "--title", "one", "--json"]));
      assert.equal(fallback.task.identifier, "DEMO-0001");

      // A declared prefix wins over the id, and the server normalizes it. The
      // CLI says nothing about prefixes; `--meta prefix=…` is the same field the
      // UI posts, through the same `identifierPrefix`, so there is no second
      // rule to keep in step — the §8 E7 asymmetry stays one-sided in the docs
      // only. M8 holds the declared token to 1-4 [A-Z0-9], so `orch` — not the
      // pre-M8 `Orch Team` fold example.
      run(["project", "create", "--id", "oth", "--name", "Other", "--meta", "prefix=orch", "--json"]);
      const declared = dataOf(run(["issue", "create", "--project", "oth", "--title", "one", "--json"]));
      assert.equal(declared.task.identifier, "ORCH-0001");
    });
  });

  it("creates with --prefix alone: the server mints the id, and cards number TP-0001", async () => {
    await withCli(async ({ run }) => {
      const created = dataOf(run([
        "project", "create",
        "--name", "Meerkat TaskPanel",
        "--prefix", "tp",
        "--json",
      ]));
      assert.equal(created.project.meta.prefix, "TP", "the server stores the normalized prefix");
      assert.equal(typeof created.project.id, "string");

      const card = dataOf(run(["issue", "create", "--project", created.project.id, "--title", "one", "--json"]));
      assert.equal(card.task.identifier, "TP-0001");
    });
  });

  it("lets --prefix beat an id that could not supply a prefix on its own", async () => {
    await withCli(async ({ run }) => {
      // `meerkat-taskpanel` normalizes to a 17-character token, which the
      // creation rule refuses when the id is the only prefix source. The
      // declared prefix wins, so the same id is accepted.
      const created = dataOf(run([
        "project", "create",
        "--id", "meerkat-taskpanel",
        "--name", "Meerkat TaskPanel",
        "--prefix", "tp",
        "--json",
      ]));
      assert.equal(created.project.id, "meerkat-taskpanel");
      const card = dataOf(run(["issue", "create", "--project", "meerkat-taskpanel", "--title", "one", "--json"]));
      assert.equal(card.task.identifier, "TP-0001");
    });
  });

  it("refuses an id that cannot supply a prefix, and creates nothing", async () => {
    await withCli(async ({ run }) => {
      const refused = run(["project", "create", "--id", "other", "--name", "Other", "--json"]);
      assert.equal(refused.status, 5);
      const error = JSON.parse(refused.stdout).error;
      assert.equal(error.code, "VALIDATION_FAILED");
      assert.equal(error.details.field, "id");
      assert.equal(dataOf(run(["project", "list", "--json"])).projects.length, 0);
    });
  });

  it("refuses --prefix that contradicts --meta prefix=…, and accepts the same value", async () => {
    await withCli(async ({ run }) => {
      const clash = run([
        "project", "create",
        "--name", "Clash",
        "--prefix", "TP",
        "--meta", "prefix=OT",
        "--json",
      ]);
      assert.equal(clash.status, 5, "a contradictory request is a usage error, not a board refusal");
      assert.equal(JSON.parse(clash.stdout).error.code, "CLI_USAGE");
      assert.equal(dataOf(run(["project", "list", "--json"])).projects.length, 0);

      const agreed = dataOf(run([
        "project", "create",
        "--name", "Agreed",
        "--prefix", "TP",
        "--meta", "prefix=TP",
        "--json",
      ]));
      assert.equal(agreed.project.meta.prefix, "TP");
    });
  });

  it("ensures a project with --prefix, and leaves an existing one untouched", async () => {
    await withCli(async ({ run }) => {
      const first = dataOf(run([
        "project", "ensure", "zoomer",
        "--name", "Zoomer",
        "--prefix", "zk",
        "--json",
      ]));
      assert.equal(first.created, true);
      assert.equal(first.project.id, "zoomer");
      const card = dataOf(run(["issue", "create", "--project", "zoomer", "--title", "one", "--json"]));
      assert.equal(card.task.identifier, "ZK-0001");

      // The second call is a read: a different prefix does not touch the row.
      const second = dataOf(run(["project", "ensure", "zoomer", "--prefix", "zz", "--json"]));
      assert.equal(second.created, false);
      assert.equal(second.project.meta.prefix, "ZK");
    });
  });


  it("refuses a declared prefix another project already owns", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const clash = run(["project", "create", "--id", "oth", "--name", "Other", "--meta", "prefix=demo", "--json"]);
      assert.equal(clash.status, 5);
      const error = JSON.parse(clash.stdout).error;
      assert.equal(error.code, "VALIDATION_FAILED");
      assert.equal(error.details.prefix, "DEMO");
      assert.equal(error.details.conflictProjectId, "demo");
    });
  });

  it("refuses a declared prefix that normalizes to nothing, and creates nothing", async () => {
    await withCli(async ({ run }) => {
      const refused = run(["project", "create", "--id", "zombie", "--name", "Zombie", "--meta", "prefix=####", "--json"]);
      assert.equal(refused.status, 5);
      assert.equal(JSON.parse(refused.stdout).error.code, "VALIDATION_FAILED");
      assert.equal(dataOf(run(["project", "list", "--json"])).projects.length, 0);
    });
  });
});

describe("cli/project — no project reviewer or acceptance (0031/0002)", () => {
  it("carries no reviewer on the wire", async () => {
    await withCli(async ({ run }) => {
      const created = dataOf(run(["project", "create", "--id", "flow", "--name", "Flow", "--json"]));
      assert.equal(created.project.reviewer, undefined);
      assert.equal(created.project.acceptance, undefined);
    });
  });

  it("relies on the card and its assignee: the project flags are usage errors", async () => {
    await withCli(async ({ run }) => {
      for (const flag of ["--acceptance", "--review-policy", "--reviewer"]) {
        const retired = run([
          "project", "create", "--id", "legacy", "--name", "Legacy",
          flag, "sometimes", "--json",
        ]);
        assert.equal(retired.status, 5, `${flag} is gone`);
        assert.equal(JSON.parse(retired.stdout).error.code, "CLI_USAGE");
      }
    });
  });
});

describe("cli/project — lifecycle status (TP-0852)", () => {
  it("updates status, filters list with --status, renders status column, and gates claim/candidates", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "act", "--name", "Active Proj", "--json"]);
      run(["project", "create", "--id", "pau", "--name", "Paused Proj", "--json"]);
      run(["project", "create", "--id", "arc", "--name", "Archived Proj", "--json"]);

      const paused = dataOf(run(["project", "update", "pau", "--status", "paused", "--json"]));
      assert.equal(paused.project.status, "paused");
      assert.equal(paused.project.archived_at, null);

      const archived = dataOf(run(["project", "update", "arc", "--status", "archived", "--json"]));
      assert.equal(archived.project.status, "archived");
      assert.ok(typeof archived.project.archived_at === "string");

      // Human table includes status column
      const humanList = run(["project", "list"]);
      assert.equal(humanList.status, 0);
      assert.match(humanList.stdout, /status/);
      assert.match(humanList.stdout, /act\s+Active Proj\s+active/);
      assert.match(humanList.stdout, /pau\s+Paused Proj\s+paused/);
      assert.doesNotMatch(humanList.stdout, /Archived Proj/);

      // --status filtering
      const onlyArchived = dataOf(run(["project", "list", "--status", "archived", "--json"]));
      assert.deepEqual(onlyArchived.projects.map((p) => p.id), ["arc"]);

      const activeAndPaused = dataOf(run(["project", "list", "--status", "active,paused", "--json"]));
      assert.deepEqual(activeAndPaused.projects.map((p) => p.id), ["act", "pau"]);

      // Create tasks in active & paused projects; candidates excludes paused and claim fails with PROJECT_NOT_ACTIVE
      const actTask = dataOf(run(["issue", "create", "--project", "act", "--title", "Act work", "--assignee", "dev", "--json"])).task;
      const pauTask = dataOf(run(["issue", "create", "--project", "pau", "--title", "Pau work", "--assignee", "dev", "--allow-dup", "--json"])).task;

      const cands = dataOf(run(["issue", "candidates", "--assignee", "dev", "--json"])).candidates;
      assert.deepEqual(cands.map((c) => c.identifier), [actTask.identifier]);

      const refused = run(["--agent", "dev", "issue", "claim", pauTask.identifier, "--json"]);
      assert.notEqual(refused.status, 0);
      assert.equal(JSON.parse(refused.stdout).error.code, "PROJECT_NOT_ACTIVE");

      // Resume paused project -> now appears in candidates and claim succeeds
      dataOf(run(["project", "update", "pau", "--status", "active", "--json"]));
      const resumedCands = dataOf(run(["issue", "candidates", "--assignee", "dev", "--json"])).candidates;
      assert.ok(resumedCands.some((c) => c.identifier === pauTask.identifier));

      const claimed = dataOf(run(["--agent", "dev", "issue", "claim", pauTask.identifier, "--json"])).task;
      assert.equal(claimed.status, "in_progress");
    });
  });
});
