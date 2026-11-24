/**
 * The drawer's shared time views.
 *
 * Two rules live here. The two chronological lists — comments and the activity
 * trail — read newest-first; the API *can* answer in that order, but the UI must
 * not depend on it: a board that predates the `order` parameter, or a fixture
 * that ignores it, would otherwise render the oldest line at the top.
 * `newestFirst` is the one ordering rule both lists share, so it is asserted
 * here rather than left implicit in the component's `v-for`.
 *
 * `absoluteStamp` is a **view**, so its contract is the reader's timezone: the
 * wire carries an ISO UTC stamp and the string is local time. The host's own
 * zone would make that assertion vacuous, so the TZ cases run in a child
 * process with `TZ` set — the only place a different zone is observable.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

import { absoluteStamp, newestFirst } from "../../web/src/lib/time.js";

const TIME_MODULE = new URL("../../web/src/lib/time.js", import.meta.url).href;

/** The one reading in another zone: `TZ` only takes effect in a fresh process. */
function stampInZone(timeZone, value) {
  const script = `import { absoluteStamp } from ${JSON.stringify(TIME_MODULE)}; process.stdout.write(absoluteStamp(${JSON.stringify(value)}));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    encoding: "utf8",
    env: { ...process.env, TZ: timeZone },
  });
  assert.equal(result.status, 0, result.stderr ?? "");
  return result.stdout;
}

const row = (id, created_at) => ({ id, created_at });

describe("web/time — newest first", () => {
  it("puts the most recent stamp first", () => {
    const rows = [
      row("oldest", "2026-10-08T09:00:00Z"),
      row("newest", "2026-10-08T11:00:00Z"),
      row("middle", "2026-10-08T10:00:00Z"),
    ];
    assert.deepEqual(newestFirst(rows).map((entry) => entry.id), ["newest", "middle", "oldest"]);
  });

  it("does not reorder the caller's own array", () => {
    const rows = [row("a", "2026-10-08T09:00:00Z"), row("b", "2026-10-08T11:00:00Z")];
    newestFirst(rows);
    assert.deepEqual(rows.map((entry) => entry.id), ["a", "b"]);
  });

  it("keeps an unreadable stamp last, and a missing one after the dated rows", () => {
    const rows = [
      row("unreadable", "not a date"),
      row("dated", "2026-10-08T11:00:00Z"),
      { id: "missing" },
    ];
    assert.deepEqual(newestFirst(rows).map((entry) => entry.id), ["dated", "unreadable", "missing"]);
  });

  it("sorts on the key it is given, so a session trail can use `ts`", () => {
    const rows = [
      { id: "a", ts: "2026-10-08T09:00:00Z" },
      { id: "b", ts: "2026-10-08T11:00:00Z" },
    ];
    assert.deepEqual(newestFirst(rows, "ts").map((entry) => entry.id), ["b", "a"]);
  });
});

describe("web/time — absoluteStamp reads the wire's UTC stamp in local time", () => {
  const ISO = "2026-10-01T00:00:00Z";

  it("renders one ISO stamp as the reader's wall clock east of UTC", () => {
    assert.equal(stampInZone("Asia/Tokyo", ISO), "2026-10-01 09:00");
  });

  it("renders the same ISO stamp as the previous local day west of UTC", () => {
    assert.equal(stampInZone("America/Los_Angeles", ISO), "2026-09-30 17:00");
  });

  it("returns an empty string for anything that will not parse", () => {
    assert.equal(absoluteStamp("not a date"), "");
    assert.equal(absoluteStamp(undefined), "");
    assert.equal(absoluteStamp(null), "");
    assert.equal(absoluteStamp(""), "");
  });
});
