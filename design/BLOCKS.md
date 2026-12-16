# MeerkatTaskPanel prototype — Block inventory

The structural contract of `index.html`. Selectors are **`data-*` semantic hooks**;
Tailwind class names are never part of the contract, and no anchor is positional.

Counts in the current build, measured in the live DOM: **7 columns · 19 cards ·
19 detail templates** (`[data-slot]`: 19 description · 19 activity · 17 comments ·
15 agent-session · 11 attachments · 10 relations · 1 evolution) · **894 `data-i18n*`
hooks** in the shipped document (586 `data-i18n`, 195 `data-i18n-arg` and 113
`aria-label` / `placeholder` / `title` variants) · **340 catalogue keys, `en` and `zh`
in exact parity.**

**"35 blocks" means 35 *contract entries*, not 35 DOM blocks.** The DOM block
inventory is **B01–B25** (25 entries; B20/B21 are retired and kept only as
tombstones). The other ten are the cross-cutting **consistency items C01–C10** in
`test/web/blocks.contract.mjs` — assertions that span many blocks (colour maps,
layering, i18n parity) and therefore own no DOM element of their own. So
**35 = B01–B25 (25) + C01–C10 (10)**; only the B-series appears as section
headings below.

**R12x added two more — B26 (Activity) and B27 (Waiting)** — and both appear as sections
below. They are **not** in the contract's transcription yet: `test/web/blocks.contract.mjs`
still stops at B25, which is the same mirror cost this round's catalogue growth carries, and
`test/**` is not this round's write surface. Until that pass lands, this file carries **27
B-series headings against the contract's 25**; the body of this file is authoritative, and
the mismatch is stated here rather than left to be discovered.

---

## B01 · App shell

| | |
|---|---|
| Root | `[data-app-shell]` (`.td-shell`) |
| Attribute | theme is held on the document element: `html[data-theme="meerkat-taskpanel" \| "dark" \| "auto"]`, with the machine-checkable mode beside it in `html[data-theme-mode="light" \| "dark" \| "auto"]` (see B03) |
| Layout | `grid-template-areas: "topbar topbar" / "sidebar main"` |

## B02 · Top bar

| | |
|---|---|
| Root | `header[data-topbar]` |
| Brand | `[data-brand]` → `.td-logo` (**Sentinel Watch**, `BRAND.md` §5) + `[data-i18n="app.brand"]` + `[data-i18n="app.tagline"]` |
| Project switcher | `[data-project-switcher]` (`<details class="dropdown" data-dismiss-on-outside>`) · `[data-project-current]` · `[data-project-option="…"]` · `[data-project-new]` · `[data-project-switcher-icon]` |
| Search | `[data-search]` → `[data-search-input]` |
| Filters toggle | `[data-filter-toggle]` (`aria-pressed`, `aria-controls="td-filters"`) |
| View toggle | `[data-view-toggle]` → `[data-view="board" \| "list"]` (`aria-pressed`) |
| Revision | `[data-revision]` → `[data-revision-label]`, `[data-revision-value]`, `.td-live-dot` |
| Primary action | `[data-new-task]` |
| Right cluster | `.td-topbar-actions` — wraps Revision + Primary action; `margin-left: auto` pushes it to the header's right padding edge |

Right-end order is fixed: revision · primary action, grouped as one `.td-topbar-actions`
cluster. The cluster is **right-aligned — flush to the header's right padding edge** (R5):
the search grows to its 340px cap, then `margin-left: auto` on the cluster absorbs the rest,
so `[data-new-task]` hugs the right edge at 1512 / 1240 / 980 / 500 with no trailing gap.
The cluster is a single flex item, so the revision readout and the button never split across
the two rows the bar folds into at 760–779px — there the button sits flush right on its own
row. The `[data-new-task]` hook and its interaction are unchanged: a click still opens the
create dialog (**B10**). There is **no user, account or sign-in element** anywhere
in the bar.

The theme and language controls **left the bar in review round v1.2** and became three
direct controls in the sidebar footer in **v1.4** (B03 · three-state theme cycle / language
menu / B19). The bar holds no display-mode control of any kind — restated and re-checked in **R3**,
which changed the brand mark in this bar but touched no control in it.

**The brand glyph is the Sentinel Watch mark** (R3; geometry remastered in the v2 brand
round, face knocked out in the v2 logo-A round), not a generic icon: three upright
meerkats of a mob on one baseline at `y = 27`, rising left-low to right-high, the
tallest on duty and carrying the brand line, with one watch signal floating clear above
it. The eyes and mouth are cut as negative space by an inline `<mask>` (functional
greys, not brand colours), which is why the mark still restores to one colour and the
silhouette is unchanged; the watch signal sits outside the mask and is always solid.
It is drawn inline at
18px, `aria-hidden`, on a `0 0 32 32` viewBox, and its two fills are
`var(--color-td-ink)` and `var(--color-td-accent)` — so one element serves both themes.
Two `<mask>` ids are needed because both inline marks share one document
(`face-knockout-a-top`, `face-knockout-a-lg`).
`favicon.svg` is the same geometry with a `prefers-color-scheme` pair.

**R9 — the switcher gives way when the press lands elsewhere.** `[data-project-switcher]`
carries `data-dismiss-on-outside`, the one hook that means "a press outside me closes me"
(see *Floating controls* below). Before R9 it was a `<details class="dropdown">` with no
outside-press rule at all: once opened it stayed open until its own `<summary>` was pressed
again, and because its menu floats over the filters bar it also swallowed presses meant for
the controls underneath. It now closes on a press anywhere else, on `Esc`, and when the
label selector opens (one of the two is open at a time).

## B03 · Sidebar

| | |
|---|---|
| Root | `aside[data-sidebar]` |
| Nav | `[data-nav]` → `[data-nav-item="board" \| "list" \| "activity" \| "waiting"]` (`aria-current="page"`, exactly one at a time, and the scope is `[data-nav]` — the project rows below carry the same attribute for the current project) |
| Projects | `[data-project-list]` → `[data-project="…"]` (`aria-current="page"`) → `.td-side-icon` (prefix monogram, rail only) + `[data-project-count]`; each item carries `[data-order-score]` + `[data-order-rank]` (see below) |
| Agents | `[data-agents-presence]` → **one row per agent** (TP-0074): each row carries `[data-agent-platform="claude\|openclaw\|codex\|pi"]` (repeated per agent) + exactly one `[data-agent-text]` + one `[data-presence="running\|idle"]`; the row's name is a **`[data-assignee-item]`** holding exactly one `[data-agent-assignee]` **button** (R11 — see below; R13 adds the item and the width-neutral selected capsule) |
| States preview | `[data-states-open]` — sidebar footer control, opens **B18** |
| Footer controls | `[data-access-status]` — **one row of three equal thirds at ≥1024px, three stacked full-width rows at ≤1023px** (R7, revised 2026-10-12 21:19): theme · language · settings. Each cell is a `[data-access-cell]` block button (`.td-access-cell`); in the row a vertical hairline on its **inline start** separates it from its neighbour (the first cell carries none), and in the stack a horizontal hairline on its **block start** separates it from the cell above (the first row carries none) |

> **项目短码（口径 = `design/contracts/side-rail-short-code.md`）**：`.td-side-icon` 的文本 =
> 该项目的**有效前缀**（= 卡号前缀，服务端一次派生：存储前缀非空，否则 `identifierPrefix(id)`），
> 经 projects wire 的**只读** `prefix` 字段下发，客户端**逐字**渲染。原型三行的 `ORC`/`TD`/`SR`
> 与 `app.js` 的 `PROJECT_PREFIX` 逐字一致（本行「prefix monogram」即此义）；实现侧
> `initialsOf(name)` 是偏离，另卡修正。

> **前缀蒙版的溢出（口径 = `design/contracts/rail-chip-overflow.md`）**：`.td-side-icon` 的文本 =
> 项目的**有效前缀**，逐字渲染；`24×24` 的盒装不下时，**行内自伤可接受、跨行他伤不可接受**——
> 绘制文本不得越出本行行盒、不得越出 rail 的 inline 盒；整串走 `title`。盒几何（24×24、rail only）
> 与「≥1024px 不显示」不动。实测依据、被排除的候选（clamp / `…` / 字符 slice）与留给实现卡的断言清单见该契约。

**R11 ② — a roster name is a route.** The `.td-agent-text` span used to hold the row's names
as one string of text; it now holds one `<button>` per name (`[data-agent-assignee="jobs"]`,
carrying `data-assignee` + `data-assignee-kind="agent"` as well), with the commas left as the
static text between them, so the row still reads as one sentence. The pressability hangs on
`[data-agent-assignee]`, never on a class — the hook is what binds and what a machine check
reads. A press switches to the **list** view (B08), writes `{"in_progress","in_review"}` into
the status filter (B04), and runs one filter pass. **It does not narrow by the name**: the
assignee filter's domain is `all | me | human | agent` and holds no given name, so extending
it is a separate requirement (`design/fidelity-r11.md` §边界). The face is the text it
replaced — no shell, no border, no padding — with the pointer and a hover underline as the
only affordance; `Enter`/`Space` and the `:focus-visible` ring come from it being a real
`<button>`. In the ≤1023px rail the whole `.td-agent-text` span is hidden, so the buttons go
with it.

**R13 — the name is a narrowing as well as a route, and the name in force wears a capsule.**
R11 wrote the name into no filter because the assignee control's domain held no given name
(B04); R13 extends that domain, so a press on a name narrows as well as routes.
**(R13 修订 · Terry 2026-10-13 · 决定甲 supersedes the route half: the press is now *only* the
name — one `writeAssigneeFilter()` and one `applyFilters()`, no `mirrorView("list")`, no status
set. See the paragraph after the capsule below.)** The roster's own structure
changes shape to carry the selected state: each name is now a **`[data-assignee-item]`**
wrapper holding **one** button — the name (`[data-agent-assignee]`, which also carries
`data-assignee` + `data-assignee-kind` and its own `aria-pressed`). The commas are still the
same static text between the items, so the row still reads as one sentence.

The item the control's value names takes **`data-assignee-active="true"`** and wears the
**capsule**, and the capsule is **width-neutral**: `padding: 0 6px` cancelled by an equal
`margin-inline: -6px`, so the item's advance along the row's one line is byte-for-byte what it
was at rest and **no name is ever elided** (measured 0 clipped pixels at all five tiers). The
bed is `border-radius: 999px` filled with `--color-td-accent-soft`, and the name inside it
takes `--color-td-accent`; there is **no border and no fixed height** — the item stays an
inline box on the row's line, so selecting a name moves no row (measured height delta 0 on all
four). The shell is on the **wrapper**, not on the name button: the face stays the text it was
and the press target stays the name. `renderAssigneeFilter()` is the single writer of the
capsule *and* the control's options — it reads the control's value and every item follows in
the same pass, so the roster and the control cannot contradict each other (B04; DESIGN.md
§31.2).

**What the press does is the assignee value and nothing else** (R13 修订 · Terry 2026-10-13 ·
决定甲): it is exactly the move of choosing that name in the bar's dropdown, so it writes the
name and runs one filter pass — the view is **not** switched to the list, no status set is
written, and **no removal control exists here or in the bar**. Pressing the name **already in
force** is a **no-op**: a dropdown does not close itself when the value it already states is
picked again, so R13 seg2's clear-the-name toggle is withdrawn with the `✕` and the one removal
path is the control's own `Assignee: All` row (B04).
*(The Active-agents design round — TP-0613, 2026-12-04 — retired the write half too: a press
on a name is now `setView("agents")` plus the name as the **role parameter**, the same move as
the fifth nav row landed on that name. The control keeps its whole surface — four static rows,
the named-value domain, the search rows, whose press is now the one writer of a named assignee
value — and the capsule still renders from the control's value exactly as above. The name
button's state attribute is `aria-current` (true when it names the role the Agents view is
showing), not `aria-pressed`. `design/fidelity-r13.md` §11 is the retirement record; B28 below
is the view it lands on. The shipped app runs the R13 修订 semantics until P4 lands.)*
The R11 face is otherwise unchanged — no shell, no border, no padding at rest — and the name
button takes its `:focus-visible` ring and answers `Enter`/`Space` by being a real button. In
the ≤1023px rail the whole `.td-agent-text` span is hidden, the items go with it, and that is
the round's narrow-tier contract (measured at 980 / 760 / 430: not visible).

**TP-0074 — one agent per row.** The roster used to group a platform's agents into one row
and join their names with commas (`[claude] jobs, linus, simons`). Every agent is now its own
row: `[data-agent-row]` repeats the platform (and its badge), `[data-agent-text]` holds exactly
one `[data-assignee-item]` / `[data-agent-assignee]`, and `[data-presence]` is that agent's own
state. The row's `title` is `<platform> · <name>`. Rows stay grouped by platform in
first-appearance order (a stable sort of the roster), and `:key` is the name, never the
platform — the same platform now legitimately appears on several rows. The comma separator and
its line-wrap rules leave with the grouping; the item itself is still `nowrap` so a name is
never broken.

**R12x ① — all four destinations route, and the count rides the one that has one.** Until
this round the nav's click handler answered `activity` and `waiting` with a revision toast
and switched no view, so two of the four names led nowhere — the defect Terry's 2026-10-13
request names. The handler now hands **every** `[data-nav-item]` to `mirrorView()`, which
toggles four view roots and writes `aria-current="page"` on the pressed one and nowhere else.
`[data-nav-item="activity"]` also carries **`[data-nav-count="activity"]`**, the unread
count in B03's existing `.badge.td-count` shell: the number is the feed's current visible
unread rows, so the pill, the feed's boundary and the boundary's own count read one value,
and at zero the pill goes away — the rule the `waiting` pill already follows. The top bar's
`[data-view-toggle] [data-view]` stays exactly `board | list` and is untouched: the two are
different controls, and only the sidebar's is a four-way destination list. The fourth view
(`waiting`, **B27**) landed in the round's third segment as a root and nothing else: the
routing was already here, so the view cost no branch. `waiting` carries **no**
`[data-nav-count]` — the count rides `activity` alone, because that view's number is not the
length of what is on screen (the feed filters and folds), while a queue's would merely
restate the tally its own header already carries (B27 / DESIGN.md §30.3).

**R16 — the same press now also writes the address.** The four destinations got URLs
(`/board`, `/list`, `/activity`, `/waiting`, with `/` normalised to `/board`), so the handler
above goes through `navigate()` rather than `mirrorView()`: one press changes the view **and**
pushes that view's address, which is what makes a deep link, a refresh and the back button mean
anything. Nothing structural moves — the hook, the four roots, the `aria-current` rule and the
top bar's two-value toggle are exactly as this entry describes; the address layer lives in the
product shell, and `design/prototype/` has none (measured: a prototype nav press leaves the
address untouched). The activity feed's filters move with it, from `#/activity?…` to
`/activity?…` — the old shape is still **read** and redirected to the new one, so an existing
link keeps working — leaving the fragment to the drawer's `#/task/<id>`. Narrative: DESIGN.md
**§32**; executable contract: `design/fidelity-r16.md`.

The three cells were **one row of three equal thirds** from v1.3 to R6; R7 (2026-10-12)
stacked them at every width, and the same evening's revision put the row back above the
breakpoint and kept the stack for the rail — where a third of 64px is far too narrow for a
label. In **both** bands the order is the same, and so is what each cell does:

| Cell | Hook | What the cell shows | Affordance |
|---|---|---|---|
| Theme | `[data-theme-switch]` → `[data-theme-icon="light" \| "dark" \| "auto"]` + `[data-theme-label]` | the theme in force — `Light`/`Dark`/`Auto` (浅色/深色/自动) | **three-state cycle** — one press walks Light → Dark → Auto → Light, no dialog |
| Language | `[data-lang-select]` + `[data-lang-label]` + `.td-caret` | the language in force — `EN`/`中文` | **dropdown menu** → `[data-lang-menu]` → `[data-lang-option="en" \| "zh"]` |
| Settings | `[data-access-open]` | nothing but the gear glyph | opens **B19** `[data-access-panel]` |

**A cell is one line inside at both bands; only the arrangement between cells changes.**
Each `[data-access-cell]` is `display: flex; flex-direction: row` — icon, label and (on the
language cell) the caret sit side by side, which is what R6 ⑦⑧ fixed. **≥1024px** the
container is `display: grid; grid-template-columns: repeat(3, minmax(0, 1fr))`, so the three
cells share one row (left→right); **≤1023px** it is `display: flex; flex-direction: column`,
so they follow one another down the rail (top→bottom). The two are orthogonal: a cell may
never wrap its own contents.

**The theme cell is a three-state cycle, not a switch.** One press walks the modes in
order — `light → dark → auto`, then back to `light` — and the machine-checkable state is
`data-theme-mode="light \| dark \| auto"`, written on `<html>` in the markup and mirrored
onto `[data-theme-switch]` by the same pass. `<html data-theme>` carries what the CSS
reads: `meerkat-taskpanel` (Light) · `dark` (Dark) · `auto` (Auto). **Light is the no-record
default**, which is why the static document ships `data-theme="meerkat-taskpanel"` +
`data-theme-mode="light"` + the sun glyph + the `Light` label — what a JavaScript-free
reader sees is the default state. Auto is resolved by CSS alone
(`html[data-theme="auto"]` under `@media (prefers-color-scheme: dark)` in
`src/input.css`); no script reads `matchMedia` and nothing is stored. The three state
names, the defaults and the "explicit light/dark leaves auto behind" rule are recorded in
`DESIGN.md` §7 and §21.

**The state is in the label.** `applyTheme()` is the single writer of `html[data-theme]`,
`html[data-theme-mode]`, the sun/moon/display `[data-theme-icon]`, `[data-theme-label]`
and the cell's `data-theme-mode` + `aria-label` (which names both the state in force and
the state one press reaches — `Theme: Light. Activate for Dark.`). A three-state cycle is
not a toggle, so the cell carries **no `aria-pressed`**; the state rides on
`data-theme-mode`. `applyLanguageOptions()` writes `[data-lang-label]` and the
`aria-pressed` of both `[data-lang-option]` rows. The theme cell and the language trigger
therefore state the current mode without anything being opened, and both are rewritten by
the same functions the press and the pick call, so cell and document cannot disagree. The
settings cell carries no visible text at all: the gear is named by
`data-i18n-aria-label="access.open"` alone. Cells carry `:focus-visible` rings and are
keyboard reachable. The v1.2 `[data-theme-toggle]` / `[data-lang-toggle]` controls stay
**gone**, and the v1.3 dialogs are gone with them — see "Retired" below.

**The language menu is a floating menu, not a panel.** Trigger and menu are two elements:
the cell in the footer, and `[data-lang-menu]` at the end of the document next to the
card's "Move to" list. The menu is positioned `position: fixed` above the cell
(`openLangMenu()`), because the sidebar is a scroll container and an absolutely positioned
menu would be clipped by it. Choosing an option switches the document
(`applyLang` → `setLang`) and closes the menu; `Esc` and a press outside both close it
too. The current language is marked with `aria-pressed="true"`, accent copy **and** a
tick. The list is data: a third language is one `<li>` plus its dictionary keys.

The footer carries *controls*, not *reachability*: the former `[data-user]` block
(avatar + name + role) was **removed** in review round v1.1, along with its `.td-user`,
`.td-user-text` and `.td-avatar-lg` styles, and the `Local · localhost` readout plus its
green status dot were **removed** in review round v1.2 (Terry, 2026-10-08 21:47) — no
bind-address status is shown anywhere in the chrome; the bind address is stated inside
B19 instead. The assignee model further down this file is a separate concern and is
unchanged.

At the ≤1023px rail the footer stops being a row and **becomes** the stack, each cell
narrowing to a **centred 14px glyph on a 24px line**: the labels drop out with the rest of
the sidebar text, so the three cells are three glyphs stacked in the 64px rail (56px under
560px) with no horizontal overflow. The `.td-caret` goes with the labels — 64px cannot hold
a globe and a disclosure arrow side by side — and the language menu still opens from the
remaining globe, floating over the board rather than inside the 64px column. Above the
breakpoint the thirds hold the labels, which is why the stack is the rail's alone.

