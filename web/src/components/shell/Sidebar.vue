<script setup>
/**
 * B03 · Sidebar — nav, the server-ordered project list, agent presence and the
 * three-cell footer.
 *
 * The project list renders exactly the order `/projects` computed and does no
 * sorting of its own (§4.6). Each row carries the diagnostic `total` the server
 * returns under `?order_debug=1` as its `data-order-score` **attribute** and its
 * 1-based position as `data-order-rank`. The score is a review diagnostic, not
 * copy, so it is never painted — the prototype's row has the attribute and no
 * text either (E2b, 2026-10-12). A painted score also cost the row real width
 * and ellipsised the project name; as an attribute it costs no layout at all.
 *
 * The prototype's two review surfaces are deliberately absent here: B15 (the
 * legend) and the States entry point that opened B18 (the states gallery) were
 * product-design demonstrations, not requirements, so the shipped sidebar
 * carries neither (see `test/web/blocks.contract.mjs`, where both blocks are
 * `prototype-only`).
 */
import { computed } from "vue";

import {
  assigneeFilterValue,
  board,
  selectProject,
  waitingByProject,
  waitingCount,
} from "../../stores/board.js";
import { deriveAgentRoster } from "../../lib/agents-view.js";
import { unreadCount as activityUnreadCount } from "../../stores/activity.js";
import { agents as agentsState } from "../../stores/agents.js";
import { navigate } from "../../stores/route.js";
import { view } from "../../stores/ui.js";

import SidebarFooter from "./SidebarFooter.vue";

// B03 · the nav items. M1 appended `waiting` (design §10-C6), and TP-0613/TP-0614
// append `agents` (B28 — fifth destination, approved with `DOMAINS.NAV`).
const nav = ["board", "list", "activity", "waiting", "agents"];

// The rail glyph of each view, matching the prototype's B03 nav icons: board =
// three bars, list = three rules, activity = a clock, waiting = a speech mark,
// agents = a pulse line (`design/prototype/index.html` `[data-nav-item="agents"]`).
const navIcons = {
  board: "M4 5h4v14H4zM10 5h4v9h-4zM16 5h4v11h-4z",
  list: "M4 6h16M4 12h16M4 18h16",
  activity: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 7v5l3 2",
  waiting: "M5 5h14v10H9l-4 4V5Z",
  agents: "M3 12h4l2-6 4 12 2-6h6",
};

const projects = computed(() =>
  board.projects.map((project, index) => ({
    id: project.id,
    name: project.name,
    // C-RAIL-1 · the rail chip is the project's **effective prefix**, read off
    // the wire (`projectToWire` → `prefix`), rendered verbatim. It is *not*
    // derived here: the client has no copy of `identifierPrefix` and cannot
    // reproduce the legacy fallback (`identifierPrefix(id)`) that numbers every
    // project created before the prefix slot existed, so a client-side
    // derivation would blank the chip for exactly those projects. One
    // derivation, server-side — the same value the cards are numbered with, so
    // `TD-0001` on the board and `TD` in the rail are one property, not two
    // (C-RAIL-1 §3.1 M1/M2). Consequently nothing in `web/src/**` uppercases or
    // folds this string.
    prefix: project.prefix,
    // The badge is the project's **total** task count, served by `/projects`
    // (`task_count`). It is deliberately not derived from `board.tasks` — that
    // array holds only the *current* project's tasks, so reading `.length` here
    // filled one row in three (Terry's fidelity finding, 2026-10-12).
    count: project.task_count ?? null,
    waiting: waitingByProject.value.get(project.id) ?? 0,
    rank: index + 1,
    score: board.orderDebug[project.id]?.total ?? 0,
  })),
);

// Presence is derived from the board's own data via `deriveAgentRoster` — the
// single shared derivation that keeps `Sidebar.vue` and `AgentsView.vue`
// mirrored 1:1 (`design/fidelity-agents-view.md` §9 O-1).
const agents = computed(() => deriveAgentRoster(board));

