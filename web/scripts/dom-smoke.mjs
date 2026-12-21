/**
 * Host-only DOM smoke + block-contract runner (M6b · F2 L2).
 *
 * The **browser layer**: it serves the built app (`web/dist`) against a small
 * fixture API, opens it in a headless Chromium, and reports
 *
 *   * every **console error** and **page error** (the acceptance bar is zero), and
 *   * the result of each dom-layer assertion from `test/web/blocks.contract.mjs`
 *     (`EVALUATED_RULES`), evaluated against the live DOM.
 *
 * Playwright is a **host tool only** — it is deliberately NOT in `web/package.json`
 * (that would put it in the offline cache and the container image, and the image
 * carries no browser). It is resolved from an already-installed location (a
 * global npm root, `PLAYWRIGHT_ROOT`, or the current tree); when it is absent the
 * script exits **2** ("skip"), following the "absent tool ⇒ SKIP, never FAIL"
 * precedent. Rendering is a host-allowed exception (`docs/maintenance/docker.md`;
 * plan §9.1 exception 4).
 *
 * Deliberately under `web/scripts/`, not `test/`, so `node --test` never collects
 * it. `test/web/blocks.dom.test.mjs` runs it and turns exit 2 into a `skip`.
 *
 * Usage: node web/scripts/dom-smoke.mjs [--json]
 */

import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BROWSER_LAYER_RULES, DOMAINS, IMPLEMENTED_CONTRACT_ITEMS } from "../../test/web/blocks.contract.mjs";
import { applyPxVerdicts } from "./px-assert.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, "..");
export const DIST = resolve(WEB, "dist");

/**
 * The DOM rules the **shipped** app is held to.
 *
 * `BROWSER_LAYER_RULES` is every dom-layer rule the contract declares, including
 * the prototype-only blocks (B15 the legend, B18 the states gallery) — whose
 * elements the app is not supposed to render, so asserting them against the page
 * would contradict the contract. This is the filtered set this harness runs, and
 * the set `web/scripts/shot-compare.mjs` reports as the expected rule count.
 */
export const EVALUATED_RULES = Object.freeze(
  (() => {
    const implemented = new Set(IMPLEMENTED_CONTRACT_ITEMS.map((item) => item.id));
    return BROWSER_LAYER_RULES.filter((entry) => implemented.has(entry.block));
  })(),
);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

/* ------------------------------------------------------------- fixture API */

function fixture(projectId, status, overrides = {}) {
  return {
    // The internal id is derived from the **identifier**, not from project+status:
    // two cards share a status, and an id they also shared would make every
    // `task_id` lookup in the fixture ambiguous (the activity ledger resolves each
    // row's task through that id, so a collision silently mislabels rows).
    id: overrides.id ?? `td_${(overrides.identifier ?? "TD-1").replace(/[^A-Za-z0-9]/g, "_")}`,
    identifier: overrides.identifier ?? "TD-1",
    project_id: projectId,
    title: overrides.title ?? `Task in ${status}`,
    description: overrides.description ?? "# Heading\n\nSome **bold** text and `code`.",
    status,
    priority: overrides.priority ?? "medium",
    // ADR 0014 — a review card is a stored kind; the fixture must be able to
    // serve one so the board's default hiding and the drawer's rounds panel are
    // both exercised. The wire `role` mirrors the kind (TP-0075's kind badge
    // still reads a real epic).
    kind: overrides.kind ?? "task",
    role: overrides.role ?? (overrides.kind === "review" ? "review" : overrides.kind === "evolution" ? "evolution" : "task"),
    // ADR 0027 — the wire carries the evolution brief on every card (`{}` for a
    // non-evolution row), so the fixture states the field the route serves.
    evolution: overrides.evolution ?? {},
    labels: overrides.labels ?? ["bug"],
    // M1 — the `awaiting` entry category (`null` on every other card).
    awaiting_reason: overrides.awaiting_reason ?? null,
    // TP-0661 — `blocked_reason` (`decision` joins the waiting queue).
    blocked_reason: overrides.blocked_reason ?? null,
    // 0038/0002 — the acceptance decision. The fixture is a wire reading, so the
    // field is present: the waiting queue derives "a human still owes this" from
    // `acceptance_mode === "human"`. An absent field would read as `auto`; the
    // fixture states `off` for the cards that deliberately need no review.
    acceptance_mode: overrides.acceptance_mode ?? "off",
    // TP-0242 — the board's derived "may a person close this now". The server
    // always serves it, so the fixture does too; a card offering an acceptance
    // act must say `true` (an absent field would read as not ready).
    acceptance_ready: overrides.acceptance_ready ?? false,
    // TP-0260 — the derived "a conversation is running now" (a `running`
    // session row whose pid is alive and still carries the recorded start
    // token; TP-0283). Every card carries the boolean; TD-5 is
    // the one live card, so the badge has exactly one render to assert and a
    // subtraction to prove the `false` half.
    live_session: overrides.live_session ?? false,
    // TP-0392 — the stall watchdog's record (`task.stall`), null on a card that
    // is making progress. The wire projects the loop's marker; the drawer shows
    // the reason, the paths and the next step from it.
    stall: overrides.stall ?? null,
    // 0032 — the card's frozen acceptance baseline (`task.acceptance` on the
    // wire). Present on every card: a card with no list answers `[]`, which is
    // the Acceptance tab's genuinely-empty case, distinct from "no verdict yet".
    acceptance: overrides.acceptance ?? [],
    acceptance_revision: overrides.acceptance_revision ?? 0,
    // The relations and round fields the wire always carries. The drawer's
    // review-rounds list and the board's own routing read them, so a fixture
    // without them would hand the client a shape the route never serves — and
    // `delivery_round` is what the move handler bumps.
    parent_id: overrides.parent_id ?? null,
    review_of_id: overrides.review_of_id ?? null,
    review_round: overrides.review_round ?? null,
    delivery_round: overrides.delivery_round ?? 1,
    status_changed_at: overrides.status_changed_at ?? "2026-10-01T00:00:00Z",
    meta: overrides.meta ?? {},
    assignee: overrides.assignee ?? { id: "a1", display_name: "linus", kind: "agent" },
    claimed_by_actor: overrides.claimed_by_actor ?? null,
    reporter: { id: "h1", display_name: "Terry", kind: "human" },
    version: 1,
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
  };
}

/**
 * The agents/humans a card can be assigned to, with their platform dictionary.
 *
 * TP-0440 — the assignee's `kind` is the **card's own assignment snapshot**, so
 * the fixture carries both shapes the live board has: a platform kind (the
 * badge states that platform, with `data-agent-platform`) and the generic
 * `agent` snapshot (`AGENT.unrecorded` — the 96% case; the badge states the
 * generic marker and carries no platform attribute). The actor roster below
 * records `agent` for the same handle, so the retired name fallback found
 * nothing here: the badge used to render empty, which is the reported defect.
 */
const AGENT = {
  claude: { id: "a1", display_name: "linus", kind: "claude" },
  codex: { id: "a2", display_name: "jobs", kind: "codex" },
  openclaw: { id: "a3", display_name: "elon", kind: "openclaw" },
  unrecorded: { id: "a4", display_name: "assistant", kind: "agent" },
  human: { id: "h1", display_name: "Terry", kind: "human" },
};

/**
 * A one-page PDF with a correct cross-reference table, so the drawer's preview
 * leg hands Chromium a document its viewer actually opens. Built here rather than
 * pasted as a base64 blob so the offsets cannot drift from the objects.
 *
 * @returns {Buffer}
 */
function minimalPdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefAt = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

/**
 * Fixture data for the demo board.
 *
 * The board is a kanban over seven statuses, so the sample must put a card in
 * **every** column — otherwise a column's visual (its dot, count, stripe) has no
 * render to compare. Beyond that it deliberately covers the contract's
 * dimensions: a human card beside the agent cards (B07 identity), platform and
 * generic-`agent` assignment snapshots (B07 badge, TP-0440), five labels and five
 * priorities. Counts
 * here are fixture data, never asserted — the browser-layer rules assert
 * structure, not how many rows this function returns.
 */
export function fixtureApi() {
  // `task_count` is the sidebar badge's wire field (`/projects` → `projectToWire`).
  // It is fixture data and deliberately **not** derived from the `tasks` array
  // below — p1's 19 cards print 12, which is exactly the condition the old client
  // bug needed: a row's count must come from the project, not from whichever task
  // list the client happens to be holding. p2 owns no fixture task at all and
  // still prints 4. TP-0094 makes p3 the **pagination** fixture: 250 cards, so
  // its list is two pages (200 + 50).
  const mk = (id, name, taskCount, prefix) => ({
    id,
    name,
    // C-RAIL-1 — the rail chip's wire field. `/projects` serves the project's
    // **effective prefix** (`projectToWire`), and the sidebar renders it
    // verbatim; the three values below are the prototype's own seed chips
    // (ORC / TD / SR, `design/prototype/app.js` `PROJECT_PREFIX`), which is what
    // the server would serve for these three projects. Without the field the
    // chip renders empty — the fixture has to carry it, exactly as the real
    // route does.
    prefix,
    status: "active",
    workspace_path: `/w/${id}`,
    labels: [],
    meta: {},
    readme: null,
    task_count: taskCount,
    archived_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  });
  // The prototype sidebar's three rows and their counts (12 / 4 / 2) — three, so
  // the "every row is filled" rule has the prototype's own 3/3 shape to assert.
  const projects = [
    mk("p1", "MeerkatTaskPanel", 12, "TD"),
    mk("p2", "Orchestrator", 4, "ORC"),
    mk("p3", "Site Refresh", 250, "SR"),
  ];
  const orderDebug = [
    { id: "p1", name: "MeerkatTaskPanel", order: 1, total: 0.9, archived: false },
    { id: "p2", name: "Orchestrator", order: 2, total: 0.4, archived: false },
    { id: "p3", name: "Site Refresh", order: 3, total: 0.2, archived: false },
  ];
  // 12 cards, all in the default project (p1), covering the seven statuses.
  const tasks = [
    // TD-1 is the card the drawer opens on in the interaction pass, so it is the
    // one that carries attachments — one row per preview family plus a zip the
    // drawer must not offer to open. `meta.attachment_count` states the same
    // number the list shows, so the card badge and the drawer cannot disagree.
    fixture("p1", "backlog", {
      identifier: "TD-1",
      title: "Draft the onboarding copy",
      priority: "low",
      labels: ["design"],
      assignee: AGENT.openclaw,
      // The two criteria its delivery reports answer, spelled exactly as the
      // report spells them so the Acceptance tab pairs by normalised text.
      acceptance: ["Criterion one", "Criterion two"],
      meta: {
        attachment_count: 5,
        attachments: [
          { filename: "board-keyboard-spec.md", size: 12 * 1024 },
          { filename: "focus-order-record.png", size: 248 * 1024 },
          { filename: "layout-drawing.pdf", size: 64 * 1024 },
          { filename: "walkthrough.mp4", size: 2 * 1024 * 1024 },
          { filename: "build-bundle.zip", size: 1024 },
        ],
      },
    }),
    // ADR 0014 — the review card that audits TD-1. Since TP-0261 it is an
    // ordinary board row (the resting All includes it) and one Kind value of
    // its own; it is what the drawer's Acceptance tab lists as a review round.
    fixture("p1", "done", {
      identifier: "TD-REV",
      title: "Review the onboarding copy",
      kind: "review",
      role: "review",
      review_of: "TD-1",
      review_of_id: "td_TD_1",
      review_round: 1,
      acceptance_mode: "off",
      labels: [],
      assignee: AGENT.claude,
    }),
    // R12 — the one **over-cap** identifier. Eight is the render layer's slice
    // threshold (`web/src/lib/identifier.js`), so a nine-character id is the
    // smallest sample that exercises it: the card and the list row still show
    // `PROJ-000…`, and the drawer head is the render point that must show
    // `PROJ-0007` whole (`design/fidelity-r12.md` §5 A1/A4). The value is the
    // contract's own anchor sample, so the driven assertions and the contract's
    // table name the same string.
    fixture("p1", "backlog", { identifier: "PROJ-0007", title: "Collect the install survey", priority: "none", labels: [], assignee: AGENT.human }),
    // TD-3 is the pre-delivery card: it carries criteria but no report, so the
    // Acceptance tab must list them as pending rather than claiming it has none.
    fixture("p1", "todo", {
      identifier: "TD-3",
      title: "Wire the board",
      priority: "high",
      labels: ["bug"],
      assignee: AGENT.claude,
      acceptance: ["Wire the board end to end", "Explain the empty state"],
    }),
    // TD-4 is also TD-EVO's **round 1** increment: a replan detached its parent
    // edge, so it is found only through `meta.evolution_of` + `meta.plan_round`.
    // The Relations tab must list it beside the current increment, with the same
    // identifier/title/status row — never a kind- or round-specific renderer.
    fixture("p1", "todo", { identifier: "TD-4", title: "Polish the empty states", priority: "medium", labels: ["ui"], assignee: AGENT.codex, meta: { evolution_of: "TD-EVO", plan_round: "1" } }),
    // TP-0260 / TP-0844 — the one card with a genuinely live session (`live_session: true`)
    // AND a concrete claimer (`claimed_by_actor.kind = "antigravity"` over `assignee.kind = "codex"`),
    // proving Board, List and Drawer prefer `claimed_by_actor` while preserving editable `assignee`.
    fixture("p1", "in_progress", {
      identifier: "TD-5",
      title: "Fix the renderer",
      priority: "urgent",
      labels: ["bug", "ui"],
      assignee: AGENT.codex,
      claimed_by_actor: { id: "a2", display_name: "jobs", kind: "antigravity" },
      live_session: true,
    }),
    // The evolution container's one current-increment card. It is an ordinary
    // `task`, so the drawer's Children group is proven to be **data-driven**:
    // a card with descendants renders the group whatever its kind, and the
    // evolution's increment is genuinely 1 (the old fixture had no children,
    // which let a kind-gated `v-if="isEpic"` pass unnoticed).
    fixture("p1", "in_progress", { identifier: "TD-6", title: "Profile the board scroll", priority: "high", labels: ["perf"], assignee: AGENT.claude, parent_id: "td_TD_EVO" }),
    // TP-0234 — the evolution container. It is a kind of its own (ADR 0027):
    // never draggable, its status follows the current increment, and its brief
    // (`goal`, frozen criteria, evaluation forms, slice/max) rides the wire's
    // `evolution` field. TD-6 is its current increment (round 2) and TD-4 its
    // detached round-1 increment — the fixture states what the board read can
    // prove rather than inventing a demo.
    // TP-0352 — the review card that audits TD-EVO's current round (2). Its own
    // report answers all three frozen criteria `met`, while TD-EVO's delivery
    // report above answers them `partial`/`met`/absent: the drawer's ledger must
    // state the review's 3/3 and the disagreement (`Delivery 1 / 3 · Review 3 / 3`).
    // It is an ordinary done review row on the board (TP-0261), exactly like
    // TD-REV, so the fixture states the review the route's `review_of` filter
    // would return rather than inventing a second reading.
    fixture("p1", "done", {
      identifier: "TD-EVO-REV",
      title: "Review the responsive board round",
      kind: "review",
      role: "review",
      review_of: "TD-EVO",
      review_of_id: "td_TD_EVO",
      review_round: 2,
      acceptance_mode: "off",
      labels: [],
      assignee: AGENT.claude,
      status_changed_at: "2026-10-02T00:00:00Z",
    }),
    fixture("p1", "in_progress", {
      identifier: "TD-EVO",
      title: "Keep the board responsive at 500 cards",
      priority: "high",
      labels: [],
      assignee: AGENT.claude,
      kind: "evolution",
      delivery_round: 2,
      // TP-0368 — the baseline is the coverage authority and may be appended to:
      // the 4th entry is **not** a frozen criterion (it is absent from
      // `evolution.criteria`), so the Acceptance tab lists it as an ordinary row
      // while the ledger and the card's total stay at the three criteria.
      acceptance: [
        "Board first paint under 1s",
        "List keeps server pagination",
        "No filter drops the queue",
        "Report the round's gap with an evidence anchor",
      ],
      evolution: {
        goal: "The board stays responsive and accurate with 500 cards loaded",
        criteria: ["Board first paint under 1s", "List keeps server pagination", "No filter drops the queue"],
        evaluation: {
          "Board first paint under 1s": "review",
          "List keeps server pagination": "review",
          "No filter drops the queue": "review",
        },
        slice_rounds: 6,
        max_rounds: 24,
        frozen_by: "Terry",
        frozen_at: "2026-11-16T00:00:00Z",
      },
    }),
    // TD-7 is the delivered card the Acceptance tab's second leg reads: it is
    // genuinely `in_review` and carries the current-round report below, so the
    // criterion list and its verdicts are one card's two faces — the state the
    // frozen acceptance item names. (TD-1, the drawer's anchor card, is still
    // `backlog`; its two reports are history, not a current delivery.)
    fixture("p1", "in_review", {
      identifier: "TD-7",
      title: "Audit the token store",
      priority: "medium",
      labels: ["security"],
      assignee: AGENT.openclaw,
      acceptance_mode: "human",
      acceptance_ready: true,
      acceptance: ["Audit the token store end to end", "Report the findings"],
    }),
    fixture("p1", "in_review", { identifier: "TD-8", title: "Redesign the sidebar rail", priority: "low", labels: ["design", "ui"], assignee: AGENT.unrecorded, acceptance_mode: "human", acceptance_ready: true }),
    // TP-0242 — a `human` card in review the board has NOT cleared (this round's
    // review is still open). The drawer must withhold both acceptance acts and
    // say why; the acceptance leg flips the field and re-reads to show them
    // appear. Not cleared, so it adds no row to the Waiting queue.
    fixture("p1", "in_review", { identifier: "TD-18", title: "Delivered, review pending", priority: "medium", labels: [], assignee: AGENT.claude, acceptance_mode: "human" }),
    // TP-0392 — the one card the stall watchdog has marked: a landing hold with
    // one dirty path. The drawer renders the reason, the path and the next
    // step from `task.stall`; every other card is `null`, which is the
    // subtraction the browser leg uses.
    fixture("p1", "blocked", {
      identifier: "TD-9",
      title: "Waiting on review",
      priority: "high",
      labels: ["bug"],
      assignee: AGENT.claude,
      stall: {
        reason: "landing_hold",
        since: "2026-10-01T00:00:00Z",
        next_action: "commit, stash or clean the listed paths in the target checkout; the next tick retries",
        paths: [" M README.md"],
        project_dir: "/repo/taskpanel",
        hold_code: "WORKSPACE_TARGET_BUSY",
        count: 4,
        needs_human: true,
      },
    }),
    // M1 · the 「等你回复」card. Its status is the overlay, so it is *listed* under
    // in_progress (the seventh column count does not change) and it wears the
    // badge; `awaiting_reason` is the entry category the badge carries.
    fixture("p1", "awaiting", { identifier: "TD-13", title: "Confirm the release scope before the cut", priority: "urgent", labels: ["design"], assignee: AGENT.claude, awaiting_reason: "E1" }),
    // TP-0092 — the board's working set puts done/canceled after every active
    // card, newest finish first. The three terminals carry distinct finish
    // clocks so the ordering is measurable: canceled (10-05) → done TD-12
    // (10-03) → done TD-10 (09-28).
    fixture("p1", "done", { identifier: "TD-10", title: "Ship the CLI", priority: "low", labels: [], assignee: AGENT.human, status_changed_at: "2026-09-28T00:00:00Z" }),
    fixture("p1", "canceled", { identifier: "TD-11", title: "Drop the legacy importer", priority: "none", labels: ["perf"], assignee: AGENT.openclaw, status_changed_at: "2026-10-05T00:00:00Z" }),
    fixture("p1", "done", { identifier: "TD-12", title: "Lock down the webhooks", priority: "medium", labels: ["security", "design"], assignee: AGENT.unrecorded, status_changed_at: "2026-10-03T00:00:00Z" }),
    // TP-0075 ② — one epic, two direct children and one grandchild. The drawer
    // opens TD-14 to prove the Children group is the **recursive** descendant
    // list (TD-17 is two levels down), and every descendant row carries the
    // `parent_id` the wire's own rows carry.
    fixture("p1", "todo", { identifier: "TD-14", title: "Epic: drawer overhaul", kind: "epic", priority: "high", labels: ["design"], assignee: AGENT.claude }),
    fixture("p1", "todo", { identifier: "TD-15", title: "Child: kind badge", priority: "medium", labels: [], assignee: AGENT.claude, parent_id: "td_TD_14" }),
    fixture("p1", "in_progress", { identifier: "TD-16", title: "Child: relations rows", priority: "medium", labels: ["ui"], assignee: AGENT.codex, parent_id: "td_TD_14" }),
    fixture("p1", "backlog", { identifier: "TD-17", title: "Grandchild: descendant walk", priority: "low", labels: [], assignee: AGENT.unrecorded, parent_id: "td_TD_15" }),
    // TP-0094 — p3's 250 cards: 220 backlog + 5 in each of the other six
    // columns. The priorities and labels cycle so the server-side filters have a
    // narrowing to find; the last card is the search needle, beyond the first
    // page (index 249) in the unfiltered order.
    ...Array.from({ length: 250 }, (_, index) => {
      const status =
        index < 220
          ? "backlog"
          : ["todo", "in_progress", "in_review", "blocked", "done", "canceled"][
              Math.floor((index - 220) / 5)
            ];
      return fixture("p3", status, {
        identifier: `SR-${String(index + 1).padStart(3, "0")}`,
        title: index === 249 ? "SR-NEEDLE launch checklist" : `Site refresh item ${index + 1}`,
        priority: ["low", "medium", "high", "urgent"][index % 4],
        labels: [["design", "infra", "copy"][index % 3]],
        assignee: [AGENT.claude, AGENT.human, AGENT.codex][index % 3],
        // TP-0661 — one cross-project blocked-decision card in p3 so the global
        // inbox desk carries all three reason kinds across two projects while p2
        // stays at zero tasks for the empty-project legs.
        ...(index === 235 ? { blocked_reason: "decision" } : {}),
      });
    }),
  ];
  // The actor dictionary (0019): one table, no `platform` column. `kind` is the
  // actor's kind — `agent`/`human` today, which name no platform, so the badges
  // stay absent exactly as they were while `platform` was never written.
  const entries = [
    { id: "a1", kind: "agent", display_name: "linus", normalized_name: "linus" },
    { id: "a2", kind: "agent", display_name: "jobs", normalized_name: "jobs" },
    { id: "a3", kind: "agent", display_name: "elon", normalized_name: "elon" },
    { id: "a4", kind: "agent", display_name: "assistant", normalized_name: "assistant" },
    { id: "h1", kind: "human", display_name: "Terry", normalized_name: "terry" },
  ];
  const labels = [
    { id: "l1", project_id: "p1", norm: "bug", display_name: "bug", color: null },
    { id: "l2", project_id: "p1", norm: "ui", display_name: "ui", color: null },
    { id: "l3", project_id: "p1", norm: "design", display_name: "design", color: null },
    { id: "l4", project_id: "p1", norm: "perf", display_name: "perf", color: null },
    { id: "l5", project_id: "p1", norm: "security", display_name: "security", color: null },
  ];
  // M1 — the payload is the *human* comment that triggered the entry, read from
  // the card's own history (design §2.2). Keyed by identifier; the visible card
  // history is what the waiting view renders, so the fixture must serve it.
  const comments = {
    // TD-1 · the drawer's comment list (B09), stored **oldest-first**. The
    // `/comments` route serves this array as-is (it does not honour `order`);
    // the item read (TP-0485) sorts it newest-first and bounds it the way
    // `taskDetail` does, and the drawer reads that read since TP-0475.
    // `author_kind` is a **platform** on this column (`claude`, `codex`, `pi`, or
    // the board's own `taskd`), never the literal `agent` — that value belongs to
    // an assignee who names no platform. A fixture that wrote `agent` here made
    // the drawer's `kind === "agent"` comparison look right while every real
    // agent (and the loop's workflow pass) wore the human label; the B09 rule
    // that reads this row's label is what keeps that from returning. `TD-13`
    // keeps the category value on purpose: `isAgentKind` must read it as an
    // agent too, and this is the one row that proves it.
    "TD-1": [
      { id: "cm-6", task_id: "td_TD_1", kind: "note", author_kind: "system", author_id: "system", body: "自动启动：子卡进入 in_progress。", refs: [], created_at: "2026-10-12T00:02:00Z" },
      // TP-0123 — the drawer renders a comment body as Markdown. `cm-4` carries
      // the emphasised / inline-code / list form the drawer must expose; `cm-5`
      // is the adversarial string whose tags must stay text (no img / script).
      { id: "cm-4", task_id: "td_TD_1", kind: "note", author_kind: "claude", author_id: "jobs", body: "**done**：第一段已写完，`taskctl check` 通过。\n\n- 核对渲染出口\n- 复跑浏览器腿", refs: [], created_at: "2026-10-12T00:03:00Z" },
      { id: "cm-5", task_id: "td_TD_1", kind: "note", author_kind: "human", author_id: "Terry", body: "对抗串：<img src=x onerror=alert(1)> 与 <script>alert(2)</script> 只能显示为文字。", refs: [], created_at: "2026-10-12T00:04:00Z" },
    ],
    "TD-13": [
      { id: "cm-1", task_id: "TD-13", kind: "note", author_kind: "agent", author_id: "linus", body: "我先把迁移写完了。", refs: [], created_at: "2026-10-12T00:01:00Z" },
      { id: "cm-2", task_id: "TD-13", kind: "decision", author_kind: "human", author_id: "Terry", body: "范围确认：这一版不做第 8 列。后面还有一句不该出现在摘要里。", refs: [], created_at: "2026-10-12T00:02:00Z" },
    ],
    "SR-236": [
      { id: "cm-sr-1", task_id: "SR-236", kind: "question", author_kind: "claude", author_id: "linus", body: "Should Site Refresh keep the legacy footer links? Default is option A.", refs: [], created_at: "2026-10-11T10:00:00Z" },
    ],
  };
  // M2 — the audit trail the drawer's activity stream renders (B09): one row per
  // sentence the catalogue names plus the move's own `from → to` line, so both
  // rungs of the relative-time ladder (`…h ago` and `…d ago`) are exercised.
  //
  // R12x · B26 — the same array is the Activity feed's raw material, so it also
  // covers what that view's rules need: several calendar days, both actor kinds,
  // one burst (three field edits by one actor on one card inside five minutes),
  // two rows of pure noise that must **not** be admitted, and a fifth day beyond
  // the first page of day groups so `Load older` has something to unfold.
  //
  // Stamps are relative to the run's own clock, not fixed: the feed groups by
  // *local calendar day* and heads those days `Today` / `Yesterday`, so a fixture
  // pinned to a date would silently change meaning tomorrow.
  const minutes = (n) => new Date(Date.now() - n * 60_000).toISOString();
  /**
   * A stamp that is always on **today's** local calendar day.
   *
   * The feed groups by local day and the zh copy leg names the first group
   * `今天`. Relative stamps alone make that assertion false for the first
   * minutes after local midnight (the newest rows are still `minutes(12)` /
   * `minutes(25)` old, i.e. yesterday). Clamping to one minute past midnight
   * keeps the intended "today" row at every hour; outside that window the
   * ordinary relative stamp is unchanged.
   */
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const today = (n) => new Date(Math.max(Date.now() - n * 60_000, midnight.getTime() + 60_000)).toISOString();
  const activities = [
    // TD-1 · the drawer's stream (B09) — untouched, one row per sentence.
    { id: "act-1", task_id: "td_TD_1", actor_kind: "human", actor_id: "Terry", event: "task_created", changes: { identifier: "TD-1", status: "backlog" }, revision: 1, created_at: minutes(30 * 60) },
    { id: "act-2", task_id: "td_TD_1", actor_kind: "agent", actor_id: "jobs", event: "task_claimed", changes: { from: "backlog", to: "backlog" }, revision: 2, created_at: minutes(26 * 60) },
    { id: "act-3", task_id: "td_TD_1", actor_kind: "human", actor_id: "Terry", event: "task_moved", changes: { from: "backlog", to: "todo" }, revision: 3, created_at: minutes(8 * 60) },
    // TP-0037 · the comment row must name a comment TD-1 actually has (`cm-4`/
    // `cm-5`); `cm-1` is TD-13's, so it could never be focused.
    { id: "act-4", task_id: "td_TD_1", actor_kind: "agent", actor_id: "jobs", event: "comment_added", changes: { commentId: "cm-4", kind: "discuss" }, revision: 4, created_at: minutes(4 * 60) },
    // Today — one row per admitted family, plus the burst and the two noise rows.
    { id: "act-5", task_id: "td_TD_7", actor_kind: "human", actor_id: "Terry", event: "comment_added", changes: { commentId: "cm-2", kind: "decision" }, revision: 5, created_at: today(12) },
    { id: "act-6", task_id: "td_TD_13", actor_kind: "human", actor_id: "Terry", event: "comment_added", changes: { commentId: "cm-3", kind: "decision" }, revision: 6, created_at: minutes(25) },
    { id: "act-7", task_id: "td_TD_5", actor_kind: "agent", actor_id: "jobs", event: "task_delivered", changes: { from: "in_progress", to: "in_review", round: 2, reportId: "rp-2", deliveryRound: 2 }, revision: 7, created_at: minutes(40) },
    { id: "act-8", task_id: "td_TD_3", actor_kind: "agent", actor_id: "linus", event: "task_moved", changes: { from: "todo", to: "in_progress", deliveryRound: 1 }, revision: 8, created_at: minutes(90) },
    // The burst: one actor, one card, three field edits inside five minutes.
    { id: "act-9", task_id: "td_TD_6", actor_kind: "agent", actor_id: "jobs", event: "task_updated", changes: { fields: ["assignee"], dictionaries: [{ dictionary: "assignee", id: "a2", displayName: "jobs", action: "existing" }] }, revision: 9, created_at: minutes(200) },
    { id: "act-10", task_id: "td_TD_6", actor_kind: "agent", actor_id: "jobs", event: "task_updated", changes: { fields: ["labels"], labels: [{ norm: "perf", displayName: "perf", color: null, action: "existing" }] }, revision: 10, created_at: minutes(202) },
    { id: "act-11", task_id: "td_TD_6", actor_kind: "agent", actor_id: "jobs", event: "task_updated", changes: { fields: ["priority"] }, revision: 11, created_at: minutes(203) },
    // Noise: a heartbeat and a session registration. Neither may reach the feed.
    { id: "act-noise-1", task_id: "td_TD_5", actor_kind: "agent", actor_id: "jobs", event: "task_heartbeat", changes: {}, revision: 12, created_at: minutes(5) },
    { id: "act-noise-2", task_id: "td_TD_5", actor_kind: "agent", actor_id: "jobs", event: "session_registered", changes: { sessionId: "s-1" }, revision: 13, created_at: minutes(6) },
    // Yesterday and older — the feed's other day groups.
    { id: "act-12", task_id: "td_TD_8", actor_kind: "agent", actor_id: "elon", event: "task_created", changes: { identifier: "TD-8", status: "in_review" }, revision: 14, created_at: minutes(25 * 60) },
    { id: "act-13", task_id: "td_TD_9", actor_kind: "agent", actor_id: "elon", event: "relation_added", changes: { relationId: "rel-1", type: "depends_on", source: "td_TD_9", target: "td_TD_8" }, revision: 15, created_at: minutes(27 * 60) },
    { id: "act-14", task_id: "td_TD_11", actor_kind: "human", actor_id: "Terry", event: "task_moved", changes: { from: "done", to: "canceled" }, revision: 16, created_at: minutes(30 * 60) },
    { id: "act-15", task_id: "td_TD_4", actor_kind: "agent", actor_id: "linus", event: "task_claimed", changes: { from: "todo", to: "in_progress" }, revision: 17, created_at: minutes(52 * 60) },
    { id: "act-16", task_id: "td_TD_12", actor_kind: "human", actor_id: "Terry", event: "report_waived", changes: { from: "in_review", to: "done", round: 1, reason: "evidence attached to the card" }, revision: 18, created_at: minutes(56 * 60) },
    { id: "act-17", task_id: "td_TD_2", actor_kind: "agent", actor_id: "jobs", event: "task_updated", changes: { fields: ["title"] }, revision: 19, created_at: minutes(58 * 60) },
    // Beyond the first page of day groups (three days), so `Load older` unfolds.
    { id: "act-18", task_id: "td_TD_10", actor_kind: "human", actor_id: "Terry", event: "task_created", changes: { identifier: "TD-10", status: "done" }, revision: 20, created_at: minutes(120 * 60) },
  ];
  // R14 ① — the drawer's relation rows. Keyed by the task's internal id, the way
  // the real route scopes them, and TD-1 is the card the interaction pass opens,
  // so it is the one that carries **all three** kinds: `parent`, `blocks` and
  // `related` is the domain's whole vocabulary (`RELATION_TYPES`,
  // `src/core/domain/enums.mjs`), which is what lets the drawer's three category
  // words be measured on one screen. The refs are the fixture's own ids — they
  // are derived from the *identifier* (`fixture()` above), so PROJ-0007 is
  // `td_PROJ_0007`, not `td_TD_2`.
  const relations = {
    td_TD_1: [
      { id: "rel-parent", type: "parent", source: "td_PROJ_0007", target: "td_TD_1", origin: null, created_at: minutes(46 * 60) },
      { id: "rel-blocks", type: "blocks", source: "td_TD_1", target: "td_TD_3", origin: null, created_at: minutes(45 * 60) },
      { id: "rel-related", type: "related", source: "td_TD_1", target: "td_TD_4", origin: null, created_at: minutes(44 * 60) },
      // T-20261014-212017-4 — the **incoming** `blocks` edge, which is what a
      // card's `depends_on` actually is (the wire's `blocked_by`; the other
      // direction, `rel-blocks` above, is a card *blocking* somebody). TD-5
      // blocks TD-1, so TD-1 waits on TD-5 and its drawer must say so. (TD-5 is
      // a real fixture card on purpose: the chips resolve an id to the
      // identifier the board knows, and an id with no card behind it would test
      // the fallback rather than the resolution.)
      { id: "rel-blocked-by", type: "blocks", source: "td_TD_5", target: "td_TD_1", origin: null, created_at: minutes(43 * 60) },
    ],
    // TP-0075 ② — TD-14's tree. Stored under the **parent's** bucket, the way
    // the route's `children` half is scoped; the GET mock also walks every
    // bucket for `descendants`, so the grandchild is found two levels down.
    td_TD_14: [
      { id: "rel-14-15", type: "parent", source: "td_TD_14", target: "td_TD_15", origin: null, created_at: minutes(42 * 60) },
      { id: "rel-14-16", type: "parent", source: "td_TD_14", target: "td_TD_16", origin: null, created_at: minutes(41 * 60) },
    ],
    td_TD_15: [
      { id: "rel-15-17", type: "parent", source: "td_TD_15", target: "td_TD_17", origin: null, created_at: minutes(40 * 60) },
    ],
    // The evolution container's current increment, stored under the parent's
    // bucket like TD-14's tree. The group it feeds is the same one: the drawer
    // reads `descendants`, never the parent's kind.
    td_TD_EVO: [
      { id: "rel-evo-6", type: "parent", source: "td_TD_EVO", target: "td_TD_6", origin: null, created_at: minutes(39 * 60) },
    ],
  };
  // R14 ① / the preview leg — the drawer's attachment rows, keyed by the card's
  // internal id the way the route scopes them. TD-1 is the card the interaction
  // pass opens, so it is the one with files: one row per preview family, plus a
  // row the drawer must NOT offer to open (a zip). `meta.attachment_count` on the
  // card states the same number, so the badge and the list cannot disagree.
  const attachments = {
    td_TD_1: [
      { id: "att-1", task_id: "td_TD_1", comment_id: null, filename: "board-keyboard-spec.md", content_type: "text/markdown", size: 12 * 1024, kind: "attachment", created_at: minutes(47 * 60) },
      { id: "att-2", task_id: "td_TD_1", comment_id: null, filename: "focus-order-record.png", content_type: "image/png", size: 248 * 1024, kind: "attachment", created_at: minutes(46 * 60) },
      { id: "att-3", task_id: "td_TD_1", comment_id: null, filename: "layout-drawing.pdf", content_type: "application/pdf", size: 64 * 1024, kind: "attachment", created_at: minutes(45 * 60) },
      { id: "att-4", task_id: "td_TD_1", comment_id: null, filename: "walkthrough.mp4", content_type: "video/mp4", size: 2 * 1024 * 1024, kind: "attachment", created_at: minutes(44 * 60) },
      { id: "att-5", task_id: "td_TD_1", comment_id: null, filename: "build-bundle.zip", content_type: "application/zip", size: 1024, kind: "attachment", created_at: minutes(43 * 60) },
    ],
  };
  // The bytes the content endpoint serves for those rows. The image and the PDF
  // are real (a 1×1 PNG and a one-page PDF with a correct xref) so Chromium
  // renders them rather than reporting a decode failure as a console error; the
  // video is a few bytes of opaque data — the leg asserts the `<video>` element
  // and its blob source, not playback.
  const attachmentBytes = {
    "att-1": Buffer.from("# Keyboard spec\n\n## Focus order\n\nSome **markdown**.\n", "utf8"),
    "att-2": Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0xkAAAAASUVORK5CYII=",
      "base64",
    ),
    "att-3": minimalPdf(),
    "att-4": Buffer.from("not a real video, but the drawer only reads its blob source\n", "utf8"),
  };
  // v4 — TD-1 is the card the interaction pass opens, so it carries the session
  // trail (one running, one closed) and the report family (two rounds; the
  // latest closes both criteria). The server routes are scoped by the task's
  // internal id, exactly as `agent-sessions.mjs` / `reports.mjs` list them.
  // TP-0416 · TP-0418 — both trail rows carry a telemetry snapshot so the
  // shipped strip has a real face: the running Pi row a partial one (a role
  // skill, the input counter only — Pi reports per message and the strip must
  // not turn the unreported counters into 0), the closed Claude row a two-model,
  // six-evidence-skill, fully counted one (the role skill plus six entries →
  // five chips and `+2`).
  // TP-0500 — the running row also carries the loop's workspace `meta` (its
  // directory and lane branch), so the drawer's workspace block has a real
  // face; the closed row carries no `meta`, so its block is absent (no
  // placeholder).
  const sessions = {
    td_TD_1: [
      {
        id: "sess-2", task_id: "td_TD_1", seg: "3", owner: "turing", owner_kind: "pi", session_id: "sess_pi_01HQ8ZM4K2", phase: "implement", pid: 4242, status: "running", goal: "implement the session goal field", ts: minutes(4),
        meta: { cwd: "/repo/.worktrees/TD-1-session-goal", branch: "lane/TD-1-session-goal" },
        telemetry: {
          usage_session: "pi-native-1",
          model: "gpt-5.1-codex",
          models: ["gpt-5.1-codex"],
          role_skill: "turing",
          role_skill_source: "host-inject",
          skills: [],
          // The prototype's partial sample: input reported, the other counters
          // unknown (`—`). `cost_usd` stays on the wire (TP-0483 removed only
          // the display) and the row must not render it.
          tokens: { input: 26_400, output: null, cache_read: null, cache_write: null },
          cost_usd: null,
          // The running row's start stamp was never reported: the strip renders
          // `since —` with the reason on `title`, never a `0`.
          duration: { started_at: null, active_ms: 12 * 60_000, last_turn_ms: 4 * 60_000, turns: 2 },
          token_source: "runtime-report",
          runtime_version: null,
        },
      },
      {
        id: "sess-1", task_id: "td_TD_1", seg: "2", owner: "linus", owner_kind: "claude", session_id: "sess_claude_01HQ18W7T4M2", phase: "review", pid: null, status: "closed", goal: "review the drawer ordering", ts: minutes(60),
        requested_model: "claude-opus-4-6",
        routing_rule_id: "rule_02",
        routing_reason: "Matched SQLite trigger and concurrency lock complexity",
        telemetry: {
          usage_session: "claude-native-1",
          model: "deepseek-flash",
          models: ["deepseek-flash", "gpt-4o-mini"],
          role_skill: "linus",
          role_skill_source: "host-inject",
          skills: [
            { name: "meerkat-cli", sources: ["skill-tool", "file-read"], invocations: 2, reads: 1, partial_reads: 0, last_at: minutes(62), via: ["main"], catalog: true },
            { name: "pdf", sources: ["file-read"], invocations: 0, reads: 1, partial_reads: 1, last_at: minutes(63), via: ["main"], catalog: true },
            { name: "superpowers", sources: ["file-read"], invocations: 0, reads: 1, partial_reads: 0, last_at: minutes(65), via: ["subagent"], catalog: true },
            { name: "claude-api", sources: ["skill-tool"], invocations: 1, reads: 0, partial_reads: 0, last_at: minutes(66), via: ["main"], catalog: true },
            { name: "domain-modeling", sources: ["file-read"], invocations: 0, reads: 1, partial_reads: 0, last_at: minutes(67), via: ["main"], catalog: true },
            { name: "tdd", sources: ["skill-tool"], invocations: 1, reads: 0, partial_reads: 0, last_at: minutes(68), via: ["main"], catalog: true },
          ],
          tokens: { input: 187_776, output: 132_206, cache_read: 43_526_272, cache_write: 0 },
          cost_usd: 1.23,
          duration: { started_at: minutes(180), active_ms: 72 * 60_000, last_turn_ms: 4 * 60_000, turns: 3 },
          token_source: "runtime-report",
          runtime_version: "2.1.292",
        },
      },
    ],
    // TP-0750 — TD-3 carries a no-telemetry session row to prove routing fields
    // alone never materialize an empty telemetry skeleton.
    td_TD_3: [
      {
        id: "sess-no-tel",
        task_id: "td_TD_3",
        seg: "1",
        owner: "jobs",
        owner_kind: "codex",
        session_id: "sess_codex_notel",
        phase: "worker",
        pid: null,
        status: "closed",
        goal: "no telemetry row",
        ts: minutes(90),
        requested_model: "gpt-5.3-codex",
        routing_rule_id: "rule_01",
        routing_reason: "Matched Kind = review pre-filter",
        telemetry: null,
      },
    ],
  };
  const reports = {
    // TD-7 is `in_review` and human-mode: the delivered card whose acceptance
    // verdicts the drawer pairs with its own criteria, one met with a note and
    // one partial. Its `status_changed_at` (not this report) is the wait's
    // `since`, so the queue's rows are unaffected.
    td_TD_7: [
      {
        id: "rp-7",
        task_id: "td_TD_7",
        round: 1,
        seg: "1",
        session_id: null,
        conclusion: "Audit **complete**; findings written up.",
        acceptance: [
          { text: "Audit the token store end to end", status: "met", note: "evidence[7]" },
          { text: "Report the findings", status: "partial", note: "findings.md pending" },
        ],
        evidence: [],
        evidence_truncated: false,
        leftovers: "Publish the findings.",
        author_kind: "agent",
        author_id: "a3",
        author: { id: "a3", display_name: "elon", kind: "agent" },
        created_at: minutes(10),
      },
    ],
    td_TD_1: [
      {
        id: "rp-1",
        task_id: "td_TD_1",
        round: 1,
        seg: "1",
        session_id: "sess-1",
        conclusion: "First round shipped.",
        acceptance: [{ text: "Criterion one", status: "met" }, { text: "Criterion two", status: "partial" }],
        evidence: [],
        evidence_truncated: false,
        leftovers: "Finish the second criterion.\n\n- check the **second** path\n- rerun the browser leg",
        author_kind: "agent",
        author_id: "a1",
        author: { id: "a1", display_name: "linus", kind: "agent" },
        created_at: minutes(120),
      },
      {
        id: "rp-2",
        task_id: "td_TD_1",
        round: 2,
        seg: "3",
        session_id: "sess-2",
        conclusion: "## Round two\n\nSecond round **closed** the gap.\n\n- verified the strong path\n- `taskctl check` is green",
        acceptance: [
          { text: "Criterion one", status: "met", note: "`evidence[1]`" },
          { text: "Criterion two", status: "met" },
        ],
        evidence: [],
        evidence_truncated: false,
        leftovers: null,
        author_kind: "agent",
        author_id: "a2",
        author: { id: "a2", display_name: "jobs", kind: "agent" },
        created_at: minutes(30),
      },
    ],
    // TP-0234 — the evolution card's latest round. Its criteria are the ledger's
    // frozen baseline; the verdicts answer two of the three, so the drawer must
    // state 1 met / 3 and leave the third `pending` rather than inventing one.
    td_TD_EVO: [
      {
        id: "rp-evo-1",
        task_id: "td_TD_EVO",
        round: 1,
        seg: "1",
        session_id: null,
        conclusion: "First increment shipped.",
        acceptance: [
          { text: "Board first paint under 1s", status: "partial" },
          { text: "List keeps server pagination", status: "met", note: "evidence[2]" },
        ],
        evidence: [],
        evidence_truncated: false,
        leftovers: null,
        author_kind: "agent",
        author_id: "a1",
        author: { id: "a1", display_name: "linus", kind: "agent" },
        created_at: minutes(150),
      },
      {
        id: "rp-evo-2",
        task_id: "td_TD_EVO",
        round: 2,
        seg: "2",
        session_id: null,
        conclusion: "Second increment closed the pagination gap.",
        acceptance: [
          { text: "Board first paint under 1s", status: "partial" },
          { text: "List keeps server pagination", status: "met", note: "evidence[3]" },
        ],
        evidence: [],
        evidence_truncated: false,
        leftovers: null,
        author_kind: "agent",
        author_id: "a2",
        author: { id: "a2", display_name: "jobs", kind: "agent" },
        created_at: minutes(20),
      },
    ],
    // TP-0352 — TD-EVO's current-round review (TP-0351's shape): its report is
    // stamped with the review card's own round (1) and answers all three frozen
    // criteria `met`; the evolution's delivery report above is the producer's
    // self-assessment (1/3). The drawer's ledger must state the review's answer
    // and stamp the rows with the round it audited (2), not with 1.
    td_TD_EVO_REV: [
      {
        id: "rp-evo-rev-1",
        task_id: "td_TD_EVO_REV",
        round: 1,
        seg: "1",
        session_id: null,
        conclusion: "VERDICT: APPROVE\n\nAll three frozen criteria reproduce.",
        acceptance: [
          { text: "Board first paint under 1s", status: "met", note: "measured 420 ms (evidence[1])" },
          { text: "List keeps server pagination", status: "met", note: "evidence[2]" },
          { text: "No filter drops the queue", status: "met", note: "evidence[3]" },
          // TP-0368 — the appended, non-criterion baseline entry is answered by
          // the same authority; it renders as an ordinary row (no chip/round).
          { text: "Report the round's gap with an evidence anchor", status: "met" },
        ],
        evidence: [],
        evidence_truncated: false,
        leftovers: null,
        author_kind: "agent",
        author_id: "a2",
        author: { id: "a2", display_name: "jobs", kind: "agent" },
        created_at: minutes(15),
      },
    ],
    // TP-0037 · `act-7` (TD-5's `task_delivered`) names `rp-2`; the delivery row
    // must land Reports on a report that is actually loaded.
    td_TD_5: [
      {
        id: "rp-2",
        task_id: "td_TD_5",
        round: 2,
        seg: "2",
        session_id: "sess-2",
        conclusion: "Delivered round two.",
        acceptance: [],
        evidence: [],
        evidence_truncated: false,
        leftovers: null,
        author_kind: "agent",
        author_id: "a2",
        author: { id: "a2", display_name: "jobs", kind: "agent" },
        created_at: minutes(40),
      },
    ],
  };

  // TP-0614 (B28 Agents view) — P2 7d summary fixture + board-wide runs.
  // `linus` has deliberately zero runs in the window so the empty state is
  // reachable by in-page click, mirroring `design/fidelity-agents-view.md` §6.
  const sessionsSummary = [
    {
      role: "jobs",
      owner_kind: "claude",
      turns: 42,
      outcomes: { completed: 39, failed: 3, interrupted: 0 },
      duration_ms: { p50: 240_000, p90: 1_080_000 },
      cost_usd: 2.87,
      last_active_at: minutes(12),
      running_tasks: [
        { task_id: "td_TD_5", identifier: "TD-5", title: "Task in in_review", session_id: "sess_claude_01HRETA31M8V", seg: "worker", ts: minutes(12) },
      ],
    },
    {
      role: "elon",
      owner_kind: "openclaw",
      turns: 15,
      outcomes: { completed: 14, failed: 1, interrupted: 0 },
      duration_ms: { p50: 300_000, p90: 1_440_000 },
      cost_usd: null,
      last_active_at: minutes(18),
      running_tasks: [],
    },
    {
      role: "assistant",
      owner_kind: "pi",
      turns: 11,
      outcomes: { completed: 9, failed: 2, interrupted: 0 },
      duration_ms: { p50: 360_000, p90: 1_260_000 },
      cost_usd: null,
      last_active_at: minutes(27),
      running_tasks: [],
    },
  ];
  const boardSessions = [
    {
      id: "bs-jobs-1", task_id: "td_TD_5", seg: "worker", owner: "jobs", owner_kind: "claude",
      session_id: "sess_claude_01HRETA31M8V", phase: "worker", pid: 4101, status: "running", goal: "jobs active", ts: minutes(12),
      meta: {}, telemetry: { cost_usd: 0.41, duration: { active_ms: 720_000, started_at: minutes(12) } },
    },
    {
      id: "bs-jobs-2", task_id: "td_TD_2", seg: "worker", owner: "jobs", owner_kind: "claude",
      session_id: "sess_claude_01HRD9X2K4TW", phase: "worker", pid: null, status: "closed", goal: "jobs completed", ts: minutes(180),
      meta: { role: "jobs", outcome: "completed", duration_ms: 1_080_000, cost_usd: 0.86 }, telemetry: null,
    },
    {
      id: "bs-jobs-3", task_id: "td_TD_1", seg: "worker", owner: "jobs", owner_kind: "claude",
      session_id: "sess_claude_01HRC2UP7Q9Z", phase: "worker", pid: null, status: "failed", goal: "jobs failed", ts: minutes(24 * 60),
      meta: { role: "jobs", outcome: "failed", duration_ms: 540_000, cost_usd: 0.32 }, telemetry: null,
    },
    {
      id: "bs-elon-1", task_id: "td_TD_8", seg: "worker", owner: "elon", owner_kind: "openclaw",
      session_id: "sess_openclaw_01HRERK9D3XW", phase: "worker", pid: 4102, status: "running", goal: "elon active", ts: minutes(18),
      meta: {}, telemetry: { duration: { active_ms: 1_080_000, started_at: minutes(18) } },
    },
    {
      id: "bs-elon-2", task_id: "td_TD_9", seg: "worker", owner: "elon", owner_kind: "openclaw",
      session_id: "sess_openclaw_01HRB8M4T2QF", phase: "worker", pid: null, status: "closed", goal: "elon done", ts: minutes(360),
      meta: { role: "elon", outcome: "completed", duration_ms: 1_440_000 }, telemetry: null,
    },
    {
      id: "bs-asst-1", task_id: "td_TD_10", seg: "worker", owner: "assistant", owner_kind: "pi",
      session_id: "sess_pi_01HREP4J7XW2", phase: "worker", pid: null, status: "closed", goal: "assistant done", ts: minutes(27),
      meta: { role: "assistant", outcome: "completed", duration_ms: 1_260_000 }, telemetry: null,
    },
  ];
  return {
    projects,
    orderDebug,
    tasks,
    entries,
    labels,
    comments,
    activities,
    relations,
    attachments,
    attachmentBytes,
    sessions,
    sessionsSummary,
    boardSessions,
    reports,
    // M6 · the write log, in arrival order. The Acceptance tab's send-back is
    // two writes — the note, then the move that starts a new round — and their
    // order is the card's own acceptance item; measuring it from the server side
    // is the only place the order is a fact rather than an intention.
    writes: [],
    // B19 — the access policy the fixture API serves and `PUT` mutates. The
    // token is a well-formed 64-hex credential so the panel's copy/reveal and
    // rotation paths exercise the real shapes.
    access: {
      token: `td_${"0123456789abcdef".repeat(4)}`,
      rotations: 0,
      allow_list: { enabled: false, cidrs: ["192.168.0.0/16", "10.0.0.0/8"] },
      source: "file",
    },
    // B28.3 (TP-0747 / TP-0750) — canonical 4-platform model catalog & 3 initial
    // routing rules matching `design/fidelity-llm-routing.md` §5.
    llmRouting: {
      rules: [
        {
          id: "rule_01",
          rank: 0,
          enabled: true,
          name: "",
          match_roles: [],
          match_kinds: ["review"],
          match_labels: [],
          condition_prompt: "",
          target_actor_kind: "codex",
          target_model: "gpt-5.3-codex",
          created_at: "2026-12-10T10:00:00Z",
          updated_at: "2026-12-10T10:00:00Z",
        },
        {
          id: "rule_02",
          rank: 1,
          enabled: true,
          name: "",
          match_roles: ["linus"],
          match_kinds: ["task"],
          match_labels: [],
          condition_prompt:
            "Tasks touching SQLite triggers, concurrency locks, state-machine invariants, or cross-module architecture.",
          target_actor_kind: "claude",
          target_model: "claude-opus-4-6",
          created_at: "2026-12-10T10:01:00Z",
          updated_at: "2026-12-10T10:01:00Z",
        },
        {
          id: "rule_03",
          rank: 2,
          enabled: false,
          name: "",
          match_roles: [],
          match_kinds: [],
          match_labels: [],
          condition_prompt: "Routine UI copy tweaks, i18n updates, or minor spacing adjustments.",
          target_actor_kind: "auto",
          target_model: "claude-sonnet-4-6",
          created_at: "2026-12-10T10:02:00Z",
          updated_at: "2026-12-10T10:02:00Z",
        },
      ],
      models_by_kind: {
        claude: [
          { actor_kind: "claude", model_id: "claude-opus-4-6", display_name: "claude-opus-4-6", is_default: false, source: "config", available: true },
          { actor_kind: "claude", model_id: "claude-sonnet-4-6", display_name: "claude-sonnet-4-6", is_default: true, source: "observed", available: true },
          { actor_kind: "claude", model_id: "claude-haiku-4-5", display_name: "claude-haiku-4-5", is_default: false, source: "builtin", available: true },
          { actor_kind: "claude", model_id: "opusplan", display_name: "opusplan", is_default: false, source: "builtin", available: true },
        ],
        codex: [
          { actor_kind: "codex", model_id: "gpt-5.3-codex", display_name: "gpt-5.3-codex", is_default: true, source: "cli_probe", available: true },
          { actor_kind: "codex", model_id: "gpt-5.2-codex", display_name: "gpt-5.2-codex", is_default: false, source: "cli_probe", available: true },
          { actor_kind: "codex", model_id: "gpt-5.1-codex-mini", display_name: "gpt-5.1-codex-mini", is_default: false, source: "cli_probe", available: true },
        ],
        pi: [
          { actor_kind: "pi", model_id: "claude-sonnet-4-6", display_name: "claude-sonnet-4-6", is_default: false, source: "cli_probe", available: true },
          { actor_kind: "pi", model_id: "gemini-2.5-pro", display_name: "gemini-2.5-pro", is_default: true, source: "cli_probe", available: true },
          { actor_kind: "pi", model_id: "deepseek-r1", display_name: "deepseek-r1", is_default: false, source: "cli_probe", available: true },
        ],
        antigravity: [],
      },
      limits: { max_rules: 64, max_condition_chars: 1000 },
      bootstrap: null,
    },
  };
}

/**
 * The ids on `taskId`'s parent chain, either direction — the fixture's answer to
 * the route's `parent_chain`.
 *
 * The fixture keys rows by the card that *has* them, so the walk first collects
 * every `parent` row it holds (deduped by id) and then runs the same two walks
 * `src/core/domain/relation.mjs#parentChainOf` runs over the real table: up
 * through `source → target` (source = parent), down breadth-first through the
 * children. The fixture's graph is one hop deep, which makes the walks short —
 * not different.
 *
 * T-20261015-104813 — the drawer's prerequisite picker filters its roster by
 * this set, so a fixture that answered without it would hand the drawer a shape
 * the route does not have.
 *
 * @param {string} taskId
 * @param {{[taskId: string]: object[]}} byTask
 * @returns {string[]}
 */
/**
 * TP-0075 — the **descendant** half of `parentChainOf`, breadth-first.
 *
 * The relations route's `descendants` is the recursive mirror of `ancestors`;
 * the fixture answers it the same way the repository's CTE does, over the
 * `parent` rows the fixture holds (which are spread across the parents' own
 * buckets). Nearest level first, and a node is emitted once even if a malformed
 * fixture reached it twice.
 *
 * @param {string} taskId
 * @param {{[taskId: string]: object[]}} byTask
 * @returns {string[]}
 */
function descendantIds(taskId, byTask) {
  const edges = new Map();
  for (const rows of Object.values(byTask)) {
    for (const row of rows) if (row.type === "parent") edges.set(row.id, row);
  }
  const parentEdges = [...edges.values()];
  const seen = new Set([taskId]);
  const out = [];
  let frontier = [taskId];
  while (frontier.length > 0) {
    const next = [];
    for (const node of frontier) {
      for (const edge of parentEdges.filter((row) => row.source === node)) {
        if (seen.has(edge.target)) continue;
        seen.add(edge.target);
        out.push(edge.target);
        next.push(edge.target);
      }
    }
    frontier = next;
  }
  return out;
}

function parentChainOf(taskId, byTask) {
  const edges = new Map();
  for (const rows of Object.values(byTask)) {
    for (const row of rows) if (row.type === "parent") edges.set(row.id, row);
  }
  const parentEdges = [...edges.values()];
  const out = [];
  const add = (id) => {
    if (id !== taskId && !out.includes(id)) out.push(id);
  };

  const seenUp = new Set([taskId]);
  let up = taskId;
  for (;;) {
    const edge = parentEdges.find((row) => row.target === up);
    if (edge === undefined || seenUp.has(edge.source)) break;
    seenUp.add(edge.source);
    add(edge.source);
    up = edge.source;
  }

  const seenDown = new Set([taskId]);
  let frontier = [taskId];
  while (frontier.length > 0) {
    const next = [];
    for (const node of frontier) {
      for (const edge of parentEdges.filter((row) => row.source === node)) {
        if (seenDown.has(edge.target)) continue;
        seenDown.add(edge.target);
        add(edge.target);
        next.push(edge.target);
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * The edge graph of one card, as `GET /tasks/:ref/relations` serves it — minus
 * `task_id`, which the item read already answers as `task.id`
 * (`src/server/task-view.mjs#relationsWire`, and `routes/relations.mjs` spreads
 * this body beside `task_id`).
 *
 * TP-0485 — the item read serves this same object, so the fixture computes it
 * once: the drawer's `depends_on`, children and parent-chain rows come from the
 * item read since TP-0475, and a second copy here would be the drift this card
 * exists to remove.
 *
 * @param {{tasks: object[], relations: {[taskId: string]: object[]}}} data
 * @param {object|undefined} task
 */
function relationsView(data, task) {
  const id = task?.id ?? "";
  const all = data.relations[id] ?? [];
  return {
    relations: all,
    children: all.filter((row) => row.type === "parent" && row.source === id),
    ancestors: all.filter((row) => row.type === "parent" && row.target === id),
    blocked_by: all.filter((row) => row.type === "blocks" && row.target === id),
    blocks: all.filter((row) => row.type === "blocks" && row.source === id),
    // TP-0075 ② — the epic drawer's recursive list, as card rows. The fixture
    // walks every bucket's `parent` edges (they are stored under the parent, not
    // the child), so a grandchild two levels down is a row.
    descendants: descendantIds(id, data.relations).map((descendantId) => {
      const row = data.tasks.find((entry) => entry.id === descendantId);
      return {
        id: descendantId,
        identifier: row?.identifier ?? descendantId,
        title: row?.title ?? "",
        status: row?.status ?? "",
        kind: row?.kind ?? "task",
      };
    }),
    // T-20261015-104813 — the ids on this card's parent chain, either direction.
    // The drawer's prerequisite picker filters its roster by this set, so the
    // fixture answers it the way the route does: the transitive walk over the
    // `parent` edges this fixture already holds, not just the one hop.
    parent_chain: parentChainOf(id, data.relations),
  };
}

/** The item read's default trail length: the newest 50 (`routes/tasks.mjs`). */
const ITEM_COMMENT_LIMIT_DEFAULT = 50;

/**
 * The card's five direct collections, as `taskDetail` (`src/server/task-view.mjs`)
 * serves them on the item read (TP-0475) — TP-0485 adds them to this fixture's
 * item route.
 *
 * Each collection is the same bucket its own sub-route above answers from, scoped
 * to the card asked for: comments and reports/sessions/attachments are keyed the
 * way the real routes scope them (comments by identifier, the rest by internal
 * id). `commentLimit` follows the route's own rule: a positive bound cuts the
 * newest rows, `0` (or no bound) is the whole trail.
 *
 * @param {object} data
 * @param {object} task
 * @param {number} commentLimit
 */
function itemCollections(data, task, commentLimit) {
  // `taskDetail` asks the repository for `order: "desc"`, so the fixture's
  // stored oldest-first arrays are read in the same order here.
  const comments = [...(data.comments[task.identifier] ?? [])].sort((a, b) =>
    a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0,
  );
  return {
    attachments: data.attachments[task.id] ?? [],
    comments: commentLimit > 0 ? comments.slice(0, commentLimit) : comments,
    reports: data.reports[task.id] ?? [],
    relations: relationsView(data, task),
    sessions: data.sessions[task.id] ?? [],
  };
}

/**
 * Boot the fixture API + static `web/dist` server.
 *
 * `port` defaults to 0 (an ephemeral port), and every caller today wants exactly
 * that: the smoke itself, `shot-compare.mjs` and `rail-chip-overflow.mjs` all take
 * the bound port back off the return value. The option to *name* the port used to
 * exist for one caller that had to be told where to look first; with that caller
 * gone there is no such case left, so the parameter is gone with it.
 */
export function startServer() {
  const data = fixtureApi();
  /**
   * TP-0260 — the fixture's stream is otherwise a static open socket; the app
   * has nothing to receive. The live-session leg needs one real frame, so the
   * open responses are kept and a harness-only control route below writes to
   * them in the server's own shape: **unnamed**, `id:` the revision, the
   * activity's name inside the JSON.
   */
  const sseClients = new Set();
  let sseRevision = 1000;
  const broadcast = (activity) => {
    sseRevision += 1;
    const frame = `id: ${sseRevision}\ndata: ${JSON.stringify({ ...activity, revision: sseRevision })}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    const ok = (d) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, data: d }));
    };

    if (path === "/health") return ok({ status: "ok", revision: 5 });
    // The real board's root route (not `/api/v1/meta`). `initBoard` reads the
    // revision from it, so a fixture without it would 404 on every page load.
    if (path === "/meta") return ok({ version: "0.0.0-fixture", revision: 5, capabilities: { sse: true } });
    if (path === "/api/v1/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("retry: 3000\n\n: connected\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return; // keep the stream open
    }
    // TP-0260 — harness-only, never an app route: close TD-5's session the way
    // the board would (the row answers `live_session: false` afterwards) and
    // announce it on the stream. The browser leg reads the badge before and
    // after this, which is what proves the SSE path and the server derivation
    // agree.
    if (req.method === "POST" && path === "/__control/session-close") {
      const task = data.tasks.find((entry) => entry.identifier === "TD-5");
      if (task) task.live_session = false;
      broadcast({
        id: "act-tp0260-close",
        task_id: task?.id ?? "td_TD_5",
        actor_kind: "agent",
        actor_id: "codex",
        event: "session_closed",
        changes: { sessionId: "sess-live", status: "closed" },
        created_at: new Date().toISOString(),
      });
      return ok({ closed: task !== undefined });
    }
    // TP-0750 — harness-only control route to simulate an external CLI/Supervisor
    // update to routing rules or platform models and emit SSE `llm_routing.updated`.
    if (req.method === "POST" && path === "/__control/llm-routing-push") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          body = {};
        }
        if (Array.isArray(body.rules)) {
          data.llmRouting.rules = body.rules.map((rule, idx) => ({ ...rule, rank: idx }));
        }
        if (body.models_by_kind && typeof body.models_by_kind === "object") {
          data.llmRouting.models_by_kind = { ...data.llmRouting.models_by_kind, ...body.models_by_kind };
        }
        if (Object.hasOwn(body, "bootstrap")) {
          data.llmRouting.bootstrap = body.bootstrap;
        }
        broadcast({
          id: `act-llm-routing-${sseRevision + 1}`,
          task_id: null,
          actor_kind: "system",
          actor_id: "supervisor",
          event: "llm_routing.updated",
          changes: { rule_count: data.llmRouting.rules.length },
          created_at: new Date().toISOString(),
        });
        ok(data.llmRouting);
      });
      return;
    }
    // TP-0751 — empty-state one-click routing bootstrap endpoints (`0018`).
    if (req.method === "POST" && path === "/api/v1/llm-routing/bootstrap") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          body = {};
        }
        if (data.llmRouting.rules.length > 0) {
          res.writeHead(409, { "content-type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              error: {
                code: "ROUTING_RULES_NOT_EMPTY",
                message: "Routing rules already exist.",
                http: 409,
                details: { field: "rules" },
                hint: null,
              },
            }),
          );
          return;
        }
        if (data.llmRouting.bootstrap?.status === "pending") {
          return ok({ created: false, bootstrap: data.llmRouting.bootstrap });
        }
        const nowIso = new Date().toISOString();
        const lang = body.lang === "zh" ? "zh" : "en";
        const row = {
          id: `boot-${data.writes.length + 1}`,
          status: "pending",
          lang,
          created_by: "Terry",
          created_kind: "human",
          created_at: nowIso,
          settled_at: null,
          settled_by: null,
          settled_by_kind: null,
          generated_rules: [],
          last_error: null,
        };
        data.llmRouting.bootstrap = row;
        data.writes.push({ verb: "post_llm_routing_bootstrap", id: row.id, lang });
        broadcast({
          id: `act-llm-bootstrap-${sseRevision + 1}`,
          task_id: null,
          actor_kind: "human",
          actor_id: "Terry",
          event: "llm_routing.updated",
          changes: { scope: "bootstrap", status: "pending", bootstrap_id: row.id },
          created_at: nowIso,
        });
        ok({ created: true, bootstrap: row });
      });
      return;
    }
    const cancelBootstrapMatch = req.method === "POST" && /^\/api\/v1\/llm-routing\/bootstrap\/([^/]+)\/cancel$/.exec(path);
    if (cancelBootstrapMatch) {
      const id = decodeURIComponent(cancelBootstrapMatch[1]);
      const nowIso = new Date().toISOString();
      if (data.llmRouting.bootstrap && data.llmRouting.bootstrap.id === id) {
        data.llmRouting.bootstrap = {
          ...data.llmRouting.bootstrap,
          status: "canceled",
          settled_at: nowIso,
          settled_by: "Terry",
          settled_by_kind: "human",
          last_error: null,
        };
      }
      data.writes.push({ verb: "cancel_llm_routing_bootstrap", id });
      broadcast({
        id: `act-llm-bootstrap-cancel-${sseRevision + 1}`,
        task_id: null,
        actor_kind: "human",
        actor_id: "Terry",
        event: "llm_routing.updated",
        changes: { scope: "bootstrap", status: "canceled", bootstrap_id: id },
        created_at: nowIso,
      });
      return ok({ bootstrap: data.llmRouting.bootstrap });
    }
    // TP-0750 — B28.3 LLM routing rules & model catalog endpoints (`0017` / ADR 0055).
    if (req.method === "GET" && path === "/api/v1/llm-routing") {
      return ok(data.llmRouting);
    }
    if (req.method === "PUT" && path === "/api/v1/llm-routing") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          body = {};
        }
        const incoming = Array.isArray(body.rules) ? body.rules : [];
        const nowIso = new Date().toISOString();
        data.llmRouting.rules = incoming.map((rule, index) => ({
          id: typeof rule.id === "string" && rule.id.trim() !== "" ? rule.id.trim() : `rule_${index + 1}`,
          rank: index,
          enabled: rule.enabled !== false,
          name: typeof rule.name === "string" ? rule.name : "",
          match_roles: Array.isArray(rule.match_roles) ? rule.match_roles : [],
          match_kinds: Array.isArray(rule.match_kinds) ? rule.match_kinds : [],
          match_labels: Array.isArray(rule.match_labels) ? rule.match_labels : [],
          condition_prompt: typeof rule.condition_prompt === "string" ? rule.condition_prompt : "",
          target_actor_kind: rule.target_actor_kind ?? "auto",
          target_model: rule.target_model ?? "",
          created_at: nowIso,
          updated_at: nowIso,
        }));
        data.writes.push({ verb: "put_llm_routing", count: data.llmRouting.rules.length });
        broadcast({
          id: `act-llm-routing-put-${sseRevision + 1}`,
          task_id: null,
          actor_kind: "human",
          actor_id: "Terry",
          event: "llm_routing.updated",
          changes: { rule_count: data.llmRouting.rules.length },
          created_at: nowIso,
        });
        ok(data.llmRouting);
      });
      return;
    }
    const projectPatch = path.match(/^\/api\/v1\/projects\/([^/]+)$/);
    if (req.method === "PATCH" && projectPatch) {
      const id = decodeURIComponent(projectPatch[1]);
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        const project = data.projects.find((item) => item.id === id);
        if (!project) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "no project", http: 404 } }));
          return;
        }
        if (typeof body.status === "string") {
          project.status = body.status;
          project.archived_at = body.status === "archived" ? (project.archived_at ?? new Date().toISOString()) : null;
        }
        if (typeof body.name === "string") project.name = body.name;
        const tier = { active: 0, paused: 1, archived: 2 };
        const baseOrder = new Map(data.orderDebug.map((e, i) => [e.id, i]));
        data.projects.sort(
          (a, b) =>
            (tier[a.status ?? "active"] ?? 0) - (tier[b.status ?? "active"] ?? 0) ||
            (baseOrder.get(a.id) ?? 99) - (baseOrder.get(b.id) ?? 99),
        );
        ok({ project });
      });
      return;
    }
    if (path === "/api/v1/projects") return ok({ projects: data.projects, order_debug: data.orderDebug });
    if (path === "/api/v1/tasks") {
      const projectId = url.searchParams.get("project_id");
      const statuses = url.searchParams.getAll("status").filter(Boolean);
      // TP-0094 — the list's server-side filters. The mock must apply them
      // **before** slicing, exactly as the route does, or the page would be the
      // wrong page; `q` mirrors the route's `instr` over identifier/title/labels.
      const priority = url.searchParams.get("priority");
      const label = url.searchParams.get("label");
      // TP-0235 round 2 — `kind=` narrows the stored kind, exactly as
      // `src/server/routes/tasks.mjs` does; the list's Kind reload is read from
      // the wire, so the fixture must answer the request it is handed.
      const kind = url.searchParams.get("kind");
      // TP-0352 — the drawer's evolution read asks for a card's reviews by ref
      // (`GET /tasks?review_of=`), the route's structural marker filter. The
      // mock answers it from the same rows: the identifier mirror or the id it
      // derives, exactly as `resolveTask` resolves either spelling.
      const reviewOf = url.searchParams.get("review_of");
      const reviewOfId = reviewOf === null ? null : `td_${reviewOf.replace(/[^A-Za-z0-9]/g, "_")}`;
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const assigneeKind = url.searchParams.get("assignee_kind");
      const matchesQ = (task) =>
        q === "" ||
        [task.identifier, task.title, ...(task.labels ?? [])].some((value) =>
          String(value).toLowerCase().includes(q),
        );
      const matchesAssigneeKind = (task) => {
        if (assigneeKind === null) return true;
        const assignee = task.assignee;
        // An unassigned card belongs to neither side (the board's own rule).
        if (!assignee?.display_name) return false;
        const kind = assignee.kind;
        return assigneeKind === "human"
          ? kind === null || kind === undefined || kind === "" || kind === "human"
          : kind !== null && kind !== undefined && kind !== "" && kind !== "human";
      };
      const activeOnly = url.searchParams.get("active") === "1";
      const terminal = new Set(["done", "canceled"]);
      const isWaitingFixture = (task) =>
        task.status === "awaiting" ||
        (task.status === "blocked" && task.blocked_reason === "decision") ||
        (task.acceptance_mode === "human" && task.acceptance_ready === true);
      const scoped = data.tasks.filter(
        (task) =>
          (!projectId || task.project_id === projectId) &&
          (!activeOnly || !terminal.has(task.status)) &&
          !(data.emptyInbox && activeOnly && !projectId && isWaitingFixture(task)) &&
          (statuses.length === 0 || statuses.includes(task.status)) &&
          (priority === null || task.priority === priority) &&
          (label === null || (task.labels ?? []).includes(label)) &&
          (kind === null || task.kind === kind) &&
          (reviewOf === null || task.review_of === reviewOf || task.review_of_id === reviewOfId) &&
          matchesQ(task) &&
          matchesAssigneeKind(task),
      );
      const activeTotal = scoped.filter((task) => !terminal.has(task.status)).length;
      // TP-0092 — board=1 mirrors the real route: active cards first (the
      // fixture order is the weight order), then done/canceled by finish time.
      const ordered =
        url.searchParams.get("board") === "1"
          ? [
              ...scoped.filter((task) => !terminal.has(task.status)),
              ...scoped
                .filter((task) => terminal.has(task.status))
                .sort(
                  (left, right) =>
                    (right.status_changed_at ?? "").localeCompare(left.status_changed_at ?? "") ||
                    (right.created_at ?? "").localeCompare(left.created_at ?? "") ||
                    left.identifier.localeCompare(right.identifier),
                ),
            ]
          : scoped;
      const offset = Number(url.searchParams.get("offset") ?? 0) || 0;
      const limitText = url.searchParams.get("limit");
      const limit = limitText === null ? ordered.length : Number(limitText);
      return ok({
        tasks: ordered.slice(offset, offset + limit),
        total: scoped.length,
        active_total: activeTotal,
      });
    }
    const refOf = (prefix) => decodeURIComponent(path.slice(prefix.length).split("/")[0]);
    const readJsonBody = (done) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        try {
          done(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        } catch {
          done({});
        }
      });
    };
    // M6 · the two writes the Acceptance tab's send-back makes, in the order it
    // makes them. The real routes answer `{task, status}` and `{comment}`, and a
    // refusal is a non-2xx envelope; modelling the success shape is what lets
    // the client's optimistic status be replaced by the server's own record.
    if (req.method === "POST" && /^\/api\/v1\/tasks\/[^/]+\/comments$/.test(path)) {
      const ref = refOf("/api/v1/tasks/");
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      readJsonBody((body) => {
        if (!task) {
          res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", http: 404, message: "no such card" } }));
        }
        const comment = {
          id: `cm-write-${data.writes.length + 1}`,
          task_id: task.id,
          kind: body.kind ?? "discuss",
          author_kind: "human",
          author_id: "Terry",
          author: { id: "h1", display_name: "Terry", kind: "human" },
          body: body.body ?? "",
          refs: [],
          created_at: new Date().toISOString(),
        };
        (data.comments[task.identifier] ??= []).push(comment);
        data.writes.push({ verb: "comment", ref: task.identifier, body: comment.body });
        ok({ comment });
      });
      return;
    }
    if (req.method === "POST" && /^\/api\/v1\/tasks\/[^/]+\/move$/.test(path)) {
      const ref = refOf("/api/v1/tasks/");
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      readJsonBody((body) => {
        if (!task) {
          res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", http: 404, message: "no such card" } }));
        }
        const from = task.status;
        task.status = body.to;
        task.version = (task.version ?? 1) + 1;
        task.status_changed_at = new Date().toISOString();
        // TP-0242 — `acceptance_ready` is a server-derived field, so the
        // fixture's move emulation keeps the invariant the real board keeps:
        // only an `in_review` card can be ready. Without this, a card moved to
        // `done`/`in_progress` would still offer the acceptance acts the board
        // would no longer perform.
        if (task.status !== "in_review") task.acceptance_ready = false;
        // 0034 — `in_review → in_progress` starts a new delivery round. The probe
        // reads the round back, so it is the state machine's fact, not the
        // client's optimism, that the check records.
        if (from === "in_review" && body.to === "in_progress") {
          task.delivery_round = (task.delivery_round ?? 1) + 1;
        }
        data.writes.push({
          verb: "move",
          ref: task.identifier,
          from,
          to: body.to,
          delivery_round: task.delivery_round,
        });
        ok({ task, status: task.status });
      });
      return;
    }
    const commentsFor = /^\/api\/v1\/tasks\/([^/]+)\/comments$/.exec(path);
    if (commentsFor) return ok({ comments: data.comments[decodeURIComponent(commentsFor[1])] ?? [] });
    const activitiesFor = /^\/api\/v1\/tasks\/([^/]+)\/activities$/.exec(path);
    if (activitiesFor) {
      // Scoped to the card, like the real route: the Activity view reads one card
      // at a time and merges, so a fixture that answered every request with the
      // whole trail would make the ledger look right for the wrong reason.
      const ref = decodeURIComponent(activitiesFor[1]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      return ok({
        task_id: task?.id ?? ref,
        activities: data.activities.filter((activity) => activity.task_id === task?.id),
      });
    }
    // The board-wide trail (`GET /api/v1/activities`): the Activity view's
    // backfill reads one newest-first page and scopes it to the board's own
    // task set. Without this route the fixture's fallback answers `{}` and the
    // ledger looks legitimately empty.
    if (path === "/api/v1/activities") {
      const order = url.searchParams.get("order") === "asc" ? "asc" : "desc";
      const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
      const after = Number.parseInt(url.searchParams.get("after") ?? "", 10);
      // TP-0090 — the selected-task backfill. The real route accepts an
      // identifier or the internal id and 404s an unknown one; the mock answers
      // the same contract so the browser leg exercises the real merge path.
      const taskRef = url.searchParams.get("task_id");
      const task = taskRef ? data.tasks.find((entry) => entry.identifier === taskRef || entry.id === taskRef) : null;
      if (taskRef && !task) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", http: 404, message: "no such card" } }));
      }
      let rows = data.activities.filter(
        (activity) =>
          (!Number.isFinite(after) || activity.revision > after) &&
          (!taskRef || activity.task_id === task.id),
      );
      rows = [...rows].sort((a, b) =>
        order === "asc" ? a.revision - b.revision : b.revision - a.revision,
      );
      if (Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);
      return ok({ activities: rows });
    }
    // R14 ① — the real route's shape (`src/server/routes/relations.mjs` →
    // `{ relations: [...] }`, each row `relationToWire`: id/type/source/target).
    // Scoped to the card asked for, like `/activities`: the drawer renders the
    // rows a card *has*, so a fixture answering every ref with the whole table
    // would let the wrong card's edges look right.
    const relationsFor = /^\/api\/v1\/tasks\/([^/]+)\/relations$/.exec(path);
    // TP-0075 ③ — the drawer's add-only dependency box writes too. The real
    // route is the guard; the fixture keeps an edge in the **target's** bucket
    // (the card whose drawer reads `blocked_by`) and refuses one designated
    // source (TD-3) with the board's own `RELATION_CYCLE`, so the client's
    // refusal path — alert + toast — is driven rather than assumed.
    //
    // The refusal is answered **200** with the wire's `ok:false` envelope, the
    // branch the client actually takes (`services/api.js` reads `envelope.ok`,
    // not the status). A synthetic 422 would also make Chromium log "Failed to
    // load resource", which the main page's unfiltered zero-console-error gate
    // counts — the trap the M7 leg already records and avoids the same way.
    if (req.method === "POST" && relationsFor) {
      const ref = decodeURIComponent(relationsFor[1]);
      const source = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      readJsonBody((body) => {
        const target = data.tasks.find((entry) => entry.identifier === body.target || entry.id === body.target);
        if (!source || !target) {
          res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", http: 404, message: "no such card" } }));
        }
        if (source.identifier === "TD-3") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          return res.end(
            JSON.stringify({
              ok: false,
              error: { code: "RELATION_CYCLE", http: 422, message: "the fixture refuses this edge", details: { chain: "ancestors" } },
            }),
          );
        }
        const relation = {
          id: `rel-write-${(data.relationWrites = (data.relationWrites ?? 0) + 1)}`,
          type: body.type ?? "blocks",
          source: source.id,
          target: target.id,
          origin: body.origin ?? null,
          created_at: new Date().toISOString(),
        };
        (data.relations[target.id] ??= []).push(relation);
        ok({ relation });
      });
      return;
    }
    const relationsDelete = /^\/api\/v1\/tasks\/([^/]+)\/relations\/([^/]+)$/.exec(path);
    if (req.method === "DELETE" && relationsDelete) {
      const id = decodeURIComponent(relationsDelete[2]);
      let removed = null;
      for (const rows of Object.values(data.relations)) {
        const index = rows.findIndex((row) => String(row.id) === id);
        if (index !== -1) {
          removed = rows.splice(index, 1)[0];
          break;
        }
      }
      if (!removed) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", http: 404, message: "no such relation" } }));
      }
      return ok({ removed: true, relation: removed });
    }
    if (relationsFor) {
      const ref = decodeURIComponent(relationsFor[1]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      // The real route's keys, not just `relations`
      // (T-20261014-212017-4). The drawer's `depends_on` rows read
      // **`blocked_by`** — the edges pointing *at* this card, which is what the
      // card-schema `depends_on` means — so a fixture that answered only
      // `relations` would leave the control empty for the wrong reason. The
      // split is the route's own (`src/server/routes/relations.mjs` →
      // `commands.listRelations`), and the body itself is `relationsView` since
      // TP-0485 — the item read serves the same object, so it has one source.
      return ok({ task_id: task?.id ?? ref, ...relationsView(data, task) });
    }
    // The preview reads the same bytes endpoint a download does. Served outside
    // the JSON envelope, exactly like the real route (bytes in, bytes out), with
    // the row's own stored type as `content-type`.
    const contentFor = /^\/api\/v1\/attachments\/([^/]+)\/content$/.exec(path);
    if (contentFor) {
      const id = decodeURIComponent(contentFor[1]);
      const row = Object.values(data.attachments).flat().find((entry) => entry.id === id);
      const bytes = data.attachmentBytes[id];
      if (!row || !bytes) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", http: 404, message: "no stored content" } }));
        return;
      }
      res.writeHead(200, { "content-type": row.content_type, "content-length": bytes.length, "cache-control": "no-store" });
      res.end(bytes);
      return;
    }
    // T-20261014-212017-4 / G2 — the drawer's file list reads the `attachments`
    // **table** (`GET /api/v1/tasks/:ref/attachments`), never `task.meta`. The
    // fixture answers the same shape the route does, scoped to the card asked
    // for, so a card with no files is an empty list rather than a wrong one.
    const attachmentsFor = /^\/api\/v1\/tasks\/([^/]+)\/attachments$/.exec(path);
    if (attachmentsFor) {
      const ref = decodeURIComponent(attachmentsFor[1]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      return ok({ task_id: task?.id ?? ref, attachments: data.attachments[task?.id] ?? [] });
    }
    const supplementsFor = /^\/api\/v1\/tasks\/([^/]+)\/supplements$/.exec(path);
    if (supplementsFor && req.method === "GET") {
      return ok({ supplements: [], active_run: null });
    }
    // TP-0612 / TP-0614 — 7d role observability summary & board-wide sessions.
    // Matched ahead of `/api/v1/tasks/:ref` so `sessions` is never read as a ref.
    if (req.method === "GET" && path === "/api/v1/tasks/sessions/summary") {
      const nowMs = Date.now();
      return ok({
        window: url.searchParams.get("window") || "7d",
        since: new Date(nowMs - 7 * 86_400_000).toISOString(),
        until: new Date(nowMs).toISOString(),
        entries: data.sessionsSummary,
      });
    }
    if (req.method === "GET" && path === "/api/v1/sessions") {
      const owner = url.searchParams.get("owner");
      const status = url.searchParams.get("status");
      const list = data.boardSessions
        .filter((row) => (!owner || row.owner === owner) && (!status || row.status === status))
        .map((row) => {
          const task = data.tasks.find((entry) => entry.id === row.task_id);
          return {
            ...row,
            task_identifier: row.task_identifier ?? task?.identifier ?? null,
            task_title: row.task_title ?? task?.title ?? null,
          };
        });
      return ok({ sessions: list });
    }
    // v4 — the drawer's session trail and report family. Both are scoped to the
    // card asked for; a card with none answers `[]`, which is the empty state.
    const sessionsFor = /^\/api\/v1\/tasks\/([^/]+)\/sessions$/.exec(path);
    if (sessionsFor) {
      const ref = decodeURIComponent(sessionsFor[1]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      return ok({ sessions: data.sessions[task?.id] ?? [] });
    }
    const reportsFor = /^\/api\/v1\/tasks\/([^/]+)\/reports$/.exec(path);
    if (reportsFor) {
      const ref = decodeURIComponent(reportsFor[1]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      return ok({ reports: data.reports[task?.id] ?? [] });
    }
    // Resolve the task the caller actually asked for (by identifier or by id)
    // rather than always the first one. Answering every ref with the first
    // fixture card made the drawer *look* right while naming the wrong task —
    // the Activity view's rows land on this surface, so the ref has to resolve
    // for "the row opened the card it names" to mean anything — and the R12
    // drawer head has to be compared against the card that was pressed
    // (`design/fidelity-r12.md` §5 C-1): "one id renders whole in the drawer and
    // clamped on the card" is a relation between the *same* task's two render
    // points, which needs both ends to resolve to it. The `/comments` and
    // `/activities` sub-paths are matched above and never reach here; a sub-path
    // that does keeps the old shape.
    // The reopen verb the terminal drawer posts. It mutates the fixture row so
    // the returned record and the board agree; the suite's zero-console-error
    // rule means it must not fall through to the `ok({})` catch-all below.
    if (req.method === "POST" && /^\/api\/v1\/tasks\/[^/]+\/reopen$/.test(path)) {
      const ref = decodeURIComponent(path.slice("/api/v1/tasks/".length).split("/")[0]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref) ?? data.tasks[0];
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        // The probe always sends a reason; parsing keeps the handler shaped
        // like the real one rather than pretending the body is absent.
        try {
          JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          // A malformed body is refused by the real route; the probe never sends one.
        }
        if (task) {
          task.status = "todo";
          task.version = (task.version ?? 1) + 1;
          task.archived_at = null;
          task.delivery_round = (task.delivery_round ?? 1) + 1;
        }
        ok({ task, status: "todo" });
      });
      return;
    }
    // TP-0234 — the drawer's field writes are `PATCH /tasks/:ref`. The fixture
    // used to answer the read shape for every method, which was invisible until
    // a later full board re-read (`loadTasks()`) replaced the card with the
    // pre-edit row and the optimistic label vanished. Applying the body to the
    // in-memory row is what the route does, and it keeps the fixture honest for
    // any leg that writes and then re-reads.
    const taskPatch = /^\/api\/v1\/tasks\/([^/]+)$/.exec(path);
    if (req.method === "PATCH" && taskPatch) {
      const ref = decodeURIComponent(taskPatch[1]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref);
      readJsonBody((body) => {
        if (!task) {
          res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", http: 404, message: "no such card" } }));
        }
        for (const field of ["labels", "description", "priority", "status", "delivery_round", "slice_rounds", "max_rounds"]) {
          if (body[field] !== undefined) task[field] = body[field];
        }
        // The route resolves the name to the actor it names; storing the raw
        // string would hand later reads a shape the wire never serves.
        if (body.assignee !== undefined) {
          const actor = data.entries.find((entry) => entry.display_name === body.assignee);
          task.assignee = actor ? { id: actor.id, display_name: actor.display_name, kind: actor.kind } : null;
        }
        task.version = (task.version ?? 1) + 1;
        ok({ task });
      });
      return;
    }
    // TP-0485 — the item read (`GET /tasks/:ref`, TP-0475). Since the split the
    // drawer's `openDetail` takes the card **and** its five direct collections
    // from this one answer and reads nothing else, so this route must serve what
    // `task-view.mjs#taskDetail` serves: the card, its report waivers, and
    // comments/reports/relations/sessions/attachments scoped to the card. A
    // fixture answering only `{ task, report_waivers }` left `detail.sessions`
    // empty and hid the Sessions tab, which no click could then reach.
    const itemFor = /^\/api\/v1\/tasks\/([^/]+)$/.exec(path);
    if (req.method === "GET" && itemFor) {
      const ref = decodeURIComponent(itemFor[1]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref) ?? data.tasks[0];
      const requested = Number.parseInt(url.searchParams.get("comment_limit") ?? "", 10);
      // A malformed or negative bound is refused by the real route; the fixture
      // falls back to the route's default rather than 400, which no leg sends.
      const commentLimit =
        Number.isSafeInteger(requested) && requested >= 0 ? requested : ITEM_COMMENT_LIMIT_DEFAULT;
      return ok({ task, report_waivers: [], ...itemCollections(data, task, commentLimit) });
    }
    if (path.startsWith("/api/v1/tasks/")) {
      const ref = decodeURIComponent(path.slice("/api/v1/tasks/".length).split("/")[0]);
      const task = data.tasks.find((entry) => entry.identifier === ref || entry.id === ref) ?? data.tasks[0];
      return ok({ task, report_waivers: [] });
    }
    // One dictionary read since 0019: `assignees`/`reporters` merged into
    // `actors` (`src/core/storage/migrations/0019_actors.sql`), and the route
    // with them. The browser leg reads exactly this path in
    // `web/src/services/api.js` — answering it with the pre-merge paths would
    // fall through to the empty-envelope fallback below and render an empty
    // roster.
    if (path === "/api/v1/actors") return ok({ entries: data.entries });
    if (path === "/api/v1/labels") return ok({ labels: data.labels });
    if (path === "/api/v1/access") {
      const snapshot = () => ({
        token: data.access.token,
        token_file: "/fixture/token",
        config_file: "/fixture/.env",
        allow_list: { enabled: data.access.allow_list.enabled, cidrs: [...data.access.allow_list.cidrs] },
        source: data.access.source,
      });
      if (req.method === "GET") return ok(snapshot());
      if (req.method === "PUT") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          let body = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          } catch {
            res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
            return res.end(JSON.stringify({ ok: false, error: { code: "VALIDATION_FAILED", http: 400 } }));
          }
          const list = body.allow_list ?? {};
          data.access.allow_list = {
            enabled: list.enabled === true,
            cidrs: Array.isArray(list.cidrs) ? list.cidrs.map((entry) => String(entry).trim()) : [],
          };
          let rotated = false;
          if (body.rotate_token === true) {
            data.access.rotations += 1;
            data.access.token = `td_${String(data.access.rotations).padStart(64, "0")}`;
            rotated = true;
          }
          ok({ ...snapshot(), rotated });
        });
        return;
      }
    }
    if (path.startsWith("/api/v1/")) return ok({});

    const rel = normalize(path).replace(/^(\.\.[/\\])+/, "");
    let file = join(DIST, rel === "/" ? "index.html" : rel);
    if (!existsSync(file) || statSync(file).isDirectory() || !extname(file)) file = join(DIST, "index.html");
    if (!existsSync(file)) {
      res.writeHead(404);
      return res.end("not found");
    }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise({ server, port: server.address().port, data }));
  });
}

/* ----------------------------------------------------------- playwright */

/** Resolve an already-installed Playwright, or null. Never installs anything. */
export function resolvePlaywright() {
  const roots = [process.env.PLAYWRIGHT_ROOT, join(WEB, "node_modules"), process.cwd()].filter(Boolean);
  // Glob the nvm + standard global roots so the common host layouts are covered.
  for (const base of ["/usr/local/lib/node_modules", "/opt/homebrew/lib/node_modules"]) roots.push(base);
  try {
    const nvm = join(process.env.HOME ?? "", ".nvm/versions/node");
    if (existsSync(nvm)) for (const v of readdirSync(nvm)) roots.push(join(nvm, v, "lib/node_modules"));
  } catch {
    /* best-effort */
  }
  try {
    const root = spawnSync("npm", ["root", "-g"], { encoding: "utf8" });
    if (root.status === 0) roots.push(root.stdout.trim());
  } catch {
    /* npm absent — fine */
  }

  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    try {
      const require = createRequire(join(root, "noop.js"));
      return require("playwright");
    } catch {
      /* try the next root */
    }
  }
  return null;
}

/* ------------------------------------------------------ in-page evaluator */

/**
 * The DOM-layer evaluation, run inside the page. Mirrors `RULE_KINDS` in
 * `blocks.contract.mjs`. A `domain` rule skips an element that does not carry
 * the attribute at all — the contract's own data requires it (a human card's
 * hidden agent badge, a human roster option carry no `data-agent-platform`).
 */
export function evaluateRules(rules) {
  const doc = document;
  const withinAll = (within) => (within ? Array.from(doc.querySelectorAll(within)) : [doc]);
  /**
   * Resolve a custom property to a concrete value by letting the browser do it:
   * a colour probe painted with `var(--x)` reads back as the same string the
   * comparison side computes to, so a token check never compares a hex against
   * an `rgb()` (the trick the M1 checks below use for the accent).
   */
  const resolveVar = (name) => {
    const probe = doc.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;";
    probe.style.color = `var(${name})`;
    doc.body.appendChild(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  };
  /**
   * Count the tracks of a computed `grid-template-columns`. Splitting on
   * whitespace is wrong: a track may be `minmax(0px, 1fr)`, which contains a
   * space of its own. Only top-level separators count.
   */
  const trackCount = (value) => {
    let depth = 0;
    let count = 0;
    let inToken = false;
    for (const char of value.trim()) {
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      if (/\s/.test(char) && depth === 0) {
        if (inToken) count += 1;
        inToken = false;
      } else inToken = true;
    }
    return inToken ? count + 1 : count;
  };
  const out = [];
  for (let index = 0; index < rules.length; index++) {
    const { block, rule } = rules[index];
    const record = { index, block, kind: rule.kind, selector: rule.selector ?? null, probe: rule.probe ?? null, within: rule.within ?? null, ok: true, detail: "" };
    try {
      switch (rule.kind) {
        case "count": {
          for (const scope of withinAll(rule.within)) {
            const n = scope.querySelectorAll(rule.selector).length;
            if (rule.equals !== undefined && n !== rule.equals) { record.ok = false; record.detail = `count ${n} != ${rule.equals}`; break; }
            if (rule.min !== undefined && n < rule.min) { record.ok = false; record.detail = `count ${n} < ${rule.min}`; break; }
            if (rule.max !== undefined && n > rule.max) { record.ok = false; record.detail = `count ${n} > ${rule.max}`; break; }
          }
          break;
        }
        case "order": {
          const values = Array.from(doc.querySelectorAll(rule.selector)).map((el) => el.getAttribute(rule.attribute));
          if (JSON.stringify(values) !== JSON.stringify(rule.equals)) { record.ok = false; record.detail = JSON.stringify(values); }
          break;
        }
        case "sequence": {
          const values = Array.from(doc.querySelectorAll(rule.selector)).map((el) => Number(el.getAttribute(rule.attribute)));
          for (let i = 0; i < values.length; i++) {
            if (values[i] !== rule.from + i * rule.step) { record.ok = false; record.detail = `index ${i} = ${values[i]}`; break; }
          }
          break;
        }
        case "monotonic": {
          const values = Array.from(doc.querySelectorAll(rule.selector)).map((el) => Number(el.getAttribute(rule.attribute)));
          for (let i = 1; i < values.length; i++) {
            const bad = rule.direction === "non-increasing" ? values[i] > values[i - 1] : values[i] < values[i - 1];
            if (bad) { record.ok = false; record.detail = values.join(","); break; }
          }
          break;
        }
        case "domain": {
          const subset = rule.subset ?? rule.equals;
          const bad = Array.from(doc.querySelectorAll(rule.selector))
            .map((el) => el.getAttribute(rule.attribute))
            .filter((value) => value !== null && !subset.includes(value));
          if (bad.length) { record.ok = false; record.detail = `out-of-domain: ${[...new Set(bad)].join(",")}`; }
          break;
        }
        case "identical-hookset": {
          outer: for (const scope of withinAll(rule.within)) {
            const nodes = Array.from(scope.querySelectorAll(rule.selector));
            if (nodes.length === 0) continue;
            const sets = nodes.map((el) =>
              Array.from(el.attributes)
                .map((a) => a.name)
                .filter((n) => n.startsWith("data-"))
                .sort()
                .join("|"),
            );
            if (sets.some((s) => s !== sets[0])) { record.ok = false; record.detail = "hook sets differ"; break outer; }
          }
          break;
        }
        case "absent": {
          for (const scope of withinAll(rule.within)) {
            if (scope.querySelector(rule.selector)) { record.ok = false; record.detail = "present"; break; }
          }
          break;
        }
        // The browser layer's three probe kinds (see `PROBE GRAMMAR` in
        // blocks.contract.mjs): a computed value, a class set and a text value,
        // each read off whatever `rule.probe` matches.
        case "computed": {
          let nodes = Array.from(doc.querySelectorAll(rule.probe));
          if (rule.visible === true) nodes = nodes.filter((el) => getComputedStyle(el).display !== "none");
          if (nodes.length === 0) { record.ok = false; record.detail = `nothing matches ${rule.probe}`; break; }
          if (rule.count !== undefined && nodes.length !== rule.count) {
            record.ok = false;
            record.detail = `count ${nodes.length} != ${rule.count}`;
            break;
          }
          if (rule.property === undefined) break;
          const expected = rule.equalsVar !== undefined ? resolveVar(rule.equalsVar)
            : rule.notEqualsVar !== undefined ? resolveVar(rule.notEqualsVar)
            : undefined;
          // The px comparators are settled in Node (`px-assert.mjs`): the page
          // reports each matched node's raw computed value and whether it has a
          // layout box. `parseFloat` in here cannot tell `"auto"` (NaN ⇒ every
          // comparison false ⇒ silent pass) from a real length, nor `"100%"` (a
          // fake `100`) — T-20261016-130046-3.
          const pxComparators = rule.equalsPx !== undefined || rule.minPx !== undefined || rule.maxPx !== undefined;
          const pxReadings = [];
          for (const node of nodes) {
            const actual = getComputedStyle(node)[rule.property];
            const fail = (why) => { record.ok = false; record.detail = `${rule.property} = ${actual} ${why}`; };
            if (pxComparators) pxReadings.push({ value: actual, hasBox: node.isConnected && node.getClientRects().length > 0 });
            if (rule.equals !== undefined && actual !== rule.equals) { fail(`!= ${rule.equals}`); break; }
            if (rule.equalsVar !== undefined && actual !== expected) { fail(`!= var(${rule.equalsVar}) = ${expected}`); break; }
            if (rule.notEquals !== undefined && actual === rule.notEquals) { fail(`== ${rule.notEquals}`); break; }
            if (rule.notEqualsVar !== undefined && actual === expected) { fail(`== var(${rule.notEqualsVar}) = ${expected}`); break; }
            if (rule.contains !== undefined && !actual.includes(rule.contains)) { fail(`does not contain ${rule.contains}`); break; }
            if (rule.startsWith !== undefined && !actual.startsWith(rule.startsWith)) { fail(`does not start with ${rule.startsWith}`); break; }
            if (rule.endsWith !== undefined && !actual.endsWith(rule.endsWith)) { fail(`does not end with ${rule.endsWith}`); break; }
            if (rule.tokens !== undefined && trackCount(actual) !== rule.tokens) { fail(`is not ${rule.tokens} tracks`); break; }
            if (rule.differsFrom !== undefined) {
              const other = doc.querySelector(rule.differsFrom);
              if (!other || getComputedStyle(other)[rule.property] === actual) { fail(`is not distinguishable from ${rule.differsFrom}`); break; }
            }
          }
          if (pxReadings.length > 0) record.px = pxReadings;
          break;
        }
        case "classes": {
          const nodes = Array.from(doc.querySelectorAll(rule.probe));
          if (nodes.length === 0) { record.ok = false; record.detail = `nothing matches ${rule.probe}`; break; }
          const missing = new Set();
          for (const node of nodes) for (const name of rule.includes) if (!node.classList.contains(name)) missing.add(name);
          if (missing.size > 0) { record.ok = false; record.detail = `class list is missing ${[...missing].join(", ")}`; }
          break;
        }
        case "text": {
          const nodes = Array.from(doc.querySelectorAll(rule.probe));
          if (nodes.length === 0) { record.ok = false; record.detail = `nothing matches ${rule.probe}`; break; }
          for (const node of nodes) {
            const value = (node.textContent ?? "").trim();
            if (rule.equals !== undefined && value !== rule.equals) { record.ok = false; record.detail = `${JSON.stringify(value)} != ${JSON.stringify(rule.equals)}`; break; }
            if (rule.oneOf !== undefined && !rule.oneOf.includes(value)) { record.ok = false; record.detail = `${JSON.stringify(value)} is not one of ${rule.oneOf.join(" | ")}`; break; }
            if (rule.matches !== undefined && !new RegExp(rule.matches).test(value)) { record.ok = false; record.detail = `${JSON.stringify(value)} does not match /${rule.matches}/`; break; }
          }
          break;
        }
        default:
          record.detail = "not a dom rule";
      }
    } catch (err) {
      record.ok = false;
      record.detail = String(err);
    }
    out.push(record);
  }
  return out;
}

/* ------------------------------------------------------------------- main */

export async function run() {
  if (!existsSync(join(DIST, "index.html"))) throw Object.assign(new Error("web/dist is not built — run `npm -w web run build`"), { code: "SKIP" });
  const playwright = resolvePlaywright();
  if (!playwright) throw Object.assign(new Error("Playwright is not installed on this host"), { code: "SKIP" });

  const { server, port, data } = await startServer();
  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (err) {
    server.close();
    throw Object.assign(new Error(`could not launch Chromium: ${err.message}`), { code: "SKIP" });
  }

  try {
    // B19's Copy writes the real persisted token: grant the clipboard to the
    // harness so the assertion reads what the reader would paste.
    const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();

    /**
     * Run the in-page evaluator, then settle every px comparator in Node. The
     * page cannot judge them safely — see `web/scripts/px-assert.mjs` — so it
     * reports `record.px` readings and this folds them back into the records.
     */
    const evaluateRuleSet = async (rules) => applyPxVerdicts(await page.evaluate(evaluateRules, rules), rules);

    const consoleErrors = [];
    const pageErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    /**
     * The board's task reads. The board issues one `board=1&limit=100` first
     * page per status; the assertion below reads those requests from the wire,
     * not from the store's internal state.
     */
    const taskListRequests = [];
    page.on("request", (request) => {
      if (/(^|\/)api\/v1\/tasks\?/.test(request.url())) taskListRequests.push(request.url());
    });
    const boardSetFailures = [];

    /**
     * R9 ③ — the harness, not the app, is what lingers on a list read.
     *
     * The two list states are exclusive at every instant, which is only
     * observable *while* the read is in flight. The fixture API answers in a
     * couple of milliseconds, so the harness holds the request open with its own
     * route handler and samples inside the window. Nothing in `web/src` is slowed
     * down for the check, and the contract fixes the two states, never their
     * duration (`design/fidelity-r9.md` §5 C′5).
     */
    let tasksDelayMs = 0;
    await page.route("**/api/v1/tasks*", async (route) => {
      if (tasksDelayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, tasksDelayMs));
      await route.continue();
    });
    // The skeleton legs need the *other* two reads held open as well. Playwright's
    // `*` does not cross a `/`, so the task-list pattern above matches neither
    // the board-wide activity read nor the card read (only the list request, whose
    // `?project_id=` follows the path directly). The ledger backfills through
    // `GET /activities`; the drawer still reads per-card `/tasks/:ref/activities`.
    // Three knobs, four patterns.
    let activitiesDelayMs = 0;
    const holdActivities = async (route) => {
      if (activitiesDelayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, activitiesDelayMs));
      await route.continue();
    };
    await page.route("**/api/v1/activities*", holdActivities);
    await page.route("**/api/v1/tasks/*/activities*", holdActivities);
    let detailDelayMs = 0;
    await page.route("**/api/v1/tasks/*", async (route) => {
      if (detailDelayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, detailDelayMs));
      await route.continue();
    });

    /**
     * Enter the list view and wait for its read to land. Every `when: "list
     * view"` rule is about the `data` state — a sampling that landed inside the
     * `loading` window would read "nothing matches" for the row rules, which
     * says nothing about the app (R9 ③).
     */
    const waitForListSettled = () =>
      page.waitForFunction(
        () => document.querySelector("[data-list]")?.getAttribute("data-list-state") === "data",
        null,
        { timeout: 10_000 },
      );

    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-column]", { timeout: 8000 });
    await page.waitForTimeout(600);

    const boardRules = EVALUATED_RULES.filter((e) => !e.rule.when || e.rule.when === "board view").map((e) => ({ block: e.block, rule: e.rule }));
    const listRules = EVALUATED_RULES.filter((e) => e.rule.when === "list view").map((e) => ({ block: e.block, rule: e.rule }));
    const railRules = EVALUATED_RULES.filter((e) => e.rule.when === "rail").map((e) => ({ block: e.block, rule: e.rule }));
    const panelRules = EVALUATED_RULES.filter((e) => e.rule.when === "panel open").map((e) => ({ block: e.block, rule: e.rule }));
    // The `loading` half of R9 ③ — evaluated in its own section below, with the
    // read held open.
    const listLoadingRules = EVALUATED_RULES.filter((e) => e.rule.when === "list loading").map((e) => ({ block: e.block, rule: e.rule }));
    // R12x · B26 — the feed's rules are evaluated with the view **open**, in that
    // section below: at rest the ledger has not been read yet, so a row count
    // taken here would measure an empty feed rather than the contract.
    const activityRules = EVALUATED_RULES.filter((e) => e.rule.when === "activity view").map((e) => ({ block: e.block, rule: e.rule }));
    // R12x · B27 — the queue's rules are read with *that* view open, in the M1
    // section below (the two views are mutually exclusive, so it cannot be both).
    const waitingRules = EVALUATED_RULES.filter((e) => e.rule.when === "waiting view").map((e) => ({ block: e.block, rule: e.rule }));

    const boardResults = await evaluateRuleSet(boardRules);

    // The board pages by status: seven `board=1&limit=100` reads, one per
    // column, each keeping its own per-status order (active cards by weight,
    // done/canceled by finish time — TD-11 10-05 → TD-12 10-03 → TD-EVO-REV
    // 10-02 → TD-REV 10-01 → TD-10 09-28). The fixture's p1 has fewer than 100
    // cards per column, so every card loads and the queue banner stays down.
    const boardWorkingSet = await page.evaluate(() => {
      const columnIds = (status) =>
        [...document.querySelectorAll(`[data-column][data-status="${status}"] [data-card]`)].map((card) =>
          card.getAttribute("data-identifier"),
        );
      const first = document.querySelector("[data-card]");
      const banner = document.querySelector("[data-board-truncated]");
      return {
        firstStatus: first?.getAttribute("data-status") ?? null,
        done: columnIds("done"),
        canceled: columnIds("canceled"),
        bannerHidden: banner?.hidden === true,
        bannerKind: banner?.getAttribute("data-truncated-kind") ?? null,
        bannerTotal: banner?.getAttribute("data-truncated-total") ?? null,
      };
    });
    const boardReads = taskListRequests
      .map((url) => new URL(url))
      .filter((url) => url.searchParams.get("board") === "1");
    const boardStatuses = boardReads.map((url) => url.searchParams.getAll("status")[0]);
    boardSetFailures.push(
      ...(boardReads.length === 7 ? [] : [`the board issued ${boardReads.length} column reads, expected 7`]),
      ...(JSON.stringify([...boardStatuses].sort()) ===
      JSON.stringify(["backlog", "blocked", "canceled", "done", "in_progress", "in_review", "todo"])
        ? []
        : [`the board's column statuses are [${boardStatuses.join(", ")}]`]),
      ...(boardReads.every((url) => url.searchParams.get("limit") === "100" && url.searchParams.get("offset") === "0")
        ? []
        : ["a column read is not a first 100-card page"]),
      ...(boardWorkingSet.firstStatus !== null && !["done", "canceled"].includes(boardWorkingSet.firstStatus)
        ? []
        : [`the first card's status is ${boardWorkingSet.firstStatus}, expected an active one`]),
      ...(JSON.stringify(boardWorkingSet.done) === JSON.stringify(["TD-12", "TD-EVO-REV", "TD-REV", "TD-10"])
        ? []
        : [`the done column is [${boardWorkingSet.done.join(", ")}], expected [TD-12, TD-EVO-REV, TD-REV, TD-10]`]),
      ...(JSON.stringify(boardWorkingSet.canceled) === JSON.stringify(["TD-11"])
        ? []
        : [`the canceled column is [${boardWorkingSet.canceled.join(", ")}], expected [TD-11]`]),
      ...(boardWorkingSet.bannerHidden ? [] : ["the queue banner is visible on a fully-read board"]),
      ...(boardWorkingSet.bannerKind === "active"
        ? []
        : [`the banner's data-truncated-kind is ${boardWorkingSet.bannerKind}, expected active`]),
    );

    /**
     * Column paging — the real scroll path, not the store's unit test.
     *
     * p3's backlog holds 220 cards, so the first page is 100. Scrolling that
     * column's body to its end must fetch **its** next page (`status=backlog`,
     * `offset=100`) and no other column's, while the header badge already states
     * the server's total (220).
     */
    const switchBoardProject = async (name) => {
      await page.click("[data-project-switcher] > summary");
      await page.waitForTimeout(120);
      await page.click(`[data-project-option="${name}"]`);
    };
    await switchBoardProject("Site Refresh");
    await page.waitForFunction(
      () =>
        document.querySelector("[data-board-view]")?.getAttribute("data-view-loading") === "false" &&
        document.querySelectorAll('[data-column][data-status="backlog"] [data-card]').length === 100,
      null,
      { timeout: 15_000 },
    );
    const backlogBadge = await page.evaluate(() =>
      document.querySelector('[data-column][data-status="backlog"] [data-column-count]')?.textContent.trim(),
    );
    boardSetFailures.push(
      ...(backlogBadge === "220"
        ? []
        : [`the backlog badge reads ${JSON.stringify(backlogBadge)}, expected the server total 220`]),
    );
    const scrollReadsStart = taskListRequests.length;
    await page.evaluate(() => {
      const body = document.querySelector('[data-column][data-status="backlog"] [data-column-body]');
      body.scrollTop = body.scrollHeight;
    });
    await page.waitForFunction(
      () => document.querySelectorAll('[data-column][data-status="backlog"] [data-card]').length >= 200,
      null,
      { timeout: 15_000 },
    );
    const scrollReads = taskListRequests
      .slice(scrollReadsStart)
      .map((raw) => new URL(raw))
      .filter((url) => url.searchParams.get("project_id") === "p3" && url.searchParams.get("board") === "1");
    const backlogMore = scrollReads.filter(
      (url) => url.searchParams.getAll("status")[0] === "backlog" && url.searchParams.get("offset") === "100",
    );
    const otherMore = scrollReads.filter(
      (url) => url.searchParams.getAll("status")[0] !== "backlog" && url.searchParams.get("offset") !== "0",
    );
    const backlogCards = await page.evaluate(
      () => document.querySelectorAll('[data-column][data-status="backlog"] [data-card]').length,
    );
    boardSetFailures.push(
      ...(backlogMore.length === 1
        ? []
        : [`the backlog scroll issued ${backlogMore.length} offset=100 reads, expected 1`]),
      ...(backlogMore.every((url) => url.searchParams.get("limit") === "100")
        ? []
        : ["the backlog second page is not limit=100"]),
      ...(otherMore.length === 0
        ? []
        : [`the scroll also re-read ${otherMore.length} other column(s)`]),
      ...(backlogCards >= 200 && backlogCards <= 220
        ? []
        : [`the backlog column holds ${backlogCards} cards after the scroll, expected 200–220`]),
    );

    // Back to the populated project: every later leg reads p1.
    await switchBoardProject("MeerkatTaskPanel");
    await page.waitForFunction(
      () =>
        document.querySelector("[data-board-view]")?.getAttribute("data-view-loading") === "false" &&
        document.querySelector('[data-card][data-identifier="TD-1"]') !== null,
      null,
      { timeout: 15_000 },
    );

    /* TP-0440 — the card's platform badge reads the card's **own** assignee
     * snapshot (`assignee.kind`) and nothing else. On an agent card it states
     * the platform the snapshot names — and then carries that platform in
     * `data-agent-platform`, a closed design domain — or, when the assignment
     * recorded the generic `agent`, the generic marker with **no** platform
     * attribute. The text is never empty on an agent card, which is the live
     * board's defect this card fixes.
     *
     * The fixture carries both shapes (see `AGENT`). Its generic handle is
     * `assistant`, which the roster records as `agent` too, so the retired
     * `platformOf(name)` fallback resolved nothing: the old badge rendered an
     * empty pill, and the non-empty assertion below is the reproduction.
     */
    const cardBadgeFailures = [];
    const cardBadgeCheck = (ok, detail) => { if (!ok) cardBadgeFailures.push(detail); };
    const cardBadges = await page.evaluate(() =>
      [...document.querySelectorAll("[data-card]")].map((card) => {
        const badge = card.querySelector("[data-card-agent-badge]");
        return {
          identifier: card.getAttribute("data-identifier"),
          assigneeKind: card.getAttribute("data-assignee-kind"),
          assignee: card.getAttribute("data-assignee"),
          present: badge !== null,
          hidden: badge?.hidden ?? null,
          text: badge?.textContent?.trim() ?? null,
          platform: badge?.getAttribute("data-agent-platform") ?? null,
        };
      }),
    );
    const agentBadges = cardBadges.filter((card) => card.assigneeKind === "agent");
    const platformBadges = agentBadges.filter((card) => card.platform !== null);
    const genericBadges = agentBadges.filter((card) => card.platform === null);
    cardBadgeCheck(
      platformBadges.length > 0 && genericBadges.length > 0,
      `the board shows ${platformBadges.length} platform badge(s) and ${genericBadges.length} generic one(s), expected both`,
    );
    for (const card of agentBadges) {
      cardBadgeCheck(card.present, `${card.identifier} has no [data-card-agent-badge]`);
      cardBadgeCheck(card.hidden === false, `${card.identifier}'s agent badge is hidden`);
      cardBadgeCheck(
        typeof card.text === "string" && card.text.length > 0,
        `${card.identifier}'s agent badge text is empty`,
      );
    }
    for (const card of platformBadges) {
      cardBadgeCheck(
        DOMAINS.PLATFORM.includes(card.platform),
        `${card.identifier}'s data-agent-platform ${JSON.stringify(card.platform)} is outside the design domain`,
      );
      cardBadgeCheck(
        card.text === card.platform,
        `${card.identifier}'s badge reads ${JSON.stringify(card.text)}, expected its platform ${JSON.stringify(card.platform)}`,
      );
    }
    for (const card of genericBadges) {
      cardBadgeCheck(
        card.text === "agent",
        `${card.identifier}'s generic badge reads ${JSON.stringify(card.text)}, expected "agent"`,
      );
    }
    const humanBadge = cardBadges.find((card) => card.identifier === "PROJ-0007");
    cardBadgeCheck(
      humanBadge !== undefined && humanBadge.hidden === true && humanBadge.text === "" && humanBadge.platform === null,
      `the human card's badge is ${JSON.stringify(humanBadge)}, expected hidden, empty and platformless`,
    );
    // TP-0844 — claimed card TD-5 prefers `claimed_by_actor` (`antigravity`) over `assignee` (`codex`),
    // renders `.td-card-owner-claimed` and keeps claimer provenance in native `title`.
    const claimedCardCheck = await page.evaluate(() => {
      const card = document.querySelector('[data-card][data-identifier="TD-5"]');
      const owner = card?.querySelector(".td-card-owner");
      const badge = card?.querySelector("[data-card-agent-badge]");
      const role = card?.querySelector("[data-card-agent-role]");
      return {
        platform: badge?.getAttribute("data-agent-platform") ?? null,
        badgeText: badge?.textContent?.trim() ?? null,
        roleText: role?.textContent?.trim() ?? null,
        claimedClass: owner?.classList.contains("td-card-owner-claimed") ?? false,
        title: owner?.getAttribute("title") ?? "",
      };
    });
    cardBadgeCheck(
      claimedCardCheck.platform === "antigravity" &&
        claimedCardCheck.badgeText === "antigravity" &&
        claimedCardCheck.roleText === "jobs" &&
        claimedCardCheck.claimedClass === true &&
        claimedCardCheck.title.includes("jobs (antigravity)"),
      `TP-0844: claimed card TD-5 owner reads ${JSON.stringify(claimedCardCheck)}, expected antigravity/jobs with claimed border and title`,
    );

    /* TP-0260 — the live-session badge (`live_session`, a derived wire field).
     *
     * At rest exactly one card (TD-5) says `Live`; every other card carries no
     * badge, so the subtraction proves the `false` half rather than only the
     * happy path. The harness control route then closes the session the way the
     * board would — the row answers `live_session: false` and one unnamed
     * `session_closed` frame goes down the stream the app is already reading —
     * and the badge must leave without a reload.
     */
    const liveSessionFailures = [];
    const liveSessionCheck = (condition, detail) => {
      if (!condition) liveSessionFailures.push(detail);
    };
    try {
      const atRest = await page.evaluate(() => {
        const badges = [...document.querySelectorAll("[data-card-live]")];
        const card = badges[0]?.closest("[data-card]") ?? null;
        return {
          badges: badges.length,
          identifier: card?.getAttribute("data-identifier") ?? null,
          label: badges[0]?.querySelector("[data-card-live-label]")?.textContent?.trim() ?? null,
          ariaLabel: badges[0]?.getAttribute("aria-label") ?? null,
          dot: badges[0]?.querySelector("[data-card-live-dot]") !== null,
          liveCards: [...document.querySelectorAll("[data-card]")]
            .filter((el) => el.querySelector("[data-card-live]") !== null)
            .map((el) => el.getAttribute("data-identifier")),
        };
      });
      liveSessionCheck(atRest.badges === 1, `${atRest.badges} live badges on the board, expected exactly 1`);
      liveSessionCheck(atRest.identifier === "TD-5", `the live badge is on ${atRest.identifier}, expected TD-5`);
      liveSessionCheck(atRest.label === "Live", `the badge reads ${JSON.stringify(atRest.label)}, expected "Live"`);
      liveSessionCheck(
        atRest.ariaLabel === "Live session",
        `the badge's aria-label is ${JSON.stringify(atRest.ariaLabel)}, expected "Live session"`,
      );
      liveSessionCheck(atRest.dot, "the live badge carries no dot");
      liveSessionCheck(
        JSON.stringify(atRest.liveCards) === JSON.stringify(["TD-5"]),
        `the cards carrying a live badge are ${JSON.stringify(atRest.liveCards)}, expected ["TD-5"]`,
      );

      /* The same marker in its drawer seat — the card's head, ahead of every
       * other badge. It is the board badge one click away, so it wears the same
       * classes (and therefore the same ripple on its dot) and is gated on the same
       * derived field. The drawer stays open across the session close, because
       * the card refresh that clears the board badge must also patch the open
       * drawer's task: the two seats may not disagree.
       */
      await page.evaluate(() => {
        const card = [...document.querySelectorAll("[data-card]")].find(
          (el) => el.getAttribute("data-identifier") === "TD-5",
        );
        card?.querySelector("[data-card-title]")?.click();
      });
      try {
        await page.waitForSelector("[data-detail-drawer][data-state='open'] [data-detail-live]", { timeout: 5_000 });
      } catch {
        liveSessionCheck(false, "TD-5's drawer never drew its Live badge");
      }
      const drawerLive = await page.evaluate(() => {
        const badge = document.querySelector("[data-detail-drawer] [data-detail-live]");
        const chip = document.querySelector("[data-detail-drawer] [data-detail-status-chip]");
        const kind = document.querySelector("[data-detail-drawer] [data-detail-kind]");
        const readonly = document.querySelector("[data-detail-drawer] [data-detail-readonly]");
        const dot = badge?.querySelector("[data-detail-live-dot]") ?? null;
        const after = (first, second) =>
          first !== null && second !== null &&
          (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        return {
          present: badge !== null,
          label: badge?.querySelector("[data-detail-live-label]")?.textContent?.trim() ?? null,
          ariaLabel: badge?.getAttribute("aria-label") ?? null,
          dot: dot !== null,
          beforeEveryBadge: after(badge, chip) && after(badge, kind) && after(badge, readonly),
          dotAnimation: dot === null ? null : getComputedStyle(dot).animationName,
          waveAnimation: dot === null ? null : getComputedStyle(dot, "::after").animationName,
          waveContent: dot === null ? null : getComputedStyle(dot, "::after").content,
        };
      });
      liveSessionCheck(drawerLive.present, "TD-5's drawer carries no [data-detail-live] badge");
      liveSessionCheck(drawerLive.label === "Live", `the drawer badge reads ${JSON.stringify(drawerLive.label)}, expected "Live"`);
      liveSessionCheck(
        drawerLive.ariaLabel === "Live session",
        `the drawer badge's aria-label is ${JSON.stringify(drawerLive.ariaLabel)}, expected "Live session"`,
      );
      liveSessionCheck(drawerLive.dot, "the drawer badge carries no dot");
      liveSessionCheck(drawerLive.beforeEveryBadge, "the drawer's Live badge is not ahead of every other badge");
      // The dot is the anchor and must stay still; the wave is its `::after`.
      // A dot carrying the animation is the regression this leg exists to catch.
      liveSessionCheck(
        drawerLive.dotAnimation === "none",
        `the drawer badge's dot itself is animated (animation-name: ${JSON.stringify(drawerLive.dotAnimation)})`,
      );
      liveSessionCheck(
        typeof drawerLive.waveAnimation === "string" && drawerLive.waveAnimation !== "none",
        `the drawer badge's dot has no wave (::after animation-name: ${JSON.stringify(drawerLive.waveAnimation)})`,
      );
      liveSessionCheck(
        drawerLive.waveContent !== "none",
        `the drawer badge's dot has no rendered wave (::after content: ${JSON.stringify(drawerLive.waveContent)})`,
      );

      const closed = await page.evaluate(async () => {
        const response = await fetch("/__control/session-close", { method: "POST" });
        return response.ok;
      });
      liveSessionCheck(closed, "the fixture's session-close control refused");
      try {
        await page.waitForFunction(
          () => document.querySelectorAll("[data-card-live], [data-detail-live]").length === 0,
          null,
          { timeout: 5_000 },
        );
      } catch {
        liveSessionCheck(false, "the Live badge did not leave after the session_closed frame");
      }
      liveSessionCheck(
        await page.evaluate(
          () => document.querySelector('[data-card][data-identifier="TD-5"] [data-card-live]') === null,
        ),
        "TD-5 still carries the Live badge after its session closed",
      );
      liveSessionCheck(
        await page.evaluate(() => document.querySelector("[data-detail-live]") === null),
        "the open drawer kept its Live badge after the session closed",
      );
    } catch (err) {
      liveSessionFailures.push(`the live-session probe could not run: ${err.message}`);
    }
    // The probe opened TD-5's drawer; the suite continues on the board. Close it
    // even on a failure, or the next leg's click lands on the scrim.
    if (await page.evaluate(() => document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") !== "closed")) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
    }

    /* TP-0392 — the stall watchdog's notice (`task.stall`).
     *
     * TD-9 is the fixture's one marked card: a landing hold naming one dirty
     * path. The drawer must say why, which path and what to do, from the wire
     * field alone — the reason is the translated vocabulary word, the paths are
     * the record's, and the next step is the loop's own sentence. The
     * subtraction is the shared fixture: every other card carries `null`, so a
     * second card's drawer must render neither the badge nor the notice.
     */
    const stallFailures = [];
    const stallCheck = (condition, detail) => {
      if (!condition) stallFailures.push(detail);
    };
    try {
      // TP-0823 — card badge + filter pill visibility on the board.
      const boardStallBefore = await page.evaluate(() => {
        const card = (id) =>
          [...document.querySelectorAll("[data-board] [data-card]")].find(
            (el) => el.getAttribute("data-identifier") === id,
          );
        const td9 = card("TD-9");
        const td6 = card("TD-6");
        const td9Badge = td9?.querySelector("[data-card-stall]");
        const filterBtn = document.querySelector("[data-filter-stall]");
        return {
          totalCards: document.querySelectorAll("[data-board] [data-card]").length,
          td9Label: td9Badge?.querySelector("[data-card-stall-label]")?.textContent?.trim() ?? null,
          td9Title: td9Badge?.getAttribute("title") ?? null,
          td6HasBadge: td6?.querySelector("[data-card-stall]") !== null,
          filterCount: filterBtn?.querySelector("[data-filter-stall-count]")?.textContent?.trim() ?? null,
          filterPressed: filterBtn?.getAttribute("aria-pressed") ?? null,
        };
      });
      stallCheck(
        boardStallBefore.td9Label === "Landing paused",
        `TD-9 card badge reads ${JSON.stringify(boardStallBefore.td9Label)}, expected "Landing paused"`,
      );
      stallCheck(
        /1 file/.test(boardStallBefore.td9Title ?? "") && /4 retries/.test(boardStallBefore.td9Title ?? ""),
        `TD-9 card stall tooltip reads ${JSON.stringify(boardStallBefore.td9Title)}, expected file count and retry count`,
      );
      stallCheck(!boardStallBefore.td6HasBadge, "clean card TD-6 rendered a [data-card-stall] badge");
      stallCheck(
        boardStallBefore.filterCount === "1" && boardStallBefore.filterPressed === "false",
        `[data-filter-stall] initial state count=${boardStallBefore.filterCount} pressed=${boardStallBefore.filterPressed}`,
      );

      // Toggle [data-filter-stall] on -> only TD-9 remains; toggle off -> all cards return.
      const filtersWereHidden = await page.evaluate(
        () => document.querySelector("[data-filters]")?.hasAttribute("hidden") ?? false,
      );
      if (filtersWereHidden) {
        await page.click("[data-filter-toggle]");
        await page.waitForTimeout(100);
      }
      await page.click("[data-filter-stall]");
      await page.waitForTimeout(150);
      const boardStallFiltered = await page.evaluate(() => ({
        ids: [...document.querySelectorAll("[data-board] [data-card]")].map((el) => el.getAttribute("data-identifier")),
        pressed: document.querySelector("[data-filter-stall]")?.getAttribute("aria-pressed") ?? null,
      }));
      stallCheck(
        JSON.stringify(boardStallFiltered.ids) === JSON.stringify(["TD-9"]) && boardStallFiltered.pressed === "true",
        `[data-filter-stall] filtered cards=${JSON.stringify(boardStallFiltered.ids)} pressed=${boardStallFiltered.pressed}`,
      );
      await page.click("[data-filter-stall]");
      await page.waitForTimeout(150);
      const boardStallRestored = await page.evaluate(
        () => document.querySelectorAll("[data-board] [data-card]").length,
      );
      stallCheck(
        boardStallRestored === boardStallBefore.totalCards,
        `toggling [data-filter-stall] off left ${boardStallRestored} cards, expected ${boardStallBefore.totalCards}`,
      );
      if (filtersWereHidden) {
        await page.click("[data-filter-toggle]");
        await page.waitForTimeout(100);
      }

      await page.evaluate(() => {
        const card = [...document.querySelectorAll("[data-card]")].find(
          (el) => el.getAttribute("data-identifier") === "TD-9",
        );
        card?.querySelector("[data-card-title]")?.click();
      });
      try {
        await page.waitForSelector("[data-detail-drawer][data-state='open'] [data-detail-stall]", { timeout: 5_000 });
      } catch {
        stallCheck(false, "TD-9's drawer never drew its stall notice");
      }
      const stallNotice = await page.evaluate(() => {
        const box = document.querySelector("[data-detail-drawer] [data-detail-stall]");
        const badge = document.querySelector("[data-detail-drawer] [data-detail-stall-badge]");
        return {
          present: box !== null,
          inHeader: box?.closest(".td-drawer-head") !== null,
          inDetailsPanel: box?.closest('[data-detail-panel="details"]') !== null,
          reason: box?.querySelector("[data-detail-stall-reason]")?.textContent?.trim() ?? null,
          kind: box?.querySelector("[data-detail-stall-kind]")?.textContent?.trim() ?? null,
          duration: box?.querySelector("[data-detail-stall-duration]")?.textContent?.trim() ?? null,
          count: box?.querySelector("[data-detail-stall-count]")?.textContent?.trim() ?? null,
          code: box?.querySelector("[data-detail-stall-code]")?.textContent?.trim() ?? null,
          projectDir: box?.querySelector("[data-detail-stall-project-dir]")?.textContent?.trim() ?? null,
          // Verbatim: a porcelain line keeps its two status columns (" M …"),
          // and the notice repeats the record exactly rather than re-formatting
          // the evidence.
          paths: [...(box?.querySelectorAll("[data-detail-stall-paths] code") ?? [])].map(
            (el) => el.textContent,
          ),
          next: box?.querySelector("[data-detail-stall-next]")?.textContent?.trim() ?? null,
          command: box?.querySelector("[data-detail-stall-command]")?.textContent?.trim() ?? null,
          hasCopy: box?.querySelector("[data-detail-stall-copy]") !== null,
          badge: badge?.querySelector("[data-detail-stall-badge-label]")?.textContent?.trim() ?? null,
          ariaLabel: badge?.getAttribute("aria-label") ?? null,
        };
      });
      stallCheck(stallNotice.present, "TD-9's drawer carries no [data-detail-stall] notice");
      stallCheck(
        stallNotice.inHeader && !stallNotice.inDetailsPanel,
        "TD-9's [data-detail-stall] banner must live in .td-drawer-head, not inside the Details tab",
      );
      stallCheck(
        stallNotice.reason === "Landing paused",
        `the stall reason reads ${JSON.stringify(stallNotice.reason)}, expected "Landing paused"`,
      );
      stallCheck(
        stallNotice.kind === "Needs action",
        `the stall intervention tag reads ${JSON.stringify(stallNotice.kind)}, expected "Needs action"`,
      );
      stallCheck(Boolean(stallNotice.duration), "the stall banner omitted elapsed duration");
      stallCheck(
        stallNotice.count === "4 retries",
        `the stall retry count reads ${JSON.stringify(stallNotice.count)}, expected "4 retries"`,
      );
      stallCheck(
        stallNotice.code === "WORKSPACE_TARGET_BUSY",
        `the stall hold code reads ${JSON.stringify(stallNotice.code)}, expected "WORKSPACE_TARGET_BUSY"`,
      );
      stallCheck(
        (stallNotice.projectDir ?? "").includes("/repo/taskpanel"),
        `the stall project_dir reads ${JSON.stringify(stallNotice.projectDir)}, expected /repo/taskpanel`,
      );
      stallCheck(
        JSON.stringify(stallNotice.paths) === JSON.stringify([" M README.md"]),
        `the stall paths are ${JSON.stringify(stallNotice.paths)}, expected [" M README.md"]`,
      );
      stallCheck(
        /commit, stash or clean/.test(stallNotice.next ?? "") &&
          /integration branch/i.test(stallNotice.next ?? "") &&
          /Do not manually move/i.test(stallNotice.next ?? ""),
        `the next step reads ${JSON.stringify(stallNotice.next)}, expected localized WORKSPACE_TARGET_BUSY guidance`,
      );
      stallCheck(
        stallNotice.command === "cd /repo/taskpanel && git status" && stallNotice.hasCopy,
        `the stall command reads ${JSON.stringify(stallNotice.command)} (copy=${stallNotice.hasCopy})`,
      );
      stallCheck(
        stallNotice.badge === "Stalled",
        `the head badge reads ${JSON.stringify(stallNotice.badge)}, expected "Stalled"`,
      );
      stallCheck(
        stallNotice.ariaLabel === "Stalled",
        `the head badge's aria-label is ${JSON.stringify(stallNotice.ariaLabel)}, expected "Stalled"`,
      );

      // Switching to the Activity tab keeps the header stall banner visible.
      await page.click('[data-detail-drawer] [data-detail-tab="activity"]');
      await page.waitForTimeout(100);
      const stallOnActivityTab = await page.evaluate(() => {
        const box = document.querySelector("[data-detail-drawer] [data-detail-stall]");
        return {
          painted: !!box && box.getClientRects().length > 0,
          activeTab: document.querySelector('[data-detail-drawer] [data-detail-tab][aria-selected="true"]')?.getAttribute("data-detail-tab") ?? null,
        };
      });
      stallCheck(
        stallOnActivityTab.activeTab === "activity" && stallOnActivityTab.painted,
        `[data-detail-stall] must stay visible on the Activity tab (tab=${stallOnActivityTab.activeTab}, painted=${stallOnActivityTab.painted})`,
      );

      // Language switch (zh) updates drawer banner, card badge, and filter pill live; then restore en.
      await page.evaluate(() => document.querySelector('[data-lang-option="zh"]')?.click());
      await page.waitForTimeout(120);
      const stallZh = await page.evaluate(() => ({
        reason: document.querySelector("[data-detail-drawer] [data-detail-stall-reason]")?.textContent?.trim() ?? null,
        kind: document.querySelector("[data-detail-drawer] [data-detail-stall-kind]")?.textContent?.trim() ?? null,
        next: document.querySelector("[data-detail-drawer] [data-detail-stall-next]")?.textContent?.trim() ?? null,
        cardLabel: document.querySelector('[data-board] [data-card][data-identifier="TD-9"] [data-card-stall-label]')?.textContent?.trim() ?? null,
        filterText: document.querySelector("[data-filter-stall-text]")?.textContent?.trim() ?? null,
      }));
      stallCheck(
        stallZh.reason === "落地暂停" && stallZh.kind === "需人工介入",
        `zh stall header reads reason=${JSON.stringify(stallZh.reason)} kind=${JSON.stringify(stallZh.kind)}`,
      );
      stallCheck(
        /非合入分支/.test(stallZh.next ?? "") && /请勿手动移动卡片状态/.test(stallZh.next ?? ""),
        `zh guidance reads ${JSON.stringify(stallZh.next)}`,
      );
      stallCheck(
        stallZh.cardLabel === "落地暂停" && stallZh.filterText === "已卡住",
        `zh board stall reads card=${JSON.stringify(stallZh.cardLabel)} filter=${JSON.stringify(stallZh.filterText)}`,
      );
      await page.evaluate(() => document.querySelector('[data-lang-option="en"]')?.click());
      await page.waitForTimeout(120);

      // The subtraction: an unmarked card has neither marker.
      await page.evaluate(() => {
        const card = [...document.querySelectorAll("[data-card]")].find(
          (el) => el.getAttribute("data-identifier") === "TD-6",
        );
        card?.querySelector("[data-card-title]")?.click();
      });
      await page.waitForTimeout(300);
      const cleanCard = await page.evaluate(() => ({
        identifier: document.querySelector("[data-detail-identifier]")?.textContent?.trim() ?? null,
        notice: document.querySelector("[data-detail-drawer] [data-detail-stall]") !== null,
        badge: document.querySelector("[data-detail-drawer] [data-detail-stall-badge]") !== null,
      }));
      stallCheck(cleanCard.identifier === "TD-6", `the second card is ${cleanCard.identifier}, expected TD-6`);
      stallCheck(!cleanCard.notice, "a card with no stall still drew the notice");
      stallCheck(!cleanCard.badge, "a card with no stall still drew the badge");
    } catch (err) {
      stallFailures.push(`the stall probe could not run: ${err.message}`);
    }
    if (await page.evaluate(() => document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") !== "closed")) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
    }

    await page.click('[data-view="list"]');
    await waitForListSettled();
    await page.waitForTimeout(120);
    const listResults = await evaluateRuleSet(listRules);
    // The list's own geometry that a per-element rule cannot state: one dot per
    // status chip, and a rule *between* rows (the first draws no top edge).
    const listDetail = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-list-rows] [data-list-row]")];
      const topBorders = rows.map((row) => parseFloat(getComputedStyle(row).borderTopWidth));
      return {
        rows: rows.length,
        dotsPerChip: [...document.querySelectorAll("[data-list-status]")].map((cell) => cell.querySelectorAll(".td-status-dot").length),
        firstTopBorder: topBorders.at(0) ?? null,
        laterTopBorder: topBorders.at(1) ?? null,
      };
    });
    // TP-0823 — list row stall badge visibility on TD-9 (and absent on TD-6).
    const listStall = await page.evaluate(() => {
      const row = (id) =>
        [...document.querySelectorAll("[data-list-rows] [data-list-row]")].find(
          (el) => el.getAttribute("data-identifier") === id,
        );
      const td9Badge = row("TD-9")?.querySelector("[data-list-stall]");
      return {
        td9Label: td9Badge?.querySelector("[data-list-stall-label]")?.textContent?.trim() ?? null,
        td9Title: td9Badge?.getAttribute("title") ?? null,
        td6HasBadge: row("TD-6")?.querySelector("[data-list-stall]") !== null,
      };
    });
    stallCheck(
      listStall.td9Label === "Landing paused" && /1 file/.test(listStall.td9Title ?? ""),
      `list view TD-9 stall badge reads label=${JSON.stringify(listStall.td9Label)} title=${JSON.stringify(listStall.td9Title)}`,
    );
    stallCheck(!listStall.td6HasBadge, "list view clean row TD-6 rendered a [data-list-stall] badge");

    // TP-0844 — list view prefers claimed_by_actor + platform badge and syncs `<template data-list-row-template>`.
    const listClaimed = await page.evaluate(() => {
      const td5 = [...document.querySelectorAll("[data-list-rows] [data-list-row]")].find(
        (el) => el.getAttribute("data-identifier") === "TD-5",
      );
      const cell = td5?.querySelector("[data-list-assignee]");
      const badge = cell?.querySelector("[data-agent-platform]");
      const name = cell?.querySelector(".td-list-owner-name");
      const tpl = document.querySelector("template[data-list-row-template]");
      const tplRoot = tpl?.content?.childElementCount ? tpl.content : tpl;
      const tplCell = tplRoot?.querySelector("[data-list-assignee]") ?? null;
      return {
        platform: badge?.getAttribute("data-agent-platform") ?? null,
        badgeText: badge?.textContent?.trim() ?? null,
        nameText: name?.textContent?.trim() ?? null,
        claimedClass: cell?.classList.contains("td-list-owner-claimed") ?? false,
        title: cell?.getAttribute("title") ?? "",
        templateHasOwner: Boolean(tplCell?.classList.contains("td-list-owner")),
        templateHasName: Boolean(tplCell?.querySelector(".td-list-owner-name")),
      };
    });
    cardBadgeCheck(
      listClaimed.platform === "antigravity" &&
        listClaimed.badgeText === "antigravity" &&
        listClaimed.nameText === "jobs" &&
        listClaimed.claimedClass === true &&
        listClaimed.title.includes("jobs (antigravity)") &&
        listClaimed.templateHasOwner === true &&
        listClaimed.templateHasName === true,
      `TP-0844: list view claimed owner reads ${JSON.stringify(listClaimed)}, expected antigravity/jobs + synced row template`,
    );

    /* TP-0094 — the list is a **server-paged** reading of its own.
     *
     * p3 owns 250 cards, so its first page (200) is not the whole set. The
     * search needle is at index 249: a server-side `q` is the only way to surface
     * it before "show more", which is the assertion that proves the list is not
     * filtering the page it already holds. Priority and label are pushed down
     * too, and the request carries them. The leg leaves the app on p1, in the
     * list view, exactly where the suite found it.
     */
    const listPagingFailures = [];
    const listPagingCheck = (condition, detail) => {
      if (!condition) listPagingFailures.push(detail);
    };
    try {
      const pickProject = async (name) => {
        await page.click("[data-project-switcher] > summary");
        await page.waitForTimeout(150);
        await page.click(`[data-project-option="${name}"]`);
      };
      const listSnapshot = () =>
        page.evaluate(() => ({
          state: document.querySelector("[data-list]")?.getAttribute("data-list-state") ?? null,
          rows: document.querySelectorAll("[data-list-rows] [data-list-row]").length,
          morePresent: document.querySelector("[data-list-more]") !== null,
          moreHidden: document.querySelector("[data-list-more]")?.hidden ?? null,
          countText: document.querySelector("[data-filter-count]")?.textContent.trim() ?? "",
        }));
      // Wait for a row with the project's own identifier prefix, not merely for
      // "some row": the previous project's rows are on screen until the reset
      // lands, and a state-only wait could sample them.
      const waitForList = (prefix) =>
        page.waitForFunction(
          (wanted) =>
            document.querySelector("[data-list]")?.getAttribute("data-list-state") === "data" &&
            document.querySelector(
              `[data-list-rows] [data-list-row][data-identifier^="${wanted}"]`,
            ) !== null,
          prefix,
          { timeout: 10_000 },
        );

      await pickProject("Site Refresh");
      await waitForList("SR-");
      await page.waitForTimeout(150);
      const firstPage = await listSnapshot();
      listPagingCheck(firstPage.rows === 200, `p3 first page holds ${firstPage.rows} rows, expected 200`);
      listPagingCheck(
        firstPage.morePresent && firstPage.moreHidden === false,
        "p3 [data-list-more] is not visible after the first page",
      );
      listPagingCheck(
        firstPage.countText.includes("200") && firstPage.countText.includes("250"),
        `p3 count reads ${JSON.stringify(firstPage.countText)}, expected the loaded/total pair 200/250`,
      );
      const p3ListRead = taskListRequests
        .map((raw) => new URL(raw))
        .find(
          (url) =>
            url.searchParams.get("project_id") === "p3" &&
            url.searchParams.get("limit") === "200",
        );
      listPagingCheck(p3ListRead !== undefined, "the list never requested p3 with limit=200");
      listPagingCheck(
        p3ListRead?.searchParams.get("board") === null,
        "the list read carried board=1; it must be the list's own read",
      );

      // The needle (index 249) is beyond the first page. Search before "show
      // more": only a server-side `q` can return it.
      await page.fill("[data-search-input]", "SR-NEEDLE");
      await page.waitForTimeout(500);
      const searched = await listSnapshot();
      listPagingCheck(searched.rows === 1, `server-side search returned ${searched.rows} rows, expected 1`);
      await page.fill("[data-search-input]", "");
      await page.waitForTimeout(500);

      await page.click("[data-list-more]");
      await page.waitForTimeout(400);
      const wholePage = await listSnapshot();
      listPagingCheck(wholePage.rows === 250, `after show more the list holds ${wholePage.rows} rows, expected 250`);
      listPagingCheck(wholePage.moreHidden === true, "[data-list-more] is still visible at the end of the set");

      // Priority + label are server-side: each reaches the request and narrows
      // the set before the page is cut.
      await page.click("[data-filter-priority] > summary");
      await page.waitForTimeout(120);
      await page.click('[data-filter-priority-option][data-priority-value="urgent"]');
      await page.waitForTimeout(400);
      await page.click("[data-filter-label] > summary");
      await page.waitForTimeout(120);
      await page.click('[data-filter-label-option][data-label-value="design"]');
      await page.waitForTimeout(400);
      const narrowed = await listSnapshot();
      const narrowedRead = [...taskListRequests]
        .reverse()
        .map((raw) => new URL(raw))
        .find((url) => url.searchParams.get("project_id") === "p3");
      listPagingCheck(
        narrowed.rows > 0 && narrowed.rows < 250,
        `priority+label narrowed the list to ${narrowed.rows} rows, expected a non-empty subset`,
      );
      listPagingCheck(
        narrowedRead?.searchParams.get("priority") === "urgent",
        "the priority filter never reached the list read",
      );
      listPagingCheck(
        narrowedRead?.searchParams.get("label") === "design",
        "the label filter never reached the list read",
      );

      await page.click("[data-filter-clear]");
      await page.waitForTimeout(500);
      const cleared = await listSnapshot();
      listPagingCheck(cleared.rows === 200, `clearing the filters left ${cleared.rows} rows, expected the first page (200)`);

      // Back to the populated project, so every later section reads p1.
      await pickProject("MeerkatTaskPanel");
      await waitForList("TD-");
      await page.waitForTimeout(150);
      const backOnP1 = await listSnapshot();
      // TP-0352 adds TD-EVO-REV to p1; since TP-0261 a review card is an
      // ordinary list row, so p1's list is 21 rows.
      listPagingCheck(backOnP1.rows === 21, `p1's list holds ${backOnP1.rows} rows, expected 21`);

      // TP-0235 round 2 — a Kind press is a **server** read on the list: the
      // view's watcher used to carry its own filter list without Kind, so
      // `queryFor()` changed and no GET was issued. The fixture applies `kind=`,
      // so the new first page is asserted on the wire and the rows are the
      // narrowed set.
      await page.click("[data-filter-kind] > summary");
      await page.waitForTimeout(80);
      await page.click('[data-filter-kind-option][data-kind-value="evolution"]');
      await page.waitForTimeout(500);
      const kindListRead = [...taskListRequests]
        .reverse()
        .map((raw) => new URL(raw))
        .find((url) => url.searchParams.get("kind") === "evolution");
      const kindRows = await page.evaluate(() =>
        [...document.querySelectorAll("[data-list-rows] [data-list-row]")].map((row) =>
          row.getAttribute("data-identifier"),
        ),
      );
      listPagingCheck(kindListRead !== undefined, "a Kind press issued no /api/v1/tasks read");
      listPagingCheck(
        kindListRead?.searchParams.get("offset") === "0" && kindListRead?.searchParams.get("project_id") === "p1",
        `the Kind read is ${kindListRead ? kindListRead.search : "(none)"}, expected p1's first page`,
      );
      listPagingCheck(
        JSON.stringify(kindRows) === JSON.stringify(["TD-EVO"]),
        `Kind → Evolution left ${kindRows.join(",")} in the list`,
      );

      // …and the bar Clear is a read too, without the Kind: a Kind-only filter
      // must not leave the rows narrowed.
      await page.click("[data-filters] [data-filter-clear]");
      await page.waitForTimeout(500);
      const clearedByKind = await listSnapshot();
      listPagingCheck(clearedByKind.rows === 21, `the bar Clear left ${clearedByKind.rows} rows, expected 21`);
      const clearListRead = [...taskListRequests]
        .reverse()
        .map((raw) => new URL(raw))
        .find((url) => url.searchParams.get("project_id") === "p1" && url.searchParams.get("limit") === "200");
      listPagingCheck(
        clearListRead !== undefined && clearListRead.searchParams.get("kind") === null,
        "the Clear reload still carried a Kind",
      );
    } catch (err) {
      listPagingFailures.push(`the paging leg could not run: ${err.message}`);
    }

    const geometry = await page.evaluate(() => {
      const de = document.documentElement;
      return {
        columns: document.querySelectorAll("[data-column]").length,
        cards: document.querySelectorAll("[data-card]").length,
        noHorizontalOverflow: de.scrollWidth <= de.clientWidth + 1,
        scrollWidth: de.scrollWidth,
        clientWidth: de.clientWidth,
      };
    });

    // --- interaction smoke: drawer, theme cycle, language switch ---------------
    await page.click('[data-view="board"]');
    await page.waitForTimeout(120);
    await page.click("[data-card]");
    await page.waitForTimeout(250);
    const drawerOpen = await page.evaluate(() => {
      const drawer = document.querySelector("[data-detail-drawer]");
      const title = document.querySelector("[data-detail-title]")?.textContent?.trim() ?? "";
      const session = document.querySelector("[data-detail-agent-session]");
      // R7 ④ — the close button's *relations*: same flex row as the identifier,
      // level with it on the centre line, flush with that row's inline end and
      // above the title. `getComputedStyle().marginInlineStart` cannot be
      // asserted as `auto` (the browser resolves it to the used px value,
      // R7-2), so the "pushed right" half is measured as geometry.
      const close = document.querySelector("[data-detail-close]");
      const identifier = document.querySelector("[data-detail-identifier]");
      const titleEl = document.querySelector("[data-detail-title]");
      const row = close?.parentElement ?? null;
      const closeRect = close?.getBoundingClientRect() ?? null;
      const identRect = identifier?.getBoundingClientRect() ?? null;
      const rowRect = row?.getBoundingClientRect() ?? null;
      const centreY = (rect) => (rect.top + rect.bottom) / 2;
      const glyph = close?.querySelector("svg.td-icon") ?? null;
      return {
        // R14 §2.1 / §8 U4 — `data-state` is the drawer's *only* state source.
        // The probe used to also report `hasAttribute("hidden")`; that attribute
        // is gone from the `aside` (the closed face is `translateX(100%)` +
        // `visibility: hidden`, the prototype's own pair), so the reading could
        // only ever have been `false` and distinguished nothing. The scrim keeps
        // its `hidden`, and the closed/open relation is read off `data-state`
        // here and off the scrim's own attribute where that half is asserted.
        state: drawer?.getAttribute("data-state") ?? null,
        title,
        agentSessionHook: session !== null,
        r7: {
          sameParent: close !== null && identifier !== null && close.parentElement === identifier.parentElement,
          rowDirection: row ? getComputedStyle(row).flexDirection : null,
          rowDisplay: row ? getComputedStyle(row).display : null,
          centerDelta: closeRect && identRect ? Math.abs(centreY(closeRect) - centreY(identRect)) : null,
          rightDelta: closeRect && rowRect ? Math.abs(rowRect.right - closeRect.right) : null,
          closeTop: closeRect?.top ?? null,
          titleTop: titleEl?.getBoundingClientRect().top ?? null,
          path: glyph?.querySelector("path")?.getAttribute("d") ?? null,
          glyphWidth: glyph ? glyph.getBoundingClientRect().width : null,
        },
      };
    });

    // The status combo keeps its seven rows but only the human-facing targets
    // of the card's current status are selectable. TD-1 is `backlog`, so only
    // `todo` and `canceled` are enabled (the current row is not a target).
    const statusOptions = await page.evaluate(() =>
      [...document.querySelectorAll("[data-detail-status-option]")].map((el) => ({
        value: el.getAttribute("data-status-value"),
        disabled: el.disabled === true,
      })),
    );

    /* ---- v4 — the drawer's seven tabs and the session trail ---------------
       Measured on the open drawer (TD-1), then returned to Details so every
       rule below sees the face it was written against. The fixture's TD-1 is an
       agent card with two sessions and two reports, so the Sessions tab is
       visible and its trail has real rows. */
    const drawerTabsFailures = [];
    const drawerTabsCheck = (ok, message) => { if (!ok) drawerTabsFailures.push(message); };

    /* The drawer's compact buttons are the prototype's 22px `.btn-xs` and the
       32px `.td-iconbtn` — daisyUI's own `.btn-xs` is 24px, and the 2px gap was
       the reported misalignment on the Description Save/Cancel pair and the
       Attachments Upload button. Measured in the open drawer, before the tab
       probes move focus. */
    const compactButtons = await page.evaluate(() => {
      const read = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const c = getComputedStyle(el);
        return {
          w: Math.round(r.width),
          h: Math.round(r.height),
          height: c.height,
          minHeight: c.minHeight,
          font: c.fontSize,
          weight: c.fontWeight,
          bg: c.backgroundColor,
          borderColor: c.borderTopColor,
        };
      };
      const readGlyph = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height) };
      };
      return {
        upload: read("[data-attachment-upload]"),
        edit: read("[data-detail-description-edit]"),
        editGlyph: readGlyph("[data-detail-description-edit] svg"),
      };
    });
    drawerTabsCheck(
      compactButtons.upload?.height === "22px" && compactButtons.upload?.minHeight === "22px" &&
        compactButtons.upload?.font === "11px" && compactButtons.upload?.weight === "500" &&
        compactButtons.upload?.bg === "rgb(255, 255, 255)" &&
        compactButtons.upload?.borderColor === "rgb(207, 213, 217)",
      `Upload is ${compactButtons.upload?.height}/${compactButtons.upload?.minHeight} at ${compactButtons.upload?.font}/${compactButtons.upload?.weight}, ` +
        `bg ${compactButtons.upload?.bg}, border ${compactButtons.upload?.borderColor}; expected the design's 22px surface outline`,
    );
    drawerTabsCheck(
      compactButtons.edit?.w === 32 && compactButtons.edit?.h === 32,
      `the Description edit control is ${compactButtons.edit?.w}×${compactButtons.edit?.h}, expected 32×32`,
    );
    /* The prototype's `.td-icon` is 16×16 (`design/prototype/src/input.css`);
       without a size utility the SVG takes its 300px intrinsic width and flex-
       shrinks to ~30px inside the 32px box, which is what read as "too big". */
    drawerTabsCheck(
      compactButtons.editGlyph?.w === 16 && compactButtons.editGlyph?.h === 16,
      `the Description edit glyph is ${compactButtons.editGlyph?.w}×${compactButtons.editGlyph?.h}, expected 16×16`,
    );
    await page.click("[data-detail-description-edit]");
    await page.waitForTimeout(200);
    const descActions = await page.evaluate(() => {
      const read = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const c = getComputedStyle(el);
        return {
          h: Math.round(r.height),
          height: c.height,
          minHeight: c.minHeight,
          font: c.fontSize,
          weight: c.fontWeight,
          bg: c.backgroundColor,
          borderColor: c.borderTopColor,
        };
      };
      return { row: read(".td-desc-actions"), save: read("[data-detail-description-save]"), cancel: read("[data-detail-description-cancel]") };
    });
    drawerTabsCheck(
      descActions.save?.height === "22px" && descActions.cancel?.height === "22px" &&
        descActions.save?.font === "11px" && descActions.row?.h === 39,
      `Save/Cancel are ${descActions.save?.height}/${descActions.cancel?.height} in a ${descActions.row?.h}px row, expected 22px each in 39px`,
    );
    drawerTabsCheck(
      descActions.save?.weight === "500" && descActions.save?.bg === "rgb(245, 246, 247)",
      `Save is ${descActions.save?.weight}/${descActions.save?.bg}, expected the design's 500-weight base button`,
    );
    drawerTabsCheck(
      descActions.cancel?.weight === "500" && descActions.cancel?.bg === "rgb(255, 255, 255)" &&
        descActions.cancel?.borderColor === "rgb(207, 213, 217)",
      `Cancel is ${descActions.cancel?.weight}/${descActions.cancel?.bg}/${descActions.cancel?.borderColor}, expected the design's surface outline`,
    );
    await page.click("[data-detail-description-cancel]");
    await page.waitForTimeout(150);

    const tabsRead = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll("[data-detail-tab]")];
      const sessionsTab = document.querySelector('[data-detail-tab="sessions"]');
      const sessionsPanel = document.querySelector('[data-detail-panel="sessions"]');
      const detailsPanel = document.querySelector('[data-detail-panel="details"]');
      return {
        count: tabs.length,
        order: tabs.map((t) => t.getAttribute("data-detail-tab")),
        selected: tabs.filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.getAttribute("data-detail-tab")),
        sessionsShown: sessionsTab ? !sessionsTab.hidden && getComputedStyle(sessionsTab).display !== "none" : false,
        sessionsInDetails: !!detailsPanel?.querySelector("[data-detail-agent-session]"),
        sessionsInSessions: !!sessionsPanel?.querySelector("[data-detail-agent-session]"),
      };
    });
    drawerTabsCheck(tabsRead.count === 7, `seven tabs expected, read ${tabsRead.count}`);
    drawerTabsCheck(
      tabsRead.order.join(",") === "details,relations,activity,reports,acceptance,leftovers,sessions",
      `tab order is ${tabsRead.order.join("/")}`,
    );
    drawerTabsCheck(tabsRead.selected.join(",") === "details", `the drawer opens on ${tabsRead.selected.join("/")}, expected details`);
    drawerTabsCheck(tabsRead.sessionsShown, "the Sessions tab is hidden on a card that carries sessions");
    drawerTabsCheck(
      !tabsRead.sessionsInDetails && tabsRead.sessionsInSessions,
      `the session section is in Details=${tabsRead.sessionsInDetails} and Sessions=${tabsRead.sessionsInSessions}`,
    );

    await page.click('[data-detail-tab="sessions"]');
    await page.waitForTimeout(120);
    const trailRead = await page.evaluate(() => ({
      selected: [...document.querySelectorAll("[data-detail-tab]")].filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.getAttribute("data-detail-tab")),
      visiblePanels: [...document.querySelectorAll("[data-detail-panel]")].filter((p) => !p.hidden).map((p) => p.getAttribute("data-detail-panel")),
      ids: [...document.querySelectorAll("[data-detail-agent-session-body] [data-agent-session-id]")].map((e) => e.textContent.trim()),
      statuses: [...document.querySelectorAll("[data-detail-agent-session-body] [data-session-status]")].map((e) => e.getAttribute("data-session-status")),
      goals: [...document.querySelectorAll("[data-detail-agent-session-body] [data-session-goal]")].map((e) => e.textContent.trim()),
    }));
    drawerTabsCheck(
      trailRead.selected.join(",") === "sessions" && trailRead.visiblePanels.join(",") === "sessions",
      `opening Sessions selected ${trailRead.selected.join("/")} and showed ${trailRead.visiblePanels.join("/")}`,
    );
    drawerTabsCheck(
      trailRead.ids.length === 2 && trailRead.statuses.join(",") === "running,closed",
      `trail rows ${trailRead.ids.length} / ${trailRead.statuses.join("/")}`,
    );
    drawerTabsCheck(
      trailRead.goals.join("|") === "implement the session goal field|review the drawer ordering",
      `session goals read ${JSON.stringify(trailRead.goals)}`,
    );

    /* TP-0416 · TP-0418 — the shipped telemetry strip (B16). Each trail row
       carries a `[data-session-telemetry]` definition list of Model / Tokens /
       Time / Skills; the fixture gives the running Pi row a single model, the
       input counter only and the role skill, and the closed Claude row a
       two-model set, every token counter and six skills (five chips and `+1`).
       A row with no telemetry would carry no strip at all. */
    const telemetryRead = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-detail-agent-session-body] [data-agent-session]")];
      return rows.map((row) => {
        const strip = row.querySelector("[data-session-telemetry]");
        const chips = [...row.querySelectorAll("[data-session-skill]")];
        return {
          status: row.querySelector("[data-session-status]")?.getAttribute("data-session-status") ?? "",
          hasStrip: strip !== null,
          labels: strip ? [...strip.querySelectorAll("dt")].map((dt) => dt.textContent.trim()) : [],
          model: row.querySelector("[data-session-model]")?.textContent?.trim() ?? null,
          modelTitle: row.querySelector("[data-session-model]")?.getAttribute("title") ?? "",
          tokens: row.querySelector("[data-session-tokens]")?.textContent?.trim() ?? "",
          tokensTitle: row.querySelector("[data-session-tokens]")?.getAttribute("title") ?? "",
          duration: row.querySelector("[data-session-duration]")?.textContent?.trim() ?? "",
          skills: row.querySelector("[data-session-skills]")?.textContent?.trim() ?? "",
          chips: chips.map((chip) => ({
            text: chip.textContent.trim(),
            sources: chip.getAttribute("data-skill-sources") ?? "",
            title: chip.getAttribute("title") ?? "",
          })),
          missing: [...row.querySelectorAll("[data-session-missing]")].map((el) => ({
            text: el.textContent.trim(),
            title: el.getAttribute("title") ?? "",
          })),
          durationMissing: [...row.querySelectorAll("[data-session-duration] [data-session-missing]")].map((el) => ({
            text: el.textContent.trim(),
            title: el.getAttribute("title") ?? "",
          })),
        };
      });
    });
    const [runningRow, closedRow] = telemetryRead;
    drawerTabsCheck(
      telemetryRead.every((row) => row.hasStrip),
      `a trail row without a telemetry strip: ${JSON.stringify(telemetryRead.map((row) => row.hasStrip))}`,
    );
    drawerTabsCheck(
      JSON.stringify(runningRow?.labels) === JSON.stringify(["Model", "Tokens", "Time", "Skills"]),
      `strip labels read ${JSON.stringify(runningRow?.labels)}, expected Model/Tokens/Time/Skills`,
    );
    /* TP-0417 · P2 / TP-0418 · P3 / TP-0483 — the Tokens row: the counters
       split (never one scalar total), and no cost estimate; the exact four
       counters and the token source ride the row's title. The fixture still
       feeds `cost_usd: 1.23`, so the assertion proves the row ignores it. */
    drawerTabsCheck(
      ["187.8k", "132.2k", "43.5M"].every((part) => (closedRow?.tokens ?? "").includes(part)),
      `the closed row's tokens read ${JSON.stringify(closedRow?.tokens)}, expected 187.8k in · 132.2k out · 43.5M cached`,
    );
    drawerTabsCheck(
      !/\$|est\./.test(closedRow?.tokens ?? ""),
      `the closed row's tokens still show a cost estimate: ${JSON.stringify(closedRow?.tokens)}`,
    );
    drawerTabsCheck(
      /input 187776 · output 132206 · cache read 43526272 · cache write 0 · runtime-report/.test(closedRow?.tokensTitle ?? ""),
      `the closed row's tokens title reads ${JSON.stringify(closedRow?.tokensTitle)}, expected the four exact counters and the source`,
    );
    drawerTabsCheck(
      runningRow?.model === "gpt-5.1-codex" && !runningRow.model.includes("+"),
      `the running row's model reads ${JSON.stringify(runningRow?.model)}, expected the single model with no +N`,
    );
    drawerTabsCheck(
      runningRow?.duration?.includes("since"),
      `the running row's duration reads ${JSON.stringify(runningRow?.duration)}, expected active · since`,
    );
    drawerTabsCheck(
      closedRow?.model?.includes("deepseek-flash") && closedRow.model.includes("+1"),
      `the closed row's model reads ${JSON.stringify(closedRow?.model)}, expected the primary and +1`,
    );
    drawerTabsCheck(
      /deepseek-flash.*gpt-4o-mini/.test(closedRow?.modelTitle ?? ""),
      `the closed row's model title reads ${JSON.stringify(closedRow?.modelTitle)}, expected the full set`,
    );
    drawerTabsCheck(
      (closedRow?.tokens ?? "").includes("187.8k") &&
        closedRow.tokens.includes("132.2k") &&
        closedRow.tokens.includes("43.5M") &&
        !closedRow.tokens.includes("$") &&
        !closedRow.tokens.includes("est."),
      `the closed row's tokens read ${JSON.stringify(closedRow?.tokens)}, expected the three split counters and no cost estimate`,
    );
    drawerTabsCheck(
      /cache write 0/.test(closedRow?.tokensTitle ?? "") && /runtime-report/.test(closedRow?.tokensTitle ?? ""),
      `the closed row's tokens title reads ${JSON.stringify(closedRow?.tokensTitle)}, expected the raw counters and their provenance`,
    );
    drawerTabsCheck(
      (runningRow?.tokens ?? "").includes("26.4k") &&
        runningRow.tokens.includes("—") &&
        !/(^|\s)0(\s|$)/.test(runningRow.tokens ?? ""),
      `the running row's tokens read ${JSON.stringify(runningRow?.tokens)}, expected the reported input and em dashes (never 0) for the unreported counters`,
    );
    drawerTabsCheck(
      /output not reported/.test(runningRow?.tokensTitle ?? ""),
      `the running row's tokens title reads ${JSON.stringify(runningRow?.tokensTitle)}, expected the unknown counters named`,
    );
    drawerTabsCheck(
      closedRow?.duration?.includes("last turn") && closedRow.duration.includes("last active"),
      `the closed row's duration reads ${JSON.stringify(closedRow?.duration)}, expected active · last turn · last active`,
    );
    drawerTabsCheck(
      closedRow?.chips.length === 5 && (closedRow?.skills ?? "").includes("+2"),
      `the closed row shows ${closedRow?.chips.length} skill chips and ${JSON.stringify(closedRow?.skills)}, expected five plus +2 (the role skill and six evidence entries)`,
    );
    drawerTabsCheck(
      closedRow?.chips.every((chip) => chip.sources.length > 0),
      "a skill chip carries no data-skill-sources evidence",
    );
    drawerTabsCheck(
      closedRow?.chips.some((chip) => chip.title.includes("partial")),
      "no skill chip marks a partial read on its title",
    );
    drawerTabsCheck(
      closedRow?.missing.length === 0,
      `the fully reported closed row rendered an em dash: ${JSON.stringify(closedRow?.missing)}`,
    );
    // The running row's start stamp and two unreported token counters (output,
    // cache read — TP-0483 removed the cost seat) were never reported: each is
    // `—`, with the reason on `title` — never a `0`.
    drawerTabsCheck(
      runningRow?.missing.length === 3 &&
        runningRow.missing.every((entry) => entry.text === "—" && entry.title.trim().length > 0) &&
        runningRow.durationMissing.length === 1 &&
        runningRow.durationMissing[0].text === "—" &&
        runningRow.durationMissing[0].title.trim().length > 0 &&
        !/(^|\s)0(\s|$)/.test(runningRow.duration ?? ""),
      `the running row's missing readings are ${JSON.stringify(runningRow?.missing)} in ${JSON.stringify(runningRow?.duration)}, expected an em dash with a title for the unreported start and the two unreported token counters`,
    );

    /* TP-0500 — the workspace block. The running row records `meta.cwd` and
       `meta.branch`, so it renders a two-row list (Directory / Branch) before
       the telemetry strip; the closed row records neither, so it renders no
       block at all — no `—`, no empty list. Both values are the loop's own
       observations; the browser never runs git. */
    const workspaceRead = await page.evaluate(() =>
      [...document.querySelectorAll("[data-detail-agent-session-body] [data-agent-session]")].map((row) => ({
        status: row.querySelector("[data-session-status]")?.getAttribute("data-session-status") ?? "",
        hasBlock: row.querySelector("[data-session-workspace]") !== null,
        labels: [...row.querySelectorAll("[data-session-workspace] dt")].map((dt) => dt.textContent.trim()),
        dir: row.querySelector("[data-session-workspace-dir]")?.textContent?.trim() ?? null,
        branch: row.querySelector("[data-session-workspace-branch]")?.textContent?.trim() ?? null,
        monospaced:
          row.querySelector("[data-session-workspace-branch]") !== null &&
          getComputedStyle(row.querySelector("[data-session-workspace-branch]")).fontFamily.includes("mono"),
      })),
    );
    const [workspaceRow, bareRow] = workspaceRead;
    drawerTabsCheck(
      workspaceRow?.hasBlock === true &&
        JSON.stringify(workspaceRow.labels) === JSON.stringify(["Directory", "Branch"]) &&
        workspaceRow.dir === "/repo/.worktrees/TD-1-session-goal" &&
        workspaceRow.branch === "lane/TD-1-session-goal",
      `the running row's workspace reads ${JSON.stringify(workspaceRow)}, expected Directory/Branch from meta`,
    );
    drawerTabsCheck(workspaceRow?.monospaced === true, "the workspace branch is not rendered in a monospaced face");
    drawerTabsCheck(
      bareRow?.status === "closed" && bareRow.hasBlock === false,
      `the closed row without meta rendered a workspace block: ${JSON.stringify(bareRow)}`,
    );

    /* The session id copies itself — or, with no clipboard permission in the
       harness, still toasts the id. Measured on the running row the trail leads
       with. */
    const toastTexts = () => page.evaluate(() =>
      [...document.querySelectorAll("[data-toast-region] [data-toast-text]")].map((el) => el.textContent.trim()),
    );
    await page.evaluate(() =>
      document.querySelector("[data-detail-agent-session-body] [data-agent-session-id]")?.click(),
    );
    await page.waitForTimeout(80);
    const copyToasts = await toastTexts();
    drawerTabsCheck(
      copyToasts.some((text) => text.includes("sess_pi_01HQ8ZM4K2")),
      `clicking the session id raised ${JSON.stringify(copyToasts)}, expected the id in a toast`,
    );

    await page.click('[data-detail-tab="reports"]');
    await page.waitForTimeout(120);
    const reportsRead = await page.evaluate(() => ({
      rows: document.querySelectorAll('[data-detail-panel="reports"] [data-dv-round]').length,
      text: document.querySelector('[data-detail-panel="reports"]')?.textContent ?? "",
    }));
    drawerTabsCheck(reportsRead.rows === 2, `Reports rows ${reportsRead.rows}, expected 2`);
    drawerTabsCheck(reportsRead.text.includes("Second round closed the gap."), "the latest report's conclusion is missing from Reports");

    // TP-0123 — a report conclusion is Markdown: the heading, emphasis, inline
    // code and both list items the fixture writes must reach the DOM as markup.
    const reportsMarkdown = await page.evaluate(() => {
      const row = [...document.querySelectorAll('[data-detail-panel="reports"] [data-dv-round]')].find(
        (el) => el.getAttribute("data-dv-round") === "2",
      );
      const conclusion = row?.querySelector(".td-dv-conclusion");
      return {
        heading: conclusion?.querySelector("h4")?.textContent?.trim() ?? "",
        strong: conclusion?.querySelector("strong")?.textContent?.trim() ?? "",
        code: conclusion?.querySelector("code")?.textContent ?? "",
        items: conclusion?.querySelectorAll("ul > li").length ?? 0,
      };
    });
    drawerTabsCheck(
      reportsMarkdown.heading === "Round two" &&
        reportsMarkdown.strong === "closed" &&
        reportsMarkdown.code === "taskctl check" &&
        reportsMarkdown.items === 2,
      `a report conclusion rendered ${JSON.stringify(reportsMarkdown)}, expected h4 / strong / code / 2 list items`,
    );

    await page.click('[data-detail-tab="acceptance"]');
    await page.waitForTimeout(120);
    const acceptanceRead = await page.evaluate(() => ({
      items: document.querySelectorAll('[data-detail-panel="acceptance"] [data-detail-acceptance-list] .td-dv-item').length,
      statuses: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-status]')].map((e) => e.getAttribute("data-acceptance-status")),
      paired: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-paired]')].map((e) => e.getAttribute("data-acceptance-paired")),
      notes: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-note]')].map((e) => e.textContent.trim()),
      extras: document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-extra="true"]').length,
    }));
    drawerTabsCheck(
      acceptanceRead.items === 2 && acceptanceRead.statuses.join(",") === "met,met",
      `Acceptance read ${acceptanceRead.items} item(s) / ${acceptanceRead.statuses.join("/")}`,
    );
    // TD-1 carries the two criteria its reports answer, so every row is a
    // pairing — not a bare verdict list, and not a duplicate for the extras.
    drawerTabsCheck(
      acceptanceRead.paired.join(",") === "true,true" && acceptanceRead.extras === 0,
      `Acceptance pairing read ${acceptanceRead.paired.join("/")} with ${acceptanceRead.extras} extra row(s)`,
    );
    drawerTabsCheck(
      acceptanceRead.notes.join("|") === "evidence[1]",
      `Acceptance notes read ${JSON.stringify(acceptanceRead.notes)}, expected the round's own note`,
    );
    // TP-0123 — the note is Markdown too, while the criterion text above it
    // stays the frozen baseline's plain string (it is the matching key).
    const noteCode = await page.evaluate(
      () => document.querySelector('[data-detail-panel="acceptance"] [data-acceptance-note] code')?.textContent ?? "",
    );
    drawerTabsCheck(noteCode === "evidence[1]", `an acceptance note rendered code ${JSON.stringify(noteCode)}, expected evidence[1]`);

    // The Activity panel keeps TD-1's comments while hidden: one Markdown body
    // and one adversarial body whose tags must remain text.
    const commentsMarkdown = await page.evaluate(() => {
      const panel = document.querySelector('[data-detail-panel="activity"]');
      const markdown = panel?.querySelector('[data-detail-comment-id="cm-4"] .td-comment-body');
      const hostile = panel?.querySelector('[data-detail-comment-id="cm-5"] .td-comment-body');
      return {
        strong: markdown?.querySelector("strong")?.textContent?.trim() ?? "",
        code: markdown?.querySelector("code")?.textContent ?? "",
        items: markdown?.querySelectorAll("ul > li").length ?? 0,
        imgs: hostile?.querySelectorAll("img").length ?? 0,
        scripts: hostile?.querySelectorAll("script").length ?? 0,
        text: hostile?.textContent ?? "",
      };
    });
    drawerTabsCheck(
      commentsMarkdown.strong === "done" && commentsMarkdown.code === "taskctl check" && commentsMarkdown.items === 2,
      `a comment body rendered ${JSON.stringify(commentsMarkdown)}, expected strong / code / 2 list items`,
    );
    drawerTabsCheck(
      commentsMarkdown.imgs === 0 &&
        commentsMarkdown.scripts === 0 &&
        commentsMarkdown.text.includes("<img src=x onerror=alert(1)>") &&
        commentsMarkdown.text.includes("<script>"),
      `an adversarial comment rendered ${JSON.stringify(commentsMarkdown)}, expected escaped text and no elements`,
    );

    await page.click('[data-detail-tab="leftovers"]');
    await page.waitForTimeout(120);
    const leftoversRead = await page.evaluate(() => ({
      rows: document.querySelectorAll('[data-detail-panel="leftovers"] .td-dv-item').length,
      empty: document.querySelectorAll('[data-detail-panel="leftovers"] [data-dv-leftover-empty="true"]').length,
    }));
    drawerTabsCheck(
      leftoversRead.rows === 2 && leftoversRead.empty === 1,
      `Leftovers read ${leftoversRead.rows} row(s), ${leftoversRead.empty} empty round(s)`,
    );
    // TP-0123 — leftovers are Markdown: the fixture's two-item list and its
    // emphasised word must reach the drawer as markup.
    const leftoversMarkdown = await page.evaluate(() => {
      const panel = document.querySelector('[data-detail-panel="leftovers"]');
      return {
        items: panel?.querySelectorAll(".td-dv-text ul > li").length ?? 0,
        strong: panel?.querySelector(".td-dv-text strong")?.textContent?.trim() ?? "",
      };
    });
    drawerTabsCheck(
      leftoversMarkdown.items === 2 && leftoversMarkdown.strong === "second",
      `leftovers rendered ${JSON.stringify(leftoversMarkdown)}, expected a 2-item list and the strong word`,
    );

    /* The pre-delivery half: a `todo` card with criteria and no report. The tab
       must list the card's own criteria as pending — the defect was that it
       rendered the (absent) verdict list and said the card had no criteria. */
    await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find(
        (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === "TD-3",
      );
      card?.click();
    });
    await page.waitForTimeout(300);
    await page.click('[data-detail-tab="acceptance"]');
    await page.waitForTimeout(120);
    const pendingRead = await page.evaluate(() => ({
      items: document.querySelectorAll('[data-detail-panel="acceptance"] [data-detail-acceptance-list] .td-dv-item').length,
      texts: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-detail-acceptance-list] .td-dv-text')].map((e) => e.textContent.trim()),
      statuses: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-status]')].map((e) => e.getAttribute("data-acceptance-status")),
      paired: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-paired]')].map((e) => e.getAttribute("data-acceptance-paired")),
      empty: document.querySelectorAll('[data-detail-panel="acceptance"] .td-dv-empty').length,
    }));
    drawerTabsCheck(
      pendingRead.items === 2 && pendingRead.empty === 0,
      `a todo card read ${pendingRead.items} row(s) and ${pendingRead.empty} empty state(s), expected its 2 criteria`,
    );
    drawerTabsCheck(
      pendingRead.statuses.join(",") === "pending,pending" && pendingRead.paired.join(",") === "false,false",
      `a todo card's criteria read ${pendingRead.statuses.join("/")} (paired ${pendingRead.paired.join("/")} ), expected pending and unpaired`,
    );
    drawerTabsCheck(
      pendingRead.texts.join("|") === "Wire the board end to end|Explain the empty state",
      `a todo card's criteria read ${JSON.stringify(pendingRead.texts)}`,
    );

    /* Data-driven visibility, the other half: a card with no session rows has
       five tabs, no Sessions tab, a hidden section, and the empty report
       family. PROJ-0007 is such a card in the fixture; return to TD-1 after. */
    await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find(
        (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === "PROJ-0007",
      );
      card?.click();
    });
    await page.waitForTimeout(300);
    const noSessionsRead = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll("[data-detail-tab]")];
      const sessionsTab = document.querySelector('[data-detail-tab="sessions"]');
      return {
        visibleTabs: tabs
          .filter((tab) => !tab.hidden && getComputedStyle(tab).display !== "none")
          .map((tab) => tab.getAttribute("data-detail-tab")),
        sessionsHidden: sessionsTab
          ? sessionsTab.hidden || getComputedStyle(sessionsTab).display === "none"
          : true,
        sectionHidden: document.querySelector("[data-detail-agent-session]")?.hidden ?? null,
        selected: tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").map((tab) => tab.getAttribute("data-detail-tab")),
        reports: document.querySelector('[data-detail-panel="reports"]')?.textContent ?? "",
        acceptance: document.querySelector('[data-detail-panel="acceptance"]')?.textContent ?? "",
        acceptanceItems: document.querySelectorAll('[data-detail-panel="acceptance"] [data-detail-acceptance-list] .td-dv-item').length,
      };
    });
    drawerTabsCheck(
      noSessionsRead.visibleTabs.length === 6 && !noSessionsRead.visibleTabs.includes("sessions"),
      `a card with no sessions shows ${noSessionsRead.visibleTabs.join("/")}`,
    );
    drawerTabsCheck(
      noSessionsRead.sessionsHidden === true && noSessionsRead.sectionHidden === true,
      `a card with no sessions: tab hidden=${noSessionsRead.sessionsHidden}, section hidden=${noSessionsRead.sectionHidden}`,
    );
    drawerTabsCheck(
      noSessionsRead.selected.join(",") === "details",
      `opening a card with no sessions selected ${noSessionsRead.selected.join("/")}`,
    );
    drawerTabsCheck(
      noSessionsRead.reports.includes("No reports yet."),
      "a card with no reports does not say so in the Reports panel",
    );
    // The genuinely empty acceptance case: no criteria and no report. The copy
    // names the **verdict** that is missing and never claims the card has no
    // criteria — "no acceptance criteria yet" was exactly the lie, and even the
    // "…or verdicts yet" repair still said it.
    drawerTabsCheck(
      noSessionsRead.acceptanceItems === 0 &&
        noSessionsRead.acceptance.includes("No acceptance verdicts yet.") &&
        !noSessionsRead.acceptance.includes("criteria"),
      `a card with no criteria and no report read ${noSessionsRead.acceptanceItems} row(s): ${JSON.stringify(noSessionsRead.acceptance.trim())}`,
    );

    /* The delivered half of the acceptance item: an `in_review` card whose
       current-round report answers its criteria. TD-7 is that card — status
       `in_review`, `acceptance_mode: human`, two criteria, and a round-1 report
       that answers both — so the tab must pair each criterion with its verdict
       and note instead of listing a bare verdict list. */
    const deliveredStatus = await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find(
        (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === "TD-7",
      );
      const status = card?.getAttribute("data-status") ?? null;
      card?.click();
      return status;
    });
    drawerTabsCheck(
      deliveredStatus === "in_review",
      `the delivered pairing card is ${deliveredStatus}, expected in_review`,
    );
    await page.waitForTimeout(300);
    await page.click('[data-detail-tab="acceptance"]');
    await page.waitForTimeout(120);
    const deliveredRead = await page.evaluate(() => ({
      items: document.querySelectorAll('[data-detail-panel="acceptance"] [data-detail-acceptance-list] .td-dv-item').length,
      texts: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-detail-acceptance-list] .td-dv-text')].map((e) => e.textContent.trim()),
      statuses: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-status]')].map((e) => e.getAttribute("data-acceptance-status")),
      paired: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-paired]')].map((e) => e.getAttribute("data-acceptance-paired")),
      notes: [...document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-note]')].map((e) => e.textContent.trim()),
      extras: document.querySelectorAll('[data-detail-panel="acceptance"] [data-acceptance-extra="true"]').length,
      empty: document.querySelectorAll('[data-detail-panel="acceptance"] .td-dv-empty').length,
    }));
    drawerTabsCheck(
      deliveredRead.items === 2 && deliveredRead.empty === 0,
      `an in_review card read ${deliveredRead.items} row(s) and ${deliveredRead.empty} empty state(s), expected its 2 criteria`,
    );
    drawerTabsCheck(
      deliveredRead.statuses.join(",") === "met,partial" && deliveredRead.paired.join(",") === "true,true" && deliveredRead.extras === 0,
      `an in_review card's criteria read ${deliveredRead.statuses.join("/")} (paired ${deliveredRead.paired.join("/")}, ${deliveredRead.extras} extra row(s)), expected the report's met/partial`,
    );
    drawerTabsCheck(
      deliveredRead.texts.length === 2 &&
        deliveredRead.texts[0].includes("Audit the token store end to end") &&
        deliveredRead.texts[1].includes("Report the findings"),
      `an in_review card's rows read ${JSON.stringify(deliveredRead.texts)}, expected the card's own criteria`,
    );
    drawerTabsCheck(
      deliveredRead.notes.join("|") === "evidence[7]|findings.md pending",
      `an in_review card's notes read ${JSON.stringify(deliveredRead.notes)}, expected the round's own notes`,
    );

    await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find(
        (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === "TD-1",
      );
      card?.click();
    });
    await page.waitForTimeout(300);

    /* The drawer's two chronological lists read **newest-first** whichever
       order the read answered. The activity trail still arrives ascending (its
       `/activities` route ignores `order`), so an unsorted drawer puts the
       oldest line on top — the reported defect. The comments now arrive
       newest-first from the item read, which sorts them the way `taskDetail`
       does; both assertions stay end-to-end order guards. The absolute stamp in
       each row's `title` is `YYYY-MM-DD HH:mm`, so a lexicographic comparison is
       a chronological one. */
    await page.click('[data-detail-tab="activity"]');
    await page.waitForTimeout(150);
    const chronoRead = await page.evaluate(() => {
      const stamps = (selector) =>
        [...document.querySelectorAll(selector)].map((el) => el.getAttribute("title") ?? "").filter(Boolean);
      const descending = (values) => values.every((value, index) => index === 0 || values[index - 1] >= value);
      const comments = stamps("[data-detail-comments] .td-comment .td-comment-meta [title]");
      const activities = stamps("[data-detail-activity] [data-activity-row] [data-activity-ts]");
      return { comments, activities, commentsDesc: descending(comments), activitiesDesc: descending(activities) };
    });
    drawerTabsCheck(chronoRead.comments.length === 3, `drawer comments ${chronoRead.comments.length}, expected 3`);
    drawerTabsCheck(chronoRead.commentsDesc, `drawer comments are not newest-first: ${chronoRead.comments.join(" | ")}`);
    drawerTabsCheck(chronoRead.activities.length === 4, `drawer activity rows ${chronoRead.activities.length}, expected 4`);
    drawerTabsCheck(chronoRead.activitiesDesc, `drawer activity rows are not newest-first: ${chronoRead.activities.join(" | ")}`);

    await page.click('[data-detail-tab="details"]');
    await page.waitForTimeout(120);
    /* These tab interactions are a browser focus model of their own: clicking a
       tab moves focus to that tab. The R14 check below reads the drawer's
       OPENING hand-off, which this block necessarily displaced, so hand the
       focus back to the panel before it runs. */
    await page.evaluate(() => document.querySelector("[data-detail-drawer]")?.focus());
    await page.waitForTimeout(60);

    // The contract rules whose precondition is the *open drawer* — its attachment
    // and activity rows are projected from the task on screen, so they exist here
    // and nowhere else. Evaluated between the open and the Escape.
    const drawerRules = EVALUATED_RULES.filter((entry) => entry.rule.when === "drawer open").map((entry) => ({
      block: entry.block,
      rule: entry.rule,
    }));
    const drawerResults = await evaluateRuleSet(drawerRules);

    // B23 — the drawer's editor exists only while the description is in edit
    // mode (`descriptionMode === "edit"`), so its own layout rules are read
    // between the edit control's press and its cancel.
    let drawerEditingResults = [];
    const editControl = await page.$("[data-detail-description-edit]");
    if (editControl !== null) {
      await editControl.click();
      await page.waitForTimeout(200);
      const editingRules = EVALUATED_RULES.filter((entry) => entry.rule.when === "drawer editing").map((entry) => ({
        block: entry.block,
        rule: entry.rule,
      }));
      drawerEditingResults = await evaluateRuleSet(editingRules);
      await page.evaluate(() => document.querySelector("[data-detail-description-cancel]")?.click());
      await page.waitForTimeout(120);
      // The edit pass moved focus into the editor; R14 reads the drawer's
      // OPENING hand-off next, so put the panel back in the seat it opened in.
      await page.evaluate(() => document.querySelector("[data-detail-drawer]")?.focus());
      await page.waitForTimeout(60);
    }

    /* ---- R14 ①② — the drawer's focus hand-off and its category words --------
       Both leftovers live on the drawer that is open right here (TD-1), so both
       are measured on the same screen, between the open and the Escape.

       ② C2 — the keyboard enters the panel the moment it is up, but the product
       override puts the default seat on the drawer root (`tabindex="-1"`), NOT
       on `[data-detail-close]` — the prototype's
       `focusWhenOpen($("[data-detail-close]"), $panel)` would put it on the ✕.
       `document.activeElement` is the only reader of that: a static probe reads
       a document, it cannot open a drawer, so the contract's declarable half
       stops at the hook and the *move* is measured here.

       ① (the R14 leftover of the same number) — the relation row's category word
       is the catalogue's, not the wire's enum. The fixture's TD-1 carries one
       edge of each of the three kinds, so all three keys are consumed on one
       screen — including `relations.related`, whose capital R is what tells a
       real catalogue hit apart from the unknown-kind fallback (that one prints
       the bare lowercase enum word). */
    const r14Failures = [];
    const r14Check = (ok, message) => { if (!ok) r14Failures.push(message); };

    const r14Focus = await page.evaluate(() => {
      const drawer = document.querySelector("[data-detail-drawer]");
      const close = document.querySelector("[data-detail-close]");
      const active = document.activeElement;
      const name = (el) =>
        el === null
          ? "null"
          : el === document.body
            ? "body"
            : `<${el.tagName.toLowerCase()}${el.hasAttribute("data-detail-close") ? " data-detail-close" : ""}${el.hasAttribute("data-detail-drawer") ? " data-detail-drawer" : ""}>`;
      return {
        state: drawer?.getAttribute("data-state") ?? null,
        hidden: drawer?.hasAttribute("hidden") ?? true,
        isClose: close !== null && active === close,
        isDrawer: drawer !== null && active === drawer,
        active: name(active),
      };
    });
    // A focus probe measured against a closed (or still-`hidden`) panel would be
    // vacuously true, so the precondition is asserted too rather than assumed.
    r14Check(
      r14Focus.state === "open" && !r14Focus.hidden,
      `the focus probe needs the drawer open: data-state=${JSON.stringify(r14Focus.state)}${r14Focus.hidden ? ", still hidden" : ""}`,
    );
    r14Check(
      !r14Focus.isClose && r14Focus.isDrawer,
      `document.activeElement after the drawer opened is ${r14Focus.active}, expected the drawer panel (never [data-detail-close])`,
    );

    /* ---- ① I-1 (T-20261014-154730) — the close button's box ---------------
       Read as **computed long-hand**, not as a hook count and not as a rect
       alone. Both of those passed on the 16×16 button: the hook was present, in
       the right row, and the glyph was the right glyph — which is exactly why
       R14-B08's selector-level verdict read "匹配·无需改" while the box was half
       the size the design states. A rect cannot tell a 32×32 content-box from a
       30×30 box with 1px borders, and neither `border-radius` nor the ink colour
       has a rect at all, so the pair is read together and asserted together.

       The head's own height rides here because a taller button is the only thing
       that moves it: `T-20261014-150729` measured prototype 32×32 ·
       head 78.59 against implementation 16×16 · head 67, and the probe next door
       (`T-20261014-154730/probe-close-focus.mjs`) re-measures both
       sides' head down to its two children. */
    const r14Close = await page.evaluate(() => {
      const close = document.querySelector("[data-detail-close]");
      const head =
        document.querySelector("[data-detail-drawer] .td-drawer-head") ?? document.querySelector(".td-drawer-head");
      if (!close) return { present: false };
      const cs = getComputedStyle(close);
      const r = close.getBoundingClientRect();
      const glyph = close.querySelector("svg.td-icon");
      const gr = glyph?.getBoundingClientRect() ?? null;
      // TP-0075 ⑥ — the tab strip moved into this head; the measurements below
      // prove it is **inside** the head and flush with the head's content
      // bottom, and that the head grew by exactly the strip (the 12px
      // padding-bottom it withdrew plus the strip's 8px margin).
      const headRect = head?.getBoundingClientRect() ?? null;
      const tabs = document.querySelector("[data-detail-tabs]");
      const tabsRect = tabs?.getBoundingClientRect() ?? null;
      return {
        present: true,
        width: cs.width,
        height: cs.height,
        rectWidth: r.width,
        rectHeight: r.height,
        display: cs.display,
        alignItems: cs.alignItems,
        justifyContent: cs.justifyContent,
        borderTopWidth: cs.borderTopWidth,
        borderTopStyle: cs.borderTopStyle,
        borderTopColor: cs.borderTopColor,
        borderRadius: cs.borderRadius,
        color: cs.color,
        glyphWidth: gr?.width ?? null,
        glyphHeight: gr?.height ?? null,
        headHeight: headRect?.height ?? null,
        tabsHeight: tabsRect?.height ?? null,
        tabsInsideHead: tabs !== null && head !== null && head.contains(tabs),
        tabsFlushBottom:
          tabsRect !== null && headRect !== null ? Math.abs(tabsRect.bottom - (headRect.bottom - 1)) <= 1 : null,
      };
    });
    r14Check(r14Close.present, "the drawer has no [data-detail-close] to measure");
    r14Check(
      r14Close.width === "32px" && r14Close.height === "32px",
      `[data-detail-close] computes ${r14Close.width}×${r14Close.height}, expected 32px×32px — the design's .td-iconbtn box (R14 §3)`,
    );
    r14Check(
      r14Close.rectWidth === 32 && r14Close.rectHeight === 32,
      `[data-detail-close] measures ${r14Close.rectWidth}×${r14Close.rectHeight}, expected 32×32 — the computed pair and the rect must agree`,
    );
    r14Check(
      r14Close.display === "flex" && r14Close.alignItems === "center" && r14Close.justifyContent === "center",
      `[data-detail-close] is ${r14Close.display}/${r14Close.alignItems}/${r14Close.justifyContent}, expected flex/center/center (.td-iconbtn centres its glyph)`,
    );
    r14Check(
      r14Close.borderTopWidth === "1px" &&
        r14Close.borderTopStyle === "solid" &&
        r14Close.borderTopColor === "rgba(0, 0, 0, 0)",
      `[data-detail-close]'s edge is ${r14Close.borderTopWidth} ${r14Close.borderTopStyle} ${r14Close.borderTopColor}, expected a transparent 1px solid (.td-iconbtn)`,
    );
    r14Check(
      r14Close.borderRadius === "6px",
      `[data-detail-close]'s radius is ${r14Close.borderRadius}, expected 6px (--radius-field, the design's --r-md)`,
    );
    r14Check(
      r14Close.glyphWidth === 16 && r14Close.glyphHeight === 16,
      `the close glyph is ${r14Close.glyphWidth}×${r14Close.glyphHeight}, expected 16×16 — the box grew, the glyph did not`,
    );
    // TP-0075 ⑥ — the tab strip moved into the head. Three relations, rather
    // than one stale constant: the strip is **inside** the head, its bottom is
    // flush with the head's content bottom (`.td-drawer-head-tabs` withdrew the
    // 12px padding-bottom), and the head grew by exactly the strip — the old
    // R14 head (78.6px) + the strip's 8px top margin + its own height − the
    // 12px padding the modifier removed. The strip's height is read off the
    // DOM (daisyUI's `--size-field` ×10), so a design change re-derives it
    // instead of breaking on a magic number.
    r14Check(r14Close.tabsInsideHead === true, "the drawer's tab strip is not inside [data-detail-tabs] within .td-drawer-head");
    r14Check(r14Close.tabsFlushBottom === true, "the head's tab strip is not flush with the head's content bottom — padding-bottom was not withdrawn");
    const r14HeadBase =
      r14Close.headHeight !== null && r14Close.tabsHeight !== null
        ? r14Close.headHeight - r14Close.tabsHeight - 8 + 12
        : null;
    r14Check(
      r14HeadBase !== null && Math.abs(r14HeadBase - 78.6) <= 1,
      `the head minus its ${r14Close.tabsHeight}px tab strip (plus the withdrawn 12px padding, minus the strip's 8px margin) is ${r14HeadBase}px, expected R14's 78.6px ±1`,
    );

    // The four rows in render order, word · identifier — the words are the
    // implementation's (`relations.parent|related`, TP-0075's `relations.depends`
    // and TP-0388's `relations.blocksGroup`), the identifiers the resolved refs
    // (PROJ-0007 for the parent edge, which is the fixture's own id derivation,
    // not a typo).
    //
    // TP-0075 ②③ — the reader walks the **group containers**
    // (`[data-rel-group]`). Parent / Children / Depends-on / Blocks / Reviewed
    // by rows read `identifier title`; Related keeps the prototype's link chips.
    // TD-1 is an ordinary card, so it has no Children group at all, the Blocks
    // group is the fixture's `rel-blocks` edge (TD-1 → TD-3, the downstream
    // direction) and the Reviewed-by group is TD-REV, the review card auditing
    // TD-1 — the reverse of the review-of group TP-0339 added.
    // The Relations area is its own tab since the seven-tab shell: select it
    // before reading the rows, so the chip geometry is measured on a shown
    // panel rather than a hidden one (a hidden panel measures all zeros, which
    // would pass the band vacuously).
    await page.click('[data-detail-tab="relations"]');
    await page.waitForTimeout(120);
    const R14_RELATION_ROWS = [
      "Parent · PROJ-0007 Collect the install survey",
      "Depends on · TD-5 Fix the renderer",
      "Blocks · TD-3 Wire the board",
      "Reviewed by · TD-REV Review the onboarding copy",
      "Related · TD-4",
    ];
    const r14Relations = await page.evaluate(() =>
      [...document.querySelectorAll("[data-detail-relations] [data-rel-group]")].map((group) => {
        const word = group.querySelector(".td-rel-group-title")?.textContent.trim() ?? "";
        const rows = [
          ...group.querySelectorAll(
            "[data-detail-parent-row], [data-detail-child], [data-detail-depends-row], [data-detail-blocks-row], [data-detail-reviewed-by-row]",
          ),
        ].map((row) => {
          const value =
            row.querySelector(
              "[data-detail-parent-value], [data-detail-child-value], [data-detail-depends-value], [data-detail-blocks-value], [data-detail-reviewed-by-value]",
            )?.textContent.trim() ?? "";
          const title =
            row.querySelector(
              "[data-detail-parent-title], [data-detail-child-title], [data-detail-depends-title], [data-detail-blocks-title], [data-detail-reviewed-by-title]",
            )?.textContent.trim() ?? "";
          return [value, title].filter(Boolean).join(" ");
        });
        const links = [...group.querySelectorAll("[data-relation-link]")].map((button) => button.textContent.trim());
        return [word, ...rows, ...links].join(" · ");
      }),
    );
    r14Check(
      r14Relations.join("|") === R14_RELATION_ROWS.join("|"),
      `the drawer's relation groups read ${JSON.stringify(r14Relations)}, expected ${JSON.stringify(R14_RELATION_ROWS)}`,
    );

    // …the depends rows are the `blocked_by` edges pointing *at* this card, each
    // carrying the prerequisite's identifier and title (TP-0075 ③ replaced the
    // multi-chip control with a row list + an add box). The row takes the
    // Children group's card shape too, so its stage is read and the chip is
    // measured against the card row's inline end.
    const r14Depends = await page.evaluate(() => {
      const row = document.querySelector("[data-detail-depends-list] [data-detail-depends-row]");
      const card = row?.querySelector(".td-dv-card-row");
      const chip = row?.querySelector("[data-detail-depends-status]");
      return {
        rows: [...document.querySelectorAll("[data-detail-depends-list] [data-detail-depends-row]")].map((entry) => ({
          value: (entry.querySelector("[data-detail-depends-value]")?.textContent ?? "").trim(),
          title: (entry.querySelector("[data-detail-depends-title]")?.textContent ?? "").trim(),
          status: entry.querySelector("[data-detail-depends-status]")?.getAttribute("data-status") ?? null,
        })),
        chipGap: card && chip ? Math.abs(card.getBoundingClientRect().right - chip.getBoundingClientRect().right) : null,
      };
    });
    r14Check(
      JSON.stringify(r14Depends.rows) ===
        JSON.stringify([{ value: "TD-5", title: "Fix the renderer", status: "in_progress" }]),
      `the drawer's depends rows read ${JSON.stringify(r14Depends.rows)}, expected [{TD-5, Fix the renderer, in_progress}] (the one blocks edge pointing *into* this card)`,
    );
    r14Check(
      r14Depends.chipGap !== null && r14Depends.chipGap <= 0.5,
      `a prerequisite's stage chip is not pinned to the card row's inline end (gap ${JSON.stringify(r14Depends.chipGap)}px)`,
    );

    // TP-0388 — the downstream group: the card this one blocks (the fixture's
    // `rel-blocks` edge, TD-1 → TD-3), read off the route's `blocks` half. The
    // row keeps the card shape, so its stage chip is the roster's; the group is
    // read-only, so it carries no button at all — neither an add box nor a row ✕.
    const r14Blocks = await page.evaluate(() => {
      const group = document.querySelector("[data-detail-blocks]");
      const row = group?.querySelector("[data-detail-blocks-row]");
      const card = row?.querySelector(".td-dv-card-row");
      const chip = row?.querySelector("[data-detail-blocks-status]");
      // The group's gloss: the word 后置 alone does not state the edge's
      // direction, so a line of copy sits under the title and above the rows.
      const title = group?.querySelector(".td-rel-group-title");
      const hint = group?.querySelector("[data-detail-blocks-hint]");
      return {
        rows: [...(group?.querySelectorAll("[data-detail-blocks-row]") ?? [])].map((entry) => ({
          value: (entry.querySelector("[data-detail-blocks-value]")?.textContent ?? "").trim(),
          title: (entry.querySelector("[data-detail-blocks-title]")?.textContent ?? "").trim(),
          status: entry.querySelector("[data-detail-blocks-status]")?.getAttribute("data-status") ?? null,
        })),
        buttons: group?.querySelectorAll("button").length ?? null,
        chipGap: card && chip ? Math.abs(card.getBoundingClientRect().right - chip.getBoundingClientRect().right) : null,
        hint: {
          text: (hint?.textContent ?? "").trim(),
          key: hint?.getAttribute("data-i18n") ?? null,
          afterTitle: Boolean(title && hint && title.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING),
          beforeRows: Boolean(hint && card && hint.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING),
        },
      };
    });
    r14Check(
      JSON.stringify(r14Blocks.rows) === JSON.stringify([{ value: "TD-3", title: "Wire the board", status: "todo" }]),
      `the drawer's blocks rows read ${JSON.stringify(r14Blocks.rows)}, expected [{TD-3, Wire the board, todo}] (the blocks edge pointing *away* from this card)`,
    );
    r14Check(r14Blocks.buttons === 0, `the Blocks group is read-only but renders ${r14Blocks.buttons} button(s)`);
    r14Check(
      r14Blocks.chipGap !== null && r14Blocks.chipGap <= 0.5,
      `a downstream card's stage chip is not pinned to the card row's inline end (gap ${JSON.stringify(r14Blocks.chipGap)}px)`,
    );
    // …and the gloss renders translated, under the title and above the rows —
    // never as its own bare key (the drawer's copy is `$t`-rendered).
    r14Check(
      r14Blocks.hint.text.length > 0 &&
        r14Blocks.hint.text !== r14Blocks.hint.key &&
        r14Blocks.hint.afterTitle &&
        r14Blocks.hint.beforeRows,
      `the Blocks group's gloss reads ${JSON.stringify(r14Blocks.hint)} — expected translated copy under the title and above the rows`,
    );

    // TP-0390 — the reviewing group: the review cards pointed *at* TD-1 (the
    // fixture's TD-REV), read from the same projection as the Acceptance tab's
    // round list. The row keeps the card shape and its stage chip; the loop owns
    // a review card's lifecycle, so the group is read-only and carries no
    // button at all — neither an ✕ nor an add box.
    const r14ReviewedBy = await page.evaluate(() => {
      const group = document.querySelector("[data-detail-reviewed-by]");
      const row = group?.querySelector("[data-detail-reviewed-by-row]");
      const card = row?.querySelector(".td-dv-card-row");
      const chip = row?.querySelector("[data-detail-reviewed-by-status]");
      return {
        rows: [...(group?.querySelectorAll("[data-detail-reviewed-by-row]") ?? [])].map((entry) => ({
          value: (entry.querySelector("[data-detail-reviewed-by-value]")?.textContent ?? "").trim(),
          title: (entry.querySelector("[data-detail-reviewed-by-title]")?.textContent ?? "").trim(),
          status: entry.querySelector("[data-detail-reviewed-by-status]")?.getAttribute("data-status") ?? null,
        })),
        buttons: group?.querySelectorAll("button").length ?? null,
        chipGap: card && chip ? Math.abs(card.getBoundingClientRect().right - chip.getBoundingClientRect().right) : null,
      };
    });
    r14Check(
      JSON.stringify(r14ReviewedBy.rows) ===
        JSON.stringify([{ value: "TD-REV", title: "Review the onboarding copy", status: "done" }]),
      `the drawer's reviewed-by rows read ${JSON.stringify(r14ReviewedBy.rows)}, expected [{TD-REV, Review the onboarding copy, done}] (the review card auditing this card)`,
    );
    r14Check(r14ReviewedBy.buttons === 0, `the Reviewed-by group is read-only but renders ${r14ReviewedBy.buttons} button(s)`);
    r14Check(
      r14ReviewedBy.chipGap !== null && r14ReviewedBy.chipGap <= 0.5,
      `a reviewing card's stage chip is not pinned to the card row's inline end (gap ${JSON.stringify(r14ReviewedBy.chipGap)}px)`,
    );

    // TP-0075 ① — the head's kind badge. TD-1 is an ordinary card; the epic
    // leg below reads Epic, and the acceptance pass opens TD-REV and reads
    // Review (ADR 0014 gave a review card its own kind).
    const r14Kind = await page.evaluate(() => ({
      kind: document.querySelector("[data-detail-kind]")?.getAttribute("data-kind") ?? null,
      label: document.querySelector("[data-detail-kind-label]")?.textContent.trim() ?? null,
      children: document.querySelectorAll("[data-detail-children]").length,
      hasParent: document.querySelectorAll("[data-detail-parent-row]").length,
    }));
    r14Check(r14Kind.kind === "task", `an ordinary card's kind badge says data-kind=${JSON.stringify(r14Kind.kind)}, expected "task"`);
    r14Check(["Task", "任务"].includes(r14Kind.label), `an ordinary card's kind badge reads ${JSON.stringify(r14Kind.label)}, expected Task`);
    r14Check(r14Kind.children === 0, "an ordinary card rendered a Children group");
    r14Check(r14Kind.hasParent === 1, "TD-1's Parent row is missing");

    // TP-0075 ④ — the internal id row, its copy control and the version row are
    // gone from the reader's face. The contract's `required` list dropped them;
    // this is the live half (the catalogue keys stay, with no consumer).
    const r14InternalRows = await page.evaluate(
      () => document.querySelectorAll("[data-detail-id], [data-detail-id-copy], [data-detail-version]").length,
    );
    r14Check(r14InternalRows === 0, `the drawer still renders ${r14InternalRows} internal-id/version hook(s)`);

    /* ---- ② I-2 (T-20261014-154730) — the focus ring ----------------------
       The design states the ring **globally**, in its own base layer
       (`design/prototype/tw.css`, `@layer base`): the accent at 2px with a 2px
       offset, plus the 35%-accent halo. The implementation carried no rule at
       all, so the UA's own blue `1px auto` ring showed through — the visual leg
       measured prototype `2px solid rgb(15, 122, 115)` · halo set against
       implementation `1px auto rgb(0, 95, 204)` · halo none.

       **Modality is established on purpose.** The drawer above was opened by a
       real *pointer* click, and after a pointer interaction Chromium rightly
       stops matching `:focus-visible` on a script-focused button — the ring the
       design draws is the keyboard one. So a `Tab` is pressed and the button is
       focused again, and `matches(":focus-visible")` is asserted as the
       precondition: without it a run could read the UA's ring off a
       non-matching face and report it as the design's. */
    await page.keyboard.press("Tab");
    await page.waitForTimeout(60);
    const r14Ring = await page.evaluate(() => {
      const close = document.querySelector("[data-detail-close]");
      close.focus();
      const fv = close.matches(":focus-visible");
      const cs = getComputedStyle(close);
      return {
        focusVisible: fv,
        width: fv ? cs.outlineWidth : null,
        style: fv ? cs.outlineStyle : null,
        color: fv ? cs.outlineColor : null,
        offset: fv ? cs.outlineOffset : null,
        boxShadow: fv ? cs.boxShadow : null,
      };
    });
    r14Check(
      r14Ring.focusVisible === true,
      "the focus probe needs [data-detail-close] on its :focus-visible face — the ring the design draws is the keyboard one",
    );
    r14Check(
      r14Ring.width === "2px" && r14Ring.style === "solid" && r14Ring.color === "rgb(15, 122, 115)",
      `[data-detail-close]'s focus outline is ${r14Ring.width} ${r14Ring.style} ${r14Ring.color}, expected 2px solid rgb(15, 122, 115) — the design's accent, not the UA's ring`,
    );
    r14Check(r14Ring.offset === "2px", `[data-detail-close]'s outline offset is ${r14Ring.offset}, expected 2px`);
    r14Check(
      r14Ring.boxShadow === "rgba(15, 122, 115, 0.35) 0px 0px 0px 4px",
      `[data-detail-close]'s focus halo is ${r14Ring.boxShadow}, expected rgba(15, 122, 115, 0.35) 0px 0px 0px 4px (--brand-focus-ring at 4px)`,
    );

    // The attachment section lives in Details; bring that panel back before
    // driving its rows.
    await page.click('[data-detail-tab="details"]');
    await page.waitForTimeout(120);

    /* ---- the attachment preview -------------------------------------------
       A row whose stored type the drawer can render opens its bytes in a
       **full-screen dialog** (implementation-only; the prototype has no preview
       arithmetic, so this interaction is measured rather than declared in the
       contract — the contract's rule kinds read a document, they cannot press a
       button).

       One row per family is opened in turn. The assertions that matter: the
       overlay covers the viewport and is teleported out of the drawer (whose
       transform would otherwise become its containing block), the source is a
       *blob* URL (the content route keeps saying `attachment`, so it must never
       be a direct navigation), focus lands on the close button, ✕ closes the
       dialog without closing the drawer and hands focus back to the row, and
       Escape does the same. The zip row is the negative: a type the drawer
       cannot render must not offer to open. */
    const previewFailures = [];
    const previewCheck = (ok, message) => { if (!ok) previewFailures.push(message); };
    const readPreview = () =>
      page.evaluate(() => {
        const overlay = document.querySelector("[data-attachment-preview]");
        const rect = overlay?.getBoundingClientRect() ?? null;
        return {
          viewport: { width: innerWidth, height: innerHeight },
          rows: [...document.querySelectorAll("[data-attachment-row]")].map((row) => ({
            name: row.querySelector("[data-attachment-name]")?.textContent?.trim() ?? "",
            nameTag: row.querySelector("[data-attachment-name]")?.tagName?.toLowerCase() ?? null,
            open: row.querySelector("[data-attachment-open]") !== null,
            popup: row.querySelector("[data-attachment-open]")?.getAttribute("aria-haspopup") ?? null,
            // The action cluster's order, read from the DOM rather than assumed:
            // the eye is the **view** affordance and sits before download.
            actions: [...row.querySelectorAll("[data-attachment-open], [data-attachment-download], [data-attachment-remove]")]
              .filter((element) => element.closest(".td-file-actions") !== null)
              .map((element) =>
                element.hasAttribute("data-attachment-open")
                  ? "open"
                  : element.hasAttribute("data-attachment-download")
                    ? "download"
                    : "remove",
              ),
          })),
          overlays: overlay
            ? [
                {
                  kind: overlay.getAttribute("data-attachment-preview-kind"),
                  role: overlay.getAttribute("role"),
                  modal: overlay.getAttribute("aria-modal"),
                  inDrawer: overlay.closest("[data-detail-drawer]") !== null,
                  rect: rect && { width: rect.width, height: rect.height, top: rect.top, left: rect.left },
                  image: overlay.querySelector("img")?.getAttribute("src") ?? null,
                  video: overlay.querySelector("video")?.getAttribute("src") ?? null,
                  pdf: overlay.querySelector("iframe")?.getAttribute("src") ?? null,
                  markdown: overlay.querySelector(".td-gfm")?.innerHTML ?? null,
                  close: overlay.querySelector("[data-attachment-preview-close]") !== null,
                  error: overlay.querySelector("[data-attachment-preview-error]") !== null,
                },
              ]
            : [],
          focus: document.activeElement?.hasAttribute?.("data-attachment-preview-close")
            ? "close"
            : document.activeElement?.hasAttribute?.("data-attachment-open")
              ? "row"
              : document.activeElement?.tagName?.toLowerCase() ?? null,
          drawerState: document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") ?? null,
        };
      });
    const pressAttachment = (name) =>
      page.evaluate((wanted) => {
        const row = [...document.querySelectorAll("[data-attachment-row]")].find(
          (entry) => entry.querySelector("[data-attachment-name]")?.textContent?.trim() === wanted,
        );
        row?.querySelector("[data-attachment-open]")?.click();
      }, name);
    const pressSelector = (selector) => page.evaluate((wanted) => document.querySelector(wanted)?.click(), selector);

    const previewRest = await readPreview();
    previewCheck(previewRest.rows.length === 5, `expected 5 attachment rows, read ${previewRest.rows.length}`);
    previewCheck(
      previewRest.rows.filter((row) => row.open).length === 4,
      `expected 4 previewable rows (md/png/pdf/mp4), read ${JSON.stringify(previewRest.rows)}`,
    );
    previewCheck(
      previewRest.rows.find((row) => row.name === "build-bundle.zip")?.open === false,
      "the zip row carries an open affordance; a type the drawer cannot render must not",
    );
    previewCheck(
      previewRest.rows.filter((row) => row.open).every((row) => row.popup === "dialog"),
      `a previewable row's button does not announce a dialog: ${JSON.stringify(previewRest.rows)}`,
    );
    previewCheck(previewRest.overlays.length === 0, "a preview overlay is present before anything was pressed");
    for (const row of previewRest.rows) {
      const expected = row.open ? "open,download,remove" : "download,remove";
      previewCheck(
        row.actions.join(",") === expected,
        `${row.name}: the action cluster reads ${row.actions.join(",") || "(none)"}, expected ${expected}`,
      );
      previewCheck(
        row.nameTag === "span",
        `${row.name}: the filename is a <${row.nameTag}>, expected a plain span — the eye button is the affordance`,
      );
    }

    for (const [name, kind, reader] of [
      ["focus-order-record.png", "image", "image"],
      ["layout-drawing.pdf", "pdf", "pdf"],
      ["walkthrough.mp4", "video", "video"],
      ["board-keyboard-spec.md", "markdown", "markdown"],
    ]) {
      await pressAttachment(name);
      await page.waitForTimeout(150);
      const read = await readPreview();
      const overlay = read.overlays[0];
      previewCheck(read.overlays.length === 1, `${name}: expected exactly one preview dialog, read ${read.overlays.length}`);
      previewCheck(overlay?.kind === kind, `${name}: preview kind ${JSON.stringify(overlay?.kind)}, expected ${kind}`);
      previewCheck(overlay?.role === "dialog" && overlay?.modal === "true", `${name}: the overlay is not a modal dialog`);
      previewCheck(overlay?.inDrawer === false, `${name}: the dialog renders inside the drawer; it must be teleported to the body`);
      previewCheck(
        overlay?.rect?.top === 0 &&
          overlay?.rect?.left === 0 &&
          Math.abs((overlay?.rect?.width ?? 0) - read.viewport.width) <= 1 &&
          Math.abs((overlay?.rect?.height ?? 0) - read.viewport.height) <= 1,
        `${name}: the dialog is ${JSON.stringify(overlay?.rect)} in a ${JSON.stringify(read.viewport)} viewport, expected to cover it`,
      );
      const source = overlay?.[reader] ?? null;
      previewCheck(typeof source === "string" && source.length > 0, `${name}: the ${kind} renderer received no source`);
      if (reader !== "markdown") {
        previewCheck(
          typeof source === "string" && source.startsWith("blob:"),
          `${name}: the ${kind} source is ${JSON.stringify(source)}, expected a blob: URL (never the content route directly)`,
        );
      }
      previewCheck(overlay?.close === true, `${name}: the dialog has no [data-attachment-preview-close]`);
      previewCheck(read.focus === "close", `${name}: focus after opening is ${read.focus}, expected the close button`);
    }

    await pressSelector("[data-attachment-preview-close]");
    await page.waitForTimeout(150);
    const previewClosed = await readPreview();
    previewCheck(previewClosed.overlays.length === 0, "✕ did not close the preview dialog");
    previewCheck(previewClosed.drawerState === "open", "closing the preview also closed the drawer");
    previewCheck(previewClosed.focus === "row", `focus after closing is ${previewClosed.focus}, expected the row's open button`);

    await pressAttachment("board-keyboard-spec.md");
    await page.waitForTimeout(150);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    const previewEscaped = await readPreview();
    previewCheck(previewEscaped.overlays.length === 0, "Escape did not close the preview dialog");
    previewCheck(previewEscaped.drawerState === "open", "Escape closed the drawer as well as the preview dialog");

    // The add box lives in the Relations panel; select it before focusing the
    // input (a hidden input cannot take focus, so the menu would never open).
    await page.click('[data-detail-tab="relations"]');
    await page.waitForTimeout(120);

    /* ---- TP-0075 ③ — the Depends-on add/delete/refuse loop -----------------
       The old control was a multi-chip set; this round made it a row list with
       one add box. Three gestures are driven: adding a prerequisite shows its
       row, the row's ✕ drops it, and a write the board refuses lands on the
       save region (`[data-detail-save-error]`) plus a danger toast. The fixture
       refuses TD-3 with the board's own RELATION_CYCLE code — the real guard
       lives on the server, and what this leg proves is that the client renders
       the refusal instead of swallowing it. */
    const dependsRowsRead = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("[data-detail-depends-list] [data-detail-depends-row]")].map((row) => ({
          value: (row.querySelector("[data-detail-depends-value]")?.textContent ?? "").trim(),
          title: (row.querySelector("[data-detail-depends-title]")?.textContent ?? "").trim(),
          status: row.querySelector("[data-detail-depends-status]")?.getAttribute("data-status") ?? null,
        })),
      );
    const chooseDepends = async (identifier) => {
      await page.evaluate(() => document.querySelector("[data-detail-depends-input]")?.focus());
      await page.waitForTimeout(80);
      await page.evaluate((wanted) => {
        const row = document.querySelector(`[data-detail-depends-option][data-detail-depends-value="${wanted}"]`);
        row?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      }, identifier);
      await page.waitForTimeout(250);
    };

    await chooseDepends("TD-4");
    const dependsAdded = await dependsRowsRead();
    r14Check(
      JSON.stringify(dependsAdded) ===
        JSON.stringify([
          { value: "TD-5", title: "Fix the renderer", status: "in_progress" },
          { value: "TD-4", title: "Polish the empty states", status: "todo" },
        ]),
      `adding TD-4 left the depends rows ${JSON.stringify(dependsAdded)}`,
    );
    const dependsDividers = await page.evaluate(() =>
      [...document.querySelectorAll("[data-detail-depends-list] [data-detail-depends-row]")].map(
        (row) => getComputedStyle(row).borderTopWidth,
      ),
    );
    r14Check(
      JSON.stringify(dependsDividers) === JSON.stringify(["0px", "1px"]),
      `the prerequisite cards draw a hairline only *between* two cards, got ${JSON.stringify(dependsDividers)}`,
    );

    await page.evaluate(() => {
      const row = [...document.querySelectorAll("[data-detail-depends-row]")].find(
        (entry) => (entry.querySelector("[data-detail-depends-value]")?.textContent ?? "").trim() === "TD-4",
      );
      row?.querySelector("[data-detail-depends-remove]")?.click();
    });
    await page.waitForTimeout(250);
    const dependsRemoved = await dependsRowsRead();
    r14Check(
      JSON.stringify(dependsRemoved) ===
        JSON.stringify([{ value: "TD-5", title: "Fix the renderer", status: "in_progress" }]),
      `removing TD-4 left the depends rows ${JSON.stringify(dependsRemoved)}`,
    );

    await chooseDepends("TD-3");
    const dependsRefused = await page.evaluate(() => ({
      state: document.querySelector("[data-detail-save]")?.getAttribute("data-save-state") ?? null,
      alertHidden: document.querySelector("[data-detail-save-error]")?.hasAttribute("hidden") ?? null,
      toasts: [...document.querySelectorAll('[data-toast][data-toast-kind="danger"] [data-toast-text]')].map((el) =>
        el.textContent.trim(),
      ),
    }));
    r14Check(dependsRefused.state === "error", `a refused dependency left the save state at ${dependsRefused.state}`);
    r14Check(dependsRefused.alertHidden === false, "a refused dependency did not open [data-detail-save-error]");
    r14Check(dependsRefused.toasts.length > 0, "a refused dependency produced no danger toast");

    /* ---- TP-0339 — the epic card's subtask progress ------------------------ */
    // TD-14's tree: TD-15 (todo) and TD-16 (in_progress) are direct children;
    // TD-17 is a grandchild and must not be counted. So 2 subtasks · 0 done.
    const epicSummary = await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find(
        (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === "TD-14",
      );
      const summary = card?.querySelector("[data-epic-summary]");
      const meter = card?.querySelector("[data-epic-meter]");
      return {
        total: summary?.getAttribute("data-epic-total") ?? null,
        done: summary?.getAttribute("data-epic-done") ?? null,
        value: meter ? meter.value : null,
        max: meter ? meter.max : null,
        metrics: (summary?.querySelector("[data-epic-metrics]")?.textContent ?? "").trim(),
        height: meter ? getComputedStyle(meter).height : null,
      };
    });
    r14Check(epicSummary.total === "2", `the epic card counts ${JSON.stringify(epicSummary.total)} subtasks, expected 2`);
    r14Check(epicSummary.done === "0", `the epic card counts ${JSON.stringify(epicSummary.done)} done, expected 0`);
    r14Check(
      epicSummary.value === 0 && epicSummary.max === 2,
      `the epic meter reads ${JSON.stringify([epicSummary.value, epicSummary.max])}, expected [0, 2]`,
    );
    r14Check(
      epicSummary.metrics.includes("2 subtasks") && epicSummary.metrics.includes("0 done"),
      `the epic line reads ${JSON.stringify(epicSummary.metrics)}, expected "2 subtasks · 0 done"`,
    );
    r14Check(epicSummary.height === "4px", `the epic meter is ${JSON.stringify(epicSummary.height)} tall, expected 4px`);

    /* ---- TP-0075 ①② — the epic's badge and recursive Children group -------- */
    await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find(
        (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === "TD-14",
      );
      card?.click();
    });
    await page.waitForTimeout(350);
    // The Children group is in the Relations panel; select it so the divider
    // and chip geometry are measured on a shown panel.
    await page.click('[data-detail-tab="relations"]');
    await page.waitForTimeout(150);
    const r14Epic = await page.evaluate(() => ({
      identifier: document.querySelector("[data-detail-identifier]")?.textContent.trim() ?? null,
      kind: document.querySelector("[data-detail-kind]")?.getAttribute("data-kind") ?? null,
      label: document.querySelector("[data-detail-kind-label]")?.textContent.trim() ?? null,
      rows: [...document.querySelectorAll("[data-detail-children] [data-detail-child]")].map((row) => [
        (row.querySelector("[data-detail-child-value]")?.textContent ?? "").trim(),
        (row.querySelector("[data-detail-child-title]")?.textContent ?? "").trim(),
        row.querySelector("[data-detail-child-status]")?.getAttribute("data-status") ?? null,
        (row.querySelector("[data-detail-child-status-label]")?.textContent ?? "").trim(),
      ]),
      // The user's shape: one card per subtask, a hairline between two (the
      // Acceptance tab's own `td-dv-item + td-dv-item` rule), and the stage
      // pinned to the card's inline end. Both are measurements, not class
      // names: a later stylesheet change cannot quietly drop either.
      dividers: [...document.querySelectorAll("[data-detail-children] [data-detail-child]")].map(
        (row) => getComputedStyle(row).borderTopWidth,
      ),
      chipRightGap: (() => {
        const row = document.querySelector("[data-detail-children] [data-detail-child]");
        const chip = row?.querySelector("[data-detail-child-status]");
        if (!row || !chip) return null;
        return Math.abs(row.getBoundingClientRect().right - chip.getBoundingClientRect().right);
      })(),
      // B09 — a card with subtasks states its ratio in the Evolution section's
      // own shape: the `done / total` line above the shared thin meter, from
      // the card's **direct** children (TD-14 has two; its grandchild TD-17
      // belongs to TD-15's meter, never this one).
      progress: (() => {
        const section = document.querySelector("[data-detail-progress]");
        if (!section) return null;
        const meter = section.querySelector("[data-progress-meter]");
        return {
          text: section.querySelector("[data-progress-text]")?.textContent.trim() ?? null,
          value: meter?.getAttribute("value") ?? null,
          max: meter?.getAttribute("max") ?? null,
        };
      })(),
    }));
    r14Check(r14Epic.identifier === "TD-14", `the epic leg opened ${JSON.stringify(r14Epic.identifier)}, expected TD-14`);
    r14Check(r14Epic.kind === "epic", `an epic's kind badge says data-kind=${JSON.stringify(r14Epic.kind)}, expected "epic"`);
    r14Check(["Epic", "epic"].includes(r14Epic.label), `an epic's kind badge reads ${JSON.stringify(r14Epic.label)}, expected Epic`);
    r14Check(
      JSON.stringify(r14Epic.rows) ===
        JSON.stringify([
          ["TD-16", "Child: relations rows", "in_progress", "In Progress"],
          ["TD-15", "Child: kind badge", "todo", "To Do"],
          ["TD-17", "Grandchild: descendant walk", "backlog", "Backlog"],
        ]),
      `the epic's Children group reads ${JSON.stringify(r14Epic.rows)}, expected its children sorted by action priority (in_progress -> todo -> backlog), including the grandchild`,
    );
    r14Check(
      JSON.stringify(r14Epic.dividers) === JSON.stringify(["0px", "1px", "1px"]),
      `the Children cards draw a hairline only *between* two cards, got ${JSON.stringify(r14Epic.dividers)}`,
    );
    r14Check(
      r14Epic.chipRightGap !== null && r14Epic.chipRightGap <= 0.5,
      `the Children stage chip is not pinned to the card's inline end (gap ${JSON.stringify(r14Epic.chipRightGap)}px)`,
    );
    r14Check(
      r14Epic.progress?.text === "0 of 2 subtasks done" &&
        r14Epic.progress?.value === "0" &&
        r14Epic.progress?.max === "2",
      `the epic's Progress section reads ${JSON.stringify(r14Epic.progress)}; expected "0 of 2 subtasks done" from its two direct children (TD-15, TD-16)`,
    );

    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    const drawerClosed = await page.evaluate(() => document.querySelector("[data-detail-drawer]")?.getAttribute("data-state"));

    // The shared "Move to" menu: opened from a card's kebab. The board offers
    // only the human-facing subset (`web/src/stores/board.js` `UI_TRANSITIONS`),
    // so the expected row count is read off the card the menu was opened on; a
    // card with no target keeps a disabled kebab and never opens a menu.
    // TP-0125 — `in_progress` gains three human exits and `in_review` three
    // (including `canceled`). TP-0127 — `blocked` gains its three (todo, the
    // queue, abandon). The count is the number of targets, not cards.
    const MOVE_ROWS = { backlog: 2, todo: 2, in_progress: 3, awaiting: 0, in_review: 3, blocked: 3, done: 0, canceled: 0 };
    const moveMenu = await page.evaluate((rows) => {
      const card = [...document.querySelectorAll("[data-card]")].find((el) => (rows[el.getAttribute("data-status")] ?? 0) > 0);
      card?.querySelector("[data-card-menu]")?.click();
      return { cardStatus: card?.getAttribute("data-status") ?? null };
    }, MOVE_ROWS);
    await page.waitForTimeout(120);
    moveMenu.open = await page.evaluate(() => !!document.querySelector("[data-move-menu]"));
    moveMenu.rows = await page.evaluate(() => document.querySelectorAll("[data-move-to]").length);
    moveMenu.expected = MOVE_ROWS[moveMenu.cardStatus];
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
    // TP-0125 — the two new claim-cycle menus, read by target status. Opening a
    // menu writes nothing; Escape closes it.
    const menuTargetsFor = async (status) => {
      await page.evaluate((wanted) => {
        const card = [...document.querySelectorAll("[data-card]")].find(
          (el) => el.getAttribute("data-status") === wanted,
        );
        card?.querySelector("[data-card-menu]")?.click();
      }, status);
      // Vue renders the menu on its own tick; read after it lands.
      await page.waitForTimeout(120);
      const targets = await page.evaluate(() =>
        [...document.querySelectorAll("[data-move-to]")].map((el) => el.getAttribute("data-status")),
      );
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);
      return targets;
    };
    moveMenu.inProgressTargets = await menuTargetsFor("in_progress");
    moveMenu.inReviewTargets = await menuTargetsFor("in_review");
    moveMenu.blockedTargets = await menuTargetsFor("blocked");
    // A status with no human-facing target keeps the kebab (the part set is
    // invariant) but disables it, so an empty menu cannot open. `done` is still
    // one; `blocked` is not any more (TP-0127).
    moveMenu.locked = await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find((el) => el.getAttribute("data-status") === "done");
      const kebab = card?.querySelector("[data-card-menu]");
      if (!kebab) return null;
      kebab.click();
      return kebab.disabled === true;
    });
    await page.waitForTimeout(120);
    moveMenu.lockedMenu = await page.evaluate(() => !!document.querySelector("[data-move-menu]"));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);

    // Theme is a three-state cycle: three presses return to where it started.
    const themeStart = await page.evaluate(() => document.documentElement.getAttribute("data-theme-mode"));
    const themeRun = [];
    for (let i = 0; i < 3; i++) {
      await page.click("[data-theme-switch]");
      await page.waitForTimeout(80);
      themeRun.push(await page.evaluate(() => document.documentElement.getAttribute("data-theme-mode")));
    }
    const themeEnd = themeRun.at(-1);

    // Language: switch to zh, assert <html lang>, then back to en. The options
    // live inside a floating menu (M2: a `div[data-lang-menu]`, teleported out of
    // the sidebar's scroll container) that would otherwise have to be opened for
    // a hit-test, so the handler is invoked directly (the binding is the same).
    await page.evaluate(() => document.querySelector('[data-lang-option="zh"]')?.click());
    await page.waitForTimeout(150);
    const langAfterZh = await page.evaluate(() => document.documentElement.getAttribute("lang"));
    // TP-0339 — the epic line is a computed over the language ref, so the same
    // card re-words without a reload: the numbers stay, the words change.
    const epicLineIn = () =>
      page.evaluate(() => {
        const card = [...document.querySelectorAll("[data-card]")].find(
          (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === "TD-14",
        );
        return (card?.querySelector("[data-epic-metrics]")?.textContent ?? "").trim();
      });
    const epicLineZh = await epicLineIn();
    await page.evaluate(() => document.querySelector('[data-lang-option="en"]')?.click());
    await page.waitForTimeout(150);
    const langAfterEn = await page.evaluate(() => document.documentElement.getAttribute("lang"));
    const epicLineEn = await epicLineIn();

    // P1 — a card that stopped for a human opens where the question and the
    // comment box are. The composer sits above the newest-first list, and the
    // hint states what submitting does on this card.
    await page.click('[data-card][data-identifier="TD-13"] [data-card-title]');
    // The drawer renders asynchronously, and a shared runner does not guarantee
    // the 200ms a developer's machine does: wait for the exact state the three
    // assertions below read, then read it. A genuine regression still fails them
    // — the wait times out and the assertion reports the state it found.
    await page
      .waitForFunction(
        () => {
          const selected = [...document.querySelectorAll("[data-detail-tab]")].find(
            (tab) => tab.getAttribute("aria-selected") === "true",
          );
          const comments = document.querySelector("[data-detail-comments]");
          const hint = comments?.querySelector("[data-i18n='drawer.commentHintAwaiting']");
          return (
            selected?.getAttribute("data-detail-tab") === "activity" &&
            comments?.firstElementChild?.matches("[data-comment-form]") &&
            /Submitting answers/.test(hint?.textContent ?? "")
          );
        },
        null,
        { timeout: 5000 },
      )
      .catch(() => {});
    const awaitingDrawer = await page.evaluate(() => ({
      selected: [...document.querySelectorAll("[data-detail-tab]")]
        .filter((tab) => tab.getAttribute("aria-selected") === "true")
        .map((tab) => tab.getAttribute("data-detail-tab")),
      formFirst: document.querySelector("[data-detail-comments]")?.firstElementChild?.matches("[data-comment-form]") ?? false,
      hint: document.querySelector("[data-detail-comments] [data-i18n='drawer.commentHintAwaiting']")?.textContent?.trim() ?? "",
      // The status trigger is locked for a status with no human-facing target
      // (`awaiting` here), so the reader is not invited into an all-inert menu.
      statusLocked: document.querySelector("[data-detail-status]")?.disabled === true,
    }));
    drawerTabsCheck(
      awaitingDrawer.selected.join(",") === "activity",
      `an awaiting card opens on ${awaitingDrawer.selected.join("/")}, expected activity`,
    );
    drawerTabsCheck(awaitingDrawer.formFirst, "the comment form must sit above the comment list");
    drawerTabsCheck(/Submitting answers/.test(awaitingDrawer.hint), `awaiting hint ${JSON.stringify(awaitingDrawer.hint)}`);
    drawerTabsCheck(awaitingDrawer.statusLocked, "an awaiting card's status trigger must be locked");
    await page.click("[data-detail-close]");
    await page.waitForTimeout(150);

    // ---- R6 · the eight findings, checked in the browser ---------------------
    //
    // Three of the contract's checks are relations rather than values — which
    // glyph is visible *versus which mode the cell names*, whether the panel's
    // transform actually centres it, and whether a long title really stops at
    // two lines. They are measured here, in the live page, next to the
    // declarative rules above.
    const r6Failures = [];
    const r6Check = (ok, message) => { if (!ok) r6Failures.push(message); };

    // ⑦ — sweep the three-state cycle: the visible glyph must be the one the
    // cell's own `data-theme-mode` names, at every stop.
    const themeSweep = [];
    for (let i = 0; i < 3; i++) {
      await page.click("[data-theme-switch]");
      await page.waitForTimeout(80);
      themeSweep.push(await page.evaluate(() => {
        const cell = document.querySelector("[data-theme-switch]");
        const icons = [...cell.querySelectorAll("svg[data-theme-icon]")];
        const visible = icons.filter((el) => getComputedStyle(el).display !== "none");
        return {
          mode: cell.getAttribute("data-theme-mode"),
          icons: icons.length,
          visible: visible.map((el) => el.getAttribute("data-theme-icon")),
          visibleWidth: visible[0] ? visible[0].getBoundingClientRect().width : 0,
          literalFalse: cell.querySelectorAll('svg[data-theme-icon][hidden="false"]').length,
        };
      }));
    }
    for (const stop of themeSweep) {
      r6Check(stop.icons === 3, `theme cell holds ${stop.icons} glyphs, expected 3`);
      r6Check(stop.visible.length === 1, `mode ${stop.mode}: ${stop.visible.length} glyphs visible, expected 1`);
      r6Check(stop.visible[0] === stop.mode, `mode ${stop.mode}: the visible glyph is ${stop.visible.join(",")}`);
      r6Check(stop.visibleWidth > 0, `mode ${stop.mode}: the visible glyph has no width`);
      r6Check(stop.literalFalse === 0, `mode ${stop.mode}: ${stop.literalFalse} glyph(s) carry a literal hidden="false"`);
    }

    // ④ — a title longer than two lines is clipped to exactly two, and the
    // button fills the card's content box (the design's `width:100%`).
    const titleGeometry = await page.evaluate(() => {
      const title = document.querySelector("[data-card-title]");
      const card = title.closest("[data-card]");
      const original = title.textContent;
      title.textContent = "A deliberately long card title that has to wrap ".repeat(6).trim();
      const lineHeight = Number.parseFloat(getComputedStyle(title).lineHeight);
      const cardStyle = getComputedStyle(card);
      const contentWidth = card.getBoundingClientRect().width
        - Number.parseFloat(cardStyle.paddingLeft) - Number.parseFloat(cardStyle.paddingRight)
        - Number.parseFloat(cardStyle.borderLeftWidth) - Number.parseFloat(cardStyle.borderRightWidth);
      const measured = {
        clientHeight: title.clientHeight,
        scrollHeight: title.scrollHeight,
        lineHeight,
        width: title.getBoundingClientRect().width,
        contentWidth,
      };
      title.textContent = original;
      return measured;
    });
    r6Check(titleGeometry.scrollHeight > titleGeometry.clientHeight, "a long title is not clipped vertically");
    r6Check(
      Math.abs(titleGeometry.clientHeight - 2 * titleGeometry.lineHeight) <= 1,
      `a long title is ${titleGeometry.clientHeight}px tall, expected two lines (${2 * titleGeometry.lineHeight}px)`,
    );
    r6Check(
      Math.abs(titleGeometry.width - titleGeometry.contentWidth) <= 1,
      `the title is ${titleGeometry.width}px wide, the card's content box is ${titleGeometry.contentWidth}px`,
    );

    // ⑦⑧ — the rail (≤1023px): the declarative rules above carry the cell's own
    // metrics; this is where they are evaluated.
    await page.setViewportSize({ width: 980, height: 900 });
    await page.waitForTimeout(150);
    const railResults = await evaluateRuleSet(railRules);
    const rail = await page.evaluate(() => {
      const caret = document.querySelector("[data-lang-select] svg.td-caret");
      return {
        caretDisplay: caret ? getComputedStyle(caret).display : null,
        labelDisplay: (() => {
          const label = document.querySelector("[data-lang-label]");
          return label ? getComputedStyle(label).display : null;
        })(),
      };
    });
    r6Check(rail.caretDisplay === "none", `at 980px the caret's display is ${rail.caretDisplay}, expected none`);
    r6Check(rail.labelDisplay === "none", `at 980px the footer label's display is ${rail.labelDisplay}, expected none`);

    // C-RAIL-1 — the rail chip is the project's **effective prefix**, and this is
    // the one viewport where it is visible, so the ruling's core assertion (D1)
    // is measured here: the chip of the project the board is showing must be the
    // token its cards are numbered with. Everything below is read off the live
    // DOM and compared **relationally** — no fixture chip value is written down
    // as an expectation, because the chip's source is the wire, not this file.
    const railChips = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-project-list] [data-project]")];
      return {
        rows: rows.map((row) => {
          const chip = row.querySelector("[data-side-icon]");
          return {
            project: row.getAttribute("data-project"),
            current: row.getAttribute("aria-current") === "page",
            chip: chip ? chip.textContent : null,
            display: chip ? getComputedStyle(chip).display : null,
          };
        }),
        // The board shows the *current* project's cards, so their identifiers
        // carry that project's prefix — which is what the rail chip must repeat.
        // An identifier is `<PREFIX>-<serial>`, and a prefix may itself contain
        // `-`, so the serial is the last segment.
        identifiers: [...document.querySelectorAll("[data-card]")]
          .map((card) => card.getAttribute("data-identifier"))
          .filter(Boolean),
      };
    });
    const chipRows = railChips.rows;
    r6Check(chipRows.length > 0, "the rail lists no project rows");
    r6Check(
      chipRows.every((row) => row.chip !== null),
      `a project row carries no [data-side-icon] chip (${chipRows.map((r) => r.project).join(", ")})`,
    );
    r6Check(
      chipRows.every((row) => (row.chip ?? "").length > 0),
      `a rail chip is empty (${chipRows.map((r) => `${r.project}=${JSON.stringify(r.chip)}`).join(", ")})`,
    );
    r6Check(
      chipRows.every((row) => row.display !== "none"),
      `a rail chip is hidden at 980px: ${chipRows.map((r) => `${r.project}=${r.display}`).join(", ")}`,
    );
    const currentRow = chipRows.find((row) => row.current);
    r6Check(currentRow !== undefined, "no project row is marked aria-current=page");
    // D1 — the chip must be the token the current project's cards are **numbered
    // with**. Anchored on the card the interaction pass opens (`TD-1`) rather
    // than on "every card agrees": the fixture deliberately keeps one off-prefix
    // card in the same project (`PROJ-0007`, the R12 long-identifier anchor) and
    // its identifiers are hand-written, so unanimity is not a property of this
    // data — the *link* between chip and identifier is what C-RAIL-1 rules on.
    const anchorIdentifier = "TD-1";
    const anchor = railChips.identifiers.find((identifier) => identifier === anchorIdentifier);
    const seenPrefixes = [...new Set(railChips.identifiers.map((id) => id.slice(0, id.lastIndexOf("-"))))];
    r6Check(anchor !== undefined, `the fixture's anchor card ${anchorIdentifier} is not on the board`);
    r6Check(
      anchor !== undefined && currentRow !== undefined && anchor.startsWith(`${currentRow.chip}-`),
      `the current project's rail chip is ${JSON.stringify(currentRow?.chip)} but its anchor card is numbered ${anchor} (board prefixes: ${seenPrefixes.join(", ")}) — C-RAIL-1 D1`,
    );

    // B03 "prefix monogram, **rail only**": the same span is hidden again at full
    // width, where the name identifies the row (C-RAIL-1 §8 D3).
    await page.setViewportSize({ width: 1512, height: 900 });
    await page.waitForTimeout(150);
    const wideChipDisplay = await page.evaluate(() =>
      [...document.querySelectorAll("[data-project-list] [data-side-icon]")].map((el) => getComputedStyle(el).display),
    );
    r6Check(
      wideChipDisplay.length > 0 && wideChipDisplay.every((display) => display === "none"),
      `at 1512px the rail chips are ${wideChipDisplay.join(",")}, expected none (B03: rail only)`,
    );
    await page.setViewportSize({ width: 980, height: 900 });
    await page.waitForTimeout(150);

    // ③ — the settings dialog is the prototype's centred modal: open it at the
    // measured viewport and check the geometry, then close it again.
    await page.setViewportSize({ width: 1512, height: 950 });
    await page.waitForTimeout(150);
    await page.click("[data-access-open]");
    // The panel is persistent now: wait for `GET /api/v1/access` to fill the
    // draft before measuring anything that depends on it (rows, switch, Save).
    await page.waitForFunction(
      () => document.querySelector("[data-access-panel]")?.getAttribute("data-access-loaded") === "true",
      { timeout: 5_000 },
    );
    await page.waitForTimeout(200);
    const panelResults = await evaluateRuleSet(panelRules);
    const panelGeometry = await page.evaluate(() => {
      const panel = document.querySelector("[data-access-panel]");
      const box = panel.getBoundingClientRect();
      const labelledby = panel.getAttribute("aria-labelledby");
      return {
        transform: getComputedStyle(panel).transform,
        box: { width: box.width, height: box.height, left: box.left, top: box.top },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        labelledby,
        labelledbyTarget: labelledby !== null && document.getElementById(labelledby) !== null,
        state: panel.getAttribute("data-state"),
        cidrRows: document.querySelectorAll("[data-cidr-row]").length,
        tokenMask: (document.querySelector("[data-token-value]")?.textContent ?? "").trim(),
        tokenIconsVisible: [...document.querySelectorAll("svg[data-token-icon]")]
          .filter((el) => getComputedStyle(el).display !== "none")
          .map((el) => el.getAttribute("data-token-icon")),
      };
    });
    const matrix = /matrix\(([^)]+)\)/.exec(panelGeometry.transform);
    const shift = matrix ? matrix[1].split(",").map((n) => Number.parseFloat(n.trim())) : null;
    r6Check(panelGeometry.state === "open", `the settings panel opened with data-state=${panelGeometry.state}`);
    r6Check(shift !== null, `the settings panel's transform is ${panelGeometry.transform}, not a matrix`);
    if (shift !== null) {
      r6Check(
        Math.abs(shift[4] + panelGeometry.box.width / 2) <= 1,
        `the settings panel is not centred horizontally (translateX ${shift[4]} for width ${panelGeometry.box.width})`,
      );
      r6Check(
        Math.abs(shift[5] + panelGeometry.box.height / 2) <= 1,
        `the settings panel is not centred vertically (translateY ${shift[5]} for height ${panelGeometry.box.height})`,
      );
    }
    r6Check(panelGeometry.labelledbyTarget, `the panel's aria-labelledby="${panelGeometry.labelledby}" has no target`);
    r6Check(panelGeometry.cidrRows === 2, `the CIDR list has ${panelGeometry.cidrRows} rows, expected 2`);
    r6Check(/^td_•+$/.test(panelGeometry.tokenMask), `the token mask is ${JSON.stringify(panelGeometry.tokenMask)}`);
    r6Check(
      panelGeometry.tokenIconsVisible.length === 1,
      `${panelGeometry.tokenIconsVisible.length} token glyphs visible, expected 1`,
    );

    // ③ continued — B19's **internal** layout is the prototype's own. The R6
    // round restored the panel's outer form only; the body order, the
    // allow-list / token boxes and the icon controls were left to arbitrary
    // utilities. `design/prototype/index.html` B19 (measured at 1512×950 on
    // 2026-10-19) is the oracle for every value below.
    const b19 = await page.evaluate(() => {
      const panel = document.querySelector("[data-access-panel]");
      const body = panel?.querySelector(".td-access-body");
      const kids = body ? [...body.children] : [];
      const indexOf = (selector) => kids.findIndex((el) => el.matches(selector));
      const css = (el, props) => {
        if (!el) return null;
        const style = getComputedStyle(el);
        return Object.fromEntries(props.map((prop) => [prop, style[prop]]));
      };
      const q = (selector) => panel?.querySelector(selector) ?? null;
      const scrimProbe = document.createElement("div");
      scrimProbe.style.backgroundColor = "var(--brand-scrim)";
      document.body.append(scrimProbe);
      const expectedScrim = getComputedStyle(scrimProbe).backgroundColor;
      scrimProbe.remove();
      const overlay = document.querySelector("[data-access-overlay]");
      return {
        order: {
          bind: indexOf('[data-i18n="access.model.bind"]'),
          cidr: indexOf("[data-cidr-whitelist]"),
          tokenLead: indexOf('[data-i18n="access.model.token"]'),
          token: indexOf("[data-token-block]"),
        },
        title: css(q("#td-access-title"), ["fontSize", "fontWeight"]),
        lead: css(q('[data-i18n="access.model.bind"]'), ["fontSize", "lineHeight", "color"]),
        close: { cls: q("[data-access-close]")?.className ?? null, svg: Boolean(q("[data-access-close] svg")) },
        reveal: { cls: q("[data-token-reveal]")?.className ?? null },
        copy: {
          cls: q("[data-token-copy]")?.className ?? null,
          text: q("[data-token-copy]")?.textContent.trim() ?? null,
          svg: Boolean(q("[data-token-copy] svg")),
        },
        reset: {
          cls: q("[data-token-reset]")?.className ?? null,
          text: q("[data-token-reset]")?.textContent.trim() ?? null,
          svg: Boolean(q("[data-token-reset] svg")),
        },
        token: css(q("[data-token-block]"), ["marginTop", "padding", "backgroundColor", "borderTopWidth", "borderTopColor", "borderRadius"]),
        tokenTitle: css(q(".td-token-title"), ["fontSize", "fontWeight", "color"]),
        tokenValue: css(q("[data-token-value]"), ["height", "fontSize", "color", "backgroundColor", "borderTopWidth", "borderRadius", "padding"]),
        notes: {
          count: panel?.querySelectorAll(".td-token-notes").length ?? 0,
          font: css(q(".td-token-notes"), ["fontSize", "color"]),
          spans: [...(panel?.querySelectorAll(".td-token-notes > span") ?? [])].map((span) => getComputedStyle(span).display),
        },
        cidrList: css(q(".td-cidr-list"), ["borderTopWidth", "borderRadius"]),
        cidrRow: css(q("[data-cidr-row]"), ["padding", "gap"]),
        cidrRow2: css(panel?.querySelectorAll("[data-cidr-row]")[1], ["borderTopWidth"]),
        switch: { disabled: q("[data-cidr-switch]")?.disabled ?? null, cls: q("[data-cidr-switch]")?.className ?? null },
        overlay: {
          state: overlay?.getAttribute("data-state") ?? null,
          background: overlay ? getComputedStyle(overlay).backgroundColor : null,
          expectedScrim,
        },
        ariaHidden: panel?.getAttribute("aria-hidden") ?? null,
        focusClose: document.activeElement === q("[data-access-close]"),
        foot: css(q(".td-access-foot"), ["justifyContent", "paddingRight"]),
        // The Save is the only child of a clean footer; its right edge must sit
        // on the footer's content edge, not the panel's left.
        saveOffset: (() => {
          const foot = q(".td-access-foot");
          const save = q("[data-access-save]");
          if (!foot || !save) return null;
          const paddingRight = Number.parseFloat(getComputedStyle(foot).paddingRight);
          return Math.round(foot.getBoundingClientRect().right - paddingRight - save.getBoundingClientRect().right);
        })(),
      };
    });
    r6Check(
      b19.order.bind === 0 &&
        b19.order.bind < b19.order.cidr &&
        b19.order.cidr < b19.order.tokenLead &&
        b19.order.tokenLead < b19.order.token,
      `B19 body order is bind=${b19.order.bind}, cidr=${b19.order.cidr}, token-lead=${b19.order.tokenLead}, token=${b19.order.token}; expected bind → cidr → token-lead → token`,
    );
    r6Check(
      b19.title?.fontSize === "16px" && b19.title?.fontWeight === "600",
      `the panel title is ${b19.title?.fontSize}/${b19.title?.fontWeight}, expected the prototype's 16px/600`,
    );
    r6Check(
      b19.lead?.fontSize === "13px" && b19.lead?.color === "rgb(74, 85, 94)",
      `the bind lead is ${b19.lead?.fontSize}/${b19.lead?.color}, expected the prototype's 13px/rgb(74, 85, 94)`,
    );
    r6Check(
      /td-iconbtn/.test(b19.close.cls ?? "") && b19.close.svg,
      `the close control is ${b19.close.cls}${b19.close.svg ? "" : " without a glyph"}, expected an icon-only .td-iconbtn`,
    );
    r6Check(/td-iconbtn/.test(b19.reveal.cls ?? ""), `the reveal control is ${b19.reveal.cls}, expected .td-iconbtn`);
    for (const [name, control] of [["copy", b19.copy], ["reset", b19.reset]]) {
      r6Check(
        /td-iconbtn/.test(control.cls ?? "") && control.svg && control.text === "",
        `the ${name} control is ${control.cls} with text ${JSON.stringify(control.text)}; expected an icon-only .td-iconbtn`,
      );
    }
    r6Check(
      b19.token?.backgroundColor === "rgb(245, 246, 247)" &&
        b19.token?.padding === "12px" &&
        b19.token?.borderTopWidth === "1px" &&
        b19.token?.borderRadius === "8px",
      `the token block is ${b19.token?.backgroundColor}, ${b19.token?.padding}, ${b19.token?.borderTopWidth}/${b19.token?.borderRadius}; expected the prototype's sunken 12px box`,
    );
    r6Check(
      b19.tokenTitle?.fontSize === "12px" && b19.tokenTitle?.fontWeight === "600",
      `the token title is ${b19.tokenTitle?.fontSize}/${b19.tokenTitle?.fontWeight}, expected 12px/600`,
    );
    r6Check(
      b19.tokenValue?.height === "32px" &&
        b19.tokenValue?.borderTopWidth === "1px" &&
        b19.tokenValue?.borderRadius === "6px",
      `the token value is ${b19.tokenValue?.height} high, border ${b19.tokenValue?.borderTopWidth}/${b19.tokenValue?.borderRadius}; expected the prototype's 32px field`,
    );
    r6Check(
      b19.notes.count === 1 && b19.notes.font?.fontSize === "11px" && b19.notes.spans.join(",") === "block,block",
      `the token notes are ${b19.notes.count} block(s) at ${b19.notes.font?.fontSize} with spans ${b19.notes.spans.join(",")}; expected one .td-token-notes holding two block spans at 11px`,
    );
    r6Check(
      b19.cidrList?.borderTopWidth === "1px" && b19.cidrList?.borderRadius === "6px",
      `the allow-list box has border ${b19.cidrList?.borderTopWidth}/${b19.cidrList?.borderRadius}, expected 1px/6px`,
    );
    r6Check(
      b19.cidrRow?.padding === "6px 8px" && b19.cidrRow2?.borderTopWidth === "1px",
      `the allow-list row padding is ${b19.cidrRow?.padding} and the second row's rule is ${b19.cidrRow2?.borderTopWidth}; expected 6px 8px and 1px`,
    );
    r6Check(
      b19.switch.disabled === false && /td-toggle/.test(b19.switch.cls ?? ""),
      `the allow-list switch is ${b19.switch.disabled ? "disabled" : "enabled"} with class ${b19.switch.cls}; expected the prototype's movable .td-toggle`,
    );
    r6Check(
      b19.overlay.state === "open" && b19.overlay.background === b19.overlay.expectedScrim,
      `the scrim is data-state=${b19.overlay.state} at ${b19.overlay.background}, expected open and --brand-scrim (${b19.overlay.expectedScrim})`,
    );
    r6Check(b19.ariaHidden === "false", `the open panel carries aria-hidden=${b19.ariaHidden}, expected false`);
    r6Check(b19.focusClose, "opening the settings panel did not move focus to its close control");
    r6Check(
      b19.foot?.justifyContent === "flex-end" && b19.saveOffset === 0,
      `the Save footer is ${b19.foot?.justifyContent} with the button ${b19.saveOffset}px from the content edge; expected flex-end and 0`,
    );

    // The panel is persistent: the draft starts clean, the token is the saved
    // credential, Copy copies it, and one Save writes the switch, the ranges
    // and a staged rotation together.
    const loadedDraft = await page.evaluate(() => ({
      values: [...document.querySelectorAll("[data-cidr-value]")].map((el) => el.value),
      checked: document.querySelector("[data-cidr-switch]").checked,
      saveDisabled: document.querySelector("[data-access-save]").disabled,
    }));
    r6Check(
      loadedDraft.values.join(",") === "192.168.0.0/16,10.0.0.0/8",
      `the loaded ranges are ${loadedDraft.values.join(",")}, expected the two defaults`,
    );
    r6Check(loadedDraft.checked === false, "the default allow-list switch loaded checked; it starts off");
    r6Check(loadedDraft.saveDisabled === true, "Save is enabled on a clean draft");

    await page.evaluate(() => document.querySelector("[data-token-reveal]").click());
    await page.waitForTimeout(60);
    const revealedToken = await page.evaluate(() => document.querySelector("[data-token-value]").textContent.trim());
    r6Check(
      revealedToken === data.access.token,
      `Reveal shows ${JSON.stringify(revealedToken)}, expected the persisted fixture token`,
    );

    await page.evaluate(() => document.querySelector("[data-token-copy]").click());
    await page.waitForTimeout(60);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    r6Check(copied === data.access.token, `Copy put ${JSON.stringify(copied)} on the clipboard, expected the token`);
    await page.evaluate(() => document.querySelector("[data-token-reveal]").click());

    // The switch is a draft: it moves and dims the list, but nothing is
    // persisted until Save.
    await page.evaluate(() => document.querySelector("[data-cidr-switch]").click());
    await page.waitForTimeout(120);
    const cidrOn = await page.evaluate(() => ({
      enabled: document.querySelector("[data-cidr-whitelist]").getAttribute("data-cidr-enabled"),
      listOpacity: getComputedStyle(document.querySelector("[data-cidr-list]")).opacity,
      saveDisabled: document.querySelector("[data-access-save]").disabled,
    }));
    r6Check(
      cidrOn.enabled === "true" && cidrOn.listOpacity === "1",
      `the allow-list switch left data-cidr-enabled=${cidrOn.enabled} and the list at opacity ${cidrOn.listOpacity}; expected true/1`,
    );
    r6Check(cidrOn.saveDisabled === false, "toggling the switch did not dirty the draft");
    r6Check(data.access.allow_list.enabled === false, "the switch persisted before Save");

    // Remove the second row, add a new one and fill it.
    await page.evaluate(() => document.querySelectorAll("[data-cidr-remove]")[1].click());
    await page.waitForTimeout(60);
    r6Check(
      (await page.evaluate(() => document.querySelectorAll("[data-cidr-row]").length)) === 1,
      "removing a range did not drop its row",
    );
    await page.evaluate(() => document.querySelector("[data-cidr-add]").click());
    await page.waitForTimeout(60);
    await page.fill("[data-cidr-row]:last-child [data-cidr-value]", "172.16.0.0/12");
    await page.waitForTimeout(60);
    const editedDraft = await page.evaluate(() => ({
      values: [...document.querySelectorAll("[data-cidr-value]")].map((el) => el.value),
      saveDisabled: document.querySelector("[data-access-save]").disabled,
    }));
    r6Check(
      editedDraft.values.join(",") === "192.168.0.0/16,172.16.0.0/12",
      `the edited draft is ${editedDraft.values.join(",")}`,
    );
    r6Check(editedDraft.saveDisabled === false, "a filled, dirty draft still has Save disabled");

    // A Reset clears the field and shows the "generated on save" placeholder;
    // it must not touch the credential before Save.
    await page.evaluate(() => document.querySelector("[data-token-reset]").click());
    await page.waitForTimeout(60);
    const stagedReset = await page.evaluate(() => ({
      revealed: document.querySelector("[data-token-block]").getAttribute("data-token-revealed"),
      placeholder: Boolean(document.querySelector("[data-token-placeholder]")),
      token: document.querySelector("[data-token-value]").textContent.trim(),
      revealDisabled: document.querySelector("[data-token-reveal]").disabled,
      copyDisabled: document.querySelector("[data-token-copy]").disabled,
    }));
    r6Check(stagedReset.revealed === "false", "a staged Reset revealed a token that does not exist yet");
    r6Check(stagedReset.placeholder, "Reset did not clear the field and show its placeholder");
    r6Check(
      stagedReset.token !== "" && stagedReset.token !== "td_••••••••••••" && !stagedReset.token.startsWith("td_"),
      `a staged Reset left ${JSON.stringify(stagedReset.token)} in the field, expected only the placeholder`,
    );
    r6Check(stagedReset.revealDisabled && stagedReset.copyDisabled, "a staged Reset left Reveal/Copy active on an empty field");
    r6Check(data.access.rotations === 0, "Reset rotated the token before Save");

    // One Save commits the switch, every range and the rotation, then closes.
    await page.evaluate(() => document.querySelector("[data-access-save]").click());
    await page.waitForTimeout(300);
    const savedDraft = await page.evaluate(() => ({
      state: document.querySelector("[data-access-panel]")?.getAttribute("data-state"),
      hidden: document.querySelector("[data-access-panel]")?.hasAttribute("hidden"),
      overlayState: document.querySelector("[data-access-overlay]")?.getAttribute("data-state"),
      overlayHidden: document.querySelector("[data-access-overlay]")?.hasAttribute("hidden"),
      focusOpener: document.activeElement?.hasAttribute("data-access-open") ?? false,
      rows: [...document.querySelectorAll("[data-cidr-value]")].map((el) => el.value),
      enabled: document.querySelector("[data-cidr-whitelist]").getAttribute("data-cidr-enabled"),
      token: document.querySelector("[data-token-value]").textContent.trim(),
    }));
    r6Check(savedDraft.state === "closed" && savedDraft.hidden === true, "Save did not close the settings panel");
    r6Check(
      savedDraft.overlayState === "closed" && savedDraft.overlayHidden === true,
      `Save left the scrim at ${savedDraft.overlayState}, hidden=${savedDraft.overlayHidden}`,
    );
    r6Check(savedDraft.focusOpener, "Save did not return focus to [data-access-open]");
    r6Check(savedDraft.rows.join(",") === "192.168.0.0/16,172.16.0.0/12", `Save left the rows as ${savedDraft.rows.join(",")}`);
    r6Check(savedDraft.enabled === "true", `Save left the switch at ${savedDraft.enabled}`);
    r6Check(savedDraft.token === data.access.token, `Save left ${JSON.stringify(savedDraft.token)} in the field, expected the new token`);
    r6Check(
      data.access.allow_list.enabled === true && data.access.allow_list.cidrs.join(",") === "192.168.0.0/16,172.16.0.0/12",
      `the fixture received ${JSON.stringify(data.access.allow_list)}`,
    );
    r6Check(data.access.rotations === 1, `the fixture saw ${data.access.rotations} rotations, expected 1`);

    // Persistence across a close/reopen (the same code path a refresh takes):
    // the saved policy and the rotated token are read back, and the draft is
    // clean again.
    await page.click("[data-access-open]");
    await page.waitForFunction(
      () => document.querySelector("[data-access-panel]")?.getAttribute("data-access-loaded") === "true",
      { timeout: 5_000 },
    );
    await page.waitForTimeout(120);
    const accessReopened = await page.evaluate(() => ({
      values: [...document.querySelectorAll("[data-cidr-value]")].map((el) => el.value),
      enabled: document.querySelector("[data-cidr-whitelist]").getAttribute("data-cidr-enabled"),
      masked: document.querySelector("[data-token-value]").textContent.trim(),
      saveDisabled: document.querySelector("[data-access-save]").disabled,
    }));
    r6Check(
      accessReopened.values.join(",") === "192.168.0.0/16,172.16.0.0/12",
      `a reopened panel shows ${accessReopened.values.join(",")}, expected the saved ranges`,
    );
    r6Check(accessReopened.enabled === "true", `a reopened panel shows the switch at ${accessReopened.enabled}, expected true`);
    r6Check(accessReopened.masked === "td_••••••••••••", `a reopened panel did not re-mask: ${JSON.stringify(accessReopened.masked)}`);
    r6Check(accessReopened.saveDisabled === true, "a reopened panel is dirty without an edit");

    await page.evaluate(() => document.querySelector("[data-token-reveal]").click());
    await page.waitForTimeout(60);
    const accessReopenedToken = await page.evaluate(() => document.querySelector("[data-token-value]").textContent.trim());
    r6Check(
      accessReopenedToken === data.access.token,
      `a reopened panel shows ${JSON.stringify(accessReopenedToken)}, expected the persisted token`,
    );
    await page.click("[data-access-close]");
    await page.waitForTimeout(200);

    // ⑤ — the list's own relations: one dot per status chip, and a rule that runs
    // *between* rows (the first row draws no top edge).
    for (const dots of listDetail.dotsPerChip) r6Check(dots === 1, `a list status chip holds ${dots} status dots, expected 1`);
    r6Check(listDetail.firstTopBorder === 0, `the first list row draws a ${listDetail.firstTopBorder}px top border, expected none`);
    r6Check(listDetail.laterTopBorder === 1, `the second list row draws a ${listDetail.laterTopBorder}px top border, expected 1`);

    // ---- R7 · the footer's breakpoint split and the drawer's head -----------
    //
    // ③'s contract is a *relation between cells* — three tops that coincide at
    // ≥1024 and march down 24px at a time below it, three lefts that spread or
    // stack, three widths that are equal thirds or the container's own width.
    // A per-element rule cannot state any of those, so they are measured here,
    // at both bands, exactly as the contract's §7 B-table describes them
    // (R7 ③; the ③ revision of 2026-10-12 21:19 made the split a breakpoint
    // one — the wide band keeps the single row, the rail stacks).
    const r7Failures = [];
    const r7Check = (ok, message) => { if (!ok) r7Failures.push(message); };
    const nearlyEqual = (values, tolerance = 1) => Math.max(...values) - Math.min(...values) <= tolerance;
    const strictlyIncreasing = (values, step = null) =>
      values.every((value, i) => i === 0 || (step === null ? value > values[i - 1] : Math.abs(value - values[i - 1] - step) <= 1));

    const measureFooter = async (width) => {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(150);
      return page.evaluate(() => {
        const box = document.querySelector("[data-access-status]");
        const cells = [...document.querySelectorAll("[data-access-status] [data-access-cell]")];
        const rects = cells.map((el) => el.getBoundingClientRect());
        const round = (n) => Math.round(n * 100) / 100;
        const style = getComputedStyle(box);
        const boxRect = box.getBoundingClientRect();
        return {
          band: window.innerWidth >= 1024 ? "wide" : "rail",
          display: style.display,
          flexDirection: style.flexDirection,
          height: round(boxRect.height),
          contentWidth: round(
            boxRect.width - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)
              - Number.parseFloat(style.borderLeftWidth) - Number.parseFloat(style.borderRightWidth),
          ),
          // The DOM order the contract fixes: theme → language → settings, read
          // left-to-right at full width and top-to-bottom in the rail.
          order: cells.map((el) => (el.hasAttribute("data-theme-switch") ? "theme"
            : el.hasAttribute("data-lang-select") ? "language" : "settings")),
          cellDirection: cells.map((el) => getComputedStyle(el).flexDirection),
          tops: rects.map((r) => round(r.top)),
          lefts: rects.map((r) => round(r.left)),
          widths: rects.map((r) => round(r.width)),
        };
      });
    };

    const wide = await measureFooter(1512);
    const railBand = await measureFooter(980);

    r7Check(wide.order.join(",") === "theme,language,settings", `wide footer order ${wide.order.join(",")}`);
    r7Check(railBand.order.join(",") === "theme,language,settings", `rail footer order ${railBand.order.join(",")}`);
    r7Check(wide.display === "grid", `wide footer display ${wide.display}, expected grid`);
    r7Check(new Set(wide.tops).size === 1, `wide footer cells' tops ${wide.tops.join(",")} are not all equal`);
    r7Check(strictlyIncreasing(wide.lefts), `wide footer cells' lefts ${wide.lefts.join(",")} do not increase`);
    r7Check(nearlyEqual(wide.widths), `wide footer cell widths ${wide.widths.join(",")} are not equal thirds`);
    r7Check(Math.abs(wide.height - 37) <= 1, `wide footer height ${wide.height}, expected 37`);
    r7Check(wide.cellDirection.every((d) => d === "row"), `wide footer cells are not single rows: ${wide.cellDirection.join(",")}`);
    r7Check(railBand.display === "flex" && railBand.flexDirection === "column", `rail footer is ${railBand.display}/${railBand.flexDirection}, expected flex/column`);
    r7Check(new Set(railBand.tops).size === 3, `rail footer cells' tops ${railBand.tops.join(",")} are not three distinct rows`);
    r7Check(strictlyIncreasing(railBand.tops, 24), `rail footer rows ${railBand.tops.join(",")} are not 24px apart`);
    r7Check(nearlyEqual(railBand.lefts), `rail footer cells' lefts ${railBand.lefts.join(",")} are not equal`);
    r7Check(
      railBand.widths.every((w) => Math.abs(w - railBand.contentWidth) <= 1),
      `rail footer cell widths ${railBand.widths.join(",")} != the container's content width ${railBand.contentWidth}`,
    );
    r7Check(Math.abs(railBand.height - 81) <= 1, `rail footer height ${railBand.height}, expected 81`);
    r7Check(railBand.cellDirection.every((d) => d === "row"), `rail footer cells are not single rows: ${railBand.cellDirection.join(",")}`);

    // ④ — the relations the declarable probe vocabulary cannot express.
    const closeR7 = drawerOpen.r7;
    r7Check(closeR7.sameParent === true, "the close button is not in the identifier's row");
    r7Check(closeR7.rowDirection === "row", `the close button's row is ${closeR7.rowDirection}, expected row`);
    r7Check(closeR7.centerDelta !== null && closeR7.centerDelta <= 2, `the close button is ${closeR7.centerDelta}px off the identifier's centre line`);
    r7Check(closeR7.rightDelta !== null && closeR7.rightDelta <= 2, `the close button is ${closeR7.rightDelta}px off its row's right edge`);
    r7Check(closeR7.closeTop !== null && closeR7.titleTop !== null && closeR7.closeTop < closeR7.titleTop, "the close button is not above the title");
    r7Check(closeR7.path === "M6 6l12 12M18 6 6 18", `the close glyph's path is ${JSON.stringify(closeR7.path)}`);

    // ---- R8 · the list's head, the dark dialog and the identifier's cap -----
    //
    // Three of R8's facts cannot be stated as per-element rules at all: the six
    // head labels are an *ordered list of keys* (a probe cannot index), the
    // head's template is only meaningful **compared with the row's** (R8-1: the
    // computed form resolves `minmax` to pixels and moves with the viewport, so
    // only the two strings' equality is checkable), and the whole of ① lives in
    // the dark, which a rule cannot switch to. They are measured here, next to
    // the declarable rules the contract now carries for the rest.
    const r8Failures = [];
    const r8Check = (ok, message) => { if (!ok) r8Failures.push(message); };
    const within = (values, tolerance = 1) => Math.max(...values) - Math.min(...values) <= tolerance;

    /** The `data-theme-switch` cell is the only theme writer; drive it to `target`. */
    const setThemeMode = async (target) => {
      for (let i = 0; i < 4; i++) {
        const mode = await page.evaluate(() => document.documentElement.getAttribute("data-theme-mode"));
        if (mode === target) return mode;
        await page.click("[data-theme-switch]");
        await page.waitForTimeout(90);
      }
      return page.evaluate(() => document.documentElement.getAttribute("data-theme-mode"));
    };

    /** The head's own measurements, plus the row's for the comparisons. */
    const measureListHead = () =>
      page.evaluate(() => {
        const heads = [...document.querySelectorAll(".td-list-head")];
        const real = heads.find((head) => head.closest("[data-skeleton]") === null) ?? null;
        const skeleton = heads.find((head) => head.closest("[data-skeleton]") !== null) ?? null;
        const row = document.querySelector("[data-list-rows] .td-list-row");
        const visible = (el) => getComputedStyle(el).display !== "none";
        const cells = real ? [...real.children] : [];
        const cs = (el, property) => (el ? getComputedStyle(el)[property] : null);
        // Only the cells the current breakpoint shows: a `display: none` cell has
        // no box, and its 0 left would be compared against a real one.
        const lefts = (el) => (el ? [...el.children].filter(visible).map((cell) => Math.round(cell.getBoundingClientRect().left * 100) / 100) : null);
        return {
          heads: heads.length,
          cells: cells.length,
          i18n: cells.map((cell) => cell.getAttribute("data-i18n")),
          text: cells.map((cell) => (cell.textContent ?? "").trim()),
          hideSm: cells.map((cell) => cell.classList.contains("td-hide-sm")),
          visibleCells: cells.filter(visible).length,
          justify: cells.map((cell) => getComputedStyle(cell).justifySelf),
          headLefts: lefts(real),
          rowLefts: lefts(row),
          skeletonCells: skeleton ? skeleton.children.length : null,
          skeletonColumn: skeleton?.firstElementChild ? getComputedStyle(skeleton.firstElementChild).gridColumn : null,
          head: {
            template: cs(real, "gridTemplateColumns"),
            gap: cs(real, "gap"),
            padding: cs(real, "paddingLeft"),
          },
          row: {
            template: cs(row, "gridTemplateColumns"),
            gap: cs(row, "gap"),
            padding: cs(row, "paddingLeft"),
            visibleCells: row ? [...row.children].filter(visible).length : null,
          },
        };
      });

    // ③ — every identifier render point, with the root that carries the full
    // value. The list is read through the contract's own selector for that render
    // point (`[data-list-rows] [data-list-identifier]`): the row **template** in
    // the document carries the same hook and no value, by design.
    const readIdentifiers = () =>
      page.evaluate(() => {
        const roots = {
          "[data-card-identifier]": "[data-card]",
          "[data-list-rows] [data-list-identifier]": "[data-list-row]",
          "[data-detail-identifier]": "[data-detail-drawer]",
        };
        const out = {};
        for (const [selector, rootSelector] of Object.entries(roots)) {
          out[selector] = [...document.querySelectorAll(selector)].map((el) => ({
            text: (el.textContent ?? "").trim(),
            title: el.getAttribute("title"),
            whiteSpace: getComputedStyle(el).whiteSpace,
            hasIdClass: el.classList.contains("td-id"),
            root: el.closest(rootSelector)?.getAttribute("data-identifier") ?? null,
          }));
        }
        return out;
      });

    // ① — the three separation layers, read in whichever theme is in force, with
    // the two token references resolved live so nothing is compared against a
    // literal the stylesheet could legitimately change. The veils' relative
    // luminance is composited over each theme's own canvas in a 1×1 canvas, so a
    // serialization the harness cannot parse (`oklab(…)`, say) is still compared
    // as a colour: "does it dim?" is a question about pixels, not about strings.
    const readDialog = () =>
      page.evaluate(() => {
        const dialog = document.querySelector("[data-create-task]");
        const panel = document.querySelector("[data-create-task-panel]");
        const overlay = document.querySelector("[data-detail-overlay]");
        const probe = document.createElement("span");
        probe.style.cssText = "position:absolute;visibility:hidden;";
        document.body.appendChild(probe);
        probe.style.backgroundColor = "color-mix(in oklab, var(--color-neutral) 32%, transparent)";
        const neutralMix = getComputedStyle(probe).backgroundColor;
        probe.style.backgroundColor = "";
        probe.style.color = "var(--brand-border)";
        const borderToken = getComputedStyle(probe).color;
        probe.style.color = "";
        probe.style.backgroundColor = "var(--brand-bg)";
        const canvasColor = getComputedStyle(probe).backgroundColor;
        probe.remove();

        /** WCAG relative luminance of `veil` composited over `backdrop`. */
        const luminanceOver = (veil, backdrop) => {
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.canvas.width = 1;
          ctx.canvas.height = 1;
          ctx.fillStyle = backdrop;
          ctx.fillRect(0, 0, 1, 1);
          ctx.fillStyle = veil;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          const lin = (channel) => {
            const s = channel / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        };

        const scrim = getComputedStyle(dialog).backgroundColor;
        return {
          themeMode: document.documentElement.getAttribute("data-theme-mode"),
          themeAttr: document.documentElement.getAttribute("data-theme"),
          scrim,
          neutralMix,
          overlay: getComputedStyle(overlay).backgroundColor,
          panelBorder: getComputedStyle(panel).borderTopColor,
          borderToken,
          panelShadow: getComputedStyle(panel).boxShadow,
          panelBackground: getComputedStyle(panel).backgroundColor,
          // What the veil does where it is actually painted: over this theme's
          // canvas ...
          veiledCanvasLuminance: luminanceOver(scrim, canvasColor),
          bareCanvasLuminance: luminanceOver(canvasColor, canvasColor),
          // ... and the veil's own lightness, taken over a constant backdrop so
          // the two themes' veils can be compared with each other (N4).
          veilLuminance: luminanceOver(scrim, "#ffffff"),
        };
      });

    await page.setViewportSize({ width: 1512, height: 950 });
    await page.waitForTimeout(150);
    await page.click('[data-view="list"]');
    await waitForListSettled();
    await page.waitForTimeout(120);
    const headWide = await measureListHead();

    const R8_COLUMNS = [
      "list.columns.identifier",
      "list.columns.title",
      "list.columns.status",
      "list.columns.assignee",
      "list.columns.priority",
      "list.columns.revision",
    ];
    r8Check(headWide.heads === 2, `${headWide.heads} list heads, expected 2 (the resident skeleton group's and the data group's)`);
    r8Check(headWide.cells === 6, `the head holds ${headWide.cells} cells, expected 6`);
    r8Check(
      JSON.stringify(headWide.i18n) === JSON.stringify(R8_COLUMNS),
      `the head's i18n seats are ${JSON.stringify(headWide.i18n)}, expected ${JSON.stringify(R8_COLUMNS)}`,
    );
    // N2 — a seat renders its label, never the key it resolves through.
    for (const [index, text] of headWide.text.entries()) {
      r8Check(text.length > 0 && !text.startsWith("list."), `head cell ${index + 1} renders ${JSON.stringify(text)}`);
    }
    // A3/A4 — the hide class is on the middle three and only the middle three,
    // and it is the same class the row's cells carry, so one ≤759px rule reaches
    // both sides of the column.
    r8Check(
      JSON.stringify(headWide.hideSm) === JSON.stringify([false, false, true, true, true, false]),
      `the head's hide classes are ${JSON.stringify(headWide.hideSm)}`,
    );
    r8Check(headWide.skeletonCells === 1, `the loading head holds ${headWide.skeletonCells} span(s), expected 1`);
    r8Check(
      headWide.skeletonColumn === "1 / -1",
      `the loading caption's grid-column is ${headWide.skeletonColumn}, expected 1 / -1`,
    );
    // N3 — every cell starts at its track's start, as the row's cells do.
    r8Check(
      headWide.justify.every((value) => value === "start"),
      `the head's cells are not all start-aligned: ${headWide.justify.join(",")}`,
    );
    // R8-1 — the head and the row share one template, asserted as the two
    // strings' equality, never as the literal `74px minmax(0, 1fr) …` the
    // computed form resolves away.
    r8Check(
      headWide.head.template === headWide.row.template && headWide.head.template !== null,
      `the head's template ${headWide.head.template} != the row's ${headWide.row.template}`,
    );
    r8Check(headWide.head.gap === headWide.row.gap, `the head's gap ${headWide.head.gap} != the row's ${headWide.row.gap}`);
    r8Check(headWide.head.padding === headWide.row.padding, `the head's padding ${headWide.head.padding} != the row's ${headWide.row.padding}`);
    r8Check(headWide.visibleCells === 6, `${headWide.visibleCells} head cells visible at 1512px, expected 6`);
    // The template being *the same declaration* is not the same as the columns
    // landing in the same place: a row whose own box is narrower than the group's
    // resolves its `1fr` against its own width and drifts, with equal templates
    // throughout. Compare the columns' edges.
    r8Check(
      headWide.headLefts !== null &&
        headWide.rowLefts !== null &&
        headWide.headLefts.length === headWide.rowLefts.length &&
        headWide.headLefts.every((left, index) => Math.abs(left - headWide.rowLefts[index]) <= 1),
      `the head's columns start at ${JSON.stringify(headWide.headLefts)} but the row's at ${JSON.stringify(headWide.rowLefts)}`,
    );

    // The same three relations one breakpoint down: the heads narrow with the
    // rows instead of keeping six tracks over three-track rows.
    await page.setViewportSize({ width: 430, height: 950 });
    await page.waitForTimeout(200);
    const headNarrow = await measureListHead();
    r8Check(headNarrow.head.template === headNarrow.row.template, `at 430px the head's template ${headNarrow.head.template} != the row's ${headNarrow.row.template}`);
    r8Check(headNarrow.visibleCells === 3, `${headNarrow.visibleCells} head cells visible at 430px, expected 3`);
    r8Check(
      headNarrow.visibleCells === headNarrow.row.visibleCells,
      `at 430px the head shows ${headNarrow.visibleCells} cells and the row ${headNarrow.row.visibleCells} — they must match`,
    );
    // N5 — and the columns the breakpoint keeps land on the same edges there too.
    r8Check(
      headNarrow.headLefts !== null &&
        headNarrow.rowLefts !== null &&
        headNarrow.headLefts.length === headNarrow.rowLefts.length &&
        headNarrow.headLefts.every((left, index) => Math.abs(left - headNarrow.rowLefts[index]) <= 1),
      `at 430px the visible columns start at ${JSON.stringify(headNarrow.headLefts)} (head) / ${JSON.stringify(headNarrow.rowLefts)} (row)`,
    );

    await page.setViewportSize({ width: 1512, height: 950 });
    await page.waitForTimeout(150);

    // ③ — the cap, the full value beside it, and the roots that carry it.
    const identifiers = await readIdentifiers();
    for (const [selector, entries] of Object.entries(identifiers)) {
      r8Check(entries.length > 0, `${selector} matched nothing`);
      for (const entry of entries) {
        const expected = (entry.title ?? "").length > 10 ? `${(entry.title ?? "").slice(0, 10)}…` : entry.title;
        r8Check(entry.hasIdClass, `${selector} ${JSON.stringify(entry.title)} does not wear .td-id`);
        r8Check(entry.whiteSpace === "nowrap", `${selector} white-space is ${entry.whiteSpace}, expected nowrap`);
        r8Check(typeof entry.title === "string" && entry.title.length > 0, `${selector} carries no title`);
        r8Check(entry.text === expected, `${selector} renders ${JSON.stringify(entry.text)}, expected ${JSON.stringify(expected)}`);
        r8Check(entry.text.length <= 11, `${selector} renders ${entry.text.length} characters`);
        // N4/B21-B23 — the root keeps the whole value, and the rendered text may
        // never be the thing read back (it is the truncated form whenever the id
        // is long enough to be truncated at all).
        r8Check(entry.root === entry.title, `${selector}: the root's data-identifier ${JSON.stringify(entry.root)} != the title ${JSON.stringify(entry.title)}`);
      }
    }
    // The fixture's ids are all short — its longest is nine (`PROJ-0007`) — so
    // every one of them is a below-the-cap sample under the **ten**-character cap
    // (it was eight until T-20261014-001418, which is what made `PROJ-0007` the
    // over-cap sample this section used to lean on). None may be altered: a row
    // that still sliced at eight would fail here. Truncation *arithmetic* is
    // covered by `test/web/identifier.test.mjs`, which can construct an over-cap
    // id without touching the shared fixture.
    for (const entry of identifiers["[data-card-identifier]"]) {
      r8Check(entry.text === entry.title, `a ${entry.title.length}-character id was altered: ${JSON.stringify(entry.text)}`);
    }

    // The drawer's root is the one all three readings above could not reach while
    // it was shut: open it and compare the head's pair against the root's value.
    await page.click('[data-view="board"]');
    await page.waitForTimeout(120);
    await page.click("[data-card]");
    await page.waitForTimeout(250);
    const drawerIdentifier = await page.evaluate(() => {
      const el = document.querySelector("[data-detail-identifier]");
      const root = document.querySelector("[data-detail-drawer]");
      const card = document.querySelector(`[data-card][data-identifier="${root?.getAttribute("data-identifier")}"]`);
      return {
        text: (el?.textContent ?? "").trim(),
        title: el?.getAttribute("title") ?? null,
        root: root?.getAttribute("data-identifier") ?? null,
        rootFindsTheCard: card !== null && card !== undefined,
      };
    });
    r8Check(drawerIdentifier.root === drawerIdentifier.title, `the drawer root's identifier ${JSON.stringify(drawerIdentifier.root)} != the head's title ${JSON.stringify(drawerIdentifier.title)}`);
    r8Check(drawerIdentifier.root !== null && drawerIdentifier.root.length > 0, "the drawer root carries no data-identifier");
    r8Check(drawerIdentifier.rootFindsTheCard, `[data-card][data-identifier="${drawerIdentifier.root}"] matches no card`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);

    // ---- R12 · the drawer's head shows the whole identifier ------------------
    // The contract's §5 A1–A3′ / A4–A6″ and C-1–C-4, driven through real events.
    // `PROJ-0007` is the fixture's **longest** id (nine characters). Under the
    // eight-character cap it used to be the fixture's one over-cap sample, and
    // "the head shows it whole while its own card shows `PROJ-000…`" was the
    // relation that told the two render points apart. The cap is **ten** since
    // T-20261014-001418, so nine is now *below* it: both sides render the id
    // whole and that disagreement is no longer constructible from the fixture.
    // What still separates them — and what this section therefore turns on — is
    // the width cap: the drawer's head carries `.td-id-full` and the card and
    // list row must not, and their `max-width` must stay a finite px value. The
    // truncated string itself is covered by `test/web/identifier.test.mjs` (the
    // arithmetic) and by the combo section below (an option row that caps).
    const r12IdFailures = [];
    const r12IdCheck = (ok, message) => { if (!ok) r12IdFailures.push(message); };
    const LONG_ID = "PROJ-0007";
    /** The card's and the list row's text for `LONG_ID` — whole, since 10 ≥ 9. */
    const CLAMPED = "PROJ-0007";

    /** Open `identifier`'s card by a real press, then read the head whole. */
    const openCardAndReadHead = async (identifier) => {
      await page.click(`[data-card][data-identifier="${identifier}"]`);
      await page.waitForTimeout(250);
      return page.evaluate(() => {
        const head = document.querySelector("[data-detail-identifier]");
        const root = document.querySelector("[data-detail-drawer]");
        const cs = head ? getComputedStyle(head) : null;
        return {
          state: root?.getAttribute("data-state") ?? null,
          text: (head?.textContent ?? "").trim(),
          title: head?.getAttribute("title") ?? null,
          rootIdentifier: root?.getAttribute("data-identifier") ?? null,
          classes: head ? [...head.classList] : [],
          maxWidth: cs?.maxWidth ?? null,
          overflow: cs?.overflow ?? null,
          textOverflow: cs?.textOverflow ?? null,
          whiteSpace: cs?.whiteSpace ?? null,
        };
      });
    };

    // C-1 / A1 — a real press on the over-cap card, and the head renders it whole.
    const longHead = await openCardAndReadHead(LONG_ID);
    r12IdCheck(longHead.state === "open", `the drawer's data-state is ${JSON.stringify(longHead.state)}, expected "open"`);
    r12IdCheck(longHead.text === LONG_ID, `the head renders ${JSON.stringify(longHead.text)}, expected the whole id ${JSON.stringify(LONG_ID)}`);
    r12IdCheck(!longHead.text.includes("…"), `the head still renders an ellipsis: ${JSON.stringify(longHead.text)}`);
    r12IdCheck(longHead.text.length === LONG_ID.length, `the head renders ${longHead.text.length} characters, expected ${LONG_ID.length} (no slice)`);
    // A4′ — the attribute pair was already the full id; R12 must not have moved it.
    r12IdCheck(longHead.title === LONG_ID, `the head's title is ${JSON.stringify(longHead.title)}, expected ${JSON.stringify(LONG_ID)}`);
    r12IdCheck(longHead.rootIdentifier === LONG_ID, `the drawer root's data-identifier is ${JSON.stringify(longHead.rootIdentifier)}, expected ${JSON.stringify(LONG_ID)}`);
    // A6 — the variant is an **addition**: both classes ride the one element.
    r12IdCheck(longHead.classes.includes("td-id"), `the head's class list ${JSON.stringify(longHead.classes)} lost .td-id`);
    r12IdCheck(longHead.classes.includes("td-id-full"), `the head's class list ${JSON.stringify(longHead.classes)} is missing .td-id-full`);
    // A2 — the cap is withdrawn, and only the cap (the single-line guard stays).
    r12IdCheck(longHead.maxWidth === "none", `the head's max-width is ${longHead.maxWidth}, expected none`);
    r12IdCheck(longHead.overflow === "visible", `the head's overflow is ${longHead.overflow}, expected visible`);
    r12IdCheck(longHead.textOverflow === "clip", `the head's text-overflow is ${longHead.textOverflow}, expected clip`);
    r12IdCheck(longHead.whiteSpace === "nowrap", `the head's white-space is ${longHead.whiteSpace}, expected nowrap`);

    // A3′ / C-4 — the length diagnostic: Terry's own length (18 characters) must
    // not be clipped either. Swapped in at runtime so the fixture needs no such
    // card, measured on the instant, then restored before the next assertion.
    const longDiagnostic = await page.evaluate(() => {
      const head = document.querySelector("[data-detail-identifier]");
      const original = head.textContent;
      head.textContent = "TD-20261012-222353";
      const read = { scrollWidth: head.scrollWidth, clientWidth: head.clientWidth };
      head.textContent = original;
      return { ...read, restored: (head.textContent ?? "").trim() };
    });
    r12IdCheck(
      longDiagnostic.scrollWidth <= longDiagnostic.clientWidth + 1,
      `an 18-character id is still clipped: scrollWidth ${longDiagnostic.scrollWidth} > clientWidth ${longDiagnostic.clientWidth}`,
    );
    r12IdCheck(longDiagnostic.restored === LONG_ID, `the length diagnostic did not restore the head: ${JSON.stringify(longDiagnostic.restored)}`);

    // A6′ — the variant does not spill, read while the drawer is open (the one
    // moment it is on screen): no card and no list row may wear it.
    const spill = await page.evaluate(() => {
      const cardEl = document.querySelector('[data-card][data-identifier="PROJ-0007"] [data-card-identifier]');
      return {
        cards: document.querySelectorAll("[data-card-identifier].td-id-full").length,
        rows: document.querySelectorAll("[data-list-rows] [data-list-identifier].td-id-full").length,
        fullClass: document.querySelectorAll(".td-id-full").length,
        cardText: cardEl ? (cardEl.textContent ?? "").trim() : null,
        cardMax: cardEl ? getComputedStyle(cardEl).maxWidth : null,
      };
    });
    r12IdCheck(spill.cards === 0, `${spill.cards} card identifiers wear .td-id-full, expected 0`);
    r12IdCheck(spill.rows === 0, `${spill.rows} list identifiers wear .td-id-full, expected 0`);
    r12IdCheck(spill.fullClass === 1, `${spill.fullClass} elements wear .td-id-full, expected exactly the drawer head`);
    // A4 — the card renders the same id whole (nine is inside the ten-character
    // cap; under the old cap this was `PROJ-000…`) and still carries a finite
    // width cap (`9ch` resolves to px — C′1: never assert the string `9ch`).
    r12IdCheck(spill.cardText === CLAMPED, `the card for ${LONG_ID} renders ${JSON.stringify(spill.cardText)}, expected ${JSON.stringify(CLAMPED)}`);
    r12IdCheck(!spill.cardText.includes("…"), `the card gained an ellipsis under the widened cap: ${JSON.stringify(spill.cardText)}`);
    r12IdCheck(
      spill.cardMax !== null && spill.cardMax !== "none" && /px$/.test(spill.cardMax),
      `the card identifier's max-width is ${spill.cardMax}, expected a finite px value`,
    );

    // A6″ / C-2 — a short id is not a regression: six characters, below the cap,
    // render verbatim and gain no ellipsis.
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    const shortHead = await openCardAndReadHead("TD-1");
    r12IdCheck(shortHead.state === "open", `the drawer's data-state is ${JSON.stringify(shortHead.state)} for the short-id card`);
    r12IdCheck(shortHead.text === "TD-1", `a short id renders ${JSON.stringify(shortHead.text)}, expected "TD-1"`);
    r12IdCheck(!shortHead.text.includes("…"), `a short id gained an ellipsis: ${JSON.stringify(shortHead.text)}`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);

    // C-3 — the list row is the reverse anchor in the other view too.
    await page.click('[data-view="list"]');
    await page.waitForTimeout(200);
    const listRead = await page.evaluate(() => {
      const row = document.querySelector('[data-list-rows] [data-list-row][data-identifier="PROJ-0007"]');
      const el = row ? row.querySelector("[data-list-identifier]") : null;
      return {
        found: row !== null,
        text: el ? (el.textContent ?? "").trim() : null,
        hasFull: el ? el.classList.contains("td-id-full") : null,
        max: el ? getComputedStyle(el).maxWidth : null,
      };
    });
    r12IdCheck(listRead.found, `the card for ${LONG_ID} has no list row to reverse-assert against`);
    r12IdCheck(listRead.text === CLAMPED, `the list row for ${LONG_ID} renders ${JSON.stringify(listRead.text)}, expected ${JSON.stringify(CLAMPED)}`);
    r12IdCheck(listRead.hasFull === false, "a list row wears .td-id-full");
    r12IdCheck(
      listRead.max !== null && listRead.max !== "none" && /px$/.test(listRead.max),
      `the list identifier's max-width is ${listRead.max}, expected a finite px value`,
    );
    await page.click('[data-view="board"]');
    await page.waitForTimeout(150);

    // ① — the dark. The switch is the only writer, so the section drives it to
    // `dark`, measures, then drives it back to `light` for the regression half.
    const reachedDark = await setThemeMode("dark");
    r8Check(reachedDark === "dark", `the theme switch reached ${reachedDark}, expected dark`);
    await page.click("[data-new-task]");
    await page.waitForTimeout(250);
    const dark = await readDialog();
    r8Check(dark.themeAttr === "dark", `the document's data-theme is ${dark.themeAttr} in the dark stop`);
    // B1/B8 — the veil, and the shared token behind it.
    r8Check(dark.scrim === "rgba(0, 0, 0, 0.55)", `the dark scrim is ${dark.scrim}, expected rgba(0, 0, 0, 0.55)`);
    r8Check(dark.overlay === dark.scrim, `the drawer's veil ${dark.overlay} != the dialog's scrim ${dark.scrim} — they share one token`);
    // B3 — the panel's edge is the strong hairline in the dark.
    r8Check(dark.panelBorder === "rgb(49, 59, 65)", `the dark panel's border is ${dark.panelBorder}, expected rgb(49, 59, 65)`);
    // B5 — the elevation is visible, i.e. black rather than canvas-tinted.
    r8Check(dark.panelShadow.includes("rgba(0, 0, 0, 0.6)"), `the dark panel's shadow is ${dark.panelShadow}, expected it to contain rgba(0, 0, 0, 0.6)`);
    // B7/N3 — the *surface* is not what changed.
    r8Check(dark.panelBackground === "rgb(22, 27, 30)", `the dark panel's surface is ${dark.panelBackground}, expected rgb(22, 27, 30)`);
    // N4 — the dark veil **dims** where the light one **lifts**: each is
    // composited over its own theme's canvas and compared. This is the machine
    // form of Terry's finding — before the round the two veils were byte-equal,
    // so the dark one could only lift (its `--color-neutral` is lighter than the
    // dark canvas).
    r8Check(
      dark.veiledCanvasLuminance < dark.bareCanvasLuminance,
      `the dark veil lifts its canvas (${dark.veiledCanvasLuminance} vs ${dark.bareCanvasLuminance})`,
    );

    await page.click("[data-create-task] [data-modal-close]");
    await page.waitForTimeout(200);
    const reachedLight = await setThemeMode("light");
    r8Check(reachedLight === "light", `the theme switch reached ${reachedLight}, expected light`);
    await page.click("[data-new-task]");
    await page.waitForTimeout(250);
    const light = await readDialog();
    r8Check(light.themeAttr === "meerkat-taskpanel", `the document's data-theme is ${light.themeAttr} in the light stop`);
    // B2/C4 — the light veil is byte-identical to the one the dialogs carried
    // before the round (`bg-neutral/32`, i.e. `--color-neutral` at 32%). It is
    // deliberately **not** compared against the prototype's `rgba(15, 20, 23,
    // 0.32)`: the two sides differ there and this round does not change it.
    r8Check(light.scrim === light.neutralMix, `the light scrim ${light.scrim} != the pre-round bg-neutral/32 value ${light.neutralMix}`);
    // B4 — the light edge is still the ordinary hairline, not the strong one.
    r8Check(light.panelBorder === light.borderToken, `the light panel's border ${light.panelBorder} != var(--brand-border) ${light.borderToken}`);
    // B6 — and the elevation is the light one.
    r8Check(!light.panelShadow.includes("rgba(0, 0, 0, 0.6)"), `the light panel's shadow carries the dark value: ${light.panelShadow}`);
    // N4 — the two veils are no longer the same colour: before the round they
    // were byte-equal, which is why the dark one could only lift its canvas.
    r8Check(
      dark.veilLuminance < light.veilLuminance,
      `the dark veil's luminance ${dark.veilLuminance} is not below the light veil's ${light.veilLuminance}`,
    );
    await page.click("[data-create-task] [data-modal-close]");
    await page.waitForTimeout(200);

    // ---- R9 · one dismiss rule, one filter control, two list states ----------
    //
    // The three facts the declarable vocabulary cannot state: *which half of the
    // list is on screen at one instant* (a relation between two elements), *three
    // controls' heights against each other* (again a relation), and *where a
    // floating control went after a real pointer click* (a sequence). Everything
    // else this round adds is a rule the contract now carries.
    const r9Failures = [];
    const r9Check = (ok, message) => { if (!ok) r9Failures.push(message); };

    await page.setViewportSize({ width: 1512, height: 950 });
    await page.waitForTimeout(150);

    /** Both dismiss members, read as one record. */
    const readDismiss = () =>
      page.evaluate(() => {
        const members = [...document.querySelectorAll("[data-dismiss-on-outside]")];
        return {
          members: members.length,
          allDropdowns: members.every((el) => el.tagName === "DETAILS" && el.classList.contains("dropdown")),
          named: members.filter((el) => el.hasAttribute("data-project-switcher") || el.hasAttribute("data-filter-label")).length,
          open: document.querySelectorAll("[data-dismiss-on-outside][open]").length,
          switcherOpen: document.querySelector("[data-project-switcher]")?.hasAttribute("open") ?? null,
          labelOpen: document.querySelector("[data-filter-label]")?.hasAttribute("open") ?? null,
        };
      });

    /** Open a member by its own trigger and report the whole register. */
    const openMember = async (trigger) => {
      await page.click(trigger);
      await page.waitForTimeout(90);
      return readDismiss();
    };

    /** A click the page cannot intercept — the contract's `synthetic` (§1 R3). */
    const clickSynthetic = async (selector) => {
      await page.evaluate((sel) => document.querySelector(sel)?.dispatchEvent(new MouseEvent("click", { bubbles: true })), selector);
      await page.waitForTimeout(80);
    };

    // A1/A3 — the register: both members are daisyUI dropdowns, and membership is
    // the attribute itself, so the count is a floor rather than "exactly two".
    const register = await readDismiss();
    r9Check(register.members >= 2, `${register.members} dismiss member(s), expected at least 2`);
    r9Check(register.allDropdowns, "a [data-dismiss-on-outside] is not a `details.dropdown`");
    r9Check(register.named === 2, `the register no longer holds both named members (${register.named})`);

    // ①-1/C1 — the switcher opens from its own `<summary>`.
    const switcherOpened = await openMember("[data-project-switcher] > summary");
    r9Check(switcherOpened.switcherOpen === true, "the project switcher did not open");

    // ①-1/C2 — a click elsewhere closes it (dispatched, so the panel's own
    // coverage of the bar cannot decide the outcome — the handler is what is
    // under test here).
    await clickSynthetic("[data-filter-count]");
    r9Check((await readDismiss()).open === 0, "the switcher stayed open after a synthetic outside click");

    // ①-2/C3 — and a *real* pointer click on an inert point closes it. This is
    // the half the panel used to swallow.
    //
    // Every probe below asserts that its own "open" step actually opened: a
    // member left open by the *previous* failing check would let the next
    // assertion pass for the wrong reason — the toggle would close it and the
    // probe would read "closed" without the rule under test doing anything (the
    // mutation proof's M1 caught exactly that).
    const reopenedForReal = await openMember("[data-project-switcher] > summary");
    r9Check(reopenedForReal.switcherOpen === true, "the switcher did not open again for the real-pointer probe");
    await page.mouse.click(4, 4);
    await page.waitForTimeout(80);
    r9Check((await readDismiss()).open === 0, "the switcher stayed open after a real pointer click outside");

    // ①-3/C6 — Escape closes it.
    const reopenedForEscape = await openMember("[data-project-switcher] > summary");
    r9Check(reopenedForEscape.switcherOpen === true, "the switcher did not open again for the Escape probe");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
    r9Check((await readDismiss()).open === 0, "Escape left the switcher open");

    // ②-1/②-2/C4 — the label filter answers the *same* rule: it is the second
    // member, not a second implementation.
    const labelOpened = await openMember("[data-filter-label] > summary");
    r9Check(labelOpened.labelOpen === true, "the label filter did not open");
    await clickSynthetic("[data-filter-count]");
    r9Check((await readDismiss()).open === 0, "the label filter stayed open after a synthetic outside click");
    const labelAgain = await openMember("[data-filter-label] > summary");
    r9Check(labelAgain.labelOpen === true, "the label filter did not open again for the Escape probe");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
    r9Check((await readDismiss()).open === 0, "Escape left the label filter open");

    // ①-4/②-3/C5 — one at a time. The second trigger's click is dispatched for
    // the same reason as above: the first member's own panel covers the bar
    // while it is open (that coverage is exactly what Terry hit in the *unfixed*
    // state, and the fix is the dismissal, not the geometry).
    await openMember("[data-project-switcher] > summary");
    await clickSynthetic("[data-filter-label] > summary");
    const both = await readDismiss();
    r9Check(both.open <= 1, `${both.open} dismiss members are open at once`);
    r9Check(both.labelOpen === true && both.switcherOpen === false, "opening the label filter did not take the switcher down");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);

    // The dismissal's other half, which the contract's five assertions do not
    // name but the prototype's own option handlers do: choosing is what the panel
    // was open for, so the panel closes with the choice (`design/prototype/app.js`
    // — the project option clears `open`, the label option calls
    // `closeLabelMenu()`). Both clicks land on the *first* option, which is the
    // state the fixture is already in, so the board is left as it was found.
    await openMember("[data-filter-label] > summary");
    await page.click("[data-filter-label-option]");
    await page.waitForTimeout(90);
    r9Check((await readDismiss()).labelOpen === false, "choosing a label left the menu open");
    await openMember("[data-project-switcher] > summary");
    await page.click('[data-project-option="MeerkatTaskPanel"]');
    await page.waitForTimeout(120);
    r9Check((await readDismiss()).switcherOpen === false, "choosing a project left the switcher open");

    // §5 B3 — the relation the round is about: the field family's controls, one
    // height. An absolute figure is the prototype's platform value; *equal* is
    // the fact Terry read as "not the same component" when it was 30 / 30 / 28.
    // B11 — the caret lives in the room the right padding reserves: 14px, 6px
    // from the trigger's padding box (7px from its border box, §1 R9-1), centred
    // on the trigger's own centre line.
    //
    // R11 ① — the status control is the fourth member of that family and wears
    // the same `.td-label-trigger` shell, so this probe is stated over the
    // **label control's own hook** rather than over the class: a class-scoped
    // caret count now sees two, and the fact R9 asserted was always "the label
    // trigger has one caret", not "the document has one trigger". The family's
    // heights gain the status member, which is what R11's §5 A3 asks for.
    const controls = await page.evaluate(() => {
      const box = (selector) => {
        const el = document.querySelector(selector);
        return el ? el.getBoundingClientRect() : null;
      };
      const round = (n) => Math.round(n * 100) / 100;
      const height = (selector) => {
        const rect = box(selector);
        return rect ? round(rect.height) : null;
      };
      const trigger = document.querySelector("[data-filter-label] > summary");
      const triggerRect = box("[data-filter-label] > summary");
      const caretRect = box("[data-filter-label] .td-icon-sm");
      const assigneeRect = box("[data-filter-assignee]");
      return {
        assignee: height("[data-filter-assignee]"),
        priority: height("[data-filter-priority]"),
        status: height("[data-filter-status] > summary"),
        label: height("[data-filter-label] > summary"),
        // How far the label control is off the selects' own line — the second
        // half of "排版未对齐": the two selects' wrappers used to carry a stray
        // bottom margin that floated them 6px above the row's centre.
        lineOffset: triggerRect && assigneeRect ? round(Math.abs(triggerRect.top - assigneeRect.top)) : null,
        carets: document.querySelectorAll("[data-filter-label] .td-icon-sm").length,
        caret: caretRect && triggerRect ? {
          width: round(caretRect.width),
          height: round(caretRect.height),
          fromPaddingBoxRight: round(triggerRect.right - Number.parseFloat(getComputedStyle(trigger).borderRightWidth) - caretRect.right),
          fromBorderBoxRight: round(triggerRect.right - caretRect.right),
          centreDelta: round(Math.abs((caretRect.top + caretRect.bottom) / 2 - (triggerRect.top + triggerRect.bottom) / 2)),
        } : null,
      };
    });
    r9Check(
      controls.assignee !== null &&
        controls.assignee === controls.priority &&
        controls.assignee === controls.status &&
        controls.assignee === controls.label,
      `the four filter controls are ${controls.assignee}/${controls.priority}/${controls.status}/${controls.label}px tall — they must be equal`,
    );
    r9Check(controls.lineOffset !== null && controls.lineOffset <= 1, `the label control is ${controls.lineOffset}px off the selects' line`);
    r9Check(controls.carets === 1, `${controls.carets} carets inside the trigger, expected 1`);
    r9Check(controls.caret !== null && controls.caret.width === 14 && controls.caret.height === 14, `the caret is ${controls.caret?.width}×${controls.caret?.height}, expected 14×14`);
    r9Check(controls.caret?.fromPaddingBoxRight === 6, `the caret sits ${controls.caret?.fromPaddingBoxRight}px from the padding box, expected 6`);
    r9Check(controls.caret?.fromBorderBoxRight === 7, `the caret sits ${controls.caret?.fromBorderBoxRight}px from the border box, expected 7`);
    r9Check(controls.caret?.centreDelta <= 1, `the caret is ${controls.caret?.centreDelta}px off the trigger's centre line`);

    // ③ — the two states, sampled from inside the read. `[data-skeleton]` and
    // `[data-list-rows]` are counted *as the pair they are*: at every instant
    // exactly one of them is on screen (B9, contract C′4 — the state and the
    // skeleton's `hidden` are one write, so they are read as one).
    const readListPair = () =>
      page.evaluate(() => {
        const list = document.querySelector("[data-list]");
        const skeleton = document.querySelector("[data-skeleton]");
        const rows = document.querySelector("[data-list-rows]");
        const display = (el) => (el ? getComputedStyle(el).display : null);
        return {
          state: list?.getAttribute("data-list-state") ?? null,
          skeletonHidden: skeleton?.hasAttribute("hidden") ?? null,
          skeletonDisplay: display(skeleton),
          rowsDisplay: display(rows),
          rowChildren: rows ? rows.children.length : null,
          visiblePair: [skeleton, rows].filter((el) => el && getComputedStyle(el).display !== "none").length,
        };
      });

    await page.click('[data-view="board"]');
    await page.waitForTimeout(120);

    const runListStates = async (label) => {
      tasksDelayMs = 1200;
      await page.click('[data-view="list"]');
      await page.waitForTimeout(180);
      const loading = await readListPair();
      const loadingResults = await evaluateRuleSet(listLoadingRules);
      tasksDelayMs = 0;
      await waitForListSettled();
      await page.waitForTimeout(120);
      const settled = await readListPair();
      return { label, loading, loadingResults, settled };
    };

    const listEn = await runListStates("en");
    r9Check(listEn.loading.state === "loading", `in flight: data-list-state is ${listEn.loading.state}`);
    r9Check(listEn.loading.skeletonHidden === false && listEn.loading.skeletonDisplay === "block", "in flight: the skeleton is not the visible half");
    r9Check(listEn.loading.rowsDisplay === "none", `in flight: the rows' host is ${listEn.loading.rowsDisplay}`);
    r9Check(listEn.loading.rowChildren === 0, `in flight: the rows' host holds ${listEn.loading.rowChildren} child(ren), expected none`);
    r9Check(listEn.loading.visiblePair === 1, `in flight: ${listEn.loading.visiblePair} halves are visible, expected 1`);
    r9Check(listEn.settled.state === "data", `settled: data-list-state is ${listEn.settled.state}`);
    r9Check(listEn.settled.skeletonHidden === true && listEn.settled.skeletonDisplay === "none", "settled: the skeleton is not the hidden half");
    r9Check(listEn.settled.rowsDisplay === "block", `settled: the rows' host is ${listEn.settled.rowsDisplay}`);
    r9Check(listEn.settled.rowChildren >= 1, `settled: the rows' host holds ${listEn.settled.rowChildren} child(ren), expected at least one`);
    r9Check(listEn.settled.visiblePair === 1, `settled: ${listEn.settled.visiblePair} halves are visible, expected 1`);

    // C9 — the copy changes with the language; the state machine does not.
    await page.evaluate(() => document.querySelector('[data-lang-option="zh"]')?.click());
    await page.waitForTimeout(150);
    await page.click('[data-view="board"]');
    await page.waitForTimeout(120);
    const listZh = await runListStates("zh");
    r9Check(listZh.loading.state === "loading" && listZh.loading.visiblePair === 1, "zh: the in-flight state is not the loading half alone");
    r9Check(listZh.settled.state === "data" && listZh.settled.visiblePair === 1, "zh: the settled state is not the data half alone");
    r9Check(listZh.settled.rowChildren >= 1, "zh: the settled list has no rows");
    // …and the contract's own `when: "list loading"` rules. The English run's
    // records join `results` below, so they are counted and gated with every
    // other rule; the Chinese run's are checked here, where the second window
    // lives.
    for (const failure of listZh.loadingResults.filter((record) => !record.ok)) {
      r9Check(false, `zh · loading rule ${failure.block} ${failure.kind} ${failure.selector ?? failure.probe} — ${failure.detail}`);
    }
    await page.evaluate(() => document.querySelector('[data-lang-option="en"]')?.click());
    await page.waitForTimeout(150);
    await page.click('[data-view="board"]');
    await page.waitForTimeout(120);

    // ---- R10 · the board's own empty state and the drawer's saves ------------
    //
    // Three of the round's facts a document probe cannot state: which of the two
    // board members is *painted* at one instant (a relation between two elements,
    // and one a parent's `display: none` does not change — contract §1 rule 4),
    // that a live edit moves the drawer's save state (an event), and where the
    // description's editor actually ends (geometry against its own row). They are
    // measured here, next to the declarable rules the contract now carries.
    const r10Failures = [];
    const r10Check = (ok, message) => { if (!ok) r10Failures.push(message); };

    await page.setViewportSize({ width: 1512, height: 950 });
    await page.waitForTimeout(150);

    /** The board view: its state, its two members, and what is drawn. */
    const readBoardView = () =>
      page.evaluate(() => {
        const view = document.querySelector("[data-board-view]");
        const board = document.querySelector("[data-board]");
        const empty = document.querySelector('[data-empty][data-empty-kind="no-results"]');
        const round = (n) => Math.round(n * 100) / 100;
        const rect = (el) => (el ? el.getBoundingClientRect() : null);
        const display = (el) => (el ? getComputedStyle(el).display : null);
        const painted = (el) => (el ? el.getClientRects().length > 0 : false);
        return {
          state: view?.getAttribute("data-board-state") ?? null,
          bothAreChildren: !!view && !!board && !!empty && board.parentElement === view && empty.parentElement === view,
          emptyParentIsColumn: empty?.closest("[data-column-body]") !== null,
          // `computed display` is the right instrument only for the two elements
          // the state rule writes directly …
          visibleMembers: [board, empty].filter((el) => el && getComputedStyle(el).display !== "none").length,
          boardDisplay: display(board),
          emptyDisplay: display(empty),
          // … and for their descendants the drawn-box count is the only one that
          // means anything (contract C′1).
          paintedColumns: [...document.querySelectorAll("[data-board] [data-column]")].filter(painted).length,
          viewHeight: round(rect(view)?.height ?? 0),
          boardHeight: round(rect(board)?.height ?? 0),
          mainHeight: round(rect(document.querySelector("main"))?.height ?? 0),
          // T-20261013-015627 — the height `main` actually leaves for the view.
          // `main` now carries the design's own content inset (DESIGN §4
          // "Content padding 20px 24px"), so the view fills main's **content
          // box minus the filter row and the row gap**, not main's border box.
          mainInner: (() => {
            const m = document.querySelector("main");
            if (!m) return 0;
            const cs = getComputedStyle(m);
            const f = document.querySelector("[data-filters]");
            const filtersH = f && getComputedStyle(f).display !== "none" ? rect(f).height : 0;
            const gap = filtersH > 0 ? parseFloat(cs.rowGap) || 0 : 0;
            return round(m.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - filtersH - gap);
          })(),
          mainScrollH: (() => { const m = document.querySelector("main"); return m ? m.scrollHeight : 0; })(),
          firstColumnHeight: round(rect(document.querySelector("[data-column]"))?.height ?? 0),
          cards: document.querySelectorAll("[data-board] [data-card]").length,
        };
      });

    const boardRest = await readBoardView();
    r10Check(boardRest.state === "data", `at rest the board view is in state ${boardRest.state}`);
    r10Check(boardRest.bothAreChildren, "the board and the no-results block must both be children of the view root");
    r10Check(boardRest.emptyParentIsColumn === false, "the board-level no-results block sits inside a column body");
    r10Check(boardRest.visibleMembers === 1, `at rest ${boardRest.visibleMembers} board members are visible, expected 1`);
    r10Check(boardRest.boardDisplay === "flex" && boardRest.emptyDisplay === "none", `at rest the members are ${boardRest.boardDisplay}/${boardRest.emptyDisplay}`);
    r10Check(boardRest.paintedColumns === 7, `at rest ${boardRest.paintedColumns} columns are drawn, expected 7`);
    // The wrapper is a pass-through, not a box of its own height: the board
    // fills the view and the view takes the space `main` leaves for it. A block
    // container here hands the board its content height instead — measured at
    // 331.56px on the prototype, which is what the contract's R4 forbids (itself
    // a regression, since the columns' own scrollers go with it).
    //
    // T-20261013-015627 — the second clause used to read `board ≈ main`, which
    // held only because `main` had **no** content inset and the board therefore
    // overflowed it by the filter row's height (the board's bottom 49px hung
    // below main's box at rest, and `main` scrolled). `main` now states the
    // design's own `20px 24px` (DESIGN §4), so the box that the view fills is
    // main's content box **less the filter row and the row gap** — the same
    // relation stated against the layout that now exists.
    r10Check(
      Math.abs(boardRest.boardHeight - boardRest.viewHeight) <= 1 && Math.abs(boardRest.viewHeight - boardRest.mainInner) <= 1,
      `the view is ${boardRest.viewHeight}px and the board ${boardRest.boardHeight}px, filling the ${boardRest.mainInner}px the ${boardRest.mainHeight}px main leaves`,
    );
    // …and the column of blocks fits: main must not scroll at rest. Before the
    // inset moved to main the board's own bottom sat below main's box, so main
    // was a scroller whose last 49px were only reachable by scrolling.
    r10Check(
      boardRest.mainScrollH <= boardRest.mainHeight + 1,
      `main scrolls at rest: content ${boardRest.mainScrollH}px in a ${boardRest.mainHeight}px box`,
    );
    r10Check(
      boardRest.boardHeight > boardRest.firstColumnHeight + 1,
      `the board is ${boardRest.boardHeight}px and a column ${boardRest.firstColumnHeight}px — the board has collapsed to its content`,
    );

    // C-2/C-3 — a filter that matches nothing, then cleared. The state, the two
    // members' visibility and the drawn columns are read as one record, because
    // they are written as one.
    await page.fill("[data-search-input]", "zzz-no-such-card");
    await page.waitForTimeout(200);
    const filteredOut = await readBoardView();
    r10Check(filteredOut.state === "empty", `filtered to nothing: the state is ${filteredOut.state}`);
    r10Check(filteredOut.visibleMembers === 1, `filtered to nothing: ${filteredOut.visibleMembers} members visible, expected 1`);
    r10Check(filteredOut.boardDisplay === "none" && filteredOut.emptyDisplay === "flex", `filtered to nothing: the members are ${filteredOut.boardDisplay}/${filteredOut.emptyDisplay}`);
    r10Check(filteredOut.paintedColumns === 0, `filtered to nothing: ${filteredOut.paintedColumns} columns are still drawn`);

    await page.fill("[data-search-input]", "");
    await page.waitForTimeout(200);
    const cleared = await readBoardView();
    r10Check(cleared.state === "data" && cleared.paintedColumns === 7 && cleared.visibleMembers === 1, `after clearing: ${cleared.state}/${cleared.paintedColumns}/${cleared.visibleMembers}`);

    // Terry's own case: a project with **no cards at all**. The fixture's second
    // project owns none, so this is the `total === 0` path the old condition
    // missed — the seven bare columns with "No tasks" in each and the board-level
    // empty state hidden behind them.
    await page.click("[data-project-switcher] > summary");
    await page.waitForTimeout(150);
    await page.click('[data-project-option="Orchestrator"]');
    await page.waitForTimeout(500);
    const trulyEmpty = await readBoardView();
    r10Check(trulyEmpty.cards === 0, `the empty project still draws ${trulyEmpty.cards} cards`);
    r10Check(trulyEmpty.state === "empty", `an empty project leaves the board view in state ${trulyEmpty.state}`);
    r10Check(trulyEmpty.visibleMembers === 1 && trulyEmpty.emptyDisplay === "flex", `an empty project shows ${trulyEmpty.visibleMembers} members (${trulyEmpty.emptyDisplay})`);
    r10Check(trulyEmpty.paintedColumns === 0, `an empty project draws ${trulyEmpty.paintedColumns} columns`);

    // …and back, so every check after this one runs on the populated board.
    await page.click("[data-project-switcher] > summary");
    await page.waitForTimeout(150);
    await page.click('[data-project-option="MeerkatTaskPanel"]');
    await page.waitForTimeout(500);
    const restored = await readBoardView();
    r10Check(restored.state === "data" && restored.paintedColumns === 7, `back on the populated project: ${restored.state}/${restored.paintedColumns}`);

    // ② — the drawer's three editable fields commit as they change, through the
    // contract's own C-table. Each step reads the state *and* the alert, because
    // the two are one write and a check on either alone would miss a divergence
    // (contract §8 R5).
    const readSave = () =>
      page.evaluate(() => {
        const save = document.querySelector("[data-detail-save]");
        const alert = document.querySelector("[data-detail-save-error]");
        return {
          state: save?.getAttribute("data-save-state") ?? null,
          alertHidden: alert?.hasAttribute("hidden") ?? null,
          alertDisplay: alert ? getComputedStyle(alert).display : null,
          assigneeText: document.querySelector("[data-detail-assignee-label]")?.value ?? null,
          chips: document.querySelectorAll("[data-detail-label-chip]").length,
        };
      });
    /** The state after a commit: `saving` and `saved` both count as "left `idle`". */
    const movedOffIdle = (save) => save.state === "saving" || save.state === "saved";
    /** …and the alert is off in every state but `error`. */
    const alertAgrees = (save) => (save.state === "error" ? save.alertHidden === false : save.alertHidden === true);

    await page.click("[data-card]");
    await page.waitForTimeout(300);
    const drawerRest = await readSave();
    r10Check(drawerRest.state === "idle", `opening a card leaves the save state at ${drawerRest.state}`);
    r10Check(alertAgrees(drawerRest), `the alert is ${drawerRest.alertHidden} in state ${drawerRest.state}`);
    r10Check(drawerRest.assigneeText !== "", "the assignee field does not show the card's assignee");

    // C-14 — typing alone is not a commit: there is no focus loss and no choice.
    await page.click("[data-detail-assignee-label]");
    await page.fill("[data-detail-assignee-label]", "linus");
    await page.waitForTimeout(150);
    const typed = await readSave();
    r10Check(typed.state === "idle", `typing into a field moved the save state to ${typed.state}`);

    // C-6/C-7 — focus loss commits, and one settle returns it to `idle`.
    await page.evaluate(() => document.querySelector("[data-detail-assignee-label]").blur());
    await page.waitForTimeout(120);
    const blurred = await readSave();
    r10Check(movedOffIdle(blurred), `leaving an edited field left the save state at ${blurred.state}`);
    r10Check(alertAgrees(blurred), `the alert is ${blurred.alertHidden} in state ${blurred.state}`);
    await page.waitForTimeout(700);
    const settled = await readSave();
    r10Check(settled.state === "idle", `after one settle the save state is ${settled.state}`);
    r10Check(alertAgrees(settled), `after one settle the alert is ${settled.alertHidden}`);

    // C-8 — accepting a roster row is the other half of the single-valued commit.
    // The option is addressed inside the drawer's own control: the create dialog
    // ships the same `data-assignee-*` family (B22), so an unscoped lookup would
    // be reading two controls.
    await page.click("[data-detail-assignee-label]");
    await page.fill("[data-detail-assignee-label]", "jobs");
    await page.waitForTimeout(150);
    await page.click('[data-detail-assignee] [data-assignee-option][data-assignee-value="jobs"]');
    await page.waitForTimeout(120);
    const accepted = await readSave();
    r10Check(movedOffIdle(accepted), `accepting a roster row left the save state at ${accepted.state}`);
    await page.waitForTimeout(700);

    // C-9/C-10 — the label set commits on a chip arriving and on one leaving.
    const chipsBefore = (await readSave()).chips;
    await page.click("[data-detail-label-remove]");
    await page.waitForTimeout(120);
    const removed = await readSave();
    r10Check(removed.chips === chipsBefore - 1, `removing a chip left ${removed.chips} of ${chipsBefore}`);
    r10Check(movedOffIdle(removed), `removing a chip left the save state at ${removed.state}`);
    await page.waitForTimeout(700);
    await page.click("[data-detail-label-input]");
    await page.fill("[data-detail-label-input]", "urgent-ux");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(120);
    const added = await readSave();
    r10Check(added.chips === chipsBefore, `adding a chip left ${added.chips} of ${chipsBefore}`);
    r10Check(movedOffIdle(added), `adding a chip left the save state at ${added.state}`);
    await page.waitForTimeout(700);

    // C-11/C-12 — the blank failure, and the recovery from it. An empty value is
    // the one failure the drawer decides on its own, with no server in the path;
    // it is held until the next commit, so the reader can see why the field did
    // not take.
    await page.click("[data-detail-assignee-label]");
    await page.fill("[data-detail-assignee-label]", "   ");
    await page.evaluate(() => document.querySelector("[data-detail-assignee-label]").blur());
    await page.waitForTimeout(250);
    const failed = await readSave();
    r10Check(failed.state === "error", `a blanked field left the save state at ${failed.state}`);
    r10Check(failed.alertHidden === false && failed.alertDisplay === "block", `the alert is ${failed.alertDisplay} in the error state`);
    await page.waitForTimeout(500);
    const stillFailed = await readSave();
    r10Check(stillFailed.state === "error", `the error state did not hold until the next commit (${stillFailed.state})`);

    await page.click("[data-detail-assignee-label]");
    await page.fill("[data-detail-assignee-label]", "linus");
    await page.evaluate(() => document.querySelector("[data-detail-assignee-label]").blur());
    await page.waitForTimeout(120);
    const recovered = await readSave();
    r10Check(movedOffIdle(recovered) && recovered.alertHidden === true, `recovering left ${recovered.state}/${recovered.alertHidden}`);
    await page.waitForTimeout(700);

    // C-13 — the next card starts clean: the state is reset by the open, not
    // carried over from the last edit.
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
    const otherCard = await page.evaluate(() => {
      const cards = [...document.querySelectorAll("[data-card]")];
      const target = cards.find((card) => card.getAttribute("data-identifier") !== "TD-1") ?? cards[0];
      target.querySelector("[data-card-title]").click();
      return target.getAttribute("data-identifier");
    });
    await page.waitForTimeout(400);
    const reopened = await readSave();
    r10Check(reopened.state === "idle" && reopened.alertHidden === true, `reopening on ${otherCard} left ${reopened.state}/${reopened.alertHidden}`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    /* ---- TP-0075 round 2 — the people rows' edit windows ------------------
       Terry's ruling of 2026-11-04: the assignee may change only while the card
       is `backlog` or `todo`, and the reporter is a read-only value in the
       drawer (it is decided at creation). Driven on three fixture cards — one
       on each side of the window and one past it — because the predicate is
       about the *card*, not a static attribute. */
    const peopleFailures = [];
    const peopleCheck = (ok, message) => { if (!ok) peopleFailures.push(message); };
    const peopleRead = () =>
      page.evaluate(() => {
        const input = document.querySelector("[data-detail-assignee-label]");
        const menu = document.querySelector("[data-assignee-menu]");
        const reporter = document.querySelector("[data-detail-reporter]");
        // TP-0407 — the created row. Its expectation is computed **here**, from
        // the page's own local getters, so a broken formatter in `lib/time.js`
        // cannot validate itself; the raw ISO must survive in `<time datetime>`.
        const created = document.querySelector("[data-detail-props] [data-detail-created]");
        const createdTime = created?.querySelector("time");
        const createdIso = createdTime?.getAttribute("datetime") ?? null;
        const createdDate = createdIso ? new Date(createdIso) : null;
        const valid = createdDate !== null && Number.isFinite(createdDate.getTime());
        const pad = (n) => String(n).padStart(2, "0");
        return {
          identifier: document.querySelector("[data-detail-identifier]")?.textContent.trim() ?? null,
          assignee: input?.value ?? null,
          assigneeDisabled: input ? input.hasAttribute("disabled") : null,
          assigneeMenuOpen: menu ? getComputedStyle(menu).display !== "none" : null,
          saveState: document.querySelector("[data-detail-save]")?.getAttribute("data-save-state") ?? null,
          reporterInputs: reporter?.querySelectorAll("[data-reporter-input]").length ?? null,
          reporterMenus: reporter?.querySelectorAll("[data-reporter-menu]").length ?? null,
          reporterLabel: document.querySelector("[data-detail-reporter-label]")?.textContent.trim() ?? null,
          reporterAvatar: document.querySelector("[data-detail-reporter-avatar]")?.textContent.trim() ?? null,
          reporterSaveField: reporter?.hasAttribute("data-detail-save-field") ?? null,
          createdPresent: created !== null,
          createdSaveField: created?.hasAttribute("data-detail-save-field") ?? null,
          createdLabel: created?.previousElementSibling?.textContent.trim() ?? null,
          createdAfterReporter: reporter?.nextElementSibling === created?.previousElementSibling,
          createdIso,
          createdText: created?.textContent.trim() ?? null,
          createdTimeText: createdTime?.textContent.trim() ?? null,
          createdLocal: valid
            ? `${createdDate.getFullYear()}-${pad(createdDate.getMonth() + 1)}-${pad(createdDate.getDate())} ${pad(createdDate.getHours())}:${pad(createdDate.getMinutes())}`
            : null,
          createdInvalid: /NaN|Invalid Date/.test(created?.textContent ?? ""),
        };
      });
    /** The board is a live list, so a card is addressed by identifier, never by DOM index. */
    const openPeopleCard = async (identifier) => {
      await page.evaluate((id) => {
        const card = [...document.querySelectorAll("[data-card]")].find(
          (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === id,
        );
        card?.querySelector("[data-card-title]")?.click();
      }, identifier);
      await page.waitForTimeout(350);
    };

    await openPeopleCard("TD-1");
    const backlogPeople = await peopleRead();
    peopleCheck(backlogPeople.identifier === "TD-1", `opened ${backlogPeople.identifier}, expected TD-1`);
    peopleCheck(backlogPeople.assigneeDisabled === false, "a backlog card's assignee must be editable");
    peopleCheck(
      backlogPeople.reporterInputs === 0 && backlogPeople.reporterMenus === 0,
      `the drawer reporter holds ${backlogPeople.reporterInputs} input(s) / ${backlogPeople.reporterMenus} menu(s), expected none`,
    );
    peopleCheck(backlogPeople.reporterLabel === "Terry", `the reporter label reads ${JSON.stringify(backlogPeople.reporterLabel)}, expected Terry`);
    peopleCheck(backlogPeople.reporterAvatar === "T", `the reporter avatar reads ${JSON.stringify(backlogPeople.reporterAvatar)}, expected T`);
    peopleCheck(backlogPeople.reporterSaveField === false, "the read-only reporter row still carries a save-field hook");
    // TP-0407 — TD-1's creation stamp, rendered from the wire's ISO in the
    // reader's local zone. The fixture serves `2026-10-01T00:00:00Z`, so the
    // expected text is whatever *this* browser makes of that instant.
    peopleCheck(backlogPeople.createdPresent, "TD-1's drawer has no [data-detail-created] row");
    peopleCheck(
      backlogPeople.createdAfterReporter === true,
      "the created row does not sit directly after the reporter row",
    );
    peopleCheck(
      backlogPeople.createdLabel === "Created" || backlogPeople.createdLabel === "创建时间",
      `the created row's label reads ${JSON.stringify(backlogPeople.createdLabel)}, expected Created / 创建时间`,
    );
    peopleCheck(
      backlogPeople.createdIso === "2026-10-01T00:00:00Z",
      `the created row's <time datetime> is ${JSON.stringify(backlogPeople.createdIso)}, expected the wire's ISO`,
    );
    peopleCheck(
      backlogPeople.createdText === backlogPeople.createdLocal && backlogPeople.createdTimeText === backlogPeople.createdLocal,
      `the created row reads ${JSON.stringify(backlogPeople.createdText)} / ${JSON.stringify(backlogPeople.createdTimeText)}, expected the local render ${JSON.stringify(backlogPeople.createdLocal)}`,
    );
    peopleCheck(backlogPeople.createdSaveField === false, "the read-only created row carries a save-field hook");
    peopleCheck(backlogPeople.createdInvalid === false, "the created row prints NaN or Invalid Date");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    await openPeopleCard("TD-3");
    const todoPeople = await peopleRead();
    peopleCheck(todoPeople.identifier === "TD-3", `opened ${todoPeople.identifier}, expected TD-3`);
    peopleCheck(todoPeople.assigneeDisabled === false, "a todo card's assignee must be editable");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    await openPeopleCard("TD-5");
    const inFlightPeople = await peopleRead();
    peopleCheck(inFlightPeople.identifier === "TD-5", `opened ${inFlightPeople.identifier}, expected TD-5`);
    peopleCheck(inFlightPeople.assigneeDisabled === true, "an in_progress card's assignee must be read-only");
    peopleCheck(inFlightPeople.assignee !== "", "the read-only assignee hides the card's value");
    // A disabled box cannot open its menu, and no draft change reaches a write.
    await page.evaluate(() => {
      const input = document.querySelector("[data-detail-assignee-label]");
      input?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      input?.click();
    });
    await page.waitForTimeout(150);
    const afterPress = await peopleRead();
    peopleCheck(afterPress.assigneeMenuOpen === false, "clicking a read-only assignee opened its menu");
    peopleCheck(afterPress.saveState === "idle", `a read-only assignee attempt moved the save state to ${afterPress.saveState}`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    // --- B10 · the create-task composer (R18) --------------------------------
    //
    // The dialog is one description plus the project it belongs to. The routing
    // fields left this surface (the decision lane chooses them), so the old
    // two-column, editor and relation legs retired with them; these are the
    // composer's own facts: three examples, a project, a gated submit, and a
    // reset that returns the opening state.
    const composerFailures = [];
    const composerCheck = (ok, message) => { if (!ok) composerFailures.push(message); };

    await page.click("[data-new-task]");
    await page.waitForTimeout(300);
    const composerState = await page.evaluate(() => {
      const field = document.querySelector("[data-create-task] [data-create-task-text]");
      const project = document.querySelector("[data-create-task] [data-create-task-project]");
      const submit = document.querySelector("[data-create-task] [data-create-task-submit]");
      return {
        fieldTag: field?.tagName ?? null,
        projectTag: project?.tagName ?? null,
        projectDismiss: project?.hasAttribute("data-dismiss-on-outside") ?? false,
        projectValue: project?.getAttribute("data-create-task-project-value") ?? null,
        optionCount: project ? project.querySelectorAll("[data-ui-select-option]").length : 0,
        selectedCount: project ? project.querySelectorAll('[data-ui-select-option][aria-selected="true"]').length : 0,
        submitDisabled: submit?.disabled ?? null,
        examples: document.querySelectorAll("[data-create-task] [data-create-task-example]").length,
        twoCol: document.querySelectorAll("[data-create-task] [data-create-two-col]").length,
        titleField: document.querySelectorAll("[data-create-task] [data-create-task-title]").length,
        titleText: document.querySelector("[data-create-task] [data-create-task-title]")?.textContent.trim() ?? null,
        // R20 — the kind switch and its structured panel are gone; the dialog
        // asks for one description and one project.
        kindOptions: document.querySelectorAll("[data-create-task] [data-create-kind-option]").length,
        panels: document.querySelectorAll("[data-create-task] [data-create-panel]").length,
      };
    });
    composerCheck(composerState.fieldTag === "TEXTAREA", `the description is a <${composerState.fieldTag}>, not a textarea`);
    composerCheck(
      composerState.projectTag === "DETAILS" && composerState.projectDismiss && composerState.optionCount > 0 && composerState.selectedCount === 1,
      `the project control is ${composerState.projectTag} (dismiss=${composerState.projectDismiss}) with ${composerState.optionCount} options and ${composerState.selectedCount} aria-selected`,
    );
    composerCheck(composerState.projectValue !== null && composerState.projectValue !== "", "the composer opened with no project selected");
    composerCheck(composerState.submitDisabled === true, "an empty box leaves the submit enabled");

    // TP-0780 — opening the project UiSelect and pressing Escape closes only the dropdown, leaving the dialog open
    await page.click("[data-create-task] [data-create-task-project] > summary");
    await page.waitForTimeout(80);
    const projectDropdownOpened = await page.evaluate(
      () => document.querySelector("[data-create-task] [data-create-task-project]")?.hasAttribute("open") ?? false,
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
    const afterProjectEsc = await page.evaluate(() => ({
      dropdownOpen: document.querySelector("[data-create-task] [data-create-task-project]")?.hasAttribute("open") ?? false,
      dialogHidden: document.querySelector("[data-create-task]")?.hidden ?? true,
    }));
    composerCheck(
      projectDropdownOpened === true && afterProjectEsc.dropdownOpen === false && afterProjectEsc.dialogHidden === false,
      `project UiSelect Escape must close dropdown without closing dialog, got opened=${projectDropdownOpened} after=${JSON.stringify(afterProjectEsc)}`,
    );
    composerCheck(composerState.examples === 3, `found ${composerState.examples} example chips, expected 3`);
    composerCheck(composerState.twoCol === 0, "the old two-column routing form is still rendered");
    composerCheck(composerState.titleField === 1, `the composer has ${composerState.titleField} title seats, expected 1`);
    composerCheck(composerState.titleText === "New task", `the dialog title is ${JSON.stringify(composerState.titleText)}, expected "New task"`);
    composerCheck(composerState.kindOptions === 0, `found ${composerState.kindOptions} kind rows, expected none since R20`);
    composerCheck(composerState.panels === 0, `found ${composerState.panels} create panels, expected none since R20`);

    // R19 — the examples are a reading ladder, one full-width row each.
    const composerRows = await page.evaluate(() => {
      const container = document.querySelector("[data-create-task] [data-create-task-examples]");
      const buttons = [...document.querySelectorAll("[data-create-task] [data-create-task-example]")];
      const box = container?.getBoundingClientRect();
      return {
        direction: container ? getComputedStyle(container).flexDirection : null,
        width: Math.round(box?.width ?? 0),
        rows: buttons.map((button) => {
          const rect = button.getBoundingClientRect();
          return { top: Math.round(rect.top), width: Math.round(rect.width) };
        }),
      };
    });
    composerCheck(composerRows.direction === "column", `the examples are laid out ${composerRows.direction}, not one per row`);
    composerCheck(new Set(composerRows.rows.map((row) => row.top)).size === 3, "two examples share a row");
    composerCheck(
      composerRows.rows.every((row) => row.width >= composerRows.width - 2),
      `an example is narrower than the row (${JSON.stringify(composerRows.rows)} in ${composerRows.width}px)`,
    );

    // an example fills the box; the submit wakes up
    await page.click('[data-create-task] [data-create-task-example][data-example-kind="medium"]');
    await page.waitForTimeout(120);
    const composerFilled = await page.evaluate(() => ({
      text: document.querySelector("[data-create-task] [data-create-task-text]")?.value ?? "",
      submitDisabled: document.querySelector("[data-create-task] [data-create-task-submit]")?.disabled ?? null,
    }));
    composerCheck(composerFilled.text.length > 0, "the example chip did not fill the box");
    composerCheck(composerFilled.submitDisabled === false, "the submit stays disabled after the box has text");

    // the submit posts the intake request and closes the dialog
    const posted = [];
    await page.route("**/api/v1/intake", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posted.push(JSON.parse(route.request().postData() ?? "{}"));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, data: { request: { id: "r-fixture", status: "pending" } } }),
      });
    });
    await page.click("[data-create-task] [data-create-task-submit]");
    await page.waitForTimeout(300);
    const composerSubmitted = await page.evaluate(() => ({
      hidden: document.querySelector("[data-create-task]")?.hidden ?? null,
      toasts: [...document.querySelectorAll("[data-toast-region] [data-toast-text]")].map((el) => el.textContent.trim()),
    }));
    composerCheck(posted.length === 1, `the submit posted ${posted.length} intake requests`);
    composerCheck(posted[0]?.text === composerFilled.text, "the posted text is not the box's text");
    composerCheck(typeof posted[0]?.project_id === "string" && posted[0].project_id !== "", "the posted project_id is empty");
    composerCheck(typeof posted[0]?.idem === "string" && posted[0].idem.length > 0, "the submit carries no idempotency key");
    composerCheck(composerSubmitted.hidden === true, "a successful submit left the dialog open");
    composerCheck(composerSubmitted.toasts.some((line) => line.includes("Received")), `the receipt toast did not appear (${JSON.stringify(composerSubmitted.toasts)})`);
    await page.unroute("**/api/v1/intake");

    // reopening starts clean
    await page.click("[data-new-task]");
    await page.waitForTimeout(250);
    const composerReopened = await page.evaluate(() => ({
      text: document.querySelector("[data-create-task] [data-create-task-text]")?.value ?? "",
      submitDisabled: document.querySelector("[data-create-task] [data-create-task-submit]")?.disabled ?? null,
    }));
    composerCheck(composerReopened.text === "", "the composer kept the previous description");
    composerCheck(composerReopened.submitDisabled === true, "the reopened composer has an enabled submit");
    await page.click("[data-create-task] [data-modal-close]");
    await page.waitForTimeout(200);

    // --- TP-0234 · the evolution surfaces ------------------------------------
    //
    // Three faces over one kind: the card's badge and progress line, the Kind
    // filter, and the drawer's brief/progress ledger. The prototype is the
    // design oracle for the hooks; these legs read the built app. Numbers are
    // asserted as **relations the wire states** (round/max, met/total, slice,
    // increment), never as a demo's hard-coded count. (R20 withdrew the fourth
    // face, the create panel's frozen composer.)
    const evoFailures = [];
    const evoCheck = (ok, message) => { if (!ok) evoFailures.push(message); };

    // ① the card: its kind, its badge, its summary's numbers, and the two facts
    //    a container does not offer (drag, hand move).
    const evoCard = await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find(
        (el) => el.getAttribute("data-identifier") === "TD-EVO",
      );
      const task = [...document.querySelectorAll("[data-card]")].find(
        (el) => el.getAttribute("data-identifier") === "TD-1",
      );
      const epic = [...document.querySelectorAll("[data-card]")].find(
        (el) => el.getAttribute("data-identifier") === "TD-14",
      );
      // B07 — the subtask meter. TD-15 is the epic's direct child **and** a
      // parent itself (TD-17 is its child), so it proves direct-children
      // semantics: the epic counts two children, TD-15 counts one. The epic
      // itself draws the TP-0339 line instead, never this generic meter.
      const child15 = [...document.querySelectorAll("[data-card]")].find(
        (el) => el.getAttribute("data-identifier") === "TD-15",
      );
      const progressOf = (el) => {
        const box = el?.querySelector("[data-card-progress]");
        if (!box) return null;
        const meter = box.querySelector("[data-card-progress-meter]");
        return {
          done: box.getAttribute("data-done"),
          total: box.getAttribute("data-total"),
          meter: meter ? { value: meter.getAttribute("value"), max: meter.getAttribute("max") } : null,
          text: box.querySelector("[data-card-progress-text]")?.textContent.trim() ?? null,
        };
      };
      const summary = card?.querySelector("[data-evo-summary]") ?? null;
      return {
        found: !!card,
        kind: card?.getAttribute("data-kind") ?? null,
        draggable: card?.getAttribute("draggable") ?? null,
        badge: card?.querySelector(".td-kind")?.textContent.trim() ?? null,
        badgeKind: card?.querySelector(".td-kind")?.getAttribute("data-kind") ?? null,
        menuDisabled: card?.querySelector("[data-card-menu]")?.disabled ?? null,
        summary: summary
          ? {
              round: summary.getAttribute("data-evo-round"),
              max: summary.getAttribute("data-evo-max-rounds"),
              total: summary.getAttribute("data-evo-total"),
              slice: summary.getAttribute("data-evo-slice"),
              increment: summary.getAttribute("data-evo-increment"),
              metrics: summary.querySelector("[data-evo-metrics]")?.textContent.trim() ?? null,
            }
          : null,
        taskKind: task?.getAttribute("data-kind") ?? null,
        taskBadge: task?.querySelector(".td-kind")?.textContent.trim() ?? null,
        epicBadge: epic?.querySelector(".td-kind")?.textContent.trim() ?? null,
        epicBadgeKind: epic?.querySelector(".td-kind")?.getAttribute("data-kind") ?? null,
        progress: {
          evolution: progressOf(card),
          task: progressOf(task),
          epic: progressOf(epic),
          child: progressOf(child15),
        },
      };
    });
    evoCheck(evoCard.found, "the evolution fixture card is not on the board");
    evoCheck(evoCard.kind === "evolution", `the evolution card's data-kind is ${JSON.stringify(evoCard.kind)}`);
    evoCheck(evoCard.draggable === "false", `the evolution card is draggable=${JSON.stringify(evoCard.draggable)}; a container must never drag`);
    evoCheck(evoCard.badge === "Evolution" && evoCard.badgeKind === "evolution", `the card badge is ${JSON.stringify(evoCard.badge)} / ${JSON.stringify(evoCard.badgeKind)}`);
    evoCheck(evoCard.menuDisabled === true, "the evolution card's move menu must be disabled");
    evoCheck(evoCard.summary !== null, "the evolution card has no [data-evo-summary]");
    evoCheck(evoCard.summary?.round === "2" && evoCard.summary?.max === "24", `summary round/max ${JSON.stringify(evoCard.summary)}`);
    evoCheck(evoCard.summary?.slice === "6" && evoCard.summary?.increment === "1", `summary slice/increment ${JSON.stringify(evoCard.summary)}`);
    evoCheck(evoCard.summary?.total === "3", `summary criteria total ${JSON.stringify(evoCard.summary?.total)}, expected 3`);
    evoCheck(/Round 2 of 24/.test(evoCard.summary?.metrics ?? ""), `card metrics ${JSON.stringify(evoCard.summary?.metrics)}`);
    evoCheck(/Every 6 rounds/.test(evoCard.summary?.metrics ?? ""), `card metrics omit the checkpoint cadence: ${JSON.stringify(evoCard.summary?.metrics)}`);
    evoCheck(/1 card\b/.test(evoCard.summary?.metrics ?? ""), `card metrics omit the increment: ${JSON.stringify(evoCard.summary?.metrics)}`);
    // TP-0259 — every card states its kind; `task` is no longer exempt.
    evoCheck(
      evoCard.taskKind === "task" && ["Task", "任务"].includes(evoCard.taskBadge),
      `a task card states kind/badge ${JSON.stringify(evoCard.taskKind)} / ${JSON.stringify(evoCard.taskBadge)}`,
    );
    evoCheck(
      evoCard.epicBadgeKind === "epic" && ["Epic", "epic"].includes(evoCard.epicBadge),
      `an epic card's badge is ${JSON.stringify(evoCard.epicBadge)} / ${JSON.stringify(evoCard.epicBadgeKind)}`,
    );
    // B07 — the subtask meter: a card with children states `done / total`, the
    // same ratio the evolution drawer states for criteria. It is excluded from
    // the evolution container (which has its own round line), from the epic
    // (whose confirmed TP-0339 line owns the slot, with a different closing
    // vocabulary — `done` + `canceled`; two bars would state two numbers) and
    // from a childless card (which would be an empty promise).
    evoCheck(evoCard.progress.evolution === null, "an evolution card drew the subtask meter; its round line already owns that slot");
    evoCheck(evoCard.progress.task === null, "a childless task card drew a subtask meter");
    evoCheck(
      evoCard.progress.epic === null,
      "the epic card drew the generic subtask meter; its [data-epic-summary] line (TP-0339) owns that slot",
    );
    evoCheck(
      evoCard.progress.child?.done === "0" && evoCard.progress.child?.total === "1",
      `a child that is a parent itself reads ${JSON.stringify(evoCard.progress.child)}; the meter must count direct children only`,
    );

    // ② the Kind filter: one value narrows the board to that kind; `task` is a
    //    real row; Clear restores everything.
    const kindVisible = () => page.evaluate(() => ({
      ids: [...document.querySelectorAll("[data-card]")].map((el) => el.getAttribute("data-identifier")),
      value: document.querySelector("[data-filter-kind]")?.getAttribute("data-filter-kind-value") ?? null,
      text: document.querySelector("[data-filter-kind-text]")?.textContent.trim() ?? null,
      pressed: [...document.querySelectorAll("[data-filter-kind-option][aria-pressed=\"true\"]")].map(
        (el) => el.getAttribute("data-kind-value"),
      ),
      count: document.querySelector("[data-filter-count]")?.textContent.trim() ?? null,
    }));
    const kindRest = await kindVisible();
    evoCheck(kindRest.value === "all" && kindRest.text === "Kind: All", `Kind at rest is ${JSON.stringify(kindRest)}`);
    evoCheck(kindRest.pressed.length === 1 && kindRest.pressed[0] === "all", `Kind at rest presses ${JSON.stringify(kindRest.pressed)}`);
    evoCheck(kindRest.ids.includes("TD-EVO") && kindRest.ids.includes("TD-1"), "the unfiltered board must show both kinds");

    await page.click("[data-filter-kind] > summary");
    await page.waitForTimeout(80);
    await page.click('[data-filter-kind-option][data-kind-value="evolution"]');
    await page.waitForTimeout(150);
    const kindEvolution = await kindVisible();
    evoCheck(JSON.stringify(kindEvolution.ids) === JSON.stringify(["TD-EVO"]), `Evolution narrowed the board to ${kindEvolution.ids.join(",")}`);
    evoCheck(kindEvolution.value === "evolution" && kindEvolution.text === "Kind: Evolution", `the trigger says ${JSON.stringify(kindEvolution)}`);
    evoCheck(/^showing 1 of \d+$/.test(kindEvolution.count ?? ""), `the count must take the filtered form, got ${JSON.stringify(kindEvolution.count)}`);

    await page.click("[data-filter-kind] > summary");
    await page.waitForTimeout(80);
    await page.click('[data-filter-kind-option][data-kind-value="task"]');
    await page.waitForTimeout(150);
    const kindTask = await kindVisible();
    evoCheck(!kindTask.ids.includes("TD-EVO"), `a Task filter still shows the evolution card: ${kindTask.ids.join(",")}`);
    evoCheck(kindTask.ids.includes("TD-1"), "a Task filter dropped the ordinary cards");

    await page.click("[data-filters] [data-filter-clear]");
    await page.waitForTimeout(150);
    const kindCleared = await kindVisible();
    evoCheck(kindCleared.value === "all", `Clear left the Kind value at ${JSON.stringify(kindCleared.value)}`);
    evoCheck(kindCleared.ids.includes("TD-EVO") && kindCleared.ids.includes("TD-1"), "Clear must restore both kinds");
    await page.waitForTimeout(2900); // the Clear toast retires before the later legs read the region

    // ②b — the board's no-results Clear is the **same reset** as the bar's
    //    (TP-0235 round 2: its own copy omitted Kind, so a board filtered to a
    //    kind that matched nothing could not be cleared from that block).
    await page.click("[data-filter-kind] > summary");
    await page.waitForTimeout(80);
    await page.click('[data-filter-kind-option][data-kind-value="epic"]');
    await page.fill("[data-search-input]", "no-such-card-xyz");
    await page.waitForTimeout(200);
    const noResults = await page.evaluate(() => ({
      state: document.querySelector("[data-board-view]")?.getAttribute("data-board-state") ?? null,
      blockVisible: document.querySelector('[data-empty][data-empty-kind="no-results"]')?.hidden === false,
    }));
    evoCheck(
      noResults.state === "empty" && noResults.blockVisible,
      `the filtered board did not show the no-results block: ${JSON.stringify(noResults)}`,
    );
    await page.click('[data-empty][data-empty-kind="no-results"] [data-i18n="noResults.clear"]');
    await page.waitForTimeout(250);
    const noResultsCleared = await kindVisible();
    evoCheck(
      noResultsCleared.value === "all",
      `the no-results Clear left the Kind value at ${JSON.stringify(noResultsCleared.value)}`,
    );
    evoCheck(
      JSON.stringify([...noResultsCleared.ids].sort()) === JSON.stringify([...kindRest.ids].sort()),
      `the no-results Clear left ${noResultsCleared.ids.length} cards of ${kindRest.ids.length}`,
    );

    // (The list view's Kind reload is asserted on the wire in the TP-0094
    // paging leg above, where the app is already in the list view: a view press
    // here would spend a session-history entry R16's `history.length` check
    // counts.)

    // ③ the drawer: the brief and its progress for an evolution card, hidden
    //    whole for an ordinary one; the Assignee row leaves with the container.
    await page.click('[data-card][data-identifier="TD-EVO"] [data-card-title]');
    await page.waitForTimeout(400);
    const evoDrawer = await page.evaluate(() => {
      const painted = (el) => !!el && el.getClientRects().length > 0;
      const drawer = document.querySelector("[data-detail-drawer]");
      const section = drawer?.querySelector("[data-detail-evolution]");
      const assigneeLabel = drawer?.querySelector("[data-detail-assignee-row].td-prop-label");
      const assigneeValue = drawer?.querySelector("[data-detail-assignee][data-detail-assignee-row]");
      return {
        state: drawer?.getAttribute("data-state") ?? null,
        identifier: drawer?.getAttribute("data-identifier") ?? null,
        sectionShown: painted(section),
        goal: drawer?.querySelector(".td-evo-goal")?.textContent.trim() ?? null,
        criteriaMet: drawer?.querySelector("[data-evo-criteria-met]")?.textContent.trim() ?? null,
        // TP-0352 — the ledger's verdict source and the two halves' counts ride
        // the same hook, so the split line and its data cannot disagree.
        criteriaSource: drawer?.querySelector("[data-evo-criteria-met]")?.getAttribute("data-evo-criteria-source") ?? null,
        deliveryMet: drawer?.querySelector("[data-evo-criteria-met]")?.getAttribute("data-evo-delivery-met") ?? null,
        reviewMet: drawer?.querySelector("[data-evo-criteria-met]")?.getAttribute("data-evo-review-met") ?? null,
        round: drawer?.querySelector("[data-evo-round]")?.textContent.trim() ?? null,
        // The checkpoint cadence, the increment, the safety cap and the freeze
        // attribution left the drawer on 2026-11-21; the card face states the
        // first three, and `max_rounds` rides the round line's denominator. The
        // probe keeps the ruling honest by counting any survivor.
        retiredFacts:
          drawer?.querySelectorAll("[data-evo-slice],[data-evo-increment],[data-evo-max],[data-evo-frozen]").length ?? 0,
        meter: (() => {
          const el = drawer?.querySelector("[data-evo-meter]");
          return el ? { value: el.getAttribute("value"), max: el.getAttribute("max") } : null;
        })(),
        // TP-0368 — the Details section no longer draws the criteria list; it
        // lives once, in the Acceptance tab (read below).
        detailsCriteriaRows: drawer?.querySelectorAll("[data-detail-evolution] [data-evo-criterion]").length ?? 0,
        history: drawer?.querySelectorAll("[data-evo-history]").length ?? 0,
        kindBadge: {
          shown: painted(drawer?.querySelector("[data-detail-kind]")),
          text: drawer?.querySelector("[data-detail-kind-label]")?.textContent.trim() ?? null,
          kind: drawer?.querySelector("[data-detail-kind]")?.getAttribute("data-kind") ?? null,
        },
        assigneeShown: painted(assigneeLabel) || painted(assigneeValue),
        // An evolution's own round/criteria block owns the slot; the generic
        // subtask Progress section must not double it.
        progressSection: drawer?.querySelectorAll("[data-detail-progress]").length ?? 0,
      };
    });
    evoCheck(evoDrawer.state === "open" && evoDrawer.identifier === "TD-EVO", `the drawer did not open the evolution card (${JSON.stringify(evoDrawer.state)} / ${JSON.stringify(evoDrawer.identifier)})`);
    evoCheck(evoDrawer.sectionShown === true, "the evolution section is not painted for an evolution card");
    evoCheck(/500 cards/.test(evoDrawer.goal ?? ""), `the section's goal is ${JSON.stringify(evoDrawer.goal)}`);
    // TP-0352 — the verdicts are the review's (all three met), not the delivery
    // report's self-assessment (partial / met / unanswered = 1 of 3), and the
    // disagreement is stated in full rather than showing one half.
    evoCheck(
      evoDrawer.criteriaMet === "Delivery 1 / 3 · Review 3 / 3",
      `criteria met/total is ${JSON.stringify(evoDrawer.criteriaMet)}, expected the delivery/review split`,
    );
    evoCheck(
      evoDrawer.criteriaSource === "review" && evoDrawer.deliveryMet === "1" && evoDrawer.reviewMet === "3",
      `the ledger's source/halves are ${JSON.stringify([evoDrawer.criteriaSource, evoDrawer.deliveryMet, evoDrawer.reviewMet])}`,
    );
    evoCheck(evoDrawer.round === "Round 2 of 24", `the drawer states ${JSON.stringify(evoDrawer.round)}`);
    evoCheck(evoDrawer.retiredFacts === 0, `the drawer still draws ${evoDrawer.retiredFacts} retired checkpoint/increment/budget fact(s)`);
    evoCheck(evoDrawer.meter?.value === "3" && evoDrawer.meter?.max === "3", `the meter is ${JSON.stringify(evoDrawer.meter)}, expected the review's 3/3`);
    // TP-0368 — the frozen criteria are the evolution's item list and are drawn
    // once, in the Acceptance tab. The Details section keeps the goal and
    // progress only.
    evoCheck(
      evoDrawer.detailsCriteriaRows === 0,
      `the Details section still draws ${evoDrawer.detailsCriteriaRows} criterion row(s); the criteria live once, in the Acceptance tab`,
    );

    await page.click('[data-detail-tab="acceptance"]');
    await page.waitForTimeout(150);
    const evoAcceptance = await page.evaluate(() => {
      const drawer = document.querySelector("[data-detail-drawer]");
      const panel = drawer?.querySelector('[data-detail-panel="acceptance"]');
      const list = panel?.querySelector("[data-detail-acceptance-list]");
      const rows = [...(list?.querySelectorAll(".td-dv-item") ?? [])].map((row) => ({
        criterion: row.hasAttribute("data-evo-criterion"),
        status:
          row.getAttribute("data-evo-status") ??
          row.querySelector("[data-acceptance-status]")?.getAttribute("data-acceptance-status") ??
          null,
        paired: row.getAttribute("data-acceptance-paired"),
        text: row.querySelector(".td-dv-text")?.firstChild?.textContent.trim() ?? "",
        aria: row.querySelector("[data-acceptance-status]")?.getAttribute("aria-label") ?? null,
        method: row.querySelector('[data-i18n="evo.eval.review"]')?.textContent.trim() ?? null,
        round: row.querySelector("[data-evo-round-note]")?.textContent.trim() ?? null,
      }));
      return { painted: !!panel && panel.getClientRects().length > 0, count: rows.length, rows };
    });
    evoCheck(evoAcceptance.painted === true, "the Acceptance tab is not painted for the evolution card");
    evoCheck(
      evoAcceptance.count === 4,
      `the evolution's Acceptance list read ${evoAcceptance.count} row(s), expected 3 criteria + 1 appended baseline entry`,
    );
    evoCheck(
      JSON.stringify(evoAcceptance.rows.map((row) => row.criterion)) === JSON.stringify([true, true, true, false]),
      `the row families are ${JSON.stringify(evoAcceptance.rows.map((row) => row.criterion))}, expected the three criteria then the ordinary row`,
    );
    evoCheck(
      JSON.stringify(evoAcceptance.rows.map((row) => row.status)) === JSON.stringify(["met", "met", "met", "met"]),
      `the Acceptance statuses are ${JSON.stringify(evoAcceptance.rows.map((row) => row.status))}, expected the review's answers`,
    );
    evoCheck(
      JSON.stringify(evoAcceptance.rows.map((row) => row.round)) === JSON.stringify(["Round 2", "Round 2", "Round 2", null]),
      `the met-round notes are ${JSON.stringify(evoAcceptance.rows.map((row) => row.round))}; the review's answers belong to round 2 and the ordinary row carries none`,
    );
    evoCheck(
      JSON.stringify(evoAcceptance.rows.map((row) => row.method)) === JSON.stringify(["review", "review", "review", null]),
      `the method chips are ${JSON.stringify(evoAcceptance.rows.map((row) => row.method))}, expected one per criterion and none on the ordinary row`,
    );
    // The acceptance's "无障碍名不变": the criterion mark's accessible name is
    // still the ledger status word (`evo.status.met`), not the ordinary row's.
    evoCheck(
      JSON.stringify(evoAcceptance.rows.map((row) => row.aria)) === JSON.stringify(["Met", "Met", "Met", "Met"]),
      `the mark accessible names are ${JSON.stringify(evoAcceptance.rows.map((row) => row.aria))}`,
    );
    evoCheck(
      evoAcceptance.rows[0]?.text === "Board first paint under 1s" &&
        evoAcceptance.rows[3]?.text === "Report the round's gap with an evidence anchor",
      `the Acceptance rows read ${JSON.stringify(evoAcceptance.rows.map((row) => row.text))}`,
    );
    evoCheck(
      evoAcceptance.rows.every((row) => row.paired === "true"),
      `the Acceptance pairing is ${JSON.stringify(evoAcceptance.rows.map((row) => row.paired))}, expected every row paired`,
    );
    evoCheck(evoDrawer.history === 0, `the Evolution section renders ${evoDrawer.history} retired [data-evo-history] blocks; earlier increments now live in Relations`);
    evoCheck(evoDrawer.kindBadge.shown === true && evoDrawer.kindBadge.kind === "evolution" && evoDrawer.kindBadge.text === "Evolution", `the head badge is ${JSON.stringify(evoDrawer.kindBadge)}`);
    evoCheck(evoDrawer.assigneeShown === false, "a container's Assignee row must leave whole");
    evoCheck(evoDrawer.progressSection === 0, "an evolution card drew the generic Progress section; its own round/criteria block owns that slot");

    // The increment is a card list, not only a count — and an evolution's cards
    // carry the round that planned them. The Relations Children group renders
    // the current increment first, then earlier increments (found through
    // `meta.evolution_of` + `meta.plan_round`, never the detached parent edge),
    // every row in the one identifier/title/stage shape an epic's child uses.
    await page.click('[data-detail-tab="relations"]');
    await page.waitForTimeout(150);
    const evoChildren = await page.evaluate(() => ({
      groups: document.querySelectorAll('[data-rel-group="children"]').length,
      historyHook: document.querySelectorAll("[data-evo-history]").length,
      rounds: [...document.querySelectorAll("[data-detail-children] [data-detail-child-round]")].map((group) => ({
        round: group.getAttribute("data-round"),
        label: group.querySelector("[data-detail-child-round-label]")?.textContent.trim() ?? null,
        rows: [...group.querySelectorAll("[data-detail-child]")].map((row) => [
          (row.querySelector("[data-detail-child-value]")?.textContent ?? "").trim(),
          (row.querySelector("[data-detail-child-title]")?.textContent ?? "").trim(),
          row.querySelector("[data-detail-child-status]")?.getAttribute("data-status") ?? null,
        ]),
      })),
    }));
    evoCheck(evoChildren.groups === 1, `an evolution card with descendants rendered ${evoChildren.groups} Children groups`);
    evoCheck(evoChildren.historyHook === 0, "the retired [data-evo-history] hook is still in the Relations reading");
    evoCheck(
      JSON.stringify(evoChildren.rounds.map((group) => group.round)) === JSON.stringify(["2", "1"]),
      `the evolution's child rounds read ${JSON.stringify(evoChildren.rounds.map((group) => group.round))}; expected the current round 2 first, then round 1`,
    );
    evoCheck(
      evoChildren.rounds[0]?.label === "Round 2 · 1 card",
      `the current round's label reads ${JSON.stringify(evoChildren.rounds[0]?.label)}; expected "Round 2 · 1 card"`,
    );
    evoCheck(
      evoChildren.rounds[1]?.label === "Round 1 · 1 card",
      `the earlier round's label reads ${JSON.stringify(evoChildren.rounds[1]?.label)}; expected "Round 1 · 1 card"`,
    );
    evoCheck(
      JSON.stringify(evoChildren.rounds[0]?.rows) === JSON.stringify([["TD-6", "Profile the board scroll", "in_progress"]]),
      `the current increment's rows read ${JSON.stringify(evoChildren.rounds[0]?.rows)}`,
    );
    evoCheck(
      JSON.stringify(evoChildren.rounds[1]?.rows) === JSON.stringify([["TD-4", "Polish the empty states", "todo"]]),
      `round 1's rows read ${JSON.stringify(evoChildren.rounds[1]?.rows)}; the detached increment must keep the same identifier/title/status row`,
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    await page.click('[data-card][data-identifier="TD-1"] [data-card-title]');
    await page.waitForTimeout(400);
    const taskDrawer = await page.evaluate(() => {
      const painted = (el) => !!el && el.getClientRects().length > 0;
      const drawer = document.querySelector("[data-detail-drawer]");
      return {
        sectionShown: painted(drawer?.querySelector("[data-detail-evolution]")),
        kindShown: painted(drawer?.querySelector("[data-detail-kind]")),
        kindText: drawer?.querySelector("[data-detail-kind-label]")?.textContent.trim() ?? null,
        assigneeShown: painted(drawer?.querySelector("[data-detail-assignee][data-detail-assignee-row]")),
        progressSection: drawer?.querySelectorAll("[data-detail-progress]").length ?? 0,
      };
    });
    evoCheck(taskDrawer.sectionShown === false, "an ordinary card must not paint the evolution section");
    evoCheck(taskDrawer.kindShown === true, "a task card must paint its kind badge");
    evoCheck(["Task", "任务"].includes(taskDrawer.kindText), `a task card's kind badge reads ${JSON.stringify(taskDrawer.kindText)}, expected Task`);
    evoCheck(taskDrawer.assigneeShown === true, "an ordinary card must keep its Assignee row");
    evoCheck(taskDrawer.progressSection === 0, "a childless card drew a Progress section; the ratio needs children to state");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    /* TP-0443 — the drawer's Assignee platform badge reads the card's **own**
     * assignment snapshot (`assignee.kind`), exactly as the board's card badge
     * does (TP-0440's `cardBadgeOf`), and never the assignee's name or the
     * roster. The fixture's generic card (TD-8, `kind = "agent"`) is the live
     * board's 96% case: the roster records the same handle as the category, so
     * the retired `platformOf(name)` fallback resolved nothing and the badge
     * rendered an empty pill. It now states the generic marker `agent` with no
     * `data-agent-platform`; a platform snapshot (TD-15, `claude`) states its
     * platform inside the design's closed domain; a person's badge is not
     * rendered at all. */
    const drawerBadgeFailures = [];
    const drawerBadgeCheck = (ok, detail) => { if (!ok) drawerBadgeFailures.push(detail); };
    const readDrawerAssigneeBadge = async (identifier) => {
      await page.click(`[data-card][data-identifier="${identifier}"] [data-card-title]`);
      await page.waitForTimeout(400);
      const reading = await page.evaluate(() => {
        const badge = document.querySelector("[data-detail-drawer] [data-detail-assignee-platform]");
        return {
          present: badge !== null,
          text: badge?.textContent?.trim() ?? null,
          platform: badge?.getAttribute("data-agent-platform") ?? null,
        };
      });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
      return reading;
    };
    const platformSnapshot = await readDrawerAssigneeBadge("TD-15");
    drawerBadgeCheck(platformSnapshot.present, "the platform-snapshot card (TD-15) renders no [data-detail-assignee-platform]");
    drawerBadgeCheck(
      platformSnapshot.text === "claude" && platformSnapshot.platform === "claude",
      `TD-15's drawer badge reads ${JSON.stringify(platformSnapshot)}, expected "claude" with data-agent-platform="claude"`,
    );
    drawerBadgeCheck(
      platformSnapshot.platform !== null && DOMAINS.PLATFORM.includes(platformSnapshot.platform),
      `TD-15's data-agent-platform ${JSON.stringify(platformSnapshot.platform)} is outside the design domain`,
    );
    const genericSnapshot = await readDrawerAssigneeBadge("TD-8");
    drawerBadgeCheck(genericSnapshot.present, "the generic-agent card (TD-8) renders no [data-detail-assignee-platform]");
    drawerBadgeCheck(
      typeof genericSnapshot.text === "string" && genericSnapshot.text.length > 0,
      "TD-8's drawer badge text is empty; the generic `agent` snapshot must state the marker",
    );
    drawerBadgeCheck(
      genericSnapshot.text === "agent",
      `TD-8's drawer badge reads ${JSON.stringify(genericSnapshot.text)}, expected the generic marker "agent"`,
    );
    drawerBadgeCheck(
      genericSnapshot.platform === null,
      `TD-8's generic badge carries data-agent-platform ${JSON.stringify(genericSnapshot.platform)}; the closed domain has no generic value`,
    );
    const humanSnapshot = await readDrawerAssigneeBadge("PROJ-0007");
    drawerBadgeCheck(
      humanSnapshot.present === false,
      `the human card's drawer badge reads ${JSON.stringify(humanSnapshot)}, expected no [data-detail-assignee-platform]`,
    );
    // TP-0844 — claimed card TD-5 shows editable Assignee (`codex`) alongside read-only Claimed by (`antigravity`);
    // unclaimed card TD-15 omits Claimed by; Activity tab renders `.td-actor-badge` on comments & activity rows.
    const readDrawerClaimedAndActivity = async (identifier) => {
      await page.click(`[data-card][data-identifier="${identifier}"] [data-card-title]`);
      await page.waitForTimeout(400);
      const reading = await page.evaluate(async () => {
        const drawer = document.querySelector("[data-detail-drawer]");
        const claimed = drawer?.querySelector("[data-detail-claimed]");
        const claimedBadge = claimed?.querySelector("[data-detail-claimed-platform]");
        const assigneeBadge = drawer?.querySelector("[data-detail-assignee-platform]");
        drawer?.querySelector('[data-detail-tab="activity"]')?.click();
        await new Promise((resolve) => setTimeout(resolve, 120));
        const comments = [...(drawer?.querySelectorAll("[data-detail-comments] .td-comment") ?? [])];
        const activities = [...(drawer?.querySelectorAll("[data-detail-activity] [data-activity-row]") ?? [])];
        return {
          assigneePlatform: assigneeBadge?.getAttribute("data-agent-platform") ?? null,
          claimedPresent: claimed !== null,
          claimedName: claimed?.querySelector("[data-detail-claimed-label]")?.textContent?.trim() ?? null,
          claimedPlatform: claimedBadge?.getAttribute("data-agent-platform") ?? null,
          claimedBadgeText: claimedBadge?.textContent?.trim() ?? null,
          commentsCount: comments.length,
          commentsWithBadge: comments.filter((c) => c.querySelector(".td-comment-meta .td-actor-badge") !== null).length,
          activitiesCount: activities.length,
          activitiesWithBadge: activities.filter((a) => a.querySelector(".td-actor-badge") !== null).length,
        };
      });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
      return reading;
    };
    const claimedDrawer = await readDrawerClaimedAndActivity("TD-5");
    drawerBadgeCheck(
      claimedDrawer.assigneePlatform === "codex" &&
        claimedDrawer.claimedPresent === true &&
        claimedDrawer.claimedName === "jobs" &&
        claimedDrawer.claimedPlatform === "antigravity" &&
        claimedDrawer.claimedBadgeText === "antigravity",
      `TP-0844: TD-5 drawer Claimed by reads ${JSON.stringify(claimedDrawer)}, expected assignee=codex & claimed=jobs/antigravity`,
    );
    const unclaimedDrawer = await readDrawerClaimedAndActivity("TD-1");
    drawerBadgeCheck(
      unclaimedDrawer.claimedPresent === false &&
        unclaimedDrawer.commentsCount > 0 &&
        unclaimedDrawer.commentsWithBadge === unclaimedDrawer.commentsCount &&
        unclaimedDrawer.activitiesCount > 0 &&
        unclaimedDrawer.activitiesWithBadge === unclaimedDrawer.activitiesCount,
      `TP-0844: TD-1 drawer Claimed by / Activity tab badges read ${JSON.stringify(unclaimedDrawer)}`,
    );

    // --- R12 · the filters bar's one line, and the board's equal-height chain ---
    //
    // `design/fidelity-r12-supplement.md` §5.4 hands this leg the assertions the
    // other three cannot state. The A leg (the manifest) has the six-word
    // vocabulary and no visibility, row-count or geometry predicate, the B leg
    // reads one element's computed style at a time, and the C leg only lights
    // differences up — so "how many rows", "is this control drawn", "are these
    // four boxes the same height", "does the count end on the bar's content
    // edge", "did the row move with the viewport" and every board-side geometry
    // (B2/B3/B4/B8/B9/B10) are decided here or nowhere. Ruling R-6a is the
    // reason the split is drawn this way rather than by subject.
    //
    // Every check names its contract id, so the mapping from §5 to this section
    // is one line per assertion. `ALL_TIERS` is the contract's own five at 900,
    // extended with the §5.0 target viewport `ELON_WIDE` (1512×950) so the
    // "≥1512×950" relation is a routine machine check rather than a hand
    // measurement (U-4 / D-7); B4 adds the 1512×700 adapt tier.
    const r12Failures = [];
    const r12Check = (ok, message) => { if (!ok) r12Failures.push(message); };

    /** One tier's raw readings. Judgements stay in Node so each one can speak. */
    const measureR12 = () => page.evaluate(() => {
      const r2 = (n) => Math.round(n * 100) / 100;
      const painted = (el) => !!el && el.getClientRects().length > 0;
      const box = (el) => (el ? el.getBoundingClientRect() : null);
      const round = (rect) => (rect ? { left: r2(rect.left), right: r2(rect.right), top: r2(rect.top), height: r2(rect.height) } : null);

      /** The bar's **closed set** (contract §2.1 / A1 / A10). */
      const FAMILY = [
        "[data-filter-assignee]",
        "[data-filter-priority]",
        "[data-filter-status]",
        // TP-0234 — the bar's fifth field, Kind.
        "[data-filter-kind]",
        "[data-filter-label]",
        // TP-0823 — stalled quick-filter & abnormal count entry.
        "[data-filter-stall]",
        "[data-filter-clear]",
        "[data-filter-count]",
      ];
      /**
       * What counts as a *control* for the closed-set check (A1/A10).
       *
       * Not "every painted child of the bar", and not "every painted element in
       * it": a filter control is not always one element. The label filter is a
       * `<details>` carrying its own `<summary>` trigger *and* a menu of option
       * buttons — all of them controls, none of them a new filter — so a naive
       * count reads five extra families into any bar that has a dropdown. A
       * control is a form/interactive element, and it is inside the closed set
       * when it wears a family hook itself **or** sits inside one; a fifth
       * control, anywhere in the bar, has no family ancestor and is reported.
       */
      const CONTROL = "select, button, input, textarea, a, details, summary, "
        + '[role="button"], [role="listbox"], [role="combobox"], [role="menu"], [role="switch"]';

      const bar = document.querySelector("[data-filters]");
      const withinBar = (el) => el.closest("[data-filters]") === bar;
      const out = { docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
      if (bar) {
        const bcs = getComputedStyle(bar);
        const barRect = bar.getBoundingClientRect();
        // "Visible child" = painted **and** not `.td-sr` (contract §1.2 rule 6):
        // the visually-hidden label is a 1×1 clipped box whose getClientRects()
        // is *not* empty, so a pure painted-count would read it as a control.
        const kids = [...bar.children].filter((el) => painted(el) && !el.classList.contains("td-sr"));
        // Row count = the distinct **line centres** of the controls, not their
        // `top`s (contract §1.2 rule 7): under `align-items: center` one line's
        // controls share a centre while their tops differ by the height gap
        // (32px select vs 28px `btn-sm`).
        const centers = kids
          .map((el) => { const r = el.getBoundingClientRect(); return r2(r.top + r.height / 2); })
          .sort((a, b) => a - b);
        const rows = centers.filter((c, i) => i === 0 || c - centers[i - 1] > 1).length;
        // The family's control boxes, in **document** order (the gap check is
        // between neighbours, so the order has to be the document's, not the
        // list's). A `<details>` control is measured at its `<summary>`.
        const familyBoxes = FAMILY
          .flatMap((sel) => [...bar.querySelectorAll(sel)])
          .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
          .map((el) => {
            const control = el.tagName === "DETAILS" ? (el.querySelector("summary") ?? el) : el;
            const hook = FAMILY.find((sel) => el.matches(sel));
            return { hook, painted: painted(el), rect: round(box(control)) };
          });
        // Adjacent same-line box gaps (contract §2.2 间距). The pair that *ends*
        // at the count is deliberately skipped: its left margin is `auto` by
        // contract §2.1, which is A7's business and not an 8px rhythm.
        const gaps = [];
        for (let i = 1; i < familyBoxes.length; i++) {
          const a = familyBoxes[i - 1];
          const b = familyBoxes[i];
          if (!a.painted || !b.painted || !a.rect || !b.rect) continue;
          const sameLine = Math.abs((a.rect.top + a.rect.height / 2) - (b.rect.top + b.rect.height / 2)) <= 1;
          gaps.push({ pair: `${a.hook} -> ${b.hook}`, gap: r2(b.rect.left - a.rect.right), sameLine, endsAtCount: b.hook === "[data-filter-count]" });
        }
        const count = bar.querySelector("[data-filter-count]");
        out.filters = {
          flexWrap: bcs.flexWrap,
          flexDirection: bcs.flexDirection,
          alignItems: bcs.alignItems,
          gap: bcs.gap,
          overflowX: bcs.overflowX,
          overflowY: bcs.overflowY,
          minWidth: bcs.minWidth,
          padding: [bcs.paddingTop, bcs.paddingRight, bcs.paddingBottom, bcs.paddingLeft],
          scrollWidth: bar.scrollWidth,
          clientWidth: bar.clientWidth,
          scrolls: bar.scrollWidth > bar.clientWidth,
          rows,
          centers,
          gaps,
          // The count's geometric right-edge pin (§1.2 rule 5 — `margin-left:
          // auto` reads back as a *used* px value, so only the geometry judges).
          contentRight: r2(barRect.right - parseFloat(bcs.paddingRight)),
          countRight: count ? r2(count.getBoundingClientRect().right) : null,
          countPainted: painted(count),
          clearPainted: painted(bar.querySelector("[data-filter-clear]")),
          // A5 — the field family's heights (status is in the roster but may be
          // absent until E1-2 lands, so the *present* members are compared).
          familyHeights: ["[data-filter-assignee]", "[data-filter-priority]", "[data-filter-status] > summary", "[data-filter-label] > summary"]
            .map((sel) => bar.querySelector(sel))
            .filter(Boolean)
            .map((el) => r2(el.getBoundingClientRect().height)),
          // A1/A10 — the closed set: a painted control inside the bar that is
          // neither a family member nor inside one.
          strays: [...bar.querySelectorAll(CONTROL)].filter(
            (el) => withinBar(el) && painted(el) && !FAMILY.some((sel) => el.matches(sel)) && !FAMILY.some((sel) => el.closest(sel)),
          ).map((el) => `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(/\s+/)[0]}` : ""}`),
        };
      }

      const board = document.querySelector("[data-board]");
      if (board) {
        const bcs = getComputedStyle(board);
        const boardRect = board.getBoundingClientRect();
        // The board's **content box** height: what an `align-items: stretch` line
        // hands its items (flex stretch resolves against the content box, so the
        // board's own 4px bottom padding is *not* part of the columns' height).
        const contentH = r2(boardRect.height - parseFloat(bcs.paddingTop) - parseFloat(bcs.paddingBottom));
        const cols = [...board.querySelectorAll("[data-column]")];
        const parts = cols.map((col) => {
          const body = col.querySelector("[data-column-body]");
          const header = col.querySelector("[data-column-header]");
          const progress = col.querySelector("[data-column-progress]");
          const h = (el) => (el ? el.getBoundingClientRect().height : 0);
          return {
            height: r2(col.getBoundingClientRect().height),
            bodyHeight: r2(h(body)),
            // B8's natural content height: header + progress + the body's own
            // scroll extent. Every column's box height must exceed it — that is
            // what says the equal heights came from stretching and not from
            // "every column collapsed to its own content".
            natural: r2(h(header) + h(progress) + (body ? body.scrollHeight : 0)),
            cards: [...col.querySelectorAll("[data-card]")].filter(painted).length,
            // B9 counts the column's *own* vertical scrollers: exactly one, and
            // it must be the body.
            scrollers: [...col.querySelectorAll("*")].filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY)).length,
            overflowY: getComputedStyle(col).overflowY,
            bodyOverflowY: body ? getComputedStyle(body).overflowY : null,
          };
        });
        out.board = {
          alignItems: bcs.alignItems,
          contentH,
          columns: parts,
          heights: parts.map((p) => p.height),
          spread: r2(Math.max(...parts.map((p) => p.height)) - Math.min(...parts.map((p) => p.height))),
          offContent: r2(Math.max(...parts.map((p) => Math.abs(p.height - contentH)))),
        };
      }
      return out;
    });

    /**
     * The contract's `ALL_TIERS` (all five, each at 900) **plus** the §5.0 target
     * viewport `ELON_WIDE` (1512×950) — every tier carries its own height, so the
     * 950 stop is judged by the same relational assertions (§3.2) as the 900 ones.
     * `WIDE_TIERS` (no bar overflow ⇒ A7 applies) is still the three widths with
     * free room for the count's `margin-left: auto`; the 1512×950 tier is wide, so
     * it is covered too.
     */
    const R12_TIERS = [
      { width: 1512, height: 900 },
      { width: 1240, height: 900 },
      { width: 980, height: 900 },
      { width: 760, height: 900 },
      { width: 430, height: 900 },
      { width: 1512, height: 950 },
    ];
    const R12_WIDE = [1512, 1240, 980];
    const r12Heights = {};
    /** Each tier's own readings, keyed `WxH`, kept as the ② evidence trail. */
    const r12Tiers = {};
    for (const { width, height } of R12_TIERS) {
      const tier = `${width}x${height}`;
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(140);
      const m = await measureR12();
      const f = m.filters;
      const b = m.board;

      // A2 / A9 — the bar is one flex line, at every tier including 430. The
      // prototype wraps at 430; that wrap is the defect Terry reported and the
      // one direction this round overrides (Elon ②, R-2).
      r12Check(f.rows === 1, `A2/A9 @${tier}: the filters bar draws ${f.rows} rows, expected 1 (centres ${f.centers.join(", ")})`);
      // A3 — the direction the wrap rule reads (the values are also declared as
      // computed rules; this is the same three read in the round's own pass).
      r12Check(f.flexWrap === "nowrap" && f.flexDirection === "row" && f.alignItems === "center", `A3 @${tier}: the bar is ${f.flexWrap}/${f.flexDirection}/${f.alignItems}`);
      // A4 — the overflow policy is in place…
      r12Check(["auto", "scroll"].includes(f.overflowX) && f.minWidth === "0px", `A4 @${tier}: the bar's overflow policy is ${f.overflowX}/${f.minWidth}`);
      // …and at 430 it is actually doing something: the row has slack to scroll
      // *inside the bar*, while the document still has none (A8/B7 — the two
      // inequalities are the pair that rules out alternative (d)).
      if (width === 430) {
        r12Check(f.scrolls, `A4 @${tier}: the bar has no scrollable slack (scrollWidth ${f.scrollWidth} = clientWidth ${f.clientWidth})`);
      }
      r12Check(m.docOverflow <= 0, `A8/B7 @${tier}: the document overflows horizontally by ${m.docOverflow}px`);
      // A5 — one height across the field family. The absolute is per side (the
      // prototype's 30px, this build's 32px on the 4px grid, R9 ②); the relation
      // is what ports, and it is measured over the members that are present.
      r12Check(new Set(f.familyHeights).size === 1, `A5 @${tier}: the field family is ${JSON.stringify(f.familyHeights)}, not one height`);
      // A6 — the 8px rhythm and the bar's own zero padding.
      r12Check(f.gap === "8px", `A6 @${tier}: the bar's gap is ${f.gap}`);
      r12Check(f.padding.every((p) => p === "0px"), `A6 @${tier}: the bar's padding is ${f.padding.join("/")}`);
      for (const g of f.gaps) {
        if (g.endsAtCount || !g.sameLine) continue;
        r12Check(Math.abs(g.gap - 8) <= 0.5, `A6 @${tier}: the gap ${g.pair} is ${g.gap}px, expected 8px`);
      }
      // A7 — the count ends on the bar's **content** edge, in the tiers where the
      // row still has free space for `margin-left: auto` to resolve into (the
      // contract's U-5: below that, `auto` is 0 and the count follows Clear).
      if (R12_WIDE.includes(width)) {
        r12Check(f.countRight !== null && Math.abs(f.contentRight - f.countRight) <= 1, `A7 @${tier}: the count ends ${f.countRight === null ? "nowhere" : Math.round((f.contentRight - f.countRight) * 100) / 100}px from the bar's content edge`);
      }
      // A11 — a narrow tier may not buy its single line by hiding controls.
      if (width === 430) {
        r12Check(f.countPainted && f.clearPainted, `A11 @${tier}: count/clear painted = ${f.countPainted}/${f.clearPainted}`);
      }
      // A1/A10 — nothing outside the closed set is drawn in the bar.
      r12Check(f.strays.length === 0, `A1/A10 @${tier}: the bar draws controls outside the closed set — ${f.strays.join(", ")}`);

      // B1 — the explicit cross-axis alignment. `items-start` here is exactly the
      // defect the round names: columns then take their own content height.
      r12Check(b.alignItems === "stretch", `B1 @${tier}: [data-board] aligns its columns with ${b.alignItems}`);
      // B6 — the count is constant at seven columns, at every tier. The equal
      // heights above are only meaningful over *these* seven boxes, so the count
      // is asserted here beside them (the A leg owns the `data-status` order).
      r12Check(b.columns.length === 7, `B6 @${tier}: the board draws ${b.columns.length} columns, expected 7`);
      // B2/B3 — seven equal heights, each equal to the board's **content** box.
      r12Check(b.spread <= 1, `B2 @${tier}: the column heights spread ${b.spread}px (${b.heights.join(", ")})`);
      r12Check(b.offContent <= 1, `B3 @${tier}: the tallest column differs from the board's ${b.contentH}px content box by ${b.offContent}px`);
      // B5/B9 — the column is not its own scroller; the body is, and it is the
      // only one inside the column.
      r12Check(b.columns.every((c) => c.overflowY !== "auto" && c.overflowY !== "scroll"), `B5 @${tier}: a column is its own vertical scroller — ${b.columns.map((c) => c.overflowY).join(", ")}`);
      r12Check(b.columns.every((c) => c.bodyOverflowY === "auto"), `B5 @${tier}: the column bodies scroll as ${b.columns.map((c) => c.bodyOverflowY).join(", ")}`);
      r12Check(b.columns.every((c) => c.scrollers === 1), `B9 @${tier}: vertical scrollers per column = ${b.columns.map((c) => c.scrollers).join(", ")}`);
      // B8 — reverse: the equal heights are not "every column collapsed to its
      // content". At least the shortest column's box must exceed the tallest
      // natural content height.
      const shortest = Math.min(...b.heights);
      const tallestNatural = Math.max(...b.columns.map((c) => c.natural));
      r12Check(shortest > tallestNatural, `B8 @${tier}: the shortest column (${shortest}px) is not taller than the tallest natural content (${tallestNatural}px)`);
      // B10 — reverse: the column body has height and the cards are drawn.
      r12Check(b.columns.every((c) => c.bodyHeight > 0), `B10 @${tier}: a column body has height ${b.columns.map((c) => c.bodyHeight).join(", ")}`);
      r12Check(b.columns.every((c) => c.cards >= 1), `B10 @${tier}: a column shows ${b.columns.map((c) => c.cards).join(", ")} cards`);

      // B4's baseline is the **1512×900** tier only — the 950 stop must not
      // overwrite it, or the adapt delta would compare 950 against 700.
      if (width === 1512 && height === 900) r12Heights[width] = b.heights[0];
      r12Tiers[tier] = { rows: f.rows, columns: b.columns.length, contentH: b.contentH, heights: b.heights, spread: b.spread, offContent: b.offContent, docOverflow: m.docOverflow };
    }

    // B4 — the equal-height chain follows the **viewport**, pixel for pixel: the
    // chain states `flex: 1 1 auto` and never a height, so 200px of viewport is
    // 200px of column. A written-in px passes B2/B3 and fails here.
    await page.setViewportSize({ width: 1512, height: 700 });
    await page.waitForTimeout(180);
    const adapt = await measureR12();
    r12Check(adapt.board.spread <= 1 && adapt.board.offContent <= 1, `B4 @1512x700: the columns spread ${adapt.board.spread}px and differ from the board by ${adapt.board.offContent}px`);
    const moved = r12Heights[1512] - adapt.board.heights[0];
    r12Check(Math.abs(moved - 200) <= 1, `B4 @1512x900→700: the column height moved ${Math.round(moved * 100) / 100}px when the viewport height moved 200px`);

    /**
     * B04 / R12 — the bar is a flex item in `main`'s column, not an overlay, and
     * a view can outgrow the viewport beneath it (the list's rows are a block;
     * the board's chain adapts). A short viewport forces that condition in both
     * views. The bar's height is the control row's — 32px — and its own box must
     * not scroll vertically; a shrunken bar clips its controls inside
     * `overflow-x: auto`, which is the defect Terry reported.
     */
    const readBarBox = () =>
      page.evaluate(() => {
        const bar = document.querySelector("[data-filters]");
        const trigger = document.querySelector(".td-label-trigger");
        const r = bar.getBoundingClientRect();
        return {
          height: r.height,
          clientHeight: bar.clientHeight,
          scrollHeight: bar.scrollHeight,
          triggerHeight: trigger ? trigger.getBoundingClientRect().height : null,
        };
      });
    const barClipped = (b) => Math.abs(b.height - 32) > 0.5 || b.scrollHeight > b.clientHeight + 1;
    const barMessage = (b, where) =>
      `B04 @1512x420 ${where}: the bar is ${Math.round(b.height * 100) / 100}px tall over a ${b.triggerHeight}px control row (client ${b.clientHeight}, scroll ${b.scrollHeight}) — it absorbed the view's overflow`;
    await page.click('[data-view="board"]');
    await page.setViewportSize({ width: 1512, height: 420 });
    await page.waitForTimeout(150);
    const barAtBoard = await readBarBox();
    r12Check(!barClipped(barAtBoard), barMessage(barAtBoard, "board"));
    await page.click('[data-view="list"]');
    await waitForListSettled();
    await page.waitForTimeout(120);
    const barAtList = await readBarBox();
    r12Check(!barClipped(barAtList), barMessage(barAtList, "list"));

    /**
     * B08 — the list is a direct child of `main`, exactly like the filter bar:
     * the design gives `.td-list` no padding of its own (`.td-main` carries the
     * content inset), so the list group starts on the bar's left edge. The
     * implementation had wrapped the list in `p-3`, which inset the table 12px
     * against every row above it (Terry's report).
     */
    const listEdges = await page.evaluate(() => {
      const bar = document.querySelector("[data-filters]").getBoundingClientRect();
      const group = document.querySelector("[data-list-rows]")?.closest(".td-list-group")?.getBoundingClientRect();
      return { barLeft: bar.left, groupLeft: group?.left ?? null };
    });
    r12Check(
      listEdges.groupLeft !== null && Math.abs(listEdges.groupLeft - listEdges.barLeft) <= 1,
      `B08 @1512x420 list: the list starts at ${listEdges.groupLeft}px, the bar at ${listEdges.barLeft}px — the table is not on the bar's left edge`,
    );
    await page.click('[data-view="board"]');
    await page.setViewportSize({ width: 1512, height: 950 });
    await page.waitForTimeout(150);

    // --- five viewports, none may overflow horizontally -----------------------
    const viewports = [];
    for (const width of [1512, 1240, 980, 760, 500, 430]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(120);
      const overflow = await page.evaluate(() => {
        const de = document.documentElement;
        return { width: de.clientWidth, scrollWidth: de.scrollWidth, ok: de.scrollWidth <= de.clientWidth + 1 };
      });
      viewports.push({ width, ...overflow });
    }

    const interactions = {
      drawerOpened: drawerOpen.state === "open" && drawerOpen.title !== "",
      drawerClosed: drawerClosed === "closed",
      agentSessionHook: drawerOpen.agentSessionHook,
      moveMenuOpened: moveMenu.open && moveMenu.rows === moveMenu.expected,
      moveMenuLocked: moveMenu.locked === true && moveMenu.lockedMenu === false,
      // TP-0125 — the two claim-cycle menus, in their exact offered order.
      moveMenuProgress: moveMenu.inProgressTargets.join(",") === "canceled,todo,backlog",
      moveMenuReview: moveMenu.inReviewTargets.join(",") === "done,in_progress,canceled",
      // TP-0127 — a blocked card's menu in its exact offered order.
      moveMenuBlocked: moveMenu.blockedTargets.join(",") === "todo,backlog,canceled",
      statusMenuFiltered:
        statusOptions.length === 7 &&
        statusOptions.filter((option) => !option.disabled).map((option) => option.value).join(",") === "todo,canceled",
      themeCycleReturns: themeStart === themeEnd,
      themeRun,
      langZh: langAfterZh === "zh",
      langEn: langAfterEn === "en",
      // TP-0339 — the epic's progress line re-words with the language.
      epicLineZh: epicLineZh === "2 个子任务 · 0 个已完成",
      epicLineEn: epicLineEn === "2 subtasks · 0 done",
    };

    /* ---- R11 ①/② · R13 — the status filter, the roster press and the assignee
       constraint ---------------------------------------------------------------
       The design contracts' machine checks, ported to the shipped app: R11 §5
       (the status control's domain/order/OR-and-AND semantics) and R13 §10.3
       (the named assignee, the width-neutral capsule, the roster press that only
       narrows). Every assertion is a **data hook + attribute** or a computed
       value — never a class name (R11 §5 C′9, R13 §5.4).

       Two families of the contracts' rows are deliberately not asserted:
       the JS-off rows (R11 A4.x / A8 / C-12) — a Vue SPA has no SSR, the written
       deviation the block contract already records (C06) — and R11's C-6 ("the
       press writes the name into no filter"), which R13 replaced with the
       opposite: the press narrows the assignee. R13 修订（seg3 · 决定甲）then
       narrowed *that* again: the press writes the assignee and **nothing else**
       — no view switch, no status write, no toggle-off — and the bar's `x` is
       withdrawn, leaving the control's own `Assignee: All` row as the removal
       path (design/fidelity-r13.md §10.1/§10.3 C1–C4). */
    const r11Failures = [];
    const r11Check = (ok, message) => { if (!ok) r11Failures.push(message); };

    await page.setViewportSize({ width: 1512, height: 950 });
    await page.waitForTimeout(120);
    await page.click('[data-nav-item="board"]');
    if (await page.evaluate(() => document.querySelector("[data-filters]")?.hasAttribute("hidden") === true)) {
      await page.click("[data-filter-toggle]");
      await page.waitForTimeout(120);
    }

    const readR11 = () => page.evaluate(() => {
      const painted = (el) => !!el && el.getClientRects().length > 0;
      const attr = (el, name) => (el ? el.getAttribute(name) : null);
      const items = [...document.querySelectorAll("[data-assignee-item]")];
      const bar = document.querySelector("[data-filters]");
      const childHook = (el) => {
        for (const hook of ["data-filter-assignee", "data-filter-priority",
          "data-filter-status", "data-filter-kind", "data-filter-label",
          "data-filter-stall", "data-filter-clear", "data-filter-count"]) {
          if (el.hasAttribute(hook)) return hook;
        }
        return el.tagName.toLowerCase();
      };
      const statusRaw = attr(document.querySelector("[data-filter-status]"), "data-filter-status-value") ?? "all";
      // The board's own cards, not the document's: the waiting view renders the
      // same `<Card>` for the awaiting task, so `[data-card]` alone counts it
      // twice (M1's overlay is one card in two surfaces).
      const boardCards = [...document.querySelectorAll("[data-board] [data-card]")];
      const statusSet = statusRaw === "all" ? [] : statusRaw.split(",");
      // R15 ② — the assignee control is a `<details>` now, so its value rides the
      // control's own attribute rather than a form value (a `<details>` has none).
      const name = attr(document.querySelector("[data-filter-assignee]"), "data-filter-assignee-value") || "all";
      const ASSIGNEE_STATIC = ["all", "me", "human", "agent"];
      const assigneeRows = [...document.querySelectorAll("[data-filter-assignee] [data-assignee-filter-option]")]
        .map((el) => attr(el, "data-assignee-filter-option"));
      const priorityRows = [...document.querySelectorAll("[data-filter-priority] [data-filter-priority-option]")];
      // The assignee half alone — the roster press writes only this condition
      // (R13 修订 §10.1 row 1), so the card set it produces is stated without
      // the status conjunct the retired four-step route used to add.
      const assigneeMatches = (el) => {
        const cardName = attr(el, "data-assignee") ?? "";
        const kind = attr(el, "data-assignee-kind");
        if (name === "all") return true;
        if (name === "me") return cardName === "Terry";
        if (name === "human" || name === "agent") return kind === name;
        return cardName === name;
      };
      const cardMatches = (el) => {
        const okStatus = statusSet.length === 0 ? true : statusSet.includes(attr(el, "data-status"));
        return assigneeMatches(el) && okStatus;
      };
      return {
        statusCount: document.querySelectorAll("[data-filter-status]").length,
        statusValue: statusRaw,
        statusText: document.querySelector("[data-filter-status-text]")?.textContent.trim() ?? null,
        optionValues: [...document.querySelectorAll("[data-filter-status-option]")].map((el) => attr(el, "data-status-value")),
        pressedOptions: [...document.querySelectorAll("[data-filter-status-option]")]
          .filter((el) => attr(el, "aria-pressed") === "true").map((el) => attr(el, "data-status-value")),
        optionDots: document.querySelectorAll("[data-filter-status-option][data-status] .td-status-dot").length,
        columnStatuses: [...new Set([...document.querySelectorAll("[data-column][data-status]")].map((el) => attr(el, "data-status")))].sort(),
        cardStatuses: [...new Set(boardCards.map((el) => attr(el, "data-status")))].sort(),
        visibleCardStatuses: boardCards.filter(painted).map((el) => attr(el, "data-status")),
        statusDismiss: !!document.querySelector("[data-filter-status][data-dismiss-on-outside]"),
        dismissCount: document.querySelectorAll("[data-dismiss-on-outside]").length,
        barOrder: bar ? [...bar.children].filter((el) => painted(el) && !el.classList.contains("td-sr")).map(childHook) : [],
        itemNames: items.map((el) => attr(el, "data-assignee-item")),
        // TP-0074 — one agent per row: every row carries exactly one text host,
        // one item and one name button. `rowHookCounts` is the per-row proof.
        rosterRows: document.querySelectorAll("[data-agent-row]").length,
        rowHookCounts: [...document.querySelectorAll("[data-agent-row]")].map((row) =>
          [row.querySelectorAll("[data-agent-text]").length, row.querySelectorAll("[data-assignee-item]").length, row.querySelectorAll("[data-agent-assignee]").length].join(":"),
        ),
        // TP-0074 — the two search panels.
        assigneeSearchCount: document.querySelectorAll("[data-filter-assignee-search]").length,
        labelSearchCount: document.querySelectorAll("[data-filter-label-search]").length,
        assigneeSearchValue: document.querySelector("[data-filter-assignee-search]")?.value ?? null,
        labelSearchValue: document.querySelector("[data-filter-label-search]")?.value ?? null,
        labelValue: attr(document.querySelector("[data-filter-label]"), "data-filter-label-value") ?? "all",
        labelText: document.querySelector("[data-filter-label-summary]")?.textContent.trim() ?? null,
        labelOpen: document.querySelector("[data-filter-label]")?.hasAttribute("open") ?? false,
        assigneeOptionTexts: [...document.querySelectorAll("[data-assignee-filter-option]")].reduce((out, el) => {
          out[attr(el, "data-assignee-filter-option")] = el.textContent.trim();
          return out;
        }, {}),
        labelRows: [...document.querySelectorAll("[data-filter-label-option]")].map((el) => attr(el, "data-label-value")),
        labelOptionTexts: [...document.querySelectorAll("[data-filter-label-option]")].reduce((out, el) => {
          out[attr(el, "data-label-value")] = el.textContent.trim();
          return out;
        }, {}),
        assigneeActiveRows: [...document.querySelectorAll('[data-assignee-filter-option][data-filter-active="true"]')].map((el) => attr(el, "data-assignee-filter-option")),
        labelActiveRows: [...document.querySelectorAll('[data-filter-label-option][data-filter-active="true"]')].map((el) => attr(el, "data-label-value")),
        newLabelRows: document.querySelectorAll("[data-filter-label] [data-combo-new]").length,
        nameButtonTags: [...new Set([...document.querySelectorAll("[data-agent-assignee]")].map((el) => el.tagName))],
        buttonsPerItem: items.map((el) => el.querySelectorAll("[data-agent-assignee]").length),
        clearsPerItem: items.map((el) => el.querySelectorAll("[data-assignee-clear]").length),
        activeItems: items.filter((el) => attr(el, "data-assignee-active") === "true").map((el) => attr(el, "data-assignee-item")),
        pressedNames: [...document.querySelectorAll("[data-agent-assignee]")]
          .filter((el) => attr(el, "aria-pressed") === "true").map((el) => attr(el, "data-assignee")),
        // R13 修订 §10.1 row 4 — the `x` is gone document-wide, so this single
        // probe is the whole of its check (count 0 at rest, while a name is in
        // force, and after every click path).
        clearCount: document.querySelectorAll("[data-assignee-clear]").length,
        assigneeValue: name,
        // R15 ② — every assignee row carries `[data-assignee-filter-option]` with
        // **its own value** now (the four static ones included; the `<option>`s
        // and their bare selects are gone), so the given name is whatever the
        // four static values are not.
        assigneeRows,
        staticOptions: assigneeRows.filter((value) => ASSIGNEE_STATIC.includes(value)).length,
        namedOptionValues: assigneeRows.filter((value) => !ASSIGNEE_STATIC.includes(value)),
        assigneeText: document.querySelector("[data-filter-assignee-text]")?.textContent.trim() ?? null,
        assigneeSummaryTag: document.querySelector("[data-filter-assignee-summary]")?.tagName ?? null,
        assigneeDismiss: !!document.querySelector("[data-filter-assignee][data-dismiss-on-outside]"),
        assigneeOpen: document.querySelector("[data-filter-assignee]")?.hasAttribute("open") ?? false,
        currentAssigneeRows: [...document.querySelectorAll('[data-assignee-filter-option][aria-current="true"]')]
          .map((el) => attr(el, "data-assignee-filter-option")),
        priorityValue: attr(document.querySelector("[data-filter-priority]"), "data-filter-priority-value") || "all",
        priorityText: document.querySelector("[data-filter-priority-text]")?.textContent.trim() ?? null,
        priorityDismiss: !!document.querySelector("[data-filter-priority][data-dismiss-on-outside]"),
        priorityOpen: document.querySelector("[data-filter-priority]")?.hasAttribute("open") ?? false,
        priorityRowValues: priorityRows.map((el) => attr(el, "data-priority-value")),
        priorityDots: priorityRows.filter((el) => el.querySelector(".td-status-dot") !== null).length,
        priorityDotColors: priorityRows
          .filter((el) => el.querySelector(".td-status-dot") !== null)
          .map((el) => getComputedStyle(el.querySelector(".td-status-dot")).backgroundColor),
        currentPriorityRows: [...document.querySelectorAll('[data-filter-priority-option][aria-current="true"]')]
          .map((el) => attr(el, "data-priority-value")),
        selectCountInBar: bar.querySelectorAll("select").length,
        b22Options: document.querySelectorAll("[data-assignee-option]").length,
        b22InMenu: [...document.querySelectorAll("[data-assignee-option]")].filter((el) => el.closest("[data-assignee-menu]")).length,
        countText: document.querySelector("[data-filter-count]")?.textContent.trim() ?? null,
        toastChildren: document.querySelector("[data-toast-region]")?.children.length ?? 0,
        listState: attr(document.querySelector("[data-list]"), "data-list-state"),
        listRowCount: document.querySelectorAll("[data-list-rows] [data-list-row]").length,
        listRowStatuses: [...document.querySelectorAll("[data-list-rows] [data-list-status]")].map((el) => attr(el, "data-status")),
        viewCurrent: attr(document.querySelector('[data-nav-item][aria-current="page"]'), "data-nav-item"),
        listPressed: attr(document.querySelector('[data-view="list"]'), "aria-pressed"),
        // The second half of the view indicator (R13 §10.3 C1.2): which tab of
        // the topbar's `[data-view-toggle]` states itself pressed.
        viewPressed: attr(document.querySelector('[data-view-toggle] [data-view][aria-pressed="true"]'), "data-view"),
        boardHidden: document.querySelector("[data-board-view]")?.hasAttribute("hidden") ?? null,
        // The board's rendered card set, read off the same painted cards the
        // board draws — the re-filter the roster press must produce (§10.3 C1.4).
        visibleCardNames: boardCards.filter(painted).map((el) => attr(el, "data-assignee")),
        visibleCardIds: boardCards.filter(painted).map((el) => attr(el, "data-identifier")),
        expectedRows: boardCards.filter(cardMatches).length,
        expectedIds: boardCards.filter(cardMatches).map((el) => `${attr(el, "data-identifier")}/${attr(el, "data-assignee")}/${attr(el, "data-status")}`),
        expectedAssigneeRows: boardCards.filter(assigneeMatches).length,
        expectedAssigneeIds: boardCards.filter(assigneeMatches).map((el) => attr(el, "data-identifier")),
        listIds: [...document.querySelectorAll("[data-list-rows] [data-list-row]")].map((el) => attr(el.querySelector("[data-list-identifier]"), "title") ?? el.textContent.trim()),
        columns: document.querySelectorAll("[data-column]").length,
      };
    });

    /** The roster's geometry: width-neutrality, the capsule and the row heights. */
    const measureRoster = () => page.evaluate(() => {
      const round = (n) => Math.round(n * 100) / 100;
      const hosts = [...document.querySelectorAll("[data-agent-row] [data-agent-text]")];
      const active = document.querySelector('[data-assignee-item][data-assignee-active="true"]');
      const activeName = active?.querySelector("[data-agent-assignee]") ?? null;
      const host = active?.closest("[data-agent-row] [data-agent-text]") ?? null;
      const firstHost = hosts[0] ?? null;
      const firstItem = firstHost?.querySelector("[data-assignee-item]") ?? null;
      const cs = active ? getComputedStyle(active) : null;
      const nameCs = activeName ? getComputedStyle(activeName) : null;
      const hostCs = host ? getComputedStyle(host) : null;
      const railEl = document.querySelector("[data-sidebar]");
      return {
        rows: hosts.map((el) => ({ clip: el.scrollWidth - el.clientWidth, overflow: getComputedStyle(el).overflowX })),
        // The rail's own box. `rows[].clip === 0` above is satisfied by a host
        // that simply *grew*, which is how the roster escaped the rail: the host
        // is a flex item with `overflow: visible`, so its `min-width: auto` floor
        // was its whole one-line run, and the run's right edge landed past the
        // 248px column's `overflow-x: auto` cut. The box the names must actually
        // fit in is this one (T-20261016-130046).
        rail: railEl
          ? { clip: railEl.scrollWidth - railEl.clientWidth, scrollWidth: railEl.scrollWidth, clientWidth: railEl.clientWidth }
          : null,
        rowHeights: [...document.querySelectorAll("[data-agent-row]")].map((el) => round(el.getBoundingClientRect().height)),
        activeCount: document.querySelectorAll('[data-assignee-item][data-assignee-active="true"]').length,
        capsule: cs ? {
          radius: cs.borderTopLeftRadius,
          paddingLeft: cs.paddingLeft,
          paddingRight: cs.paddingRight,
          marginLeft: cs.marginLeft,
          marginRight: cs.marginRight,
          background: cs.backgroundColor,
          borderTopWidth: cs.borderTopWidth,
        } : null,
        nameColor: nameCs?.color ?? null,
        hostOverflow: hostCs?.overflowX ?? null,
        // U-6 — how far the **active** bed bleeds past its own host's padding
        // box, and whether it is the row's first name (the one the prototype
        // sheared 6px off). A positive bleed on a first-in-row item is the 6px
        // the host's `overflow: hidden` would have clipped.
        activeBleed: host && active ? round(host.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(host).paddingLeft) - active.getBoundingClientRect().left) : null,
        activeIsFirst: !!(host && active && host.querySelector("[data-assignee-item]") === active),
        activePainted: !!active && active.getClientRects().length > 0,
        firstItemPainted: !!firstItem && firstItem.getClientRects().length > 0,
        accent: getComputedStyle(document.documentElement).getPropertyValue("--brand-accent").trim(),
        accentSoft: getComputedStyle(document.documentElement).getPropertyValue("--brand-accent-soft").trim(),
        // T-20261017-021412 ② — the comma is the roster's separator, and its
        // correctness is two properties at once:
        //   * **line** — no rendered line may begin with one (`", assistant"`
        //     was what a greedy wrap produced while the separator was a free
        //     text node between items);
        //   * **structure** — the comma belongs to the item whose name it
        //     follows, so it travels with that name across a wrap.
        // Character rects group into lines (the row may wrap); every
        // comma-bearing text node is traced to its nearest element ancestor, and
        // the items' own text is read to see which of them carry the separator.
        separator: (() => {
          const hosts = [...document.querySelectorAll("[data-agent-row] [data-agent-text]")];
          const lineHeads = hosts.map((host) => {
            const chars = [];
            const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              for (let i = 0; i < node.data.length; i += 1) {
                const range = document.createRange();
                range.setStart(node, i);
                range.setEnd(node, i + 1);
                const rect = range.getBoundingClientRect();
                if (!rect.width && !rect.height) continue;
                chars.push({ ch: node.data[i], x: rect.x, y: Math.round(rect.y) });
              }
            }
            const lines = new Map();
            for (const char of chars) {
              if (!lines.has(char.y)) lines.set(char.y, []);
              lines.get(char.y).push(char);
            }
            return [...lines.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([, line]) => line.sort((a, b) => a.x - b.x).map((char) => char.ch).join(""));
          });
          const strayCommas = [];
          const scope = document.querySelector("[data-agents-presence]") ?? document.body;
          const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (!node.data.includes(",")) continue;
            if (!node.parentElement?.closest("[data-assignee-item]")) strayCommas.push(node.data.trim());
          }
          const items = [...scope.querySelectorAll("[data-assignee-item]")].map((item) => {
            const siblings = [...(item.parentElement?.querySelectorAll(":scope > [data-assignee-item]") ?? [])];
            return {
              name: item.getAttribute("data-assignee-item"),
              endsWithComma: /,\s*$/.test(item.textContent ?? ""),
              last: siblings.at(-1) === item,
            };
          });
          return { lineHeads, strayCommas, items };
        })(),
      };
    });

    const restR11 = await readR11();
    const restRoster = await measureRoster();
    const R11_KEYS = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "canceled"];

    // T-20261017-021412 ② — the separator is bound to the name it follows.
    // A line-head comma is the visible defect (`", assistant"` alone on a
    // wrapped line); a comma outside `[data-assignee-item]` is its cause, and
    // the per-item separator distribution says the comma is attached to exactly
    // the items that need one (every item but the last).
    for (const [rowIndex, lines] of restRoster.separator.lineHeads.entries()) {
      for (const [lineIndex, text] of lines.entries()) {
        const head = text.trimStart()[0] ?? "";
        r11Check(head !== ",", `roster row ${rowIndex} line ${lineIndex} begins with a comma: ${JSON.stringify(text)}`);
      }
    }
    r11Check(
      restRoster.separator.strayCommas.length === 0,
      `comma text outside [data-assignee-item]: ${JSON.stringify(restRoster.separator.strayCommas)}`,
    );
    r11Check(
      restRoster.separator.items.every((item) => item.endsWithComma === !item.last),
      `roster item separators: ${restRoster.separator.items.map((item) => `${item.name}=${item.endsWithComma ? "comma" : "bare"}${item.last ? "(last)" : ""}`).join(", ")}`,
    );

    // TP-0074 — one agent per row: row count == name count, and every row holds
    // exactly one text host, one item and one name button (the badge repeats).
    r11Check(
      restR11.rosterRows === restR11.itemNames.length,
      `roster rows ${restR11.rosterRows} !== agent names ${restR11.itemNames.length}`,
    );
    r11Check(
      restR11.rowHookCounts.every((counts) => counts === "1:1:1"),
      `each agent row must hold one text host / item / name button: ${restR11.rowHookCounts.join(", ")}`,
    );
    r11Check(
      restR11.assigneeSearchCount === 1 && restR11.labelSearchCount === 1,
      `search boxes: assignee ${restR11.assigneeSearchCount}, label ${restR11.labelSearchCount}`,
    );
    r11Check(
      restR11.assigneeSearchValue === "" && restR11.labelSearchValue === "",
      `the search boxes must rest empty: ${JSON.stringify(restR11.assigneeSearchValue)} / ${JSON.stringify(restR11.labelSearchValue)}`,
    );

    // A · structure (R11 §5.1 A1–A3′, R13 §5 A1–A3, R2.1)
    r11Check(restR11.statusCount === 1, `[data-filter-status] count ${restR11.statusCount} !== 1`);
    r11Check(restR11.statusValue === "all", `resting status value ${restR11.statusValue} !== all`);
    r11Check(restR11.statusText === "Status: All", `resting status text ${JSON.stringify(restR11.statusText)}`);
    r11Check(restR11.optionValues.length === 8, `[data-filter-status-option] count ${restR11.optionValues.length} !== 8`);
    r11Check(restR11.optionValues[0] === "all", `the first status row must be \`all\`, got ${restR11.optionValues[0]}`);
    r11Check(
      JSON.stringify(restR11.optionValues.slice(1).sort()) === JSON.stringify([...R11_KEYS].sort()),
      `status option values ${restR11.optionValues.slice(1).join(",")} !== the seven first-class statuses`,
    );
    // A2′ — the domain is the board's own: the menu's seven keys, the seven
    // columns and the cards' own `data-status` are one set. This is the
    // "no magic numbers" check the design states as a set equality.
    r11Check(
      JSON.stringify(restR11.columnStatuses) === JSON.stringify([...R11_KEYS].sort()),
      `[data-column][data-status] ${restR11.columnStatuses.join(",")} !== the seven statuses`,
    );
    r11Check(
      restR11.cardStatuses.every((value) => R11_KEYS.includes(value)),
      `[data-card][data-status] carries ${restR11.cardStatuses.join(",")}`,
    );
    r11Check(restR11.optionDots === 7, `${restR11.optionDots} status dots, expected 7 (one per non-\`all\` row)`);
    r11Check(restR11.pressedOptions.length === 1 && restR11.pressedOptions[0] === "all", `at rest aria-pressed=${restR11.pressedOptions.join(",")}`);
    r11Check(restR11.statusDismiss === true, "[data-filter-status] must join the light-dismiss membership");
    r11Check(
      JSON.stringify(restR11.barOrder) === JSON.stringify(["data-filter-assignee", "data-filter-priority", "data-filter-status", "data-filter-kind", "data-filter-label", "data-filter-stall", "data-filter-clear", "data-filter-count"]),
      `bar order ${restR11.barOrder.join(" · ")}`,
    );
    // R13 修订 A1/A2 — the roster items, one name button each, no `x` at all.
    r11Check(restR11.itemNames.length > 0, "the roster renders no [data-assignee-item]");
    r11Check(restR11.itemNames.length === new Set(restR11.itemNames).size, `duplicate roster names ${restR11.itemNames.join(",")}`);
    r11Check(restR11.buttonsPerItem.every((n) => n === 1), `name buttons per item ${restR11.buttonsPerItem.join(",")}`);
    r11Check(restR11.clearsPerItem.every((n) => n === 0), `the roster must hold no [data-assignee-clear]: ${restR11.clearsPerItem.join(",")}`);
    r11Check(restR11.nameButtonTags.length === 1 && restR11.nameButtonTags[0] === "BUTTON", `roster names are ${restR11.nameButtonTags.join(",")}, expected BUTTON`);
    r11Check(restR11.activeItems.length === 0, `at rest ${restR11.activeItems.length} roster items are active`);
    // R13 修订 A1 — the `x` is withdrawn document-wide (markup/rule/handler/aria):
    // 0 at rest, and 0 at every point a name is in force or the control resets.
    r11Check(restR11.clearCount === 0, `[data-assignee-clear] count ${restR11.clearCount} !== 0`);
    // R13 A3/R2.1 — the control's four static rows, no named option at rest, and
    // B22's bare seats untouched by this round's hook.
    r11Check(restR11.staticOptions === 4, `static assignee options ${restR11.staticOptions} !== 4`);
    r11Check(restR11.namedOptionValues.length === 0, `at rest ${restR11.namedOptionValues.length} named options exist`);
    r11Check(restR11.assigneeValue === "all", `resting assignee value ${restR11.assigneeValue} !== all`);
    r11Check(restR11.b22Options === restR11.b22InMenu, `[data-assignee-option] ${restR11.b22Options} seats, ${restR11.b22InMenu} inside [data-assignee-menu]`);

    // R15 ② · A — the two converted controls are `dropdown` panels, not `<select>`s
    // (design/fidelity-r15.md §2.2): no native select survives in the bar, both
    // controls join the light-dismiss membership, and each summary states the
    // chosen row's own copy. The rows are the domain the document authors — the
    // four static assignee values and `all` plus the five priorities — with
    // `aria-current` on exactly the chosen one, and the priority rows carry the
    // colour dot beside their copy (the ruling's ③).
    r11Check(restR11.selectCountInBar === 0, `R15 ②: ${restR11.selectCountInBar} <select> still in the bar`);
    r11Check(restR11.assigneeDismiss === true && restR11.priorityDismiss === true, "R15 ②: both converted controls must join the light-dismiss membership");
    r11Check(restR11.assigneeSummaryTag === "SUMMARY", `R15 ②: the assignee trigger is <${restR11.assigneeSummaryTag}>, expected <summary>`);
    r11Check(restR11.assigneeText === "Assignee: All", `R15 ②: the assignee trigger states ${JSON.stringify(restR11.assigneeText)}`);
    r11Check(restR11.priorityText === "Priority: All", `R15 ②: the priority trigger states ${JSON.stringify(restR11.priorityText)}`);
    r11Check(
      JSON.stringify(restR11.assigneeRows) === JSON.stringify(["all", "me", "human", "agent"]),
      `R15 ②: the assignee rows are ${restR11.assigneeRows.join(",")}`,
    );
    r11Check(
      JSON.stringify(restR11.priorityRowValues) === JSON.stringify(["all", "urgent", "high", "medium", "low", "none"]),
      `R15 ②: the priority rows are ${restR11.priorityRowValues.join(",")}`,
    );
    r11Check(restR11.priorityDots === 5, `R15 ②: ${restR11.priorityDots} priority dots, expected 5 (one per non-\`all\` row)`);
    r11Check(
      new Set(restR11.priorityDotColors).size === 5,
      `R15 ②: five priorities share ${new Set(restR11.priorityDotColors).size} dot colour(s): ${[...new Set(restR11.priorityDotColors)].join(" | ")}`,
    );
    r11Check(restR11.currentAssigneeRows.length === 1 && restR11.currentAssigneeRows[0] === "all", `R15 ②: assignee aria-current=${restR11.currentAssigneeRows.join(",")}`);
    r11Check(restR11.currentPriorityRows.length === 1 && restR11.currentPriorityRows[0] === "all", `R15 ②: priority aria-current=${restR11.currentPriorityRows.join(",")}`);
    r11Check(restR11.assigneeOpen === false && restR11.priorityOpen === false, "R15 ②: both panels must rest closed");

    // R15 ② · C — the panels really open and choose: a press on the summary
    // paints the menu, a press on a row writes the value, restates the trigger,
    // moves `aria-current` and closes the panel. Clear (B04's own control) is the
    // way back for both.
    await page.click("[data-filter-assignee] > summary");
    await page.waitForTimeout(90);
    const r15Opened = await readR11();
    r11Check(r15Opened.assigneeOpen === true, "R15 ②: pressing the assignee summary must open its panel");
    await page.click('[data-assignee-filter-option="me"]');
    await page.waitForTimeout(150);
    const r15Me = await readR11();
    r11Check(r15Me.assigneeValue === "me", `R15 ②: the menu press wrote ${r15Me.assigneeValue}`);
    r11Check(r15Me.assigneeText === "Assignee: Me", `R15 ②: the trigger states ${JSON.stringify(r15Me.assigneeText)}`);
    r11Check(r15Me.assigneeOpen === false, "R15 ②: choosing closes the panel");
    r11Check(r15Me.currentAssigneeRows.length === 1 && r15Me.currentAssigneeRows[0] === "me", `R15 ②: aria-current rows ${r15Me.currentAssigneeRows.join(",")}`);
    r11Check(r15Me.countText !== restR11.countText, `R15 ②: the count must follow the choice (${JSON.stringify(restR11.countText)} → ${JSON.stringify(r15Me.countText)})`);
    await page.click("[data-filter-priority] > summary");
    await page.waitForTimeout(90);
    await page.click('[data-filter-priority-option][data-priority-value="urgent"]');
    await page.waitForTimeout(150);
    const r15Urgent = await readR11();
    r11Check(r15Urgent.priorityValue === "urgent", `R15 ②: the priority press wrote ${r15Urgent.priorityValue}`);
    r11Check(r15Urgent.priorityText === "Priority: Urgent", `R15 ②: the priority trigger states ${JSON.stringify(r15Urgent.priorityText)}`);
    r11Check(
      r15Urgent.priorityOpen === false && r15Urgent.currentPriorityRows.length === 1 && r15Urgent.currentPriorityRows[0] === "urgent",
      `R15 ②: priority panel ${r15Urgent.priorityOpen}/${r15Urgent.currentPriorityRows.join(",")}`,
    );
    await page.click("[data-filters] [data-filter-clear]");
    await page.waitForTimeout(150);
    const r15Cleared = await readR11();
    r11Check(r15Cleared.assigneeValue === "all" && r15Cleared.priorityValue === "all", `R15 ②: Clear left ${r15Cleared.assigneeValue}/${r15Cleared.priorityValue}`);
    r11Check(r15Cleared.countText === restR11.countText, `R15 ②: Clear must restore the count (${JSON.stringify(r15Cleared.countText)})`);
    // The board's Clear raises `toast.filtersCleared`; let it retire so the later
    // sections' toast reads bracket a quiet region (2500ms + a 200ms exit).
    await page.waitForTimeout(2900);

    // C · interaction (R11 §5.3 C-1…C-5, R13 §5.3 C1–C5)
    const openStatusMenu = async () => {
      const open = await page.evaluate(() => document.querySelector("[data-filter-status]")?.hasAttribute("open") ?? false);
      if (!open) {
        await page.click("[data-filter-status] > summary");
        await page.waitForTimeout(90);
      }
    };
    const closeFloating = async () => {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(90);
    };
    const pressStatus = async (key) => {
      await openStatusMenu();
      await page.click(`[data-filter-status-option][data-status-value="${key}"]`);
      await page.waitForTimeout(120);
    };

    // C-2 — one status: the set is exactly that status, and the cards follow.
    await pressStatus("in_review");
    const r11Solo = await readR11();
    r11Check(r11Solo.statusValue === "in_review", `after In Review the value is ${r11Solo.statusValue}`);
    r11Check(r11Solo.statusText === "Status: In Review", `single-status text ${JSON.stringify(r11Solo.statusText)}`);
    r11Check(r11Solo.visibleCardStatuses.length > 0 && r11Solo.visibleCardStatuses.every((s) => s === "in_review"), `visible card statuses ${r11Solo.visibleCardStatuses.join(",")}`);
    r11Check(/^showing \d+ of \d+$/.test(r11Solo.countText ?? ""), `the count must take the filtered form, got ${JSON.stringify(r11Solo.countText)}`);

    // C-3 — a second status joins it: OR, stated in menu order.
    await pressStatus("in_progress");
    const r11Or = await readR11();
    r11Check(r11Or.statusValue === "in_progress,in_review", `OR value ${r11Or.statusValue} (menu order: in_progress first)`);
    r11Check(r11Or.statusText === "Status: In Progress +1", `multi-status text ${JSON.stringify(r11Or.statusText)}`);
    r11Check(
      r11Or.visibleCardStatuses.length > 0 && r11Or.visibleCardStatuses.every((s) => s === "in_progress" || s === "in_review"),
      `OR visible statuses ${[...new Set(r11Or.visibleCardStatuses)].join(",")}`,
    );

    // C-4 — `all` clears the set.
    await pressStatus("all");
    const r11All = await readR11();
    r11Check(r11All.statusValue === "all", `after All the value is ${r11All.statusValue}`);
    r11Check(r11All.pressedOptions.length === 1 && r11All.pressedOptions[0] === "all", `after All aria-pressed=${r11All.pressedOptions.join(",")}`);

    // Roster press — Active-agents design round (TP-0613 / TP-0614 ·
    // `design/fidelity-r13.md` §11): pressing a roster name navigates to the
    // Agents view with that role parameter and writes **no** filter value.
    // The assignee control keeps its entire surface (search panel is the writer
    // of a named value, and the width-neutral capsule still follows that value).
    const rosterNames = restR11.itemNames;
    const [firstName, secondName] = rosterNames;
    r11Check(rosterNames.length >= 2, `the fixture must offer two roster names, got ${rosterNames.length}`);
    // I-1: no roster name button carries `aria-pressed` any more.
    r11Check(
      await page.evaluate(() => document.querySelectorAll("[data-agent-assignee][aria-pressed]").length === 0),
      "fidelity-r13 §11 I-1: [data-agent-assignee] must carry zero aria-pressed attributes",
    );
    await page.evaluate((name) => document.querySelector(`[data-agent-assignee="${name}"]`)?.click(), firstName);
    await page.waitForTimeout(300);
    const r11Route = await readR11();
    const r11AgentsState = await page.evaluate(() => ({
      pathname: location.pathname,
      search: location.search,
      agentsRole: document.querySelector("[data-agents-view]")?.getAttribute("data-agents-role") ?? null,
      agentsHidden: document.querySelector("[data-agents-view]")?.hasAttribute("hidden") ?? true,
      currentRoster: [...document.querySelectorAll('[data-agent-assignee][aria-current="true"]')]
        .map((el) => el.getAttribute("data-assignee")),
      pressedAttrs: document.querySelectorAll("[data-agent-assignee][aria-pressed]").length,
    }));
    r11Check(r11Route.viewCurrent === "agents", `roster press must navigate to agents, got ${r11Route.viewCurrent}`);
    r11Check(r11AgentsState.pathname === "/agents" && r11AgentsState.search === `?role=${encodeURIComponent(firstName)}`, `roster press URL ${r11AgentsState.pathname}${r11AgentsState.search}`);
    r11Check(r11AgentsState.agentsHidden === false && r11AgentsState.agentsRole === firstName, `agents view role ${r11AgentsState.agentsRole} (hidden=${r11AgentsState.agentsHidden})`);
    r11Check(JSON.stringify(r11AgentsState.currentRoster) === JSON.stringify([firstName]), `sidebar aria-current ${r11AgentsState.currentRoster.join(",")}`);
    r11Check(r11AgentsState.pressedAttrs === 0, `roster press left ${r11AgentsState.pressedAttrs} aria-pressed attributes`);
    // Retired write: assignee and status values stay completely untouched (`all`).
    r11Check(r11Route.assigneeValue === "all", `roster press must not write assignee filter, got ${r11Route.assigneeValue}`);
    r11Check(r11Route.statusValue === restR11.statusValue, `roster press must not write status filter, got ${r11Route.statusValue}`);
    r11Check(r11Route.activeItems.length === 0, `roster press must not activate assignee capsule, got ${r11Route.activeItems.join(",")}`);
    r11Check(r11Route.clearCount === 0, `roster press raised ${r11Route.clearCount} [data-assignee-clear]`);
    r11Check(r11Route.b22Options === restR11.b22Options, `B22's seat count moved ${restR11.b22Options} → ${r11Route.b22Options}`);

    // Return to board and drive the named-assignee value through the assignee
    // filter control's own search menu (fidelity-r13 §11.2 / §11.3 I-3),
    // verifying the capsule's width-neutral geometry and `All`-row reset remain intact.
    await page.click('[data-nav-item="board"]');
    await page.waitForTimeout(150);
    await page.click("[data-filter-assignee] > summary");
    await page.waitForTimeout(90);
    await page.fill("[data-filter-assignee-search]", firstName);
    await page.waitForTimeout(120);
    await page.click(`[data-assignee-filter-option="${firstName}"]`);
    await page.waitForTimeout(250);
    const r11Named = await readR11();
    r11Check(r11Named.assigneeValue === firstName, `filter search wrote assignee ${r11Named.assigneeValue}, expected ${firstName}`);
    r11Check(r11Named.assigneeText === `Assignee: ${firstName}`, `TP-0074: the trigger states ${JSON.stringify(r11Named.assigneeText)}`);
    r11Check(r11Named.activeItems.length === 1 && r11Named.activeItems[0] === firstName, `active roster capsule ${r11Named.activeItems.join(",")}`);
    r11Check(r11Named.pressedNames.length === 0, `fidelity-r13 §11.3 I-3: capsule active must leave 0 aria-pressed names, got ${r11Named.pressedNames.join(",")}`);
    r11Check(r11Named.namedOptionValues.length === 1 && r11Named.namedOptionValues[0] === firstName, `named options ${r11Named.namedOptionValues.join(",")}`);
    r11Check(
      r11Named.visibleCardNames.length > 0 && r11Named.visibleCardNames.every((n) => n === firstName),
      `the board still shows names ${[...new Set(r11Named.visibleCardNames)].join(",")} — expected only ${firstName}`,
    );
    r11Check(
      r11Named.visibleCardIds.length === r11Named.expectedAssigneeRows,
      `the board shows ${r11Named.visibleCardIds.length} cards, ${r11Named.expectedAssigneeRows} expected`,
    );

    // R13 §5.2 — the capsule's geometry and its width neutrality, measured with
    // `firstName` selected through the filter bar's search menu.
    const r11Capsule = await measureRoster();
    r11Check(r11Capsule.activeCount === 1, `${r11Capsule.activeCount} capsules are active`);
    r11Check(r11Capsule.capsule?.radius === "999px", `capsule radius ${r11Capsule.capsule?.radius}`);
    r11Check(r11Capsule.capsule?.paddingLeft === "6px" && r11Capsule.capsule?.paddingRight === "6px", `capsule padding ${r11Capsule.capsule?.paddingLeft}/${r11Capsule.capsule?.paddingRight}`);
    r11Check(r11Capsule.capsule?.marginLeft === "-6px" && r11Capsule.capsule?.marginRight === "-6px", `capsule inline margin ${r11Capsule.capsule?.marginLeft}/${r11Capsule.capsule?.marginRight}`);
    r11Check(r11Capsule.capsule?.borderTopWidth === "0px", `the capsule is a bed, not a shell (border ${r11Capsule.capsule?.borderTopWidth})`);
    r11Check(r11Capsule.capsule?.background === "rgba(15, 122, 115, 0.1)", `capsule ground ${r11Capsule.capsule?.background}, expected the accent-soft token`);
    r11Check(r11Capsule.nameColor === "rgb(15, 122, 115)", `the selected name's colour ${r11Capsule.nameColor}, expected the accent token`);
    r11Check(r11Capsule.rows.every((r) => r.clip === 0), `roster clip ${r11Capsule.rows.map((r) => r.clip).join(",")} — the capsule must cost no width`);
    r11Check(
      JSON.stringify(r11Capsule.rowHeights) === JSON.stringify(restRoster.rowHeights),
      `roster row heights moved ${restRoster.rowHeights.join(",")} → ${r11Capsule.rowHeights.join(",")}`,
    );
    r11Check(r11Capsule.hostOverflow === "visible", `the roster text host overflow is ${r11Capsule.hostOverflow}, expected visible (R13 §8 U-6)`);
    r11Check(
      r11Capsule.activeIsFirst === true && r11Capsule.activeBleed !== null && r11Capsule.activeBleed >= 5 && r11Capsule.activePainted,
      `the first-in-row capsule bleeds ${r11Capsule.activeBleed}px (first=${r11Capsule.activeIsFirst}, painted=${r11Capsule.activePainted})`,
    );
    r11Check(restRoster.rows.every((r) => r.clip === 0), `at rest the roster clips ${restRoster.rows.map((r) => r.clip).join(",")}`);
    r11Check(restRoster.rail?.clip === 0, `at rest the sidebar rail scrolls ${restRoster.rail?.clip}px (scrollWidth ${restRoster.rail?.scrollWidth} > clientWidth ${restRoster.rail?.clientWidth})`);
    r11Check(r11Capsule.rail?.clip === 0, `with a capsule the sidebar rail scrolls ${r11Capsule.rail?.clip}px (scrollWidth ${r11Capsule.rail?.scrollWidth} > clientWidth ${r11Capsule.rail?.clientWidth})`);

    // Control's own `Assignee: All` row resets the capsule cleanly.
    const beforeReset = await readR11();
    if (!beforeReset.assigneeOpen) {
      await page.click("[data-filter-assignee] > summary");
      await page.waitForTimeout(90);
    }
    await page.click('[data-assignee-filter-option="all"]');
    await page.waitForTimeout(150);
    const afterReset = await readR11();
    r11Check(afterReset.assigneeValue === "all", `after the control's \`all\` row the assignee is ${afterReset.assigneeValue}`);
    r11Check(afterReset.namedOptionValues.length === 0, `after the \`all\` row ${afterReset.namedOptionValues.length} named options remain`);
    r11Check(afterReset.activeItems.length === 0, `after the \`all\` row ${afterReset.activeItems.length} roster items stay active`);
    r11Check(afterReset.clearCount === 0, `the \`all\` row raised ${afterReset.clearCount} [data-assignee-clear]`);
    r11Check(afterReset.statusValue === beforeReset.statusValue, `the \`all\` row moved the status set ${beforeReset.statusValue} → ${afterReset.statusValue}`);
    r11Check(afterReset.viewCurrent === beforeReset.viewCurrent, `the \`all\` row switched the view to ${afterReset.viewCurrent}`);
    r11Check(afterReset.toastChildren === beforeReset.toastChildren, "the `all` row must not raise a toast");
    r11Check(
      afterReset.visibleCardIds.length >= beforeReset.visibleCardIds.length,
      "clearing the assignee must widen (or hold) the card set, never narrow it",
    );
    await closeFloating();

    // R13 §10.3 C4 — no click path anywhere raises the `x`: sweep the two roster
    // names, the bar, the board, the five nav items, both view tabs, the filter
    // toggle and the body, reading the count after each.
    const CLEAR_SWEEP = [
      `[data-agent-assignee="${firstName}"]`,
      `[data-agent-assignee="${secondName}"]`,
      "[data-filters]",
      "[data-board]",
      '[data-nav-item="board"]',
      '[data-nav-item="list"]',
      '[data-nav-item="activity"]',
      '[data-nav-item="waiting"]',
      '[data-nav-item="agents"]',
      '[data-view-toggle] [data-view="board"]',
      '[data-view-toggle] [data-view="list"]',
      "[data-filter-toggle]",
      "body",
    ];
    const sweep = await page.evaluate((selectors) => {
      let max = 0;
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (!el) continue;
        el.click();
        max = Math.max(max, document.querySelectorAll("[data-assignee-clear]").length);
      }
      return max;
    }, CLEAR_SWEEP);
    r11Check(sweep === 0, `a click path raised ${sweep} [data-assignee-clear] (C4: the count is 0 on every path)`);
    await page.waitForTimeout(200); // let the view switches the sweep triggered settle

    // The sweep left the view, the view tab, the filters bar and the assignee
    // condition disturbed; put them all back so the trailing reset (and every
    // section after this one) reads the resting board. The view and the bar come
    // first — the bar may be hidden, and the assignee control is inside it. The
    // assignee is the one that matters: a name still in force would filter the
    // M1/B27 sections' cards out of the board.
    await page.click('[data-view-toggle] [data-view="board"]').catch(() => {});
    await page.waitForTimeout(80);
    if (await page.evaluate(() => document.querySelector("[data-filters]")?.hasAttribute("hidden") === true)) {
      await page.click("[data-filter-toggle]");
      await page.waitForTimeout(120);
    }
    if (!(await page.evaluate(() => document.querySelector("[data-filter-assignee]")?.hasAttribute("open") ?? false))) {
      await page.click("[data-filter-assignee] > summary");
      await page.waitForTimeout(90);
    }
    await page.click('[data-assignee-filter-option="all"]');
    await page.waitForTimeout(120);

    // Base state again, so the sections after this one read the resting board.
    await page.click("[data-nav-item='board']");
    await page.waitForTimeout(150);

    /* ---- TP-0074 — the two filter-search panels ---------------------------
       Assignee ranks the actor roster (prefix → contains → subsequence) with the
       four static values pinned and unfiltered; label ranks the existing labels
       with `All` pinned and never offers a `· new` row. The panel focuses its
       search box on open, ↑/↓ moves the highlight, Enter takes it, Esc closes,
       and a reopened panel is the resting list (acceptance items 3–5). */
    const openPanel = async (selector) => {
      const open = await page.evaluate(
        (sel) => document.querySelector(sel)?.hasAttribute("open") ?? false,
        selector,
      );
      if (!open) {
        await page.click(`${selector} > summary`);
        await page.waitForTimeout(120);
      }
    };

    // --- assignee: "l" ranks linus (prefix) before elon (contains)
    await openPanel("[data-filter-assignee]");
    const assigneeOpened = await readR11();
    r11Check(
      await page.evaluate(() => document.activeElement?.hasAttribute?.("data-filter-assignee-search") ?? false),
      "TP-0074: opening the assignee panel must focus its search box",
    );
    r11Check(assigneeOpened.assigneeSearchValue === "", "TP-0074: the assignee search box must open empty");
    await page.fill("[data-filter-assignee-search]", "l");
    await page.waitForTimeout(120);
    const assigneeFiltered = await readR11();
    r11Check(
      JSON.stringify(assigneeFiltered.assigneeRows.slice(0, 4)) === JSON.stringify(["all", "me", "human", "agent"]),
      `TP-0074: the fixed assignee rows must stay pinned first, got ${assigneeFiltered.assigneeRows.join(",")}`,
    );
    r11Check(
      JSON.stringify(assigneeFiltered.assigneeRows.slice(4)) === JSON.stringify(["linus", "elon"]),
      `TP-0074: "l" must rank linus before elon and match nothing else, got ${assigneeFiltered.assigneeRows.slice(4).join(",")}`,
    );
    r11Check(
      assigneeFiltered.assigneeActiveRows.length === 1 && assigneeFiltered.assigneeActiveRows[0] === "linus",
      `TP-0074: the first non-pinned match must be highlighted, got ${assigneeFiltered.assigneeActiveRows.join(",")}`,
    );
    r11Check(
      assigneeFiltered.assigneeOptionTexts.linus === "Assignee: linus",
      `TP-0074: a matched actor row states ${JSON.stringify(assigneeFiltered.assigneeOptionTexts.linus)}`,
    );
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(80);
    const assigneeMoved = await readR11();
    r11Check(
      JSON.stringify(assigneeMoved.assigneeActiveRows) === JSON.stringify(["elon"]),
      `TP-0074: ArrowDown must move the highlight to elon, got ${assigneeMoved.assigneeActiveRows.join(",")}`,
    );
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
    const assigneeChosen = await readR11();
    r11Check(assigneeChosen.assigneeValue === "elon", `TP-0074: Enter wrote ${assigneeChosen.assigneeValue}`);
    r11Check(
      assigneeChosen.assigneeText === "Assignee: elon",
      `TP-0074: the trigger states ${JSON.stringify(assigneeChosen.assigneeText)}`,
    );
    r11Check(assigneeChosen.assigneeOpen === false, "TP-0074: Enter must close the panel");
    r11Check(assigneeChosen.assigneeSearchValue === "", "TP-0074: choosing must clear the query");
    // Reopen: the resting list is the four fixed rows plus the named value.
    await openPanel("[data-filter-assignee]");
    const assigneeReopened = await readR11();
    r11Check(assigneeReopened.assigneeSearchValue === "", "TP-0074: a reopened panel must start empty");
    r11Check(
      JSON.stringify(assigneeReopened.assigneeRows) === JSON.stringify(["all", "me", "human", "agent", "elon"]),
      `TP-0074: the reopened resting list is ${assigneeReopened.assigneeRows.join(",")}`,
    );
    r11Check(assigneeReopened.assigneeActiveRows.length === 0, "TP-0074: a reopened panel must have no highlight");
    // Esc closes and clears.
    await page.fill("[data-filter-assignee-search]", "li");
    await page.waitForTimeout(100);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    r11Check((await readR11()).assigneeOpen === false, "TP-0074: Esc must close the assignee panel");
    await openPanel("[data-filter-assignee]");
    r11Check((await readR11()).assigneeSearchValue === "", "TP-0074: Esc must clear the query");
    // Reset the assignee for the sections after this one.
    await page.click('[data-assignee-filter-option="all"]');
    await page.waitForTimeout(150);

    // --- label: "u" ranks ui and urgent-ux (prefix) before bug/security
    // (contains); no new row. `urgent-ux` is the chip the drawer's C-9 leg added
    // to a card above — `labelRoster` folds card labels in, and TP-0094's list
    // entry no longer reloads the board (so the local chip survives, as it
    // should: the card really carries it).
    await openPanel("[data-filter-label]");
    r11Check(
      await page.evaluate(() => document.activeElement?.hasAttribute?.("data-filter-label-search") ?? false),
      "TP-0074: opening the label panel must focus its search box",
    );
    await page.fill("[data-filter-label-search]", "u");
    await page.waitForTimeout(120);
    const labelFiltered = await readR11();
    r11Check(
      JSON.stringify(labelFiltered.labelRows) === JSON.stringify(["all", "ui", "urgent-ux", "bug", "security"]),
      `TP-0074: label search "u" ranks ${labelFiltered.labelRows.join(",")}`,
    );
    r11Check(
      labelFiltered.labelActiveRows.length === 1 && labelFiltered.labelActiveRows[0] === "ui",
      `TP-0074: the first non-pinned label match must be highlighted, got ${labelFiltered.labelActiveRows.join(",")}`,
    );
    r11Check(labelFiltered.newLabelRows === 0, "TP-0074: the label menu must never offer a new-label row");
    r11Check(
      labelFiltered.labelOptionTexts.ui === "Label: ui",
      `TP-0074: the matched label row states ${JSON.stringify(labelFiltered.labelOptionTexts.ui)}`,
    );
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(80);
    r11Check(
      JSON.stringify((await readR11()).labelActiveRows) === JSON.stringify(["urgent-ux"]),
      "TP-0074: ArrowDown must move the label highlight to urgent-ux",
    );
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
    const labelChosen = await readR11();
    r11Check(labelChosen.labelValue === "urgent-ux", `TP-0074: Enter wrote label ${labelChosen.labelValue}`);
    r11Check(
      labelChosen.labelText === "Label: urgent-ux",
      `TP-0074: the label trigger states ${JSON.stringify(labelChosen.labelText)}`,
    );
    r11Check(labelChosen.labelOpen === false, "TP-0074: Enter must close the label panel");
    r11Check(labelChosen.labelSearchValue === "", "TP-0074: choosing must clear the label query");
    // Esc closes and clears; a reopened panel is the full list again.
    await openPanel("[data-filter-label]");
    await page.fill("[data-filter-label-search]", "u");
    await page.waitForTimeout(100);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    r11Check((await readR11()).labelOpen === false, "TP-0074: Esc must close the label panel");
    await openPanel("[data-filter-label]");
    const labelReopened = await readR11();
    r11Check(labelReopened.labelSearchValue === "", "TP-0074: Esc must clear the label query");
    r11Check(
      JSON.stringify(labelReopened.labelRows) === JSON.stringify(["all", "bug", "ui", "design", "perf", "security", "urgent-ux"]),
      `TP-0074: the reopened label list is ${labelReopened.labelRows.join(",")}`,
    );
    // Reset the label and close both panels for the sections after this one.
    await page.click('[data-filter-label-option][data-label-value="all"]');
    await page.waitForTimeout(150);
    await closeFloating();
    await page.waitForTimeout(120);

    // ---- M1 · R12x · B27 — the 「等你回复」queue -------------------------------
    //
    // The block's own list, evaluated where it has to be evaluated: in a browser,
    // against computed style and live DOM. Everything here is a selector, a
    // computed value or a text comparison — never "it looks right". The badge
    // half is M1's (the board still wears it); the queue half is B27's.
    const m1 = await page.evaluate(() => {
      const badge = document.querySelector("[data-card-waiting]");
      const awaitingCard = document.querySelector('[data-card][data-identifier="TD-13"]');
      const countPill = document.querySelector('[data-nav-count="waiting"]');
      const rows = [...document.querySelectorAll("[data-waiting-item]")];
      // M6 — the queue now has two producers: the awaiting card (TD-13) and the
      // delivered cards whose own `acceptance_mode` is `human` (TD-7, TD-8).
      // The per-row field rule below is about the awaiting row, so it
      // selects that row explicitly; the order rule is asserted separately.
      const item = rows.find((row) => row.getAttribute("data-task") === "TD-13") ?? null;
      // Resolve the accent the same way the stylesheet does, so the comparison is
      // value-to-value rather than hex-vs-rgb.
      const probe = document.createElement("span");
      probe.style.color = "var(--color-primary)";
      document.body.appendChild(probe);
      const accentColor = getComputedStyle(probe).color;
      probe.remove();
      return {
        badges: document.querySelectorAll("[data-card-waiting]").length,
        // §8-04 is a *per-card* rule ("every awaiting card renders exactly one
        // [data-card-waiting], and it appears on no other card"). The view is
        // co-mounted (design §3.2: a waiting row *is* the card component, and the
        // inactive view is `hidden`, not unmounted), so the one awaiting card is
        // legitimately on screen twice — once in its column, once as a row — and
        // the meaningful counts are the board's and the per-card ones below.
        boardBadges: document.querySelectorAll("[data-board] [data-card-waiting]").length,
        cardsWithTwoBadges: [...document.querySelectorAll("[data-card]")].filter(
          (card) => card.querySelectorAll("[data-card-waiting]").length > 1,
        ).length,
        strayBadges: [...document.querySelectorAll("[data-card-waiting]")].filter(
          (node) => node.closest("[data-card]") === null,
        ).length,
        badgeReason: badge?.getAttribute("data-waiting-reason") ?? null,
        badgeLabel: badge?.textContent?.trim() ?? null,
        badgeColor: badge ? getComputedStyle(badge).color : null,
        accentColor,
        badgeAria: badge?.getAttribute("aria-label") ?? null,
        cardStatus: awaitingCard?.getAttribute("data-status") ?? null,
        badgeColumn: badge?.closest("[data-column]")?.getAttribute("data-status") ?? null,
        columns: document.querySelectorAll("[data-column]").length,
        cardsWithAwaitingStatus: document.querySelectorAll('[data-card][data-status="awaiting"]').length,
        navItems: [...document.querySelectorAll("[data-nav-item]")].map((el) => el.getAttribute("data-nav-item")),
        countText: countPill?.textContent?.trim() ?? null,
        countHidden: countPill ? countPill.hasAttribute("hidden") : null,
        rows: rows.length,
        // B27.1 — the fields a row owes, plus TP-0661 cross-project metadata.
        itemTask: item?.getAttribute("data-task") ?? null,
        itemIds: rows.map((row) => row.getAttribute("data-task")),
        groupKinds: [...document.querySelectorAll("[data-waiting-group]")].map((el) => el.getAttribute("data-waiting-group")),
        itemProject: item?.querySelector("[data-waiting-project]")?.textContent?.trim() ?? null,
        itemProjectId: item?.querySelector("[data-waiting-project]")?.getAttribute("data-waiting-project-id") ?? null,
        crossRow: (() => {
          const row = rows.find((candidate) => candidate.getAttribute("data-task") === "SR-236");
          if (!row) return null;
          return {
            projectId: row.querySelector("[data-waiting-project]")?.getAttribute("data-waiting-project-id") ?? null,
            projectText: row.querySelector("[data-waiting-project]")?.textContent?.trim() ?? null,
            reasonKind: row.querySelector("[data-waiting-reason]")?.getAttribute("data-waiting-reason-kind") ?? null,
            action: row.querySelector("[data-waiting-action]")?.textContent?.trim() ?? null,
            preview: row.querySelector("[data-waiting-preview]")?.textContent?.trim() ?? null,
            age: row.getAttribute("data-waiting-age"),
          };
        })(),
        replyCount: document.querySelectorAll("[data-waiting-reply]").length,
        questionCount: document.querySelectorAll('[data-waiting-reason-kind="question"]').length,
        railProjects: [...document.querySelectorAll("[data-waiting-rail-project]")].map((el) => ({
          id: el.getAttribute("data-waiting-rail-project"),
          stats: el.querySelector("[data-waiting-rail-stats]")?.textContent?.trim() ?? null,
          count: el.querySelector("[data-waiting-rail-count]")?.getAttribute("data-waiting-rail-count") ?? null,
        })),
        railFoot: document.querySelector("[data-waiting-rail-foot]")?.textContent?.trim() ?? null,
        sidebarBadges: [...document.querySelectorAll("[data-project-list] [data-project]")].map((btn) => ({
          name: btn.getAttribute("data-project"),
          countHidden: btn.querySelector("[data-project-count]")?.hasAttribute("hidden") ?? null,
          waitingHidden: btn.querySelector("[data-project-waiting]")?.hasAttribute("hidden") ?? null,
          waitingValue: btn.querySelector("[data-project-waiting]")?.getAttribute("data-project-waiting") ?? null,
        })),
        acceptance: (() => {
          const row = rows.find((candidate) => candidate.getAttribute("data-task") === "TD-7");
          if (!row) return null;
          return {
            reason: row.querySelector("[data-waiting-reason]")?.textContent?.trim() ?? null,
            reasonKind: row.querySelector("[data-waiting-reason]")?.getAttribute("data-waiting-reason-kind") ?? null,
            action: row.querySelector("[data-waiting-action]")?.textContent?.trim() ?? null,
            preview: row.querySelector("[data-waiting-preview]")?.textContent?.trim() ?? null,
            actor: row.querySelector("[data-waiting-actor]")?.textContent?.trim() ?? null,
            since: row.getAttribute("data-since"),
          };
        })(),
        itemSince: item?.getAttribute("data-since") ?? null,
        actor: item?.querySelector("[data-waiting-actor]")?.textContent?.trim() ?? null,
        actorKind: item?.querySelector("[data-waiting-actor]")?.getAttribute("data-assignee-kind") ?? null,
        reason: item?.querySelector("[data-waiting-reason]")?.textContent?.trim() ?? null,
        reasonKind: item?.querySelector("[data-waiting-reason]")?.getAttribute("data-waiting-reason-kind") ?? null,
        action: item?.querySelector("[data-waiting-action]")?.textContent?.trim() ?? null,
        preview: item?.querySelector("[data-waiting-preview]")?.textContent?.trim() ?? null,
        task: item?.querySelector("[data-waiting-task]")?.textContent?.trim() ?? null,
        taskTitleAttr: item?.querySelector("[data-waiting-task]")?.getAttribute("title") ?? null,
        taskTitle: item?.querySelector("[data-waiting-task-title]")?.textContent?.trim() ?? null,
        sinceDatetime: item?.querySelector("[data-waiting-since]")?.getAttribute("datetime") ?? null,
        sinceText: item?.querySelector("[data-waiting-since]")?.textContent?.trim() ?? null,
        openLabel: item?.querySelector("[data-waiting-open]")?.getAttribute("aria-label") ?? null,
        openText: item?.querySelector("[data-waiting-open] .td-waiting-open-label")?.textContent?.trim() ?? null,
        // B27.2 — the head's name and its tally.
        headTitle: document.querySelector("[data-waiting-title]")?.textContent?.trim() ?? null,
        // R15 ④ — the head's description: a `<p>` inside the header's text block,
        // carrying a `data-i18n` hook and **no** `data-waiting-*` seat of its own.
        headSub: document.querySelector("[data-waiting-head] .td-waiting-head-text p")?.textContent?.trim() ?? null,
        headSubTag: document.querySelector("[data-waiting-head] p")?.tagName ?? null,
        headSubHooks: [...(document.querySelector("[data-waiting-head] p")?.attributes ?? [])].map((a) => a.name),
        headCount: document.querySelector("[data-waiting-count]")?.textContent?.trim() ?? null,
        headCountHidden: document.querySelector("[data-waiting-count]")?.hasAttribute("hidden") ?? null,
        // §8-09(a): no freshness/claim affordance anywhere inside a card.
        freshnessHooks: document.querySelectorAll(
          "[data-card] [data-card-agent-stale], [data-card] [data-card-claimable], [data-card] [data-freshness], [data-card] [data-stale]",
        ).length,
      };
    });

    // §8-13 — an awaiting card is the worker's question, not a person's move:
    // the human-facing table gives it no target at all, so its kebab is
    // disabled and no menu opens.
    const awaitingMenu = await page.evaluate(() => {
      const kebab = document.querySelector('[data-card][data-identifier="TD-13"] [data-card-menu]');
      const disabled = kebab?.disabled === true;
      kebab?.click();
      return { disabled };
    });
    await page.waitForTimeout(120);
    const awaitingMenuLabels = await page.evaluate(() =>
      [...document.querySelectorAll("[data-move-to]")].map((el) => el.textContent.trim()),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);

    // §8-02/§8-03 — the nav item switches the view, and only the awaiting card
    // count is loud. Clicking it is the writer check: a button that does nothing
    // would leave the board on screen.
    await page.click('[data-nav-item="waiting"]');
    await page.waitForTimeout(150);
    const waitingView = await page.evaluate(() => {
      const section = document.querySelector("[data-waiting-view]");
      // R10 ① — the board gives way **whole**, wrapper included: the view root is
      // what carries `hidden` now, because hiding only the board would leave the
      // board-level empty state floating above whichever view replaces it.
      const boardView = document.querySelector("[data-board-view]");
      return {
        current: document.querySelector('[data-nav-item="waiting"]')?.getAttribute("aria-current") ?? null,
        viewVisible: section ? !section.hasAttribute("hidden") : false,
        boardHidden: boardView ? boardView.hasAttribute("hidden") : false,
        boardPainted: boardView ? boardView.getClientRects().length > 0 : false,
        // B27.3 — the empty state is *resident*: "shown" means the attribute is
        // off, not that the node exists.
        emptyShown: document.querySelector("[data-waiting-empty]")?.hasAttribute("hidden") === false,
        // §29.2 — the board's filter bar stands down here too.
        filtersPainted: (document.querySelector("[data-filters]")?.getClientRects().length ?? 0) > 0,
        // TP-0661 — topbar switcher displays "All projects" while on `/waiting`.
        topbarCurrent: document.querySelector("[data-project-current]")?.textContent?.trim() ?? null,
        summaryStats: document.querySelectorAll("[data-waiting-summary] .td-waiting-stat").length,
        watchVisible: document.querySelector("[data-waiting-watch]")?.hasAttribute("hidden") === false,
        watchRows: document.querySelectorAll("[data-waiting-watch] .td-waiting-watch-row").length,
        railBars: document.querySelectorAll("[data-waiting-rail] .td-waiting-rail-bar").length,
        railLegendItems: document.querySelectorAll("[data-waiting-rail] .td-waiting-legend-item").length,
        td13GateText: document.querySelector('[data-waiting-item][data-task="TD-13"] .td-waiting-gate-chip')?.textContent?.trim() ?? null,
      };
    });
    // The contract's own B27 rules, read while the queue is on screen.
    const waitingResults = await evaluateRuleSet(waitingRules);

    // TP-0661 — category tabs filter groups purely visually, and the inline
    // reply composer on `question` rows posts through the existing comment API.
    await page.click('[data-waiting-tab="blocked"]');
    await page.waitForTimeout(80);
    const waitingTabBlocked = await page.evaluate(() => ({
      groups: [...document.querySelectorAll("[data-waiting-group]")].map((el) => el.getAttribute("data-waiting-group")),
      items: [...document.querySelectorAll("[data-waiting-item]")].map((el) => el.getAttribute("data-task")),
    }));
    await page.click('[data-waiting-tab="all"]');
    await page.waitForTimeout(80);
    const waitingTabAll = await page.evaluate(() => ({
      groups: [...document.querySelectorAll("[data-waiting-group]")].map((el) => el.getAttribute("data-waiting-group")),
      items: [...document.querySelectorAll("[data-waiting-item]")].map((el) => el.getAttribute("data-task")),
    }));

    const writesBeforeReply = data.writes.length;
    await page.fill('[data-waiting-item][data-task="TD-13"] [data-waiting-reply-input]', "Proceed with option A.");
    await page.click('[data-waiting-item][data-task="TD-13"] [data-waiting-reply-send]');
    await page.waitForFunction(
      () => document.querySelector('[data-waiting-item][data-task="TD-13"] [data-waiting-reply-input]')?.value === "",
      null,
      { timeout: 10_000 },
    );
    const inlineReplyWrite = data.writes.slice(writesBeforeReply).find((w) => w.verb === "comment" && w.ref === "TD-13") ?? null;
    // Let the inline reply's success toast retire before B26 snapshots the
    // toast region (2500ms lifetime + 200ms exit, same window as B26's own wait).
    await page.waitForTimeout(2900);

    // TP-0661 — zero-item duty board pass in an isolated page so the main
    // fixture state stays untouched.
    data.emptyInbox = true;
    let zeroDuty = null;
    try {
      const zeroPage = await context.newPage();
      try {
        await zeroPage.goto(`http://127.0.0.1:${port}/waiting`, { waitUntil: "domcontentloaded" });
        await zeroPage.waitForFunction(
          () => {
            const view = document.querySelector("[data-waiting-view]");
            return view && view.getAttribute("data-view-loading") === "false";
          },
          null,
          { timeout: 10_000 },
        );
        await zeroPage.waitForTimeout(150);
        zeroDuty = await zeroPage.evaluate(() => ({
          emptyHidden: document.querySelector("[data-waiting-empty]")?.hasAttribute("hidden") ?? null,
          dutyHidden: document.querySelector("[data-waiting-duty]")?.hasAttribute("hidden") ?? null,
          listHidden: document.querySelector("[data-waiting-list]")?.hasAttribute("hidden") ?? null,
          navPillHidden: document.querySelector('[data-nav-count="waiting"]')?.hasAttribute("hidden") ?? null,
          cells: [...document.querySelectorAll("[data-waiting-duty-project]")].map((el) => ({
            id: el.getAttribute("data-waiting-duty-project"),
            nums: el.querySelector("[data-waiting-duty-nums]")?.textContent?.trim() ?? null,
            next: el.querySelector("[data-waiting-duty-next]")?.textContent?.trim() ?? null,
          })),
          sidebarBadges: [...document.querySelectorAll("[data-project-list] [data-project]")].map((btn) => ({
            name: btn.getAttribute("data-project"),
            countHidden: btn.querySelector("[data-project-count]")?.hasAttribute("hidden") ?? null,
            waitingHidden: btn.querySelector("[data-project-waiting]")?.hasAttribute("hidden") ?? null,
          })),
        }));
      } finally {
        await zeroPage.close();
      }
    } finally {
      data.emptyInbox = false;
    }

    // ---- TP-0018 · a waiting row opens the drawer on the tab its reason names
    //
    // The queue's row knows what the drawer cannot infer from status alone:
    // TD-7 is a delivery waiting for acceptance, so it opens the Acceptance
    // panel; TD-13 is a question, so it opens Activity (the old rule's answer,
    // which must survive). Then the *same* delivered card opened from the board
    // must land on Details — proof the one-shot intent was consumed and cleared
    // rather than sticking to the drawer.
    // The drawer's landing tab, read once the card's own read has landed — the
    // tab is chosen in the drawer's card watcher, so reading two frames early
    // would read the *previous* card's tab.
    const drawerState = async () =>
      page.evaluate(() => ({
        selected: [...document.querySelectorAll("[data-detail-tab]")]
          .filter((tab) => tab.getAttribute("aria-selected") === "true")
          .map((tab) => tab.getAttribute("data-detail-tab")),
        tabs: document.querySelectorAll("[data-detail-tab]").length,
        identifier: document.querySelector("[data-detail-drawer]")?.getAttribute("data-identifier") ?? null,
        state: document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") ?? null,
      }));
    const settleTab = async (ref) => {
      await page.waitForFunction(
        (expected) => {
          const drawer = document.querySelector("[data-detail-drawer]");
          if (!drawer || drawer.getAttribute("data-state") !== "open") return false;
          if (drawer.getAttribute("data-identifier") !== expected) return false;
          // `aria-busy` is false only once the card's read has landed; the
          // landing tab is selected in the same watcher that adopts it.
          return drawer.getAttribute("aria-busy") === "false";
        },
        ref,
        { timeout: 10_000 },
      );
    };

    await page.click('[data-waiting-item][data-task="TD-7"] [data-waiting-open]');
    await settleTab("TD-7");
    await page.waitForTimeout(120);
    const acceptanceOpen = await drawerState();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    const acceptanceClosed = await page.evaluate(
      () => document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") ?? null,
    );

    await page.click('[data-waiting-item][data-task="TD-13"] [data-waiting-open]');
    await settleTab("TD-13");
    await page.waitForTimeout(120);
    const questionOpen = await drawerState();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    const questionClosed = await page.evaluate(
      () => document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") ?? null,
    );

    // The board opens no intent: the delivered card falls back to Details even
    // though the previous waiting open left it on Acceptance.
    await page.click('[data-nav-item="board"]');
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      const card = [...document.querySelectorAll("[data-card]")].find(
        (el) => (el.querySelector("[data-card-identifier]")?.textContent ?? "").trim() === "TD-7",
      );
      card?.click();
    });
    await settleTab("TD-7");
    await page.waitForTimeout(120);
    const boardOpenTab = await drawerState();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);

    await page.click('[data-nav-item="board"]');
    await page.waitForTimeout(120);

    const AWAITING_COMMENT_AT = "2026-10-12T00:02:00Z";
    const m1Failures = [];
    const check = (ok, message) => { if (!ok) m1Failures.push(message); };
    check(m1.boardBadges === 1, `board [data-card-waiting] count ${m1.boardBadges} !== 1`);
    check(m1.cardsWithTwoBadges === 0, "no single card may render two [data-card-waiting]");
    check(m1.strayBadges === 0, "every [data-card-waiting] must sit inside a [data-card]");
    check(m1.badgeReason === "E1", `badge reason ${m1.badgeReason} !== E1`);
    check(m1.badgeLabel === "Awaiting you", `badge label ${m1.badgeLabel}`);
    check(m1.badgeColor === m1.accentColor, `badge colour ${m1.badgeColor} !== accent ${m1.accentColor}`);
    check(m1.cardStatus !== "awaiting", `[data-card] must keep its stage, got ${m1.cardStatus}`);
    check(m1.badgeColumn === "in_progress", `badge column ${m1.badgeColumn} !== in_progress`);
    check(m1.columns === 7, `[data-column] count ${m1.columns} !== 7`);
    check(m1.cardsWithAwaitingStatus === 0, "no card root may carry data-status=awaiting");
    check(m1.navItems.length === 5 && m1.navItems.includes("waiting") && m1.navItems.includes("agents"), `nav items ${m1.navItems.join(",")}`);
    check(m1.countText === "4", `count pill ${m1.countText} !== 4 (one question + one cross-project blocked decision + two acceptances)`);
    check(m1.countHidden === false, "a non-zero count must not be hidden");
    check(m1.freshnessHooks === 0, "no freshness hook may exist inside a card");
    check(awaitingMenu.disabled === true, "an awaiting card's kebab must be disabled");
    check(awaitingMenuLabels.length === 0, `awaiting card offers ${awaitingMenuLabels.join("|")}, expected no moves`);

    // B27 (TP-0661) — the board-wide grouped inbox desk. Four rows across two
    // projects (TD-13 question in p1, SR-236 blocked decision in p3, TD-7 &
    // TD-8 acceptance in p1), grouped by question/blocked/acceptance.
    check(m1.rows === 4, `[data-waiting-item] count ${m1.rows} !== 4`);
    check(
      JSON.stringify(m1.groupKinds) === JSON.stringify(["question", "blocked", "acceptance"]),
      `waiting groups ${JSON.stringify(m1.groupKinds)}`,
    );
    check(
      JSON.stringify(m1.itemIds) === JSON.stringify(["TD-13", "SR-236", "TD-7", "TD-8"]),
      `waiting grouped row order ${JSON.stringify(m1.itemIds)}`,
    );
    check(m1.itemProjectId === "p1" && /TD/.test(m1.itemProject ?? "") && /MeerkatTaskPanel/.test(m1.itemProject ?? ""), `TD-13 project badge ${JSON.stringify(m1.itemProject)} (${m1.itemProjectId})`);
    check(
      m1.crossRow !== null &&
        m1.crossRow.projectId === "p3" &&
        /SR/.test(m1.crossRow.projectText ?? "") &&
        /Site Refresh/.test(m1.crossRow.projectText ?? "") &&
        m1.crossRow.reasonKind === "blocked" &&
        m1.crossRow.action === "Unblock" &&
        m1.crossRow.preview === "Should Site Refresh keep the legacy footer links?",
      `cross-project blocked row ${JSON.stringify(m1.crossRow)}`,
    );
    check(m1.replyCount === m1.questionCount && m1.replyCount === 1, `inline reply seats ${m1.replyCount} !== question rows ${m1.questionCount}`);
    check(m1.railProjects.length === 3 && Boolean(m1.railFoot), `board pulse rail ${JSON.stringify(m1.railProjects)} / ${JSON.stringify(m1.railFoot)}`);
    const sbP1 = m1.sidebarBadges.find((b) => b.name === "MeerkatTaskPanel");
    const sbP2 = m1.sidebarBadges.find((b) => b.name === "Orchestrator");
    const sbP3 = m1.sidebarBadges.find((b) => b.name === "Site Refresh");
    check(
      sbP1?.countHidden === true && sbP1?.waitingHidden === false && sbP1?.waitingValue === "3" &&
        sbP2?.countHidden === false && sbP2?.waitingHidden === true &&
        sbP3?.countHidden === true && sbP3?.waitingHidden === false && sbP3?.waitingValue === "1",
      `sidebar waiting badges ${JSON.stringify(m1.sidebarBadges)}`,
    );
    check(
      JSON.stringify(waitingTabBlocked.groups) === JSON.stringify(["blocked"]) &&
        JSON.stringify(waitingTabBlocked.items) === JSON.stringify(["SR-236"]),
      `blocked tab filter ${JSON.stringify(waitingTabBlocked)}`,
    );
    check(
      JSON.stringify(waitingTabAll.groups) === JSON.stringify(["question", "blocked", "acceptance"]) &&
        waitingTabAll.items.length === 4,
      `all tab restore ${JSON.stringify(waitingTabAll)}`,
    );
    check(
      inlineReplyWrite !== null && inlineReplyWrite.body === "Proceed with option A.",
      `inline reply write ${JSON.stringify(inlineReplyWrite)}`,
    );
    check(
      waitingView.topbarCurrent === "All projects",
      `topbar project switcher on /waiting reads ${JSON.stringify(waitingView.topbarCurrent)}, expected "All projects"`,
    );
    check(waitingView.summaryStats === 4, `waiting summary stat cards ${waitingView.summaryStats} !== 4`);
    check(waitingView.watchVisible === true && waitingView.watchRows > 0, `waiting pipeline watch visible=${waitingView.watchVisible} rows=${waitingView.watchRows}`);
    check(waitingView.railBars > 0 && waitingView.railLegendItems === 3, `waiting rail stage bars=${waitingView.railBars} legend=${waitingView.railLegendItems}`);
    check(/E1/.test(waitingView.td13GateText ?? ""), `TD-13 gate chip ${JSON.stringify(waitingView.td13GateText)}`);
    check(
      zeroDuty !== null &&
        zeroDuty.emptyHidden === false &&
        zeroDuty.dutyHidden === false &&
        zeroDuty.listHidden === true &&
        zeroDuty.navPillHidden === true &&
        zeroDuty.cells.length === 3 &&
        zeroDuty.cells.find((c) => c.id === "p1")?.next?.startsWith("→ ") &&
        zeroDuty.cells.find((c) => c.id === "p2")?.next === "—" &&
        zeroDuty.sidebarBadges.every((b) => b.countHidden === false && b.waitingHidden === true),
      `zero-item duty board ${JSON.stringify(zeroDuty)}`,
    );
    check(m1.acceptance !== null, "the delivered human-mode card must be in the queue");
    // TP-0019 — an acceptance row states the act (Accept) and the ask (round +
    // acceptance count), both from fields the list wire already carries.
    check(m1.acceptance.reason === "Accept" && m1.acceptance.reasonKind === "acceptance", `acceptance reason ${m1.acceptance?.reason} (${m1.acceptance?.reasonKind})`);
    check(m1.acceptance.action === "Accept", `acceptance action ${m1.acceptance?.action}`);
    check(m1.acceptance.preview === "Round 1 · 2 acceptance items", `acceptance preview ${JSON.stringify(m1.acceptance?.preview)}`);
    check(m1.acceptance.actor === "elon", `acceptance row's actor ${m1.acceptance?.actor} — the assignee that delivered it`);
    check(m1.acceptance.since === "2026-10-01T00:00:00Z", `acceptance row's since ${m1.acceptance?.since} — the delivery instant`);
    check(m1.itemTask === "TD-13", `the row names ${m1.itemTask}, expected TD-13`);
    check(m1.actor === "linus" && m1.actorKind === "agent", `actor ${m1.actor} (${m1.actorKind}) — the card's assignee waits`);
    // `data-waiting-reason-kind` still carries the semantic state; the chip's
    // visible copy is the act.
    check(m1.reasonKind === "question", `reason kind ${m1.reasonKind}`);
    check(m1.reason === "Answer" && m1.action === "Answer", `question row action ${m1.reason} / ${m1.action}`);
    // The preview is the triggering comment's first sentence — and only that.
    check(m1.preview === "范围确认：这一版不做第 8 列。", `question preview ${JSON.stringify(m1.preview)}`);
    check(m1.task === "TD-13" && m1.taskTitleAttr === "TD-13", `task cell ${m1.task} / title ${m1.taskTitleAttr}`);
    check(m1.taskTitle === "Confirm the release scope before the cut", `task title ${m1.taskTitle}`);
    check(m1.itemSince === AWAITING_COMMENT_AT, `the row's since ${m1.itemSince} !== the triggering comment ${AWAITING_COMMENT_AT}`);
    check(m1.sinceDatetime === m1.itemSince, `stamp datetime ${m1.sinceDatetime} !== the row's own ${m1.itemSince}`);
    check(/^\d+[dhm] ago$/.test(m1.sinceText ?? ""), `stamp text ${m1.sinceText}`);
    check(m1.openLabel === "Answer TD-13", `opener aria-label ${m1.openLabel}`);
    check(m1.openText === "Answer", `opener visible label ${m1.openText}`);
    check(m1.headTitle === "Waiting on me", `head title ${m1.headTitle}`);
    // R15 ④ / TP-0661 — the header states what the view is as well as what it is called.
    check(
      m1.headSub === "Only what needs your reply, sign-off or acceptance — across all projects, oldest first.",
      `R15 ④ / TP-0661: head description ${JSON.stringify(m1.headSub)}`,
    );
    check(m1.headSubTag === "P", `R15 ④: the description is <${m1.headSubTag}>, expected <p>`);
    check(
      m1.headSubHooks.includes("data-i18n") && !m1.headSubHooks.some((name) => name.startsWith("data-waiting-")),
      `R15 ④: the description's hooks are ${JSON.stringify(m1.headSubHooks)} — a \`data-i18n\` seat and no \`data-waiting-*\` of its own`,
    );
    check(m1.headCount === "4 waiting on you", `head count ${m1.headCount}`);
    check(m1.headCountHidden === false, "a non-empty queue must show its tally");
    // TP-0018 — the row names the drawer tab its reason opens, and the intent is
    // one-shot: the board's later open of the same delivered card is Details.
    check(
      acceptanceOpen.state === "open" && acceptanceOpen.identifier === "TD-7",
      `the acceptance row opened ${acceptanceOpen.identifier} in state ${acceptanceOpen.state}`,
    );
    check(
      acceptanceOpen.selected.join(",") === "acceptance",
      `a delivered waiting row opened the drawer on ${acceptanceOpen.selected.join("/")}, expected acceptance`,
    );
    check(
      questionOpen.selected.join(",") === "activity",
      `the awaiting fixture opened the drawer on ${questionOpen.selected.join("/")} (${questionOpen.tabs} tabs, ${questionOpen.identifier}/${questionOpen.state}), expected activity`,
    );
    check(
      boardOpenTab.selected.join(",") === "details",
      `the board opened the delivered card on ${boardOpenTab.selected.join("/")} (${boardOpenTab.tabs} tabs, ${boardOpenTab.identifier}/${boardOpenTab.state}), expected details — a stale waiting intent`,
    );
    check(
      acceptanceClosed === "closed" && questionClosed === "closed",
      `Escape must close each waiting open (${acceptanceClosed} / ${questionClosed})`,
    );
    check(waitingView.current === "page", "the waiting nav item must carry aria-current");
    check(waitingView.viewVisible === true, "the waiting view must be visible");
    check(waitingView.boardHidden === true, "the board view must be hidden while the waiting view is up");
    check(waitingView.boardPainted === false, "the board view must not be painted while the waiting view is up");
    check(waitingView.emptyShown === false, "a non-empty view must not show the empty state");
    check(waitingView.filtersPainted === false, "the board's filter bar must stand down on the queue");

    // The in-flight list rules are answered inside the r9 section's own window
    // (the read is held open there), so their records are folded in here and
    // every declared rule is counted exactly once.
    // ---- R12x · B26 — the Activity view ---------------------------------------
    //
    // Authority: `design/activity/DESIGN-activity.md` §3 admission / §4 levels /
    // §5 folding / §6 interaction / §8 empty states, block contract
    // `design/BLOCKS.md` B26. These are the rules only a live DOM can answer —
    // routing, the count, the three filters, the fold's window, the boundary, the
    // keyboard and the drawer the rows land on. The static half of B26 lives in
    // the contract (`test/web/blocks.contract.mjs`).
    const b26Failures = [];
    const b26Check = (ok, message) => { if (!ok) b26Failures.push(message); };

    // TP-0090 — observe the selected-task backfill from Node. `page.on("request")`
    // is a Playwright hook (the page context cannot see its own fetches), and it
    // must be installed **before** the filter round below selects a task.
    const activityRequests = [];
    page.on("request", (request) => {
      if (/\/api\/v1\/activities(\?|$)/.test(request.url())) activityRequests.push(request.url());
    });

    /** BLOCKS.md B26's closed vocabulary — the 40 names, no more (sorted).
     *  R15 ① added the five the dropdown conversion needs (`filter-summary`,
     *  `filter-text`, `filter-option`, `filter-value`, `value`) and retired one
     *  (`filter-reset`); TP-0090 added `filter-search` for the Assignee/Task
     *  menus. `design/BLOCKS.md` B26 "Auxiliary hooks" is the record this list
     *  is read against. */
    const B26_HOOK_NAMES = [
      "actor", "at", "burst", "burst-count", "burst-count-label", "burst-item", "change", "day", "day-kind",
      "day-label", "detail", "empty", "empty-kind", "empty-reset", "feed", "filter", "filter-count",
      "filter-option", "filter-search", "filter-summary", "filter-text", "filter-value", "filters", "group", "line",
      "mark-read", "more", "open", "page", "row", "sentence", "task", "task-id", "task-title", "title",
      "unread", "unread-count", "unread-divider", "value", "view",
    ];

    // A press on a nav item used to answer with a toast; nothing may raise one now.
    const toastSeatsBefore = await page.evaluate(() => document.querySelectorAll("[data-toast-region] > *").length);
    await page.click('[data-nav-item="activity"]');
    await page.waitForTimeout(300);

    // The contract's own B26 rules, read here and nowhere else: the view is open
    // and the ledger has been read.
    const activityResults = await evaluateRuleSet(activityRules);

    const b26Rest = await page.evaluate(() => {
      const root = document.querySelector("[data-activity-view]");
      const rows = [...root.querySelectorAll("[data-activity-row]")];
      const days = [...root.querySelectorAll("[data-activity-day]")];
      const stampOf = (day) => day.querySelectorAll("[data-activity-row]").length;
      const within = (node) => {
        const owner = node.closest("[data-activity-day]");
        return owner !== null && days.includes(owner) ? 1 : 0;
      };
      const countText = root.querySelector("[data-activity-filter-count]")?.textContent?.trim() ?? "";
      const pill = document.querySelector('[data-nav-count="activity"]');
      return {
        rootHidden: root.hasAttribute("hidden"),
        rootPainted: root.getClientRects().length > 0,
        navCurrents: [...document.querySelectorAll("[data-nav] [data-nav-item][aria-current='page']")].map((el) => el.getAttribute("data-nav-item")),
        boardHidden: document.querySelector("[data-board-view]")?.hasAttribute("hidden") ?? null,
        listHidden: document.querySelector("[data-list]")?.hasAttribute("hidden") ?? null,
        // The other three views must stand down *visibly*. The board and the list
        // state it on the `hidden` attribute; the waiting view is `v-show`n, so
        // for it (and for all three) the reading that cannot be faked is "paints
        // nothing".
        waitingHidden: document.querySelector("[data-waiting-view]")?.hasAttribute("hidden") ?? null,
        waitingPainted: (document.querySelector("[data-waiting-view]")?.getClientRects().length ?? 0) > 0,
        boardPainted: (document.querySelector("[data-board-view]")?.getClientRects().length ?? 0) > 0,
        listPainted: (document.querySelector("[data-list]")?.getClientRects().length ?? 0) > 0,
        dayCount: days.length,
        dayKeys: days.map((day) => day.getAttribute("data-day")),
        dayKinds: days.map((day) => day.getAttribute("data-activity-day-kind")),
        dayRowCounts: days.map(stampOf),
        rowsOwnedByOneDay: rows.map(within),
        rowAts: rows.map((row) => row.getAttribute("data-at")),
        stampMatches: rows.map((row) => row.querySelector("[data-activity-at]")?.getAttribute("datetime") === row.getAttribute("data-at")),
        rowEvents: rows.map((row) => row.getAttribute("data-event")),
        rowTasks: rows.map((row) => row.getAttribute("data-task")),
        invisibleRows: rows.filter((row) => row.hasAttribute("hidden")).length,
        // C02's sibling invariant, in the form this view can hold it: two row
        // hooks are per-row state (`data-activity-unread` / `data-activity-burst`),
        // so uniformity is stated over the six *fields* every row must carry.
        incompleteRows: rows.filter(
          (row) =>
            row.querySelectorAll(":scope [data-activity-line] > [data-activity-actor]").length !== 1 ||
            row.querySelectorAll(":scope [data-activity-line] > .td-actor-badge").length !== 1 ||
            row.querySelectorAll(":scope [data-activity-sentence]").length !== 1 ||
            row.querySelectorAll(":scope [data-activity-task]").length !== 1 ||
            row.querySelectorAll(":scope [data-activity-task-id]").length !== 1 ||
            row.querySelectorAll(":scope [data-activity-task-title]").length !== 1 ||
            row.querySelectorAll(":scope [data-activity-at]").length !== 1 ||
            row.querySelectorAll(":scope [data-activity-open]").length !== 1 ||
            row.querySelectorAll(":scope [data-activity-detail]").length !== 1,
        ).length,
        dayPages: days.map((day) => day.getAttribute("data-activity-page")),
        linesOutsideRows: root.querySelectorAll("[data-activity-line]").length - rows.length,
        // §29.2 — the board's filter bar narrows cards, so it stands down with the
        // board area and comes back with it.
        filtersHidden: document.querySelector("[data-filters]")?.hasAttribute("hidden") ?? null,
        filtersPainted: (document.querySelector("[data-filters]")?.getClientRects().length ?? 0) > 0,
        // BLOCKS.md B26 fixes the view's `data-activity-*` vocabulary at 35 names
        // and says "no more": the closed list is what keeps two rounds from
        // inventing parallel hooks for one fact.
        hookNames: [...new Set([...root.outerHTML.matchAll(/data-activity-([a-z-]+)/g)].map((match) => match[1]))].sort(),
        countSentence: countText,
        countArg: root.querySelector("[data-activity-filter-count]")?.getAttribute("data-i18n-arg") ?? null,
        pillText: pill?.textContent?.trim() ?? null,
        pillHidden: pill?.hasAttribute("hidden") ?? null,
        unreadRows: rows.filter((row) => row.hasAttribute("data-activity-unread")).length,
        dividers: root.querySelectorAll("[data-activity-unread-divider]").length,
        dividerCount: root.querySelector("[data-activity-unread-count]")?.textContent?.trim() ?? null,
        dividerDay: root.querySelector("[data-activity-unread-divider]")?.closest("[data-activity-day]")?.getAttribute("data-day") ?? null,
        emptyShown: [...root.querySelectorAll("[data-activity-empty]")].filter((el) => !el.hasAttribute("hidden")).map((el) => el.getAttribute("data-activity-empty-kind")),
        projectEmptyPresent: root.querySelectorAll('[data-activity-empty][data-activity-empty-kind="project"]').length,
        filterEmptyReset: root.querySelectorAll('[data-activity-empty][data-activity-empty-kind="filter"] [data-activity-empty-reset]').length,
        footHidden: root.querySelector(".td-activity-foot")?.hasAttribute("hidden") ?? null,
        morePresent: root.querySelectorAll("[data-activity-more]").length,
        lineHeight: (() => {
          const line = root.querySelector("[data-activity-row] [data-activity-line]");
          return line ? getComputedStyle(line).height : null;
        })(),
        detailTags: [...root.querySelectorAll("[data-activity-detail]")].map((el) => el.tagName),
        toastSeats: document.querySelectorAll("[data-toast-region] > *").length,
      };
    });

    // §5 — the fold: one row for a run of edits, its count equal to the members it
    // holds, and every member inside the five-minute window.
    const b26Burst = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-activity-row][data-activity-burst]")];
      const row = rows[0];
      if (!row) return { rows: 0 };
      const members = [...row.querySelectorAll("[data-activity-burst-item]")];
      const at = new Date(row.getAttribute("data-at")).getTime();
      const badge = row.querySelector("[data-activity-burst-count]");
      return {
        rows: rows.length,
        label: badge?.textContent?.trim() ?? null,
        value: badge?.getAttribute("data-activity-burst-count") ?? null,
        labelCount: row.querySelector("[data-activity-burst-count-label]")?.textContent?.trim() ?? null,
        members: members.length,
        memberSpanMs: members.length === 0 ? null : Math.max(...members.map((member) => Math.abs(new Date(member.getAttribute("data-at")).getTime() - at))),
        memberActors: [...new Set(members.map((member) => member.closest("[data-activity-row]").getAttribute("data-actor")))],
        memberTask: members[0]?.closest("[data-activity-row]")?.getAttribute("data-task") ?? null,
        rowActor: row.getAttribute("data-actor"),
        rowTask: row.getAttribute("data-task"),
        rowGroup: row.getAttribute("data-activity-group"),
        memberKinds: members.map((member) => member.getAttribute("data-activity-change")),
      };
    });

    // §4 L3 — opening a row's detail must not reflow the feed: the panel is
    // attached to the row, not laid out under it.
    const b26Detail = await page.evaluate(async () => {
      const root = document.querySelector("[data-activity-view]");
      const feed = root.querySelector("[data-activity-feed]");
      const row = [...root.querySelectorAll("[data-activity-row]")].find((el) => el.querySelector("[data-activity-change]"));
      const before = { scroll: feed.scrollHeight, body: document.documentElement.scrollHeight };
      row.querySelector("[data-activity-detail]")?.setAttribute("open", "");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const panel = row.querySelector(".td-activity-changes");
      const after = { scroll: feed.scrollHeight, body: document.documentElement.scrollHeight };
      const style = panel ? getComputedStyle(panel) : null;
      const out = {
        lines: row.querySelectorAll("[data-activity-change]").length,
        position: style?.position ?? null,
        display: style?.display ?? null,
        reflowedFeed: after.scroll !== before.scroll,
        reflowedBody: after.body !== before.body,
        negativeLeft: panel ? panel.getBoundingClientRect().left < 0 : null,
      };
      row.querySelector("[data-activity-detail]")?.removeAttribute("open");
      return out;
    });

    // §6 — the three controls (Assignee · Event · Task) narrow, the count follows
    // the rows, and the address bar shadows the two address slots.
    const b26Filters = await page.evaluate(async () => {
      // R15 ① — a filter is a press on a dropdown row now, not `select.value`
      // plus a synthetic `change`: open the control's own panel, press the row
      // the domain names, and let the control's document click handler close it.
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const press = async (host, rowSelector) => {
        host.querySelector("summary")?.click();
        await sleep(40);
        host.querySelector(rowSelector)?.click();
        await sleep(70);
      };
      const SLOTS = ["assignee", "event", "task"];
      const set = async (slot, value) =>
        press(document.querySelector(`[data-activity-filter="${slot}"]`), `[data-activity-filter-option][data-activity-value="${value}"]`);
      const read = () => {
        const root = document.querySelector("[data-activity-view]");
        const rows = [...root.querySelectorAll("[data-activity-row]")].filter((row) => !row.hasAttribute("hidden"));
        return {
          rows: rows.length,
          kinds: [...new Set(rows.map((row) => row.getAttribute("data-assignee-kind")))],
          groups: [...new Set(rows.map((row) => row.getAttribute("data-activity-group")))],
          tasks: [...new Set(rows.map((row) => row.getAttribute("data-task")))],
          count: root.querySelector("[data-activity-filter-count]")?.textContent?.trim() ?? "",
          // R16 §4.4 — the feed's payload moved from the fragment to the query,
          // so the shadow these assertions read is `location.search`.
          search: globalThis.location.search,
          empty: [...root.querySelectorAll("[data-activity-empty]")].filter((el) => !el.hasAttribute("hidden")).map((el) => el.getAttribute("data-activity-empty-kind")),
          dayCount: root.querySelectorAll("[data-activity-day]").length,
          triggers: SLOTS.map((slot) => root.querySelector(`[data-activity-filter="${slot}"] [data-activity-filter-text]`)?.textContent?.trim() ?? null),
          values: SLOTS.map((slot) => root.querySelector(`[data-activity-filter="${slot}"]`)?.getAttribute("data-activity-filter-value") ?? null),
          // One chosen row per control (each control's own `aria-current`), read
          // through the control rather than document-wide so the three do not
          // blur into one list.
          currents: SLOTS.map(
            (slot) =>
              root
                .querySelector(`[data-activity-filter="${slot}"] [data-activity-filter-option][aria-current="true"]`)
                ?.getAttribute("data-activity-value") ?? null,
          ),
          // The board's own priority and shared assignee conditions, read from
          // this same window: the two Clear controls must not touch each other's
          // bar (§2.4, C12), while Assignee is deliberately shared (TP-0090).
          boardPriority: document.querySelector("[data-filter-priority]")?.getAttribute("data-filter-priority-value") ?? null,
          boardAssignee: document.querySelector("[data-filter-assignee]")?.getAttribute("data-filter-assignee-value") ?? null,
        };
      };
      const assigneeControl = document.querySelector('[data-activity-filter="assignee"]');
      const out = { before: read() };
      assigneeControl.querySelector("summary")?.click();
      await sleep(60);
      out.openPanel = {
        open: assigneeControl.hasAttribute("open"),
        painted: (assigneeControl.querySelector('[data-activity-filter-option][data-activity-value="agent"]')?.getClientRects().length ?? 0) > 0,
        text: assigneeControl.querySelector("[data-activity-filter-text]")?.textContent?.trim() ?? null,
        dismiss: assigneeControl.hasAttribute("data-dismiss-on-outside"),
        focused: document.activeElement?.hasAttribute("data-activity-filter-search") ?? false,
        search: assigneeControl.querySelector("[data-activity-filter-search]")?.value ?? null,
      };
      // …the panel really paints, so close it again before the rounds below.
      assigneeControl.querySelector("summary")?.click();
      await sleep(60);
      out.closedAgain = assigneeControl.hasAttribute("open");
      // A board filter in force for the whole round: the activity Clear must
      // leave it exactly where it was.
      await press(document.querySelector("[data-filter-priority]"), '[data-filter-priority-option][data-priority-value="urgent"]');
      await set("assignee", "agent");
      out.agent = read();
      await set("event", "delivery");
      out.agentDelivery = read();
      await set("assignee", "all");
      await set("event", "all");
      await set("task", "TD-6");
      out.task = read();
      await set("task", "all");
      // A filter that matches nothing: a task with no delivery of its own.
      await set("event", "delivery");
      await set("task", "TD-7");
      out.emptyMatch = read();
      // The empty state's own button is the way back.
      document.querySelector('[data-activity-empty][data-activity-empty-kind="filter"] [data-activity-empty-reset]')?.click();
      await sleep(80);
      out.afterReset = read();
      // R15 ③/④ — the bar's Clear is B04's own control: the two activity slots
      // go back to `all`, the shared assignee goes back to `all` (TP-0090 — the
      // control is visible on this bar), the board's priority condition is
      // untouched, and the board's own confirmation toast is raised here too.
      await set("event", "delivery");
      out.beforeClear = read();
      const clear = document.querySelector("[data-activity-filters] [data-filter-clear]");
      out.clearHook = clear !== null;
      clear?.click();
      await sleep(80);
      out.afterClear = read();
      out.toastAfterClear = [...document.querySelectorAll("[data-toast-region] > *")].map((el) => el.textContent.trim());
      // …and back to the resting board condition for the sections after this one.
      await press(document.querySelector("[data-filter-priority]"), '[data-filter-priority-option][data-priority-value="all"]');
      out.afterBoardRestore = read();
      return out;
    });

    // TP-0090 — the two searchable menus (Assignee · Task). Node-side because
    // `page.fill` drives the real input; `activityRequests` above observes the
    // backfill from outside the page.
    const b26SearchCount = await page.evaluate(() => document.querySelectorAll("[data-activity-filter-search]").length);
    await page.click('[data-activity-filter="assignee"] summary');
    await page.waitForTimeout(80);
    const b26SearchAssigneeOpen = await page.evaluate(() => ({
      focused: document.activeElement?.hasAttribute("data-activity-filter-search") ?? false,
      value: document.querySelector('[data-activity-filter="assignee"] [data-activity-filter-search]')?.value ?? null,
      rows: document.querySelectorAll("[data-activity-row]:not([hidden])").length,
    }));
    await page.fill('[data-activity-filter="assignee"] [data-activity-filter-search]', "jo");
    await page.waitForTimeout(80);
    const b26SearchAssigneeMenu = await page.evaluate(() => {
      const options = [...document.querySelectorAll('[data-activity-filter="assignee"] [data-activity-filter-option]')];
      return {
        values: options.map((el) => el.getAttribute("data-activity-value")),
        active: options.findIndex((el) => el.getAttribute("data-filter-active") === "true"),
        rows: document.querySelectorAll("[data-activity-row]:not([hidden])").length,
      };
    });
    await page.keyboard.press("Enter");
    await page.waitForTimeout(160);
    const b26SearchAssignee = await page.evaluate(() => {
      const root = document.querySelector("[data-activity-view]");
      const rows = [...root.querySelectorAll("[data-activity-row]")].filter((row) => !row.hasAttribute("hidden"));
      return {
        value: root.querySelector('[data-activity-filter="assignee"]')?.getAttribute("data-activity-filter-value") ?? null,
        trigger: root.querySelector('[data-activity-filter="assignee"] [data-activity-filter-text]')?.textContent?.trim() ?? null,
        actors: [...new Set(rows.map((row) => row.getAttribute("data-actor")))],
        rows: rows.length,
        count: root.querySelector("[data-activity-filter-count]")?.textContent?.trim() ?? null,
        search: globalThis.location.search,
      };
    });

    await page.click('[data-activity-filter="task"] summary');
    await page.waitForTimeout(80);
    const b26SearchTaskResting = await page.evaluate(() => ({
      value: document.querySelector('[data-activity-filter="task"] [data-activity-filter-search]')?.value ?? null,
      rows: document.querySelectorAll("[data-activity-row]:not([hidden])").length,
    }));
    await page.fill('[data-activity-filter="task"] [data-activity-filter-search]', "scroll");
    await page.waitForTimeout(80);
    const b26SearchTaskMenu = await page.evaluate(() => {
      const options = [...document.querySelectorAll('[data-activity-filter="task"] [data-activity-filter-option]')];
      return {
        values: options.map((el) => el.getAttribute("data-activity-value")),
        active: options.findIndex((el) => el.getAttribute("data-filter-active") === "true"),
        rows: document.querySelectorAll("[data-activity-row]:not([hidden])").length,
      };
    });
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);
    const b26SearchTask = await page.evaluate(() => {
      const root = document.querySelector("[data-activity-view]");
      const rows = [...root.querySelectorAll("[data-activity-row]")].filter((row) => !row.hasAttribute("hidden"));
      return {
        value: root.querySelector('[data-activity-filter="task"]')?.getAttribute("data-activity-filter-value") ?? null,
        trigger: root.querySelector('[data-activity-filter="task"] [data-activity-filter-text]')?.textContent?.trim() ?? null,
        tasks: [...new Set(rows.map((row) => row.getAttribute("data-task")))],
        rows: rows.length,
        distinct: new Set(rows.map((row) => `${row.getAttribute("data-task")}|${row.getAttribute("data-at")}|${row.getAttribute("data-event")}`)).size,
        search: globalThis.location.search,
      };
    });
    const taskRequests = () => activityRequests.filter((url) => /[?&]task_id=td_TD_6(?:&|$)/.test(url)).length;
    const b26SearchBackfill = { first: taskRequests() };

    // Re-selecting the same task is the cache: switch to All tasks and back,
    // through the controls, and no second task_id request is made.
    await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const host = document.querySelector('[data-activity-filter="task"]');
      if (!host.hasAttribute("open")) {
        host.querySelector("summary")?.click();
        await sleep(40);
      }
      host.querySelector('[data-activity-filter-option][data-activity-value="all"]')?.click();
      await sleep(80);
    });
    await page.click('[data-activity-filter="task"] summary');
    await page.fill('[data-activity-filter="task"] [data-activity-filter-search]', "scroll");
    await page.waitForTimeout(60);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(250);
    b26SearchBackfill.second = taskRequests();

    // Escape closes, and a reopen starts from the empty query / full list.
    await page.click('[data-activity-filter="task"] summary');
    await page.fill('[data-activity-filter="task"] [data-activity-filter-search]', "zzz");
    await page.waitForTimeout(60);
    const b26SearchNarrowed = await page.evaluate(
      () => document.querySelectorAll('[data-activity-filter="task"] [data-activity-filter-option]').length,
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
    const b26SearchEscaped = await page.evaluate(
      () => document.querySelector('[data-activity-filter="task"]')?.hasAttribute("open") ?? null,
    );
    await page.click('[data-activity-filter="task"] summary');
    await page.waitForTimeout(80);
    const b26SearchReopened = await page.evaluate(() => ({
      value: document.querySelector('[data-activity-filter="task"] [data-activity-filter-search]')?.value ?? null,
      options: document.querySelectorAll('[data-activity-filter="task"] [data-activity-filter-option]').length,
    }));

    // Back to the resting controls for the sections after this one.
    await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const press = async (slot, value) => {
        const host = document.querySelector(`[data-activity-filter="${slot}"]`);
        if (!host.hasAttribute("open")) {
          host.querySelector("summary")?.click();
          await sleep(40);
        }
        host.querySelector(`[data-activity-filter-option][data-activity-value="${value}"]`)?.click();
        await sleep(80);
      };
      await press("task", "all");
      await press("assignee", "all");
      document.activeElement?.blur?.();
    });

    // §6 — `j` / `k` walk the visible rows' open buttons. The presses go through
    // the real keyboard (not a synthetic event on `document`), so the walk starts
    // from the element the browser actually has focused — which is what the
    // handler reads.
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press("j");
    await page.waitForTimeout(80);
    const keyFirst = await page.evaluate(() => ({
      open: document.activeElement?.getAttribute("data-activity-open") ?? null,
      label: document.activeElement?.getAttribute("aria-label") ?? null,
    }));
    await page.keyboard.press("j");
    await page.waitForTimeout(80);
    const keySecond = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? null);
    await page.keyboard.press("k");
    await page.waitForTimeout(80);
    const keyBack = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? null);
    const b26Keys = {
      first: keyFirst.open,
      firstLabel: keyFirst.label,
      second: keySecond,
      back: keyBack,
      wrappable: keyFirst.label !== null && keySecond !== null && keyFirst.label !== keySecond && keyFirst.label === keyBack,
    };

    // §6 — one number, three readers: the pill, the boundary and its count.
    const b26Read = await page.evaluate(async () => {
      const root = document.querySelector("[data-activity-view]");
      const read = () => ({
        unreadRows: root.querySelectorAll("[data-activity-row][data-activity-unread]").length,
        dividers: root.querySelectorAll("[data-activity-unread-divider]").length,
        dividerCount: root.querySelector("[data-activity-unread-count]")?.textContent?.trim() ?? null,
        pillHidden: document.querySelector('[data-nav-count="activity"]')?.hasAttribute("hidden") ?? null,
        pillText: document.querySelector('[data-nav-count="activity"]')?.textContent?.trim() ?? null,
        count: root.querySelector("[data-activity-filter-count]")?.textContent?.trim() ?? "",
      });
      const before = read();
      root.querySelector("[data-activity-mark-read]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { before, after: read() };
    });

    // B26.6 — `Load older` unfolds the next page of day groups and retires.
    const b26Older = await page.evaluate(async () => {
      const root = document.querySelector("[data-activity-view]");
      const foot = root.querySelector(".td-activity-foot");
      const read = () => ({
        days: root.querySelectorAll("[data-activity-day]").length,
        rows: root.querySelectorAll("[data-activity-row]").length,
        footHidden: foot.hasAttribute("hidden"),
        pages: [...root.querySelectorAll("[data-activity-day]")].map((day) => day.getAttribute("data-activity-page")),
      });
      const before = read();
      root.querySelector("[data-activity-more]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { before, after: read() };
    });

    // §6 / F2 — a row opens the board's own drawer (B09), and the task anchor is
    // the row's second way into the same drawer: pressing it opens it **in place**,
    // so the view stays the activity view. (It used to route back to the board.)
    const b26Drawer = await page.evaluate(async () => {
      const root = document.querySelector("[data-activity-view]");
      const row = root.querySelector("[data-activity-row]");
      const identifier = row.getAttribute("data-task");
      row.querySelector("[data-activity-open]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 250));
      const drawer = document.querySelector("[data-detail-drawer]");
      const opened = {
        state: drawer?.getAttribute("data-state") ?? null,
        identifier: drawer?.getAttribute("data-identifier") ?? null,
        rows: root.querySelectorAll("[data-activity-row]").length,
      };
      return { identifier, opened };
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    const b26Link = await page.evaluate(() => {
      const root = document.querySelector("[data-activity-view]");
      const link = root.querySelector("[data-activity-task]");
      const href = link.getAttribute("href");
      link.click();
      return { href };
    });
    await page.waitForTimeout(250);
    const b26AfterLink = await page.evaluate(() => {
      const drawer = document.querySelector("[data-detail-drawer]");
      return {
        feedView: document.querySelector("[data-activity-view]")?.hasAttribute("hidden") === false,
        boardView: document.querySelector("[data-board-view]")?.hasAttribute("hidden") === false,
        drawerState: drawer?.getAttribute("data-state") ?? null,
        identifier: drawer?.getAttribute("data-identifier") ?? null,
      };
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);

    // TP-0037 — a row names its landing: the tab it opens and, for a comment or
    // a delivery, the entry the drawer should focus. TD-1 is `in_progress`, so
    // its status default is Details; landing on Activity proves the intent won.
    // The address guard (R5 / fidelity-r16 C13) rides every landing: the row
    // must not write the URL or push history.
    const b26UrlBefore = await page.evaluate(() => ({
      where: `${location.pathname}${location.search}${location.hash}`,
      history: history.length,
    }));
    const b26LandingComment = await page.evaluate(async () => {
      const row = document.querySelector('[data-activity-row][data-task="TD-1"][data-event="comment"]');
      row?.querySelector("[data-activity-line]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const drawer = document.querySelector("[data-detail-drawer]");
      const active = document.activeElement;
      const ringed = document.querySelector("[data-detail-focus]");
      const style = ringed ? getComputedStyle(ringed) : null;
      return {
        drawerState: drawer?.getAttribute("data-state") ?? null,
        identifier: drawer?.getAttribute("data-identifier") ?? null,
        activityOpen: drawer?.querySelector('[data-detail-panel="activity"]')?.hasAttribute("hidden") === false,
        detailsOpen: drawer?.querySelector('[data-detail-panel="details"]')?.hasAttribute("hidden") === false,
        activeComment: active?.getAttribute("data-detail-comment-id") ?? null,
        ringComment: ringed?.getAttribute("data-detail-comment-id") ?? null,
        outlineWidth: style?.outlineWidth ?? null,
        outlineStyle: style?.outlineStyle ?? null,
        boxShadow: style?.boxShadow ?? null,
        pageScroll: document.scrollingElement?.scrollTop ?? null,
        where: `${location.pathname}${location.search}${location.hash}`,
        history: history.length,
      };
    });
    b26Check(
      b26LandingComment.drawerState === "open" && b26LandingComment.identifier === "TD-1",
      `TP-0037: a comment row must open TD-1, saw ${JSON.stringify(b26LandingComment)}`,
    );
    b26Check(
      b26LandingComment.activityOpen && !b26LandingComment.detailsOpen,
      `TP-0037: a comment row must land Activity (detailsOpen=${b26LandingComment.detailsOpen})`,
    );
    b26Check(
      b26LandingComment.activeComment === "cm-4" && b26LandingComment.ringComment === "cm-4",
      `TP-0037: the comment row must focus and ring cm-4, saw active=${b26LandingComment.activeComment} ring=${b26LandingComment.ringComment}`,
    );
    b26Check(
      b26LandingComment.outlineWidth === "2px" &&
        b26LandingComment.outlineStyle === "solid" &&
        b26LandingComment.boxShadow !== "none",
      `TP-0037: the focused entry must wear the ring, saw ${b26LandingComment.outlineWidth}/${b26LandingComment.outlineStyle}/${b26LandingComment.boxShadow}`,
    );
    b26Check(b26LandingComment.pageScroll === 0, `TP-0037: landing must not scroll the page, saw ${b26LandingComment.pageScroll}`);
    // R5 (review must-fix #2) — the landing writes nothing to the address or the
    // session history. This fails the moment `openDetail` learns to push or
    // replace a URL.
    b26Check(
      b26LandingComment.where === b26UrlBefore.where && b26LandingComment.history === b26UrlBefore.history,
      `TP-0037: a comment landing must not write the URL/history, saw ${b26UrlBefore.where}/${b26UrlBefore.history} → ${b26LandingComment.where}/${b26LandingComment.history}`,
    );

    // Blur clears the ring without moving the tab.
    const b26LandingBlur = await page.evaluate(async () => {
      document.activeElement?.blur();
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {
        rings: document.querySelectorAll("[data-detail-focus]").length,
        activityOpen: document
          .querySelector("[data-detail-drawer]")
          ?.querySelector('[data-detail-panel="activity"]')?.hasAttribute("hidden") === false,
      };
    });
    b26Check(
      b26LandingBlur.rings === 0 && b26LandingBlur.activityOpen,
      `TP-0037: blur must clear the ring and leave the tab, saw ${JSON.stringify(b26LandingBlur)}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);

    // A delivery row lands Reports on the report it names.
    const b26UrlBeforeDelivery = await page.evaluate(() => ({
      where: `${location.pathname}${location.search}${location.hash}`,
      history: history.length,
    }));
    const b26LandingDelivery = await page.evaluate(async () => {
      const row = document.querySelector('[data-activity-row][data-task="TD-5"][data-event="delivery"]');
      row?.querySelector("[data-activity-line]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const drawer = document.querySelector("[data-detail-drawer]");
      return {
        identifier: drawer?.getAttribute("data-identifier") ?? null,
        reportsOpen: drawer?.querySelector('[data-detail-panel="reports"]')?.hasAttribute("hidden") === false,
        activeReport: document.activeElement?.getAttribute("data-dv-report-id") ?? null,
        where: `${location.pathname}${location.search}${location.hash}`,
        history: history.length,
      };
    });
    b26Check(
      b26LandingDelivery.identifier === "TD-5" &&
        b26LandingDelivery.reportsOpen &&
        b26LandingDelivery.activeReport === "rp-2",
      `TP-0037: a delivery row must focus its report, saw ${JSON.stringify(b26LandingDelivery)}`,
    );
    b26Check(
      b26LandingDelivery.where === b26UrlBeforeDelivery.where &&
        b26LandingDelivery.history === b26UrlBeforeDelivery.history,
      `TP-0037: a delivery landing must not write the URL/history, saw ${b26UrlBeforeDelivery.where}/${b26UrlBeforeDelivery.history} → ${b26LandingDelivery.where}/${b26LandingDelivery.history}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);

    // A delivery row whose report is not loaded still lands Reports and says so
    // once. `act-16` is `report_waived` on TD-12 with no report row to find.
    const b26LandingMissing = await page.evaluate(async () => {
      const row = document.querySelector('[data-activity-row][data-task="TD-12"][data-event="delivery"]');
      row?.querySelector("[data-activity-line]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const drawer = document.querySelector("[data-detail-drawer]");
      return {
        identifier: drawer?.getAttribute("data-identifier") ?? null,
        reportsOpen: drawer?.querySelector('[data-detail-panel="reports"]')?.hasAttribute("hidden") === false,
        rings: document.querySelectorAll("[data-detail-focus]").length,
        toasts: [...document.querySelectorAll("[data-toast-region] [data-toast]")].map((el) => el.textContent.trim()),
      };
    });
    b26Check(
      b26LandingMissing.identifier === "TD-12" &&
        b26LandingMissing.reportsOpen &&
        b26LandingMissing.rings === 0 &&
        b26LandingMissing.toasts.includes("That entry is older than the loaded history."),
      `TP-0037: a missing report must land Reports with one info toast, saw ${JSON.stringify(b26LandingMissing)}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);

    // Every other row states Details explicitly — never the awaiting fallback.
    const b26LandingStatus = await page.evaluate(async () => {
      const row = document.querySelector('[data-activity-row][data-task="TD-3"][data-event="status"]');
      row?.querySelector("[data-activity-line]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const drawer = document.querySelector("[data-detail-drawer]");
      return {
        identifier: drawer?.getAttribute("data-identifier") ?? null,
        detailsOpen: drawer?.querySelector('[data-detail-panel="details"]')?.hasAttribute("hidden") === false,
        rings: document.querySelectorAll("[data-detail-focus]").length,
      };
    });
    b26Check(
      b26LandingStatus.identifier === "TD-3" &&
        b26LandingStatus.detailsOpen &&
        b26LandingStatus.rings === 0,
      `TP-0037: a status row must land Details with no ring, saw ${JSON.stringify(b26LandingStatus)}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);

    // The press no longer leaves the feed, so the geometry sweep below is already
    // on the surface it means to measure — there is no view to step back into.

    // §7 / §9 — no sideways overflow with the feed open, at the five review tiers.
    const b26ViewportFailures = [];
    for (const width of [1512, 1240, 980, 760, 430]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(180);
      const overflow = await page.evaluate(() => {
        const de = document.documentElement;
        return { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth };
      });
      if (overflow.scrollWidth > overflow.clientWidth + 1) {
        b26ViewportFailures.push(`activity view overflows at ${width}: ${overflow.scrollWidth} > ${overflow.clientWidth}`);
      }
      if (width <= 760) {
        const orderCheck = await page.evaluate(() => {
          const line = document.querySelector("[data-activity-view] [data-activity-row] [data-activity-line]");
          if (!line) return null;
          const ord = (sel) => Number(getComputedStyle(line.querySelector(sel)).order);
          return {
            actor: ord("[data-activity-actor]"),
            badge: ord(".td-actor-badge"),
            sentence: ord("[data-activity-sentence]"),
          };
        });
        if (!orderCheck || !(orderCheck.actor < orderCheck.badge && orderCheck.badge < orderCheck.sentence)) {
          b26ViewportFailures.push(`activity narrow order at ${width}: ${JSON.stringify(orderCheck)}`);
        }
      }
    }
    await page.setViewportSize({ width: 1512, height: 900 });
    await page.waitForTimeout(150);

    // §9.1 — the view's copy comes from the one catalogue, and a language switch
    // translates it (no bare key may survive anywhere in the view).
    await page.evaluate(() => document.querySelector('[data-lang-option="zh"]')?.click());
    await page.waitForTimeout(200);
    const b26Zh = await page.evaluate(() => {
      const root = document.querySelector("[data-activity-view]");
      return {
        title: root.querySelector("[data-activity-title]")?.textContent?.trim() ?? null,
        day: root.querySelector("[data-activity-day-label]")?.textContent?.trim() ?? null,
        openLabel: root.querySelector("[data-activity-open]")?.getAttribute("aria-label") ?? null,
        keyText: [...root.querySelectorAll("[data-i18n]")].filter((el) => el.textContent.trim() === el.getAttribute("data-i18n")).length,
        // R15 ①/③/⑤ — the converted controls' copy is the catalogue's, so a
        // language switch re-states every trigger (they carry no `data-i18n` seat
        // of their own, the way the board's label and status triggers do not)
        // and the activity bar's own accessible name is the dedicated word.
        activityTriggers: ["assignee", "event", "task"].map(
          (slot) => root.querySelector(`[data-activity-filter="${slot}"] [data-activity-filter-text]`)?.textContent?.trim() ?? null,
        ),
        assigneeSearch: root.querySelector('[data-activity-filter="assignee"] [data-activity-filter-search]')?.getAttribute("aria-label") ?? null,
        taskSearch: root.querySelector('[data-activity-filter="task"] [data-activity-filter-search]')?.getAttribute("aria-label") ?? null,
        activityBarLabel: root.querySelector("[data-activity-filters]")?.getAttribute("aria-label") ?? null,
        clearText: root.querySelector("[data-activity-filters] [data-filter-clear]")?.textContent?.trim() ?? null,
        boardTriggers: ["[data-filter-assignee-text]", "[data-filter-priority-text]"].map(
          (selector) => document.querySelector(selector)?.textContent?.trim() ?? null,
        ),
        waitingSub: document.querySelector("[data-waiting-head] p")?.textContent?.trim() ?? null,
        // TP-0019 — the zh rename covers acceptance as well as answering, the
        // heading and the nav name stay one string, and the chip's act is the
        // catalogue's zh word (not an English literal).
        waitingTitle: document.querySelector("[data-waiting-title]")?.textContent?.trim() ?? null,
        waitingNav: document.querySelector('[data-nav-item="waiting"] [data-side-text]')?.textContent?.trim() ?? null,
        waitingAction: document.querySelector('[data-waiting-item][data-task="TD-13"] [data-waiting-action]')?.textContent?.trim() ?? null,
      };
    });
    await page.evaluate(() => document.querySelector('[data-lang-option="en"]')?.click());
    await page.waitForTimeout(200);
    const b26En = await page.evaluate(() => {
      const root = document.querySelector("[data-activity-view]");
      return {
        title: root.querySelector("[data-activity-title]")?.textContent?.trim() ?? null,
        openLabel: root.querySelector("[data-activity-open]")?.getAttribute("aria-label") ?? null,
      };
    });

    const noiseEvents = [
      "task_heartbeat",
      "session_registered",
      "session_closed",
      "progress",
      "label_gc",
      "project_created",
      "project_updated",
      "attachment_updated",
      "import_completed",
    ];
    b26Check(b26Rest.rootHidden === false, "the activity view must not be hidden after its nav press");
    b26Check(b26Rest.rootPainted === true, "the activity view must be painted");
    b26Check(b26Rest.navCurrents.length === 1 && b26Rest.navCurrents[0] === "activity", `nav current ${b26Rest.navCurrents.join(",")}`);
    b26Check(
      b26Rest.boardHidden === true && b26Rest.listHidden === true && !b26Rest.boardPainted && !b26Rest.listPainted && !b26Rest.waitingPainted,
      `board/list/waiting must all stand down (painted ${b26Rest.boardPainted}/${b26Rest.listPainted}/${b26Rest.waitingPainted})`,
    );
    b26Check(b26Rest.toastSeats === toastSeatsBefore, "the nav press must not raise a toast");
    b26Check(b26Rest.dayCount >= 3, `day groups ${b26Rest.dayCount} < 3`);
    b26Check(b26Rest.dayKeys.every((key, index) => index === 0 || key < b26Rest.dayKeys[index - 1]), `day keys not strictly decreasing: ${b26Rest.dayKeys.join(",")}`);
    b26Check(b26Rest.rowAts.every((at, index) => index === 0 || at <= b26Rest.rowAts[index - 1]), "rows must be newest-first in document order");
    b26Check(b26Rest.rowsOwnedByOneDay.every((count) => count === 1), "every row must sit inside exactly one day group");
    b26Check(b26Rest.stampMatches.every(Boolean), "each row's visible stamp must equal its own data-at");
    b26Check(b26Rest.detailTags.every((tag) => tag === "DETAILS"), "the row detail must be a native <details>");
    b26Check(b26Rest.rowEvents.every((event) => !noiseEvents.includes(event)), `noise reached the feed: ${b26Rest.rowEvents.join(",")}`);
    b26Check(b26Rest.invisibleRows === 0, `${b26Rest.invisibleRows} rows are hidden without a filter`);
    b26Check(b26Rest.incompleteRows === 0, `${b26Rest.incompleteRows} rows are missing one of their six fields`);
    b26Check(b26Rest.linesOutsideRows === 0, `${b26Rest.linesOutsideRows} [data-activity-line] nodes sit outside a row`);
    b26Check(b26Rest.dayPages.every((page) => Number(page) === 1), `day pages before \`Load older\`: ${b26Rest.dayPages.join(",")}`);
    b26Check(
      JSON.stringify(b26Rest.hookNames) === JSON.stringify(B26_HOOK_NAMES),
      `the view's data-activity-* vocabulary drifted: ${b26Rest.hookNames.filter((n) => !B26_HOOK_NAMES.includes(n)).join(",") || "—"} extra, ${B26_HOOK_NAMES.filter((n) => !b26Rest.hookNames.includes(n)).join(",") || "—"} missing`,
    );
    b26Check(b26Rest.filtersHidden === true && !b26Rest.filtersPainted, "the board's filter bar must stand down on the feed");
    b26Check(b26Rest.countSentence === `${b26Rest.dayRowCounts.reduce((sum, n) => sum + n, 0)} entries`, `count sentence ${b26Rest.countSentence}`);
    b26Check(b26Rest.countArg === String(b26Rest.dayRowCounts.reduce((sum, n) => sum + n, 0)), `count arg ${b26Rest.countArg}`);
    b26Check(b26Rest.pillText === String(b26Rest.unreadRows), `pill ${b26Rest.pillText} !== unread rows ${b26Rest.unreadRows}`);
    b26Check(b26Rest.pillHidden === false, "a non-zero unread count must not be hidden");
    b26Check(b26Rest.dividers === 1, `unread dividers ${b26Rest.dividers} !== 1`);
    b26Check(b26Rest.dividerCount === b26Rest.pillText, `divider count ${b26Rest.dividerCount} !== pill ${b26Rest.pillText}`);
    b26Check(b26Rest.emptyShown.length === 0, `an empty state is showing on a full ledger: ${b26Rest.emptyShown.join(",")}`);
    b26Check(b26Rest.projectEmptyPresent === 1 && b26Rest.filterEmptyReset === 1, "both empty states must exist, the filter one holding its reset");
    b26Check(b26Rest.morePresent === 1, "`Load older` must exist");
    b26Check(b26Rest.footHidden === false, "`Load older` must be offered while a page is unread");
    b26Check(b26Rest.lineHeight === "30px", `row height ${b26Rest.lineHeight} !== 30px`);
    b26Check(b26Burst.rows === 1, `burst rows ${b26Burst.rows} !== 1`);
    b26Check(b26Burst.label === `×${b26Burst.members}`, `burst label ${b26Burst.label} vs ${b26Burst.members} members`);
    b26Check(b26Burst.value === String(b26Burst.members), `burst attribute ${b26Burst.value} vs ${b26Burst.members} members`);
    b26Check((b26Burst.labelCount ?? "").startsWith(String(b26Burst.members)), `burst summary ${b26Burst.labelCount}`);
    b26Check(b26Burst.members >= 2, `a burst must fold at least two rows, got ${b26Burst.members}`);
    b26Check(b26Burst.memberSpanMs !== null && b26Burst.memberSpanMs <= 5 * 60_000, `burst window ${b26Burst.memberSpanMs}ms exceeds five minutes`);
    b26Check(b26Burst.memberTask === b26Burst.rowTask && b26Burst.memberActors.every((actor) => actor === b26Burst.rowActor), "a burst may only fold one actor's edits on one task");
    b26Check(b26Burst.rowGroup === "meta", `a folded row's group must be meta, got ${b26Burst.rowGroup}`);
    b26Check(b26Detail.lines >= 1, "an opened row must show its changes");
    b26Check(b26Detail.position === "absolute", `the change panel must be positioned, got ${b26Detail.position}`);
    b26Check(b26Detail.display !== "none", "an opened panel must be displayed");
    b26Check(b26Detail.reflowedFeed === false && b26Detail.reflowedBody === false, "opening a row must not reflow the feed");
    b26Check(b26Filters.agent.rows > 0 && b26Filters.agent.kinds.length === 1 && b26Filters.agent.kinds[0] === "agent", `assignee=agent left ${b26Filters.agent.kinds.join(",")}`);
    b26Check(b26Filters.agent.count === `${b26Filters.agent.rows} entries`, `assignee=agent count ${b26Filters.agent.count} for ${b26Filters.agent.rows} rows`);
    // TP-0090 — Assignee is shared board state, not an address slot.
    b26Check(b26Filters.agent.search === "", `assignee=agent must not write the address, got ${b26Filters.agent.search}`);
    b26Check(b26Filters.agent.boardAssignee === "agent", `the board bar's assignee reads ${b26Filters.agent.boardAssignee}, expected agent`);
    b26Check(b26Filters.agentDelivery.groups.join(",") === "delivery", `assignee+delivery groups ${b26Filters.agentDelivery.groups.join(",")}`);
    b26Check(b26Filters.agentDelivery.search === "?event=delivery", `assignee+delivery wrote ${b26Filters.agentDelivery.search}`);
    b26Check(b26Filters.task.tasks.length === 1 && b26Filters.task.tasks[0] === "TD-6", `task=TD-6 left ${b26Filters.task.tasks.join(",")}`);
    b26Check(b26Filters.task.search === "?task=TD-6", `task=TD-6 query ${b26Filters.task.search}`);
    b26Check(b26Filters.emptyMatch.rows === 0, `the empty filter left ${b26Filters.emptyMatch.rows} rows`);
    b26Check(b26Filters.emptyMatch.empty.join(",") === "filter", `empty kind ${b26Filters.emptyMatch.empty.join(",")}`);
    b26Check(b26Filters.emptyMatch.dayCount === 0, "a filter that matches nothing must paint no day group");
    b26Check(b26Filters.emptyMatch.search === "?event=delivery&task=TD-7", `the empty filter wrote ${b26Filters.emptyMatch.search}`);
    b26Check(b26Filters.afterReset.rows === b26Filters.before.rows, `reset restored ${b26Filters.afterReset.rows} of ${b26Filters.before.rows}`);
    b26Check(b26Filters.afterReset.search === "", `the empty state's reset must clear the query, got ${b26Filters.afterReset.search}`);

    // R15 ① — the three controls are dropdown panels (design/fidelity-r15.md
    // §2.3): the panel paints on a press on the summary, the trigger states the
    // chosen row's own copy, the value rides the control's own attribute, and
    // `aria-current` follows on exactly one row.
    b26Check(b26Filters.openPanel.open === true && b26Filters.openPanel.painted === true, `R15 ①: the assignee panel ${b26Filters.openPanel.open}/${b26Filters.openPanel.painted}`);
    b26Check(b26Filters.openPanel.dismiss === true, "R15 ①: the three controls must join the light-dismiss membership");
    // TP-0090 — opening a searchable panel focuses its own search box, empty.
    b26Check(b26Filters.openPanel.focused === true && b26Filters.openPanel.search === "", `TP-0090: the assignee panel opened focus=${b26Filters.openPanel.focused} query=${JSON.stringify(b26Filters.openPanel.search)}`);
    b26Check(b26Filters.openPanel.text === "Assignee: All", `R15 ①: the resting assignee trigger reads ${JSON.stringify(b26Filters.openPanel.text)}`);
    b26Check(b26Filters.closedAgain === false, "R15 ①: a second press on the summary must close the panel");
    b26Check(b26Filters.agent.triggers[0] === "Assignee: Agent", `R15 ①: the assignee trigger reads ${JSON.stringify(b26Filters.agent.triggers[0])}`);
    b26Check(b26Filters.agentDelivery.triggers[1] === "Delivery", `R15 ①: the event trigger reads ${JSON.stringify(b26Filters.agentDelivery.triggers[1])}`);
    b26Check(b26Filters.task.triggers[2] === "TD-6", `R15 ①: the task trigger reads ${JSON.stringify(b26Filters.task.triggers[2])}`);
    b26Check(
      b26Filters.agent.values.join(",") === "agent,all,all" && b26Filters.agent.currents.join(",") === "agent,all,all",
      `R15 ①: value/aria-current ${b26Filters.agent.values.join(",")}/${b26Filters.agent.currents.join(",")}`,
    );
    b26Check(b26Filters.afterReset.values.join(",") === "all,all,all", `R15 ①: the empty state's reset left ${b26Filters.afterReset.values.join(",")}`);

    // R15 ③/④ — the bar's Clear is B04's own control, told apart by the bar the
    // press came from: the two address slots go back to `all`, the shared
    // assignee goes back to `all` (TP-0090 — the control is visible on this
    // bar), the board's priority condition is untouched, and the board's own
    // confirmation toast is raised here too (the ruling's ④).
    b26Check(b26Filters.clearHook === true, "R15 ③: the activity bar must carry B04's [data-filter-clear]");
    b26Check(b26Filters.beforeClear.search === "?event=delivery", `R15 ③: the round left the address at ${b26Filters.beforeClear.search}`);
    b26Check(b26Filters.afterClear.values.join(",") === "all,all,all", `R15 ③: Clear left the three controls at ${b26Filters.afterClear.values.join(",")}`);
    b26Check(b26Filters.afterClear.rows === b26Filters.before.rows, `R15 ③: Clear restored ${b26Filters.afterClear.rows} of ${b26Filters.before.rows} rows`);
    b26Check(b26Filters.afterClear.search === "", `R15 ③: Clear left the address at ${b26Filters.afterClear.search}`);
    b26Check(b26Filters.afterClear.currents.join(",") === "all,all,all", `R15 ③: Clear left the chosen rows at ${b26Filters.afterClear.currents.join(",")}`);
    b26Check(b26Filters.afterClear.boardAssignee === "all", `TP-0090: Clear left the shared assignee at ${b26Filters.afterClear.boardAssignee}`);
    b26Check(
      b26Filters.before.boardPriority === "all" && b26Filters.afterClear.boardPriority === "urgent",
      `R15 ③: the board's priority moved "${b26Filters.before.boardPriority}" → "${b26Filters.afterClear.boardPriority}" across the activity round (expected all → urgent: Clear must not touch the board bar)`,
    );
    b26Check(b26Filters.afterBoardRestore.boardPriority === "all", `R15 ③: the board's priority did not return to all (${b26Filters.afterBoardRestore.boardPriority})`);
    b26Check(
      b26Filters.toastAfterClear.some((text) => text === "Filters cleared"),
      `R15 ③/④: Clear must raise the board's own confirmation toast, saw ${JSON.stringify(b26Filters.toastAfterClear)}`,
    );
    // …and let it retire before the sections below, so their toast reads bracket
    // a quiet region (the toast lives 2500ms + a 200ms exit).
    await page.waitForTimeout(2900);

    // TP-0090 — the two searchable menus, driven through the real inputs.
    b26Check(b26SearchCount === 2, `TP-0090: the bar must carry two search rows, got ${b26SearchCount}`);
    b26Check(b26SearchAssigneeOpen.focused === true && b26SearchAssigneeOpen.value === "", `TP-0090: the assignee panel must focus an empty search box (${b26SearchAssigneeOpen.focused}/${JSON.stringify(b26SearchAssigneeOpen.value)})`);
    b26Check(JSON.stringify(b26SearchAssigneeMenu.values) === JSON.stringify(["all", "me", "human", "agent", "jobs"]), `TP-0090: typing "jo" offered ${JSON.stringify(b26SearchAssigneeMenu.values)}`);
    b26Check(b26SearchAssigneeMenu.active === 4, `TP-0090: the highlight landed on ${b26SearchAssigneeMenu.active}, expected the first non-pinned row`);
    b26Check(b26SearchAssigneeMenu.rows === b26SearchAssigneeOpen.rows, "TP-0090: typing must narrow the menu, not the feed");
    b26Check(
      b26SearchAssignee.value === "jobs" && b26SearchAssignee.trigger === "Assignee: jobs",
      `TP-0090: Enter wrote ${JSON.stringify(b26SearchAssignee.value)} / ${JSON.stringify(b26SearchAssignee.trigger)}`,
    );
    b26Check(b26SearchAssignee.actors.length === 1 && b26SearchAssignee.actors[0] === "jobs", `TP-0090: assignee=jobs left actors ${JSON.stringify(b26SearchAssignee.actors)}`);
    b26Check(b26SearchAssignee.rows > 0 && b26SearchAssignee.count === `${b26SearchAssignee.rows} entries`, `TP-0090: assignee=jobs count ${b26SearchAssignee.count} for ${b26SearchAssignee.rows} rows`);
    b26Check(b26SearchAssignee.search === "", `TP-0090: choosing an assignee must not write the address, got ${b26SearchAssignee.search}`);
    b26Check(JSON.stringify(b26SearchTaskMenu.values) === JSON.stringify(["all", "TD-6"]), `TP-0090: typing "scroll" offered ${JSON.stringify(b26SearchTaskMenu.values)}`);
    b26Check(b26SearchTaskMenu.active === 1, `TP-0090: the task highlight landed on ${b26SearchTaskMenu.active}`);
    b26Check(b26SearchTaskMenu.rows === b26SearchTaskResting.rows, "TP-0090: typing must not change the task-filtered feed");
    b26Check(b26SearchTaskResting.value === "", "TP-0090: a reopened task panel starts from an empty query");
    b26Check(
      b26SearchTask.value === "TD-6" && b26SearchTask.trigger === "TD-6" && b26SearchTask.search === "?task=TD-6",
      `TP-0090: Enter wrote ${JSON.stringify(b26SearchTask.value)} / ${JSON.stringify(b26SearchTask.trigger)} / ${b26SearchTask.search}`,
    );
    b26Check(b26SearchTask.tasks.length === 1 && b26SearchTask.tasks[0] === "TD-6", `TP-0090: task=TD-6 left ${JSON.stringify(b26SearchTask.tasks)}`);
    b26Check(b26SearchTask.rows > 0 && b26SearchTask.rows === b26SearchTask.distinct, `TP-0090: the merged feed has ${b26SearchTask.rows} rows but ${b26SearchTask.distinct} distinct — a duplicate slipped through`);
    b26Check(b26SearchBackfill.first >= 1, `TP-0090: selecting TD-6 made no task_id backfill request (${b26SearchBackfill.first})`);
    b26Check(b26SearchBackfill.second === b26SearchBackfill.first, `TP-0090: re-selecting a cached task re-read it (${b26SearchBackfill.first} → ${b26SearchBackfill.second})`);
    b26Check(b26SearchNarrowed === 1, `TP-0090: query "zzz" left ${b26SearchNarrowed} rows in the task menu`);
    b26Check(b26SearchEscaped === false, "TP-0090: Escape must close the task panel");
    b26Check(b26SearchReopened.value === "" && b26SearchReopened.options > b26SearchNarrowed, `TP-0090: a reopened task panel must restore the full list (${JSON.stringify(b26SearchReopened.value)}/${b26SearchReopened.options})`);
    b26Check(b26Keys.wrappable === true, `j/k focus walk: first=${b26Keys.first} second=${b26Keys.second} back=${b26Keys.back}`);
    b26Check((b26Keys.firstLabel ?? "").startsWith("Open "), `row button aria-label ${b26Keys.firstLabel}`);
    b26Check(b26Read.before.unreadRows > 0 && b26Read.before.dividers === 1, "a fresh reader must see one boundary over the new rows");
    b26Check(b26Read.after.unreadRows === 0 && b26Read.after.dividers === 0, "`Mark all read` must take the boundary down");
    b26Check(b26Read.after.pillHidden === true, "`Mark all read` must hide the zero pill");
    b26Check(b26Read.after.count === b26Read.before.count, "`Mark all read` must not remove a row");
    b26Check(b26Older.after.days > b26Older.before.days || b26Older.after.footHidden === true, "`Load older` must unfold a day or retire");
    b26Check(b26Older.after.footHidden === true, "`Load older` must retire once the ledger is exhausted");
    b26Check(b26Older.after.rows > b26Older.before.rows, "`Load older` must reveal rows");
    b26Check(
      b26Older.after.pages.includes("2") && b26Older.after.pages.some((page, index) => index > 0 && Number(page) > Number(b26Older.before.pages[index] ?? 1)),
      `\`Load older\` must mark the unfolded days page 2, got ${b26Older.after.pages.join(",")}`,
    );
    b26Check(b26Drawer.opened.state === "open", `a row must open the drawer, state ${b26Drawer.opened.state}`);
    b26Check(b26Drawer.opened.identifier === b26Drawer.identifier, `drawer shows ${b26Drawer.opened.identifier}, row names ${b26Drawer.identifier}`);
    b26Check(b26Link.href === `#/task/${b26Drawer.identifier}`, `task anchor href ${b26Link.href}`);
    b26Check(
      b26AfterLink.feedView === true && b26AfterLink.boardView === false && b26AfterLink.drawerState === "open" && b26AfterLink.identifier === b26Drawer.identifier,
      `the task anchor must open the drawer in place, leaving the activity view on screen (feed=${b26AfterLink.feedView}, board=${b26AfterLink.boardView}, drawer=${b26AfterLink.drawerState}, ${b26AfterLink.identifier})`,
    );
    b26Check(b26ViewportFailures.length === 0, b26ViewportFailures.join("; "));
    b26Check(b26Zh.title === "动态" && b26Zh.day === "今天", `zh copy ${b26Zh.title} / ${b26Zh.day}`);
    b26Check((b26Zh.openLabel ?? "").startsWith("打开 "), `zh open label ${b26Zh.openLabel}`);
    b26Check(b26Zh.keyText === 0, `${b26Zh.keyText} elements render their own key`);
    // R15 ①/③/⑤ — a language switch re-states all five converted triggers (they
    // read the catalogue through the same `$t` the rest of the view does), the
    // bar's clear control is B04's copy in both languages, and the two named
    // landmarks read differently.
    b26Check(
      JSON.stringify(b26Zh.activityTriggers) === JSON.stringify(["负责人：全部", "全部事件", "全部任务"]),
      `TP-0090 zh: the activity triggers read ${b26Zh.activityTriggers.join(" / ")}`,
    );
    b26Check(
      b26Zh.assigneeSearch === "筛选负责人…" && b26Zh.taskSearch === "筛选任务…",
      `TP-0090 zh: the two search boxes read ${JSON.stringify(b26Zh.assigneeSearch)} / ${JSON.stringify(b26Zh.taskSearch)}`,
    );
    b26Check(b26Zh.clearText === "清除", `R15 ③ zh: the bar's clear control reads ${JSON.stringify(b26Zh.clearText)}`);
    b26Check(b26Zh.activityBarLabel === "动态筛选", `R15 ⑤ zh: the bar's own name is ${JSON.stringify(b26Zh.activityBarLabel)}`);
    b26Check(
      JSON.stringify(b26Zh.boardTriggers) === JSON.stringify(["负责人：全部", "优先级：全部"]),
      `R15 ② zh: the board's converted triggers read ${b26Zh.boardTriggers.join(" / ")}`,
    );
    b26Check(
      b26Zh.waitingSub === "只有需要你回复、放行或验收的事会出现在这里 —— 跨全部项目，最久的排最前。",
      `R15 ④ / TP-0661 zh: the queue's description reads ${JSON.stringify(b26Zh.waitingSub)}`,
    );
    b26Check(
      b26Zh.waitingTitle === "等你处理" && b26Zh.waitingNav === "等你处理",
      `TP-0019 zh: the queue's name and its nav item must read 「等你处理」 — ${JSON.stringify(b26Zh.waitingTitle)} / ${JSON.stringify(b26Zh.waitingNav)}`,
    );
    b26Check(b26Zh.waitingAction === "回答", `TP-0019 zh: the chip's act reads ${JSON.stringify(b26Zh.waitingAction)}`);
    b26Check(b26En.title === "Activity", `en copy after the cycle ${b26En.title}`);
    b26Check((b26En.openLabel ?? "").startsWith("Open "), `en open label ${b26En.openLabel}`);
    await page.click('[data-nav-item="board"]');
    await page.waitForTimeout(120);
    const b26Back = await page.evaluate(() => {
      const bar = document.querySelector("[data-filters]");
      return {
        filtersHidden: bar?.hasAttribute("hidden") ?? null,
        filtersPainted: (bar?.getClientRects().length ?? 0) > 0,
        activityHidden: document.querySelector("[data-activity-view]")?.hasAttribute("hidden") ?? null,
        boardPainted: (document.querySelector("[data-board-view]")?.getClientRects().length ?? 0) > 0,
      };
    });
    b26Check(b26Back.filtersHidden === false && b26Back.filtersPainted, "the filter bar must come back with the board");
    b26Check(b26Back.activityHidden === true && b26Back.boardPainted === true, "the board must come back and the feed stand down");

    // ---- R16 · the address layer (URL routing) --------------------------------
    //
    // The round's own four claims, measured where they can only be measured: in a
    // real browser, on a real address. Every deep link below is a **real load**
    // (`about:blank` → the address), never a `goto` between two URLs that differ
    // only in their fragment: those are same-document navigations, the boot
    // branch does not re-run, and a probe that skipped this would report "the
    // second address is not a route" when what happened is "only the first load
    // was tested" (design/fidelity-r16.md §1 rule 4, which is exactly the trap
    // the contract's own first probe fell into).
    //
    // The history half drives `history.back()` / `forward()` **inside the page**
    // rather than through Playwright's `goBack()`: the entries these presses
    // create are same-document ones, and Playwright's navigation plumbing is
    // built for the other kind. It runs last, because each load re-boots the app.
    const r16Failures = [];
    const r16Check = (ok, message) => { if (!ok) r16Failures.push(message); };
    const R16_ORIGIN = `http://127.0.0.1:${port}`;

    /** What the document says about itself: the address, the nav, the view roots. */
    const readAddress = () =>
      page.evaluate(() => {
        const painted = (selector) => (document.querySelector(selector)?.getClientRects().length ?? 0) > 0;
        return {
          pathname: globalThis.location.pathname,
          search: globalThis.location.search,
          hash: globalThis.location.hash,
          navCurrent: document.querySelector("[data-nav] [data-nav-item][aria-current='page']")?.getAttribute("data-nav-item") ?? null,
          navCurrents: document.querySelectorAll("[data-nav] [data-nav-item][aria-current='page']").length,
          toggles: [...document.querySelectorAll("[data-view-toggle] [data-view]")].map(
            (el) => `${el.getAttribute("data-view")}=${el.getAttribute("aria-pressed")}`,
          ),
          entries: globalThis.history.length,
          board: painted("[data-board-view]"),
          list: painted("[data-list]"),
          activity: painted("[data-activity-view]"),
          waiting: painted("[data-waiting-view]"),
          filterValues: ["assignee", "event", "task"].map(
            (slot) => document.querySelector(`[data-activity-filter="${slot}"]`)?.getAttribute("data-activity-filter-value") ?? null,
          ),
        };
      });

    /** A real load of one address, settled enough to read. */
    const loadAddress = async (path) => {
      await page.goto("about:blank");
      await page.goto(`${R16_ORIGIN}${path}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("[data-nav]", { timeout: 20_000 });
      await page.waitForTimeout(400);
      return readAddress();
    };

    // ① — each view has its own address, and a deep link lands on it: the view
    // root is the only one painted, and the sidebar's single `aria-current` is
    // the same view. This is the acceptance's "deep link / refresh must not 404"
    // read from inside the document (the server answers the shell; the *view* is
    // the frontend's, which is the point of the round).
    const r16Routes = {};
    for (const [path, view] of [
      ["/board", "board"],
      ["/list", "list"],
      ["/activity", "activity"],
      ["/waiting", "waiting"],
    ]) {
      const seen = await loadAddress(path);
      r16Routes[path] = seen;
      r16Check(seen.pathname === path, `${path} landed on ${seen.pathname}`);
      r16Check(seen.navCurrent === view && seen.navCurrents === 1, `${path} nav current ${seen.navCurrent} (${seen.navCurrents} marked)`);
      r16Check(seen[view] === true, `${path} painted the wrong view: ${JSON.stringify({ board: seen.board, list: seen.list, activity: seen.activity, waiting: seen.waiting })}`);
      r16Check(
        ["board", "list", "activity", "waiting"].filter((name) => seen[name]).length === 1,
        `${path} painted more than one view root`,
      );
    }

    // §4.3 step 6 — a `/activity` deep link must come up with its **ledger**, not
    // with the "nothing has ever happened here" state. The feed's read is driven
    // by the view, so this is the assertion that the boot reader really does run
    // after the view watcher is alive: a reader wired in too early would land a
    // deep link on a ledger that had not been read and would announce the project
    // empty state over a project with twelve rows in it.
    await page.goto("about:blank");
    await page.goto(`${R16_ORIGIN}/activity`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-activity-row]", { timeout: 20_000 }).catch(() => {});
    const r16DeepFeed = await page.evaluate(() => ({
      rows: document.querySelectorAll("[data-activity-row]").length,
      emptyShown: [...document.querySelectorAll("[data-activity-empty]")].filter((el) => !el.hasAttribute("hidden")).length,
    }));
    r16Check(
      r16DeepFeed.rows > 0 && r16DeepFeed.emptyShown === 0,
      `a /activity deep link showed ${r16DeepFeed.rows} rows and ${r16DeepFeed.emptyShown} empty states`,
    );

    // ② — the default entry point is the board, and the address says so.
    for (const alias of ["/", "/index.html"]) {
      const seen = await loadAddress(alias);
      r16Check(seen.pathname === "/board" && seen.navCurrent === "board" && seen.board, `${alias} did not land on the board (${seen.pathname}/${seen.navCurrent})`);
    }
    // …and a path that is not a route is silently corrected to the same place,
    // which is the whole reason the server may answer 200 for anything.
    const r16Unknown = await loadAddress("/borad");
    r16Check(r16Unknown.pathname === "/board" && r16Unknown.board, `/borad was not corrected to the board (${r16Unknown.pathname})`);

    // The drawer's own fragment is not a route and survives the correction.
    const r16Drawer = await loadAddress("/#/task/TD-1");
    r16Check(
      r16Drawer.pathname === "/board" && r16Drawer.hash === "#/task/TD-1" && r16Drawer.board,
      `a drawer fragment was consumed: ${r16Drawer.pathname}${r16Drawer.hash}`,
    );

    // §4.4 / 裁定 ① — an old share link is read, entered and redirected to the
    // query form, and the fragment it arrived in is consumed.
    // TP-0090 — the retired `actor` pair is ignored; the other two slots survive
    // and the canonical address carries only them.
    const r16Legacy = await loadAddress("/#/activity?actor=agent&event=status&task=TD-128");
    r16Check(
      r16Legacy.pathname === "/activity" && r16Legacy.search === "?event=status&task=TD-128" && r16Legacy.hash === "",
      `the old feed address redirected to ${r16Legacy.pathname}${r16Legacy.search}${r16Legacy.hash}`,
    );
    r16Check(r16Legacy.activity && r16Legacy.navCurrent === "activity", "an old feed address must enter the feed");
    r16Check(r16Legacy.filterValues.join(",") === "all,status,TD-128", `the old address restored ${r16Legacy.filterValues.join(",")}`);
    const r16LegacyBare = await loadAddress("/#/activity");
    r16Check(
      r16LegacyBare.pathname === "/activity" && r16LegacyBare.search === "" && r16LegacyBare.hash === "",
      `the bare old address redirected to ${r16LegacyBare.pathname}${r16LegacyBare.search}${r16LegacyBare.hash}`,
    );

    // ③ — the nav writes the address, a filter narrows it in place, and back /
    // forward walk the views (and only the views: a filter is a `replaceState`,
    // so it is never an entry). Uses a fresh tab so earlier sections cannot
    // exhaust Chromium's 50-entry `history.length` cap before this leg runs.
    const r16Page = await page.context().newPage();
    r16Page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
    r16Page.on("pageerror", (err) => pageErrors.push(String(err)));
    const readR16Address = () => r16Page.evaluate(() => ({
      pathname: location.pathname,
      search: location.search,
      hash: location.hash,
      entries: history.length,
      navCurrent: document.querySelector("[data-nav] [data-nav-item][aria-current='page']")?.getAttribute("data-nav-item") ?? null,
      board: !document.querySelector("[data-board-view]")?.hasAttribute("hidden"),
      activity: !document.querySelector("[data-activity-view]")?.hasAttribute("hidden"),
      waiting: !document.querySelector("[data-waiting-view]")?.hasAttribute("hidden"),
      toggles: [...document.querySelectorAll("[data-view-toggle] [data-view]")].map(
        (el) => `${el.getAttribute("data-view")}=${el.getAttribute("aria-pressed")}`,
      ),
      filterValues: [
        document.querySelector("[data-filter-assignee]")?.getAttribute("data-filter-assignee-value") ?? "all",
        document.querySelector('[data-activity-filter="event"]')?.getAttribute("data-activity-filter-value") ?? "all",
      ],
    }));
    let r16AtFeed = null;
    let r16AtQueue = null;
    let r16BackOne = null;
    let r16BackTwo = null;
    let r16Forward = null;
    let r16AfterAnchor = null;
    try {
      await r16Page.setViewportSize({ width: 1512, height: 950 });
      await r16Page.goto(`${R16_ORIGIN}/board`, { waitUntil: "domcontentloaded" });
      await r16Page.waitForSelector("[data-nav]", { timeout: 20_000 });
      await r16Page.waitForTimeout(400);
      const r16Before = await readR16Address();
      await r16Page.click('[data-nav-item="activity"]');
      await r16Page.waitForTimeout(250);
      r16AtFeed = await readR16Address();
      r16Check(r16AtFeed.pathname === "/activity" && r16AtFeed.navCurrent === "activity", `the nav press wrote ${r16AtFeed.pathname}`);
      r16Check(r16AtFeed.entries === r16Before.entries + 1, `a view change must add one history entry (${r16Before.entries} → ${r16AtFeed.entries})`);
      await r16Page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const host = document.querySelector('[data-activity-filter="event"]');
        host.querySelector("summary")?.click();
        await sleep(40);
        host.querySelector('[data-activity-filter-option][data-activity-value="status"]')?.click();
        await sleep(80);
      });
      const r16Filtered = await readR16Address();
      r16Check(r16Filtered.search === "?event=status" && r16Filtered.pathname === "/activity", `a filter wrote ${r16Filtered.pathname}${r16Filtered.search}`);
      r16Check(r16Filtered.entries === r16AtFeed.entries, `a filter must not add a history entry (${r16AtFeed.entries} → ${r16Filtered.entries})`);
      await r16Page.click('[data-nav-item="waiting"]');
      await r16Page.waitForTimeout(250);
      r16AtQueue = await readR16Address();
      r16Check(r16AtQueue.pathname === "/waiting" && r16AtQueue.waiting && r16AtQueue.navCurrent === "waiting", `the queue landed on ${r16AtQueue.pathname}`);
      r16Check(r16AtQueue.toggles.join(",") === "board=false,list=false", `on /waiting the toggle reads ${r16AtQueue.toggles.join(",")}`);

      await r16Page.evaluate(() => globalThis.history.back());
      await r16Page.waitForTimeout(250);
      r16BackOne = await readR16Address();
      r16Check(
        r16BackOne.pathname === "/activity" && r16BackOne.search === "?event=status" && r16BackOne.activity,
        `back #1 landed on ${r16BackOne.pathname}${r16BackOne.search}`,
      );
      r16Check(r16BackOne.filterValues[1] === "status", `back #1 lost the filter the address names (${r16BackOne.filterValues.join(",")})`);
      await r16Page.evaluate(() => globalThis.history.back());
      await r16Page.waitForTimeout(250);
      r16BackTwo = await readR16Address();
      r16Check(r16BackTwo.pathname === "/board" && r16BackTwo.board && r16BackTwo.navCurrent === "board", `back #2 landed on ${r16BackTwo.pathname}`);
      r16Check(r16BackTwo.toggles.join(",") === "board=true,list=false", `on /board the toggle reads ${r16BackTwo.toggles.join(",")}`);
      await r16Page.evaluate(() => globalThis.history.forward());
      await r16Page.waitForTimeout(250);
      r16Forward = await readR16Address();
      r16Check(r16Forward.pathname === "/activity" && r16Forward.activity, `forward landed on ${r16Forward.pathname}`);

      const r16Anchor = await r16Page.evaluate(() => {
        document.querySelector("[data-activity-task]")?.click();
        return true;
      });
      await r16Page.waitForTimeout(300);
      r16AfterAnchor = await readR16Address();
      r16Check(
        r16Anchor && r16AfterAnchor.pathname === "/activity" && r16AfterAnchor.search === r16Forward.search && r16AfterAnchor.hash === "",
        `the task anchor left the address at ${r16AfterAnchor.pathname}${r16AfterAnchor.search}${r16AfterAnchor.hash} (the feed was on ${r16Forward.pathname}${r16Forward.search})`,
      );
      r16Check(r16AfterAnchor.activity && !r16AfterAnchor.board, `the task anchor must leave the activity view on screen (activity=${r16AfterAnchor.activity}, board=${r16AfterAnchor.board})`);
      r16Check(r16AfterAnchor.navCurrent === "activity", `the task anchor moved \`aria-current\` to ${r16AfterAnchor.navCurrent}`);
    } finally {
      await r16Page.close();
    }

    // ---- the loading skeletons ------------------------------------------------
    //
    // Every view shows a skeleton **only while a real read is in flight** (the
    // product ruling behind the screens): a project switch, the list's entry read,
    // the activity backfill, the waiting payloads, and the drawer's card read. The
    // harness holds each request open and samples inside the window — nothing in
    // `web/src` is slowed down.
    //
    // It runs **after** R16 on purpose: its view switches push history entries, and
    // R16's own "a view change writes one entry" check reads `history.length`,
    // which Chromium caps at 50. R16 leaves the page on the activity feed with a
    // drawer open, so the section starts by returning to the board. Every delay
    // is restored in `finally`.
    const skeletonFailures = [];
    const skeletonCheck = (ok, message) => { if (!ok) skeletonFailures.push(message); };
    let skeletonReadings = {};

    /** Everything the legs read, in one round trip. "Painted" = has a client rect. */
    const readSkeletons = () =>
      page.evaluate(() => {
        const painted = (el) => !!el && el.getClientRects().length > 0;
        const paintedAll = (sel) => [...document.querySelectorAll(sel)].filter(painted).length;
        const view = document.querySelector("[data-board-view]");
        const list = document.querySelector("[data-list]");
        const activityRoot = document.querySelector("[data-activity-view]");
        const waitingRoot = document.querySelector("[data-waiting-view]");
        const drawer = document.querySelector("[data-detail-drawer]");
        return {
          board: {
            loading: view?.getAttribute("data-view-loading") ?? null,
            busy: view?.getAttribute("aria-busy") ?? null,
            state: view?.getAttribute("data-board-state") ?? null,
            groups: paintedAll('[data-view-skeleton="board"]'),
            skeletonCards: paintedAll('[data-view-skeleton="board"] .td-skel-card'),
            cards: paintedAll("[data-board] [data-card]"),
            columnEmpties: paintedAll('[data-empty][data-empty-kind="column"]'),
            columns: paintedAll("[data-board] [data-column]"),
            counts: [...document.querySelectorAll("[data-column-count]")].map((el) => el.textContent.trim()),
          },
          list: {
            state: list?.getAttribute("data-list-state") ?? null,
            skeleton: painted(document.querySelector("[data-skeleton]")),
            rowsShown: painted(document.querySelector("[data-list-rows]")),
            rows: document.querySelectorAll("[data-list-rows] [data-list-row]").length,
          },
          activity: {
            loading: activityRoot?.getAttribute("data-view-loading") ?? null,
            busy: activityRoot?.getAttribute("aria-busy") ?? null,
            skeleton: painted(document.querySelector('[data-view-skeleton="activity"]')),
            days: paintedAll("[data-activity-day]"),
            empties: paintedAll("[data-activity-empty]"),
            rows: paintedAll("[data-activity-row]"),
          },
          waiting: {
            loading: waitingRoot?.getAttribute("data-view-loading") ?? null,
            busy: waitingRoot?.getAttribute("aria-busy") ?? null,
            skeleton: painted(document.querySelector('[data-view-skeleton="waiting"]')),
            listPainted: painted(document.querySelector("[data-waiting-list]")),
            emptyPainted: painted(document.querySelector("[data-waiting-empty]")),
            rows: paintedAll("[data-waiting-item]"),
          },
          detail: {
            state: drawer?.getAttribute("data-state") ?? null,
            busy: drawer?.getAttribute("aria-busy") ?? null,
            skeletons: paintedAll("[data-detail-skeleton]"),
            realTitle: !!document.querySelector("[data-detail-title]"),
            overlay: painted(document.querySelector("[data-detail-overlay]")),
          },
        };
      });

    /** Wait until a view root says its read has landed (`data-view-loading`). */
    const waitForViewSettled = (selector) =>
      page.waitForFunction(
        (sel) => document.querySelector(sel)?.getAttribute("data-view-loading") === "false",
        selector,
        { timeout: 20_000 },
      );

    const pickProject = async (name) => {
      await page.click("[data-project-switcher] > summary");
      await page.waitForTimeout(150);
      await page.click(`[data-project-option="${name}"]`);
    };

    try {
      await page.setViewportSize({ width: 1512, height: 950 });
      // R16's last leg opens a drawer in place on the activity feed.
      await page.evaluate(() => document.querySelector("[data-detail-close]")?.click());
      await page.waitForTimeout(250);
      await page.click('[data-nav-item="board"]');
      await page.waitForTimeout(150);
      await waitForViewSettled("[data-board-view]");
      await page.waitForTimeout(120);
      const settledBoard = await readSkeletons();
      const cardsBefore = settledBoard.board.cards;
      skeletonCheck(cardsBefore > 0, "the populated board draws no card to compare against");

      // S1 — board, top-bar dropdown, populated → empty project.
      tasksDelayMs = 900;
      await pickProject("Orchestrator");
      await page.waitForTimeout(200);
      const s1 = await readSkeletons();
      skeletonCheck(s1.board.loading === "true", `S1 board: data-view-loading is ${s1.board.loading}`);
      skeletonCheck(s1.board.busy === "true", `S1 board: aria-busy is ${s1.board.busy}`);
      skeletonCheck(s1.board.state === "data", `S1 board: data-board-state is ${s1.board.state}`);
      skeletonCheck(s1.board.groups === 7, `S1 board: ${s1.board.groups} column skeletons, expected 7`);
      skeletonCheck(s1.board.skeletonCards === 21, `S1 board: ${s1.board.skeletonCards} skeleton cards, expected 21 (3 per column)`);
      skeletonCheck(s1.board.cards === 0, `S1 board: ${s1.board.cards} cards painted during the read`);
      skeletonCheck(s1.board.columnEmpties === 0, `S1 board: ${s1.board.columnEmpties} column empty states painted during the read`);
      skeletonCheck(s1.board.counts.every((text) => text === "0"), `S1 board: column counts read ${s1.board.counts.join(",")} during the read`);
      tasksDelayMs = 0;
      await waitForViewSettled("[data-board-view]");
      await page.waitForTimeout(120);
      const s1Done = await readSkeletons();
      skeletonCheck(s1Done.board.groups === 0, `S1 board: ${s1Done.board.groups} skeletons survive the settled read`);
      skeletonCheck(s1Done.board.state === "empty", `S1 board: the empty project settles to ${s1Done.board.state}`);

      // S2 — board, sidebar row, empty → populated project.
      tasksDelayMs = 900;
      await page.click('[data-project-list] [data-project="MeerkatTaskPanel"]');
      await page.waitForTimeout(200);
      const s2 = await readSkeletons();
      skeletonCheck(s2.board.loading === "true" && s2.board.groups === 7, `S2 board: ${s2.board.loading}/${s2.board.groups} during the sidebar switch`);
      skeletonCheck(s2.board.cards === 0, `S2 board: ${s2.board.cards} cards painted during the sidebar switch`);
      tasksDelayMs = 0;
      await waitForViewSettled("[data-board-view]");
      await page.waitForTimeout(150);
      const s2Done = await readSkeletons();
      skeletonCheck(s2Done.board.cards === cardsBefore, `S2 board: ${s2Done.board.cards} cards after the switch, expected ${cardsBefore}`);
      skeletonCheck(
        s2Done.board.counts.reduce((sum, text) => sum + Number(text), 0) === cardsBefore,
        `S2 board: the column counts sum to ${s2Done.board.counts.reduce((sum, text) => sum + Number(text), 0)}, expected ${cardsBefore}`,
      );

      // S3 — list, a project switch while the view is already open. This is the
      // regression the single `listLoading` computed exists for: the attribute,
      // the skeleton and the rows must all follow the *combined* state.
      await page.click('[data-view="list"]');
      await waitForListSettled();
      await page.waitForTimeout(120);
      tasksDelayMs = 900;
      await pickProject("Orchestrator");
      await page.waitForTimeout(200);
      const s3 = await readSkeletons();
      skeletonCheck(s3.list.state === "loading", `S3 list: data-list-state is ${s3.list.state} during a project switch`);
      skeletonCheck(s3.list.skeleton && !s3.list.rowsShown, `S3 list: skeleton ${s3.list.skeleton} / rows host ${s3.list.rowsShown} during the read`);
      skeletonCheck(s3.list.rows === 0, `S3 list: the loading list holds ${s3.list.rows} row(s)`);
      tasksDelayMs = 0;
      await waitForListSettled();
      await page.waitForTimeout(120);
      const s3Done = await readSkeletons();
      skeletonCheck(s3Done.list.state === "data" && !s3Done.list.skeleton, `S3 list: settles to ${s3Done.list.state} (skeleton ${s3Done.list.skeleton})`);
      await pickProject("MeerkatTaskPanel");
      await waitForListSettled();
      await page.waitForTimeout(120);
      await page.click('[data-view="board"]');
      await page.waitForTimeout(120);

      // S4 — activity: the board-wide backfill. Switch away from the ledger first
      // so the next entry is a real backfill, then hold the read open.
      await page.click('[data-nav-item="activity"]');
      await waitForViewSettled("[data-activity-view]");
      await page.waitForTimeout(150);
      await pickProject("Orchestrator");
      await waitForViewSettled("[data-activity-view]");
      await page.waitForTimeout(150);

      activitiesDelayMs = 900;
      await pickProject("MeerkatTaskPanel");
      await page.waitForTimeout(250);
      const s4 = await readSkeletons();
      skeletonCheck(s4.activity.loading === "true", `S4 activity: data-view-loading is ${s4.activity.loading}`);
      skeletonCheck(s4.activity.busy === "true", `S4 activity: aria-busy is ${s4.activity.busy}`);
      skeletonCheck(s4.activity.skeleton, "S4 activity: the skeleton is not painted");
      skeletonCheck(s4.activity.days === 0, `S4 activity: ${s4.activity.days} day group(s) painted during the read`);
      skeletonCheck(s4.activity.empties === 0, `S4 activity: ${s4.activity.empties} empty state(s) painted during the read`);
      activitiesDelayMs = 0;
      await waitForViewSettled("[data-activity-view]");
      await page.waitForTimeout(200);
      const s4Done = await readSkeletons();
      skeletonCheck(!s4Done.activity.skeleton && s4Done.activity.rows > 0, `S4 activity: settles with ${s4Done.activity.rows} rows (skeleton ${s4Done.activity.skeleton})`);

      // S5 (TP-0661) — waiting is board-wide: a pure view entry issues no read
      // (no skeleton), picking a project in the topbar switcher jumps to that
      // project's board, and returning to waiting keeps the board-wide rows
      // with no re-read or skeleton.
      await page.click('[data-nav-item="waiting"]');
      await waitForViewSettled("[data-waiting-view]");
      await page.waitForTimeout(150);
      const s5Rest = await readSkeletons();
      skeletonCheck(s5Rest.waiting.loading === "false", `S5 waiting: a view entry is in a read (${s5Rest.waiting.loading})`);
      skeletonCheck(!s5Rest.waiting.skeleton && s5Rest.waiting.listPainted, "S5 waiting: the settled queue is not the list");

      await pickProject("Orchestrator");
      await page.waitForTimeout(200);
      const s5SwitchedToBoard = await page.evaluate(() => ({
        boardVisible: document.querySelector("[data-board-view]")?.hasAttribute("hidden") === false,
        waitingHidden: document.querySelector("[data-waiting-view]")?.hasAttribute("hidden") === true,
      }));
      skeletonCheck(
        s5SwitchedToBoard.boardVisible && s5SwitchedToBoard.waitingHidden,
        `S5 waiting: picking a project from /waiting must jump to that project's board (${JSON.stringify(s5SwitchedToBoard)})`,
      );

      await page.click('[data-nav-item="waiting"]');
      await waitForViewSettled("[data-waiting-view]");
      await page.waitForTimeout(150);
      const s5 = await readSkeletons();
      const s5Done = s5;
      skeletonCheck(
        s5.waiting.loading === "false" && !s5.waiting.skeleton && s5.waiting.rows >= 1 && !s5.waiting.emptyPainted,
        `S5 waiting: board-wide desk survives project switch without re-reading (${JSON.stringify(s5.waiting)})`,
      );

      await pickProject("MeerkatTaskPanel");
      await waitForViewSettled("[data-board-view]");
      await page.click('[data-nav-item="waiting"]');
      await waitForViewSettled("[data-waiting-view]");
      await page.waitForTimeout(150);
      const s5Back = await readSkeletons();
      skeletonCheck(s5Back.waiting.rows >= 1 && !s5Back.waiting.emptyPainted, `S5 waiting: back on MeerkatTaskPanel, desk holds ${s5Back.waiting.rows} row(s)`);

      // S6 — the drawer: the panel opens with its skeleton before the card read
      // lands (it used to stay invisible until every read returned).
      await page.click('[data-nav-item="board"]');
      await page.waitForTimeout(150);
      detailDelayMs = 900;
      await page.click("[data-board] [data-card]");
      await page.waitForTimeout(250);
      const s6 = await readSkeletons();
      skeletonCheck(s6.detail.state === "open", `S6 drawer: data-state is ${s6.detail.state} during the card read`);
      skeletonCheck(s6.detail.busy === "true", `S6 drawer: aria-busy is ${s6.detail.busy}`);
      skeletonCheck(s6.detail.skeletons === 2, `S6 drawer: ${s6.detail.skeletons} skeleton blocks painted, expected 2 (head + body)`);
      skeletonCheck(!s6.detail.realTitle, "S6 drawer: the real title is already rendered during the read");
      skeletonCheck(s6.detail.overlay, "S6 drawer: the scrim is not painted with the panel");
      detailDelayMs = 0;
      await page.waitForSelector("[data-detail-title]", { state: "attached", timeout: 20_000 });
      await page.waitForTimeout(150);
      const s6Done = await readSkeletons();
      skeletonCheck(s6Done.detail.skeletons === 0, `S6 drawer: ${s6Done.detail.skeletons} skeleton blocks survive the read`);
      skeletonCheck(s6Done.detail.busy === "false" && s6Done.detail.realTitle, `S6 drawer: settles to busy ${s6Done.detail.busy}, title ${s6Done.detail.realTitle}`);
      await page.click("[data-detail-close]");
      await page.waitForTimeout(250);

      skeletonReadings = { cardsBefore, s1, s1Done, s2, s2Done, s3, s3Done, s4, s4Done, s5Rest, s5, s5Done, s5Back, s6, s6Done };
    } catch (err) {
      skeletonFailures.push(`the skeleton legs could not run: ${err.message}`);
    } finally {
      tasksDelayMs = 0;
      activitiesDelayMs = 0;
      detailDelayMs = 0;
      // Leave the run where the following sections expect it: board view, the
      // populated project, no overlay. A failure above may leave the drawer open.
      await page.evaluate(() => document.querySelector("[data-detail-close]")?.click()).catch(() => {});
      await page.click('[data-nav-item="board"]').catch(() => {});
      await page.waitForTimeout(150);
      const current = await page.evaluate(() => document.querySelector('[data-project-list] [aria-current="page"]')?.getAttribute("data-project") ?? null);
      if (current !== "MeerkatTaskPanel") await pickProject("MeerkatTaskPanel").catch(() => {});
      await page.waitForTimeout(150);
    }

    // ---- M7 · C-PREFIX-1 — a refused create is visible (T-20261014-042811) ---
    //
    // The round's own question, one layer above the wire: when `POST /api/v1/projects`
    // answers 400 or 409, does the reader see anything at all? Until this leg's
    // subject was written `CreateProjectModal.submit()` had **no `catch`**, so the
    // dialog simply sat there and the only trace was a rejected promise in the
    // console — the contract's §9 C4/C6 rows were green while the UI was silent
    // (§6 M7: 失败可见 / 弹窗留守 / 无成功 toast / 无落库; the copy is
    // implementation-side by §7.5, so nothing here reads the words).
    //
    // This is the harness's one section that drives the **real** board instead of
    // the fixture. The two refusals it turns on are rules of
    // `src/core/commands/projects.mjs` — a prefix that normalizes away, and one
    // another project already numbers its cards with — so a fixture taught to
    // refuse them would be a second copy of the rule under test. A real `taskd`
    // boots on an ephemeral port over a throwaway data dir, seeded with the one
    // project that owns the effective prefix `DEMO` (the CLI carrier of §9 C4),
    // and the built app is driven the way a reader drives it: switcher → New
    // project → type → submit.
    const m7Failures = [];
    const m7Check = (ok, message) => { if (!ok) m7Failures.push(message); };
    const m7 = { cases: {}, statuses: [], consoleErrors: [], pageErrors: [], appConsoleErrors: [] };
    let m7Context = null;
    let m7Taskd = null;
    let m7Dir = null;
    try {
      const { createTaskd } = await import("../../src/server/index.mjs");
      m7Dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-m7-"));
      m7Taskd = await createTaskd({ dataDir: m7Dir, host: "127.0.0.1", port: 0, env: {} });

      const m7Seed = await fetch(`${m7Taskd.url}/api/v1/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "demo", name: "From the CLI" }),
      });
      m7Check(m7Seed.status === 200 || m7Seed.status === 201, `the seed project (--id demo) failed: ${m7Seed.status}`);

      /** The board's projects, by name — what "no project may land" is read against. */
      const m7Projects = async () => {
        const envelope = await (await fetch(`${m7Taskd.url}/api/v1/projects`)).json();
        return envelope.data.projects.map((project) => project.name);
      };

      m7Context = await browser.newContext();
      const m7Page = await m7Context.newPage();
      m7Page.on("console", (msg) => { if (msg.type() === "error") m7.consoleErrors.push(msg.text()); });
      m7Page.on("pageerror", (error) => m7.pageErrors.push(String(error)));
      m7Page.on("response", (response) => {
        if (response.request().method() === "POST" && response.url().endsWith("/api/v1/projects")) m7.statuses.push(response.status());
      });

      await m7Page.goto(m7Taskd.url, { waitUntil: "load" });
      await m7Page.waitForSelector("[data-project-switcher]", { timeout: 15_000 });
      await m7Page.waitForTimeout(400);

      /**
       * The live toasts — never the inert `<template data-toast-template>`'s own
       * child, which is a real node in the tree (Vue appends it) and carries a
       * `data-toast` of its own.
       */
      const m7Toasts = () =>
        m7Page.evaluate(() =>
          [...document.querySelectorAll("[data-toast-region] [data-toast]")]
            .filter((el) => !el.closest("[data-toast-template]"))
            .map((el) => ({
              kind: el.getAttribute("data-toast-kind"),
              text: el.querySelector("[data-toast-text]")?.textContent?.trim() ?? "",
              painted: el.getBoundingClientRect().width > 0,
            })),
        );

      const m7DialogOpen = () =>
        m7Page.evaluate(() => document.querySelector("[data-create-project]")?.hasAttribute("hidden") === false);

      /** Open the dialog the way a reader does: the switcher's menu, then New project. */
      const m7OpenDialog = async () => {
        await m7Page.$eval("[data-project-switcher]", (el) => { el.open = true; });
        await m7Page.$eval("[data-project-new]", (el) => el.click());
        await m7Page.waitForTimeout(200);
      };

      /** Type into both fields — an `input` event per field, which is what `v-model` listens for. */
      const m7Fill = (name, prefix) =>
        m7Page.evaluate(
          ([nextName, nextPrefix]) => {
            for (const [selector, value] of [["[data-create-project-name]", nextName], ["[data-create-project-prefix]", nextPrefix]]) {
              const field = document.querySelector(selector);
              field.value = value;
              field.dispatchEvent(new Event("input", { bubbles: true }));
            }
          },
          [name, prefix],
        );

      // The in-page press: `page.click` waits for actionability, and the submit
      // button is `:disabled` until both fields hold text (`canSubmit`, §7.3).
      const m7Submit = () => m7Page.$eval("[data-create-project-form] button[type=submit]", (el) => el.click());

      /** Nothing on screen before the next case, so no case reads a stale toast. */
      const m7Quiet = () =>
        m7Page.waitForFunction(
          () => [...document.querySelectorAll("[data-toast-region] [data-toast]")].filter((el) => !el.closest("[data-toast-template]")).length === 0,
          null,
          { timeout: 8_000 },
        );

      const m7Holds = async (kind) => {
        try {
          await m7Page.waitForSelector(`[data-toast-region] [data-toast][data-toast-kind="${kind}"]`, { state: "visible", timeout: 4_000 });
          return true;
        } catch {
          return false;
        }
      };

      /** One refusal, start to finish; returns what the reader was left looking at. */
      const m7Refusal = async (key, name, prefix) => {
        await m7Quiet();
        // A refusal leaves the dialog up, so only the first attempt opens it: the
        // rest are the repair-and-try-again pass a reader makes.
        if (!(await m7DialogOpen())) await m7OpenDialog();
        m7Check(await m7DialogOpen(), `${key} — the dialog must be up before the submit`);
        const before = await m7Projects();
        await m7Fill(name, prefix);
        await m7Submit();
        const shown = await m7Holds("danger");
        const seen = { shown, toasts: await m7Toasts(), dialogOpen: await m7DialogOpen(), projects: await m7Projects(), before };
        m7.cases[key] = seen;
        m7Check(shown, `${key} — the refusal must raise a danger toast (saw ${JSON.stringify(seen.toasts)}, wire ${m7.statuses.join(",")})`);
        m7Check(
          seen.toasts.length === 1 && seen.toasts[0].kind === "danger" && seen.toasts[0].painted && seen.toasts[0].text !== "",
          `${key} — exactly one painted danger toast (saw ${JSON.stringify(seen.toasts)})`,
        );
        m7Check(!seen.toasts.some((toast) => toast.kind === "success"), `${key} — a refused create must not announce success`);
        m7Check(seen.dialogOpen, `${key} — the dialog must stay up holding what was typed`);
        m7Check(
          JSON.stringify(seen.projects) === JSON.stringify(seen.before),
          `${key} — the refusal must land no project (${seen.before.join(",")} → ${seen.projects.join(",")})`,
        );
        return seen;
      };

      // ① a prefix that normalizes to nothing — §9 C6, M4.
      const m7Empty = await m7Refusal("emptyPrefix", "Zombie", "####");

      // ② a prefix another project already numbers its cards with — §9 C4, M5.
      //    Same status as ①, different repair: the two must not read alike.
      const m7Taken = await m7Refusal("takenPrefix", "From the UI", "demo");
      m7Check(
        m7Empty.toasts[0] !== undefined && m7Taken.toasts[0] !== undefined && m7Empty.toasts[0].text !== m7Taken.toasts[0].text,
        "the two 400s must not share one sentence — different causes, different repairs",
      );

      // ③ the control: the same dialog, still up, holding a prefix nobody claims.
      //    Without it, "no success toast" above would be satisfied by a dead dialog.
      await m7Quiet();
      m7Check(await m7DialogOpen(), "the control — the dialog the two refusals left up is the one that creates");
      await m7Fill("Fresh", "zz");
      await m7Submit();
      const m7Created = await m7Holds("success");
      const m7CreatedToasts = await m7Toasts();
      m7.cases.control = { shown: m7Created, toasts: m7CreatedToasts, dialogClosed: !(await m7DialogOpen()), projects: await m7Projects() };
      m7Check(m7Created, `the control — a prefix nobody holds must still create (saw ${JSON.stringify(m7CreatedToasts)})`);
      m7Check(m7CreatedToasts.length === 1 && m7CreatedToasts[0].kind === "success", `the control — one success toast and nothing else (saw ${JSON.stringify(m7CreatedToasts)})`);
      m7Check(m7.cases.control.dialogClosed, "the control — a created project closes the dialog");
      m7Check(m7.cases.control.projects.includes("Fresh"), `the control — the new project is on the board (${m7.cases.control.projects.join(",")})`);

      // ④ a 409. This dialog never sends an `id` (§4 M1), so the wire's own
      //    `ID_CONFLICT` is unreachable from the form; the harness answers one
      //    POST with the envelope `src/server` emits for it (whose shape
      //    `test/server/project-prefix-binding.test.mjs` C5 pins) to show the
      //    catch is about *failure*, not about the 400 it was written for.
      await m7Page.route("**/api/v1/projects", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ ok: false, error: { code: "ID_CONFLICT", message: "project id already exists", http: 409 } }),
        });
      });
      try {
        await m7Refusal("conflict", "Same id", "qq");
      } finally {
        await m7Page.unroute("**/api/v1/projects");
      }

      m7Check(m7.statuses.join(",") === "400,400,200,409", `the four submits must be answered 400,400,200,409 in that order (saw ${m7.statuses.join(",")})`);

      // The app's own console, with the browser's resource notices set aside: a
      // non-2xx response is logged by Chromium itself ("Failed to load resource:
      // … 400"), and this leg asks for three of them. What must not appear is the
      // app leaving the reader nothing — before the catch existed this list held
      // Vue's `ApiError: …`, the refused create's only trace.
      const m7Notices = m7.consoleErrors.filter((text) => text.startsWith("Failed to load resource"));
      m7.appConsoleErrors = m7.consoleErrors.filter((text) => !text.startsWith("Failed to load resource"));
      m7.resourceNotices = m7Notices.length;
      m7Check(m7.appConsoleErrors.length === 0, `the refusal must reach the reader, not the console: ${m7.appConsoleErrors.join(" | ")}`);
      m7Check(m7.pageErrors.length === 0, `no uncaught exception: ${m7.pageErrors.join(" | ")}`);
    } catch (err) {
      m7Failures.push(`the real-board leg could not run: ${err.message}`);
    } finally {
      if (m7Context) await m7Context.close();
      if (m7Taskd) await m7Taskd.close();
      if (m7Dir) rmSync(m7Dir, { recursive: true, force: true });
    }

    /* ---- UI fixes · dropdown anchoring, combo values, status dots, chips,
       cross-view narrowing and platform colours ----------------------------
       A self-contained pass: it reloads the board rather than inheriting the
       route/theme/language the routing leg left behind. Every assertion targets
       a behaviour Terry reported, so a regression here is a user-visible one,
       not a geometry nicety. */
    const uiFailures = [];
    const uiCheck = (ok, message) => {
      if (!ok) uiFailures.push(message);
    };
    const ui = {};
    try {
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.querySelectorAll("[data-card]").length > 0, null, { timeout: 10_000 });

      // ① Every filter dropdown opens *visibly*: fixed-position, anchored, and
      //    the point under its centre is the menu itself. Before the anchoring
      //    rule the 32px bar clipped the panel and the click fell through.
      ui.filters = {};
      for (const hook of ["data-filter-assignee", "data-filter-priority", "data-filter-status", "data-filter-label"]) {
        const control = page.locator(`[${hook}]`);
        await control.locator("summary").click();
        await page.waitForTimeout(60);
        ui.filters[hook] = await control.locator(".td-details-menu").evaluate((menu) => {
          const rect = menu.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return {
            position: getComputedStyle(menu).position,
            anchored: menu.getAttribute("data-anchored"),
            hitInside: hit !== null && menu.contains(hit),
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
          };
        });
        const reading = ui.filters[hook];
        uiCheck(reading.position === "fixed" && reading.anchored === "true", `${hook}: the menu is ${reading.position}/${reading.anchored}, not a fixed anchored panel`);
        uiCheck(reading.hitInside, `${hook}: the menu's centre is not hit-testable (the bar still clips it)`);
        await control.locator("summary").click();
        await page.waitForTimeout(30);
      }
      ui.barOverflow = await page.evaluate(() => getComputedStyle(document.querySelector("[data-filters]")).overflowX);
      uiCheck(ui.barOverflow === "auto", `[data-filters] overflow-x is ${ui.barOverflow}, the contract expects auto`);

      // ⑤ Setting a named assignee via the filter bar narrows Activity, NOT
      // Waiting (TP-0661: the global inbox desk is un-narrowed; TP-0614: the
      // filter bar's search menu is the named-assignee writer, sidebar press
      // routes to Agents instead).
      await page.click("[data-filter-assignee] > summary");
      await page.waitForTimeout(80);
      await page.fill("[data-filter-assignee-search]", "linus");
      await page.waitForTimeout(80);
      await page.click('[data-assignee-filter-option="linus"]');
      await page.waitForTimeout(80);
      await page.click('[data-nav-item="activity"]');
      await page.waitForFunction(() => document.querySelectorAll("[data-activity-row]").length > 0, null, { timeout: 10_000 });
      ui.activityActors = await page.locator("[data-activity-row]").evaluateAll((rows) => [...new Set(rows.map((row) => row.getAttribute("data-actor")))]);
      uiCheck(ui.activityActors.length > 0 && ui.activityActors.every((actor) => actor === "linus"), `Activity's narrowed rows name ${JSON.stringify(ui.activityActors)}, expected every row to be linus`);
      await page.click('[data-nav-item="waiting"]');
      await page.waitForFunction(() => document.querySelectorAll("[data-waiting-item]").length > 0, null, { timeout: 10_000 });
      ui.waitingActors = await page.locator("[data-waiting-item] [data-waiting-actor]").evaluateAll((els) => [...new Set(els.map((el) => el.textContent.trim()))]);
      uiCheck(ui.waitingActors.includes("linus") && ui.waitingActors.includes("elon"), `Waiting's un-narrowed desk names ${JSON.stringify(ui.waitingActors)}, expected both linus and elon`);

      // ⑥ The platform palette is mapped per theme. A probe row is enough: the
      //    sidebar's own rows cannot carry nine platforms without reworking the
      //    fixture, and the rule under test is the attribute → token mapping.
      ui.brand = await page.evaluate(() => {
        const root = document.documentElement;
        const previous = root.getAttribute("data-theme");
        const row = document.createElement("div");
        row.setAttribute("data-agent-row", "gemini");
        row.setAttribute("data-agent-brand", "gemini");
        const badge = document.createElement("span");
        badge.className = "td-platform-badge";
        badge.setAttribute("data-agent-platform", "gemini");
        const dot = document.createElement("span");
        dot.className = "td-platform-dot";
        const label = document.createElement("span");
        label.className = "td-platform-name";
        label.textContent = "gemini";
        badge.append(dot, label);
        const name = document.createElement("button");
        name.className = "td-agent-assignee";
        name.setAttribute("data-agent-assignee", "gemini-probe");
        name.textContent = "gemini";
        row.append(badge, name);
        document.body.append(row);
        root.setAttribute("data-theme", "dark");
        const dark = getComputedStyle(badge).color;
        if (previous === null) root.removeAttribute("data-theme");
        else root.setAttribute("data-theme", previous);
        const light = getComputedStyle(badge).color;
        const nameLight = getComputedStyle(name).color;
        row.remove();
        return { light, dark, nameLight, previous };
      });
      uiCheck(ui.brand.light === "rgb(66, 133, 244)", `the light Gemini badge is ${ui.brand.light}, expected #4285F4`);
      uiCheck(ui.brand.dark === "rgb(138, 180, 248)", `the dark Gemini badge is ${ui.brand.dark}, expected #8AB4F8`);
      uiCheck(
        ui.brand.nameLight !== ui.brand.light,
        `the assignee name is ${ui.brand.nameLight}, the platform hue leaked into it`,
      );

      // Back to the resting board for the legs after this one (there are none
      // today, but the fixtures are shared with future additions).
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.querySelectorAll("[data-card]").length > 0, null, { timeout: 10_000 });
    } catch (err) {
      uiFailures.push(`the UI-fix pass could not run: ${err.message}`);
    }

    /* I3 · reopen — a terminal card's one writable action. The fixture's TD-10
       is `done`; the probe opens it, proves the field controls are still
       read-only, checks the reason minimum, and reopens it. It runs after the
       other passes because it changes the fixture row's status. */
    const reopenFailures = [];
    const reopenCheck = (ok, message) => { if (!ok) reopenFailures.push(message); };
    try {
      await page.evaluate(() => document.querySelector('[data-card][data-identifier="TD-10"]')?.click());
      await page.waitForTimeout(300);

      const before = await page.evaluate(() => {
        const button = document.querySelector("[data-detail-reopen]");
        return {
          visible: !!button && !button.hidden,
          readonlyRoot: document.querySelector("[data-detail-drawer]")?.getAttribute("data-readonly") ?? null,
          statusDisabled: document.querySelector("[data-detail-status]")?.disabled ?? null,
        };
      });
      reopenCheck(before.visible, "the terminal drawer does not offer the reopen control");
      reopenCheck(before.readonlyRoot === "true", `the terminal drawer root does not state data-readonly (${before.readonlyRoot})`);
      reopenCheck(before.statusDisabled === true, "the terminal drawer's status control is not disabled");

      await page.evaluate(() => document.querySelector("[data-detail-reopen]")?.click());
      await page.waitForTimeout(80);

      const setReason = (value) =>
        page.evaluate((text) => {
          const input = document.querySelector("[data-detail-reopen-reason]");
          if (!input) return false;
          input.value = text;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        }, value);

      reopenCheck(await setReason("short"), "the reopen prompt did not render");
      await page.waitForTimeout(40);
      const shortDisabled = await page.evaluate(() => document.querySelector("[data-detail-reopen-confirm]")?.disabled ?? null);
      reopenCheck(shortDisabled === true, "the confirm is enabled with a reason shorter than 8 characters");

      await setReason("customer found a regression");
      await page.waitForTimeout(40);
      const longDisabled = await page.evaluate(() => document.querySelector("[data-detail-reopen-confirm]")?.disabled ?? null);
      reopenCheck(longDisabled === false, "the confirm stays disabled with a valid reason");

      await page.evaluate(() => document.querySelector("[data-detail-reopen-confirm]")?.click());
      await page.waitForTimeout(400);
      const after = await page.evaluate(() => ({
        chip: document.querySelector("[data-detail-status-chip]")?.getAttribute("data-status") ?? null,
        card: document.querySelector('[data-card][data-identifier="TD-10"]')?.getAttribute("data-status") ?? null,
        readonlyRoot: document.querySelector("[data-detail-drawer]")?.getAttribute("data-readonly") ?? null,
      }));
      reopenCheck(after.chip === "todo", `the drawer still shows ${after.chip} after reopening`);
      reopenCheck(after.card === "todo", `the card still reads ${after.card} after reopening`);
      reopenCheck(after.readonlyRoot === null, "the drawer stayed read-only after the reopen");

      await page.evaluate(() => document.querySelector("[data-detail-close]")?.click());
      await page.waitForTimeout(150);
    } catch (err) {
      reopenFailures.push(`the reopen probe could not run: ${err.message}`);
    }

    /* M6 · the Acceptance tab's two acts (B09). Runs last, because it writes:
       the send-back moves TD-7 out of `in_review` and the accept closes TD-8, so
       every earlier leg (above all the Waiting queue's three-row reading) has to
       have happened first. The fixture logs both writes in arrival order, which
       is the only place the "note, then move" order is a fact. */
    const acceptanceActFailures = [];
    const acceptanceActCheck = (ok, message) => { if (!ok) acceptanceActFailures.push(message); };
    try {
      const openAcceptanceTab = async (ref) => {
        await page.evaluate((identifier) => {
          document.querySelector(`[data-card][data-identifier="${identifier}"]`)?.click();
        }, ref);
        await page.waitForTimeout(300);
        await page.click('[data-detail-tab="acceptance"]');
        await page.waitForTimeout(120);
      };
      const closeDrawer = async () => {
        await page.evaluate(() => document.querySelector("[data-detail-close]")?.click());
        await page.waitForTimeout(150);
      };

      // A delivered human-mode card leads with its delivery summary (round,
      // author, conclusion) and offers both acts.
      await openAcceptanceTab("TD-7");
      const deliveredPanel = await page.evaluate(() => {
        const panel = document.querySelector('[data-detail-panel="acceptance"]');
        const summary = panel?.querySelector("[data-detail-acceptance-summary]");
        const list = panel?.querySelector(".td-dv-list");
        const text = (selector) => summary?.querySelector(selector)?.textContent?.trim() ?? "";
        return {
          hasSummary: summary !== null && summary !== undefined,
          round: text("[data-detail-acceptance-round]"),
          author: text("[data-detail-acceptance-author]"),
          conclusion: text("[data-detail-acceptance-conclusion]"),
          // TP-0123 — the delivery conclusion renders as Markdown; the exact
          // textContent assertion below still reads the same sentence.
          conclusionStrong: text("[data-detail-acceptance-conclusion] strong"),
          // The card's own acceptance item: the summary sits **above** the
          // criteria list, not beside or after it.
          summaryBeforeList:
            summary !== null && summary !== undefined && list !== null && list !== undefined
              ? (summary.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
              : false,
          accept: panel?.querySelector("[data-detail-accept]") !== null && panel?.querySelector("[data-detail-accept]") !== undefined,
          sendBack: panel?.querySelector("[data-detail-send-back]") !== null && panel?.querySelector("[data-detail-send-back]") !== undefined,
          statusOptions: [...document.querySelectorAll("[data-detail-status-option]")].map((el) => ({
            value: el.getAttribute("data-status-value"),
            disabled: el.disabled === true,
          })),
        };
      });
      acceptanceActCheck(deliveredPanel.hasSummary, "an in_review human-mode card shows no delivery summary");
      acceptanceActCheck(/round\s*1/i.test(deliveredPanel.round), `the delivery summary's round reads ${JSON.stringify(deliveredPanel.round)}, expected round 1`);
      acceptanceActCheck(deliveredPanel.author.includes("elon"), `the delivery summary's author reads ${JSON.stringify(deliveredPanel.author)}, expected elon`);
      acceptanceActCheck(
        deliveredPanel.conclusion === "Audit complete; findings written up.",
        `the delivery summary's conclusion reads ${JSON.stringify(deliveredPanel.conclusion)}`,
      );
      acceptanceActCheck(
        deliveredPanel.conclusionStrong === "complete",
        `the delivery summary's conclusion strong reads ${JSON.stringify(deliveredPanel.conclusionStrong)}, expected complete`,
      );
      acceptanceActCheck(deliveredPanel.summaryBeforeList, "the delivery summary does not render above the criteria list");
      acceptanceActCheck(deliveredPanel.accept, "a waiting card offers no Accept-and-close control");
      acceptanceActCheck(deliveredPanel.sendBack, "a waiting card offers no Send-back-for-rework control");
      const enabledStatuses = deliveredPanel.statusOptions
        .filter((option) => !option.disabled)
        .map((option) => option.value);
      // The rows render in board order (`in_progress` before `done`), so the
      // assertion is the enabled **set**, not the transition table's own order.
      acceptanceActCheck(
        enabledStatuses.slice().sort().join(",") === "canceled,done,in_progress",
        `an in_review card's status menu enables ${JSON.stringify(enabledStatuses)}, expected canceled + done + in_progress`,
      );

      // A refusal the client cannot foresee lands on the standard error path:
      // the alert opens, the toast carries the code's sentence, and the card
      // goes back to `in_review` (the optimistic status is rolled back).
      //
      // The refusal is the wire's `ok:false` envelope — the branch the client
      // actually takes (`services/api.js` reads `envelope.ok`, not the status).
      // It is answered 200 here on purpose: a synthetic 403 would also make
      // Chromium log "Failed to load resource" and red the harness's
      // zero-console-error bar, which says nothing about the app.
      const refuseMove = /\/api\/v1\/tasks\/TD-7\/move$/;
      await page.route(refuseMove, (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: false,
            error: { code: "ACCEPTANCE_FORBIDDEN", http: 403, message: "refused by the board's acceptance gate" },
          }),
        }),
      );
      await page.evaluate(() => document.querySelector("[data-detail-accept]")?.click());
      await page.waitForTimeout(450);
      const refusedAccept = await page.evaluate(() => ({
        chip: document.querySelector("[data-detail-status-chip]")?.getAttribute("data-status") ?? null,
        saveState: document.querySelector("[data-detail-save]")?.getAttribute("data-save-state") ?? null,
        alertHidden: document.querySelector("[data-detail-save-error]")?.hidden ?? null,
        // Danger toasts only: the reopen leg's success toast may still be on
        // screen, and "the last toast" must mean the refusal's.
        toast: [...document.querySelectorAll('[data-toast][data-toast-kind="danger"] [data-toast-text]')].map((el) => el.textContent.trim()).pop() ?? "",
      }));
      await page.unroute(refuseMove);
      acceptanceActCheck(refusedAccept.chip === "in_review", `a refused accept left the drawer showing ${refusedAccept.chip}, expected in_review`);
      acceptanceActCheck(refusedAccept.saveState === "error", `a refused accept left data-save-state=${refusedAccept.saveState}, expected error`);
      acceptanceActCheck(refusedAccept.alertHidden === false, "a refused accept did not open [data-detail-save-error]");
      acceptanceActCheck(
        refusedAccept.toast.includes("TD-7") && /cannot be closed by you/i.test(refusedAccept.toast),
        `a refused accept's toast reads ${JSON.stringify(refusedAccept.toast)}, expected the ACCEPTANCE_FORBIDDEN sentence`,
      );

      // Send back for rework — the note is required, and it is written before
      // the move. Comment first, then the move (stated in the delivery report):
      // a failed move leaves the note that explains the rework in place, while a
      // move-first order could strand the worker with no instructions.
      await page.evaluate(() => document.querySelector("[data-detail-send-back]")?.click());
      await page.waitForTimeout(80);
      const promptOpen = await page.evaluate(() => ({
        panel: document.querySelector("[data-detail-send-back-panel]") !== null && document.querySelector("[data-detail-send-back-panel]") !== undefined,
        note: document.querySelector("[data-detail-send-back-note]") !== null && document.querySelector("[data-detail-send-back-note]") !== undefined,
        disabled: document.querySelector("[data-detail-send-back-confirm]")?.disabled ?? null,
      }));
      acceptanceActCheck(promptOpen.panel && promptOpen.note, "Send back did not open its note prompt");
      acceptanceActCheck(promptOpen.disabled === true, "the send-back confirm is enabled with an empty note");

      await page.evaluate(() => {
        const input = document.querySelector("[data-detail-send-back-note]");
        input.value = "The findings file is still missing.";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.waitForTimeout(60);
      const readyDisabled = await page.evaluate(() => document.querySelector("[data-detail-send-back-confirm]")?.disabled ?? null);
      acceptanceActCheck(readyDisabled === false, "the send-back confirm stays disabled with a note");

      const writesBefore = data.writes.length;
      await page.evaluate(() => document.querySelector("[data-detail-send-back-confirm]")?.click());
      await page.waitForTimeout(500);
      const sentBack = await page.evaluate(() => ({
        chip: document.querySelector("[data-detail-status-chip]")?.getAttribute("data-status") ?? null,
        card: document.querySelector('[data-card][data-identifier="TD-7"]')?.getAttribute("data-status") ?? null,
        prompt: document.querySelector("[data-detail-send-back-panel]") !== null && document.querySelector("[data-detail-send-back-panel]") !== undefined,
      }));
      const sendBackWrites = data.writes.slice(writesBefore);
      const [noteWrite, moveWrite] = sendBackWrites;
      acceptanceActCheck(sendBackWrites.length === 2, `send back wrote ${sendBackWrites.length} time(s), expected the note then the move`);
      acceptanceActCheck(
        noteWrite?.verb === "comment" && noteWrite?.ref === "TD-7" && noteWrite?.body === "The findings file is still missing.",
        `send back's first write is ${JSON.stringify(noteWrite)}, expected the note`,
      );
      acceptanceActCheck(
        moveWrite?.verb === "move" && moveWrite?.from === "in_review" && moveWrite?.to === "in_progress",
        `send back's second write is ${JSON.stringify(moveWrite)}, expected in_review → in_progress`,
      );
      acceptanceActCheck(moveWrite?.delivery_round === 2, `send back started round ${moveWrite?.delivery_round}, expected a new round (2)`);
      acceptanceActCheck(sentBack.chip === "in_progress", `the drawer still shows ${sentBack.chip} after send back`);
      acceptanceActCheck(sentBack.card === "in_progress", `the card still reads ${sentBack.card} after send back`);
      acceptanceActCheck(sentBack.prompt === false, "the send-back prompt stays open after the move");
      acceptanceActCheck(
        (await page.evaluate(() => document.querySelector("[data-detail-accept]") !== null && document.querySelector("[data-detail-accept]") !== undefined)) === false,
        "the acceptance actions stayed after the card left in_review",
      );

      // Accept and close on a second waiting card (TD-8 has no report, so the
      // summary is legitimately absent while the acts are present).
      await openAcceptanceTab("TD-8");
      const beforeAccept = await page.evaluate(() => ({
        summary: document.querySelector("[data-detail-acceptance-summary]") !== null && document.querySelector("[data-detail-acceptance-summary]") !== undefined,
        accept: document.querySelector("[data-detail-accept]") !== null && document.querySelector("[data-detail-accept]") !== undefined,
      }));
      acceptanceActCheck(beforeAccept.accept, "a waiting card with no report offers no Accept-and-close control");
      acceptanceActCheck(beforeAccept.summary === false, "a card with no report rendered a delivery summary");
      const acceptBefore = data.writes.length;
      await page.evaluate(() => document.querySelector("[data-detail-accept]")?.click());
      await page.waitForTimeout(500);
      const accepted = await page.evaluate(() => ({
        chip: document.querySelector("[data-detail-status-chip]")?.getAttribute("data-status") ?? null,
        card: document.querySelector('[data-card][data-identifier="TD-8"]')?.getAttribute("data-status") ?? null,
      }));
      const acceptWrites = data.writes.slice(acceptBefore);
      acceptanceActCheck(
        acceptWrites.length === 1 && acceptWrites[0]?.verb === "move" && acceptWrites[0]?.to === "done",
        `accept wrote ${JSON.stringify(acceptWrites)}, expected one in_review → done move`,
      );
      acceptanceActCheck(accepted.chip === "done", `the drawer still shows ${accepted.chip} after accepting`);
      acceptanceActCheck(accepted.card === "done", `the card still reads ${accepted.card} after accepting`);

      // Absent when the board's answer is false: a backlog card on `off` mode.
      // Its delivery summary still renders (that is report data, not an action
      // state).
      await openAcceptanceTab("TD-1");
      const notWaiting = await page.evaluate(() => ({
        summary: document.querySelector("[data-detail-acceptance-summary]") !== null && document.querySelector("[data-detail-acceptance-summary]") !== undefined,
        accept: document.querySelector("[data-detail-accept]") !== null && document.querySelector("[data-detail-accept]") !== undefined,
        sendBack: document.querySelector("[data-detail-send-back]") !== null && document.querySelector("[data-detail-send-back]") !== undefined,
        // ADR 0014 — the review cards that audited TD-1, read-only. Each row
        // names the review by identifier **and title**, and its status wears the
        // head's chip (`badge-sm td-chip td-chip-status`) rather than bare text.
        reviewRounds: [...document.querySelectorAll("[data-detail-review-rounds] [data-review-round]")].map((el) => ({
          round: el.getAttribute("data-review-round"),
          identifier: el.querySelector("[data-review-identifier]")?.textContent?.trim() ?? "",
          title: el.querySelector("[data-review-title]")?.textContent?.trim() ?? "",
          status: el.getAttribute("data-review-status"),
          statusChipClass: el.querySelector("[data-review-status-chip]")?.getAttribute("class") ?? "",
          statusChipStatus: el.querySelector("[data-review-status-chip]")?.getAttribute("data-status") ?? null,
          statusChipLabel: el.querySelector("[data-review-status-chip]")?.textContent?.trim() ?? "",
        })),
      }));
      acceptanceActCheck(notWaiting.accept === false, "a card that is not acceptance-waiting still offers Accept and close");
      acceptanceActCheck(notWaiting.sendBack === false, "a card that is not acceptance-waiting still offers Send back");
      acceptanceActCheck(notWaiting.summary, "a backlog card with reports lost its delivery summary");
      acceptanceActCheck(notWaiting.reviewRounds.length === 1, `the Acceptance tab lists ${notWaiting.reviewRounds.length} review rounds, expected 1`);
      acceptanceActCheck(notWaiting.reviewRounds[0]?.round === "1", `the review round reads ${JSON.stringify(notWaiting.reviewRounds[0]?.round)}, expected 1`);
      acceptanceActCheck(notWaiting.reviewRounds[0]?.identifier === "TD-REV", `the review round names ${JSON.stringify(notWaiting.reviewRounds[0]?.identifier)}, expected TD-REV`);
      acceptanceActCheck(
        notWaiting.reviewRounds[0]?.title === "Review the onboarding copy",
        `the review round's title reads ${JSON.stringify(notWaiting.reviewRounds[0]?.title)}, expected the review card's title`,
      );
      acceptanceActCheck(notWaiting.reviewRounds[0]?.status === "done", `the review round's status reads ${JSON.stringify(notWaiting.reviewRounds[0]?.status)}, expected done`);
      // The status is the card's own chip, not a bare word: the same three daisyUI
      // / brand classes the drawer head and the list row carry, reading the same
      // `data-status` the `[data-status]` colour map keys on. A word alone would
      // pass a text check while losing the dot and the pill.
      const reviewChipClasses = String(notWaiting.reviewRounds[0]?.statusChipClass ?? "").split(/\s+/);
      acceptanceActCheck(
        ["badge", "badge-sm", "td-chip", "td-chip-status"].every((name) => reviewChipClasses.includes(name)),
        `the review round's status chip classes read ${JSON.stringify(reviewChipClasses)}, expected badge badge-sm td-chip td-chip-status`,
      );
      acceptanceActCheck(
        notWaiting.reviewRounds[0]?.statusChipStatus === "done",
        `the review status chip reads ${JSON.stringify(notWaiting.reviewRounds[0]?.statusChipStatus)}, expected done`,
      );
      acceptanceActCheck(
        (notWaiting.reviewRounds[0]?.statusChipLabel ?? "").length > 0,
        "the review status chip carries no status word",
      );

      await closeDrawer();

      // TP-0261 — the board no longer hides the review kind: the resting All
      // renders it, the separate review switch is gone, and Kind=Review is the
      // one way to isolate it. The fixture's TD-REV audits TD-1.
      const reviewAtRest = await page.evaluate(() => ({
        card: document.querySelector('[data-card][data-identifier="TD-REV"]') !== null,
        switchNodes: document.querySelectorAll(
          "[data-filter-reviews], [data-filter-reviews-switch]",
        ).length,
      }));
      acceptanceActCheck(
        reviewAtRest.card,
        "the resting board must render the review card — All includes review",
      );
      acceptanceActCheck(
        reviewAtRest.switchNodes === 0,
        `the review switch is still rendered (${reviewAtRest.switchNodes} nodes)`,
      );

      // Kind → Review isolates it; the count takes the filtered form.
      await page.click("[data-filter-kind] > summary");
      await page.waitForTimeout(80);
      await page.click('[data-filter-kind-option][data-kind-value="review"]');
      await page.waitForTimeout(150);
      const reviewNarrowed = await page.evaluate(() => ({
        ids: [...document.querySelectorAll("[data-card]")].map((el) =>
          el.getAttribute("data-identifier"),
        ),
        value: document.querySelector("[data-filter-kind]")?.getAttribute("data-filter-kind-value") ?? null,
        text: document.querySelector("[data-filter-kind-text]")?.textContent.trim() ?? null,
      }));
      // TP-0352 adds TD-EVO-REV (the evolution's round-2 review). Both are
      // review rows; the filter narrows to exactly that kind, in board order.
      acceptanceActCheck(
        JSON.stringify(reviewNarrowed.ids) === JSON.stringify(["TD-EVO-REV", "TD-REV"]),
        `Kind → Review left ${reviewNarrowed.ids.join(",")} on the board, expected TD-EVO-REV and TD-REV`,
      );
      acceptanceActCheck(
        reviewNarrowed.value === "review" && ["Kind: Review", "类型：Review"].includes(reviewNarrowed.text),
        `the Kind trigger says ${JSON.stringify(reviewNarrowed.value)} / ${JSON.stringify(reviewNarrowed.text)}`,
      );

      // TP-0339 — the review card names the card it audits. TD-REV audits
      // TD-1, round 1, and the line states the reference, never the internal id.
      const reviewLine = await page.evaluate(() => {
        const card = document.querySelector('[data-card][data-identifier="TD-REV"]');
        const summary = card?.querySelector("[data-review-summary]");
        const html = summary?.innerHTML ?? "";
        return {
          of: summary?.getAttribute("data-review-of") ?? null,
          round: summary?.getAttribute("data-review-round") ?? null,
          metrics: (summary?.querySelector("[data-review-metrics]")?.textContent ?? "").trim(),
          leaksInternalId: /td_[A-Za-z0-9_]+/.test(html),
        };
      });
      acceptanceActCheck(
        reviewLine.of === "TD-1",
        `the review line names ${JSON.stringify(reviewLine.of)}, expected TD-1`,
      );
      acceptanceActCheck(
        reviewLine.round === "1",
        `the review line states round ${JSON.stringify(reviewLine.round)}, expected 1`,
      );
      acceptanceActCheck(
        reviewLine.metrics.includes("Reviews TD-1") && reviewLine.metrics.includes("Round 1"),
        `the review line reads ${JSON.stringify(reviewLine.metrics)}, expected "Reviews TD-1 · Round 1"`,
      );
      acceptanceActCheck(
        reviewLine.leaksInternalId === false,
        "the review line leaks an internal id",
      );

      // The drawer speaks the same discriminant word as the board and the
      // list: a review card's badge reads Review, never Task.
      await page.evaluate(() => {
        document.querySelector('[data-card][data-identifier="TD-REV"]')?.click();
      });
      await page.waitForTimeout(300);
      const reviewKind = await page.evaluate(() => ({
        kind: document.querySelector("[data-detail-kind]")?.getAttribute("data-kind") ?? null,
        label: document.querySelector("[data-detail-kind-label]")?.textContent.trim() ?? null,
        // TP-0259 — the card says it too, not only the drawer.
        cardLabel:
          document.querySelector('[data-card][data-identifier="TD-REV"] .td-kind')?.textContent.trim() ?? null,
      }));
      acceptanceActCheck(
        ["Review", "审核"].includes(reviewKind.cardLabel),
        `a review card's card badge reads ${JSON.stringify(reviewKind.cardLabel)}, expected Review`,
      );
      acceptanceActCheck(
        reviewKind.kind === "review",
        `a review card's kind badge says data-kind=${JSON.stringify(reviewKind.kind)}, expected "review"`,
      );
      acceptanceActCheck(
        ["Review", "审核"].includes(reviewKind.label),
        `a review card's kind badge reads ${JSON.stringify(reviewKind.label)}, expected Review`,
      );

      // TP-0339 — the drawer's fifth Relations group lists the audited card:
      // reference, title and stage chip. TD-REV has no other relation, so this
      // is also the case that used to say "no relations".
      await page.click('[data-detail-tab="relations"]');
      await page.waitForTimeout(150);
      const reviewOfGroup = await page.evaluate(() => ({
        title: (document.querySelector('[data-rel-group="review-of"] .td-rel-group-title')?.textContent ?? "").trim(),
        value: (document.querySelector("[data-detail-review-of-value]")?.textContent ?? "").trim(),
        ofTitle: (document.querySelector("[data-detail-review-of-title]")?.textContent ?? "").trim(),
        status: document.querySelector("[data-detail-review-of-status]")?.getAttribute("data-status") ?? null,
        statusLabel: (document.querySelector("[data-detail-review-of-status-label]")?.textContent ?? "").trim(),
        none: document.querySelector('[data-detail-relations] [data-i18n="relations.none"]') !== null,
      }));
      acceptanceActCheck(
        ["Reviews", "审核对象"].includes(reviewOfGroup.title),
        `the review-of group is titled ${JSON.stringify(reviewOfGroup.title)}, expected Reviews`,
      );
      acceptanceActCheck(
        reviewOfGroup.value === "TD-1",
        `the review-of row names ${JSON.stringify(reviewOfGroup.value)}, expected TD-1`,
      );
      acceptanceActCheck(
        reviewOfGroup.ofTitle === "Draft the onboarding copy",
        `the review-of row's title is ${JSON.stringify(reviewOfGroup.ofTitle)}, expected "Draft the onboarding copy"`,
      );
      acceptanceActCheck(
        reviewOfGroup.status === "backlog" && reviewOfGroup.statusLabel.length > 0,
        `the review-of row's chip is ${JSON.stringify([reviewOfGroup.status, reviewOfGroup.statusLabel])}, expected backlog + a status word`,
      );
      acceptanceActCheck(
        reviewOfGroup.none === false,
        "a card whose only relation is the audited card still shows relations.none",
      );
      await closeDrawer();

      // …and having a row of its own does not merge it into `task`: a Task
      // filter drops it, and the bar's Clear restores the resting All.
      await page.click("[data-filter-kind] > summary");
      await page.waitForTimeout(80);
      await page.click('[data-filter-kind-option][data-kind-value="task"]');
      await page.waitForTimeout(150);
      const reviewUnderTask = await page.evaluate(
        () => document.querySelector('[data-card][data-identifier="TD-REV"]') !== null,
      );
      acceptanceActCheck(reviewUnderTask === false, "a Task filter still shows the review card");

      await page.click("[data-filters] [data-filter-clear]");
      await page.waitForTimeout(150);
      const reviewRestored = await page.evaluate(
        () => document.querySelector('[data-card][data-identifier="TD-REV"]') !== null,
      );
      acceptanceActCheck(reviewRestored, "Clear did not restore the review card");

      // TP-0125 — the cancel confirmation, on both faces the board offers it:
      // a claimed card's move menu, and the drawer's status combo. Dismissing
      // writes nothing; accepting writes exactly one `in_progress → canceled`.
      await closeDrawer();

      const cancelMenuBefore = data.writes.length;
      await page.evaluate(() => {
        const card = document.querySelector('[data-card][data-identifier="TD-5"]');
        card?.querySelector("[data-card-menu]")?.click();
      });
      // Vue renders the menu on its own tick; read after it lands.
      await page.waitForTimeout(120);
      const progressMenu = await page.evaluate(() =>
        [...document.querySelectorAll("[data-move-to]")].map((el) => el.getAttribute("data-status")),
      );
      acceptanceActCheck(
        progressMenu.join(",") === "canceled,todo,backlog",
        `an in_progress card's move menu offers ${JSON.stringify(progressMenu)}, expected canceled + todo + backlog`,
      );
      await page.evaluate(() => document.querySelector('[data-move-to][data-status="canceled"]')?.click());
      await page.waitForTimeout(120);
      acceptanceActCheck(
        await page.evaluate(() => document.querySelector("[data-confirm-dialog]")?.hasAttribute("hidden") === false),
        "the board's cancel did not ask for confirmation",
      );
      await page.evaluate(() => document.querySelector("[data-confirm-dismiss]")?.click());
      await page.waitForTimeout(120);
      acceptanceActCheck(
        data.writes.length === cancelMenuBefore,
        "dismissing the board confirmation wrote something",
      );
      acceptanceActCheck(
        await page.evaluate(() => document.querySelector("[data-confirm-dialog]")?.hasAttribute("hidden") === true),
        "the confirmation stayed open after Dismiss",
      );

      await page.evaluate(() => {
        const card = document.querySelector('[data-card][data-identifier="TD-5"]');
        card?.querySelector("[data-card-menu]")?.click();
      });
      await page.waitForTimeout(80);
      await page.evaluate(() => document.querySelector('[data-move-to][data-status="canceled"]')?.click());
      await page.waitForTimeout(80);
      await page.evaluate(() => document.querySelector("[data-confirm-accept]")?.click());
      await page.waitForTimeout(400);
      const menuCancelWrites = data.writes.slice(cancelMenuBefore);
      acceptanceActCheck(
        menuCancelWrites.length === 1 &&
          menuCancelWrites[0]?.verb === "move" &&
          menuCancelWrites[0]?.from === "in_progress" &&
          menuCancelWrites[0]?.to === "canceled",
        `the board's confirmed cancel wrote ${JSON.stringify(menuCancelWrites)}, expected one in_progress → canceled move`,
      );

      await page.evaluate(() => document.querySelector('[data-card][data-identifier="TD-6"]')?.click());
      await page.waitForTimeout(300);
      const drawerCancelBefore = data.writes.length;
      await page.evaluate(() => document.querySelector("[data-detail-status]")?.click());
      await page.waitForTimeout(80);
      // The drawer selects on `mousedown` (so the option press is not read as a
      // blur that closes the menu); a synthetic click never fires it.
      await page.evaluate(() => {
        document
          .querySelector('[data-detail-status-option][data-status-value="canceled"]')
          ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      });
      await page.waitForTimeout(120);
      acceptanceActCheck(
        await page.evaluate(() => document.querySelector("[data-confirm-dialog]")?.hasAttribute("hidden") === false),
        "the drawer's cancel did not ask for confirmation",
      );
      await page.evaluate(() => document.querySelector("[data-confirm-accept]")?.click());
      await page.waitForTimeout(500);
      const drawerCancelWrites = data.writes.slice(drawerCancelBefore);
      acceptanceActCheck(
        drawerCancelWrites.length === 1 &&
          drawerCancelWrites[0]?.verb === "move" &&
          drawerCancelWrites[0]?.from === "in_progress" &&
          drawerCancelWrites[0]?.to === "canceled",
        `the drawer's confirmed cancel wrote ${JSON.stringify(drawerCancelWrites)}, expected one in_progress → canceled move`,
      );
      await closeDrawer();

      // TP-0242 — the acceptance gate is the board's, and the drawer follows it
      // in both directions. TD-18 is a `human` card in review that the board has
      // not cleared (`acceptance_ready: false`): no act, and a reason line. Flip
      // the board's answer and re-read: the controls appear, the reason goes.
      await openAcceptanceTab("TD-18");
      const notCleared = await page.evaluate(() => ({
        accept: document.querySelector("[data-detail-accept]") !== null,
        sendBack: document.querySelector("[data-detail-send-back]") !== null,
        reason: document.querySelector("[data-detail-acceptance-blocked]")?.textContent?.trim() ?? "",
      }));
      acceptanceActCheck(notCleared.accept === false, "a card the board has not cleared offers Accept and close");
      acceptanceActCheck(notCleared.sendBack === false, "a card the board has not cleared offers Send back");
      acceptanceActCheck(notCleared.reason.length > 0, "a card the board has not cleared does not say why");
      await closeDrawer();

      data.tasks.find((task) => task.identifier === "TD-18").acceptance_ready = true;
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(400);
      await openAcceptanceTab("TD-18");
      const cleared = await page.evaluate(() => ({
        accept: document.querySelector("[data-detail-accept]") !== null,
        sendBack: document.querySelector("[data-detail-send-back]") !== null,
        reason: document.querySelector("[data-detail-acceptance-blocked]")?.textContent?.trim() ?? "",
      }));
      acceptanceActCheck(cleared.accept === true, "a card the board cleared still offers no Accept and close");
      acceptanceActCheck(cleared.sendBack === true, "a card the board cleared still offers no Send back");
      acceptanceActCheck(cleared.reason === "", "a card the board cleared still shows the not-ready reason");
      await closeDrawer();
    } catch (err) {
      acceptanceActFailures.push(`the acceptance-acts probe could not run: ${err.message}`);
    }

    /* ---- TP-0614 · B28 Agents view DOM contract leg -----------------------
       Exercises the full Agents view contract via in-page `click()` (and deep
       link): nav overview, sidebar roster press with role param (without
       writing any filter), 5-metric strip + claude-only cost, shared-grid runs
       table, clickable zero-run empty state (`linus`), idempotent repeat
       select, nav re-press clear, zh i18n, and zero console/page errors. */
    const b28Failures = [];
    const b28Check = (ok, message) => { if (!ok) b28Failures.push(message); };
    try {
      await page.setViewportSize({ width: 1512, height: 950 });
      await page.evaluate(() => document.querySelector('[data-nav-item="board"]')?.click());
      await page.waitForTimeout(150);

      const readB28 = () => page.evaluate(() => {
        const root = document.querySelector("[data-agents-view]");
        const attr = (el, name) => (el ? el.getAttribute(name) : null);
        const hidden = (sel) => {
          const el = document.querySelector(sel);
          return !el || el.hasAttribute("hidden") || getComputedStyle(el).display === "none";
        };
        const rows = [...document.querySelectorAll("[data-agents-row]")];
        const rowData = Object.fromEntries(rows.map((row) => {
          const name = attr(row, "data-agents-name");
          const metrics = Object.fromEntries(
            [...row.querySelectorAll("[data-agents-metric]")].map((m) => [
              attr(m, "data-agents-metric"),
              {
                text: m.textContent?.trim() ?? "",
                missing: m.querySelector(".td-st-missing") !== null,
                missingTitle: m.querySelector(".td-st-missing")?.getAttribute("title") ?? null,
              },
            ]),
          );
          return [name, {
            platform: attr(row, "data-agents-platform"),
            selectCount: row.querySelectorAll("[data-agents-select]").length,
            metricCount: row.querySelectorAll("[data-agents-metric]").length,
            current: attr(row.querySelector("[data-agents-select]"), "aria-current"),
            now: row.querySelector("[data-agents-now]")?.textContent?.trim() ?? null,
            metrics,
          }];
        }));
        const headCols = document.querySelector("[data-agents-runs-columns]");
        const firstRun = document.querySelector("[data-agents-run]");
        const trackCount = (el) => {
          if (!el) return 0;
          const cols = getComputedStyle(el).gridTemplateColumns.trim();
          return cols && cols !== "none" ? cols.split(/\s+/).length : 0;
        };
        return {
          pathname: location.pathname,
          search: location.search,
          navCurrent: attr(document.querySelector('[data-nav-item][aria-current="page"]'), "data-nav-item"),
          navCount: document.querySelectorAll("[data-nav-item]").length,
          viewHidden: hidden("[data-agents-view]"),
          filtersHidden: hidden("[data-filters]"),
          viewTogglePressed: document.querySelectorAll('[data-view-toggle] [data-view][aria-pressed="true"]').length,
          role: attr(root, "data-agents-role"),
          title: document.querySelector("[data-agents-title]")?.textContent?.trim() ?? "",
          rowCount: rows.length,
          rowData,
          selectedButtons: [...document.querySelectorAll('[data-agents-select][aria-current="true"]')]
            .map((el) => attr(el.closest("[data-agents-row]"), "data-agents-name")),
          sidebarCurrent: [...document.querySelectorAll('[data-agent-assignee][aria-current="true"]')]
            .map((el) => attr(el, "data-assignee")),
          sidebarPressed: document.querySelectorAll("[data-agent-assignee][aria-pressed]").length,
          assigneeValue: attr(document.querySelector("[data-filter-assignee]"), "data-filter-assignee-value"),
          statusValue: attr(document.querySelector("[data-filter-status]"), "data-filter-status-value"),
          activeCapsules: document.querySelectorAll('[data-assignee-item][data-assignee-active="true"]').length,
          chipHidden: hidden("[data-agents-runs-role]"),
          chipText: document.querySelector("[data-agents-runs-role]")?.textContent?.trim() ?? "",
          unselectedHidden: hidden("[data-agents-runs-unselected]"),
          emptyHidden: hidden("[data-agents-runs-empty]"),
          emptyText: document.querySelector("[data-agents-runs-empty] .td-empty-title")?.textContent?.trim() ?? "",
          tableHidden: hidden("[data-agents-runs-body]"),
          runCount: document.querySelectorAll("[data-agents-run]").length,
          runIds: [...document.querySelectorAll("[data-agents-run-id]")].map((el) => el.textContent?.trim() ?? ""),
          runOwners: [...document.querySelectorAll("[data-agents-run-owner]")].map((el) => el.textContent?.trim() ?? ""),
          runOutcomes: [...document.querySelectorAll("[data-agents-run]")].map((el) => attr(el, "data-run-outcome")),
          runCosts: [...document.querySelectorAll("[data-agents-run-cost]")].map((el) => ({
            text: el.textContent?.trim() ?? "",
            missing: el.querySelector(".td-st-missing") !== null,
          })),
          headTracks: trackCount(headCols),
          runTracks: trackCount(firstRun),
          pulseCards: [...document.querySelectorAll("[data-agents-pulse] [data-agents-pulse-card]")].map((el) => attr(el, "data-agents-pulse-card")),
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });

      // C1: Nav press → overview face (`/agents`, no role, all-agents runs table shown by default, filters hidden)
      await page.evaluate(() => document.querySelector('[data-nav-item="agents"]')?.click());
      await page.waitForTimeout(250);
      const b28Overview = await readB28();
      b28Check(
        JSON.stringify(b28Overview.pulseCards) === JSON.stringify(["roles", "turns", "workload", "cost"]),
        `B28 pulse cards ${JSON.stringify(b28Overview.pulseCards)}`,
      );
      b28Check(b28Overview.navCount === 5, `B28 C1: nav count ${b28Overview.navCount} !== 5`);
      b28Check(b28Overview.navCurrent === "agents", `B28 C1: navCurrent ${b28Overview.navCurrent} !== agents`);
      b28Check(b28Overview.pathname === "/agents" && b28Overview.search === "", `B28 C1: URL ${b28Overview.pathname}${b28Overview.search}`);
      b28Check(b28Overview.viewHidden === false, "B28 C1: agents view must be visible");
      b28Check(b28Overview.filtersHidden === true, "B28 C1: filters bar must hide on agents view");
      b28Check(b28Overview.viewTogglePressed === 0, `B28 C1: topbar view toggle pressed count ${b28Overview.viewTogglePressed} !== 0`);
      b28Check(b28Overview.role === null, `B28 C1: overview role must be absent, got ${b28Overview.role}`);
      b28Check(b28Overview.selectedButtons.length === 0, `B28 C1: overview must have 0 aria-current rows`);
      b28Check(
        b28Overview.tableHidden === false && b28Overview.emptyHidden === true && b28Overview.unselectedHidden === true,
        `B28 C1: overview must display all-agents runs table (tableHidden=${b28Overview.tableHidden}, emptyHidden=${b28Overview.emptyHidden})`,
      );
      b28Check(b28Overview.runCount === 6, `B28 C1: overview all-agents run count ${b28Overview.runCount} !== 6`);
      b28Check(
        ["jobs", "elon", "assistant"].every((name) => b28Overview.runOwners.includes(name)),
        `B28 C1: overview run owners ${JSON.stringify(b28Overview.runOwners)}`,
      );
      b28Check(
        ["TD-5", "TD-10"].every((ref) => b28Overview.runIds.includes(ref)),
        `B28 C1: runs must display readable task identifiers (including done TD-10), got ${JSON.stringify(b28Overview.runIds)}`,
      );
      b28Check(b28Overview.chipHidden === true, "B28 C1: scope chip must stay hidden on overview");
      b28Check(b28Overview.rowCount >= 4, `B28 C1: roster row count ${b28Overview.rowCount}`);
      b28Check(
        Object.values(b28Overview.rowData).every((r) => r.selectCount === 1 && r.metricCount === 5),
        "B28 A9/A10: every roster row must carry 1 select button and 5 metrics",
      );
      b28Check(b28Overview.overflowX <= 0, `B28 C1: horizontal overflow ${b28Overview.overflowX}px`);

      // C2: From board, sidebar roster press on `jobs` → `/agents?role=jobs` without writing filters
      await page.evaluate(() => document.querySelector('[data-nav-item="board"]')?.click());
      await page.waitForTimeout(150);
      await page.evaluate(() => document.querySelector('[data-agent-assignee="jobs"]')?.click());
      await page.waitForTimeout(250);
      const b28Jobs = await readB28();
      b28Check(b28Jobs.pathname === "/agents" && b28Jobs.search === "?role=jobs", `B28 C2: URL ${b28Jobs.pathname}${b28Jobs.search}`);
      b28Check(b28Jobs.viewHidden === false && b28Jobs.role === "jobs", `B28 C2: role ${b28Jobs.role}`);
      b28Check(JSON.stringify(b28Jobs.selectedButtons) === JSON.stringify(["jobs"]), `B28 C2: selectedButtons ${b28Jobs.selectedButtons.join(",")}`);
      b28Check(JSON.stringify(b28Jobs.sidebarCurrent) === JSON.stringify(["jobs"]), `B28 C2: sidebarCurrent ${b28Jobs.sidebarCurrent.join(",")}`);
      b28Check(b28Jobs.sidebarPressed === 0, `B28 C2: sidebarPressed ${b28Jobs.sidebarPressed} !== 0`);
      b28Check(b28Jobs.assigneeValue === "all" && b28Jobs.statusValue === "all", `B28 C2: filters mutated (${b28Jobs.assigneeValue}/${b28Jobs.statusValue})`);
      b28Check(b28Jobs.activeCapsules === 0, `B28 C2: activeCapsules ${b28Jobs.activeCapsules} !== 0`);
      b28Check(b28Jobs.chipHidden === false && b28Jobs.chipText === "jobs", `B28 C2: scope chip ${b28Jobs.chipText}`);
      b28Check(b28Jobs.tableHidden === false && b28Jobs.emptyHidden === true && b28Jobs.unselectedHidden === true, "B28 C2: jobs runs table must be the sole visible face");
      b28Check(b28Jobs.runCount === 3, `B28 C2: jobs run count ${b28Jobs.runCount} !== 3`);
      b28Check(b28Jobs.rowData.jobs?.metrics.turns.text === "42", `B28 C2: jobs turns ${b28Jobs.rowData.jobs?.metrics.turns.text}`);
      b28Check(b28Jobs.rowData.jobs?.metrics.cost.text === "$2.87", `B28 C2: jobs cost ${b28Jobs.rowData.jobs?.metrics.cost.text}`);
      b28Check(b28Jobs.runCosts.every((c) => c.text.startsWith("$") && !c.missing), "B28 A17: claude runs must format cost with $");
      b28Check(b28Jobs.headTracks === 5 && b28Jobs.runTracks === 5, `B28 R6: shared 5-column grid (${b28Jobs.headTracks}/${b28Jobs.runTracks})`);

      // C3: In-view click on zero-run role `linus` → empty state + all 5 metrics em dash (never 0)
      await page.evaluate(() => document.querySelector('[data-agents-row][data-agents-name="linus"] [data-agents-select]')?.click());
      await page.waitForTimeout(250);
      const b28Linus = await readB28();
      b28Check(b28Linus.role === "linus" && b28Linus.search === "?role=linus", `B28 C3: linus role/url ${b28Linus.role} ${b28Linus.search}`);
      b28Check(b28Linus.emptyHidden === false && b28Linus.tableHidden === true && b28Linus.unselectedHidden === true, "B28 C3: empty state must be sole visible face");
      b28Check(b28Linus.emptyText === "No runs from linus in the last 7 days.", `B28 C3: empty copy ${JSON.stringify(b28Linus.emptyText)}`);
      b28Check(
        Object.values(b28Linus.rowData.linus?.metrics ?? {}).every((m) => m.missing && m.text === "—"),
        "B28 R3: zero-run role must render em dash on all 5 metrics, never 0",
      );

      // C5: Repeat select on `linus` is idempotent
      await page.evaluate(() => document.querySelector('[data-agents-row][data-agents-name="linus"] [data-agents-select]')?.click());
      await page.waitForTimeout(150);
      const b28Repeat = await readB28();
      b28Check(b28Repeat.role === "linus" && b28Repeat.selectedButtons.length === 1, "B28 C5: repeat select must stay idempotent");

      // R4: Non-claude role (`elon`) shows em dash cost on both strip and runs
      await page.evaluate(() => document.querySelector('[data-agents-row][data-agents-name="elon"] [data-agents-select]')?.click());
      await page.waitForTimeout(250);
      const b28Elon = await readB28();
      b28Check(b28Elon.rowData.elon?.metrics.cost.missing === true && b28Elon.rowData.elon?.metrics.cost.text === "—", "B28 R4: non-claude summary cost must render em dash");
      b28Check(b28Elon.runCount === 2 && b28Elon.runCosts.every((c) => c.missing && c.text === "—"), "B28 R4: non-claude run cost must render em dash");

      // In-header "Show all roles" reset button returns directly to all-agents runs
      await page.evaluate(() => document.querySelector("[data-agents-runs-reset]")?.click());
      await page.waitForTimeout(200);
      const b28ResetBtn = await readB28();
      b28Check(
        b28ResetBtn.role === null && b28ResetBtn.search === "" && b28ResetBtn.tableHidden === false && b28ResetBtn.runCount === 6,
        `B28 reset button failed: role=${b28ResetBtn.role} search=${b28ResetBtn.search} runs=${b28ResetBtn.runCount}`,
      );
      await page.evaluate(() => document.querySelector('[data-agents-row][data-agents-name="elon"] [data-agents-select]')?.click());
      await page.waitForTimeout(150);

      // C4: Nav re-press clears role back to overview (all-agents runs table)
      await page.evaluate(() => document.querySelector('[data-nav-item="agents"]')?.click());
      await page.waitForTimeout(200);
      const b28Cleared = await readB28();
      b28Check(b28Cleared.role === null && b28Cleared.search === "", `B28 C4: nav re-press must clear role (${b28Cleared.role}/${b28Cleared.search})`);
      b28Check(
        b28Cleared.tableHidden === false && b28Cleared.runCount === 6 && b28Cleared.selectedButtons.length === 0,
        `B28 C4: overview all-agents runs restored on nav re-press (tableHidden=${b28Cleared.tableHidden}, runs=${b28Cleared.runCount})`,
      );

      // C6: zh language check
      await page.evaluate(() => document.querySelector("[data-lang-switch]")?.click());
      await page.waitForTimeout(90);
      await page.evaluate(() => document.querySelector('[data-lang-option="zh"]')?.click());
      await page.waitForTimeout(150);
      await page.evaluate(() => document.querySelector('[data-agents-row][data-agents-name="linus"] [data-agents-select]')?.click());
      await page.waitForTimeout(200);
      const b28Zh = await readB28();
      b28Check(b28Zh.title === "Agent", `B28 C6: zh title ${JSON.stringify(b28Zh.title)}`);
      b28Check(b28Zh.emptyText === "linus 近 7 天没有运行。", `B28 C6: zh empty copy ${JSON.stringify(b28Zh.emptyText)}`);
      await page.evaluate(() => document.querySelector("[data-lang-switch]")?.click());
      await page.waitForTimeout(90);
      await page.evaluate(() => document.querySelector('[data-lang-option="en"]')?.click());
      await page.waitForTimeout(150);

      // Deep link `/agents?role=jobs`
      await page.goto(`${R16_ORIGIN}/agents?role=jobs`, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-agents-view][data-agents-role="jobs"]', { timeout: 10_000 });
      await page.waitForTimeout(200);
      const b28Deep = await readB28();
      b28Check(b28Deep.viewHidden === false && b28Deep.role === "jobs" && b28Deep.runCount === 3, `B28 deep link failed: role=${b28Deep.role} runs=${b28Deep.runCount}`);

      // Return to board cleanly
      await page.evaluate(() => document.querySelector('[data-nav-item="board"]')?.click());
      await page.waitForTimeout(150);
    } catch (err) {
      b28Failures.push(`B28 Agents view leg could not run: ${err.message}`);
    }

    /* TP-0779 · UI primitives patrol — every visible `svg.td-icon` across key
       surfaces stays inside the 10px–28px icon envelope (catching unsized SVG
       regressions like `AccessPanel.vue:243`), and focused `.td-input` /
       `.td-textarea` fields never show daisyUI's 2px solid focus outline. */
    const uiPrimitivesFailures = [];
    const uiPrimitivesCheck = (ok, message) => { if (!ok) uiPrimitivesFailures.push(message); };
    let uiPrimitivesIconsChecked = 0;
    let uiPrimitivesFieldsChecked = 0;
    let uiPrimitivesTooltipsChecked = 0;
    try {
      const auditVisibleIcons = async (surface) => {
        const icons = await page.evaluate(() =>
          [...document.querySelectorAll("svg.td-icon")]
            .filter((el) => {
              if (el.closest("[hidden]")) return false;
              const cs = getComputedStyle(el);
              if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
              return el.getClientRects().length > 0;
            })
            .map((el) => {
              const r = el.getBoundingClientRect();
              const host = el.closest("[data-modal-close],[data-access-close],[data-detail-close],[data-nav-item],[data-filter-toggle],[data-column-add]") ?? el.parentElement;
              const hook = host ? [...host.attributes].find((a) => a.name.startsWith("data-"))?.name ?? host.tagName.toLowerCase() : "unknown";
              return {
                w: Math.round(r.width * 10) / 10,
                h: Math.round(r.height * 10) / 10,
                cls: el.getAttribute("class") ?? "",
                hook,
              };
            }),
        );
        uiPrimitivesIconsChecked += icons.length;
        uiPrimitivesCheck(icons.length > 0, `UI primitives (${surface}): expected visible svg.td-icon elements`);
        for (const icon of icons) {
          uiPrimitivesCheck(
            icon.w >= 10 && icon.w <= 28 && icon.h >= 10 && icon.h <= 28,
            `UI primitives (${surface}): svg.td-icon under ${icon.hook} (${icon.cls}) measured ${icon.w}×${icon.h}px, expected 10–28px`,
          );
        }
      };

      const auditFormFocus = async (selector, label) => {
        await page.focus(selector);
        const st = await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const cs = getComputedStyle(el);
          return {
            outlineStyle: cs.outlineStyle,
            outlineWidth: parseFloat(cs.outlineWidth) || 0,
            boxShadow: cs.boxShadow,
          };
        }, selector);
        uiPrimitivesFieldsChecked += 1;
        uiPrimitivesCheck(st !== null, `UI primitives (${label}): ${selector} not found`);
        if (st) {
          const hasDaisyOutline = st.outlineStyle === "solid" && st.outlineWidth >= 2;
          uiPrimitivesCheck(
            !hasDaisyOutline && st.outlineStyle === "none" && /0px 0px 0px 3px/.test(st.boxShadow),
            `UI primitives (${label}): ${selector} focused with outline=${st.outlineWidth}px ${st.outlineStyle}, boxShadow=${st.boxShadow}; expected outline:none + 3px halo`,
          );
        }
      };

      // 1. Board + TopBar search + FiltersBar menu search inputs + zero native <select>
      const nativeSelectCount = await page.evaluate(() => document.querySelectorAll("select").length);
      uiPrimitivesCheck(nativeSelectCount === 0, `UI primitives (board): expected 0 native <select> elements, found ${nativeSelectCount}`);
      await auditVisibleIcons("board");
      await auditFormFocus("[data-search-input]", "topbar search");
      const filtersWasHidden = await page.evaluate(() => document.querySelector("[data-filters]")?.hasAttribute("hidden") ?? false);
      if (filtersWasHidden) {
        await page.click("[data-filter-toggle]");
        await page.waitForTimeout(80);
      }
      await page.$eval("[data-filter-assignee]", (el) => { el.open = true; });
      await page.waitForTimeout(50);
      await auditFormFocus("[data-filter-assignee-search]", "filters assignee search");
      await page.$eval("[data-filter-assignee]", (el) => { el.open = false; });

      await page.$eval("[data-filter-label]", (el) => { el.open = true; });
      await page.waitForTimeout(50);
      await auditFormFocus("[data-filter-label-search]", "filters label search");
      await page.$eval("[data-filter-label]", (el) => { el.open = false; });

      // 2. Create Task modal — close icon + textarea & project UiSelect trigger focus
      await page.click("[data-new-task]");
      await page.waitForTimeout(80);
      await auditVisibleIcons("create-task modal");
      await auditFormFocus("[data-create-task-text]", "create-task textarea");
      await auditFormFocus("[data-create-task-project] > summary", "create-task project UiSelect");
      await page.click("[data-create-task] [data-modal-close]");
      await page.waitForTimeout(80);

      // 3. Create Project modal — close icon + name/prefix inputs focus
      await page.$eval("[data-project-switcher]", (el) => { el.open = true; });
      await page.$eval("[data-project-new]", (el) => el.click());
      await page.waitForTimeout(80);
      await auditVisibleIcons("create-project modal");
      await auditFormFocus("[data-create-project-name]", "create-project name");
      await auditFormFocus("[data-create-project-prefix]", "create-project prefix");
      await page.click("[data-create-project] [data-modal-close]");
      await page.waitForTimeout(80);

      // 4. Access Panel — close icon (16×16 default) + CIDR input focus
      await page.click("[data-access-open]");
      await page.waitForSelector('[data-access-panel][data-access-loaded="true"][data-state="open"]', { timeout: 5_000 });
      await page.waitForTimeout(220);
      await auditVisibleIcons("access panel");
      const hasCidrInput = await page.evaluate(() => document.querySelector("[data-access-panel] [data-cidr-value]") !== null);
      if (hasCidrInput) {
        await auditFormFocus("[data-access-panel] [data-cidr-value]", "access CIDR input");
      }
      await page.click("[data-access-close]");
      await page.waitForTimeout(240);

      // 5. Detail Drawer — ComboField (.td-input-flat + 3px halo + useFloatingMenu Escape/outside-click),
      //    comment textarea, and terminal reopen UiModal (Escape closes modal without closing drawer)
      await page.evaluate(() => document.querySelector('[data-card][data-identifier="TD-1"]')?.click());
      await page.waitForTimeout(250);
      await auditVisibleIcons("detail drawer");
      await auditFormFocus("[data-assignee-input]", "drawer assignee ComboField");
      await auditFormFocus("[data-detail-label-input]", "drawer labels ComboField");
      // Escape closes open ComboField menu via useFloatingMenu without closing the drawer
      const labelExpandedBeforeEsc = await page.evaluate(
        () => document.querySelector("[data-detail-label-input]")?.getAttribute("aria-expanded") ?? null,
      );
      await page.keyboard.press("Escape");
      await page.waitForTimeout(60);
      const afterComboEsc = await page.evaluate(() => ({
        expanded: document.querySelector("[data-detail-label-input]")?.getAttribute("aria-expanded") ?? null,
        drawerState: document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") ?? null,
      }));
      uiPrimitivesCheck(
        labelExpandedBeforeEsc === "true" && afterComboEsc.expanded === "false" && afterComboEsc.drawerState === "open",
        `UI primitives (ComboField Escape): expected menu to close without closing drawer, got before=${labelExpandedBeforeEsc} after=${JSON.stringify(afterComboEsc)}`,
      );
      // Outside click closes DetailDrawer status floating menu via useFloatingMenu
      await page.click("[data-detail-status]");
      await page.waitForTimeout(50);
      const statusOpened = await page.evaluate(() => document.querySelector("[data-detail-status]")?.getAttribute("aria-expanded") ?? null);
      await page.click("[data-detail-title]");
      await page.waitForTimeout(50);
      const statusClosed = await page.evaluate(() => document.querySelector("[data-detail-status]")?.getAttribute("aria-expanded") ?? null);
      uiPrimitivesCheck(
        statusOpened === "true" && statusClosed === "false",
        `UI primitives (drawer status menu outside-click): expected true -> false, got ${statusOpened} -> ${statusClosed}`,
      );
      await page.click('[data-detail-tab="activity"]');
      await page.waitForTimeout(80);
      await auditFormFocus("[data-comment-input]", "drawer comment textarea");
      await page.evaluate(() => document.querySelector("[data-detail-close]")?.click());
      await page.waitForTimeout(180);

      await page.evaluate(() => document.querySelector('[data-card][data-identifier="TD-12"]')?.click());
      await page.waitForTimeout(250);
      await page.evaluate(() => document.querySelector("[data-detail-reopen]")?.click());
      await page.waitForTimeout(80);
      await auditVisibleIcons("drawer reopen modal");
      const reopenModalShape = await page.evaluate(() => {
        const panel = document.querySelector("[data-detail-reopen-panel]");
        return {
          inScrim: Boolean(panel?.closest(".td-modal-scrim")),
          hasPanelClass: Boolean(panel?.classList.contains("td-modal-panel")),
          hasCloseBtn: Boolean(panel?.querySelector("[data-modal-close].td-iconbtn svg.td-icon")),
        };
      });
      uiPrimitivesCheck(
        reopenModalShape.inScrim && reopenModalShape.hasPanelClass && reopenModalShape.hasCloseBtn,
        `UI primitives (drawer reopen UiModal): expected UiModal shell, got ${JSON.stringify(reopenModalShape)}`,
      );
      await auditFormFocus("[data-detail-reopen-reason]", "drawer reopen textarea");
      await page.evaluate(() => {
        const el = document.querySelector("[data-detail-reopen-reason]");
        if (!el) return;
        el.value = "short";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.waitForTimeout(30);
      const reopenAriaShort = await page.evaluate(() => document.querySelector("[data-detail-reopen-reason]")?.getAttribute("aria-invalid") ?? null);
      await page.evaluate(() => {
        const el = document.querySelector("[data-detail-reopen-reason]");
        if (!el) return;
        el.value = "enough detail to reopen this card";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.waitForTimeout(30);
      const reopenAriaValid = await page.evaluate(() => document.querySelector("[data-detail-reopen-reason]")?.getAttribute("aria-invalid") ?? null);
      uiPrimitivesCheck(
        reopenAriaShort === "true" && reopenAriaValid === "false",
        `UI primitives (drawer reopen): expected aria-invalid "true" on short text and "false" on valid text, got ${JSON.stringify({ reopenAriaShort, reopenAriaValid })}`,
      );
      // Escape closes the reopen UiModal without dismissing the underlying drawer
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);
      const afterReopenEsc = await page.evaluate(() => ({
        panelPresent: document.querySelector("[data-detail-reopen-panel]") !== null,
        drawerState: document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") ?? null,
      }));
      uiPrimitivesCheck(
        afterReopenEsc.panelPresent === false && afterReopenEsc.drawerState === "open",
        `UI primitives (drawer reopen UiModal Escape): expected modal closed & drawer open, got ${JSON.stringify(afterReopenEsc)}`,
      );
      // Backdrop scrim click also closes the reopen UiModal without dismissing the underlying drawer
      await page.evaluate(() => document.querySelector("[data-detail-reopen]")?.click());
      await page.waitForTimeout(80);
      await page.mouse.click(12, 12);
      await page.waitForTimeout(80);
      const afterReopenScrim = await page.evaluate(() => ({
        panelPresent: document.querySelector("[data-detail-reopen-panel]") !== null,
        drawerState: document.querySelector("[data-detail-drawer]")?.getAttribute("data-state") ?? null,
      }));
      uiPrimitivesCheck(
        afterReopenScrim.panelPresent === false && afterReopenScrim.drawerState === "open",
        `UI primitives (drawer reopen UiModal scrim click): expected modal closed & drawer open, got ${JSON.stringify(afterReopenScrim)}`,
      );
      await page.evaluate(() => document.querySelector("[data-detail-close]")?.click());
      await page.waitForTimeout(180);

      // 6. Activity View — icon sweep + menu search input focus
      await page.evaluate(() => document.querySelector('[data-nav-item="activity"]')?.click());
      await page.waitForTimeout(250);
      await auditVisibleIcons("activity view");
      await page.$eval('[data-activity-filter="assignee"]', (el) => { el.open = true; });
      await page.waitForTimeout(60);
      await auditFormFocus('[data-activity-filter="assignee"] [data-activity-filter-search]', "activity assignee search");
      await page.$eval('[data-activity-filter="assignee"]', (el) => { el.open = false; });
      await page.evaluate(() => document.querySelector('[data-nav-item="board"]')?.click());
      await page.waitForTimeout(150);

      // 7. TP-0787 · daisyUI `.tooltip` direction, zero viewport horizontal overflow,
      //    and live `en` / `zh` `data-tip` + `data-i18n-title` synchronization.
      const auditTooltipSurface = async (surface, checks) => {
        const res = await page.evaluate((items) => {
          const de = document.documentElement;
          const restOverflow = de.scrollWidth - de.clientWidth;
          const sidebar = document.querySelector("[data-sidebar]");
          const sidebarRestOverflow = sidebar ? sidebar.scrollWidth - sidebar.clientWidth : 0;
          const out = [];
          for (const item of items) {
            const el = document.querySelector(item.selector);
            if (!el) {
              out.push({ selector: item.selector, found: false });
              continue;
            }
            const hasTip = (el.getAttribute("data-tip") ?? "").trim().length > 0;
            const hasNativeTitle = el.hasAttribute("title");
            const missingClasses = ["tooltip", ...(item.classes ?? [])].filter((c) => !el.classList.contains(c));
            el.classList.add("tooltip-open");
            const before = getComputedStyle(el, "::before");
            const openOverflow = de.scrollWidth - de.clientWidth;
            const visible = before.display !== "none" && before.opacity === "1" && before.content !== "none" && before.content !== '""';
            const i18nTitle = el.getAttribute("data-i18n-title");
            const dataTip = el.getAttribute("data-tip") ?? "";
            el.classList.remove("tooltip-open");
            out.push({
              selector: item.selector,
              found: true,
              hasTip,
              hasNativeTitle,
              missingClasses,
              visible,
              openOverflow,
              i18nTitle,
              dataTip,
            });
          }
          return { restOverflow, sidebarRestOverflow, out };
        }, checks);

        uiPrimitivesCheck(
          res.restOverflow <= 1,
          `TP-0787 (${surface}): document overflowed horizontally at rest by ${res.restOverflow}px`,
        );
        uiPrimitivesCheck(
          res.sidebarRestOverflow <= 1,
          `TP-0787 (${surface}): sidebar overflowed horizontally at rest by ${res.sidebarRestOverflow}px`,
        );
        for (const row of res.out) {
          uiPrimitivesTooltipsChecked += 1;
          uiPrimitivesCheck(row.found, `TP-0787 (${surface}): missing tooltip trigger ${row.selector}`);
          if (!row.found) continue;
          uiPrimitivesCheck(
            row.hasTip && !row.hasNativeTitle && row.missingClasses.length === 0,
            `TP-0787 (${surface}): ${row.selector} invalid tooltip markup (hasTip=${row.hasTip}, hasNativeTitle=${row.hasNativeTitle}, missing=${JSON.stringify(row.missingClasses)})`,
          );
          uiPrimitivesCheck(
            row.visible,
            `TP-0787 (${surface}): ${row.selector} .tooltip-open ::before did not become visible`,
          );
          uiPrimitivesCheck(
            row.openOverflow <= 1,
            `TP-0787 (${surface}): opening tooltip on ${row.selector} caused viewport horizontal overflow of ${row.openOverflow}px`,
          );
        }
        return res.out;
      };

      const boardTooltipChecks = [
        { selector: "[data-filter-toggle]", classes: ["tooltip-bottom"] },
        { selector: "[data-revision-label]", classes: ["tooltip-bottom", "tooltip-end"] },
        { selector: "[data-theme-switch]", classes: ["tooltip-top", "tooltip-start"] },
        { selector: "[data-lang-select]", classes: ["tooltip-top"] },
        { selector: "[data-access-open]", classes: ["tooltip-top", "tooltip-end"] },
        { selector: "[data-column-add]", classes: ["tooltip-bottom"] },
      ];
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(100);
      const boardTipsEn = await auditTooltipSurface("board@1440 en", boardTooltipChecks);

      // Access panel tooltips (non-clipping CIDR + token + modal close)
      await page.click("[data-access-open]");
      await page.waitForSelector('[data-access-panel][data-access-loaded="true"][data-state="open"]', { timeout: 5_000 });
      await page.waitForTimeout(220);
      await auditTooltipSurface("access-panel@1440", [
        { selector: "[data-access-close]", classes: ["tooltip-left"] },
        { selector: "[data-cidr-add]", classes: ["tooltip-left"] },
        { selector: "[data-token-reveal]", classes: ["tooltip-left"] },
        { selector: "[data-token-copy]", classes: ["tooltip-left"] },
        { selector: "[data-token-reset]", classes: ["tooltip-left"] },
      ]);
      await page.click("[data-access-close]");
      await page.waitForTimeout(220);

      // Detail drawer header & description edit tooltips
      await page.evaluate(() => document.querySelector('[data-card][data-identifier="TD-1"]')?.click());
      await page.waitForTimeout(220);
      await auditTooltipSurface("detail-drawer@1440", [
        { selector: "[data-detail-close]", classes: ["tooltip-left"] },
        { selector: "[data-detail-description-edit]", classes: ["tooltip-left"] },
      ]);
      await page.evaluate(() => document.querySelector("[data-detail-close]")?.click());
      await page.waitForTimeout(180);

      // Routing rules row action tooltips + `data-i18n-title` sync across en ↔ zh
      await page.evaluate(() => document.querySelector('[data-nav-item="agents"]')?.click());
      await page.waitForTimeout(200);
      await page.evaluate(() => document.querySelector('[data-agents-tab="routing"]')?.click());
      await page.waitForTimeout(220);
      const routingTooltipChecks = [
        { selector: "[data-routing-move-up]", classes: ["tooltip-left"] },
        { selector: "[data-routing-move-down]", classes: ["tooltip-left"] },
        { selector: "[data-routing-delete]", classes: ["tooltip-left"] },
      ];
      const routingTipsEn = await auditTooltipSurface("routing@1440 en", routingTooltipChecks);
      for (const row of routingTipsEn) {
        uiPrimitivesCheck(
          Boolean(row.i18nTitle) && row.dataTip.length > 0,
          `TP-0787 (routing en): ${row.selector} must keep data-i18n-title synced with data-tip, got ${JSON.stringify({ i18nTitle: row.i18nTitle, dataTip: row.dataTip })}`,
        );
      }

      // Switch to zh and confirm live `data-tip` updates on both Routing and Board surfaces
      await page.click("[data-lang-select]");
      await page.waitForTimeout(60);
      await page.evaluate(() => document.querySelector('[data-lang-option="zh"]')?.click());
      await page.waitForTimeout(150);
      const routingTipsZh = await auditTooltipSurface("routing@1440 zh", routingTooltipChecks);
      for (let idx = 0; idx < routingTooltipChecks.length; idx += 1) {
        const enTip = routingTipsEn[idx]?.dataTip ?? "";
        const zhTip = routingTipsZh[idx]?.dataTip ?? "";
        uiPrimitivesCheck(
          enTip !== "" && zhTip !== "" && zhTip !== enTip && /[\u4e00-\u9fff]/.test(zhTip),
          `TP-0787 (routing en->zh): ${routingTooltipChecks[idx].selector} data-tip did not translate (${JSON.stringify(enTip)} -> ${JSON.stringify(zhTip)})`,
        );
      }

      await page.evaluate(() => document.querySelector('[data-nav-item="board"]')?.click());
      await page.waitForTimeout(150);
      const boardTipsZh = await auditTooltipSurface("board@1440 zh", boardTooltipChecks);
      for (let idx = 0; idx < boardTooltipChecks.length; idx += 1) {
        const enTip = boardTipsEn[idx]?.dataTip ?? "";
        const zhTip = boardTipsZh[idx]?.dataTip ?? "";
        uiPrimitivesCheck(
          enTip !== "" && zhTip !== "" && zhTip !== enTip && /[\u4e00-\u9fff]/.test(zhTip),
          `TP-0787 (board en->zh): ${boardTooltipChecks[idx].selector} data-tip did not translate (${JSON.stringify(enTip)} -> ${JSON.stringify(zhTip)})`,
        );
      }

      // Rail & mobile viewports (980px / 430px): zero horizontal overflow when tooltips open & unclipped sidebar
      for (const width of [980, 430]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(120);
        await auditTooltipSurface(`board@${width} zh`, [
          { selector: "[data-filter-toggle]", classes: ["tooltip-bottom"] },
          { selector: "[data-revision-label]", classes: ["tooltip-bottom", "tooltip-end"] },
          { selector: "[data-theme-switch]", classes: ["tooltip-top", "tooltip-start"] },
          { selector: "[data-lang-select]", classes: ["tooltip-top"] },
          { selector: "[data-access-open]", classes: ["tooltip-top", "tooltip-end"] },
        ]);
        const sidebarOverflow = await page.evaluate(() => getComputedStyle(document.querySelector("[data-sidebar]")).overflowX);
        uiPrimitivesCheck(
          sidebarOverflow === "visible",
          `TP-0787 (rail@${width}): [data-sidebar] overflowX=${sidebarOverflow}, expected visible so footer tooltips are never clipped`,
        );
      }

      // Restore en & desktop viewport cleanly
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(80);
      await page.click("[data-lang-select]");
      await page.waitForTimeout(60);
      await page.evaluate(() => document.querySelector('[data-lang-option="en"]')?.click());
      await page.waitForTimeout(150);
      const restoredFilterTip = await page.evaluate(() => document.querySelector("[data-filter-toggle]")?.getAttribute("data-tip") ?? "");
      uiPrimitivesCheck(
        restoredFilterTip === boardTipsEn[0]?.dataTip,
        `TP-0787 (zh->en restore): [data-filter-toggle] data-tip=${JSON.stringify(restoredFilterTip)}, expected ${JSON.stringify(boardTipsEn[0]?.dataTip)}`,
      );
    } catch (err) {
      uiPrimitivesFailures.push(`UI primitives patrol could not run: ${err.message}`);
    }

    // ---- TP-0852 — Project lifecycle status management (active / paused / archived) ----
    const projectStatusFailures = [];
    const projectStatusCheck = (ok, message) => {
      if (!ok) projectStatusFailures.push(message);
    };
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(80);

      // 1. Initial state: p1 is active, TopBar has no status switcher, no non-active banner.
      const initialState = await page.evaluate(() => ({
        topbarTriggerPresent: Boolean(document.querySelector("[data-project-status-trigger]")),
        sidebarStatus: document.querySelector('[data-project-list] [data-project="MeerkatTaskPanel"]')?.getAttribute("data-project-status") ?? null,
        bannerVisible: Boolean(document.querySelector("[data-project-status-banner]")),
      }));
      projectStatusCheck(!initialState.topbarTriggerPresent, `TP-0852: TopBar must not render project status switcher, got ${JSON.stringify(initialState)}`);
      projectStatusCheck(initialState.sidebarStatus === "active", `TP-0852: expected initial sidebar status 'active', got ${JSON.stringify(initialState)}`);
      projectStatusCheck(!initialState.bannerVisible, "TP-0852: active project must not render status banner");

      // 2. Hover Sidebar row: `⋯` button sits beside the badge count without overlapping it; switch p1 -> paused via Sidebar menu.
      await page.hover('[data-project-list] .td-project-row:has([data-project="MeerkatTaskPanel"])');
      await page.waitForTimeout(180);
      const hoverGeom = await page.evaluate(() => {
        const row = document.querySelector('[data-project-list] .td-project-row:has([data-project="MeerkatTaskPanel"])');
        const badge = row?.querySelector("[data-project-count]:not([hidden]), [data-project-waiting]:not([hidden])");
        const menuBtn = row?.querySelector("[data-project-actions-trigger]");
        if (!badge || !menuBtn) return null;
        const b = badge.getBoundingClientRect();
        const m = menuBtn.getBoundingClientRect();
        return { badgeRight: b.right, menuLeft: m.left, menuWidth: m.width };
      });
      projectStatusCheck(
        Boolean(hoverGeom && hoverGeom.menuWidth > 0 && hoverGeom.menuLeft >= hoverGeom.badgeRight - 0.5),
        `TP-0852: sidebar '...' button must not overlap badge count on hover, got ${JSON.stringify(hoverGeom)}`,
      );

      await page.click('[data-project-actions-id="p1"]');
      await page.waitForSelector('[data-sidebar-project-menu] [data-sidebar-status-option="paused"]', { timeout: 5_000 });
      await page.click('[data-sidebar-project-menu] [data-sidebar-status-option="paused"]');
      await page.waitForSelector('[data-project-status-banner][data-project-status="paused"]', { timeout: 5_000 });

      const pausedState = await page.evaluate(() => ({
        bannerStatus: document.querySelector("[data-project-status-banner]")?.getAttribute("data-project-status") ?? null,
        sidebarStatus: document.querySelector('[data-project-list] [data-project="MeerkatTaskPanel"]')?.getAttribute("data-project-status") ?? null,
      }));
      projectStatusCheck(pausedState.bannerStatus === "paused", `TP-0852: expected banner 'paused', got ${JSON.stringify(pausedState)}`);
      projectStatusCheck(pausedState.sidebarStatus === "paused", `TP-0852: expected sidebar row 'paused', got ${JSON.stringify(pausedState)}`);

      // 3. Move menu on a `todo` card (TD-3) in a paused project shows disabled `in_progress` with reason while other moves stay enabled.
      await page.click('[data-card][data-identifier="TD-3"] [data-card-menu]');
      await page.waitForSelector('[data-move-menu]', { timeout: 5_000 });
      const pausedMenu = await page.evaluate(() => {
        const items = [...document.querySelectorAll("[data-move-menu] [data-move-to]")].map((btn) => ({
          status: btn.getAttribute("data-status"),
          disabled: btn.disabled,
          disabledKind: btn.getAttribute("data-move-disabled"),
          reason: btn.querySelector("[data-move-disabled-reason]")?.textContent?.trim() ?? null,
        }));
        return items;
      });
      const inProgressItem = pausedMenu.find((item) => item.status === "in_progress");
      const backlogItem = pausedMenu.find((item) => item.status === "backlog");
      projectStatusCheck(
        Boolean(inProgressItem && inProgressItem.disabled && inProgressItem.disabledKind === "project-not-active" && inProgressItem.reason),
        `TP-0852: paused todo move menu must disable in_progress with reason, got ${JSON.stringify(pausedMenu)}`,
      );
      projectStatusCheck(
        Boolean(backlogItem && !backlogItem.disabled),
        `TP-0852: paused todo move menu must keep backlog enabled, got ${JSON.stringify(pausedMenu)}`,
      );
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);

      // 4. Dragging `todo` card TD-3 onto `in_progress` column in a paused project is rejected with danger toast.
      await page.evaluate(() => {
        const card = document.querySelector('[data-card][data-identifier="TD-3"]');
        const target = document.querySelector('[data-column][data-status="in_progress"] [data-column-body]');
        if (!card || !target) return;
        const dt = new DataTransfer();
        dt.setData("text/plain", "TD-3");
        card.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
        target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
        card.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await page.waitForTimeout(120);
      const dragRefusal = await page.evaluate(() => ({
        cardStatus: document.querySelector('[data-card][data-identifier="TD-3"]')?.getAttribute("data-status") ?? null,
        dangerToast: [...document.querySelectorAll('[data-toast][data-toast-kind="danger"]')].map((el) => el.textContent.trim()),
      }));
      projectStatusCheck(dragRefusal.cardStatus === "todo", `TP-0852: dragged todo card must stay todo, got ${JSON.stringify(dragRefusal)}`);
      projectStatusCheck(
        dragRefusal.dangerToast.some((msg) => /not active|进行中/i.test(msg)),
        `TP-0852: expected project-not-active danger toast on drop, got ${JSON.stringify(dragRefusal)}`,
      );

      // 5. One-click resume on paused banner restores p1 to active and removes banner.
      await page.click("[data-project-status-restore]");
      await page.waitForFunction(() => !document.querySelector("[data-project-status-banner]"), { timeout: 5_000 });
      const resumedStatus = await page.evaluate(() =>
        document.querySelector('[data-project-list] [data-project="MeerkatTaskPanel"]')?.getAttribute("data-project-status") ?? null,
      );
      projectStatusCheck(resumedStatus === "active", `TP-0852: resume button must restore active, got ${resumedStatus}`);

      // 6. Archive p2 (Orchestrator) via Sidebar inline `⋯` menu -> confirm dialog -> hidden from Sidebar & CreateTaskModal, shown only in TopBar dropdown bottom "Archived" group.
      await page.evaluate(() => document.querySelector('[data-project-actions-id="p2"]')?.click());
      await page.waitForSelector('[data-sidebar-project-menu] [data-sidebar-status-option="archived"]', { timeout: 5_000 });
      await page.click('[data-sidebar-project-menu] [data-sidebar-status-option="archived"]');
      await page.waitForSelector('[data-confirm-dialog]:not([hidden])', { timeout: 5_000 });
      await page.click("[data-confirm-accept]");
      await page.waitForFunction(
        () => !document.querySelector('[data-project-list] [data-project="Orchestrator"]'),
        { timeout: 5_000 },
      );

      const archivedSidebarPresent = await page.evaluate(() =>
        Boolean(document.querySelector('[data-project-list] [data-project="Orchestrator"]')),
      );
      projectStatusCheck(!archivedSidebarPresent, "TP-0852: archived project must not appear in Sidebar");

      // CreateTaskModal must exclude archived projects from its project selector.
      await page.click("[data-new-task]");
      await page.waitForSelector("[data-create-task]:not([hidden])", { timeout: 5_000 });
      const createOptions = await page.evaluate(() =>
        [...document.querySelectorAll("[data-create-task-project] [data-ui-select-option]")].map((el) => el.textContent.trim()),
      );
      projectStatusCheck(
        !createOptions.some((label) => label.includes("Orchestrator")),
        `TP-0852: archived project must not appear in CreateTaskModal, got ${JSON.stringify(createOptions)}`,
      );
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);

      // TopBar dropdown shows Archived group at bottom with Orchestrator; clicking switches to it and shows archived banner.
      await page.click("[data-project-switcher] > summary");
      await page.waitForSelector("[data-project-archived-group]", { timeout: 5_000 });
      const archivedGroup = await page.evaluate(() => ({
        header: document.querySelector("[data-project-archived-group]")?.textContent?.trim() ?? "",
        optionStatus: document.querySelector('[data-project-switcher] [data-project-option="Orchestrator"]')?.getAttribute("data-project-status") ?? null,
      }));
      projectStatusCheck(
        archivedGroup.optionStatus === "archived" && /Archived \(1\)|已归档 \(1\)/.test(archivedGroup.header),
        `TP-0852: TopBar dropdown must show Archived (1) group with Orchestrator, got ${JSON.stringify(archivedGroup)}`,
      );
      await page.click('[data-project-switcher] [data-project-option="Orchestrator"]');
      await page.waitForSelector('[data-project-status-banner][data-project-status="archived"]', { timeout: 5_000 });

      // Opening CreateTaskModal while viewing an archived project defaults to a non-archived project (not p2).
      await page.click("[data-new-task]");
      await page.waitForSelector("[data-create-task]:not([hidden])", { timeout: 5_000 });
      const createSelectedWhileArchived = await page.evaluate(() =>
        document.querySelector("[data-create-task-project]")?.getAttribute("data-create-task-project-value") ?? null,
      );
      projectStatusCheck(
        createSelectedWhileArchived !== "p2" && Boolean(createSelectedWhileArchived),
        `TP-0852: CreateTaskModal while viewing archived project must default to a visible project, got ${createSelectedWhileArchived}`,
      );
      await page.keyboard.press("Escape");
      await page.waitForTimeout(80);

      // 7. Unarchive Orchestrator via archived banner restore button -> reappears in Sidebar, Archived group disappears.
      await page.click("[data-project-status-restore]");
      await page.waitForSelector('[data-project-list] [data-project="Orchestrator"]', { timeout: 5_000 });
      const afterUnarchive = await page.evaluate(() => ({
        inSidebar: Boolean(document.querySelector('[data-project-list] [data-project="Orchestrator"]')),
        archivedGroupPresent: Boolean(document.querySelector("[data-project-archived-group]")),
        bannerVisible: Boolean(document.querySelector("[data-project-status-banner]")),
      }));
      projectStatusCheck(
        afterUnarchive.inSidebar && !afterUnarchive.archivedGroupPresent && !afterUnarchive.bannerVisible,
        `TP-0852: unarchiving must restore project to Sidebar and remove archived group/banner, got ${JSON.stringify(afterUnarchive)}`,
      );

      // Restore p1 as current project for cleanliness.
      await page.click('[data-project-list] [data-project="MeerkatTaskPanel"]');
      await page.waitForTimeout(100);
    } catch (err) {
      projectStatusFailures.push(`TP-0852 project status patrol could not run: ${err.message}`);
    }

    const results = [
      ...boardResults,
      ...listResults,
      ...railResults,
      ...panelResults,
      ...drawerResults,
      ...drawerEditingResults,
      ...listEn.loadingResults,
      ...activityResults,
      ...waitingResults,
    ];
    const failures = results.filter((r) => !r.ok);
    // A px comparator read off an element with no layout box (a closed subtree)
    // degrades to the probe's existence criterion — it is not a pass *as a
    // measurement*, so it is reported rather than hidden. See px-assert.mjs.
    const notMeasured = results.filter((r) => r.notMeasured === true);
    const viewportFailures = viewports.filter((v) => !v.ok);
    return {
      consoleErrors,
      pageErrors,
      failures,
      viewports,
      viewportFailures,
      interactions,
      reopen: { failures: reopenFailures },
      acceptanceActs: { failures: acceptanceActFailures },
      liveSession: { failures: liveSessionFailures },
      stall: { failures: stallFailures },
      m1,
      m1Failures,
      r6: { failures: r6Failures, themeSweep, titleGeometry, listDetail, panel: panelGeometry, rail },
      r7: { failures: r7Failures, wide, rail: railBand, drawerHead: closeR7 },
      r8: { failures: r8Failures, headWide, headNarrow, identifiers, drawerIdentifier, dark, light },
      b10: { failures: composerFailures },
      evo: { failures: evoFailures },
      r9: { failures: r9Failures, register, controls, listEn, listZh, loadingRules: listLoadingRules.length },
      r10: {
        failures: r10Failures,
        boardRest,
        filteredOut,
        cleared,
        trulyEmpty,
        restored,
        drawerRest,
      },
      skeleton: { failures: skeletonFailures, readings: skeletonReadings },
      r12: {
        failures: r12Failures,
        tiers: R12_TIERS.map((t) => `${t.width}x${t.height}`),
        tierGeometry: r12Tiers,
        adaptHeight: adapt.board.heights[0],
        heights: r12Heights,
      },
      r11: { failures: r11Failures },
      b26: {
        failures: b26Failures,
        rest: b26Rest,
        burst: b26Burst,
        filters: b26Filters,
        read: b26Read,
        older: b26Older,
        keys: b26Keys,
        viewportFailures: b26ViewportFailures,
      },
      r12Id: { failures: r12IdFailures, longId: LONG_ID, clamped: CLAMPED, longHead, spill, listRead },
      r14: { failures: r14Failures, focus: r14Focus, relations: r14Relations, close: r14Close, ring: r14Ring },
      people: { failures: peopleFailures, backlog: backlogPeople, todo: todoPeople, inFlight: inFlightPeople, afterPress },
      attachmentPreview: { failures: previewFailures, rest: previewRest, closed: previewClosed },
      drawerTabs: {
        failures: drawerTabsFailures,
        tabs: tabsRead,
        trail: trailRead,
        chronology: chronoRead,
        reports: reportsRead,
        acceptance: acceptanceRead,
        leftovers: leftoversRead,
      },
      m7: {
        failures: m7Failures,
        cases: m7.cases,
        statuses: m7.statuses,
        appConsoleErrors: m7.appConsoleErrors,
        pageErrors: m7.pageErrors,
        resourceNotices: m7.resourceNotices ?? 0,
      },
      ui: { failures: uiFailures, ...ui },
      r16: {
        failures: r16Failures,
        routes: r16Routes,
        legacy: r16Legacy,
        deepFeed: r16DeepFeed,
        unknown: r16Unknown,
        drawerFragment: r16Drawer,
        feed: r16AtFeed,
        queue: r16AtQueue,
        backOne: r16BackOne,
        backTwo: r16BackTwo,
        forward: r16Forward,
        afterAnchor: r16AfterAnchor,
      },
      workingSet: { failures: boardSetFailures, ...boardWorkingSet },
      cardBadge: { failures: cardBadgeFailures, cards: cardBadges },
      drawerAssigneeBadge: { failures: drawerBadgeFailures, platform: platformSnapshot, generic: genericSnapshot, human: humanSnapshot },
      listPaging: { failures: listPagingFailures },
      b28: { failures: b28Failures },
      uiPrimitives: {
        failures: uiPrimitivesFailures,
        iconsChecked: uiPrimitivesIconsChecked,
        fieldsChecked: uiPrimitivesFieldsChecked,
        tooltipsChecked: uiPrimitivesTooltipsChecked,
      },
      projectStatus: { failures: projectStatusFailures },
      geometry,
      notMeasured,
      counts: { rules: results.length, failed: failures.length, notMeasured: notMeasured.length, ...geometry },
      fixtureTasks: data.tasks.length,
    };
  } finally {
    await browser.close();
    server.close();
  }
}

/* The harness doubles as a module: `web/scripts/shot-compare.mjs` imports the
   fixture server, the Playwright resolver and the in-page rule evaluator from
   here rather than growing a second copy of each. Only run the smoke when this
   file *is* the process entry point. */
/* A private copy of `src/foundation/entry-guard.mjs` — `web/` is a workspace of its own with its own
   lockfile, so it does not reach into `src/foundation/`. Node resolves `import.meta.url` through
   `realpath` while leaving `process.argv[1]` as spelled, so both sides must be canonicalised:
   otherwise the guard is silently false and this harness exits 0 having measured nothing. */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url));

if (isEntryPoint) run().then(
  (report) => {
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      console.log(`columns=${report.geometry.columns} cards=${report.geometry.cards} rules=${report.counts.rules} failed=${report.counts.failed}`);
      console.log(`console errors=${report.consoleErrors.length} page errors=${report.pageErrors.length}`);
      for (const error of [...report.consoleErrors, ...report.pageErrors]) console.log(`  ! ${error}`);
      for (const failure of report.failures) console.log(`  ✗ ${failure.block} ${failure.kind} ${failure.selector ?? failure.probe ?? ""} — ${failure.detail}`);
      if (report.notMeasured.length > 0) {
        console.log(`not measured (no layout box): ${report.notMeasured.length} px assertion(s)`);
        for (const record of report.notMeasured) console.log(`  · ${record.block} ${record.probe} — ${record.detail}`);
      }
      console.log(`viewports: ${report.viewports.map((v) => `${v.width}${v.ok ? "ok" : "OVERFLOW"}`).join(" ")}`);
      console.log(`interactions: ${JSON.stringify(report.interactions)}`);
      if (report.m1Failures.length > 0) {
        console.log(`M1 · B27 (waiting) — ${report.m1Failures.length} failed:`);
        for (const failure of report.m1Failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("M1 · B27 (waiting) — the board badge, the queue's fields (act + preview included), the tally, the filter bar's stand-down and the move menu all pass");
      }
      if (report.r6.failures.length > 0) {
        console.log(`R6 (fidelity) — ${report.r6.failures.length} failed:`);
        for (const failure of report.r6.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("R6 (fidelity) — theme glyphs, title clamp, list geometry and the settings modal all pass");
      }
      if (report.r7.failures.length > 0) {
        console.log(`R7 (fidelity) — ${report.r7.failures.length} failed:`);
        for (const failure of report.r7.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("R7 (fidelity) — nav glyphs, count pills, the footer's breakpoint split and the drawer head all pass");
      }
      if (report.r8.failures.length > 0) {
        console.log(`R8 (fidelity) — ${report.r8.failures.length} failed:`);
        for (const failure of report.r8.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("R8 (fidelity) — the six-column head, the dark dialog's three layers and the identifier's cap all pass");
      }
      if (report.r9.failures.length > 0) {
        console.log(`R9 (fidelity) — ${report.r9.failures.length} failed:`);
        for (const failure of report.r9.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("R9 (fidelity) — one dismiss rule, one filter control and the list's two exclusive states all pass");
      }
      if (report.r10.failures.length > 0) {
        console.log(`R10 (fidelity) — ${report.r10.failures.length} failed:`);
        for (const failure of report.r10.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("R10 (fidelity) — the board's two states and the drawer's four save states all pass");
      }
      if (report.skeleton.failures.length > 0) {
        console.log(`Skeletons (loading) — ${report.skeleton.failures.length} failed:`);
        for (const failure of report.skeleton.failures) console.log(`  ✗ ${failure}`);
      } else {
        const read = report.skeleton.readings;
        console.log(
          `Skeletons (loading) — project switch: ${read.s1?.board.groups} column skeletons / ${read.s1?.board.skeletonCards} cards over ${read.cardsBefore} real cards, ` +
            `list ${read.s3?.list.state}, activity ${read.s4?.activity.skeleton ? "skeleton" : "—"} then ${read.s4Done?.activity.rows} rows, ` +
            `waiting ${read.s5?.waiting.skeleton ? "skeleton" : "—"} then ${read.s5Done?.waiting.emptyPainted ? "empty" : "—"}, ` +
            `drawer ${read.s6?.detail.skeletons} blocks then the real head — all pass`,
        );
      }
      if (report.b10.failures.length > 0) {
        console.log(`B10 (composer) — ${report.b10.failures.length} failed:`);
        for (const failure of report.b10.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("B10 (composer) — one description, three examples, a project and a gated submit all pass");
      }
      if (report.evo.failures.length > 0) {
        console.log(`TP-0234 (evolution) — ${report.evo.failures.length} failed:`);
        for (const failure of report.evo.failures) console.log(`  ✗ ${failure}`);
      }
      if (report.r12.failures.length > 0) {
        console.log(`R12 (fidelity) — ${report.r12.failures.length} failed:`);
        for (const failure of report.r12.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(`R12 (fidelity) — the filters bar's one line at ${report.r12.tiers.join("/")} and the board's equal-height chain (columns ${report.r12.heights[1512]}px @1512x900 → ${report.r12.adaptHeight}px @1512x700, ${report.r12.tierGeometry["1512x950"]?.heights[0]}px @1512x950) all pass`);
      }
      if (report.r11.failures.length > 0) {
        console.log(`R11/R13 (fidelity) — ${report.r11.failures.length} failed:`);
        for (const failure of report.r11.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("R11/R13 (fidelity) — the status filter, the roster's assignee-only press, the named assignee, the width-neutral capsule and the withdrawn `x` (count 0 on every click path) all pass");
      }
      if (report.b26.failures.length > 0) {
        console.log(`R12x · B26 (activity) — ${report.b26.failures.length} failed:`);
        for (const failure of report.b26.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          `R12x · B26 (activity) — routing, ${report.b26.rest.dayCount} day groups / ${report.b26.rest.dayRowCounts.reduce((sum, n) => sum + n, 0)} rows, ` +
            `the burst's ${report.b26.burst.members}-member window, the three filters, the single unread boundary (${report.b26.read.before.dividerCount}), ` +
            "`Load older`, `j`/`k` and the row's drawer all pass",
        );
      }
      if (report.r12Id.failures.length > 0) {
        console.log(`R12-id (fidelity) — ${report.r12Id.failures.length} failed:`);
        for (const failure of report.r12Id.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(`R12-id (fidelity) — the drawer head and the card / list row both show ${report.r12Id.longId} whole under the ten-character cap, and .td-id-full does not spill (${report.r12Id.spill.fullClass} match, cards ${report.r12Id.spill.cards}, rows ${report.r12Id.spill.rows})`);
      }
      if (report.r14.failures.length > 0) {
        console.log(`R14 (drawer) — ${report.r14.failures.length} failed:`);
        for (const failure of report.r14.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          `R14 (drawer) — opening focuses the drawer panel, never [data-detail-close] (activeElement ${report.r14.focus.active}), ` +
            `its box computes ${report.r14.close.width}×${report.r14.close.height} with the head at ${report.r14.close.headHeight}px, ` +
            `its focus ring is ${report.r14.ring.width} ${report.r14.ring.style} ${report.r14.ring.color}, ` +
            `and the relation rows read ${report.r14.relations.join(" / ")}`,
        );
      }
      if (report.people.failures.length > 0) {
        console.log(`TP-0075 round 2 (people rows) — ${report.people.failures.length} failed:`);
        for (const failure of report.people.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          `TP-0075 round 2 (people rows) — the assignee is editable on ${report.people.backlog.identifier} / ${report.people.todo.identifier} ` +
            `and read-only on ${report.people.inFlight.identifier} (menu stays closed, save stays ${report.people.afterPress.saveState}); ` +
            `the reporter row is the value ${JSON.stringify(report.people.backlog.reporterAvatar)} + ${JSON.stringify(report.people.backlog.reporterLabel)} with no input or menu`,
        );
      }
      if (report.attachmentPreview.failures.length > 0) {
        console.log(`Attachment preview — ${report.attachmentPreview.failures.length} failed:`);
        for (const failure of report.attachmentPreview.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log("Attachment preview — image / pdf / video / markdown open in a full-screen blob-backed dialog, ✕ and Escape close it without closing the drawer and hand focus back to the row, and the zip row offers no open affordance");
      }
      if (report.drawerTabs.failures.length > 0) {
        console.log(`v4 (drawer tabs) — ${report.drawerTabs.failures.length} failed:`);
        for (const failure of report.drawerTabs.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          `v4 (drawer tabs) — seven tabs, Relations after Details, Sessions last; the session section is inside the Sessions panel; ` +
            `the trail reads ${report.drawerTabs.trail.statuses.join("/")}; ` +
            `Reports ${report.drawerTabs.reports.rows}, Acceptance ${report.drawerTabs.acceptance.items}, Leftovers ${report.drawerTabs.leftovers.rows}`,
        );
      }
      if (report.m7.failures.length > 0) {
        console.log(`M7 · C-PREFIX-1 (create-project refusal) — ${report.m7.failures.length} failed:`);
        for (const failure of report.m7.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          `M7 · C-PREFIX-1 (create-project refusal) — on a real board, \`####\` and a taken prefix each raise one visible danger toast ` +
            `with the dialog held open and no project written (wire ${report.m7.statuses.join(",")}), a free prefix still creates, and the synthetic 409 lands in the same catch`,
        );
      }
      if (report.ui.failures.length > 0) {
        console.log(`UI fixes — ${report.ui.failures.length} failed:`);
        for (const failure of report.ui.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          `UI fixes — the four filter dropdowns anchor unclipped (bar overflow ${report.ui.barOverflow}), ` +
            `Activity narrows to ${JSON.stringify(report.ui.activityActors)} and Waiting to ${JSON.stringify(report.ui.waitingActors)}, ` +
            `and the Gemini platform badge resolves ${report.ui.brand.light} / ${report.ui.brand.dark} (light/dark) with names left alone`,
        );
      }
      if (report.r16.failures.length > 0) {
        console.log(`R16 (routing) — ${report.r16.failures.length} failed:`);
        for (const failure of report.r16.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "R16 (routing) — the four views load from their own addresses (each root painted alone, one `aria-current`), `/` and `/index.html` " +
            `redirect to ${report.r16.routes["/board"].pathname}, an unknown path is corrected to the board while a drawer fragment survives, ` +
            `the old \`#/activity?…\` link redirects to ${report.r16.legacy.pathname}${report.r16.legacy.search} with the fragment consumed, ` +
            `and nav / filter / back / forward walk the views with the toggle and the filters in step (back #1 ${report.r16.backOne.pathname}${report.r16.backOne.search}, back #2 ${report.r16.backTwo.pathname})` +
            `, and the feed's task anchor opens its drawer in place with ${report.r16.afterAnchor.pathname}${report.r16.afterAnchor.search} left as it was`,
        );
      }
      if (report.reopen.failures.length > 0) {
        console.log(`I3 (reopen) — ${report.reopen.failures.length} failed:`);
        for (const failure of report.reopen.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "I3 (reopen) — a terminal drawer offers one audited action: the fields stay read-only, " +
            "the confirm enforces the 8-character reason, and the card returns to todo",
        );
      }
      if (report.workingSet.failures.length > 0) {
        console.log(`board paging — ${report.workingSet.failures.length} failed:`);
        for (const failure of report.workingSet.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          `board paging — the board reads seven board=1&limit=100 first pages, the first card is active, ` +
            `done is [${report.workingSet.done.join(", ")}] and canceled is [${report.workingSet.canceled.join(", ")}] (finish-time DESC), ` +
            `and the queue banner stays down (${report.workingSet.bannerKind}) on a fully-read board`,
        );
      }
      if (report.cardBadge.failures.length > 0) {
        console.log(`TP-0440 (card platform badge) — ${report.cardBadge.failures.length} failed:`);
        for (const failure of report.cardBadge.failures) console.log(`  ✗ ${failure}`);
      } else {
        const platforms = report.cardBadge.cards.filter((card) => card.platform !== null).map((card) => card.platform);
        console.log(
          `TP-0440 (card platform badge) — every agent card states a badge: platforms [${[...new Set(platforms)].join(", ")}] ` +
            `with data-agent-platform in the design domain, and the generic \`agent\` snapshot with none; no agent badge is empty`,
        );
      }
      if (report.drawerAssigneeBadge.failures.length > 0) {
        console.log(`TP-0443 (drawer assignee platform badge) — ${report.drawerAssigneeBadge.failures.length} failed:`);
        for (const failure of report.drawerAssigneeBadge.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "TP-0443 (drawer assignee platform badge) — the drawer badge reads the card's own snapshot: " +
            `TD-15 states "${report.drawerAssigneeBadge.platform.text}" with its platform attribute, ` +
            `TD-8 states "${report.drawerAssigneeBadge.generic.text}" with none, and the human card renders no badge`,
        );
      }
      if (report.listPaging.failures.length > 0) {
        console.log(`TP-0094 (list pagination) — ${report.listPaging.failures.length} failed:`);
        for (const failure of report.listPaging.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "TP-0094 (list pagination) — p3's 250-card list pages 200→250, the server-side search returns a card beyond the first page, " +
            "priority+label reach the request, and clearing returns to the first page",
        );
      }
      if (report.liveSession.failures.length > 0) {
        console.log(`TP-0260 (live session) — ${report.liveSession.failures.length} failed:`);
        for (const failure of report.liveSession.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "TP-0260 (live session) — exactly one card carries the green Live badge, its accessible name is the translated `card.live`, " +
            "and closing the session on the stream removes the badge without a reload",
        );
      }
      if (report.stall.failures.length > 0) {
        console.log(`TP-0392 (stall watchdog) — ${report.stall.failures.length} failed:`);
        for (const failure of report.stall.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "TP-0392 (stall watchdog) — the marked card's drawer names the reason, the paths and the next step, " +
            "wears the head badge, and a card with no stall renders neither",
        );
      }
      if (report.acceptanceActs.failures.length > 0) {
        console.log(`M6 (acceptance acts) — ${report.acceptanceActs.failures.length} failed:`);
        for (const failure of report.acceptanceActs.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "M6 (acceptance acts) — the tab leads with the delivery summary above the criteria, " +
            "Accept and close moves a waiting card to done, Send back writes the note then moves it to in_progress in a new round, " +
            "a server refusal lands on the standard alert and sentence, and neither act is offered on a card that is not waiting",
        );
      }
      if (report.b28.failures.length > 0) {
        console.log(`TP-0614 (B28 Agents view) — ${report.b28.failures.length} failed:`);
        for (const failure of report.b28.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "TP-0614 (B28 Agents view) — nav overview, sidebar press -> /agents?role= without filter writes, " +
            "5-metric strip + claude-only cost, shared-grid runs table, clickable linus empty state, zh parity and deep link all pass",
        );
      }
      if (report.uiPrimitives.failures.length > 0) {
        console.log(`TP-0779/TP-0787 (UI primitives & tooltips) — ${report.uiPrimitives.failures.length} failed:`);
        for (const failure of report.uiPrimitives.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          `TP-0779/TP-0787 (UI primitives & tooltips) — ${report.uiPrimitives.iconsChecked} visible svg.td-icon measurements (10–28px), ${report.uiPrimitives.fieldsChecked} focused form fields, and ${report.uiPrimitives.tooltipsChecked} daisyUI .tooltip direction/i18n/overflow checks all pass`,
        );
      }
      if (report.projectStatus.failures.length > 0) {
        console.log(`TP-0852 (project status management) — ${report.projectStatus.failures.length} failed:`);
        for (const failure of report.projectStatus.failures) console.log(`  ✗ ${failure}`);
      } else {
        console.log(
          "TP-0852 (project status management) — 3-state pill, paused/archived banners & restore, archive confirmation, " +
            "Sidebar/CreateTaskModal archive hiding, TopBar Archived group browsing, and non-active claim refusal all pass",
        );
      }
    }
    const interactionOk =
      report.interactions.drawerOpened &&
      report.interactions.drawerClosed &&
      report.interactions.agentSessionHook &&
      report.interactions.moveMenuOpened &&
      report.interactions.moveMenuLocked &&
      report.interactions.moveMenuProgress &&
      report.interactions.moveMenuReview &&
      report.interactions.moveMenuBlocked &&
      report.interactions.statusMenuFiltered &&
      report.interactions.themeCycleReturns &&
      report.interactions.langZh &&
      report.interactions.langEn &&
      report.interactions.epicLineZh &&
      report.interactions.epicLineEn;
    const ok =
      report.failures.length === 0 &&
      report.consoleErrors.length === 0 &&
      report.pageErrors.length === 0 &&
      report.viewportFailures.length === 0 &&
      report.m1Failures.length === 0 &&
      report.r6.failures.length === 0 &&
      report.r7.failures.length === 0 &&
      report.r8.failures.length === 0 &&
      report.b10.failures.length === 0 &&
      report.evo.failures.length === 0 &&
      report.r9.failures.length === 0 &&
      report.r10.failures.length === 0 &&
      report.skeleton.failures.length === 0 &&
      report.r12.failures.length === 0 &&
      report.r11.failures.length === 0 &&
      report.b26.failures.length === 0 &&
      report.r12Id.failures.length === 0 &&
      report.r14.failures.length === 0 &&
      report.people.failures.length === 0 &&
      report.attachmentPreview.failures.length === 0 &&
      report.drawerTabs.failures.length === 0 &&
      report.m7.failures.length === 0 &&
      report.ui.failures.length === 0 &&
      report.r16.failures.length === 0 &&
      report.reopen.failures.length === 0 &&
      report.acceptanceActs.failures.length === 0 &&
      report.liveSession.failures.length === 0 &&
      report.stall.failures.length === 0 &&
      report.workingSet.failures.length === 0 &&
      report.cardBadge.failures.length === 0 &&
      report.drawerAssigneeBadge.failures.length === 0 &&
      report.listPaging.failures.length === 0 &&
      report.b28.failures.length === 0 &&
      report.uiPrimitives.failures.length === 0 &&
      report.projectStatus.failures.length === 0 &&
      interactionOk;
    process.exit(ok ? 0 : 1);
  },
  (err) => {
    if (err.code === "SKIP") {
      console.log(`SKIP: ${err.message}`);
      process.exit(2);
    }
    console.error(err);
    process.exit(1);
  },
);