**The `PROJECTS` list is ordered by activity, not alphabetically or by creation.** Items
render in the order the **server** computed — a weighted rank over 7-day and 30-day
activity plus creation recency (full rule in `DESIGN.md` §20), with
tie-breaks and archived-project exclusion applied there. The frontend **consumes the order
only** and does no computation. Each item exposes the decision for machine checks:
`[data-order-score]` (the composite, e.g. `0.867`) and `[data-order-rank]` (`1`…`N`). The
demo order is **Orchestrator → MeerkatTaskPanel → Site Refresh** (scores 0.867 / 0.667 / 0.467),
deliberately different from creation order so the weighting is visible. Consistency: ranks
are contiguous from `1` and scores are non-increasing down the list; `[data-project-count]`
(12 / 4 / 2) is independent of the ordering and unchanged.

**`[data-project-count]` is the project's task count**, served by `/projects` as `task_count`
(every status, archived included; a project with no tasks reports `0`). It is *not* the
`[data-order-score]` next to it and not the `order_debug` activity counts: those measure
events in a trailing window, which is a different question with a different answer. The
field is also independent of which project is open — it is per **row**, not per current
project, so every row is filled at all times.

## B04 · Filters bar

| | |
|---|---|
| Root | `section#td-filters[data-filters]` |
| Controls | `[data-filter-assignee]` (all/me/human/agent + a given name on demand, R13 — the removal path for the name is this control's own `all` row) · `[data-filter-priority]` (all/urgent/high/medium/low/none) · `[data-filter-status]` (all + the seven statuses, R11) · `[data-filter-kind]` (all/epic/evolution/task/review, TP-0234 · TP-0261) · `[data-filter-label]` (all + 16 labels) — **all five are `dropdown` panels, R15 ②** |
| Assignee selector | `[data-filter-assignee]` on a `<details class="dropdown" data-dismiss-on-outside>`; the chosen value lives on `data-filter-assignee-value`, the trigger states it via `[data-filter-assignee-text]`, and the menu holds `[data-assignee-filter-option]` × 4 (all/me/human/agent) plus at most one given name (R13), `aria-current` on the chosen one. TP-0074 adds `[data-filter-assignee-search]` as the menu's first row: a typed query ranks the actor roster into further rows, while the four fixed rows stay pinned and unfiltered; a given name's copy is `Assignee: <name>` |
| Priority selector | `[data-filter-priority]` on its own `<details class="dropdown" data-dismiss-on-outside>`; the chosen value lives on `data-filter-priority-value`, the trigger states it via `[data-filter-priority-text]`, and the menu holds `[data-filter-priority-option]` × 6 (all + the five priorities), each with `data-priority-value` and `data-priority` (the dot's own binding), `aria-current` on the chosen one |
| Label selector | `[data-filter-label]` on a `<details class="dropdown" data-dismiss-on-outside>`; the chosen value lives on `data-filter-label-value`, the trigger states it via `[data-filter-label-summary]`, and the menu holds `[data-filter-label-option]` × 17, each with `data-label-value` and `aria-current` on the chosen one. TP-0074 adds `[data-filter-label-search]` as the menu's first row: a typed query ranks the existing labels, `All` stays pinned, and there is **no** `· new` row — this control filters, it never manages |
| Status selector | `[data-filter-status]` on its own `<details class="dropdown" data-dismiss-on-outside>`; the chosen set lives on `data-filter-status-value` (`all`, or a comma-joined subset of the seven keys), the trigger states it via `[data-filter-status-summary]` → `[data-filter-status-text]`, and the menu holds `[data-filter-status-option]` × 8, each with `data-status-value` and its own `aria-pressed` (R11) |
| Kind selector | `[data-filter-kind]` on a `<details class="dropdown" data-dismiss-on-outside>` (TP-0234); the chosen value lives on `data-filter-kind-value` (`all` / `epic` / `evolution` / `task` / `review`, TP-0261), the trigger states it via `[data-filter-kind-text]`, and the menu holds `[data-filter-kind-option]` × 5, each with `data-kind-value` and its own `aria-pressed`. Single-select: a card has one kind, and `all` is the unfiltered resting value |
| Actions | `[data-filter-stall]` (`data-filter-stall-value`, `data-stall-count`, `data-stall-human-count`, `[data-filter-stall-text]`, `[data-filter-stall-count]`, TP-0823) · `[data-filter-clear]` · `[data-filter-count]` (`aria-live="polite"`) |

**The bar's order is the fields' order: Assignee · Priority · Status · Kind · Label ·
Stalled · Clear · count.** Status sits immediately after Priority because the two are the card's own
first-class scalars; Kind follows them as the third scalar (what the card *is*, TP-0234);
Label is the list-valued one and follows (R11).

**TP-0234 — Kind is the board's other axis.** `kind` says what a card *is*
(`task | epic | evolution | review`), while the columns say where it is; the filter therefore
narrows by identity without touching the status axis. `task` is the default word and is a
real row, so `all` and `task` are not the same value. A card that predates the
`data-kind` attribute is read as `task`, so the filter never makes older markup vanish.

**TP-0261 — Kind is the board's only kind dimension.** The domain is the five values in the
row order `All | Epic | Evolution | Task | Review`, and the resting `All` is what it says: the
whole reading, **review cards included**. There is no second, hidden control — the ADR 0014
implementation supplement that used to sit between the Label control and Clear is gone, so the
bar holds five filters and no switch. `review` is an ordinary row because a review card is an
ordinary stored kind; the drawer still names it with the `kind.review` badge word.

**The label selector is a dropdown, not a `<select>`** (R3). Its hook name did not move:
`[data-filter-label]` is still the element the interaction layer reads, but it now reads
an attribute rather than a form value, because the addendum names this control
specifically — it is the one filter with seventeen choices and it has to show which one is
in force without being opened.

**R9 — one control family, one shell.** The trigger state `[data-filter-label-summary]` used
to be a label chip (`badge td-chip td-chip-label`: a bordered, accent-tinted pill) sitting
inside a 28px/500 shell. Since R9 it is **plain text at the field's metrics** — 30px tall,
12px/400 in `--color-td-ink`, with the 14px caret parked at `right 6px`. The `<details>`
takes `data-dismiss-on-outside`, the same hook B02's switcher takes. The scoping is
deliberate: `.td-chip-label` is untouched, so the label chips on cards, in the drawer and in
the dialogs are still pills — only this one trigger renders its value flat.
**R15 ② sharpened the reading of that rule**: when R9 was written the family was "this
trigger *and the two `<select>`s beside it*", and the trigger's metrics were justified as
"the `.td-select` metrics". With the last two `<select>`s converted (R15 ②), the family is
**seven triggers and no `<select>` at all**, so the shell is `.td-label-trigger`'s own: the
measurement that matters is no longer "the trigger matches the selects" but **"all seven
compute identically to each other"** (`design/fidelity-r15.md` §3 B2), and the bar is one
row of one component by construction rather than by agreement with a control of another kind.

**R11 ① — the status selector is the second dropdown, and the only multi-select.** It is the
same `<details class="dropdown">` family as the label control, wears the same `.td-label-menu`
shell and the same `.td-label-trigger` metrics (so the bar still computes to one control
height), and takes the same `data-dismiss-on-outside` rule. What it adds is a **set**:

| | |
|---|---|
| Value | `data-filter-status-value` — `"all"` (un-filtered, the resting value) **or** a comma-joined subset of the seven first-class keys, in `DESIGN.md` §2.3 order |
| Domain | the seven keys, **never anything else** — the script reads them out of `[data-filter-status-option]`, so the menu is the single source and an eighth status is one more row |
| Semantics | **OR** inside the field (a card passes when its status is any chosen one); **AND** against the other filters, like assignee/priority/label |
| Rows | `[data-filter-status-option]` × 8 — `all` first, then the seven keys; each row is the 8px status dot (`--status-color`, via the existing `[data-status="…"]` plumbing) plus the `status.<key>` label |
| Chosen row | `aria-pressed="true"` — every row writes it, chosen or not, because a set has no single active one; the chosen rows also take the accent copy |
| Trigger | `[data-filter-status-summary]` (the `<summary>`) → `[data-filter-status-text]` reads `Status: All` / `Status: <Label>` / `Status: <first> +<n-1>`, restated from the value on every filter pass |
| Pressing `all` | clears the set — the value returns to `"all"` and every row's `aria-pressed` follows in the same write |

**R15 ② — `status` was never the odd one out; it was the first.** The bar used to hold two
kinds of control — two native `<select>`s (`assignee`, `priority`) and two dropdowns
(`status`, `label`) — and the sentence that stood here read "`assignee` and `priority` are the
two native `<select>`s; `status` could not be one". The second half was right (`status` has
to hold more than one value at once — the set is the field's own multi-valued nature, and R11
also composed it with a roster press), and so was the label control's reason for not being a
`<select>` (seventeen choices and a chosen-value readout). What the round corrects is the
first half: `assignee` and `priority` had **no** reason to be `<select>`s, and being the only
two made the bar read as two components in one row. All four are `<details class="dropdown"
data-dismiss-on-outside">` now, with the chosen value on a `-value` attribute, the trigger
stating it through its own `-text`/`-summary` seat, and the rows carrying `aria-current` (the
single-choice controls) or `aria-pressed` (the status set).

`applyFilters()` reads the status set through one helper (`statusFilterValues()`), which is
also what `resetFilters()` writes back to `all`; the other three controls get the same
treatment (`assigneeFilterValue()`, `priorityFilterValue()`, `labelFilterValue()`), and
`resetFilters()` writes all four back to their `all` row in one pass.

**R13 — the assignee control's domain gains a given name, on demand.** The four values the
document ships (`all | me | human | agent`, the *kinds* and the un-filtered resting value) are
unchanged and still static; what the round adds is a fifth **class** of value: a given name
(`jobs`, `elon`, …). A name is not in the document, so it is written into the control **when
it is needed and taken out when the control leaves it**:

| | |
|---|---|
| Value | the control's own value attribute — `all` · `me` · `human` · `agent`, or a given name |
| Named row | **one at a time, at most** — `[data-filter-assignee] [data-assignee-filter-option="<name>"]`, hook value and copy both the name, generated by `renderAssigneeFilter()` and removed when the control's value is no longer that name |
| Static rows | the four above stay in the markup and are **never** removed (measured: 4 at rest, 4 while a name is in force; R15 ② kept both the hook and its value-in-the-attribute carrier, and moved the element from an `<option>` to a `menu` row `button`) |
| Semantics | `me` → `data-assignee` == the local human; `human`/`agent` → `data-assignee-kind`; a name → `data-assignee` — the attribute the card already carries and the drawer already shows, so the control adds no second source for who a card belongs to |
| Stacking | **AND** against the other filters, like assignee/priority/label |
| Capsule | **not here** — the control's trigger carries the value as plain text only; the selected state is drawn on the roster (B03) |
| Clear | **the control's own `all` row, and nothing else** (R13 修订 · 决定甲): a roster press *is* this control's own selection, so the row that selects a name and the row that leaves it are the same control and no second affordance is needed. R13 seg2's sibling `[data-assignee-clear]` — static markup, `hidden` at rest, shown only while the value is a given name — is **withdrawn** with its three rules, its delegated press handler and its key; no element, rule or handler in the shipped prototype carries the hook (it survives only in the comments and documents that record the withdrawal) |
| Single writer | `renderAssigneeFilter()` reads the control's value and derives the roster's capsules *and* the control's own options from it, so the two can never state different things |

The named option is **`[data-assignee-filter-option]`**, deliberately **not**
`[data-assignee-option]`: B22 (R3) already owns that hook on the dialogs' assignee menus (a
bare attribute, the name in `data-assignee-value`), and the roster control binds it
**document-wide** (`$(document).on("click", "[data-assignee-option]", …)`), so a seat of that
name would be answered by the wrong control instead of by nothing. R13 adds no seat to B22's
(measured 14 before and after, all of them inside `[data-assignee-menu]`).
`design/fidelity-r13.md` §2.9 and §8 R12 carry the rule for later rounds.

**TP-0074 — the assignee and label menus take a query.** Each menu leads with a search `<li>`
(`.td-menu-search`), and the rows below it are the fixed ones (pinned, in their own order, never
filtered) followed by matches ranked **prefix → contains → subsequence**, case-insensitively —
`combo.js`'s matcher, the same one the drawer's comboboxes use. The assignee menu draws its
matches from the board's actor roster; the label menu draws them from the board's existing
labels and never offers a new one. With an empty query the assignee menu is the resting set
(the four fixed values plus the one named value in force) and the label menu is `All` plus every
label, so the resting counts above still hold. `[data-filter-active]` is the keyboard highlight:
every selectable row carries it (`"true"` / `"false"`), and ↑/↓ move it with wraparound, Enter
takes the highlighted row, Esc closes. Opening focuses the box; closing clears the query and the
highlight, so a reopened menu is the resting list. `R15 §8.1 U6`'s "no arrow-key navigation" is
superseded **for these two menus only** (recorded in `design/fidelity-r15.md`).

**R13 — the `✕` removes the assignee condition alone.** No view switch, no status change, no
priority/label/search change, no menu open or close, no toast; the event is stopped at the
button. A press on the name **already in force** is the same move. `design/fidelity-r13.md`
§2.4 is the contract.

**R12 补充 — one control family, one line, and the overflow lives in the bar.** The bar is
**one line at every tier by contract**: `[data-filters]` carries `flex-wrap: nowrap` and its
children do not shrink (`flex: 0 0 auto`). This is a **written deviation from the prototype**
(`design/fidelity-r12-supplement.md` §2.1), whose `.td-filters` is `flex-wrap: wrap` and
therefore folds onto a second line at 430 — measured, and measured as exactly two lines.
What holds the line instead is an **overflow strategy on the bar itself**: `overflow-x: auto`
plus `min-width: 0`, so a narrow tier scrolls **inside** the bar rather than wrapping or
pushing the document sideways. `[data-filter-count]` keeps `margin-left: auto`, so a tier
that is wide enough pins the count to the bar's content-box right edge while an overflowing
tier resolves the `auto` to zero and leaves the count in line after Clear — the prototype's
own ≤979 behaviour, arrived at by the same rule. Four alternatives were evaluated and not
adopted (keep `wrap`; let the controls shrink; hide the count on narrow tiers; `nowrap`
without a scroller) — §2.1 records why each fails.