// Every nav item routes through `navigate()` (`stores/route.js`). TP-0614 adds
// `agents` as the fifth routable destination; pressing the nav item clears the
// role parameter so the view opens on its overview face.
const ROUTABLE = ["board", "list", "activity", "waiting", "agents"];
function onNav(item) {
  if (ROUTABLE.includes(item)) navigate(item);
}

/**
 * Choosing a project from the sidebar while on the board-wide waiting desk
 * switches to that project and lands on its kanban board (TP-0661).
 */
function onSelectProject(id) {
  if (id !== board.currentProjectId) selectProject(id).catch(() => {});
  if (view.value === "waiting") navigate("board");
}

/**
 * Active-agents design round (TP-0613 / TP-0614 · `design/fidelity-r13.md` §11)
 * — pressing a roster name routes to the Agents view scoped to that role and
 * writes **no** filter value (`writeAssigneeFilter` is retired here; the
 * filters bar's search menu remains the named-assignee writer, and the
 * `[data-assignee-item]` capsule stays value-driven).
 *
 * @param {string} name
 */
function onAssignee(name) {
  navigate("agents", { role: name });
}
</script>

<template>
  <aside class="td-sidebar" data-sidebar>
    <!-- Scrollable upper body (`overflow-y: auto`) keeps `<SidebarFooter />`
         outside the clipping scroller so footer `.tooltip` popovers never clip;
         items inside this scroller intentionally retain native `title` (TP-0787). -->
    <div class="td-sidebar-scroll">
    <nav class="td-nav" data-nav :aria-label="$t('nav.label')">
      <button
        v-for="item in nav"
        :key="item"
        type="button"
        class="flex h-8 w-full cursor-pointer items-center gap-2 rounded-[6px] border border-transparent bg-transparent px-2 text-left text-[13px] font-medium text-(--brand-text-2) hover:bg-(--brand-hover) hover:text-(--brand-text) aria-[current=page]:bg-(--brand-accent-soft) aria-[current=page]:text-(--brand-accent)"
        :data-nav-item="item"
        :aria-current="view === item ? 'page' : undefined"
        @click="onNav(item)"
      >
        <!-- R7 ① — the nav glyph wears the brand's stroked face (`td-icon`:
             `fill:none` / `stroke:currentColor` / 1.5px round), not daisyUI's
             box. It carries **no `data-side-icon`**: that hook is the project
             monogram's rail chip (below), and a nav glyph wearing it was hit by
             the rail chip rule — a 24px bordered grey tile where the prototype
             draws a bare 16px glyph. -->
        <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path :d="navIcons[item]" />
        </svg>
        <span data-side-text :data-i18n="`nav.${item}`">{{ $t(`nav.${item}`) }}</span>
        <!-- M1 · the count. `aria-live="polite"` so the number announcing itself
             does not steal focus; at zero the pill is hidden but the nav item
             stays clickable — a hidden zero and a disabled item are different
             promises, and only the first is wanted (design §3.3).

             R12x · B26 — `activity` carries the same pill, over the ledger's own
             unread count, and follows the same zero rule. The two numbers come
             from two different questions (what is new to me vs. what is on my
             side), so the two items keep two pills. -->
        <span
          v-if="item === 'waiting'"
          class="badge badge-sm td-mono bg-primary text-primary-content"
          data-nav-count="waiting"
          data-side-count
          aria-live="polite"
          :hidden="waitingCount === 0"
          :title="$t('waiting.count', waitingCount)"
        >{{ waitingCount }}</span>
        <span
          v-else-if="item === 'activity'"
          class="badge badge-sm td-mono bg-primary text-primary-content"
          data-nav-count="activity"
          data-side-count
          aria-live="polite"
          :hidden="activityUnreadCount === 0"
          :title="$t('activity.navCount', activityUnreadCount)"
        >{{ activityUnreadCount }}</span>
      </button>
    </nav>

    <section>
      <h2 class="m-0 mb-2 text-[11px] uppercase tracking-[0.06em] text-(--brand-text-3)" data-side-label data-i18n="sidebar.projects">{{ $t("sidebar.projects") }}</h2>
      <div class="td-nav" data-project-list>
        <!-- A11y (T-20261015-055434) · the row's own `title` = the project name.
             The prototype has always carried it (`design/prototype/index.html`,
             `button.td-side-item[data-project]` → `title="Orchestrator"`); M6b
             stage 3 dropped it when the row was re-cut, and with it the only name
             the row has at ≤1023px. The rail hides *every* visible text node of
             the row (`[data-side-name]` and `[data-side-count]` are
             `display:none`), so name-from-contents yields nothing and the
             button's accessible name comes out empty: Playwright's
             `ariaSnapshot()` answers `- button` for all five rows at 980px, and
             `- button "Zulu Legacy Importer 0"` at 1512px. The chip cannot carry
             the name instead — it is `aria-hidden` by the rail's own rule, and
             the `title` it does have is the *prefix* (C-RAIL-2 P5), which
             reaches a pointer and no assistive technology. `title` is the name
             computation's last resort, so it fires exactly where nothing else
             does: at ≥1024px the visible name still wins, and the computed name
             is the same string it was before (`MeerkatTaskPanel 12` either way)
             — the row gains a name in the rail and the desktop board does not
             move. The prototype's own markup, restored; not a supplement. -->
        <button
          v-for="project in projects"
          :key="project.id"
          type="button"
          class="flex h-8 w-full cursor-pointer items-center gap-2 rounded-[6px] border border-transparent bg-transparent px-2 text-left text-[13px] font-medium text-(--brand-text-2) hover:bg-(--brand-hover) hover:text-(--brand-text) aria-[current=page]:bg-(--brand-accent-soft) aria-[current=page]:text-(--brand-accent)"
          :data-project="project.name"
          :data-order-rank="project.rank"
          :data-order-score="project.score"
          :aria-current="project.id === board.currentProjectId ? 'page' : undefined"
          :title="project.name"
          @click="onSelectProject(project.id)"
        >
          <!-- The prefix monogram is the rail's stand-in for the name, so it is
               desktop-hidden and rail-visible — one element, two faces
               (BLOCKS.md B03: "prefix monogram, rail only"). -->
          <!-- C-RAIL-1 U1a · change note (declarative supplement, prototype
               untouched). The prototype's `[data-create-project-form]` handler
               appends its row with `.td-side-name` + `[data-project-count]` and
               **no** `.td-side-icon` (C-RAIL-1 §2 R6) — a gap in the prototype
               itself, not a second reading of the chip. This template renders
               *every* row of `[data-project-list]`, and `CreateProjectModal`
               re-reads `/projects` before selecting the new id, so a project
               created in the UI wears its chip from its first paint and no
               hand-appended row exists to fall behind. Elon chose (a) — the
               supplement lives in the implementation and `design/prototype/**`
               keeps its static three rows (C-RAIL-1 §7 U1). -->
          <!-- C-RAIL-2 P5 · U2 (approved) — the whole prefix, on the same
               channel `DESIGN.md` §24.3 (R8) already uses for an over-long
               identifier: the visible text may be a fragment, the `title`
               carries the value. Here it is the *only* channel that can: the
               chip is `aria-hidden`, so `title` reaches a pointer, not assistive
               technology, and at ≤1023px the chip is the rail's only drawn
               identity cue. The value itself is untouched — no slice, no `…`
               (P3), which the 24px box makes pointless anyway: it fits three
               characters, so any truncation would render `ORCHESTRA-1`,
               `ORCHESTRA-2` and `ORC` as the same string (C-RAIL-2 §2.6). -->
          <span class="td-mono" data-side-icon aria-hidden="true" :title="project.prefix">{{ project.prefix }}</span>
          <span class="td-mono flex-1 overflow-hidden text-ellipsis whitespace-nowrap" data-side-name>{{ project.name }}</span>
          <!-- R7 ② — the count is the brand's `.td-count` pill and it *is* the
               `data-project-count` element (the prototype puts the hook on the
               number, not on the row). The row keeps `data-side-count`, the
               rail's hide hook, and no longer carries `data-project-count` at
               all — so the hook names the number and only the number. `0`
               renders, an unknown count (`null`) does not. -->
          <!-- TP-0661 — when a project has waiting items, a brand-coloured
               waiting badge replaces `task_count`; at 0 it falls back to
               `task_count`. Both stay resident and swap via `hidden`, keeping
               B03's `[data-project-count]` contract intact while painting only
               the active badge. -->
          <span
            v-if="project.count !== null"
            class="badge badge-sm td-count"
            :data-project-count="project.count"
            data-side-count
            :hidden="project.waiting > 0"
          >{{ project.count }}</span>
          <span
            class="badge badge-sm td-mono td-project-waiting bg-primary text-primary-content"
            :data-project-waiting="project.waiting"
            data-side-count
            :hidden="project.waiting === 0"
            :title="$t('sidebar.projectWaiting', project.waiting)"
          >{{ project.waiting }}</span>
        </button>
      </div>
    </section>

    <section>
      <h2 class="m-0 mb-2 text-[11px] uppercase tracking-[0.06em] text-(--brand-text-3)" data-side-label data-i18n="sidebar.agents">{{ $t("sidebar.agents") }}</h2>
      <div data-agents-presence>
        <div
          v-for="agent in agents"
          :key="agent.name"
          class="flex items-center gap-2 py-0.5"
          :data-agent-row="agent.platform"
          :data-agent-brand="agent.platform"
          :title="`${agent.platform} · ${agent.name}`"
        >
          <!-- The platform badge: a tinted pill in the platform's official hue,
               with a dot so the row keeps its identity even when two brands
               share a near-black or near-white mark (cursor / grok). It repeats
               on every agent row now, because every row is one agent. The rail
               hides it at ≤1023px by its `data-agent-platform` hook. -->
          <span :data-agent-platform="agent.platform">
            <span class="td-platform-dot" aria-hidden="true"></span>
            <span>{{ agent.platform }}</span>
          </span>
          <!-- R11 ② · R13 — a name is a real `<button>` inside its own
               `[data-assignee-item]` wrapper. The wrapper is the capsule's shell
               (never the button), so the name's face stays the text it replaces.
               The host drops the project row's `overflow-hidden`/`text-ellipsis`
               on purpose — the capsule is **width-neutral** (6px padding
               cancelled by −6px inline margin), so its left cap bleeds 6px past
               the row's edge, and a clipped host would shear it off (R13 §8 U-6,
               corrected here). The host's own `min-width` / `white-space` are
               stated in the stylesheet with that correction (`app.css`,
               `[data-agent-row] [data-agent-text]`).

               One agent per row (TP-0074): the row holds exactly one item and
               one name button — the comma separator that joined the platform's
               names is gone with the grouping, and presence is this agent's
               own. `:key` is the name, not the platform, because a platform now
               legitimately appears on several rows. -->
          <span class="td-mono flex-1" data-side-name data-agent-text>
            <span
              :data-assignee-item="agent.name"
              :data-assignee-active="assigneeFilterValue() === agent.name ? 'true' : 'false'"
            >
              <button
                type="button"
                class="td-agent-assignee td-mono"
                :data-agent-assignee="agent.name"
                :data-assignee="agent.name"
                data-assignee-kind="agent"
                :aria-current="view === 'agents' && agentsState.selectedRole === agent.name ? 'true' : undefined"
                @click="onAssignee(agent.name)"
              >{{ agent.name }}</button>
            </span>
          </span>
          <span
            class="size-1.5 rounded-[999px] bg-(--brand-text-4) ms-auto data-[presence=running]:bg-success data-[presence=idle]:bg-(--brand-text-4)"
            :data-presence="agent.presence"
            role="img"
            :aria-label="$t(`presence.${agent.presence}`)"
            :title="$t(`presence.${agent.presence}`)"
          ></span>
        </div>
      </div>
    </section>
    </div>

    <SidebarFooter />
  </aside>
</template>