The **metrics** stay the prototype's, measured at all six tiers and constant: the field
family is **30px** tall with `12px`/`400` text, `6px` corners and `padding: 0 26px 0 8px`,
including the caret (`14×14`, absolutely positioned, **7px** from the summary's border-box
right edge — the declaration's `right: 6px` is measured against the padding box); `Clear` is
a `btn-sm` at **28px**; the count is 18px of `12px` text. The gap between same-line controls
is **8px** and the bar's own padding is **0** — the prototype's bar carries no padding
because `.td-main` supplies it.

**The status control is on the register, and its delivery is pending.** `[data-filter-status]`
is the bar's third field control (R11 ①), so the family is four controls with one height —
and the **order stays Assignee · Priority · Status · Label · Clear · count**, the order R11 ①
fixed, stated in the machine-checkable form as **sibling combinators**
(`[data-filter-priority] ~ [data-filter-label]`, and so on) rather than as positions at either
end. The control's landing
belongs to the status-filter card, not to R12: the contract **enumerates** it (the family never
loses a member) while the machine checks that need it are marked `pending`, and the R12
assertions are written to hold **without** it — the closed set gives `[data-filter-status]` an
upper bound, so a bar that has not landed the third field control still passes.

## B05 · Board

| | |
|---|---|
| State root | `div[data-board-view][data-board-state="data" \| "empty"]` — the board view, and the parent of the two state blocks |
| Root | `div[data-board]` — a **direct child** of the state root, and its `data`-state member |
| Children | exactly 7 × `[data-column]`, in the fixed order `backlog, todo, in_progress, in_review, blocked, done, canceled` |
| Scroll | the only horizontal scroll container in the document |

**R10 ① — the board view is two states, one of them on screen.** The board's own emptiness
is a state of the **view**, not of a column: `[data-board-view]` owns `data-board-state`
(`data` at rest, `empty` when no card survives the filters) and the two members are its
direct children — `[data-board]` itself, and `[data-empty][data-empty-kind="no-results"]`
(B12). `setBoardState()` is the single writer and sets the attribute and both `hidden` props
in one call, so the attribute and the markup can never disagree; two rules in
`src/input.css` read the attribute, so the pair is mutually exclusive in the shipped document
with the script off. The contract is `design/fidelity-r10.md` §2.1, and the idiom is R9's
list state (B08/B13) applied to the board — same shape, different root, different values.

The state root is also a **flex pass-through** (`display: flex; flex-direction: column;
flex: 1 1 auto`), not a plain block: `[data-main]` is a column flex container and the board's
`flex: 1 1 auto` can only resolve against a flex parent. A block wrapper measures 331.56px for
a board that measures 812px on its own — see `design/fidelity-r10.md` §2.1.2.

Switching to the list (B08) hides the **state root**, not the board: the board-level empty is
the root's other child, so hiding only `[data-board]` would leave it above the list.

**R12 补充 — the seven columns are one height, and it is the board's height.** `[data-board]`
aligns its children on the cross axis with **`align-items: stretch`**, and the chain that
carries the height down is a pass-through at every link: the state root (`[data-board-view]`)
is a column flex box, the board takes `flex: 1 1 auto` with `min-height: 0; min-width: 0`,
and each `[data-column]` is a column flex box with `min-height: 0`. Nothing writes a height
in pixels. The measured result (`design/fidelity-r12-supplement.md` §3.2) is that at every
tier all seven columns share **one** height (spread 0px) and that height equals the board's
**content-box** height (difference 0px) — 808px at 1512×950, 758px at 1512/1240/980×900,
733px at 760, 695px at 430, and 558px at 1512×700. The height therefore **follows the
viewport**: 900 → 700 moves the columns 758 → 558, pixel for pixel.

The stretch is what makes them equal, which is why the contract also carries the **reverse**
assertions: the shortest column is far **taller** than its own natural content (758px of box
over 150px of header, progress and body at 1512×900), the column bodies are taller than
zero, and every column still draws its cards. A "single common height" written into the
stylesheet, or a set of columns allowed to collapse onto their content, would satisfy
"equal" while breaking the thing equal is for.

Scrolling stays exactly as the list of hooks above says it does: **`[data-column-body]` is
the only vertical scroll container inside a column** (`overflow-y: auto`, one per column),
and `[data-column]` itself must **not** scroll vertically (`overflow-y: visible`) — a column
that scrolled its own frame would put the scrollbar outside the cards it scrolls. The board
remains the document's only **horizontal** scroll container.

**Implementation supplement — the human-facing move subset.** 〔原型菜单不过滤；这是记录在案的收紧〕
The prototype's card menu and drawer status combo list all seven statuses and filter nothing
(`app.js#moveCard`), because the prototype owns the control's **structure**, not the lifecycle. In
the shipped board the person drives only five acts, so `web/src/stores/board.js#UI_TRANSITIONS`
narrows every human-facing status surface to:

| from | offered targets |
|---|---|
| `backlog` | `todo`, `canceled` |
| `todo` | `backlog`, `canceled` |
| `in_progress` | `canceled`, `todo`, `backlog` (TP-0125 — leaving the work) |
| `in_review` | `done`, `in_progress` (Accept / Send back), `canceled` |
| `blocked` | `todo`, `backlog` (TP-0127 — unqueue), `canceled` |
| `awaiting`, `done`, `canceled` | none |

`in_progress → in_review|done` is deliberately absent: delivery is the agent's `taskctl` act,
and the board has no deliver write. `canceled → backlog` is deliberately absent: `canceled` is
terminal and only the audited `reopen → todo` edge exists. That edge is not in the table either —
it needs a reason, so it belongs to the drawer's dedicated Reopen control (B09), never the
generic menu or a drop.

A `canceled` target — from the card menu, a drop, or the drawer combo — opens the shared
confirmation (`web/src/stores/confirm.js`, `ConfirmDialog.vue`, hooks `[data-confirm-dialog]` /
`-panel` / `-body` / `-accept` / `-dismiss`); dismissing writes nothing. The dialog is the
topmost layer: Escape keeps the card. A confirmed cancel also interrupts the loop's running
turn (ADR 0017).

The surfaces: `[data-card-menu]` stays on every card but is **disabled** when the table row is
empty (the part set is invariant; disabling keeps the card's geometry), and the shared
`[data-move-menu]` never opens for such a card. The drawer's status combo keeps all **seven**
`[data-detail-status-option]` rows — the contract's fixed vocabulary — and disables every row that
is not a target of the card's current status; a status with no target locks the trigger as well.
The server remains the authority: the UI offers a subset, it does not widen one.

## B06 · Column

| | |
|---|---|
| Root | `section.td-col[data-column][data-status]` |
| Hooks | `[data-column-header]` · `[data-column-dot]` · `[data-column-name]` · `[data-column-count]` · `[data-column-add]` · `[data-column-body]` · `[data-column-progress]` |
| States | default · `data-drag-over="true"` · empty (`[data-empty]` inside the body) · live count badge |

`[data-column-progress]` (R3) is a daisyUI `progress` sitting directly under the header.
Its `value` is the column's visible count and its `max` is the board's total visible count,
so it reads that column's **share of the board** — the shape of the work before any card is
read. `refreshColumns()` is the only writer, and it never emits `max="0"`, since a progress
element with a zero maximum is a dividing error.

## B07 · Card — 19 instances

| | |
|---|---|
| Root | `article.td-card[data-card]`, `draggable="true"` on every task card (an evolution card is a container: never draggable, never claimable) |
| Scalars | `data-kind` (`task \| epic \| evolution`; absent reads `task`, TP-0234) `data-identifier` `data-id` `data-status` `data-priority` `data-project` `data-assignee` (role handle) `data-assignee-kind` (`human\|agent`) `data-reporter` `data-labels` `data-version` `data-comments` `data-attachments` `data-relations-parent` `data-relations-blocks` `data-relations-related` `data-done` `data-canceled` |
| Parts | `[data-card-stripe]` · `[data-card-identifier]` · `[data-card-title]` (a real `<button>`) · **stall** `[data-card-stall]` → `[data-card-stall-label]` (TP-0823, present only while `task.stall` is active) · `[data-card-labels]` → `[data-label]` · `[data-card-priority]` · `[data-card-assignee]` (monogram avatar) · `[data-card-agent-badge]` (`data-agent-platform`) · `[data-card-agent-role]` · `[data-card-comment-count]` · `[data-card-attachment-count]` · **live session** `[data-card-live]` → `[data-card-live-dot]` + `[data-card-live-label]` (`Live`) · `[data-card-relations]` → `[data-relation-parent \| blocks \| related]` · `[data-card-menu]` · **kind** `[data-kind]` → `.td-kind-glyph` + `[data-i18n="kind.evolution"]` · **evolution progress** `[data-evo-summary]` (`data-evo-round` `data-evo-max-rounds` `data-evo-met` `data-evo-total` `data-evo-slice` `data-evo-increment`) → `[data-evo-meter]` (a `<progress>`) + `[data-evo-metrics]` · **subtask progress** `[data-card-progress]` (`data-done` `data-total`) → `[data-card-progress-text]` + `[data-card-progress-meter]` (a `<progress>`) · **epic progress** `[data-epic-summary]` (`data-epic-total` `data-epic-done`) → `[data-epic-meter]` (a `<progress>`) + `[data-epic-metrics]` · **review target** `[data-review-summary]` (`data-review-of` `data-review-round`) → `[data-review-metrics]` |
| Identity slot | human card → monogram avatar visible, badge and role empty+hidden. Agent card → avatar hidden but still carrying the monogram, `[data-card-agent-badge]` **and** `[data-card-agent-role]` visible, so every card states both the platform and the role name. |
| States | default · `:hover` · `:focus-within` · `aria-selected="true"` · `data-dragging="true"` · `data-done="true"` · `data-canceled="true"` · live-session badge present |

**TP-0260 — `Live` is a running conversation, not a claim.** A card whose
`live_session` wire field is true draws `[data-card-live]` in the foot's right
cluster: a 6px green dot (`[data-card-live-dot]`, the theme's `--color-success`)
plus the word `Live` (`[data-card-live-label]`). The dot is **solid and still**
and a **ring leaves it** — a bordered circle on the dot's own `::after`, scaled
outward and faded over 1.6s (`td-live-wave`) — so the 6px box never reflows the
foot and the dot is the ring's own source (`currentColor`); only
`transform`/`opacity` move, and `prefers-reduced-motion: reduce` states the
resting face. The field is
**derived**, never stored: the card has an `agent_sessions` row with
`status='running'`, a non-null recorded pid, and that pid still the process the
row was registered for — the live pid's start token matches `meta.pid_start`
(TP-0283; a missing token degrades to the pid-only answer, and a reused pid is
`false`). A claim or a heartbeat alone is
`false`, so the marker separates "picked up" from "actually running". The visible
word stays `Live` in every language (product term); the accessible name is
translated (`card.live`). Display only — no click target, no filter, no order
change — and a session close removes it (the SSE `session_closed` frame re-reads
the card).

**R8 — the identifier is capped.** `[data-card-identifier]` renders **at most ten
characters plus an ellipsis**: the display value is `len > 10 ? slice(0, 10) + "…" : id`,
computed by `identifierText()` in the render layer, and the element carries the **full**
id on `title` plus the shared `.td-id` class (single line: `nowrap` + overflow
ellipsis). The card root's `data-identifier` keeps the full id — never the display
value — so every lookup by attribute is unaffected. Same rule as B08, and the same rule
the create dialog's Parent/Depends rows and chips take from the one function
(`T-20261014-001418` moved the cap from eight to ten — see `DESIGN.md` §24.3).

**R12 leaves this card path alone.** The round that shows the whole id in the drawer's
head (see **B09**) explicitly does **not** touch B07: the static markup's own abbreviated
text, the generated card's `identifierText()` call, the `title` and the `.td-id` cap all
stay as R8 fixed them. `[data-card-identifier]` must never carry `.td-id-full`.

**TP-0234 — kind is stated, and `task` is not.** Every root carries `data-kind`; `task`
is the default word and draws no chip, because a badge on every card would spend the
card's first line saying nothing. A non-task kind draws `.td-kind` (`badge badge-sm
td-chip`): a 12px glyph plus the kind's word, so the marker is never colour-only. The
evolution card is the fourth kind and the one container that appears on the board: it is
not draggable (its status follows its current increment's children), its scalars ride a
descendant `[data-evo-summary]` rather than the root, and that summary's meter is the
criteria ratio (`value = met`, `max = total`) with `[data-evo-metrics]` restating
"`<met>` of `<total>` criteria · Round `<round>` of `<max>`". The numbers live on the
summary's attributes so one writer (`renderEvolutionCopy`) re-words them on a language
switch. Progress reads only existing authority (`delivery_round`, `slice_rounds`,
`max_rounds`, the increment's child count) — no epoch counter is invented.

**B07 — a card with subtasks states its ratio.** Any card that is not the evolution
container **and not an epic** and has **direct** children draws `[data-card-progress]`
in the evolution summary's slot: the `done / total` subtask line
(`[data-card-progress-text]`, the implementation-only `card.subtasks` copy) above
`[data-card-progress-meter]`, a `<progress>` sharing the evolution meter's
declarations so the two bars cannot drift (`value = done`, `max = total`). The
denominator is every direct child — a canceled subtask stays in it, so abandonment
never reads as progress; a child that is a parent itself rolls its own meter up
instead of counting twice. A card with no children draws nothing: the hook is
volatile, never a resting element.

**B07 — the epic and the review state their own line (TP-0339).** The epic card's
progress was confirmed against its own shape, not this generic meter: it draws
`[data-epic-summary]` (`data-epic-total` `data-epic-done`) → `[data-epic-meter]`
(a `<progress>`, `value = done`, `max = total || 1`) + `[data-epic-metrics]`, reading
"`<total>` subtasks · `<done>` done" / "`<total>` 个子任务 · `<done>` 个已完成". Its
closing vocabulary is `done` **or** `canceled` (the epic's rollup rule), so the
generic `done`-only meter is not drawn on an epic — two bars must never state two
numbers for one card. A review card draws `[data-review-summary]`
(`data-review-of` `data-review-round`) → `[data-review-metrics]`, reading
"Reviews `<ref>` · Round `<n>`" / "审核 `<ref>` · 第 `<n>` 轮"; it renders only when
the audited card resolves (`review_of_id`, then the `review_of` mirror), and the
internal `td_…` id never reaches it.

## B08 · List view

| | |
|---|---|
| Root | `section[data-list][data-list-state="loading" \| "data"]` — mutually exclusive with `[data-board]` |
| Hooks | `[data-list-rows]` (host) · `[data-list-row]` (`data-identifier`) |
| Row parts | `[data-list-identifier]` · `[data-list-title]` (+ optional `[data-list-stall]` → `[data-list-stall-label]`, TP-0823) · `[data-list-status]` → `[data-list-status-label]` · `[data-list-assignee]` (role handle) · `[data-list-priority]` → `[data-list-priority-label]` · `[data-list-revision]` |
| Template | `template[data-list-row-template]` |

**TP-0094 — the list is a server-paged reading of its own.** Rows are projected
from the cards `GET /api/v1/tasks` returns for the current filters, paged with
`limit=200&offset=N`; the board is a separate **working set** (TP-0092: every
active card plus the newest done/canceled, capped at 500). The two surfaces
therefore no longer share one order or one set: the board is active-first, the
list is the complete weight-order pagination. They still share the filter
vocabulary and the row parts, but a card older than the board's working set is
reachable only in the list. `[data-list-more]` is resident and hidden once the
cursor reaches the server's total; the list's empty state is `total === 0`, not
the length of the page in hand.

**R11 ② — this is where a roster name lands.** A press on `[data-agent-assignee]` (B03)
switches to this view and writes `{"in_progress","in_review"}` into the status filter, so the
rows that appear are the projection of the cards those filters leave — which is the same
projection as ever, only reached by a second route. Nothing here changes: `renderList()` is
still the only writer of `[data-list-rows]`, and the rows still carry `[data-list-status]`
with the card's own status. The `loading` → `data` timeline (B13) is unchanged and still runs
on entry; the filter pass that follows lands the rows in the same tick.

**R8 — the header names every column, and shares the row's template.** The header
(`.td-list-head`) is a **6-track grid** carrying the same column template, gap and
inline padding as `.td-list-row` — one shared declaration, so the header cannot drift
from the rows it labels. The six columns, in track order, are:

| # | Column | Header hook | Row cell | Track | ≤759px |
|---|---|---|---|---|---|
| 1 | ID | `list.columns.identifier` | `[data-list-identifier]` | `74px` | visible |
| 2 | Title | `list.columns.title` | `[data-list-title]` | `minmax(0, 1fr)` | visible |
| 3 | Status | `list.columns.status` | `[data-list-status]` | `108px` | hidden |
| 4 | Assignee | `list.columns.assignee` | `[data-list-assignee]` | `132px` | hidden |
| 5 | Priority | `list.columns.priority` | `[data-list-priority]` | `96px` | hidden |
| 6 | Revision | `list.columns.revision` | `[data-list-revision]` | `72px` | visible |

The middle three carry `td-hide-sm` **on both sides** — the same class, the same
`@media (max-width: 759px)` rule, which narrows header and row together to
`64px minmax(0, 1fr) 84px`. The loading header (B13) is **not** a column row: it keeps
its single caption span, which spans the whole template (`grid-column: 1 / -1`) so it
cannot be squeezed into the 74px first track.

The row's `[data-list-identifier]` carries the R8 cap too: display = ten characters
plus an ellipsis, `title` = the full id, and the row root's `data-identifier` = the
full id.

**R12 leaves this row path alone** — the same sentence B07 carries: `renderList()` is
unchanged, the row's identifier keeps the cap, and `[data-list-identifier]` must never
carry `.td-id-full`. Only B09's head identifier opts out.

**R9 — the list is in one of two states, and says which.** `data-list-state` on the root is
the single source of truth: `loading` shows B13's skeleton and an empty `[data-list-rows]`,
`data` shows the rows and hides the skeleton. The two are never on screen together, and the
rule is written on the attribute rather than swapped per element, so it holds for the markup
as shipped as well as after the interaction layer has run. `data` is the resting state in
the document (the skeleton ships `hidden`), and opening the view is a fetch: the skeleton
holds the row heights first, the rows replace it when the data lands. See **B13**.

## B13 note — the loading header

`[data-skeleton] .td-list-head` is a `.td-list-head` (so it is a 6-track grid under
R8's shared rule) with exactly **one** child, and that child spans all tracks. A header
with one cell is a caption, not a column row; anything that adds labels there breaks
the distinction.

## B09 · Task detail drawer

| | |
|---|---|
| Root | `aside[data-detail-drawer][data-state="closed\|open\|closing"]` (`role="dialog"`, `aria-modal="true"`) |
| Scrim | `[data-detail-overlay][data-state]` |
| Head | `[data-detail-identifier]` (**R12**: the whole id, carrying `.td-id-full`) · `[data-detail-title]` · `[data-detail-status-chip]` → `[data-detail-status-chip-label]` · **live** `[data-detail-live]` (the card's `live_session`, ahead of every other badge) → `[data-detail-live-dot]` + `[data-detail-live-label]` (`Live`) · **stall** `[data-detail-stall-badge]` (the loop's `task.stall`, present only while a stall is active) → `[data-detail-stall-badge-label]` · **stall action banner** `[data-detail-stall]` (TP-0823, promoted below `[data-detail-title]` and above `[data-detail-tabs]` so it stays visible on every tab) → `[data-detail-stall-reason]`, `[data-detail-stall-kind]`, `[data-detail-stall-duration]`, `[data-detail-stall-count]`, `[data-detail-stall-code]`, `[data-detail-stall-next]`, `[data-detail-stall-project-dir]`, `[data-detail-stall-paths]`, `[data-detail-stall-command-row]` → `[data-detail-stall-command]` + `[data-detail-stall-copy]` · **kind** `[data-detail-kind]` (`data-kind="task\|epic\|review\|evolution"`, TP-0234; every kind draws its word, `task` included) → `[data-detail-kind-label]` · `[data-detail-close]`. Since TP-0075 the tab strip also lives here, directly under the title (see the supplement below) |
| Save state (R10) | `[data-detail-save][data-save-state="idle \| saving \| saved \| error"]` (attribute carrier, `hidden`, no copy of its own) · `[data-detail-save-error][role="alert"]` (its only visible half) |
| Properties | `[data-detail-props]` → status `[data-detail-status]` / `[data-detail-status-label]` · priority `[data-detail-priority]` / `[data-detail-priority-label]` · assignee `[data-detail-assignee]` / `[data-detail-assignee-avatar]` / `[data-detail-assignee-label]` (**an input while the card is `backlog`/`todo`, else a disabled box**, see B22 and the round-2 supplement) / `[data-detail-assignee-platform]` (platform badge, hidden for the human owner) · **reporter** `[data-detail-reporter]` / `[data-detail-reporter-avatar]` / `[data-detail-reporter-label]` (**read-only name + avatar since TP-0075 round 2** — see the supplement) · **created** `[data-detail-created]` (**read-only since TP-0407**: `task.created_at` rendered as the reader's local `YYYY-MM-DD HH:mm`, the raw ISO kept in `<time datetime>`; the whole row is absent when the stamp is missing or unreadable) · project `[data-detail-project]` / `[data-detail-project-label]` · **acceptance** `[data-detail-acceptance-mode]` (`data-acceptance-mode="off\|auto\|human"`, read-only — 0038: the card's acceptance mode, set at creation and changed only through the audited `--acceptance-mode` override) · **labels** `[data-detail-labels]` (editable label combo — see B25). The internal id (`[data-detail-id]` / `[data-detail-id-copy]`) and `[data-detail-version]` rows were **removed** by TP-0075; the head's human identifier is the identity |
| Tabs | `[data-detail-tabs][role="tablist"]` → `[data-detail-tab]` ×7 (`details` · `relations` · `activity` · `reports` · `acceptance` · `leftovers` · `sessions`) → `[data-detail-panel]` ×7. **Since TP-0075 the strip sits inside `.td-drawer-head`, directly under `[data-detail-title]`** (`design/BLOCKS.md` §B09 supplement). Details holds Properties / Description / Attachments; **Relations (implementation-only, see the supplement) holds Reviews / Reviewed by / Parent / Children / Depends on / Blocks / Related**; Activity holds Comments + Activity; Sessions holds the Agent-session trail; Reports / Acceptance / Leftovers read `task_reports`. `sessions` is hidden when the card has no session rows; the other six are always present |
| Body | `[data-detail-description]` (rendered GFM) · `[data-detail-relations]` → seven `[data-rel-group]` containers (`review-of` · `reviewed-by` · `parent` · `children` · `depends` · `blocks` · `related`; TP-0075, the review's audited card TP-0339, the cards reviewing it TP-0390, the downstream list TP-0388), each card row carrying `-value` (identifier) / `-title`; the Children group of an **evolution** additionally wraps its rows in `[data-detail-child-round][data-round]` with `[data-detail-child-round-label]` (current increment first, earlier rounds newest-first); the Related group keeps `[data-relation-link]` · `[data-detail-agent-session]` → `[data-detail-agent-session-body]` → `[data-agent-session]` (**inside the Sessions panel**) · `[data-detail-attachments]` · `[data-detail-comments]` · `[data-comment-form]` → `[data-comment-input]`, `[data-comment-submit]` · `[data-detail-activity]` · **evolution** `[data-detail-evolution]` → `[data-detail-evolution-body]` (TP-0234; hidden for every card without an evolution slot; the earlier increments live in Relations, see the deviation below) · **subtask progress** `[data-detail-progress]` → `[data-progress-text]` + `[data-progress-meter]` (a non-evolution card with direct children) |
| Source | `template[data-detail-for="TD-…"]` holds one `[data-slot="description \| relations \| agent-session \| attachments \| comments \| activity \| evolution"]` per card, wrapped by `[data-detail-templates]` |

**TP-0234 — the evolution brief is a Details section, not a seventh tab.** An
evolution card's drawer adds one `[data-detail-evolution]` section after Properties
and before Description: the frozen **Goal** and **Progress** (`[data-evo-criteria-met]` /
`[data-evo-round]` / `[data-evo-meter]`). The frozen criteria are the card's item list
and live once, in the Acceptance tab (`[data-evo-criterion]` rows with
`data-evo-status="met|partial|not_met|pending"`, the evaluation word and
`[data-evo-round-note]`). The checkpoint cadence, the current increment, the safety cap
and the freeze attribution are **not** in the drawer (ruling of 2026-11-21): the card
face states the first three in one line, and the round line carries `max_rounds` as
its denominator, so the four facts repeated what the face already said. `data-evo-slice`
and `data-evo-increment` survive as attribute carriers on the card's
`[data-evo-summary]`; `[data-evo-max]` and `[data-evo-frozen]` are gone.
**The earlier increments are not a section here.** They are subtask cards like the
current increment, so they render in the Relations tab's Children group, grouped by
the round that planned them (`[data-detail-child-round]`, current first, earlier
rounds newest-first) and drawn with the one identifier/title/stage row every child
uses. This retires the prototype's `<details class="td-evo-history">` /
`[data-evo-history]` block — a **written deviation from the prototype**: history is
found through `meta.evolution_of` + `meta.plan_round` (a replan detaches the parent
edge, never the card), and a card list belongs with the card's other relations. The
brief is card data, so it rides the card's
own `[data-slot="evolution"]` and the section hides whole when the slot is absent — an
empty section would be a lie about an ordinary task. The head chip states non-task kinds
(`epic`, `review`, `evolution`) and hides for `task`. A container (`evolution`, `epic`) is
never claimable, so its Assignee label **and** value both carry
`[data-detail-assignee-row]` and leave together; the property grid is a flat two-column
grid and a half-row would strand its label.

**TP-0352 — the criteria ledger states the round's review verdict.** The
`[data-evo-criteria-met]` line, the `[data-evo-criterion]` rows and the meter read the
**current delivery round's review report** when the evolution has one: the review card
whose `review_round` is the evolution's `delivery_round`, and that card's latest report.
ADR 0027 §6.1 makes an APPROVE answer every frozen criterion `met`, so this is the
verdict that closed the card; the producer's delivery report is a self-assessment and
may disagree on the same frozen baseline (TP-0331: 0/6 delivered, 6/6 approved — a
`done` card must not read "0 of 6 criteria met"). With no review card or no review
report, the ledger falls back to the card's latest delivery report; an absent delivery
report is never stated as a self-assessment of 0. When both reports exist and their
answered counts differ, the line states both numbers — `Delivery 0 / 6 · Review 6 / 6`
(en `evo.criteriaSplit`; zh `交付自评 0 / 6 · 评审 6 / 6`) — and carries the source and
each half on the same hook: `data-evo-criteria-source="review|delivery"`,
`data-evo-delivery-met`, `data-evo-review-met` (the two counts present only while the
disagreement is stated). The rows carry the round the review answered (the evolution's
`delivery_round`), not the review card's own round. The split copy is
implementation-only (`web/src/i18n/extra.mjs`); the prototype's catalogue is untouched.

**B09 — a card with subtasks states its Progress.** Between the evolution section
and Description, any card that is not the evolution container and has **direct**
children draws `[data-detail-progress]`: the `done / total` line
(`[data-progress-text]`, the implementation-only `card.subtasks` copy the board card
uses) above `[data-progress-meter]`, a `<progress>` sharing the evolution meter's
declarations (`value = done`, `max = total`) in the Evolution block's own layout. An
epic is the common case; a plain parent task states it the same way, because the
section renders on its data, never on the card's kind. Direct children only — a child
that is a parent rolls its own meter, so a grandchild is never counted twice, and the
Relations Children group (the whole descendant tree) is a different reading on
purpose. A childless card draws no section, and the evolution container keeps its
round/criteria block rather than a second progress statement.

**Implementation width.** The shipped drawer opens at **580px** — a deliberate
product override of the prototype's 520px `--shell-drawer` (the first override
was 780px; TP-0075 narrowed it). The `100vw` ceiling keeps a narrow viewport
full-width exactly as before; every other box in this block follows the
prototype.

**The live marker repeats B07's badge ahead of every other badge.** 〔原型措辞未含〕
`[data-detail-live]` is the board card's own `Live` badge in its second seat:
the reader who opens a card with a running conversation reads the same fact in
the head before any other badge, so a card that is being worked on says so
first. It is gated on the same **derived**
`live_session` field, wears the same `.td-card-live` classes (dot + word, the
dot rippling), and is patched into an open drawer by the same
`session_registered` / `session_closed` card refresh that moves the board's
badge — so the two seats can never disagree. When no conversation runs, the
badge is absent from the document rather than hidden.

**The stall marker says why a card is not moving.** 〔原型措辞未含〕 TP-0392 adds
two seats to the same derived field, `task.stall` — the loop's watchdog record,
`null` while the card is making progress. The head carries a short
`[data-detail-stall-badge]` → `[data-detail-stall-badge-label]` beside the live
marker, and the Details panel carries the full
`[data-detail-stall]` notice: the translated reason
(`[data-detail-stall-reason]`), the paths the record names
(`[data-detail-stall-paths]`, one `<code>` per entry, verbatim) and the loop's
own next-step sentence (`[data-detail-stall-next]`). Both seats render on the
same field, so a card that recovers loses them on the next read; nothing here
is a stored status or a second status source. The reason vocabulary is closed
(`foundation/stall-watch.mjs`): `landing_hold`, `review_unapplied`,
`awaiting_question`, one `blocked_<literal>` per board blocked class, and
`unknown_stall`. The record is not a prototype surface — the prototype has no
loop — so its copy is implementation-only (`web/src/i18n/extra.mjs`); the
placement follows the live marker's precedent (an attribute-level addition to
the existing head and Details panel, never a new panel or a new node family).

**Implementation supplement — TP-0075's drawer round.** 〔原型未含以下改动；
均为记录在案的产品决定，原型不回改〕 Six changes, all measured in
`web/scripts/dom-smoke.mjs` and pinned by `test/web/blocks.contract.mjs` §B09:

1. **Kind badge.** `[data-detail-kind]` sits on the identifier/status row and
   reads the card's stored `kind`: an `epic` reads **Epic**, an ordinary card
   reads **Task**, and since ADR 0014 a review card (`kind='review'`, whose
   `review_of` marker stays its identity) reads **Review**. The word is a
   catalogue seat (`kind.task` / `kind.epic` / `kind.review`, zh `任务` /
   `epic` / `审核` — GLOSSARY keeps `epic` in English and names a review card
   审核卡), never colour-only. The chip is visible for every kind, `task`
   included: the head is where a reader confirms what they opened, and omitting
   the default word makes an ordinary card read as if its kind were unknown.
   This reverses TP-0234's hidden-task rule; the prototype baseline keeps it
   hidden and is not rewritten.
2. **Relations is seven groups across four semantic categories.** `[data-detail-relations]`
   orders its groups by category (`[data-rel-category]`, separated by a hairline
   between adjacent rendered categories):
   - **Hierarchy (`hierarchy`)**: `[data-rel-group="review-of"]` (a review card's
     audited card, TP-0339), `[data-rel-group="parent"]` (the card's parent,
     rendered in the shared `td-dv-card-row` shape with `[data-detail-parent-row]` /
     `-value` / `-title` / `-status` → `-status-label`), and
     `[data-rel-group="children"]` (the card's recursive descendant tree served by
     `GET /api/v1/tasks/:ref/relations` → `descendants`, rendered whenever non-empty).
   - **Dependencies (`dependencies`)**: `[data-rel-group="depends"]` (prerequisites,
     always rendered because it owns the add box) and `[data-rel-group="blocks"]`
     (后置 / Blocks, the cards this card holds up, TP-0388).
   - **Review (`review`)**: `[data-rel-group="reviewed-by"]` (`relations.reviewedBy`
     — `Reviewed by` / 「审核卡」, TP-0390, read from `reviewRoundsFor` and sorted
     newest round first in Relations while Acceptance keeps round ascending;
     read-only, the loop owns a review card's lifecycle).
   - **Related (`related`)**: `[data-rel-group="related"]` (loose links sorted by
     natural identifier).
   Multi-item groups (`children`, `depends` when non-empty, `blocks`, `reviewed-by`,
   `related`) show a quiet tabular count (`[data-rel-group-count]`) beside
   `.td-rel-group-title`. Within `children` (and each evolution round), `depends`
   and `blocks`, rows sort by action priority (`blocked` → `awaiting` →
   `in_review` → `in_progress` → `todo` → `backlog` → `done` → `canceled`,
   unknown last) with natural identifier tie-breaking. Each card row is one
   `td-dv-item` in a `td-dv-list`, wearing the shared `td-dv-card-row` (identifier,
   title, and stage chip pinned to the inline end with `ms-auto`).
3. **Depends is add-only.** The multi-chip control became a row list
   `[data-detail-depends-list]` → `[data-detail-depends-row]` / `-value` /
   `-title` / `-status` → `[data-detail-depends-status-label]` plus one add
   box; the row's ✕ keeps `[data-detail-depends-remove]` and the box keeps
   `[data-detail-depends-input]` / `-menu` / `-option` / `-value`. A read-only
   card disables both. The list container renders unconditionally (the
   contract's count runs while the drawer is closed); only the rows are data.
   Like a child row, a prerequisite row is one `td-dv-item` in the list and
   wears the shared `td-dv-card-row`: the `+` rule draws the hairline between
   two cards, the prerequisite's stage sits in the head's own chip pinned to
   the row's inline end (`ms-auto`), and the ✕ is the one trailing action after
   it. The stage is read from the board roster — a prerequisite the loaded page
   does not hold keeps its identifier and renders no chip.
4. **No internal id / version.** The `[data-detail-id]` / `[data-detail-id-copy]`
   and `[data-detail-version]` property rows are withdrawn. `prop.id`,
   `prop.version` and `toast.copied` stay in the catalogue (byte-locked to the
   prototype) with no consumer.
5. **Width 580px** (above).
6. **Tabs in the head.** The strip moved from the scrolling body into
   `.td-drawer-head`, directly under `[data-detail-title]`, so it stays visible
   while the body scrolls. The real head adds `.td-drawer-head-tabs`
   (`padding-bottom: 0`, the head's own border is the divider); the loading
   skeleton head mirrors the seven pills, so the card's arrival does not move
   them. The strip no longer draws its own hairline or margin.
7. **Relations is its own tab.** The groups (Reviews (TP-0339) / Reviewed by
   (TP-0390) / Parent /
   Children / Depends on / Blocks (TP-0388) / Related) moved out of Details into
   `[data-detail-panel="relations"]`, directly after Details — the order is
   `details` · `relations` · `activity` · `reports` · `acceptance` ·
   `leftovers` · `sessions`. The groups are structural reads across the card
   tree, so they get a landing of their own instead of a scroll past the
   description; the panel keeps the section title and every group hook
   unchanged (`[data-detail-relations]`, `[data-rel-group]`, the row hooks).
   This is an implementation decision: the prototype's drawer keeps the groups
   inside Details and is not back-ported.

New implementation-only copy: `kind.task`, `kind.epic`, `drawer.children`,
`drawer.childrenEmpty`, `relations.depends`, `drawer.tab.relations`,
`relations.blocksGroup` (TP-0388 — the catalogue's `relations.blocks` is the
prototype's own byte-locked label, so the shipped group's word is a key of its
own), `relations.reviewedBy` (TP-0390 — the reverse of the catalogue's
`relations.reviews`, with GLOSSARY's 审核卡 as its zh word)
(`web/src/i18n/extra.mjs`, en/zh parity checked by
`test/web/i18n.parity.test.mjs`). The descendant walk's own
contract is the server's (`test/core/storage/repositories/repositories.test.mjs`,
`test/server/routes.test.mjs`), not the prototype's.

**Implementation supplement — TP-0075 round 2's people rows.** 〔Terry 2026-11-04
的两条产品裁定；原型仍是可编辑的行，原型不回改〕

1. **The assignee settles when work starts.** The drawer edits it only while the
   card's status is `backlog` or `todo`; past that the same combo's input carries
   `disabled`, still showing the name, and cannot open its menu or write. The predicate is one pure function,
   `web/src/lib/detail-edit.js#assigneeEditable`; the template's `disabled` and
   the commit guard read it, so they cannot disagree. `awaiting` is an overlay on
   an in-flight card, so it is read-only too.
2. **The reporter is read-only.** It is decided at creation, so the drawer shows
   `[data-detail-reporter-avatar]` + `[data-detail-reporter-label]` and nothing
   else: no `[data-reporter-input]`, no menu, and no
   `data-detail-save-field`. The create dialog keeps the editable control (B22).
   The implementation's save surface is therefore **seven** fields, not the
   prototype's eight.

**Implementation supplement — the Acceptance tab can act (M6).** 〔原型只读；这是
记录在案的扩展，不是原型被回改〕 The prototype's Acceptance panel is a read-only
list of verdicts; in the shipped board the card's own `acceptance_mode` is what
assigns the closing act to a person, so the tab is where that act belongs. A card
whose `acceptance_mode` is `human` and whose client twin of the board's gate
(`isAcceptanceWaiting(task, tasks)`, `web/src/lib/waiting-queue.js`) says the
decision is still owed leads with the **latest delivery's summary** —
`[data-detail-acceptance-summary]` → `[data-detail-acceptance-round]` ·
`[data-detail-acceptance-author]` · `[data-detail-acceptance-conclusion]` — above
the criteria list, then offers `[data-detail-acceptance-actions]` →
`[data-detail-accept]` (`in_review → done`) and `[data-detail-send-back]`. Send
back opens `[data-detail-send-back-panel]` → `[data-detail-send-back-note]`,
`[data-detail-send-back-confirm]`, `[data-detail-send-back-cancel]`; the note is
required and is written **before** the `in_review → in_progress` move, which
starts a new delivery round. The generic status menu keeps its seven rows and
remains the other way to make both moves; its non-target rows are disabled by
the human-facing subset (see B05's supplement). The server gate stays the
authority, and its refusal renders through the ordinary
`[data-detail-save-error]` + toast path.
Every hook here is pinned by `test/web/blocks.contract.mjs` §B09 in `states`
(they exist only on a waiting card), and both legs — accept and send back — are
driven in `web/scripts/dom-smoke.mjs` (run by `test/web/blocks.dom.test.mjs`).

**Implementation supplement — the review rounds (ADR 0014).** 〔原型无 review 卡；
这是记录在案的扩展〕 The Acceptance tab also lists the review cards that audited
the open card, oldest round first: `[data-detail-review-rounds]` → per row
`[data-review-round]` (the round number), `[data-review-round-label]` (the round
copy, or the identifier when the wire carries no round), `[data-review-identifier]`,
`[data-review-title]` (the review card's title, one line, ellipsised with the full
value on the element's `title`) and `[data-review-status-chip]` — the **same** status
chip as the drawer head and the list row (`badge badge-sm td-chip td-chip-status`,
18px pill, 6px dot, `data-status` reading the shared colour map), whose word stays on
`[data-review-status-text]`. The criteria rows keep their own
`[data-detail-acceptance-list]` seat, so the round rows cannot be mistaken for
verdict rows by a test that counts them. It is read-only: the review card is the loop's
record of the round. The projection is
`web/src/lib/review.js#reviewRoundsFor`, derived from the whole `board.tasks`
reading — the marker (`review_of_id`), with the documented legacy `review_of`
identifier fallback — so the panel needs no second request and follows the live
stream. The hooks are pinned in §B09 `states`: the block exists only for a card
that has reviews.

**Implementation supplement — the panel opens before its card is read.** Opening a card
clears the detail and flips the drawer to `open` in one act, so the panel now slides in at
once with a skeleton head and body (`[data-detail-skeleton]`, daisyUI `skeleton` bars in
the drawer's own `.td-drawer-head` / `.td-drawer-body` shells) and the real branch replaces
it when the fan-out lands. The close button stays live throughout, the root carries
`aria-busy`, and the loading head keeps the `td-detail-title` seat so the dialog is named.
Skeleton, drawer state and the `detail === null` window are one fact; no timer is involved.

**Implementation supplement — the landing intent (TP-0037).** A caller that knows more than
the card's status may state a one-shot landing: the tab and, for the two families that carry an
entry, the record to focus. It rides `board.detailIntent` (`{ ref, tab, focus }`) through
`openDetail`, is consumed exactly once by the drawer's card watcher, and is withdrawn by any
plain open or close. The entry hooks are `[data-detail-comment-id]` (a comment row) and
`[data-dv-report-id]` (a report row, which also carries `data-dv-round`); the entry that holds
DOM focus carries `[data-detail-focus]`, and that attribute **is** the ring — outline
`2px solid var(--brand-accent)`, halo `var(--brand-focus-ring)`, the comment row borrowing
`--radius-selector` while the report card keeps its own `--radius-field`. The attribute clears
on blur, because a programmatic focus after a pointer press does not reliably match
`:focus-visible`. Focus settles on the drawer's 200 ms visibility beat: the named entry when
the loaded history holds it, otherwise the panel (the old seat) plus one `detail.focusMiss`
info toast. Nothing is written to the URL (fidelity-r16 C13). Implementation-only — the
prototype does not carry this mechanism.

**R14 — the relations area names its kinds.** `[data-detail-relations]` groups its
rows by kind, each group led by that kind's own name. R14's three kinds were
`parent` | `blocks` | `related`; **TP-0075** renders the same facts as explicit groups,
and **TP-0339** adds the review's audited card as a fifth:
`review-of` (`relations.reviews` — `Reviews` / `审核对象`),
`reviewed-by` (`relations.reviewedBy` — `Reviewed by` / `审核卡`, TP-0390, the
review target's reverse — the review cards auditing this card, read from the
Acceptance tab's own projection),
`parent` (`relations.parent` — `Parent` / `父任务`), `children` (the card's
recursive descendants, whatever its kind, `drawer.children` — `Children` /
`子任务`; an evolution's list adds one dimension — the round that planned each
card, current increment first, earlier increments newest-first, each round led by
`Round N · X cards`), `depends`
(the card's `blocked_by` edges, `relations.depends` — `Depends on` /
`前置依赖`) and `related` (`relations.related` — `Related` / `关联`). They are
the same edges B07's counters carry
(`data-relations-parent` | `data-relations-blocks` | `data-relations-related`), so
a card and the drawer it opens spell a kind identically; an area holding no
relation at all reads `relations.none` (`No relations` / `暂无关联`) — a review
card whose only row is its audited card is not empty, and (TP-0390) a card whose
only rows are the review cards auditing it is not empty either.
实测：`index.html` 里 `relations.parent` 有 4 座、`relations.blocks`
6 座，`relations.related` **0 座** —— 三处 `Related`（`[data-slot="relations"]` ×3：4793 /
4885 / 5253）仍是内联、无 `data-i18n` 的旧标记，本节先把第三个名字定在目录里，座位留给
后续实现卡。

**R12 — the head identifier is the whole id, uncapped.** `[data-detail-identifier]` shows
the card's **complete** identifier, verbatim: no character slice (the render path writes the
card's own `data-identifier`; `identifierText()` is **not** called for this element) and no
width limit — the span carries **`.td-id-full`** alongside `.td-id`, and that variant rule
lifts the cap (`max-width: none; overflow: visible; text-overflow: clip`) while `.td-id`
keeps the single line. `title` stays the full id. This is the **one** identifier render point
that is not capped: **B07**'s cards and **B08**'s rows keep R8's ten characters plus an
ellipsis, and neither may carry `.td-id-full`.

**R8's other half still stands — identity never lives in the text.** The drawer root carries
the full id on `data-identifier` (`aside[data-detail-drawer][data-identifier]`), and anything
that resolves the drawer's task must read that attribute rather than the span's `textContent`.
The rule does not lapse now that the text happens to be complete: the text is a display value,
the attribute is the identity. `[data-detail-id]` (the internal `td_…` id) was untouched by
R12; **TP-0075 withdrew that property row** (see the supplement above), which removes a
render point, not the identity rule.

**R10 ② — the editable rows save as they change.** The drawer's Properties grid held the
three fields Terry reported: assignee (B22), reporter (B22) and labels (B25). Each row root
carried `data-detail-save-field`, and each committed on the gesture it already had — focus
leaving a single-valued field whose value moved, a roster row accepted, a label chip added or
dropped — into **one** state region. **TP-0075 round 2 takes the reporter off this surface**
(it is read-only in the drawer) and closes the assignee's window past `todo`; the labels row
is unchanged.

| | |
|---|---|
| State | `[data-detail-save]` · `data-save-state` ∈ `idle` \| `saving` \| `saved` \| `error` (`idle` at rest) |
| Feedback | `[data-detail-save-error]` — `role="alert"`, `hidden` in every state but `error` |
| Fields | `[data-detail-assignee][data-detail-save-field="assignee"]` (editable only in `backlog`/`todo`) · `[data-detail-labels][data-detail-save-field="labels"]`. The reporter row carries **no** save-field (round-2 supplement above) |
| Commit points | `[data-detail-assignee-label]` / `[data-assignee-option]` / `[data-detail-label-option]` … — the controls' **existing** hooks, unchanged |
| Failure | a single-valued field empty after trimming (the prototype's one deterministic failure; there is no backend) |

Three properties worth naming: **typing is not a commit** (a field whose value did not move
when focus left it is left alone — opening, reading and closing a card is not a write);
**one settle sequence serves all three** (a commit arriving mid-sequence folds into it), and
**opening a card resets it** (the baseline is that card's value at open, and the state returns
to `idle`, so a drawer never wears the previous card's verdict). `setDetailSaveState()` is the
single writer of both the attribute and the alert's `hidden`, so the two cannot disagree.
Contract: `design/fidelity-r10.md` §2.2.

The prototype's alert copy is **inlined**, with no `data-i18n` hook — `test/web/i18n.catalogue.mjs`
mirrors the prototype's `MESSAGES` byte for byte; see `design/fidelity-r10.md` §7. The
**implementation** carries the copy on its own seat, `data-i18n="detail.saveError"`
(`web/src/i18n/extra.mjs:detail.saveError`); the prototype's A12 is unchanged.

**Implementation-side test hooks (not prototype contracts).** 〔原型无此钩子；由
`test/web/blocks.contract.mjs` §B09 背书；实现保留〕 Two hook families are pinned by
`test/web/blocks.contract.mjs` §B09 — all six sit in the block's `required` list, and three carry a
driven `count … min: 1` rule under `when: "drawer open"` (`[data-attachment-row]` and
`[data-activity-row]` / `[data-activity-ts]`, scoped `within: "[data-detail-attachments]"` /
`within: "[data-detail-activity]"`) — but they are **not** part of the prototype's own drawer
markup: `[data-attachment-row]` / `[data-attachment-name]` / `[data-attachment-size]` (the
attachment rows) and `[data-activity-row]` / `[data-activity-actor]` / `[data-activity-ts]` (the
drawer's activity rows). 实测：原型 18 个 `template[data-detail-for]` 的 `[data-slot="attachments"]`
/ `[data-slot="activity"]` 内，六枚属性钩子计数**全为 0**；抽屉打开态（TD-125，3 附件）实读
`[data-detail-drawer] [data-attachment-row|name|size]` = 0、
`[data-detail-drawer] [data-activity-row|actor|ts]` = 0。原型这两个分区一律用 **class**：
`.td-file` / `.td-file-name` / `.td-file-size`（19 行）与 `.td-activity` / `.td-activity-ts`
（72 行）。The implementation keeps them; the prototype is **not** to be retro-fitted with them
(a contract is not rewritten from an implementation). Recorded here only so the two surfaces' hook
inventories can be compared.

**The drawer's attachment preview dialog (implementation-only).** 〔原型无此交互；由
`test/web/blocks.contract.mjs` 的 `AUXILIARY_HOOKS` 与 `design/contracts/attachment-preview.md`
背书〕 A row whose stored `content_type` is one of the four preview families carries an **eye**
button in its action cluster, before download (`[data-attachment-open]`, with
`aria-haspopup="dialog"`; the filename itself stays a plain `<span>`), and it opens a
**full-screen** `[data-attachment-preview]` dialog — teleported to `<body>`, because the drawer's
`transform` would otherwise become the containing block of a `position: fixed` child. The dialog
carries `data-attachment-preview-kind`, a `[data-attachment-preview-close]` button, and, while it
has no bytes to draw, one of `[data-attachment-preview-loading]` / `[data-attachment-preview-error]`.
The prototype has no preview arithmetic (its rows carry only download/remove), so these five hooks
are registered here as implementation-only and the prototype is **not** retro-fitted. The
deviation is the contract's, not an oversight — see `design/contracts/attachment-preview.md`.〕

⚠️ `[data-activity-row]` / `[data-activity-actor]` are **also** B26's feed hooks (see **B26.2**),
where the stamp is `[data-activity-at]` — 实测全文档 `[data-activity-row]` / `[data-activity-actor]`
/ `[data-activity-at]` 各 17 命中且**全部**落在 `[data-activity-feed]` 内（抽屉内 0）。抽屉族与 B26
**只在 `[data-activity-row]` / `[data-activity-actor]` 这两枚属性上同名**；抽屉族的
`[data-activity-ts]` 与 B26 的 `[data-activity-at]` 不同名，不冲突。

## B10 · Create surface — one description, one project

`dialog[data-create-task]` → `.td-modal-box.td-intake-box` → `form[data-create-task-form]`.

| Field | Hook |
|---|---|
| The description | `[data-create-task-text]` — a `.td-textarea`, 8rem floor, labelled "Describe the work" |
| Three examples | `[data-create-task-example]` × 3 (`data-example-kind="simple|medium|complex"`) — a press **fills** the box |
| The project | `[data-create-task-project]` — the request's project; the default is the working one |
| Hint | `[data-create-task-hint]` — says the supervisor hands this to the director, which files the cards |
| Submit | `[data-create-task-submit]` — disabled until the box holds text and a project is chosen |

> **R18 — the routing left this surface.** The dialog used to carry the eight routing fields
> (priority, assignee, project, status, reporter, labels, parent, depends-on) plus the
> acceptance mode. The create surface now submits an **intake request**; the director lane
> decides the cards' fields. Priority, status, assignee, labels, description and prerequisites
> stay editable in the **drawer** (B09/B22/B23/B25), so a human can still correct a card once
> it exists. The retired relation fields are B24.

> **R20 — the kind switch and the evolution panel are withdrawn.** TP-0234 had added
> `[data-create-kind-option]` × 2 and a structured evolution panel (goal, criterion rows,
> checkpoint cadence, safety cap) that created a pre-frozen card. The kind, like every other
> routing fact, is the director's: a description that names an outcome reached over several
> deliveries is filed by the intake lane as a `backlog` evolution draft, with the criteria
> taken **verbatim** from the person's words and the derived ones proposed for confirmation
> (`skills/meerkat-director/references/intake.md`). The person confirms the freeze outside
> this dialog; the create surface asks for one description and one project, and nothing else.

**The panel is narrower than the old form.** `.td-modal-box.td-intake-box` is
`min(640px, calc(100vw − 32px))`; the scrim keeps a 16px gutter per side. The two classes are
deliberate: `.td-modal-box` also sets a width (and its ≤760 branch another), so the composer's
rule names both to win on specificity. Both trees measure 640px at 1512 and at 760
(`R18`; `design/fidelity-r18.md`).

**An example is a sentence, not a label, and a ladder, not a chip cloud.** R19 makes
`.td-intake-examples` a column (`flex-direction: column`); each `.td-intake-examples .btn`
takes the whole row (`width: 100%`, `justify-content: flex-start`, `white-space: normal`,
`height: auto`), so the complex example wraps **inside its own row** instead of widening the
panel. The three rows read simple → medium → complex in document order
(`design/fidelity-r19.md`).

**The set teaches the routing vocabulary, without repeating the assignee.** The simple
example names the highest priority; the medium one names a dependency; the complex one names
the development → Turing-test handoff and the two roles it hands between. Those are the facts
the director has to decide when it files the cards. Only the complex example names who
handles the work; the other two show that a priority or a dependency carries on its own.

**The receipt is a toast.** The prototype's submit shows `toast.intakeAccepted` and clears the
dialog; the implementation posts `POST /api/v1/intake` and reads the request back when its
terminal event lands (`intake_consumed` / `intake_failed`). The dialog is always in the
document and toggled by `hidden`, so the single `[data-create-task]` holds at rest.

## B11 · Create-project modal

`dialog[data-create-project]` → `form[data-create-project-form]` →
`[data-create-project-name]` · `[data-create-project-prefix]` · `[data-modal-close]`.

> **0002 removes the project acceptance control.** A project carries no acceptance default;
> each card states its own `off | auto | human` mode at creation. The old
> `[data-create-project-review-policy]` hook is retired.
>
> **0031 retires the project reviewer override.** A project no longer names a reviewer;
> the review card's assignee selects the role. The `[data-create-project-reviewer]` hook is
> retired.

> **前缀绑定（口径 = `design/contracts/project-prefix-binding.md`）**：`[data-create-project-prefix]`
> 是**该项目卡号前缀**的 oracle——原型把它 `required` + `maxlength="4"`，提交时存入
> `PROJECT_PREFIX[name]`，`nextIdentifier()` 据此编号。服务端侧的唯一口径（`meta.prefix` 规范化后
> 存为项目前缀、铸号读它、缺省回退 `identifierPrefix(id)`）与机检断言清单见该契约。
> **M8（2026-10-28）**：创建面追加 1–4 `[A-Z0-9]` 的形状门（`PROJECT_PREFIX_MAX` / `isValidProjectPrefix`），M3/M4 收窄为读面口径；见契约 `Amendment 2026-10-28（M8）`。

## B12 · Empty states

`[data-empty]` with `data-empty-kind="column"` (one per column, revealed when the
column has no visible card) or `data-empty-kind="no-results"` (one per board,
revealed when a filter matches nothing).

**R10 ① — the two kinds are not states of the same thing.** `no-results` is the **empty
state of the board view**: it is a direct child of `[data-board-view]` (B05), revealed when
`[data-board-view]` reads `data-board-state="empty"`, which is exactly when no card survives
the filters. `column` says *that column is bare* and lives inside its `[data-column]` body;
there are seven of them and they are **never** counted in a board-level tally — a board-level
tally that counted both would count the same emptiness twice. The condition is now
`shown === 0`, which covers a genuinely empty project (`total === 0`) as well as a filter
that matches nothing; before R10 it was `total > 0 && shown === 0`, so a project with no
cards kept this block hidden and drew seven bare columns in its place.

**The large empty state carries the brand mark** (R3): the *large* variant is the class
`.td-empty-lg` on `[data-empty][data-empty-kind="no-results"]` — there is no `data-empty-lg`
attribute (the hook that names the state is the pair `[data-empty]` +
`data-empty-kind="no-results"`, and a class cannot be a contract selector; see
`test/web/blocks.contract.mjs` B12). The shipped markup is
`<div class="td-empty td-empty-lg" data-empty data-empty-kind="no-results" hidden>`. It opens
on a 28px Sentinel Watch mark, which replaced the
generic no-results glyph. Its two lead meerkats are `--color-td-ink-3` rather than
`--color-td-ink`, so on an empty board the on-duty sentinel is still the only lit element on
the surface.

**R17 — B12 is now the whole family's reference, not only the board's.** Terry's 2026-10-13
request (`T-20261013-184102-2`, 需求 E) was that the activity and waiting empty states read
the way the board's does. Every choice B12 already made is the choice the family now shares:
the brand mark first, the `.td-empty-lg` size, the block at the **top** of its container, and
the rule that a state offers only the buttons that do something in it. The states themselves
and their copy are B26.5 and B27.3's; the reading is this section's. See the R17 section at
the end of this file for the matrix and the reasons.

## B13 · Loading state

| | |
|---|---|
| Root | `[data-skeleton]` — a `.td-list-group` holding the caption row plus three shimmer rows |
| State | visible only while `[data-list]` reads `data-list-state="loading"`; `hidden` in the `data` state |
| Caption | `[data-i18n="list.loading"]` (`Loading tasks` / `正在加载任务`) over a one-cell `.td-list-head` |

**R9 ③ — the loading state and the data state are mutually exclusive.** `[data-list-rows]`
and `[data-skeleton]` are the two halves: exactly one of them is in the flow at any moment
(the rule is on `[data-list][data-list-state]`, so the states cannot share the screen even
if one of them is written to the DOM first). Before R9 they were both visible at once — the
skeleton was never taken down when `renderList()` filled the rows — which is the defect this
round's ③ named.

**Loading is a timeline here, not a still.** The prototype's list view enters `loading` when
the view is opened and settles to `data` a beat later, so both states are reachable from the
interface itself and a capture can catch either. A recapture of `06-list-view` must wait for
the settle (the probe in `design/fidelity-r9.md` §6 waits 900ms).

(The showcase in B18 has its own `[data-loading-state]` demo — a static, card-level copy
that is not this state and carries no `[data-skeleton]`.)

**Implementation supplement — the per-view skeletons.** The product asks every view to hold
a skeleton while **its own** data is being read, not only B13's list. They are resident
branches rather than new prototype pages, and the prototype is **not** retro-fitted with
them (it has no network; its B18 loading demo is where the card composition comes from):

| View | While the read is in flight | Carrier |
|---|---|---|
| Board (B05) | each of the seven columns keeps its header and shows the design's own `.td-skel-card` composition in its body; real cards, column counts and column empty states stand down | `[data-view-loading]` on `[data-board-view]`, skeletons under `[data-view-skeleton="board"]` |
| Activity (B26) | a day caption and six 30px row placeholders in the feed; day groups and both empty states stand down | `[data-view-skeleton="activity"]` |
| Waiting (B27) | four 30px row placeholders; the queue and its empty state stand down | `[data-view-skeleton="waiting"]` |
| Drawer (B09) | the panel slides in with a skeleton head and body, then the same shell renders the card | `[data-detail-skeleton]` |

`data-view-loading` is `true | false` and follows **a real read only** — a pure view switch
with nothing to fetch (board ↔ waiting on an already-read project) shows no skeleton. It is
not a third value of `data-board-state` or `data-list-state`: a loading board is still in
the `data` state, unread.

## B14 · Toast region

`div[data-toast-region]` (`role="status" aria-live="polite"`) plus
`template[data-toast-template]` → `[data-toast][data-toast-kind="info\|success\|danger"]`
→ `[data-toast-text]`. Auto-dismiss after 2.5s. The three kinds are also rendered
statically inside B18 (`data-state="static"`, never auto-dismissed).

## B15 · Legend

`div[data-legend]` → `[data-legend-status]` (7 status chips) ·
`[data-legend-priority]` (5 priority chips). Sits at the bottom of the sidebar so
every status and priority is visible in one screenshot.

## B16 · Agent session provenance

`[data-agent-session]` — one row per session inside `[data-detail-agent-session]`,
rendered from the card's session list (`GET /api/v1/tasks/:ref/sessions`), with
`[data-agent-platform]`, `[data-agent-platform-value]` (the card's **platform
id**, e.g. `claude` — `[data-agent-platform]` is the id's badge; the prototype's
static sample renders a CLI-style declaration there, a prototype-only expression
registered in `design/fidelity-r14.md` §8.3 `DF-4`) and `[data-agent-session-id]`.

The trail is ordered **running first, then `ts` descending**. Visibility is
**data-driven** (`sessions.length > 0`): the section and the Sessions tab are
hidden together when the card has no session rows. The assignee kind is not the
switch — a human-assigned card can carry real session rows, and the server
enforces no assignee/session relationship. Historical rows name their own
`owner_kind` in a plain badge; the `data-agent-platform` seat states the card's own
platform.

The prototype also carries `[data-agent-resume]` (the running row only; the hook
stays in the DOM, hidden, when no row is running). The shipped app no longer
renders it — Terry's ruling of 2026-11-08: the board cannot resume a session (the
agent runtime owns that), so the control was a toast with no transport. The hook
and its strings (`drawer.resume`, `toast.resume`) stay in the prototype as a
prototype-only demonstration.

### Session telemetry strip (TP-0415 · P0 design round)

Inside a session row, after `[data-agent-session-id]`, the telemetry strip is a
definition list `[data-session-telemetry]` with exactly four label/value rows. A
row that carries no telemetry values (an old row, or a manual/human row) hides the
whole strip — there is no empty four-row skeleton.

| Row | Label key | Value seat | Content |
|---|---|---|---|
| Model | `drawer.session.model` | `[data-session-model]` | the runtime-reported model, primary first; a set shows the primary plus `+N` with the full list on `title`; never the harness (`owner_kind`) |
| Tokens | `drawer.session.tokens` | `[data-session-tokens]` | the counters split (`drawer.session.tokensIn` / `.tokensOut` / `.tokensCached`); no scalar total, and no cost estimate (TP-0483 — collection and the wire keep `cost_usd`, the row does not show it) |
| Time | `drawer.session.duration` | `[data-session-duration]` | running: `active` · `since`; closed/failed: `active` · `last turn` · `last active` |
| Skills | `drawer.session.skills` | `[data-session-skills]` | one `[data-session-skill]` chip per skill, each naming its evidence in `[data-skill-sources]`; the role skill leads (`injected` / `opener`), every other chip carries its strongest source and its count; five chips show, the rest are `+N` |

The payload samples four states: `running` (durations settle on turn boundaries; the
live badge is unchanged), `closed`/`failed` (the last snapshot survives a failed
turn), `partial` (the present fields render, each missing one renders `—` with
`title` = `drawer.session.notReported`) and `no-telemetry` (the strip is absent). A
`0` is a real value and renders as `0`; an unknown is `—`. A failed skill call, a
prose mention and a path-only reference are never shown as a load; a partial read
counts as a read, and its `title` says so. The strip is read-only.

#### LLM routing provenance (`TP-0747` · P0 design round, ADR 0055)

When a session carries `requested_model` or `routing_rule_id`, the existing four-row
`dl[data-session-telemetry]` structure stays unchanged and `dd[data-session-model]`
appends a secondary mono badge `[data-session-routing][data-routing-rule-id]` (using
`drawer.session.routedVia`, e.g. `routed #2` / `命中规则 #2`) whose `title` names
`requested_model`, matched rule rank/id and `routing_reason`. Runtime-reported `model`
chips remain strictly distinct from routing request provenance. Held in B16's `manual`
contract until P3 (`TP-0750`) ships the Web implementation (`design/fidelity-llm-routing.md`).

Hooks declared by this round. TP-0416 · P1 moved the six the shipped strip
rendered then into B16's `required`: `[data-session-telemetry]`,
`[data-session-model]`, `[data-session-duration]`, `[data-session-skills]`,
`[data-session-skill]`, `[data-skill-sources]`. TP-0417 · P2 and TP-0418 · P3
together render the Tokens row, so `[data-session-tokens]` joined them: the
built bundle now carries all four rows and every declared seat is required.
(Until P2/P3 the hook stayed declared-only, because a required hook the built
bundle does not carry would red the gate for a row that deliberately did not
exist yet.)

## B17 · Error state

| | |
|---|---|
| Root | `[data-error-state]` (`role="alert"`), hidden by default |
| Parts | danger-coloured icon · `[data-i18n="error.title"]` · `[data-i18n="error.hint"]` · `[data-error-retry]` |
| Surface | `--color-td-danger-soft` background — the token the style guide reserves for error surfaces |
| Wiring | `Retry` re-runs the real render pass (`applyFilters`) and confirms with a success toast |

B17 is demonstrated inside the B18 gallery rather than on the board, because the board
only raises it when a load fails and this prototype performs no loads. It is therefore
hidden by default for the same reason the panel is, and it is reachable in one click
from the sidebar.

## B18 · States showcase

| | |
|---|---|
| Root | `[data-states-panel][data-state="closed\|open"]` (`role="dialog"`, `aria-modal="true"`, `aria-hidden`), hidden by default |
| Opener | `[data-states-open]` in the sidebar footer |
| Dismiss | `[data-states-close]` · `[data-states-overlay]` · `Esc` — same `data-state` + `hidden` pattern as the detail drawer |
| Demos | `[data-loading-state]` (skeleton cards) · `[data-empty-column]` · `[data-empty-results]` · **B17** `[data-error-state]` · `[data-toast-states]` → the three `[data-toast]` kinds |

The gallery is a prototype review surface: it puts every non-default state in one
frame so coverage can be checked in a single screenshot. It adds no framework — a
scrim, a panel and two jQuery handlers.

## B19 · Access & token settings

| | |
|---|---|
| Root | `[data-access-panel][data-state="closed\|open"]` (`role="dialog"`, `aria-modal="true"`, `aria-hidden`), **hidden by default** with the `hidden` attribute |
| Opener | `[data-access-open]` in the sidebar footer |
| Dismiss | `[data-access-close]` · `[data-access-overlay]` · `Esc` — same `data-state` + `hidden` pattern as the drawer and the states showcase; focus returns to the opener |
| Bind copy | `[data-i18n="access.model.bind"]` |
| CIDR whitelist | `[data-cidr-whitelist]` (`data-cidr-enabled="true\|false"`) → `[data-cidr-list]` → **n ×** `[data-cidr-row]` (`[data-cidr-value]` input + `[data-cidr-remove]`) · `[data-cidr-add]` |
| Allow-list switch | `[data-cidr-switch]` — a daisyUI `toggle` stating whether the list above is in force |
| CIDR copy | `[data-i18n="access.cidr.note"]` · `[data-i18n="access.cidr.add"]` · `[data-i18n="access.cidr.remove"]` · `[data-i18n="access.cidr.value"]` |
| Token rule | `[data-i18n="access.model.token"]` |
| Token block | `[data-token-block]` (`data-token-revealed="true\|false"`) → `[data-token-value]` · `[data-token-reveal]` (icons `[data-token-icon="hidden"\|"shown"]`) · `[data-token-copy]` · `[data-token-reset]` |
| Captions | `[data-i18n="access.token.generated"]` · `[data-i18n="access.token.private"]` |

The panel states the v1.2 access model: the board **binds to `0.0.0.0`** and is reachable
from other devices on the network; a **CIDR whitelist** restricts which source ranges may
reach it (`192.168.0.0/16`, `10.0.0.0/8`, `203.0.113.0/24` ship seeded, and rows can be
added or removed); and **requests from outside localhost must present the token**. The
v1.1 copy (`Local only by default — … listens on localhost.` / `Remote (public) access
requires a token.`) and the two Local/Remote scope rows it headed are gone.

The whitelist is a **front-end placeholder**: `[data-cidr-add]` appends one empty row and
focuses its input, `[data-cidr-list]` delegates every `[data-cidr-remove]` to its own
`[data-cidr-row]`. Rows live in the DOM only — nothing is validated, compared, stored or
sent.

**The allow-list switch (R3)** is a daisyUI `toggle`, and it is display only: the switch
moves, `[data-cidr-whitelist]` carries the state as `data-cidr-enabled`, the list dims to
45% when it is off, and a toast says which way it went. Nothing is written, sent or
enforced. Note the two names are deliberately different — `[data-cidr-switch]` is the
input, `data-cidr-enabled` is the section's state — because a hook and the state it
writes must not share one attribute name.

`[data-token-value]` renders the stand-in masked as `td_••••••••••••` (the `td_` prefix
stays visible); `Reveal` toggles the mask only, `Copy` reports a toast and touches no
clipboard, `Reset` mints a new value in memory and shows it. The value is produced by
`Math.random()` + `Date.now()`, held in `state.token`, and written to the DOM and
nowhere else — **no storage, no transport, no credential, nothing persisted.** See
DESIGN.md §12.

## B20 · Theme switch — retired in v1.4

**Removed, not hidden.** The v1.3 theme dialog (`[data-theme-modal]`,
`[data-theme-choice]`, `[data-theme-close]`, `[data-theme-overlay]`), its
`.td-choices` / `.td-choice` rows and its catalogue keys (`access.theme.open`,
`access.theme.title`, `access.theme.group`, `access.theme.close`) are **deleted** from
`index.html`, `app.js`, `src/input.css` and the built `tw.css` — no selector reaches them
and no `B20` hook exists in the document. What the left footer cell does now is the
**three-state cycle** in B03 above. The one part that survives is the vocabulary: the cell
still names the theme in force through `access.theme.light` / `access.theme.dark`, and
since the cycle gained its third state, `access.theme.auto`.

## B21 · Language menu — replaced in v1.4

**Removed, not hidden.** The v1.3 language dialog (`[data-lang-modal]`,
`[data-lang-choice]`, `[data-lang-close]`, `[data-lang-overlay]`), the same
`.td-choices` / `.td-choice` rows and the keys `access.lang.title` / `access.lang.close`
are **deleted**. The middle footer cell now opens the **dropdown menu** in B03 above, which
takes a new number: `[data-lang-option="en" | "zh"]` replaced `[data-lang-choice]`, and
`access.lang.en` / `access.lang.zh` now name the *options* (`English` / `中文`) while
`access.lang.short.en` / `access.lang.short.zh` name the *trigger* (`EN` / `中文`).

**Only one dialog is left.** B19 is the document's only `role="dialog"` panel; the theme
and language surfaces never had one and no longer have one. `Esc` still closes whatever is
open — the drawer, the states showcase, the access panel and now both floating menus.

---

## B22 · Assignee control (drawer)

One control, one editable placement since R18: the drawer's assignee
(`[data-detail-assignee-label]`, which the shipped markup also marks with
`[data-assignee-input]`, so the two hook families meet on one element). The drawer's
reporter is a **read-only value** (TP-0075 round 2): `[data-detail-reporter-label]` on a
span, no input or menu. The create dialog's assignee and reporter fields retired with the
routing form.

| | |
|---|---|
| Hooks | `[data-assignee-input]` · `[data-assignee-menu]` · `[data-assignee-option]` (`data-assignee-value`, `data-assignee-kind`, `data-agent-platform`) · `[data-assignee-value]` |
| Shell | `.td-combo` (positioned) → `input.input` + `ul.menu.td-combo-menu` (daisyUI `menu`) |
| Editable branch | only in `backlog`/`todo`; elsewhere the input is disabled and the menu cannot open |
| Options | generated from the roster on every keystroke; the static rows are the no-JS floor |
| Keyboard | `↑`/`↓` move `aria-selected`, `Enter` accepts, `Esc` dismisses (`stopPropagation`, because the drawer also listens), `Tab` closes |
| **No management entry** | there is no control anywhere that adds, renames or removes a roster entry — the list grows only by being used |

Matching is a case-insensitive substring, ranked prefix → contains → subsequence; the
subsequence pass runs only when nothing contains the query. A name that is not in the
roster is offered as a `· new` row while you type and is added the moment it is used. An
unknown assignee defaults to `human`, because a handle the board has never seen carries no
platform to claim. The roster lives in memory and is written to nothing.

## B23 · Markdown editor (drawer, R3)

| | |
|---|---|
| Root | `[data-md-editor]` |
| Mode | `[data-md-toggle="write | preview | split"]` (`aria-pressed`) sets `data-md-mode` on `.td-md-panes`; `setMarkdownMode()` is the only writer |
| Source | `[data-md-source]` — a `<textarea>` |
| Highlight layer | `[data-md-highlight]` — a `<pre>` painted behind the textarea, `aria-hidden`, scrolled from it |
| Preview | `[data-md-preview]` — rendered HTML inside `.td-gfm` |
| Vendored | `vendor/markdown-lite.js` (`MarkdownLite.render`) · `vendor/highlight-lite.js` (`HighlightLite.markdown`, `HighlightLite.code`) |

**R18 — the drawer is the editor's only surface.** The create dialog's description editor
retired with the routing form; the drawer's Description section opens it in edit mode
(`[data-detail-description-edit]`), and that is where the block's geometry is measured
(`when: "drawer editing"` in the contract).

The source pane is a **transparent textarea stacked on a highlighted `<pre>`**; both carry
`.td-md-text`, which owns every property that can move a glyph, so the painted layer and the
real input break lines in the same place. The `pre` and the textarea are the *only* two
elements in the editor whose geometry must agree — everything else follows from them.

**R4 — both panes scroll, and the highlight layer follows.** `.td-md-source` carries an
explicit `height: 100%` beside `overflow-y: auto`; with scripting off the textarea keeps
that native scroller.

**R10 ③ — the height is no longer a viewport rule.** `.td-md-panes` is `flex: 1 1 auto` with
`min-height: 200px` — a floor, not a ceiling — and the editor is a column flex box that takes
what the drawer's Description section leaves it. `.td-md-source` keeps `height: 100%` and its
own scroller.

The scroll binding is **direct**, not delegated: `scroll` does not bubble, so the highlight
`<pre>` is bound on the element itself and travels with the text. Both vendored files are
loaded with a plain `<script>` tag, make no network request and read no storage.

---

## B24 · Parent / Depends-on control — retired in R18

The create dialog carried two optional relation fields (Parent, and a multi-valued Depends
on). R18 removed the routing form, so both fields and their hooks are gone from the
prototype and the implementation. The drawer's own prerequisite control (B09) is unaffected.

`design/fidelity-r18.md` records the retirement; the block keeps its id so the inventory has
no gap and the contract asserts the hooks' **absence** (`[data-create-task-parent]`,
`[data-create-task-depends]`, `[data-parent-input]`, `[data-depends-input]`).

---

## B25 · Label control (drawer, R5)

The drawer's property grid carries the label control; the create dialog's copy retired with
the routing form (R18). It is **B22's control used many times at once**: free text over a
fuzzy-matched list, with removable chips. Authority: `ARCHITECTURE §4.4`; narrative:
DESIGN.md **§22**.

| | |
|---|---|
| Root | `[data-detail-labels]` (`.td-combo`) |
| Chips | `[data-detail-label-chips]` → one `[data-detail-label-chip]` per label (`data-detail-label-value`), each with a `[data-detail-label-remove]` |
| Input | `[data-detail-label-input]` — `role="combobox"`, `aria-controls="td-label-menu-detail"` |
| Menu | `[data-detail-label-menu]` → `[data-detail-label-option]` (`data-detail-label-value`) |
| Roster | read off the board's cards (`data-labels`) at first pass — **no preset list, no enum** |
| Free text | **on**: a name the roster does not hold is offered as a `· new` row and is created by being used |
| Multi | **on**: every accepted name becomes a removable chip; the menu drops what is already chosen |
| Normalisation | case- and whitespace-insensitive (`bug` / `Bug` / `bug ` are one label); the entry keeps the **first spelling** |
| Keyboard | `↑`/`↓` move, `Enter` accepts, `Esc` dismisses, `Tab` closes |

**No management entry** — the hard constraint, shared with B22. No "manage labels" /
"label library" / "delete label" / "edit labels" control exists anywhere, and no button adds,
renames, merges or expires a label. Auto-cleanup is a backend concern (DESIGN.md §22.4).

**UI only.** Nothing is stored, sent or filtered: the chips reach the drawer and go no
further.

---

## B26 · Activity view (R12x)

The sidebar's third destination, and the view it opens. Terry's 2026-10-13 request: the
`Activity` nav item was a **stand-in** — a press reported the revision in a toast and no
view existed — and the ask was to make the press enter the design `design/activity/`
already carried. Authority: `design/activity/DESIGN-activity.md` (the design's own contract,
§10 block list / §11 consistency items / §3 admission rules); narrative: DESIGN.md **§29**.
The structure below is that design's, moved in **verbatim** — same hooks, same order, same
copy. Its own page stays in the repository as the design source and as its own evidence.

| | |
|---|---|
| Root | `[data-activity-view]` — third child of `main.td-main`, beside `[data-board-view]` and `[data-list]`; ships **`hidden`**, because the no-script default view is the board |
| B26.1 header + controls | `[data-activity-title]` · `[data-activity-mark-read]` (the header's own title and subtitle carry `data-i18n` hooks only, no `data-activity-*` of their own) · `[data-activity-filters]` (a `section`, named `filters.label`, R15 ①) → `[data-activity-filter="assignee" \| "event" \| "task"]` (**each a `<details class="dropdown" data-dismiss-on-outside>`**, R15 ①) + `[data-filter-clear]` (R15 ③) + `[data-activity-filter-count]` (`aria-live="polite"`) |
| B26.1a one activity control | `[data-activity-filter="…"]` on a `<details class="dropdown" data-dismiss-on-outside>`; the chosen value lives on `data-activity-filter-value`, the trigger states it via `[data-activity-filter-text]`, and the menu holds `[data-activity-filter-option]` × N, each with `data-activity-value` and `aria-current` on the chosen one. **TP-0090**: Assignee and Task lead the menu with a search row (`[data-activity-filter-search]`); the query narrows the menu only |
| B26.2 feed | `[data-activity-feed]` → `[data-activity-day]` → `[data-activity-row]` → `[data-activity-actor]` / `[data-activity-sentence]` / `[data-activity-task]` / `[data-activity-at]` / `[data-activity-detail]` |
| B26.3 unread boundary | `[data-activity-unread-divider]` + `[data-activity-unread-count]`; the same press that clears it is `[data-activity-mark-read]` |
| B26.4 burst | `[data-activity-burst]` + `[data-activity-burst-count]` (`×N`) + one `[data-activity-burst-item]` per folded event |
| B26.5 empty states | `[data-activity-empty][data-activity-empty-kind="project" \| "filter"]`; the filter one holds `[data-activity-empty-reset]`, the project one holds no control at all. Both ship `hidden`, both open on the brand mark, and both are `td-empty-lg` (R17) |
| B26.6 Load older | `[data-activity-more]` — unfolds the next `[data-activity-day][data-activity-page]`, then retires |

**The feed is static markup, not a render.** 17 rows across 4 day groups, each row's
identifier, stamp and native `<details>` present in the document — 0 `<template>` inside the
view. With the script off the view is complete and merely `hidden`; the script is what
narrows, folds and counts. This is the property R-5 states and the check measures twice:
once against the source, once in a context with JavaScript disabled.

**One dictionary.** The view's copy lives in `app.js`'s `MESSAGES` like every other
surface's — `design/activity/prototype.html`'s page-local catalogue is **not** carried over
(R-3). 50 names are new to the catalogue (49 `activity.*` plus `time.minutesAgo`); the ones
the document already held — `nav.*`, `status.*`, `drawer.*`, `time.hoursAgo`/`time.daysAgo`
— are reused and not redefined. `activity.created` / `claimed` / `commented` stay as they
were: they serve B09's own stream and read as whole sentences.

**A row opens B09.** `[data-activity-line]` is the pointer affordance and
`[data-activity-open]` its keyboard twin, and both land on the board's own detail surface
for the task the row names — found by the internal id the row's own link carries, or by the
identifier when that id is not on this board. The `[data-activity-task]` anchor stays a real
link for a reader without the script; with it, the press opens the same detail surface in
place — the view stays the activity view. Neither path is B26's own shell — the design's
`design/activity/` page carries a stand-in drawer, and that stand-in is deliberately not
what the board gets.

**The row names its landing (TP-0037).** A press does not just open the card: the row's
`group` decides the tab, and the two entry-carrying families also name the record to focus —
a `comment` row lands Activity on its `commentId`, a `delivery` row lands Reports on its
`reportId` (falling back to the round); every other group states Details **explicitly**, so an
`awaiting` card cannot inherit the drawer's own Activity fallback. `landingFor()` in
`web/src/lib/activity-feed.js` is the one mapping; the drawer half is B09's landing supplement
above. A named entry that is not in the loaded history (comments cap at 200; a report may be
gone) still lands the tab and raises one `detail.focusMiss` info toast. The `data-activity-*`
vocabulary stays closed — the landing travels through the store's one-shot intent, not a new
row attribute — and the address bar is untouched.

**Zero new hues.** The view's rules moved from the design page's scoped `<style>` block into
`src/input.css` (R-7). They declare no custom property of their own and carry no colour
literal, and every `var(--…)` they read already resolves in `tw.css` — three properties the
check reads off the moved block rather than off this prose.

**R15 ① — B26's filter bar is B04's bar, control for control.** Terry's 2026-10-13 second
request (`T-20261013-165112`) was that the Activity page's three filters read as the
board/list bar's own control family, and the round's ruling (Elon, 口径 B) is that they
**are** it — the same component, not a lookalike. Measured on the prototype
(`design/fidelity-r15.md` §3): the bar is a **named `section.td-filters` landmark** — the
same element kind, the same `filters.label` accessible name, the same `flex` shell — whose
direct children are its control row and its tail; and each of the three controls is a
**`<details class="dropdown" data-dismiss-on-outside>`** whose `<summary class="btn btn-sm
td-label-trigger">` states the chosen value as plain text and whose `dropdown-content menu`
holds the rows — the four board controls' own shape, drawn by the same rules.

What the round changed, in full:

| | before | after |
|---|---|---|
| container | `div.td-filters` | `section.td-filters` + `filters.label` (the board's own landmark) |
| control | `select.select.select-sm.td-select` ×3 (with a `.td-sr` label sibling) | `details.dropdown[data-dismiss-on-outside]` ×3 (with a named `summary` trigger) |
| value | the form value (`$el.val()`) | `data-activity-filter-value` on the control |
| trigger copy | the browser's own selected option | `[data-activity-filter-text]`, restated from the chosen row |
| rows | the select's `<option>`s | `[data-activity-filter-option]` + `data-activity-value`, `aria-current` on the chosen one |
| clear | `[data-activity-filter-reset]` / `Reset` | `[data-filter-clear]` / `Clear` (R15 ③) |

The three controls are `assignee` · `event` · `task`, the bar keeps its own count
(`[data-activity-filter-count]`, `aria-live="polite"`), and the feed's URL contract carries
the two *address* slots (`/activity?event=…&task=…`). The aux hook family grows by exactly
two names from R15 — the trigger seat and the row seat — and the round retires one
(`[data-activity-filter-reset]`, R15 ②). The implementation's divergence — each control wrapped in a `span.td-select-caret`
carrying an inline caret `svg`, invented because the app sheet may not carry the prototype's
caret data-URI, and with no counterpart on the board's controls — is registered in
`design/fidelity-r15.md` §4 as R15-B01, with the selector-level target for the
implementation card.

**R15 ③ — the bar's clear control is B04's Clear, hook and key.** `[data-activity-filter-reset]`
and `activity.filter.reset` are **withdrawn**: the bar carries `[data-filter-clear]` with
`data-i18n="filters.clear"`, the hook and the key the board/list bar's Clear has carried all
along, in the same tail position (Clear · count) and the same `btn btn-ghost btn-sm` shell.
The prototype tells the two presses apart **by the bar the press came from**
(`[data-activity-filters]` is the activity bar's own root), not by a second hook name — one
control family, two bars. The filter-empty state's own inline `[data-activity-empty-reset]`
(B26.5) is a different affordance in a different place and is **not** touched. Since TP-0090
the bar shows the shared Assignee condition, so Clear resets that value too; the board's
other conditions (priority, status, label) stay untouched.

**TP-0090 — Assignee replaces Actor, and two menus search.** The old `actor` control was the
same axis as the board's Assignee and the two could contradict each other; the bar's first
control is now **Assignee**, bound to the shared `board.filters.assignee` (so the sidebar
roster, the board bar and this bar write one value), with `All / Me / Human / Agent` plus the
roster's given names. Assignee and Task each lead their menu with a search row
(`[data-activity-filter-search]`); the query narrows the menu only and Enter / a press writes
the exact value. Only `event` and `task` are the address's slots — Assignee, like every board
filter, is not written to the URL, and an old `?actor=` pair is ignored. Selecting a task also
backs the feed with that card's own history (`GET /activities?task_id=`), merged only while
the card is the filter; `All tasks` remains the one board-wide read. This is the card's
delivery record, not a new block: the block contract's selectors and counts are unchanged
apart from the domain value and the one new hook below.

**Auxiliary hooks** (implementation detail, not part of the block contract), the full
`data-activity-*` set the document carries — **40 names, no more**, measured off the shipped
document (R15 ① added the five the dropdown conversion needs —
`[data-activity-filter-summary]` (the trigger seat), `[data-activity-filter-text]` (the
trigger's value seat, the board's `-text` shape), `[data-activity-filter-option]` (a menu
row), `[data-activity-filter-value]` (the control's value carrier, the board's
`-value` shape), and `[data-activity-value]` (a row's own value) — R15 ③ retired one,
`[data-activity-filter-reset]`, and TP-0090 added `[data-activity-filter-search]`; the two
`[data-filter-clear]` controls are B04's hook, not this family's):
`[data-activity-view]` · `[data-activity-title]` · `[data-activity-mark-read]` ·
`[data-activity-filters]` · `[data-activity-filter]` · `[data-activity-filter-summary]` ·
`[data-activity-filter-text]` · `[data-activity-filter-option]` · `[data-activity-filter-search]` ·
`[data-activity-filter-value]` ·
`[data-activity-value]` · `[data-activity-filter-count]` · `[data-activity-feed]` · `[data-activity-day]` ·
`[data-activity-day-label]` · `[data-activity-day-kind]` · `[data-activity-page]` ·
`[data-activity-row]` · `[data-activity-line]` · `[data-activity-actor]` ·
`[data-activity-sentence]` · `[data-activity-task]` · `[data-activity-task-id]` ·
`[data-activity-task-title]` · `[data-activity-at]` · `[data-activity-open]` ·
`[data-activity-detail]` · `[data-activity-change]` · `[data-activity-unread]` ·
`[data-activity-unread-divider]` · `[data-activity-unread-count]` · `[data-activity-burst]` ·
`[data-activity-burst-count]` · `[data-activity-burst-count-label]` ·
`[data-activity-burst-item]` · `[data-activity-group]` ·
`[data-activity-empty]` / `[data-activity-empty-kind]` / `[data-activity-empty-reset]` ·
`[data-activity-more]`.

---

## B27 · Waiting view (R12x)

The sidebar's fourth destination, and the view it opens. Terry's 2026-10-13 request named it
in the same breath as Activity — `修复 awaiting on me 的入口` — and it was the same defect: a
nav name that reported a number instead of opening a view. It is also the seam B26's round
left standing: from the moment routing landed, a press on `Waiting on me` moved the sidebar's
current-item mark and left the main column empty. Authority: the round's design ruling
(design-spec **R-4**, Jobs, 2026-10-13); narrative: DESIGN.md **§30**.

**It is not a second Activity.** Activity (B26) is the project's ledger — every admitted
event, newest first, everything. Waiting is the reader's own queue: only the items whose ball
is in *their* court, and only by how long they have been waiting. Two destinations, two
roots, two questions; the ruling that keeps them apart is Elon's (card comment, 2026-10-12
19:04) and the reasoning is DESIGN.md §30.1.

**Which filters narrow it — none of the board's.** The queue is derived from the whole board
reading, not from the board's visible set, and narrowed by exactly one condition: the sidebar's
assignee (whose queue is being read). The status / priority / label / search filters belong to
the board view and never reach the queue — the waiting view hides the filter bar, so a filter
narrowing it would hide an overdue item invisibly, the failure §30.6's rejected "give `waiting`
its own filter bar" alternative already names. Both halves of the one queue — awaiting questions
and waiting acceptances — apply that same assignee narrowing, and the header's tally reads the
same two derivations the rows do, so the count cannot disagree with what is on screen (TP-0021).

**TP-0661 re-pin (2026-12-07) — global inbox desk.** `/waiting` is promoted from a per-project
projection to a **board-wide inbox desk** (`design/specs/cross-project-waiting.md` §4, A direction
+ C's duty board and inline reply seat; B03 nav count unchanged at 4). Changes to B27 and B03:

- **Board-wide, un-narrowed.** The desk reads `GET /api/v1/tasks?active=1` without `project_id`;
  neither the board's filters nor the sidebar's assignee narrow it — the desk's subject is the
  human across all active projects. The top bar's project switcher reads `All projects` / `全部项目`
  while `/waiting` is active, and choosing a project jumps to that project's kanban board.
- **Grouped rows + category tabs + project badge.** Every `[data-waiting-item]` carries a
  `[data-waiting-project]` badge (`prefix` + name) and `data-waiting-age="fresh|warn|stale"`
  (single named rule: `>12h` amber via `--color-warning`, `>72h` red via `--color-error`). Rows
  group under `[data-waiting-group="question|blocked|acceptance"]` (等你回复 / 等你放行 / 等你验收),
  oldest first inside each group, with `[data-waiting-tabs]` (`all | question | blocked | acceptance`)
  as a pure appearance filter.
- **Inline reply seat.** Each `question` row carries `[data-waiting-reply]` (`[data-waiting-reply-input]`
  + `[data-waiting-reply-send]`), posting through the existing `addComment` answer chain; pressing
  a row or `[data-waiting-open]` still opens B09 on `row.tab` (`activity` / `acceptance`).
- **Board pulse rail + zero-state duty board.** `[data-waiting-rail]` lists each project's
  `running / in_review` counts (in_review named 「在审」 to distinguish from 「等你验收」) and
  waiting count plus board totals (`[data-waiting-rail-foot]`). At 0 waiting items, `[data-waiting-empty]`
  keeps B12's `-lg` hero box and `[data-waiting-duty]` shows every project's `running / in_review / todo`
  counts and next claimable card; the nav pill hides and sidebar project rows fall back from
  `[data-project-waiting]` (brand colour when >0) to `[data-project-count]` (`task_count`).

| | |
|---|---|
| Root | `[data-waiting-view]` — fourth child of `main.td-main`, beside `[data-board-view]`, `[data-list]` and `[data-activity-view]`; ships **`hidden`**, because the no-script default view is the board |
| B27.2 header | `[data-waiting-head]` → `[data-waiting-title]` (`waiting.title`, byte-identical to `nav.waiting`) + the description (`waiting.subtitle`, R15 ④ — a `data-i18n` seat only, no `data-waiting-*` of its own) + `[data-waiting-scope]` + `[data-waiting-count]` (`waiting.count`, `%s` template) |
| B27.4 tabs | `[data-waiting-tabs]` → 4 `[data-waiting-tab]` (`all | question | blocked | acceptance`) |
| B27.1 the queue | `[data-waiting-list]` → `[data-waiting-group]` → `[data-waiting-item]` (`data-waiting-age`) → `[data-waiting-project]` / `[data-waiting-actor]` / `[data-waiting-reason]` (+ `[data-waiting-action]`) / `[data-waiting-task]` + `[data-waiting-task-title]` / `[data-waiting-preview]` / `[data-waiting-since]` / `[data-waiting-open]` (+ `[data-waiting-reply]` on `question` rows) |
| B27.3 empty + duty board | `[data-waiting-empty]` (B12 `-lg` box, full width) + `[data-waiting-duty]` → `[data-waiting-duty-project]` (`[data-waiting-duty-nums]` + `[data-waiting-duty-next]`); both ship `hidden` |
| B27.5 board pulse rail | `[data-waiting-rail]` → `[data-waiting-rail-project]` (`[data-waiting-rail-stats]` + `[data-waiting-rail-count]`) + `[data-waiting-rail-foot]` |

**R15 ④ — the header states what the view is, not only its name.** Terry's 2026-10-13 third
request (`T-20261013-165112`) was that `Waiting on me` learn the two-line head B26 already
had. The header is now a **text block plus the tally**: `.td-waiting-head-text` holds the
title over a one-line description, and `[data-waiting-count]` keeps its `margin-left: auto`
seat at the far end. The description is the round's one new string — `waiting.subtitle`
(`"Everything waiting on your answer, oldest first."` / `"所有等你答复或验收的事项，最久的排在最前。"`)
— and it says the queue's own two properties and nothing else: whose court the ball is in,
and that the longest wait reads first (B27's ordering rule, restated in the header so a
reader knows it without counting rows). It carries a `data-i18n` hook **only**, no
`data-waiting-*` of its own, exactly as B26's own subtitle does (B26.1) — so the view's
auxiliary hook set stays at its 16 names. The block computes **identically** to B26's
(`design/fidelity-r15.md` §3: `12px`, `--color-td-ink-3`, `margin-top: 2px`, and the title
above it unchanged at `16px`/`600`), and it is spelled in this view's own family names
(`.td-waiting-head-text` / `.td-waiting-sub`) per B27's rule that either header may move
without dragging the other.

**Five rows, ordered by the wait.** The queue runs oldest first, so the top row is the item
that has waited longest and the list reads as an overdue-first inbox. B26's feed is the
reverse — a chronology — and the reversal is deliberate: a queue read newest-first hides the
item that has waited five days behind the one that arrived a minute ago, which is the failure
a queue exists to prevent. `[data-waiting-since]` carries the instant on `datetime`, the row
carries it again on `data-since`, and the visible text is that instant read the way the feed
reads one — the same three `time.*` keys, and in the shipped document the text already equals
what the page would compute.

**The queue is static markup, not a render.** 5 rows, each one's actor, act, identifier,
title, preview, stamp and opener present in the document — 0 `<template>` inside the view. With the
script off the queue is complete and merely `hidden`, and the header's tally is the static
sentence it ships. This is the property R-5 states and the check measures twice: once against
the source, once in a context with JavaScript disabled.

**The identifier rule is shared, not restated.** `[data-waiting-task]` renders at most ten
characters plus `…` with the whole value on `title` — R8 ③, the rule B07's cards and B08's
rows follow. Waiting is the first surface that *proves* it without a script: `PROJ-0007` is
the board's longest identifier at nine characters, so at the ten-character cap its cell
reads `PROJ-0007` in the markup itself, whole.

**The state is an attribute with three values; the act is the chip's copy.** `[data-waiting-reason]`
carries `data-waiting-reason-kind="question" | "blocked" | "acceptance"` — those three are the
whole domain (`acceptance` is M6's ruling change, recorded in `DESIGN.md` §30.3) — while its
visible text, `[data-waiting-action]`, names what the **human does** about it: Answer /
Unblock / Accept (`waiting.action.<kind>`). Naming the state alone was the defect TP-0019
closed: 「待回答」/「待你验收」 tells a reader what the card is, not what is owed. The dot is
coloured the way every other dot on this board is coloured — an attribute rule sets
`--status-color` (`[data-waiting-reason-kind]`, declared beside the `[data-status]` and
`[data-priority]` bindings in `src/input.css`) and the component reads the variable, so no
component names a colour. Every kind reads a status token, because the state *is* the task's
own: a block, a question, or a delivery waiting on acceptance.

**The ask gets a second line.** `[data-waiting-preview]` carries what the row is asking: the
triggering comment's first sentence for a question or a block (the comment is already read for
`since`, so this costs no request), or the delivery round and acceptance count for an
acceptance row (`第 N 轮 · M 条验收项`), drawn from `delivery_round` and the frozen acceptance
list already on the list wire. The row is therefore two lines — the act and the card on the
first, the ask beneath it — and `.td-waiting-item` grows by `min-height` rather than a fixed
height so the second line has somewhere to land.

**A row opens B09.** `[data-waiting-open]` is the keyboard affordance and the row body its
pointer twin, and both land on the board's own detail surface for the task the row names —
found by the identifier the row carries. The opener is not a bare glyph: it shows the action
word and names it in the accessible name (`Answer TD-13`, never `Open TD-13`), so the press
says what it does. The queue is a way *into* a task, never a second task page; there is no
second drawer, and no anchor back to the board.

**Zero new hues.** The view's rules live in `src/input.css` beside B26's. They declare no
custom property of their own, carry no colour literal, and every `var(--…)` they read already
resolves in `tw.css` — the token registry is byte-identical to the round's base.

**B27's own consistency items.**

1. **Every item carries the identical hook set** — actor, reason (+ kind), action, identifier,
   title, preview, stamp, opener — and nothing else: the queue has no filter, no paging and no
   folding, so a row is never a special case.
2. **A row states only the instant it carries**: `[data-waiting-since]`'s `datetime` equals
   the row's `data-since`, and its visible text is that same instant.
3. **One time vocabulary**: the stamp reads `time.minutesAgo` / `time.hoursAgo` /
   `time.daysAgo` — B26's three keys, reused, with no waiting-specific time copy.
4. **One name per destination**: `waiting.title` and `nav.waiting` are byte-identical, so the
   heading over the list and the name pressed in the sidebar cannot drift apart.
5. **Three reason kinds, all present**: the domain is `question | blocked | acceptance`; the
   shipped queue carries `question` and `acceptance`, and `blocked` is the prototype's third
   reading (no producer in the current data domain).

**Auxiliary hooks** (implementation detail, not part of the block contract), the full
`data-waiting-*` set the document carries — 16 names, no more:
`[data-waiting-view]` · `[data-waiting-head]` · `[data-waiting-title]` ·
`[data-waiting-count]` · `[data-waiting-list]` · `[data-waiting-item]` ·
`[data-waiting-actor]` · `[data-waiting-reason]` / `[data-waiting-reason-kind]` ·
`[data-waiting-action]` · `[data-waiting-task]` · `[data-waiting-task-title]` ·
`[data-waiting-preview]` · `[data-waiting-since]` ·
`[data-waiting-open]` · `[data-waiting-empty]`. Each row also carries two carriers outside
the family: `data-task` (the task's human identifier — the same name B26's rows use) and
`data-since` (the row's own instant), plus `data-assignee-kind` on the actor, which is the
board's one identity model (B03 / consistency item 7).

---

## Floating controls — the light-dismiss rule (R9)

Not a block: a rule two blocks share, so it sits here beside the other cross-cutting
sections rather than inside either. One attribute, one handler, one Escape branch — a
`<details class="dropdown">` that has to give way when the press lands somewhere else
carries **`data-dismiss-on-outside`**; nothing else about it is special, so a third
dropdown joins by carrying the attribute.

| | |
|---|---|
| Hook | `[data-dismiss-on-outside]` — no class name is part of this rule |
| Members | `[data-project-switcher]` (B02) · `[data-filter-label]` (B04) · `[data-filter-status]` (B04, R11) |
| Outside press | a press whose target is not a descendant closes every member that is `[open]` |
| `Esc` | closes every member that is `[open]`, alongside the drawer, the states showcase and the access panel |
| Single open | opening a member closes the other; the two menus never overlap |
| Untouched | the floating card menus (`[data-move-menu]`, `[data-card-menu]`), the language menu (B03), and the B22/B24/B25 roster menus keep their own dismiss rules — they float from a trigger that is not a `<details>`, so they are not members of this rule |

`<summary>` is the trigger: a press on it is *inside* its own `<details>`, which is what
keeps the toggle working while everything else closes.

---

## Assignee model

The board belongs to an AI-agent team, so the assignee pool is the six agent roles
plus the human owner. Nothing else appears as an assignee, comment author or activity
actor.

| Member | Kind | Platform | Cards |
|---|---|---|---|
| `elon` | agent | `openclaw` | TD-131, TD-124, TD-118 |
| `jobs` | agent | `claude` | TD-125, TD-121 |
| `linus` | agent | `claude` | TD-128, TD-123, TD-115 |
| `turing` | agent | `codex` | TD-129, TD-134, TD-127 |
| `simons` | agent | `claude` | TD-130, TD-117 |
| `assistant` | agent | `pi` | TD-133, TD-119 |
| `Terry` | human | — | TD-126, TD-112, TD-122 (owner, reporter of all 18) |

Every card carries `data-reporter="Terry"`: the owner files the task, an agent works
it. The drawer shows Assignee (with the platform badge for agents) and Reporter as
separate properties, and the lifecycle shows up again in the activity feed
(`Terry created this task`, `<role> claimed the task`).

**Since R3 this table is also the assignee roster's seed** (B22): the seven handles above
are what the autocomplete offers, with the same kinds and platforms. The reporter roster is
not declared — it is read off the cards' `data-reporter` at first pass, which today yields
`Terry` alone. Neither roster is editable from the interface; both grow by being used.

---

## B28 · Agents view (the Active-agents design round, TP-0613)

The sidebar's **fifth destination** (`[data-nav-item="agents"]`, the nav's count going 4 → 5,
the same kind of frozen-baseline extension M1's `waiting` was) and the view it opens: the role
observability page the parent epic (TP-0610) asked for — the Multica agent-page value (online
status, recent runs, outcome rate, cost) on this board's own roster. **`prototype-only` until
P4 (TP-0614) ships it**; `design/fidelity-agents-view.md` is the contract, `DESIGN.md` §38 the
prose, and the sidebar half of the round (the press's retirement) is `design/fidelity-r13.md`
§11.

| Region | Hooks |
|---|---|
| Root | `[data-agents-view]` — `hidden` at rest; carries `data-agents-role` when a role is in force (**the one truth**: present = scoped, absent = the overview face) |
| Head | `[data-agents-head]` → `[data-agents-title]` (`agents.title`) + the description (a `data-i18n` seat only, no hook of its own — B26/B27's rule) |
| Roster | `[data-agents-roster]` → `[data-agents-row]` × roles — `data-agents-name` + `data-agents-platform`; the identity half is one real button `[data-agents-select]` (presence `[data-presence]` + the name + the platform badge + at most one `[data-agents-now]`, the read-only running-card pill), the metrics half is display-only |
| Metrics | `[data-agents-metric]` × **5** per row — `turns | outcome | duration | cost | lastActive` (the domain, not the demo's shape); a cell with no data behind it renders an em dash and names the reason on `title` (P2's contract: missing data never becomes 0); cost is the claude platform's alone |
| Runs | `[data-agents-runs]` → head (`[data-agents-runs-title]` with the scope chip `[data-agents-runs-role]`) · the unselected hint `[data-agents-runs-unselected]` · the empty state `[data-agents-runs-empty]` · the table `[data-agents-runs-body]` (column-head row + `[data-agents-run-group]` × roles → `[data-agents-run]` rows) |
| Run row | `data-run-outcome` (`running | completed | failed`, the dot coloured through `--status-color`) · `[data-agents-run-id]` (platform badge + session id, the drawer segment's materials) · `[data-agents-run-duration]` · `[data-agents-run-cost]` · `[data-agents-run-started]` — read-only |

The selection model is one writer and one reader: `selectAgentsRole()` writes the root's
attribute, `renderAgentsView()` restates every row's `aria-current`, the scope chip and the one
visible run face in a single pass. Two entries, one model: the nav row arrives with no role;
a press on a sidebar roster name arrives with the name as the role parameter
(`design/fidelity-r13.md` §11 — the press writes no filter value). The view's own rows select
too, a repeat select is idempotent, and the demo's `linus` holds no runs in the window, so the
empty state is reachable by press alone. `main.td-main`'s fifth child; with the script off the
page is whole and merely `hidden`.

### B28.3 · Routing rules sub-tab (`TP-0747` / `TP-0750` / `TP-0751`, ADR 0055)

Extends B28 without adding a sidebar navigation item (B03 stays 5) or widening the top bar's
view toggle (B02 stays `board | list`). `design/fidelity-llm-routing.md` is the full fidelity
contract; all hooks below are active in B28's `required`/`states` contract.

| Region | Hooks |
|---|---|
| Header sub-switch | `[data-agents-tabs]` inside `[data-agents-head]` → `[data-agents-tab="overview \| routing"]` (`aria-pressed`); single source of truth `data-agents-active-tab="overview \| routing"` on `[data-agents-view]` (default `overview`; URL `?tab=routing` opens directly on `routing`); panels `[data-agents-panel="overview"]` and `[data-agents-panel="routing"]` |
| Platform model bar | `[data-routing-platforms]` → `[data-routing-platform="claude \| codex \| pi \| antigravity"]` (`data-routing-available="true \| false"`, reusing `.td-presence` + `.td-agent-badge[data-agent-platform]`) and `[data-routing-platform-count]` (missing/unavailable renders `—` + `title`, never `0`) |
| Rule ledger | `[data-routing-rules]` → `[data-routing-rule]` × N (capped at 64, top-to-bottom priority), `[data-routing-count]`, `[data-routing-add]`, `[data-routing-empty]` (`data-routing-bootstrap-state="idle \| pending \| failed"`), and fixed read-only fallback tail row `[data-routing-default]` |
| Empty-state one-click bootstrap (`TP-0751`) | Inside `[data-routing-empty]`: `[data-routing-empty-actions]` → `[data-routing-bootstrap]` (primary one-click initialize / retry) and `[data-routing-empty-add]` (manual fallback); `[data-routing-bootstrap-pending]` → `[data-routing-bootstrap-slow]` and `[data-routing-bootstrap-cancel]`; `[data-routing-bootstrap-error]` (`role="alert"`) → `[data-routing-bootstrap-error-detail]` |
| Rule row controls | `[data-routing-rank]` (`#1..#N`, mono) · `.td-toggle[data-routing-enabled]` (`data-routing-rule-enabled`) · optional pre-filter multi-select capsules `[data-routing-roles]` (`data-routing-values`, `data-routing-scoped`, `[data-routing-role-opt]`) and `[data-routing-kinds]` (`[data-routing-kind-opt]`, `task \| review \| evolution`) · natural-language `[data-routing-prompt]` (optional placeholder when any pre-filter is active, required when both are `all`) · `[data-routing-target-kind]` (`auto \| claude \| codex \| pi \| antigravity`) · model combobox `[data-routing-target-model]` + `[data-routing-model-menu]` (`[data-routing-model-opt]`, filters reported models by platform and accepts validated custom IDs rejecting leading `-`) · `[data-routing-move-up]` / `[data-routing-move-down]` / `[data-routing-delete]` |
| Atomic save bar | `[data-routing-bar]` → `[data-routing-draft-state]` (`data-routing-dirty="true \| false"`), `[data-routing-error]` (`role="alert"`), `[data-routing-discard]`, and single primary action `[data-routing-save]` |

---

## Auxiliary hooks (implementation detail, not part of §4)

| Hook | Purpose |
|---|---|
| `[data-move-menu]` → `[data-move-to="status"]` | the single shared "Move to" menu reused by every card (I2 fallback for drag) |
| `[data-lang-menu]` → `[data-lang-option="en" \| "zh"]` | the language dropdown, floating at the end of the document for the same reason (the sidebar clips absolute children) |
| `[data-drop-placeholder]` | transient placeholder bar created during `dragover` |
| `[data-states-overlay]` / `[data-access-overlay]` | scrims behind B18 and B19 — the only two surfaces left that have one |
| `template[data-toast-template]` / `template[data-list-row-template]` / `template[data-detail-for]` | inert markup sources for the interaction layer |
| `[data-detail-slot-source]` | transient wrapper jQuery builds while copying a template into the drawer |
| `[data-label="…"]` | one chip per card label |
| `[data-filter-label-summary]` | the label dropdown's trigger text, restated from `data-filter-label-value`; rendered flat (R9 — see B04) |
| `data-filter-status-value` | on `[data-filter-status]`: `"all"` or a comma-joined subset of the seven first-class status keys — the one place the status selection is written (R11 — see B04) |
| `[data-filter-status-summary]` → `[data-filter-status-text]` | the status dropdown's trigger and its mutable text leaf; the text is restated from `data-filter-status-value` and reads `Status: All` / `Status: <Label>` / `Status: <first> +<n-1>` (R11 — see B04) |
| `[data-filter-status-option]` + `data-status-value` | one menu row per status (`all` first, then the seven keys); the rows are also the filter's value domain, which the script reads rather than restating (R11 — see B04) |
| `[data-agent-assignee]` | on each roster name's `<button>` in B03 (with `data-assignee` + `data-assignee-kind`): pressing it writes that name into `[data-filter-assignee]` and nothing else (R13 修订 — see B03) |
| `[data-dismiss-on-outside]` | on a `<details class="dropdown">`: a press outside it, or `Esc`, closes it (R9 — see *Floating controls*) |
| `data-list-state` | on `[data-list]`: `loading` \| `data`, the list's two mutually exclusive states (R9 — see B08/B13) |
| `data-board-state` | on `[data-board-view]`: `data` \| `empty`, the **board view's** two mutually exclusive states — the R9 list idiom applied to the board (R10 — see B05/B12) |
| `[data-detail-save]` · `data-save-state` | in the drawer: `idle` \| `saving` \| `saved` \| `error` for the drawer's auto-saving fields; an attribute carrier with no copy of its own (R10 — see B09) |
| `[data-detail-save-error]` | the visible half of that state: `role="alert"`, `hidden` in every state but `error` (R10 — see B09) |
| `data-detail-save-field` | on each editable row root: `assignee` \| `labels`, so a state can be attributed to a row without a second lookup (R10 — see B09; the reporter left this surface in TP-0075 round 2) |
| `[data-column-progress]` | the occupancy bar under each column head |
| `[data-cidr-enabled]` | the allow-list section's on/off state, written by `[data-cidr-switch]` |
| `data-assignee-value` / `data-reporter-value` | the name a roster option carries, read by `comboAccept()` |
| `data-label-value` / `data-detail-label-value` | the name a label option **and** a label chip carry (B25), in the create dialog and the drawer respectively; `[data-label-remove]` / `[data-detail-label-remove]` drops the chip |
| `[data-combo-new]` | marks the generated row that offers a name the roster does not hold yet |
| `[data-activity-*]` | **B26**'s own family — its 35 hooks are listed in that block's section rather than repeated here |
| `[data-waiting-*]` | **B27**'s own family — its 16 hooks are listed in that block's section rather than repeated here |
| `[data-nav-count]` | on B03's `activity` nav item: the unread count, `hidden` at zero (R12x — see B03) |

---

## i18n hooks

English is the default language; the `中文` option in the **language menu** switches to
Chinese (DESIGN.md §13). Five attributes carry the keys, on every piece of user-visible
copy:

| Hook | Sets |
|---|---|
| `data-i18n` | the element's text |
| `data-i18n-placeholder` | `placeholder` |
| `data-i18n-aria-label` | `aria-label` |
| `data-i18n-title` | `title` |
| `data-i18n-arg` | the `%s` value for any of the four above; it is resolved as a key first, so `column.add` + `status.todo` reads `Add task to To Do` / `在待办中新建任务` |

The catalogue is the in-memory `MESSAGES` object at the top of `app.js` — **282 keys per
language, mirrored 1:1** (verified by set equality, not by eye), never an external file.
Copy `app.js` composes at runtime (toast sentences, list rows, card aria labels, the token
mask) is keyed there too.

**R17 spends exactly one key — `waiting.empty.hint`** (`280 → 281` in each language, `+1`
`data-i18n` seat in the document: `625 → 626`). It is the second line B27.3 was missing (see
B27.3 below); nothing else in the catalogue moves. The mirror copies in `test/**` and `web/**`
are the implementing card's, so at this build they lag the prototype by two names
(`waiting.subtitle` from R15 and this one) while still carrying the two the prototype has
retired (`assignee.clear`, `activity.filter.reset`) — the same intermediate state R15's own
U2 records, and the reason the design-side key count is the one this file states.

**R14 names the third relation kind — `relations.related`** (`281 → 282` in each language;
**no** `data-i18n` seat moves, because the drawer's three `Related` labels are inline and
unhooked — see B09). Unlike R17's round, this one syncs its mirrors **in the same commit**
(`test/web/i18n.catalogue.mjs`, `web/src/i18n/catalogue.mjs`, `STALE_PROSE_COUNTS`,
`design/prototype/README.md` all read 282), so the lag R17 records above is that round's
state, not this build's.

**B27 brought 6 more (R12x)** — `waiting.title` · `waiting.count` · `waiting.reason.question`
· `waiting.reason.blocked` · `waiting.open` · `waiting.empty` — and they are the whole of what
the waiting view reads, apart from the three `time.*` keys it reuses from B26's own round.
`waiting.title` is deliberately the same words as `nav.waiting`: one name for the destination
and the heading over the list.

**B26 brought 50 of those names in (R12x)** — 49 `activity.*` plus `time.minutesAgo` — and
they are the only catalogue the activity view reads: `design/activity/prototype.html`'s
page-local `<script type="application/json" data-activity-i18n>` carrier is **not** part of
the board's document (R-3 — one mechanism per document, or the two drift page by page).
Names the document already held (`nav.*`, `status.*`, `drawer.*`, `time.hoursAgo`,
`time.daysAgo`) are reused rather than restated. The three B09 keys that look adjacent —
`activity.created` / `activity.claimed` / `activity.commented` — keep their sentences: they
serve the drawer's own stream, and the feed reads its verbs from the new `activity.verb.*`
family instead.

Every string the v1.4 footer introduces is in that catalogue:

| Keys | Where |
|---|---|
| `access.theme.aria` | the theme cell's `aria-label` / `title`, one `%s`-template filling in the state in force and the state one press reaches (`applyTheme`) — `Theme: Light. Activate for Dark.` |
| `access.theme.light` · `access.theme.dark` · `access.theme.auto` | the current-value text in the theme cell, **and** the two state names the `access.theme.aria` template fills in (`applyTheme`) |
| `access.lang.open` · `access.lang.group` | the trigger's `aria-label` / `title` and the menu's own label |
| `access.lang.en` · `access.lang.zh` | the two `[data-lang-option]` rows — each language names itself (`English` / `中文`) in both catalogues |
| `access.lang.short.en` · `access.lang.short.zh` | the current-value text in the language trigger (`applyLanguageOptions`) — `EN` / `中文` |
| `toast.themeDark` · `toast.themeLight` · `toast.themeAuto` · `toast.langEn` · `toast.langZh` | what the theme cycle and the language menu report when they act — one toast per mode, plus one per language |

The settings cell needs no key for a label: it has none. Its accessible name is
`access.open`, the same key the panel's own opener always used.

The rewritten B19 carries `access.model.bind` · `access.cidr.note` · `access.cidr.add` ·
`access.cidr.remove` · `access.cidr.value` · `access.model.token`, and since R3 also
`access.cidr.enabled` / `access.cidr.disabled` for the allow-list switch. Rows the whitelist
adds at runtime are authored with the same `data-i18n-aria-label` / `data-i18n-title`
hooks, so the next language switch translates them like any seeded row.

The v1.2 keys the retired switches used (`access.theme` / `access.lang` as switch labels,
`access.lang.en` / `access.lang.zh` as segments, `theme.switchToDark` /
`theme.switchToLight`) are **gone from both dictionaries**, as are the v1.3 dialog keys
(`access.theme.open` · `access.theme.title` · `access.theme.group` · `access.theme.close` ·
`access.lang.title` · `access.lang.close` · `access.settings`) — nothing references any of
them, so the catalogue carries no copy for a surface that no longer exists.

`<html lang>` follows the pick (`en` / `zh-CN`), the `[data-lang-option]` rows move
their `aria-pressed`, and the drawer body — which arrives from an inert `<template>` that
the document-wide pass cannot reach — is translated again when it lands. A language
switch also re-derives everything `app.js` owns, so an open drawer, the list view, the
footer cell and the result counter all change language in place.

Per-column empty-state hints and add-button labels share **one** key pair each and take
their status name through `data-i18n-arg` (`status.backlog`, …) rather than fourteen
separate keys.

**R3 adds thirteen keys**, all mirrored:

| Keys | Where |
|---|---|
| `createTask.field.reporter` | the Reporter field label in B10 |
| `combo.assigneePlaceholder` · `combo.reporterPlaceholder` · `combo.hint` | the two roster controls' placeholder and `title` (B22) |
| `combo.empty` · `combo.new` | what the roster menu says when nothing matches, and the `· new` marker on a name the roster does not hold |
| `md.label` · `md.write` · `md.preview` · `md.split` · `md.hint` | the Markdown editor's mode tabs and its hint (B23) |
| `access.cidr.enabled` · `access.cidr.disabled` | the allow-list switch's two toasts (B19) |

**R4 adds nine keys**, all mirrored:

| Keys | Where |
|---|---|
| `createTask.field.parent` · `createTask.field.parentHint` | the Parent field's label and hint (B24) |
| `createTask.field.depends` · `createTask.field.dependsHint` | the Depends-on field's label and hint (B24) |
| `createTask.optional` | the `Optional` chip beside both relation labels (B10 / B24) |
| `combo.parentPlaceholder` · `combo.dependsPlaceholder` | the two relation inputs' placeholders (B24) |
| `combo.taskHint` · `combo.clear` | the relation inputs' `title`, and the parent clear button's label (B24) |
| `combo.noTasks` | what a relation menu says when the project has no matching task (B24) |

**R5 adds five keys**, all mirrored:

| Keys | Where |
|---|---|
| `createTask.field.labels` · `createTask.field.labelsHint` | the Labels field's label and hint (B25) |
| `combo.labelsPlaceholder` | the label input's placeholder (B25) |
| `combo.noLabels` | what the label menu says when every label it holds is already chosen (B25) |
| `prop.labels` | the drawer's Labels property name (B09 / B25) |

The label field reuses `createTask.optional` for its `Optional` chip and `combo.new` for
the `· new` marker, exactly as B22 and B24 do, so R5 introduces no copy for either.

**R8 adds five keys**, all mirrored:

| Keys | Where |
|---|---|
| `list.columns.title` · `list.columns.status` · `list.columns.assignee` · `list.columns.priority` · `list.columns.revision` | the list header's five new column labels (B08) — `Title` / `标题` · `Status` / `状态` · `Assignee` / `负责人` · `Priority` / `优先级` · `Revision` / `版本` — completing the set `list.columns.identifier` opened |

They name **columns**, so they live under the same `list.columns.*` family as the one
key the header already had; nothing else in the catalogue moves. The header reads them
with the ordinary `data-i18n` hook, so a language switch re-labels all six columns in
place like every other surface.

---

## Consistency items ("一致项")

1. **Every card** carries the identical hook set — a filter, drag or drawer code
   path never needs to special-case a card.
2. **Every column** carries the identical hook set and the identical empty-state block.
3. **Colour is never inline**: components read `--status-color` / `--pri-color`,
   which are set by `[data-status]` / `[data-priority]` attribute rules in
   `src/input.css`. Moving a card updates one attribute and the stripe, the dot and
   the chips follow.
4. **Mono discipline**: every identifier, internal id, session id, version, count,
   timestamp and agent role handle uses `.td-mono` with tabular numerals.
5. **Ids in the document** are unique and only used for `label[for]` /
   `aria-labelledby` / `aria-controls` — never as a styling hook.
6. **No block is hidden by the stylesheet**: `board ↔ list`, drawer, modals, the
   states gallery and the access panel are toggled by the `hidden` attribute or
   `data-state`, so the static document is readable with JavaScript disabled.
7. **One identity model** everywhere: `data-assignee` is always a role handle from
   the table above, `data-assignee-kind` always separates agent from human, and
   `data-agent-platform` always names one of claude / openclaw / codex / pi.
8. **No brand value is hard-coded.** Every component reads `--color-td-*` through
   `--status-color` / `--pri-color`, or takes its shell from daisyUI and its face
   from a token override. A scan for six-digit hex in `src/input.css` returns the
   token block and nothing else, and the only literals left in the markup are the
   two `--color-td-*` references inside the Sentinel Watch mark and its favicon.
9. **Every daisyUI component keeps its hook name.** An element may gain
   `badge` / `avatar` / `tabs` / `progress` / `toggle` / `select` classes, but the
   `data-*` attribute it answers to never moves — which is what let R3 re-shell
   eight components without touching one line of the interaction layer's bindings.
10. **The label control is the roster control, not a parallel one.** It shares
   `comboAccept()`/`makeRoster()` with assignee and reporter, so the `· new` row, the
   upsert-on-use behaviour and the case-insensitive normalisation are the *same code*
   — its hooks are its own (`data-label-*`, one set, no reuse of the assignee or
   relation hooks), and its roster is read off the cards rather than declared, so it
   cannot drift from what the board carries. No block, and no hook, offers to add,
   rename or delete a label.

---

## R17 · The empty-state family reads B12

Terry's 2026-10-13 request (`T-20261013-184102-2`, 需求 E). Measured before this round:
board B12's no-results state opened on the brand mark with a title, a hint and a **Clear
filters** button, while the activity view's two states and the waiting view's one had **no
mark** at all, the waiting state had **only a title**, and all three sat vertically centred
in their containers. This round makes them read the way B12 does, and decides — which none
of them had — *which* empty states carry a clear control.

### The matrix

| View | State | Reachable when | `title` | `hint` | Button |
|---|---|---|---|---|---|
| board (B12) | `no-results` | a filter is in force and nothing survives it | `noResults.title` | `noResults.hint` | `[data-filter-clear]` · `noResults.clear` |
| activity | `project` | the project has no entries and **no filter** is in force | `activity.empty.project.title` | `activity.empty.project.hint` | **none** |
| activity | `filter` | a filter is in force and nothing survives it | `activity.empty.filter.title` | `activity.empty.filter.hint` | `[data-activity-empty-reset]` · `activity.empty.filter.reset` |
| waiting | `queue-empty` | the queue is empty | `waiting.empty` | **`waiting.empty.hint`** (new, R17) | **none** |

### The three decisions, and why

- **The project state gets no button.** Its definition is "nothing has happened and no filter
  is narrowing anything". A *Clear filters* control there would point at a filter that is not
  in force — pressing it would do nothing, which is the definition of a dead control. B12
  earns its Clear because its state is the *other* one: a filter really is in force
  (`shown === 0` under a filter). So `project` = title + hint, and the pair is what tells the
  two states apart.
- **The filter state keeps the button it already had.** `[data-activity-empty-reset]` /
  `activity.empty.filter.reset` is the inline affordance R15 ③ explicitly left standing when
  the bar's own *Reset* became B04's Clear (`[data-filter-clear]` / `filters.clear`): one
  control family, two bars, and a second affordance in a second place. This round changes
  neither its hook nor its key — it only confirms the matrix line that says the filter state
  is the one that has a button.
- **The waiting state gets a second line.** It carried one line where the family carries two,
  so a reader learnt what was *not* there without learning what would be. `waiting.empty.hint`
  names the three reasons the queue collects (blocked / in review / handed off) and stops —
  this view has no filters, so it promises no control.

### What every state in the family now shares

- The brand mark first: `svg.td-logo.td-logo-lg` — 28×28, the two lead meerkats at
  `--color-td-ink-3` and the on-duty sentinel plus its watch signal at `--color-td-accent`.
  No new size and no new colour; the mark is the same one B12 draws.
- **Each mask id is unique in its own document** — the mark's face knockout is `<mask id>` and
  a repeated id silently re-points every reference at the last one declared. The four *large*
  marks are `face-knockout-a-lg` (B12) · `-b-lg` (activity project) · `-c-lg` (activity filter)
  · `-d-lg` (waiting), in the document each belongs to.
- The `.td-empty-lg` size, so the title and hint land at 14px / 12px and the gap at 12px on
  every one of them (B12's own copy is unchanged).
- The block stands at the **top** of its container. `.td-activity-empty` loses
  `margin: auto 12px` for `margin: 0 12px`, and `.td-waiting-empty` loses
  `align-self: center` + `margin: auto 0` for `margin: 0 auto` — R17 kept a 100% / 420px cap
  there, because it is the only box in the main area and a dashed rule stretched across
  1300px is the shape of a drop target, not of an answer. **That cap is withdrawn
  (2026-10-15):** the waiting block is `flex: none` + `width: 100%` like B12's, since the
  queue's own header and rows span the view and the box standing in for them has to span it
  too. Nothing else about either rule moves.

The activity view's own design page (`design/activity/`) carries the same two states and the
same rules in its scoped `<style>`; it is edited in step, and its machine check —
`node design/activity/check-activity.mjs`, 209 assertions — is the round's regression gate.
(R17 landed it at 194; T-20261013-184456 aligned the page's filter bar to R15 ①/③ and added
the family's 15 assertions — `S1.5`–`S1.8b`, `R7.0`, `R2.4a`–`R2.4c`, `R2.10a`–`R2.12`.)

**"At the top" is read after layout, not off the declaration.** R17's third decision is a
*layout* fact, and the check now measures it as one: `flow-gap` (the container is given 240px
more height and the block must not move — a device that splits free space, `margin: auto` or a
container's `justify-content: center`, moves it by half that) and `not-v-centred` (there must
be decisively more free space below the block than above it — the reading that catches a *fixed*
post-layout offset, which the flow-gap probe cannot see), plus `under-header` for B27.3's state,
whose flow's first stop is the queue's header. All three are read from `getBoundingClientRect`,
over all three states at all five widths, on the board document and once on the activity one.
The declaration guards (`S11.7`–`S11.9`) stay, but only as what they are: they read one rule
body's text, so they cannot see a centring that arrives from another rule. Why the declaration
could not carry this claim — `getComputedStyle` resolves an auto margin to its used px value, so
a re-centred block still reports `marginTop !== "auto"` — and the measured negative runs are in
`design/activity/DESIGN-activity.md` §11.1.
