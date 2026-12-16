/* ============================================================================
   MeerkatTaskPanel v1 prototype — interaction layer
   ----------------------------------------------------------------------------
   jQuery (slim build) only. Every binding uses `$(...).on(...)` with `data-*`
   hooks; no bare document.querySelector / addEventListener anywhere.
   No network, no storage, no tokens — this file is a pure static prototype.
   Interaction map: design-spec §6 (I1–I12).
   ========================================================================== */
(function ($) {
  "use strict";

  /* ------------------------------------------------------------------ data */

  var STATUSES = [
    "backlog",
    "todo",
    "in_progress",
    "in_review",
    "blocked",
    "done",
    "canceled",
  ];

  var PROJECT_PREFIX = {
    MeerkatTaskPanel: "TD",
    Orchestrator: "ORC",
    "Site Refresh": "SR",
  };

  /* In-memory message catalogue. English is the default language and `zh`
     mirrors every key; the catalogue lives in this file and is never fetched.
     Keys are the same namespace the markup carries in `data-i18n`, so the
     static copy and the copy `app.js` generates translate together. `%s`
     placeholders are filled positionally by text(). */
  var MESSAGES = {
    en: {
      /* chrome */
      "app.title": "MeerkatTaskPanel — Board",
      "app.brand": "MeerkatTaskPanel",
      "app.tagline": "Agent Task Collaboration",
      "project.new": "New project…",
      "topbar.search.label": "Search tasks",
      "topbar.search.placeholder": "Search tasks, #ID, labels…",
      "topbar.filters": "Toggle filters",
      "topbar.view": "View",
      "topbar.view.board": "Board",
      "topbar.view.list": "List",
      "topbar.live": "Live",
      "topbar.revision.title": "Global revision",
      "topbar.newTask": "New task",
      "nav.label": "Views",
      "nav.board": "Board",
      "nav.list": "List",
      "nav.activity": "Activity",
      "nav.waiting": "Waiting on me",
      "sidebar.projects": "Projects",
      "sidebar.agents": "Active agents",
      "sidebar.legend": "Legend",
      "sidebar.states": "States",
      "presence.running": "running",
      "presence.idle": "idle",
      /* filters */
      "filters.label": "Filters",
      "filters.assignee": "Assignee",
      "filters.assignee.all": "Assignee: All",
      "filters.assignee.me": "Assignee: Me",
      "filters.assignee.human": "Assignee: Human",
      "filters.assignee.agent": "Assignee: Agent",
      "filters.assigneeOption": "Assignee: %s",
      "filters.assigneeSearch": "Filter assignees…",
      /* R13 修订（Terry 2026-10-13 · 决定甲）— `assignee.clear` is withdrawn with
         the `✕` it named: the removal path is the control's own `Assignee: All`
         row, which already has a seat of its own (`filters.assignee.all`), so the
         round adds no key and gives one back (281 → 280 in both languages). */
      "filters.priority": "Priority",
      "filters.priority.all": "Priority: All",
      "filters.priority.urgent": "Priority: Urgent",
      "filters.priority.high": "Priority: High",
      "filters.priority.medium": "Priority: Medium",
      "filters.priority.low": "Priority: Low",
      "filters.priority.none": "Priority: None",
      "filters.labelLabel": "Label",
      "filters.label.all": "Label: All",
      "filters.labelSearch": "Filter labels…",
      "filters.labelOption": "Label: %s",
      "filters.status": "Status",
      "filters.status.all": "Status: All",
      "filters.statusOption": "Status: %s",
      "filters.statusMore": "+%s",
      "filters.kind": "Kind",
      "filters.kind.all": "Kind: All",
      "filters.kind.task": "Kind: Task",
      "filters.kind.epic": "Kind: Epic",
      "filters.kind.evolution": "Kind: Evolution",
      "filters.clear": "Clear",
      "filters.count.initial": "13 tasks",
      "filters.count.one": "1 task",
      "filters.count.many": "%s tasks",
      "filters.count.filtered": "showing %s of %s",
      /* status + priority vocabulary */
      "status.backlog": "Backlog",
      "status.todo": "To Do",
      "status.in_progress": "In Progress",
      "status.in_review": "In Review",
      "status.blocked": "Blocked",
      "status.done": "Done",
      "status.canceled": "Canceled",
      /* the fourth card kind; `task` is the default and stays unmarked */
      "kind.evolution": "Evolution",
      "priority.urgent": "Urgent",
      "priority.high": "High",
      "priority.medium": "Medium",
      "priority.low": "Low",
      "priority.none": "None",
      /* columns + cards */
      "column.add": "Add task to %s",
      "column.empty.title": "No tasks",
      "column.empty.hint": "Drop a card here to move it to %s.",
      "column.empty.add": "Add",
      "card.moveTo": "Move to",
      "card.move": "Move %s to another column",
      "noResults.title": "No tasks match your filters",
      "noResults.hint": "Adjust the search or clear the filters to see the full board.",
      "noResults.clear": "Clear filters",
      /* list */
      "list.label": "Task list",
      "list.loading": "Loading tasks",
      "list.columns.identifier": "ID",
      "list.columns.title": "Title",
      "list.columns.status": "Status",
      "list.columns.assignee": "Assignee",
      "list.columns.priority": "Priority",
      "list.columns.revision": "Revision",
      "list.emptyRow": "No task in this project",
      /* detail drawer */
      "drawer.properties": "Properties",
      "drawer.close": "Close details",
      "prop.status": "Status",
      "prop.priority": "Priority",
      "prop.priorityValue": "Priority: %s",
      "prop.assignee": "Assignee",
      "prop.reporter": "Reporter",
      "prop.project": "Project",
      "prop.labels": "Labels",
      "prop.id": "ID",
      "prop.version": "Version",
      "drawer.description": "Description",
      "description.none": "No description yet.",
      "drawer.relations": "Relations",
      "relations.parent": "Parent",
      "relations.blocks": "Blocks",
      "relations.related": "Related",
      "relations.none": "No relations",
      "drawer.session": "Agent session",
      "session.id": "Session",
      /* TP-0415 · B16 — the session telemetry strip's four rows and their states. */
      "drawer.session.model": "Model",
      "drawer.session.modelsMore": "+%s",
      "drawer.session.tokens": "Tokens",
      "drawer.session.tokensIn": "in",
      "drawer.session.tokensOut": "out",
      "drawer.session.tokensCached": "cached",
      "drawer.session.duration": "Time",
      "drawer.session.durationActive": "active",
      "drawer.session.durationLastTurn": "last turn",
      "drawer.session.durationLastActive": "last active",
      "drawer.session.durationSince": "since",
      "drawer.session.skills": "Skills",
      "drawer.session.skillsInjected": "injected",
      "drawer.session.skillsOpener": "opener",
      "drawer.session.skillsInvoked": "invoked",
      "drawer.session.skillsRead": "read",
      "drawer.session.skillsPartial": "read (partial)",
      "drawer.session.skillsSubagent": "subagent",
      "drawer.session.skillsNotExhaustive": "Observed from runtime events — not exhaustive.",
      "drawer.session.notReported": "not reported by the runtime",
      "drawer.session.routedVia": "routed %s",
      "drawer.resume": "Resume",
      "drawer.attachments": "Attachments",
      "attachments.none": "No attachments",
      "drawer.comments": "Comments",
      "comment.human": "human",
      "comment.agent": "agent",
      "comment.decision": "decision",
      "comment.author": "human",
      "comment.now": "just now",
      "drawer.comment": "Comment",
      "drawer.commentPlaceholder": "Write a comment…",
      "drawer.commentHint": "Comments are recorded in the activity log.",
      "drawer.submit": "Submit",
      /* T-20261014-212017-3 · E-1 — the drawer's four edit affordances. The
         catalogue is mirrored byte for byte by test/web/i18n.catalogue.mjs and
         web/src/i18n/catalogue.mjs, so these six are the whole of the new
         vocabulary (Elon's ruling: at most six). */
      "drawer.save": "Save",
      "drawer.upload": "Upload",
      "drawer.editDescription": "Edit description",
      "drawer.attachDownload": "Download",
      "drawer.attachRemove": "Remove",
      "drawer.readonly": "Read-only",
      "drawer.activity": "Activity",
      "activity.created": "created this task",
      "activity.claimed": "claimed the task",
      "activity.commented": "commented",
      "time.hoursAgo": "%sh ago",
      "time.daysAgo": "%sd ago",
      /* evolution — the brief, its round budget and the item list the
         Acceptance tab renders (criteria text, method chip, met-round).
         `evo.rounds.*` / `evo.cards.*` are the units: `text()` has no plural
         machinery, so the one place a count is a word picks its own form. */
      "evo.title": "Evolution",
      "evo.goal": "Goal",
      "evo.progress": "Progress",
      "evo.criteria": "Criteria",
      "evo.criteriaMet": "%s of %s criteria met",
      "evo.round": "Round %s of %s",
      "evo.roundN": "Round %s",
      "evo.rounds.one": "%s round",
      "evo.rounds.many": "%s rounds",
      "evo.cards.one": "%s card",
      "evo.cards.many": "%s cards",
      "evo.checkpoint": "Checkpoint",
      "evo.everyRounds": "Every %s",
      "evo.increment": "Increment",
      "evo.incrementLabel": "Increment",
      "evo.status.met": "Met",
      "evo.status.partial": "Partial",
      "evo.status.notMet": "Not met",
      "evo.status.pending": "Not evaluated",
      "evo.eval.review": "review",
      "evo.eval.command": "command",
      "evo.budget": "Budget",
      "evo.maxRounds": "Safety cap",
      "evo.frozenLabel": "Frozen",
      "evo.history": "Earlier increments",
      /* modals */
      "createTask.title": "New task",
      "createTask.field.description": "Describe the work",
      "createTask.textHint": "Say what should be true when this is done…",
      "createTask.intakeHint": "The supervisor hands this to the director, which files the cards onto the board.",
      "createTask.examples": "Examples",
      "createTask.example.simple": "Fix the blank board after sign-in at the highest priority.",
      "createTask.example.medium": "After the filter-bar refactor lands, add label filtering to the board.",
      "createTask.example.complex": "Ship the intake composer: Linus implements it, then Turing writes and runs the regression tests once the implementation is delivered.",
      "createTask.field.project": "Project",
      /* The two roster controls: free text, fuzzy match, no roster editor. */
      "combo.assigneePlaceholder": "Search or type a new name…",
      "combo.reporterPlaceholder": "Search or type a new name…",
      "combo.empty": "No match — a new name is saved when you use it.",
      "combo.new": "· new",
      /* The label control: the same free-text mode, many per task. */
      "combo.labelsPlaceholder": "Search or type a new label…",
      "combo.noLabels": "No matching label — type a new one.",
      "combo.hint": "Up and down to choose, Enter to accept, Escape to dismiss.",
      /* The two relation controls pick from the project's existing tasks. */
      "combo.parentPlaceholder": "Search project tasks…",
      "combo.dependsPlaceholder": "Add a prerequisite…",
      "combo.noTasks": "No matching task in this project.",
      "combo.clear": "Clear",
      "combo.taskHint": "Up and down to choose, Enter to accept, Escape to dismiss.",
      /* Markdown editor chrome. */
      "md.label": "Markdown view",
      "md.write": "Write",
      "md.preview": "Preview",
      "md.split": "Split",
      "md.hint": "Markdown · rendered locally",
      "createTask.option.owner": "Terry · owner",
      "createTask.submit": "Hand to the team",
      "createProject.title": "New project",
      "createProject.field.name": "Name",
      "createProject.field.prefix": "Identifier prefix",
      "createProject.field.prefixHint": "Up to four characters, for example TD.",
      "createProject.field.description": "Description",
      "createProject.submit": "Create project",
      "modal.cancel": "Cancel",
      "modal.close": "Close",
      /* states gallery */
      "states.title": "UI states",
      "states.close": "Close the states preview",
      "states.loading": "Loading",
      "states.loadingNote": "Skeleton placeholders hold the row height until data settles.",
      "states.emptyColumn": "Empty column",
      "states.emptyColumnNote": "An empty column stays a drop target.",
      "states.emptyResults": "No results",
      "states.emptyResultsNote": "Shown when the active filters match nothing.",
      "states.error": "Error",
      "states.errorNote": "Raised when the board cannot be loaded.",
      "states.toasts": "Toasts",
      "states.toastsNote": "Operation feedback, dismissed after 2.5 seconds.",
      /* error state */
      "error.title": "Could not load tasks",
      "error.hint": "The board did not respond. Check the connection and try again.",
      "error.retry": "Retry",
      /* toasts */
      "toast.moved": "Moved",
      "toast.commented": "Comment added",
      "toast.created": "Created",
      "toast.intakeAccepted": "Received — the director is filing the cards",
      "toast.intakeConsumed": "Cards created:",
      "toast.intakeFailed": "Could not file cards:",
      "toast.projectCreated": "Created project",
      "toast.projectSwitched": "Switched to project",
      "toast.copied": "Copied to clipboard",
      "toast.filtersCleared": "Filters cleared",
      "toast.themeDark": "Dark theme on",
      "toast.themeLight": "Light theme on",
      "toast.themeAuto": "Auto theme on — following the system",
      "toast.resume": "Resuming agent session",
      "toast.linked": "Opened linked task",
      "toast.activity": "Board revision",
      "toast.reloaded": "Tasks reloaded",
      "toast.langEn": "Switched to English",
      "toast.langZh": "Switched to Chinese",
      "toast.tokenCopied": "Token copied",
      "toast.tokenReset": "Token reset",
      "toast.sample.info": "Switched to project Orchestrator",
      "toast.sample.success": "Moved TD-128 → Done",
      "toast.sample.danger": "TD-118 is blocked",
      /* sidebar footer — three equal cells, one affordance each.
         The theme cell is a three-state cycle, so its label names the state in
         force and the state one press reaches: `Theme: Light. Activate for
         Dark.` The three state names are the same keys the visible label uses. */
      "access.theme.aria": "Theme: %s. Activate for %s.",
      "access.theme.light": "Light",
      "access.theme.dark": "Dark",
      "access.theme.auto": "Auto",
      "access.lang.open": "Choose language",
      "access.lang.group": "Choose a language",
      "access.lang.en": "English",
      "access.lang.zh": "中文",
      "access.lang.short.en": "EN",
      "access.lang.short.zh": "中文",
      /* access + token settings */
      "access.open": "Access and token settings",
      "access.title": "Access",
      "access.close": "Close access settings",
      "access.model.bind": "Binds to 0.0.0.0 by default — reachable from other devices on the network.",
      "access.model.token": "Requests from outside localhost must present the token.",
      "access.cidr.note": "Allowed source ranges (CIDR). Traffic outside these ranges is rejected.",
      "access.cidr.enabled": "IP allow-list in force",
      "access.cidr.disabled": "IP allow-list is off",
      "access.cidr.add": "Add allowed range",
      "access.cidr.remove": "Remove this range",
      "access.cidr.value": "Allowed source range",
      "access.token.title": "Access token",
      "access.token.reveal": "Reveal token",
      "access.token.hide": "Hide token",
      "access.token.copy": "Copy token",
      "access.token.reset": "Reset token",
      "access.token.generated": "Generated randomly at install time.",
      "access.token.private": "Keep it private — do not share publicly.",
      /* R12x · the Activity view (B26). The design's catalogue moves in here so the
         page carries one dictionary, not two: every key below is the design's own copy
         (`design/activity/DESIGN-activity.md` §9.2), byte for byte. Names that already
         existed above — `nav.*`, `status.*`, `drawer.*`, `time.hoursAgo` / `time.daysAgo`
         — are reused and deliberately not repeated. `activity.created` / `claimed` /
         `commented` are left as they are: they serve B09's stream and read as whole
         sentences, which is not this feed's shape. */
      "time.minutesAgo": "%sm ago",
      "activity.title": "Activity",
      "activity.subtitle": "What happened, and what is waiting for you.",
      "activity.navCount": "%s unread",
      "activity.open": "Open %s",
      "activity.markRead": "Mark all read",
      "activity.unread": "New since your last visit",
      "activity.burstCount": "%s changes folded",
      "activity.more": "Load older",
      "activity.day.today": "Today",
      "activity.day.yesterday": "Yesterday",
      "activity.filter.actor.label": "Actor",
      "activity.filter.actor.all": "Anyone",
      "activity.filter.actor.human": "Humans",
      "activity.filter.actor.agent": "Agents",
      "activity.filter.event.label": "Event",
      "activity.filter.event.all": "All events",
      "activity.filter.event.status": "Status",
      "activity.filter.event.comment": "Comments",
      "activity.filter.event.delivery": "Delivery",
      "activity.filter.task.label": "Task",
      "activity.filter.task.all": "All tasks",
      "activity.filter.count": "%s entries",
      "activity.verb.created": "created",
      "activity.verb.claimed": "claimed",
      "activity.verb.status": "moved",
      "activity.verb.commented": "commented on",
      "activity.verb.delivered": "reported on",
      "activity.verb.attached": "attached a file to",
      "activity.verb.linked": "linked",
      "activity.verb.label": "labelled",
      "activity.verb.assignee": "reassigned",
      "activity.verb.updated": "updated",
      "activity.detail.changes": "Changes",
      "activity.detail.status": "Status",
      "activity.detail.labels": "Labels",
      "activity.detail.assignee": "Assignee",
      "activity.detail.attachment": "Attachment",
      "activity.detail.relation": "Relation",
      "activity.detail.comment": "Comment",
      "activity.detail.delivery": "Delivery",
      "activity.detail.created": "Created",
      "activity.detail.claimed": "Claim",
      "activity.detail.reason": "Reason",
      "activity.empty.project.title": "Nothing has happened yet",
      "activity.empty.project.hint": "Create a task, or wait for an agent to claim one — the first entry appears here.",
      "activity.empty.filter.title": "No activity matches these filters",
      "activity.empty.filter.hint": "Widen the filters to see the full log.",
      "activity.empty.filter.reset": "Reset filters",
      /* R12x · the Waiting view (B27). `waiting.title` is deliberately the same
         words as `nav.waiting`: the destination and the heading are one name.
         The reason chips read as the *state of the item*, not as an action, which
         is what keeps them short in both languages. */
      "waiting.title": "Waiting on me",
      "waiting.subtitle": "Only what needs your reply, sign-off or acceptance — across all projects, oldest first.",
      "waiting.count": "%s waiting on you",
      "waiting.scope": "All %s projects",
      "waiting.tabs.label": "Filter by type",
      "waiting.tab.all": "All",
      "waiting.group.question": "Awaiting reply",
      "waiting.group.blocked": "Awaiting decision",
      "waiting.group.acceptance": "Awaiting acceptance",
      "waiting.group.question.hint": "Agent asked a question — card is paused until you answer",
      "waiting.group.blocked.hint": "Decision blocked — waiting for your confirmation to continue",
      "waiting.group.acceptance.hint": "Delivered — waiting for your acceptance to land",
      "waiting.reply.placeholder": "Reply to %s…",
      "waiting.reply.send": "Send",
      "waiting.rail.title": "Board pulse",
      "waiting.rail.counts": "%s active · %s in review",
      "waiting.rail.foot": "Board now: %s active · %s in review · %s todo · %s blocked",
      "waiting.rail.ageHint": "Wait thresholds: >12h amber, >72h red.",
      "waiting.duty.label": "Duty board",
      "waiting.duty.nums": "%s active · %s in review · %s todo",
      "waiting.duty.idle": "Idle · no active cards",
      "waiting.reason.question": "Question",
      "waiting.reason.blocked": "Blocked",
      "waiting.reason.acceptance": "Ready for acceptance",
      "waiting.open": "Open %s",
      "waiting.empty": "All clear — nothing waiting on you",
      /* The second line the state was missing: B12's empty states read as a
         title plus a hint, and one line alone says what is not there without
         saying what would be. Re-pinned in TP-0661 to introduce the duty board
         beneath it. */
      "waiting.empty.hint": "Duty board below shows what every project is moving right now.",
      /* Active-agents design round (TP-0613) · B28's dictionary. The nav name
         and the heading are one name, as `waiting`'s are. The five strip
         labels are also the runs table's column words where the two overlap
         (outcome / duration / cost), so a metric is called the same thing in
         the roster row and in the run row under it. An em dash cell explains
         itself through `agents.runs.empty` (a role with no runs in the
         window) or the session strip's own not-reported wording, never
         through a zero. */
      "nav.agents": "Agents",
      "agents.title": "Agents",
      "agents.subtitle": "Each role's last 7 days: turns, outcomes, duration and cost.",
      "agents.metric.turns": "Turns",
      "agents.metric.outcome": "Outcome",
      "agents.metric.duration": "Duration",
      "agents.metric.cost": "Cost",
      "agents.metric.lastActive": "Last active",
      "agents.runs.title": "Recent runs",
      "agents.runs.unselected": "Select a role to see its recent runs.",
      "agents.runs.empty": "No runs from %s in the last 7 days.",
      "agents.run.outcome.running": "Running",
      "agents.run.outcome.completed": "Completed",
      "agents.run.outcome.failed": "Failed",
      "agents.runs.col.started": "Started",
      /* TP-0747 · B28 — Agents sub-tabs and LLM routing rules editor. */
      "agents.tabs.label": "Agents sections",
      "agents.tab.overview": "Overview",
      "agents.tab.routing": "Routing rules",
      "routing.platforms.label": "Platform model catalogs",
      "routing.platforms.modelsCount": "%s models",
      "routing.platforms.unavailable": "CLI unavailable or not logged in — model catalog not reported",
      "routing.platforms.unreported": "Not reported",
      "routing.rules.title": "Ordered routing rules",
      "routing.rules.subtitle": "Evaluated top to bottom. First match wins; pure Role/Kind/Label rules skip LLM calls.",
      "routing.rules.add": "Add rule",
      "routing.rules.limit": "%s / %s rules",
      "routing.rule.enable": "Enable rule",
      "routing.rule.rolesLabel": "Roles",
      "routing.rule.allRoles": "All roles",
      "routing.rule.kindsLabel": "Kinds",
      "routing.rule.allKinds": "All kinds",
      "routing.rule.promptLabel": "Semantic condition",
      "routing.rule.promptOptional": "Optional: narrow by natural-language task traits (blank matches all in 0ms)",
      "routing.rule.promptRequired": "Describe matching task traits in natural language (required when no Role/Kind/Label is picked)",
      "routing.rule.platformLabel": "Target platform",
      "routing.rule.platformAuto": "Auto",
      "routing.rule.modelLabel": "Target model",
      "routing.rule.modelPlaceholder": "Pick a reported model or enter a custom ID",
      "routing.rule.customModel": "Use custom model ID",
      "routing.rule.moveUp": "Move rule up",
      "routing.rule.moveDown": "Move rule down",
      "routing.rule.delete": "Delete rule",
      "routing.rule.empty": "No routing rules configured. All dispatches use the role's default platform and CLI model.",
      "routing.default.tag": "Fallback",
      "routing.default.desc": "Unmatched tasks fall back to the role's preferred available platform and its CLI default model.",
      "routing.draft.clean": "All changes saved",
      "routing.draft.dirty": "Unsaved changes",
      "routing.draft.discard": "Discard",
      "routing.draft.invalidCondition": "Pick at least one Role, Kind, or Label, or enter a natural-language condition.",
      "routing.draft.invalidModel": "Model ID must be 1–128 safe characters and must not begin with '-'.",
      "routing.save": "Save routing rules",
      "routing.savedToast": "Routing rules saved",
      "routing.bootstrap.action": "Initialize recommended rules",
      "routing.bootstrap.hint": "Collect online agents, discovered roles, and reported models to generate an initial rule set.",
      "routing.bootstrap.manual": "Add rule manually",
      "routing.bootstrap.pending": "Collecting agents, roles & models and generating recommended routing rules…",
      "routing.bootstrap.pendingSlow": "Still waiting for the local supervisor. Ensure the loop is running, or cancel to add rules manually.",
      "routing.bootstrap.cancel": "Cancel",
      "routing.bootstrap.retry": "Retry initialization",
      "routing.bootstrap.failed": "Initialization failed",
      "routing.bootstrap.completedToast": "Generated %s recommended routing rules",
      "routing.bootstrap.canceledToast": "Routing initialization canceled",
      "routing.bootstrap.rulesNotEmpty": "Routing rules already exist. Clear saved rules first to run one-click initialization.",
    },
    zh: {
      /* chrome */
      "app.title": "MeerkatTaskPanel — 看板",
      "app.brand": "MeerkatTaskPanel",
      "app.tagline": "Agent 任务协作面板",
      "project.new": "新建项目…",
      "topbar.search.label": "搜索任务",
      "topbar.search.placeholder": "搜索任务、#ID、标签…",
      "topbar.filters": "显示或隐藏筛选栏",
      "topbar.view": "视图",
      "topbar.view.board": "看板",
      "topbar.view.list": "列表",
      "topbar.live": "实时",
      "topbar.revision.title": "全局修订号",
      "topbar.newTask": "新建任务",
      "nav.label": "视图导航",
      "nav.board": "看板",
      "nav.list": "列表",
      "nav.activity": "动态",
      "nav.waiting": "等你处理",
      "sidebar.projects": "项目",
      "sidebar.agents": "活跃 Agent",
      "sidebar.legend": "图例",
      "sidebar.states": "状态总览",
      "presence.running": "运行中",
      "presence.idle": "空闲",
      /* filters */
      "filters.label": "筛选",
      "filters.assignee": "负责人",
      "filters.assignee.all": "负责人：全部",
      "filters.assignee.me": "负责人：我",
      "filters.assignee.human": "负责人：人类",
      "filters.assignee.agent": "负责人：Agent",
      "filters.assigneeOption": "负责人：%s",
      "filters.assigneeSearch": "筛选负责人…",
      "filters.priority": "优先级",
      "filters.priority.all": "优先级：全部",
      "filters.priority.urgent": "优先级：紧急",
      "filters.priority.high": "优先级：高",
      "filters.priority.medium": "优先级：中",
      "filters.priority.low": "优先级：低",
      "filters.priority.none": "优先级：无",
      "filters.labelLabel": "标签",
      "filters.label.all": "标签：全部",
      "filters.labelSearch": "筛选标签…",
      "filters.labelOption": "标签：%s",
      "filters.status": "状态",
      "filters.status.all": "状态：全部",
      "filters.statusOption": "状态：%s",
      "filters.statusMore": "+%s",
      "filters.kind": "类型",
      "filters.kind.all": "类型：全部",
      "filters.kind.task": "类型：任务",
      "filters.kind.epic": "类型：Epic",
      "filters.kind.evolution": "类型：持续改进",
      "filters.clear": "清除",
      "filters.count.initial": "13 个任务",
      "filters.count.one": "1 个任务",
      "filters.count.many": "%s 个任务",
      "filters.count.filtered": "显示 %s / 共 %s",
      /* status + priority vocabulary */
      "status.backlog": "待排期",
      "status.todo": "待办",
      "status.in_progress": "进行中",
      "status.in_review": "待验收",
      "status.blocked": "已阻塞",
      "status.done": "已完成",
      "status.canceled": "已取消",
      "kind.evolution": "持续改进",
      "priority.urgent": "紧急",
      "priority.high": "高",
      "priority.medium": "中",
      "priority.low": "低",
      "priority.none": "无",
      /* columns + cards */
      "column.add": "在%s中新建任务",
      "column.empty.title": "暂无任务",
      "column.empty.hint": "把卡片拖到这里，即可移动到%s。",
      "column.empty.add": "添加",
      "card.moveTo": "移动到",
      "card.move": "把 %s 移动到其他列",
      "noResults.title": "没有符合筛选条件的任务",
      "noResults.hint": "调整搜索条件或清除筛选，即可看到完整看板。",
      "noResults.clear": "清除筛选",
      /* list */
      "list.label": "任务列表",
      "list.loading": "正在加载任务",
      "list.columns.identifier": "ID",
      "list.columns.title": "标题",
      "list.columns.status": "状态",
      "list.columns.assignee": "负责人",
      "list.columns.priority": "优先级",
      "list.columns.revision": "版本",
      "list.emptyRow": "该项目暂无任务",
      /* detail drawer */
      "drawer.properties": "属性",
      "drawer.close": "关闭详情",
      "prop.status": "状态",
      "prop.priority": "优先级",
      "prop.priorityValue": "优先级：%s",
      "prop.assignee": "负责人",
      "prop.reporter": "创建人",
      "prop.project": "项目",
      "prop.labels": "标签",
      "prop.id": "内部 ID",
      "prop.version": "版本",
      "drawer.description": "描述",
      "description.none": "暂无描述。",
      "drawer.relations": "关联",
      "relations.parent": "父任务",
      "relations.blocks": "阻塞",
      "relations.related": "关联",
      "relations.none": "暂无关联",
      "drawer.session": "Agent 会话",
      "session.id": "会话",
      /* TP-0415 · B16 —— 会话遥测条四行与其状态。 */
      "drawer.session.model": "模型",
      "drawer.session.modelsMore": "+%s",
      "drawer.session.tokens": "Token",
      "drawer.session.tokensIn": "输入",
      "drawer.session.tokensOut": "输出",
      "drawer.session.tokensCached": "缓存",
      "drawer.session.duration": "时间",
      "drawer.session.durationActive": "活跃",
      "drawer.session.durationLastTurn": "上轮",
      "drawer.session.durationLastActive": "最后活跃",
      "drawer.session.durationSince": "始于",
      "drawer.session.skills": "技能",
      "drawer.session.skillsInjected": "注入",
      "drawer.session.skillsOpener": "开场加载",
      "drawer.session.skillsInvoked": "调用",
      "drawer.session.skillsRead": "读取",
      "drawer.session.skillsPartial": "读取（部分）",
      "drawer.session.skillsSubagent": "子代理",
      "drawer.session.skillsNotExhaustive": "来自运行时事件，可能不完整。",
      "drawer.session.notReported": "运行时未上报",
      "drawer.session.routedVia": "命中规则 %s",
      "drawer.resume": "继续会话",
      "drawer.attachments": "附件",
      "attachments.none": "暂无附件",
      "drawer.comments": "评论",
      "comment.human": "人类",
      "comment.agent": "Agent",
      "comment.decision": "决策",
      "comment.author": "人类",
      "comment.now": "刚刚",
      "drawer.comment": "发表评论",
      "drawer.commentPlaceholder": "写下评论…",
      "drawer.commentHint": "评论会记录到活动流中。",
      "drawer.submit": "提交",
      "drawer.save": "保存",
      "drawer.upload": "上传",
      "drawer.editDescription": "编辑描述",
      "drawer.attachDownload": "下载",
      "drawer.attachRemove": "移除",
      "drawer.readonly": "只读",
      "drawer.activity": "活动",
      "activity.created": "创建了任务",
      "activity.claimed": "认领了任务",
      "activity.commented": "发表了评论",
      "time.hoursAgo": "%s 小时前",
      "time.daysAgo": "%s 天前",
      "evo.title": "持续改进",
      "evo.goal": "目标",
      "evo.progress": "进度",
      "evo.criteria": "判据",
      "evo.criteriaMet": "已达成 %s / %s 条判据",
      "evo.round": "第 %s 轮 / 共 %s 轮",
      "evo.roundN": "第 %s 轮",
      "evo.rounds.one": "%s 轮",
      "evo.rounds.many": "%s 轮",
      "evo.cards.one": "%s 张卡",
      "evo.cards.many": "%s 张卡",
      "evo.checkpoint": "检查点",
      "evo.everyRounds": "每 %s",
      "evo.increment": "本轮增量",
      "evo.incrementLabel": "增量",
      "evo.status.met": "已达成",
      "evo.status.partial": "部分达成",
      "evo.status.notMet": "未达成",
      "evo.status.pending": "未评估",
      "evo.eval.review": "评审",
      "evo.eval.command": "命令",
      "evo.budget": "预算",
      "evo.maxRounds": "安全上限",
      "evo.frozenLabel": "已冻结",
      "evo.history": "历史增量",
      /* modals */
      "createTask.title": "新建任务",
      "createTask.field.description": "描述要做的事",
      "createTask.textHint": "一句话说明完成时应该是什么样……",
      "createTask.intakeHint": "提交后由 supervisor 交给 director 拆成任务卡，卡片会出现在看板上。",
      "createTask.examples": "示例",
      "createTask.example.simple": "修复登录后看板偶发空白的问题，设为最高优先级。",
      "createTask.example.medium": "等筛选栏重构完成后，给看板加标签筛选。",
      "createTask.example.complex": "实现需求投递框：由 Linus 开发，交付后由 Turing 编写并执行回归测试。",
      "createTask.field.project": "项目",
      "combo.assigneePlaceholder": "搜索或输入新姓名…",
      "combo.reporterPlaceholder": "搜索或输入新姓名…",
      "combo.empty": "无匹配——使用时将保存为新姓名。",
      "combo.new": "· 新",
      "combo.labelsPlaceholder": "搜索或输入新标签…",
      "combo.noLabels": "无匹配标签——输入新标签。",
      "combo.hint": "↑↓ 选择，Enter 确认，Esc 关闭。",
      "combo.parentPlaceholder": "搜索项目内任务…",
      "combo.dependsPlaceholder": "添加前置任务…",
      "combo.noTasks": "该项目中没有匹配的任务。",
      "combo.clear": "清除",
      "combo.taskHint": "↑↓ 选择，Enter 添加，Esc 关闭。",
      "md.label": "Markdown 视图",
      "md.write": "编辑",
      "md.preview": "预览",
      "md.split": "分栏",
      "md.hint": "Markdown · 本地渲染",
      "createTask.option.owner": "Terry · 所有者",
      "createTask.submit": "交给团队",
      "createProject.title": "新建项目",
      "createProject.field.name": "名称",
      "createProject.field.prefix": "标识前缀",
      "createProject.field.prefixHint": "最多四个字符，例如 TD。",
      "createProject.field.description": "描述",
      "createProject.submit": "创建项目",
      "modal.cancel": "取消",
      "modal.close": "关闭",
      /* states gallery */
      "states.title": "界面状态",
      "states.close": "关闭状态总览",
      "states.loading": "加载中",
      "states.loadingNote": "数据就绪前，骨架占位保持行高。",
      "states.emptyColumn": "空列",
      "states.emptyColumnNote": "空列仍可作为放置目标。",
      "states.emptyResults": "无结果",
      "states.emptyResultsNote": "当前筛选没有匹配项时显示。",
      "states.error": "错误",
      "states.errorNote": "看板加载失败时显示。",
      "states.toasts": "轻提示",
      "states.toastsNote": "操作反馈，2.5 秒后自动消失。",
      /* error state */
      "error.title": "无法加载任务",
      "error.hint": "看板没有响应。请检查连接后重试。",
      "error.retry": "重试",
      /* toasts */
      "toast.moved": "已移动",
      "toast.commented": "已添加评论",
      "toast.created": "已创建",
      "toast.intakeAccepted": "已收到，director 正在拆卡",
      "toast.intakeConsumed": "已创建：",
      "toast.intakeFailed": "拆卡失败：",
      "toast.projectCreated": "已创建项目",
      "toast.projectSwitched": "已切换到项目",
      "toast.copied": "已复制",
      "toast.filtersCleared": "已清除筛选",
      "toast.themeDark": "已切换到深色主题",
      "toast.themeLight": "已切换到浅色主题",
      "toast.themeAuto": "已切换到自动主题（跟随系统）",
      "toast.resume": "正在继续 Agent 会话",
      "toast.linked": "已打开关联任务",
      "toast.activity": "看板修订",
      "toast.reloaded": "任务已重新加载",
      "toast.langEn": "已切换到英文",
      "toast.langZh": "已切换到中文",
      "toast.tokenCopied": "已复制 Token",
      "toast.tokenReset": "Token 已重置",
      "toast.sample.info": "已切换到项目 Orchestrator",
      "toast.sample.success": "已移动 TD-128 → 已完成",
      "toast.sample.danger": "TD-118 已阻塞",
      /* sidebar footer — three equal cells, one affordance each */
      "access.theme.aria": "主题：%s。点击切换到%s。",
      "access.theme.light": "浅色",
      "access.theme.dark": "深色",
      "access.theme.auto": "自动",
      "access.lang.open": "选择语言",
      "access.lang.group": "选择语言",
      "access.lang.en": "English",
      "access.lang.zh": "中文",
      "access.lang.short.en": "EN",
      "access.lang.short.zh": "中文",
      /* access + token settings */
      "access.open": "访问与 Token 设置",
      "access.title": "访问",
      "access.close": "关闭访问设置",
      "access.model.bind": "默认绑定 0.0.0.0 —— 同一网络内的其他设备可以直接访问。",
      "access.model.token": "来自 localhost 之外的请求必须携带 Token。",
      "access.cidr.note": "允许的来源网段（CIDR）。超出这些范围的流量将被拒绝。",
      "access.cidr.enabled": "IP 白名单已启用",
      "access.cidr.disabled": "IP 白名单已关闭",
      "access.cidr.add": "新增允许网段",
      "access.cidr.remove": "删除该网段",
      "access.cidr.value": "允许的来源网段",
      "access.token.title": "访问 Token",
      "access.token.reveal": "显示 Token",
      "access.token.hide": "隐藏 Token",
      "access.token.copy": "复制 Token",
      "access.token.reset": "重置 Token",
      "access.token.generated": "安装时随机生成。",
      "access.token.private": "请妥善保管，不要公开分享。",
      /* R12x · Activity 视图（B26）的词典，与上方 en 逐键对应。 */
      "time.minutesAgo": "%s 分钟前",
      "activity.title": "动态",
      "activity.subtitle": "发生了什么，以及什么在等你。",
      "activity.navCount": "%s 条未读",
      "activity.open": "打开 %s",
      "activity.markRead": "全部标为已读",
      "activity.unread": "自上次查看后",
      "activity.burstCount": "已折叠 %s 项变更",
      "activity.more": "加载更早",
      "activity.day.today": "今天",
      "activity.day.yesterday": "昨天",
      "activity.filter.actor.label": "操作者",
      "activity.filter.actor.all": "任何人",
      "activity.filter.actor.human": "人类",
      "activity.filter.actor.agent": "智能体",
      "activity.filter.event.label": "事件",
      "activity.filter.event.all": "全部事件",
      "activity.filter.event.status": "状态",
      "activity.filter.event.comment": "评论",
      "activity.filter.event.delivery": "交付",
      "activity.filter.task.label": "任务",
      "activity.filter.task.all": "全部任务",
      "activity.filter.count": "%s 条动态",
      "activity.verb.created": "创建了",
      "activity.verb.claimed": "认领了",
      "activity.verb.status": "移动到",
      "activity.verb.commented": "评论了",
      "activity.verb.delivered": "提交了交付报告",
      "activity.verb.attached": "添加了附件到",
      "activity.verb.linked": "关联了",
      "activity.verb.label": "更新了标签",
      "activity.verb.assignee": "改派了",
      "activity.verb.updated": "更新了",
      "activity.detail.changes": "变更",
      "activity.detail.status": "状态",
      "activity.detail.labels": "标签",
      "activity.detail.assignee": "负责人",
      "activity.detail.attachment": "附件",
      "activity.detail.relation": "关联",
      "activity.detail.comment": "评论",
      "activity.detail.delivery": "交付",
      "activity.detail.created": "创建",
      "activity.detail.claimed": "认领",
      "activity.detail.reason": "原因",
      "activity.empty.project.title": "这个项目还没有发生过什么",
      "activity.empty.project.hint": "新建一个任务，或等智能体认领——第一条动态会出现在这里。",
      "activity.empty.filter.title": "没有动态符合这些筛选",
      "activity.empty.filter.hint": "放宽筛选即可看到完整记录。",
      "activity.empty.filter.reset": "重置筛选",
      /* R12x · B27 的词典，与上方 en 逐键对应。两条 reason 用状态词而非动词短语：
         `已阻塞` 与 `status.blocked` 是同一个词。 */
      "waiting.title": "等你处理",
      "waiting.subtitle": "只有需要你回复、放行或验收的事会出现在这里 —— 跨全部项目，最久的排最前。",
      "waiting.count": "%s 件在等你",
      "waiting.scope": "全部 %s 个项目",
      "waiting.tabs.label": "按类型筛选",
      "waiting.tab.all": "全部",
      "waiting.group.question": "等你回复",
      "waiting.group.blocked": "等你放行",
      "waiting.group.acceptance": "等你验收",
      "waiting.group.question.hint": "agent 提问，等你的答案 —— 卡停着不走",
      "waiting.group.blocked.hint": "决策受阻，等你的选择 —— 不确认不动",
      "waiting.group.acceptance.hint": "交付完成，等你的接受 —— 通过即落地",
      "waiting.reply.placeholder": "回复 %s…",
      "waiting.reply.send": "发送",
      "waiting.rail.title": "全板脉搏",
      "waiting.rail.counts": "进行 %s · 在审 %s",
      "waiting.rail.foot": "此刻全板：%s 进行中 · %s 在审 · %s 待办 · %s 受阻",
      "waiting.rail.ageHint": "等待时长提示：>12h 变黄，>72h 变红。",
      "waiting.duty.label": "值班板",
      "waiting.duty.nums": "进行 %s · 在审 %s · 待办 %s",
      "waiting.duty.idle": "空转中 · 无活跃卡",
      "waiting.reason.question": "待回答",
      "waiting.reason.blocked": "已阻塞",
      "waiting.reason.acceptance": "待你验收",
      "waiting.open": "打开 %s",
      "waiting.empty": "清空 —— 没有在等你的事",
      /* B12 的空态是「标题 + 提示」两段式；TP-0661 升格为值班板，第二行
         引出下方各项目的推进画面。 */
      "waiting.empty.hint": "下面是值班板：全板此刻的推进画面。有事时这里会换回等待队列。",
      /* Active-agents 设计轮（TP-0613）· B28 的词典，与上方 en 逐键对应。
         统计条的五格用词与 runs 表头共用（结局 / 时长 / 成本），同一指标在
         名册行与它下面的 run 行里同名。缺数据的格子用 `agents.runs.empty`
         （窗口内没有运行）或会话条的 not-reported 措辞说明自己，绝不补 0。 */
      "nav.agents": "Agent",
      "agents.title": "Agent",
      "agents.subtitle": "每个角色近 7 天的 turn 数、结局、时长与成本。",
      "agents.metric.turns": "Turn 数",
      "agents.metric.outcome": "结局",
      "agents.metric.duration": "时长",
      "agents.metric.cost": "成本",
      "agents.metric.lastActive": "最近活跃",
      "agents.runs.title": "近期运行",
      "agents.runs.unselected": "选择一个角色，查看它的近期运行。",
      "agents.runs.empty": "%s 近 7 天没有运行。",
      "agents.run.outcome.running": "运行中",
      "agents.run.outcome.completed": "已完成",
      "agents.run.outcome.failed": "已失败",
      "agents.runs.col.started": "开始于",
      /* TP-0747 · B28 —— Agents 分区页签与 LLM 路由规则编辑器。 */
      "agents.tabs.label": "Agents 分区",
      "agents.tab.overview": "概览",
      "agents.tab.routing": "路由规则",
      "routing.platforms.label": "平台可用模型目录",
      "routing.platforms.modelsCount": "%s 个模型",
      "routing.platforms.unavailable": "CLI 不可用或未登录 — 未上报模型目录",
      "routing.platforms.unreported": "未上报",
      "routing.rules.title": "有序路由规则",
      "routing.rules.subtitle": "按自上而下顺序评估，首个命中即生效；纯角色/类型/标签规则 0ms 直中免调用模型。",
      "routing.rules.add": "新增规则",
      "routing.rules.limit": "%s / %s 条规则",
      "routing.rule.enable": "启用该规则",
      "routing.rule.rolesLabel": "角色",
      "routing.rule.allRoles": "全部角色",
      "routing.rule.kindsLabel": "类型",
      "routing.rule.allKinds": "全部类型",
      "routing.rule.promptLabel": "自然语言条件",
      "routing.rule.promptOptional": "可选：补充自然语言任务特征（留空即按角色/类型/标签 0ms 直中）",
      "routing.rule.promptRequired": "用自然语言描述匹配的任务特征（未选角色/类型/标签时必填）",
      "routing.rule.platformLabel": "目标平台",
      "routing.rule.platformAuto": "自动选择",
      "routing.rule.modelLabel": "目标模型",
      "routing.rule.modelPlaceholder": "选择已上报模型或输入自定义模型 ID",
      "routing.rule.customModel": "使用自定义模型 ID",
      "routing.rule.moveUp": "上移规则",
      "routing.rule.moveDown": "下移规则",
      "routing.rule.delete": "删除规则",
      "routing.rule.empty": "暂未配置路由规则。所有派发将直接使用角色首选平台的 CLI 默认模型。",
      "routing.default.tag": "默认兜底",
      "routing.default.desc": "未命中以上任何规则时，回落至角色首选可用平台的 CLI 默认模型。",
      "routing.draft.clean": "规则已同步",
      "routing.draft.dirty": "有未保存草稿",
      "routing.draft.discard": "撤销更改",
      "routing.draft.invalidCondition": "请至少选择一个角色、类型或标签，或填写自然语言条件。",
      "routing.draft.invalidModel": "模型 ID 须为 1–128 位合法字符，且不可使用 '-' 开头。",
      "routing.save": "保存路由规则",
      "routing.savedToast": "路由规则已保存",
      "routing.bootstrap.action": "一键初始化推荐规则",
      "routing.bootstrap.hint": "收集当前在线平台、已发现角色与可用模型目录，由主 Agent 自动生成推荐路由规则。",
      "routing.bootstrap.manual": "手动添加规则",
      "routing.bootstrap.pending": "正在收集 Agents、角色与模型目录并生成推荐路由规则…",
      "routing.bootstrap.pendingSlow": "仍在等待本地 Supervisor 响应。请确认调度循环已启动，或取消后手动添加规则。",
      "routing.bootstrap.cancel": "取消",
      "routing.bootstrap.retry": "重试初始化",
      "routing.bootstrap.failed": "初始化失败",
      "routing.bootstrap.completedToast": "已生成 %s 条推荐路由规则",
      "routing.bootstrap.canceledToast": "已取消路由规则初始化",
      "routing.bootstrap.rulesNotEmpty": "当前已存在路由规则，请先清空并保存后再执行一键初始化。",
    },
  };

  var LANGS = ["en", "zh"];

  /* The stand-in token the panel opens with. Twelve characters, generated once
     per load in memory — the prototype stores it nowhere. */
  var TOKEN_LENGTH = 12;
  var TOKEN_PREFIX = "td_";

  var ME = "Terry";

  /* Avatar monograms for the team. One letter for the human owner, two for the
     agent handles — the same labels the static markup carries. */
  var MONOGRAM = {
    Terry: "T",
    elon: "EL",
    jobs: "JO",
    linus: "LI",
    turing: "TU",
    simons: "SI",
    assistant: "AS",
  };

  var state = {
    project: "MeerkatTaskPanel",
    view: "board",
    lang: "en",
    moveIdentifier: null,
    searchTimer: null,
    /* R9 ③ — the list view's load is timed rather than instant, so both of its
       states are reachable from the interface and not only from a test hook. */
    listTimer: null,
    /* R10 ② — the detail drawer's save state. `detailSaved` is the value each
       field was last committed with (seeded when the drawer opens), which is
       what makes leaving a field untouched a no-op rather than a save; the
       timer is the single settle sequence all three fields share. */
    detailSaved: { assignee: "", reporter: "" },
    detailSaveState: "idle",
    detailSaveFailed: false,
    detailSaveTimer: null,
    /* T-20261014-212017-3 — the markdown *source* the drawer's editor opens
       with, captured per card at `openDetail` (the template's
       `description-src` slot, or the rendered text when a card carries none).
       It is not a saved value: it is where a round-trip starts. */
    detailDescriptionSource: "",
    /* …and which face the Description section is showing: `read` ships, `edit`
       is what the section's own button switches it to. */
    detailDescriptionMode: "read",
    /* Token panel state. Value and reveal flag live in memory for the lifetime
       of the page and are written back to nothing. */
    token: { value: "", revealed: false },
  };

  /* TP-0367 — the Acceptance tab's shared demo list, captured once at load.
     Acceptance rows are card data: an evolution carries its own
     `[data-slot="acceptance"]`, and a card without one restores these rows
     rather than inheriting whichever card was opened before it. */
  var acceptanceSampleHtml = "";

  /* --------------------------------------------------------------- helpers */

  /* Looks a key up in the active language, falling back to English and then to
     the key itself, so a missing translation degrades to visible copy rather
     than to an empty string. `%s` placeholders are filled in order. */
  /* A count with its unit. `text()` fills placeholders but has no plural
     machinery, so the one place a number is also a word chooses its own form:
     `unit(1, "evo.cards.one", "evo.cards.many")` reads "1 card", not
     "1 cards". */
  function unit(n, oneKey, manyKey) {
    return text(Number(n) === 1 ? oneKey : manyKey, n);
  }

  function text(key, a, b) {
    var table = MESSAGES[state.lang] || MESSAGES.en;
    var value = table[key];
    if (value === undefined) value = MESSAGES.en[key];
    if (value === undefined) return key;
    var args = [];
    if (a !== undefined && a !== null) args.push(a);
    if (b !== undefined && b !== null) args.push(b);
    for (var i = 0; i < args.length; i++) {
      value = value.replace("%s", args[i]);
    }
    return value;
  }

  function statusLabel(status) {
    return text("status." + status);
  }

  function priorityLabel(priority) {
    return text("priority." + priority);
  }

  /* Card scalars live in data-* attributes (design-spec §5.6). */
  function attr($el, name) {
    var value = $el.attr("data-" + name);
    return value === undefined || value === null ? "" : String(value);
  }

  function initials(name) {
    var parts = String(name).split(" ");
    var out = "";
    for (var i = 0; i < parts.length && out.length < 2; i++) {
      if (parts[i]) out += parts[i].charAt(0).toUpperCase();
    }
    return out || "?";
  }

  function monogram(name) {
    return MONOGRAM[name] || initials(name);
  }

  function numeric(id) {
    var n = String(id).replace(/[^0-9]/g, "");
    return n ? parseInt(n, 10) : 0;
  }

  /* R8 ③ — an identifier shows at most its first ten characters plus an
     ellipsis. The whole value stays readable on `title`, and on the row's
     `data-identifier`. R12 exempts the drawer's head, which renders the id
     verbatim (see `openDetail()`); B07's cards and B08's rows keep this cap.
     The cap is global: the create dialog's Parent/Depends rows and chips take
     the same value from this one function (T-20261014-001418). */
  function identifierText(value) {
    var id = String(value || "");
    return id.length > 10 ? id.slice(0, 10) + "…" : id;
  }

  /* ------------------------------------------------------- I12 · toast ---- */

  function toast(message, kind) {
    var $template = $("[data-toast-template]").html();
    if (!$template) return;
    var $item = $($.trim($template));
    $item.attr("data-toast-kind", kind || "info");
    $item.find("[data-toast-text]").text(message);
    $("[data-toast-region]").append($item);

    window.setTimeout(function () {
      $item.attr("data-state", "leaving");
      window.setTimeout(function () {
        $item.remove();
      }, 200);
    }, 2500);
  }

  /* Concurrent-write stand-in: every mutation advances the revision readout. */
  function bumpRevision() {
    var $value = $("[data-revision-value]");
    var next = parseInt($value.text(), 10) + 1;
    if (isNaN(next)) next = 1;
    $value.text(next);
  }

  /* ------------------------------------------------- board / column state */

  function refreshColumns() {
    var columns = [];
    var total = 0;

    $("[data-column]").each(function () {
      var $column = $(this);
      var visible = $column.find("[data-card]:not([hidden])").length;
      $column.find("[data-column-count]").text(visible);
      $column
        .find('[data-empty][data-empty-kind="column"]')
        .prop("hidden", visible !== 0);
      columns.push({ $column: $column, visible: visible });
      total += visible;
    });

    /* The occupancy bar under each header is that column's share of the board
       — the shape of the work before any card is read. `max` is never 0, since
       a progress element with max 0 is a dividing error. */
    $.each(columns, function (index, entry) {
      entry.$column.find("[data-column-progress]").attr({
        value: entry.visible,
        max: total || 1,
      });
    });
  }

  /* I1/I2 · single place where a card changes status. */
  function moveCard($card, status, announce) {
    if (!$card.length || STATUSES.indexOf(status) === -1) return;

    var identifier = attr($card, "identifier");
    var previous = attr($card, "status");
    if (previous === status) return;

    var $body = $(
      '[data-column][data-status="' + status + '"] [data-column-body]'
    );
    if (!$body.length) return;

    var $empty = $body.find('[data-empty][data-empty-kind="column"]');
    if ($empty.length) {
      $empty.before($card);
    } else {
      $body.append($card);
    }

    $card.attr("data-status", status);
    $card.attr("data-done", String(status === "done"));
    $card.attr("data-canceled", String(status === "canceled"));
    $card.find("[data-card-stripe]").attr("title", statusLabel(status));

    refreshColumns();

    if (announce !== false) {
      toast(
        text("toast.moved") +
          " " +
          identifier +
          " → " +
          statusLabel(status),
        status === "blocked" ? "danger" : "success"
      );
      bumpRevision();
      if (state.view === "list") renderList();
    }
  }

  /* The label filter is a dropdown, not a native <select>, so its value is a
     data attribute on the element that owns the `[data-filter-label]` hook
     rather than a form value. Everything downstream still just reads a
     string, and the hook name the contract fixes is unchanged. */
  function labelFilterValue() {
    return $("[data-filter-label]").attr("data-filter-label-value") || "all";
  }

  /* Restates the label control from that value: which row reads as chosen,
     and what the trigger's badge says. Run from every filter pass, so a
     language switch re-states it in the new language for free.

     TP-0074 — the search row narrows the *rows*, never the trigger: the rows
     are moved into ranked order (prefix → contains → subsequence) and the
     unmatched ones are `hidden` rather than detached, so `translateTree` still
     reaches their `data-i18n` text on a language switch. `All` stays pinned
     first. The control filters the labels the board already carries; there is
     no `· new` row here to add. */
  function renderLabelFilter() {
    var value = labelFilterValue();
    var $filter = $("[data-filter-label]");
    var $menu = $filter.find(".td-label-menu");
    var query = menuQuery("[data-filter-label-search]");
    var $rows = $menu
      .find("[data-filter-label-option]")
      .not('[data-label-value="all"]');

    var names = [];
    $rows.each(function () {
      names.push($(this).attr("data-label-value"));
    });
    var ranked = makeRoster(names).match(query);
    var rank = {};
    $.each(ranked, function (index, entry) {
      rank[entry.name] = index;
    });

    $rows.each(function () {
      var $option = $(this);
      $option.attr(
        "aria-current",
        String($option.attr("data-label-value") === value)
      );
      var at = rank[$option.attr("data-label-value")];
      if (at === undefined) $option.closest("li").attr("hidden", "hidden");
      else $option.closest("li").removeAttr("hidden");
      $option.attr(
        "data-filter-active",
        $option.attr("data-filter-active") || "false"
      );
    });

    /* Move the matched rows into rank order. Unmatched rows are appended last
       (kept in the document, hidden) so their translated copy stays reachable. */
    $rows
      .closest("li")
      .get()
      .sort(function (a, b) {
        var av = $(a).find("[data-filter-label-option]").attr("data-label-value");
        var bv = $(b).find("[data-filter-label-option]").attr("data-label-value");
        var ar = rank[av] === undefined ? Number.MAX_SAFE_INTEGER : rank[av];
        var br = rank[bv] === undefined ? Number.MAX_SAFE_INTEGER : rank[bv];
        return ar - br;
      })
      .forEach(function (row) {
        $menu.append(row);
      });

    var $chosen = $filter.find(
      '[data-filter-label-option][data-label-value="' + value + '"]'
    );
    /* the row's own copy is already in the active language */
    $filter
      .find("[data-filter-label-summary]")
      .text($chosen.length ? $.trim($chosen.text()) : text("filters.label.all"));
  }

  function closeLabelMenu() {
    $("[data-filter-label]").removeAttr("open");
  }

  /* R11 ① — the status filter's value domain is the menu itself. Reading the
     seven first-class status keys out of `[data-filter-status-option]` rather
     than repeating the list in script is what keeps the script from ever naming
     a status the document does not carry: an eighth status is one more row, and
     nothing else changes. */
  function statusOptionValues() {
    return $("[data-filter-status] [data-filter-status-option]")
      .map(function () {
        return $(this).attr("data-status-value");
      })
      .get()
      .filter(function (value) {
        return value && value !== "all";
      });
  }

  /* `all` — the resting value — means the filter is off. Any other value is the
     comma-joined selection, restated in menu order on the way out, so one set is
     always one string however it was built. */
  function statusFilterValues() {
    var raw =
      $("[data-filter-status]").attr("data-filter-status-value") || "all";
    if (raw === "all") return [];
    var chosen = String(raw).split(",");
    return statusOptionValues().filter(function (key) {
      return chosen.indexOf(key) !== -1;
    });
  }

  /* The single writer of the status control: the value attribute, the
     `aria-pressed` of all eight rows and the trigger's own copy are decided in
     one move, so the control can never state a set its rows disagree with. Run
     from every filter pass the way `renderLabelFilter()` is, so a language
     switch restates it for free. */
  function renderStatusFilter() {
    var values = statusFilterValues();

    $("[data-filter-status-option]").each(function () {
      var $option = $(this);
      var value = $option.attr("data-status-value");
      $option.attr(
        "aria-pressed",
        String(value === "all" ? !values.length : values.indexOf(value) !== -1)
      );
    });

    if (values.length === 1) {
      $("[data-filter-status-text]").text(
        text("filters.statusOption", statusLabel(values[0]))
      );
    } else if (values.length > 1) {
      $("[data-filter-status-text]").text(
        text("filters.statusOption", statusLabel(values[0])) +
          " " +
          text("filters.statusMore", values.length - 1)
      );
    } else {
      $("[data-filter-status-text]").text(text("filters.status.all"));
    }
  }

  /* Replaces the whole selection; `[]` is the un-filtered `all`. The set is
     written in menu order, so `in_progress` always precedes `in_review`. */
  function writeStatusFilter(values) {
    var chosen = statusOptionValues().filter(function (key) {
      return values.indexOf(key) !== -1;
    });
    $("[data-filter-status]").attr(
      "data-filter-status-value",
      chosen.length ? chosen.join(",") : "all"
    );
    renderStatusFilter();
  }

  function closeStatusMenu() {
    $("[data-filter-status]").removeAttr("open");
  }

  /* R13 — the assignee control's domain is `all | me | human | agent` (B04) and
     these four are the options the document ships. Anything else in the control
     is a *given name*, and a given name is not in the document: it is written
     into the control on demand, so the control can state the name the roster
     capsule is wearing, and taken out again when the control leaves it. */
  var ASSIGNEE_STATIC_VALUES = ["all", "me", "human", "agent"];

  function assigneeFilterValue() {
    var value = $("[data-filter-assignee]").attr("data-filter-assignee-value");
    return value == null || value === "" ? "all" : String(value);
  }

  /* The single writer of the assignee control's *restatement*: the roster's
     capsule, and the name the control itself is stating. It reads the control's
     value — the one truth (B04) — and the capsule follows from it in the same
     pass: the name in force wears `data-assignee-active="true"` and the other
     five are restored. So the capsule and the control cannot contradict each
     other, and a restatement is the same move whatever changed the value — a
     press on a name, the control itself, or `resetFilters()`.
     It also reconciles the *rows*: a name that is not in force is not in the
     document, so the control can never offer a name the roster is not showing —
     and, with the `✕` withdrawn (R13 修订, 决定甲), the row set *is* the whole
     removal affordance: a given name is one more **row** while it is in force,
     and leaving it is choosing another row of the same dropdown.
     The hook is `[data-assignee-filter-option]`, not `[data-assignee-option]`:
     that name is B22's (the dialogs' assignee menus, 14 bare seats) and the
     roster control binds it document-wide, so a seat here would be answered by
     that control instead of by nothing. R15 ② kept the hook and its
     value-in-the-attribute carrier exactly as R13 fixed them; only the element
     it sits on moved — a menu row `button` now, not an `<option>`. */
  /* TP-0074 — the rows a query selects. An empty query is the resting set: the
     one named value in force, if any, and no actor rows. A non-empty query ranks
     the actor roster and the named value together (the same
     `makeRoster().match()` the comboboxes use) and keeps the four static values
     out of the actor domain, so a named row the query does not match is dropped
     exactly as the shipped control drops it (`web/src/lib/filter-menu.js`). */
  function assigneeMenuEntries(query) {
    var value = assigneeFilterValue();
    var named =
      ASSIGNEE_STATIC_VALUES.indexOf(value) === -1 ? value : null;
    var entries = [];

    if (query === "") {
      if (named) entries.push({ name: named });
      return entries;
    }

    var candidates = [];
    $.each(assignees.all(), function (index, entry) {
      if (ASSIGNEE_STATIC_VALUES.indexOf(rosterKey(entry.name)) === -1) {
        candidates.push(entry.name);
      }
    });
    var present = {};
    $.each(candidates, function (index, name) {
      present[rosterKey(name)] = true;
    });
    if (named && !present[rosterKey(named)]) candidates.push(named);
    return makeRoster(candidates).match(query);
  }

  function renderAssigneeFilter() {
    var value = assigneeFilterValue();
    var $control = $("[data-filter-assignee]");
    var $menu = $control.find(".td-label-menu");
    var query = menuQuery("[data-filter-assignee-search]");

    /* the four static rows stay; every non-static row is rebuilt from the
       current query and value, so the menu can never offer a stale actor */
    $control.find("[data-assignee-filter-option]").each(function () {
      var $row = $(this);
      if (
        ASSIGNEE_STATIC_VALUES.indexOf(
          $row.attr("data-assignee-filter-option")
        ) === -1
      ) {
        $row.closest("li").remove();
      }
    });

    $.each(assigneeMenuEntries(query), function (index, entry) {
      if (
        $control.find(
          '[data-assignee-filter-option="' + entry.name + '"]'
        ).length
      ) {
        return;
      }
      $("<li>")
        .append(
          $("<button>")
            .attr("type", "button")
            .attr("data-assignee-filter-option", entry.name)
            .attr("data-filter-active", "false")
            .text(text("filters.assigneeOption", entry.name))
        )
        .appendTo($menu);
    });

    $control.find("[data-assignee-filter-option]").each(function () {
      var $row = $(this);
      var rowValue = $row.attr("data-assignee-filter-option");
      $row.attr(
        "aria-current",
        String(rowValue === value)
      );
      $row.attr(
        "data-filter-active",
        $row.attr("data-filter-active") || "false"
      );
      if (ASSIGNEE_STATIC_VALUES.indexOf(rowValue) === -1) {
        $row.text(text("filters.assigneeOption", rowValue));
      }
    });

    /* the trigger states the chosen row's own sentence — a static row's copy,
       or `Assignee: <name>` for a given one — in the active language */
    $control
      .find("[data-filter-assignee-text]")
      .text(
        ASSIGNEE_STATIC_VALUES.indexOf(value) === -1
          ? text("filters.assigneeOption", value)
          : $control
              .find('[data-assignee-filter-option="' + value + '"]')
              .text() || text("filters.assignee.all")
      );

    $("[data-assignee-item]").each(function () {
      var $item = $(this);
      var active = $item.attr("data-assignee-item") === value;
      $item.attr("data-assignee-active", String(active));
      /* The name button carries no `pressed` state any more: since the
         Active-agents design round retired the press-to-filter route, a press
         on a name is navigation (it routes to the Agents view with the name
         as the role parameter) and announces `aria-current` for that, not a
         toggle. The capsule above stays — it is the assignee value's own
         display, and the control's search rows can still name a value. */
    });
  }

  /* Writes a given name (or one of the four static values) into the control and
     restates the roster. The control's *value* is the whole write — the named
     row follows from it in `renderAssigneeFilter()`, which is why this is one
     call and not two. */
  function writeAssigneeFilter(value) {
    $("[data-filter-assignee]").attr("data-filter-assignee-value", value);
    renderAssigneeFilter();
  }

  function closeAssigneeMenu() {
    $("[data-filter-assignee]").removeAttr("open");
  }

  /* The priority control is the same single-choice dropdown: `all` plus the five
     priorities, one row each, the chosen one restated on the trigger. */
  function priorityFilterValue() {
    return $("[data-filter-priority]").attr("data-filter-priority-value") || "all";
  }

  function renderPriorityFilter() {
    var value = priorityFilterValue();
    var $control = $("[data-filter-priority]");

    $control.find("[data-filter-priority-option]").each(function () {
      var $row = $(this);
      $row.attr(
        "aria-current",
        String($row.attr("data-priority-value") === value)
      );
    });

    var $chosen = $control.find(
      '[data-filter-priority-option][data-priority-value="' + value + '"]'
    );
    $control
      .find("[data-filter-priority-text]")
      .text($chosen.length ? $.trim($chosen.text()) : text("filters.priority.all"));
  }

  function writePriorityFilter(value) {
    $("[data-filter-priority]").attr("data-filter-priority-value", value);
    renderPriorityFilter();
  }

  function closePriorityMenu() {
    $("[data-filter-priority]").removeAttr("open");
  }

  /* TP-0234 — the Kind control. Single-select, like Priority: a card has one
     kind, and `all` is the unfiltered resting value. The value rides the
     control's own attribute (the bar's dropdown family has no form value), and
     the trigger states the chosen row's copy so the control never has to be
     opened to know what it is set to. */
  function kindFilterValue() {
    return $("[data-filter-kind]").attr("data-filter-kind-value") || "all";
  }

  function renderKindFilter() {
    var value = kindFilterValue();
    var $control = $("[data-filter-kind]");

    $control.find("[data-filter-kind-option]").each(function () {
      var $row = $(this);
      $row.attr("aria-pressed", String($row.attr("data-kind-value") === value));
    });

    $control
      .find("[data-filter-kind-text]")
      .text(text(value === "all" ? "filters.kind.all" : "filters.kind." + value));
  }

  function writeKindFilter(value) {
    $("[data-filter-kind]").attr("data-filter-kind-value", value);
    renderKindFilter();
  }

  function closeKindMenu() {
    $("[data-filter-kind]").removeAttr("open");
  }

  /* TP-0234 — the evolution card's two facts, in the current language. The
     numbers ride attributes on `[data-evo-summary]`, so one writer serves the
     first paint and every language switch; `applyFilters` calls it because the
     card may have been filtered out and back. */
  function renderEvolutionCopy() {
    $("[data-card]").each(function () {
      var $card = $(this);
      var $summary = $card.find("[data-evo-summary]");
      if (!$summary.length) return;

      var met = Number($summary.attr("data-evo-met") || 0);
      var total = Number($summary.attr("data-evo-total") || 0);
      var round = Number($summary.attr("data-evo-round") || 0);
      var max = Number($summary.attr("data-evo-max-rounds") || 0);

      $summary
        .find("[data-evo-meter]")
        .attr({ value: met, max: total || 1 });
      $summary
        .find("[data-evo-metrics]")
        .text(
          text("evo.criteriaMet", met, total) +
            " · " +
            text("evo.round", round, max)
        );
    });
  }

  /* TP-0234 — the drawer's evolution numbers. The brief itself (goal, criteria
     text, evaluation kind — the last two now in the Acceptance tab, TP-0367)
     is card content and rides the template; the counts are copy and are
     regenerated here so a language switch re-words them without re-opening the
     drawer. The met-round notes ride the same pass for the same reason. */
  function renderEvolutionDetail($card) {
    var $summary = $card.find("[data-evo-summary]");
    if (!$summary.length) return;

    var deliveryMet = Number($summary.attr("data-evo-met") || 0);
    var total = Number($summary.attr("data-evo-total") || 0);
    var round = Number($summary.attr("data-evo-round") || 0);
    var max = Number($summary.attr("data-evo-max-rounds") || 0);
    /* TP-0367 — the drawer states the review verdict's count as the authority;
       the delivery report is the fallback when the card carries no review
       count (TP-0352). The card's own line keeps `data-evo-met`: the board can
       prove the delivery half without reading a report per card. */
    var reviewMet = $summary.attr("data-evo-review-met");
    var hasReview = reviewMet !== undefined;
    var met = hasReview ? Number(reviewMet || 0) : deliveryMet;

    var $drawer = $("[data-detail-drawer]");
    $drawer.find("[data-evo-criteria-met]").text(text("evo.criteriaMet", met, total));
    $drawer.find("[data-evo-meter]").attr({ value: met, max: total || 1 });
    $drawer.find("[data-evo-round]").text(text("evo.round", round, max));

    /* The split: both counts are stated when the review and the delivery report
       disagree on the same frozen baseline. One half alone is how a done card
       once read "0 of 6 criteria met". */
    var $split = $drawer.find("[data-evo-split]");
    if (hasReview && met !== deliveryMet) {
      $split.prop("hidden", false);
      $split
        .find("[data-evo-delivery-count]")
        .text(text("evo.criteriaMet", deliveryMet, total));
    } else {
      $split.prop("hidden", true);
    }
    $drawer.find("[data-evo-round-note]").each(function () {
      $(this).text(text("evo.roundN", $(this).attr("data-evo-round-note")));
    });

    $drawer.find("[data-evo-history]").each(function () {
      var $history = $(this);
      var rounds = Number($history.attr("data-evo-history-round") || 0);
      var cards = Number($history.attr("data-evo-history-cards") || 0);
      $history.text(
        text("evo.roundN", rounds) +
          " · " +
          unit(cards, "evo.cards.one", "evo.cards.many")
      );
    });
  }

  /* TP-0074 — the search row's query, one per panel. */
  function menuQuery(selector) {
    return $.trim(String($(selector).val() || ""));
  }

  /**
   * TP-0074 — one search panel's keyboard and open/close behaviour.
   *
   * The rows themselves are the render functions' business; this owns only:
   *   * `input` → re-render, then highlight the first row the query filtered to;
   *   * ↑/↓ wrap the highlight over the rendered (not `hidden`) rows;
   *   * Enter takes the highlighted row through the panel's own click binding;
   *   * Escape closes the panel;
   *   * open focuses the search box, close clears it and restores the resting
   *     list. The highlight is an inline wash: `tw.css` is a build product and
   *     this round does not rebuild it.
   */
  function wireFilterSearch($control, searchSelector, isPinned, render) {
    var $search = $control.find(searchSelector);

    function rows() {
      return $control
        .find("[data-assignee-filter-option], [data-filter-label-option]")
        .filter(function () {
          return !$(this).closest("li").is("[hidden]");
        });
    }
    function highlight(index) {
      var $rows = rows();
      $rows.attr("data-filter-active", "false").css("background", "");
      if (index < 0 || index >= $rows.length) return;
      $rows
        .eq(index)
        .attr("data-filter-active", "true")
        .css("background", "var(--color-td-accent-soft)");
    }
    function firstUnpinned() {
      var at = -1;
      rows().each(function (index) {
        if (!isPinned($(this))) {
          at = index;
          return false;
        }
      });
      return at;
    }
    function activeIndex() {
      var $rows = rows();
      return $rows.index($rows.filter('[data-filter-active="true"]'));
    }

    $search.on("input", function () {
      render();
      highlight(firstUnpinned());
    });

    $search.on("keydown", function (event) {
      var $rows = rows();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (!$rows.length) return;
        event.preventDefault();
        var current = activeIndex();
        var next =
          current < 0
            ? event.key === "ArrowDown"
              ? 0
              : $rows.length - 1
            : (current + (event.key === "ArrowDown" ? 1 : -1) + $rows.length) %
              $rows.length;
        highlight(next);
        return;
      }
      if (event.key === "Enter") {
        var $active = rows().filter('[data-filter-active="true"]');
        if (!$active.length) return;
        event.preventDefault();
        $active.trigger("click");
        return;
      }
      if (event.key === "Escape" || event.key === "Esc") {
        event.preventDefault();
        event.stopPropagation();
        $control.removeAttr("open");
      }
    });

    $control.on("toggle", function () {
      if (this.open) {
        $search.trigger("focus");
        return;
      }
      $search.val("");
      render();
      highlight(-1);
    });
  }

  /* I6 / I8 · one filter pass drives cards, column counts and the count readout */
  function applyFilters() {
    renderLabelFilter();
    renderStatusFilter();
    renderAssigneeFilter();
    renderPriorityFilter();
    renderKindFilter();

    var query = $.trim(String($("[data-search-input]").val() || "")).toLowerCase();
    var byAssignee = assigneeFilterValue();
    var byPriority = priorityFilterValue();
    var byKind = kindFilterValue();
    var byLabel = labelFilterValue();
    var byStatus = statusFilterValues();

    var total = 0;
    var shown = 0;

    $("[data-card]").each(function () {
      var $card = $(this);

      if (attr($card, "project") !== state.project) {
        $card.prop("hidden", true);
        return;
      }
      total++;

      var ok = true;

      if (query) {
        var haystack = [
          $card.find("[data-card-title]").text(),
          attr($card, "identifier"),
          attr($card, "labels"),
          attr($card, "assignee"),
          attr($card, "priority"),
        ]
          .join(" ")
          .toLowerCase();
        ok = haystack.indexOf(query) !== -1;
      }

      /* R13 ③ — the third arm is the given name: `me` is the local human, the
         two *kinds* compare `data-assignee-kind`, and everything else in the
         control is a name and compares `data-assignee` — the same attribute the
         card already carries and the drawer already shows, so the control adds
         no second source for who a card belongs to. */
      if (ok && byAssignee !== "all") {
        ok =
          byAssignee === "me"
            ? attr($card, "assignee") === ME
            : byAssignee === "human" || byAssignee === "agent"
              ? attr($card, "assignee-kind") === byAssignee
              : attr($card, "assignee") === byAssignee;
      }

      if (ok && byPriority !== "all") {
        ok = attr($card, "priority") === byPriority;
      }

      if (ok && byLabel !== "all") {
        ok =
          ("," + attr($card, "labels") + ",").indexOf("," + byLabel + ",") !==
          -1;
      }

      /* R11 ① — multiple choice is OR: a card passes when its status is *any*
         of the chosen ones. An empty selection is `all`, so the clause is
         skipped rather than special-cased. */
      if (ok && byStatus.length) {
        ok = byStatus.indexOf(attr($card, "status")) !== -1;
      }

      /* TP-0234 — `task` is the default kind: a card that predates the
         attribute is a task, so the filter never makes older markup vanish. */
      if (ok && byKind !== "all") {
        ok = (attr($card, "kind") || "task") === byKind;
      }

      $card.prop("hidden", !ok);
      if (ok) shown++;
    });

    renderEvolutionCopy();
    refreshColumns();

    $("[data-filter-count]").text(
      shown === total
        ? total === 1
          ? text("filters.count.one")
          : text("filters.count.many", total)
        : text("filters.count.filtered", shown, total)
    );

    /* R10 ① — the board view is in one of two states and says which. The old
       condition only ever admitted the filtered-to-nothing case (`total > 0 &&
       shown === 0`), so a genuinely empty project hid the no-results block and
       drew the seven bare columns instead. `shown === 0` covers both: it is the
       filtered case, and it is also the only way `total === 0` can present.
       Attribute and both `hidden` props are one write, exactly like
       `setListState` below, so they can never disagree. */
    setBoardState(shown === 0 ? "empty" : "data");


    if (state.view === "list") renderList();
  }

  function resetFilters() {
    $("[data-search-input]").val("");
    /* R15 ② — all four field controls are dropdowns now, so the reset writes
       their value attributes (the same write a press on each control's own `all`
       row makes) and closes their menus. */
    writeAssigneeFilter("all");
    closeAssigneeMenu();
    writePriorityFilter("all");
    closePriorityMenu();
    writeKindFilter("all");
    closeKindMenu();
    $("[data-filter-label]").attr("data-filter-label-value", "all");
    closeLabelMenu();
    /* R11 ① — `[]` writes `all` and clears every row's `aria-pressed`, which is
       the same single move a press on the `all` row makes. */
    writeStatusFilter([]);
    closeStatusMenu();
    applyFilters();
  }

  /* -------------------------------------------------------- I7 · views ---- */

  /* R9 ③ — the list holds one of two states and says which on this attribute.
     `loading` shows the skeleton and an empty rows host; `data` is its mirror.
     The two are written together so the attribute and the markup can never
     disagree, and `src/input.css` reads the attribute to keep the states from
     sharing the screen. The load is timed rather than instant, so both states
     are reachable from the interface and not only from a test hook. */
  var LIST_LOAD_MS = 450;

  function setListState(next) {
    $("[data-list]").attr("data-list-state", next);
    $("[data-list] [data-skeleton]").prop("hidden", next !== "loading");
  }

  /* R10 ① — the board view's two states, written the same way the list's are:
     the attribute names the state and the two members' `hidden` props follow
     from it in the same call. `empty` is the board-level no-results block,
     `data` is the board itself. The column-level "No tasks" empty inside a
     column is not a member — it belongs to that column, not to the view. */
  function setBoardState(next) {
    $("[data-board-view]").attr("data-board-state", next);
    $("[data-board]").prop("hidden", next === "empty");
    $('[data-empty][data-empty-kind="no-results"]').prop("hidden", next !== "empty");
  }

  /* ------------------------------------------------- R10 ② · drawer saves -- */

  /* How long the two transient states are held. The prototype has no backend,
     so the delay is what makes `saving` and `saved` reachable from the
     interface; the contract only requires that the four states exist, that the
     attribute and the alert agree, and that a commit moves the state off
     `idle`. */
  var DETAIL_SAVE_MS = 420;

  function setDetailSaveState(next) {
    state.detailSaveState = next;
    $("[data-detail-save]").attr("data-save-state", next);
    /* the alert is the state's only visible half, and the attribute is the only
       thing that decides it — the two are one write, never two */
    $("[data-detail-save-error]").prop("hidden", next !== "error");
    /* T-20261014-212017-3 — the description editor's Save says so while the save
       is in flight. It is derived from the region rather than set beside it, so
       the button can never disagree with the state the region is showing. */
    var saving = next === "saving";
    $("[data-detail-description-save]")
      .attr("aria-busy", saving ? "true" : "false")
      .prop("disabled", saving);
  }

  /* One settle sequence serves all three fields. A commit that arrives while
     one is running does not start a second: it folds into the running one by
     moving the outcome it will land on, so three quick edits produce one save
     and the last one's verdict, not three overlapping saves. */
  function detailCommit(field, failed) {
    state.detailSaveFailed = !!failed;

    if (state.detailSaveState === "saving") return;

    window.clearTimeout(state.detailSaveTimer);
    setDetailSaveState("saving");

    state.detailSaveTimer = window.setTimeout(function () {
      if (state.detailSaveFailed) {
        /* an error is held until the next commit, so the reader has time to
           see why the field did not take */
        setDetailSaveState("error");
        return;
      }
      setDetailSaveState("saved");
      state.detailSaveTimer = window.setTimeout(function () {
        setDetailSaveState("idle");
      }, DETAIL_SAVE_MS);
    }, DETAIL_SAVE_MS);
  }

  /* The two single-valued fields commit when focus leaves them, and when a
     roster row is accepted — `comboAccept` triggers `change` for both the
     picker and the free-text path, so one handler covers the accept and one
     covers the focus loss. A field whose value did not move is left alone: the
     drawer is opened, read and closed constantly, and none of that is a write.
     A single-valued field that is empty after trimming is the failure the
     prototype demonstrates — the one deterministic path to `error` that needs
     no backend. Labels cannot fail this way: the set is allowed to be empty,
     so its commit is always taken. */
  function detailFieldCommit($input, field) {
    var value = $.trim(String($input.val() || ""));
    if (value === state.detailSaved[field]) return;
    state.detailSaved[field] = value;
    detailCommit(field, !value);
  }

  /* ------------------- T-20261014-212017-3 · the drawer's edit surface --- */

  /* Four surfaces, one rule each, and one save region between them (R10). What
     the reader sees is an attribute; the write is `detailCommit`. */

  /* Status and priority are the two controls whose panel is not a roster combo:
     they are a value picker over a fixed enumeration, so they get their own
     open/close pair beside `closeCombos` rather than joining it — the create
     dialog's controls must not be able to close them, and vice versa. */
  function closePropMenus() {
    $("[data-detail-status-menu], [data-detail-priority-menu]").prop("hidden", true);
    $("[data-detail-status], [data-detail-priority]").attr("aria-expanded", "false");
  }

  /* The three facts a status/priority press needs about its own control. */
  function propMenuShape($button) {
    var isStatus = $button.is("[data-detail-status]");
    return {
      isStatus: isStatus,
      menu: isStatus ? "[data-detail-status-menu]" : "[data-detail-priority-menu]",
      option: isStatus ? "[data-detail-status-option]" : "[data-detail-priority-option]",
      valueAttr: isStatus ? "data-status-value" : "data-priority-value",
      current: $button.attr(isStatus ? "data-status" : "data-priority"),
    };
  }

  function openPropMenu($button) {
    var shape = propMenuShape($button);
    var $combo = $button.closest(".td-combo");
    var $menu = $combo.find(shape.menu);
    closeCombos();
    closePropMenus();
    /* The row the control already holds is the one Enter would re-accept, so it
       is where the ring starts — and it is the only row that paints as chosen. */
    $menu
      .find(shape.option)
      .attr("aria-selected", "false")
      .filter("[" + shape.valueAttr + '="' + shape.current + '"]')
      .attr("aria-selected", "true");
    $menu.prop("hidden", false);
    $button.attr("aria-expanded", "true");
    positionDropdown($combo, $combo.closest(".td-drawer-body")[0]);
  }

  function closePropMenu($button) {
    var shape = propMenuShape($button);
    $button.closest(".td-combo").find(shape.menu).prop("hidden", true);
    $button.attr("aria-expanded", "false");
  }

  function propMenuOpen($button) {
    return !$button.closest(".td-combo").find(propMenuShape($button).menu).prop("hidden");
  }

  /* The arrow keys move the ring while a panel is open, wrapping is not offered
     and the ends hold — the create dialog's combos behave the same way. */
  function propMenuMove($button, step) {
    var shape = propMenuShape($button);
    var $rows = $button.closest(".td-combo").find(shape.menu).find(shape.option);
    if (!$rows.length) return;
    var index = $rows.index($rows.filter('[aria-selected="true"]'));
    if (index === -1) index = 0;
    var next = Math.max(0, Math.min($rows.length - 1, index + step));
    $rows.attr("aria-selected", "false");
    $rows.eq(next).attr("aria-selected", "true");
  }

  /* Taking a row writes the value where the board reads it and re-words every
     render point at once: the control, the head's status chip, and the priority
     glyph's own label. Then one commit — and neither field can fail, because
     every value in both enumerations is a legal one. */
  function applyPropChoice($option) {
    var $drawer = $("[data-detail-drawer]");
    if ($option.is("[data-detail-status-option]")) {
      var status = $option.attr("data-status-value");
      var statusText = statusLabel(status);
      $drawer
        .find("[data-detail-status]")
        .attr("data-status", status)
        .find("[data-detail-status-label]")
        .text(statusText);
      $drawer
        .find("[data-detail-status-chip]")
        .attr("data-status", status)
        .find("[data-detail-status-chip-label]")
        .text(statusText);
      closePropMenus();
      detailCommit("status", false);
      return;
    }
    var priority = $option.attr("data-priority-value");
    var priorityText = priorityLabel(priority);
    var $priority = $drawer.find("[data-detail-priority]");
    $priority.attr("data-priority", priority);
    $priority.find("[data-detail-priority-label]").text(priorityText);
    $priority
      .find(".td-pri")
      .attr("aria-label", text("prop.priorityValue", priorityText));
    closePropMenus();
    detailCommit("priority", false);
  }

  /* The Description section is two faces and one attribute. Entering edit seeds
     the editor with the card's own markdown — captured at open, so the first
     edit continues the card instead of starting from the rendered HTML — and
     leaves the mode attribute to say which face is showing. */
  function setDescriptionMode(mode) {
    var $drawer = $("[data-detail-drawer]");
    state.detailDescriptionMode = mode;
    $drawer
      .find("[data-detail-description-section]")
      .attr("data-detail-description-mode", mode);
    $drawer.find("[data-md-editor]").prop("hidden", mode !== "edit");
  }

  function openDescriptionEditor() {
    var $drawer = $("[data-detail-drawer]");
    var $editor = $drawer.find("[data-md-editor]");
    var seed = state.detailDescriptionSource;
    if (!$.trim(seed)) {
      seed = $.trim($drawer.find("[data-detail-description]").text());
    }
    $editor.find("[data-md-source]").val(seed);
    setMarkdownMode($editor, "write");
    renderMarkdown($editor);
    setDescriptionMode("edit");
    $editor.find("[data-md-source]").trigger("focus");
  }

  /* Cancelling is a dismissal, not a write: nothing is committed and the seed
     stays where it was, so opening the editor again shows the card's text and
     not the draft that was abandoned. */
  function closeDescriptionEditor() {
    $("[data-detail-drawer] [data-md-editor]").find("[data-md-source]").val(state.detailDescriptionSource);
    setDescriptionMode("read");
  }

  /* Saving renders the source into the read pane and commits. An emptied
     description is the deterministic failure R10 demonstrates — the same rule
     the single-valued roster fields follow — and the editor stays open when it
     happens, so the reader can see what was refused rather than watching the
     section fold away over a save that did not take. */
  function saveDescription() {
    var $drawer = $("[data-detail-drawer]");
    var $editor = $drawer.find("[data-md-editor]");
    var source = String($editor.find("[data-md-source]").val() || "");
    if (!$.trim(source)) {
      detailCommit("description", true);
      return;
    }
    if (window.MarkdownLite) {
      $drawer
        .find("[data-detail-description]")
        .html(window.MarkdownLite.render(source));
    }
    state.detailDescriptionSource = source;
    setDescriptionMode("read");
    detailCommit("description", false);
  }

  /* Attachments. A row is built in one place because the drawer meets rows from
     two — a card's own template, and a file the reader just picked — and the
     two have to end up identical. The download half is a display state only:
     the prototype has nowhere to fetch a file from and does not pretend to. */
  var ATTACHMENT_ICONS = {
    file: '<svg class="td-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14 3v5h5M7 3h7l5 5v13H7z" /></svg>',
    download: '<svg class="td-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 4v11M7 11l5 5 5-5M5 20h14" /></svg>',
    remove: '<svg class="td-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18" /></svg>',
  };

  function attachmentButton(kind) {
    var key = kind === "download" ? "drawer.attachDownload" : "drawer.attachRemove";
    return $("<button type='button' class='td-iconbtn'></button>")
      .attr("data-attachment-" + kind, "")
      .attr("data-i18n-aria-label", key)
      .attr("aria-label", text(key))
      .attr("title", text(key))
      .append($(ATTACHMENT_ICONS[kind]));
  }

  function decorateAttachmentRow($row) {
    if (!$row || !$row.length) return $row;
    if ($row.find("[data-attachment-download]").length) return $row;
    /* The row itself stays class-carried (`.td-file`) — BLOCKS.md B09 keeps
       `[data-attachment-row]` / `-name` / `-size` as the implementation's own
       hooks, and a contract is not rewritten from an implementation. Only the
       two affordances this round adds are hooks. */
    $row.append(
      $("<span class='td-file-actions'></span>")
        .append(attachmentButton("download"))
        .append(attachmentButton("remove"))
    );
    return $row;
  }

  function attachmentEmptyState() {
    return $('<span class="text-xs text-td-ink-3"></span>')
      .attr("data-i18n", "attachments.none")
      .text(text("attachments.none"));
  }

  /* A size read off the picked file, stated the way the card states it: whole
     KB below a megabyte, one decimal above, and never a bare zero. */
  function attachmentSizeLabel(bytes) {
    if (!bytes || bytes < 0) return "0 KB";
    if (bytes < 1024) return "1 KB";
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function attachmentRow(name, size) {
    return decorateAttachmentRow(
      $("<div class='td-file'></div>")
        .append($(ATTACHMENT_ICONS.file))
        .append($("<span class='td-file-name'></span>").text(name))
        .append($("<span class='td-file-size'></span>").text(size))
    );
  }

  /* R12x — whether the board area's filter bar belongs on screen: the board and
     the list are the two views it narrows, and the top bar's toggle is what says
     whether it is open while either of them is current. */
  function boardAreaShowsBar() {
    if (state.view !== "board" && state.view !== "list") return false;
    return $("[data-filter-toggle]").attr("aria-pressed") === "true";
  }

  function setView(view) {
    state.view = view;

    /* R10 ① — the whole board view gives way, wrapper included: the
       board-level empty state is its other child, so hiding only the board
       would leave "No tasks match your filters" floating above the list. */
    $("[data-board-view]").prop("hidden", view !== "board");
    $("[data-list]").prop("hidden", view !== "list");

    /* R12x — the sidebar's four destinations are four views, not two views and
       two stand-ins. `[data-activity-view]` is B26; the fourth root (`waiting`)
       is the next sibling to land, and both are toggled from here already so a
       nav press needs no branch of its own. */
    $("[data-activity-view]").prop("hidden", view !== "activity");
    $("[data-waiting-view]").prop("hidden", view !== "waiting");

    /* Active-agents design round (TP-0613) — B28 is the fifth destination. A
       nav press arrives with no role in force, so entering the view here
       clears the selection and the page shows its overview face; the roster
       press path (`selectAgentsRole`) sets the role *before* routing and is
       why the clear happens only on this nav entry. */
    $("[data-agents-view]").prop("hidden", view !== "agents");
    if (view === "agents") {
      selectAgentsTab("overview");
      selectAgentsRole(null);
    }

    /* R12x — the filter bar belongs to the board area: it narrows cards, and the
       activity feed is narrowed by its own three controls, so above the feed it
       would be a row of controls that changes nothing. It stands down on the two
       destinations that are not the board area and comes back on the toggle's own
       state, which is what keeps the top bar's button honest. */
    $("[data-filters]").prop("hidden", !boardAreaShowsBar());

    $("[data-view-toggle] [data-view]").each(function () {
      var $button = $(this);
      $button.attr(
        "aria-pressed",
        String($button.attr("data-view") === view)
      );
    });

    /* R12x — exactly one nav item is current, out of the sidebar's four and not
       the toggle's two: what the reader pressed is what reads as current. The
       scope stays `[data-nav]`, because the project rows below carry the same
       attribute for the current project. */
    $("[data-nav-item]").each(function () {
      var $item = $(this);
      if ($item.attr("data-nav-item") === view) {
        $item.attr("aria-current", "page");
      } else {
        $item.removeAttr("aria-current");
      }
    });

    /* R9 ③ — opening the list is a fetch: the skeleton holds the row heights
       first and the rows replace it when the data lands. The delay is what makes
       both states reachable from the interface, and it is the timeline the
       original complaint described. Re-entering the view reloads; a filter pass
       over rows already on screen does not (it calls `renderList` direct). */
    window.clearTimeout(state.listTimer);
    if (view === "list") {
      setListState("loading");
      state.listTimer = window.setTimeout(renderList, LIST_LOAD_MS);
    }
  }

  /* ------------------------------------------- B28 · agents view · selection */

  /* The one truth of the Agents view is the root's own attribute:
     `[data-agents-view] data-agents-role`. Present and non-empty = the view
     is scoped to that roster role; absent or empty = the overview face. One
     writer (`selectAgentsRole`) and one reader (`renderAgentsView`) keep the
     restatement single-pass, the same shape B04's assignee control gives its
     value — which is also why the roster press and the in-view select press
     are the same one call plus a render, never two code paths. */
  function agentsRole() {
    var value = $("[data-agents-view]").attr("data-agents-role");
    return value == null || value === "" ? null : String(value);
  }

  function agentsTab() {
    var tab = $("[data-agents-view]").attr("data-agents-active-tab");
    return tab === "routing" ? "routing" : "overview";
  }

  function selectAgentsTab(tab) {
    var next = tab === "routing" ? "routing" : "overview";
    $("[data-agents-view]").attr("data-agents-active-tab", next);
    renderAgentsView();
  }

  /* Writes the role parameter (null clears it) and restates the page. */
  function selectAgentsRole(name) {
    var $root = $("[data-agents-view]");
    if (name == null || name === "") {
      $root.removeAttr("data-agents-role");
    } else {
      $root.attr("data-agents-role", String(name));
    }
    renderAgentsView();
  }

  /* Restates the three regions from the one truth: each row's select button
     is `aria-current="true"` exactly when it names the role in force; the
     runs header names the scope with its role chip; and exactly one of the
     four run-area faces is on screen — the role's own group, the empty state
     (a named role whose window holds no rows; the demo's linus is that
     role), the unselected hint, or nothing at all when the view is elsewhere.
     Re-entry is idempotent: selecting the role already in force rewrites the
     same truth, like choosing the same activity filter again. */
  function renderAgentsView() {
    var role = agentsRole();
    var tab = agentsTab();
    var $root = $("[data-agents-view]");
    var shown = !$root.prop("hidden");

    $root.find("[data-agents-tab]").each(function () {
      var $btn = $(this);
      $btn.attr("aria-pressed", String($btn.attr("data-agents-tab") === tab));
    });
    $root.find('[data-agents-panel="overview"]').prop("hidden", tab !== "overview");
    $root.find('[data-agents-panel="routing"]').prop("hidden", tab !== "routing");

    $root.find("[data-agents-row]").each(function () {
      var $row = $(this);
      var isRole = role != null && $row.attr("data-agents-name") === role;
      $row.find("[data-agents-select]").attr("aria-current", isRole ? "true" : "false");
    });

    var $chip = $root.find("[data-agents-runs-role]");
    if (role != null) {
      $chip.text(role);
      $chip.removeAttr("hidden");
    } else {
      $chip.attr("hidden", "");
      $chip.text("");
    }

    var $unselected = $root.find("[data-agents-runs-unselected]");
    var $empty = $root.find("[data-agents-runs-empty]");
    var $list = $root.find("[data-agents-runs-body]");
    var hasRows = false;
    var overviewShown = shown && tab === "overview";
    $root.find("[data-agents-run-group]").each(function () {
      var $group = $(this);
      var show = overviewShown && role != null && $group.attr("data-agents-run-group") === role;
      $group.prop("hidden", !show);
      if (show) hasRows = $group.find("[data-agents-run]").length > 0;
    });

    $unselected.prop("hidden", !overviewShown || role != null);
    $empty.prop("hidden", !overviewShown || role == null || hasRows);
    $list.prop("hidden", !overviewShown || role == null || !hasRows);

    /* The empty sentence names its role, so the arg rides on the element and
       is restated here — a language switch re-translates the attribute seat,
       and a role change re-words the sentence around the new name. */
    if (role != null) {
      $empty.find(".td-empty-title").attr("data-i18n-arg", role);
    }
  }

  /* --------------------------------------- B28.3 · LLM routing rules editor */
  var ROUTING_MAX_RULES = 64;
  var ROUTING_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
  var ROUTING_ROLES = ["jobs", "linus", "simons", "elon", "turing", "assistant"];
  var ROUTING_KINDS = ["task", "review", "evolution"];
  var ROUTING_PLATFORMS = ["claude", "codex", "pi", "antigravity"];
  var ROUTING_MODELS = {
    claude: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5", "opusplan"],
    codex: ["gpt-5.3-codex", "gpt-5.2-codex", "gpt-5.1-codex-mini"],
    pi: ["claude-sonnet-4-6", "gemini-2.5-pro", "deepseek-r1"],
    antigravity: [],
  };
  var routingDirty = false;
  var routingNextId = 4;
  var routingSavedRules = null;

  function splitRoutingValues(raw) {
    if (!raw) return [];
    var out = [];
    String(raw)
      .split(",")
      .forEach(function (part) {
        var trimmed = $.trim(part);
        if (trimmed && out.indexOf(trimmed) === -1) out.push(trimmed);
      });
    return out;
  }

  function routingCapsuleSummary(values, allKey) {
    if (!values.length) return text(allKey);
    if (values.length === 1) return values[0];
    return values[0] + " +" + String(values.length - 1);
  }

  function setRoutingDirty(dirty) {
    routingDirty = Boolean(dirty);
    var $state = $("[data-routing-draft-state]");
    var key = routingDirty ? "routing.draft.dirty" : "routing.draft.clean";
    $state
      .attr("data-routing-dirty", String(routingDirty))
      .attr("data-i18n", key)
      .text(text(key));
    $("[data-routing-discard]").prop("hidden", !routingDirty);
    $("[data-routing-save]").prop("disabled", !routingDirty);
  }

  function setRoutingError(key) {
    var $err = $("[data-routing-error]");
    if (!key) {
      $err.prop("hidden", true).text("").removeAttr("data-i18n");
      return;
    }
    $err.attr("data-i18n", key).text(text(key)).prop("hidden", false);
  }

  function syncRoutingCapsule($capsule, optAttr, allKey, summarySel) {
    var values = splitRoutingValues($capsule.attr("data-routing-values"));
    var scoped = values.length > 0;
    $capsule.attr("data-routing-scoped", String(scoped));
    $capsule.find(summarySel).text(routingCapsuleSummary(values, allKey));
    $capsule.find("[" + optAttr + "]").each(function () {
      var $opt = $(this);
      var val = $opt.attr(optAttr);
      var pressed = val === "all" ? !scoped : values.indexOf(val) !== -1;
      $opt.attr("aria-pressed", String(pressed));
    });
    return values;
  }

  function refreshRoutingLedger() {
    var $rules = $("[data-routing-rules] [data-routing-rule]");
    var count = $rules.length;
    $("[data-routing-count]").text(text("routing.rules.limit", count, ROUTING_MAX_RULES));
    $("[data-routing-empty]").prop("hidden", count > 0);
    $("[data-routing-add]").prop("disabled", count >= ROUTING_MAX_RULES);

    $rules.each(function (idx) {
      var $row = $(this);
      $row.find("[data-routing-rank]").text("#" + String(idx + 1));
      $row.find("[data-routing-move-up]").prop("disabled", idx === 0);
      $row.find("[data-routing-move-down]").prop("disabled", idx === count - 1);

      var enabled = $row.find("[data-routing-enabled]").prop("checked");
      $row.attr("data-routing-rule-enabled", String(enabled));

      var roles = syncRoutingCapsule(
        $row.find("[data-routing-roles]"),
        "data-routing-role-opt",
        "routing.rule.allRoles",
        "[data-routing-roles-summary]"
      );
      var kinds = syncRoutingCapsule(
        $row.find("[data-routing-kinds]"),
        "data-routing-kind-opt",
        "routing.rule.allKinds",
        "[data-routing-kinds-summary]"
      );

      var hasFilter = roles.length > 0 || kinds.length > 0;
      var phKey = hasFilter ? "routing.rule.promptOptional" : "routing.rule.promptRequired";
      $row
        .find("[data-routing-prompt]")
        .attr("data-i18n-placeholder", phKey)
        .attr("placeholder", text(phKey));
    });

    setRoutingDirty(routingDirty);
  }

  function snapshotRoutingRules() {
    var items = [];
    $("[data-routing-rules] [data-routing-rule]").each(function () {
      var $row = $(this);
      items.push({
        id: $row.attr("data-routing-rule") || "rule_" + String(routingNextId++),
        enabled: $row.find("[data-routing-enabled]").prop("checked"),
        roles: splitRoutingValues($row.find("[data-routing-roles]").attr("data-routing-values")),
        kinds: splitRoutingValues($row.find("[data-routing-kinds]").attr("data-routing-values")),
        prompt: String($row.find("[data-routing-prompt]").val() || ""),
        targetKind: String($row.find("[data-routing-target-kind]").val() || "auto"),
        targetModel: String($row.find("[data-routing-target-model]").val() || ""),
      });
    });
    return items;
  }

  function buildRoutingRuleRow(spec) {
    var id = spec.id || "rule_" + String(routingNextId++);
    var enabled = spec.enabled !== false;
    var roles = spec.roles || [];
    var kinds = spec.kinds || [];
    var targetKind = spec.targetKind || "auto";
    var targetModel = spec.targetModel || "";
    var promptVal = spec.prompt || "";

    var $row = $('<article class="td-routing-rule"></article>')
      .attr("data-routing-rule", id)
      .attr("data-routing-rule-enabled", String(enabled));

    var $top = $('<div class="td-routing-rule-top"></div>');
    $top.append('<span class="td-routing-rank td-mono" data-routing-rank>#1</span>');
    $top.append(
      $('<input type="checkbox" class="toggle toggle-xs td-toggle" data-routing-enabled />')
        .prop("checked", enabled)
        .attr("data-i18n-aria-label", "routing.rule.enable")
        .attr("aria-label", text("routing.rule.enable"))
    );

    var $roleDetails = $('<details class="dropdown td-routing-capsule" data-routing-roles data-dismiss-on-outside></details>')
      .attr("data-routing-values", roles.join(","));
    $roleDetails.append(
      $('<summary class="td-routing-capsule-btn"></summary>')
        .append($('<span class="td-routing-capsule-k" data-i18n="routing.rule.rolesLabel"></span>').text(text("routing.rule.rolesLabel")))
        .append($('<span class="td-routing-capsule-v td-mono" data-routing-roles-summary></span>'))
        .append('<svg class="td-icon td-icon-xs" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6.5 8 10.5 12 6.5" /></svg>')
    );
    var $roleUl = $('<ul class="dropdown-content td-routing-capsule-panel" role="group"></ul>')
      .attr("data-i18n-aria-label", "routing.rule.rolesLabel")
      .attr("aria-label", text("routing.rule.rolesLabel"));
    $roleUl.append(
      $("<li></li>").append(
        $('<button type="button" class="td-routing-opt" data-routing-role-opt="all" data-i18n="routing.rule.allRoles"></button>').text(text("routing.rule.allRoles"))
      )
    );
    ROUTING_ROLES.forEach(function (r) {
      $roleUl.append(
        $("<li></li>").append(
          $('<button type="button" class="td-routing-opt td-mono"></button>')
            .attr("data-routing-role-opt", r)
            .text(r)
        )
      );
    });
    $roleDetails.append($roleUl);
    $top.append($roleDetails);

    var $kindDetails = $('<details class="dropdown td-routing-capsule" data-routing-kinds data-dismiss-on-outside></details>')
      .attr("data-routing-values", kinds.join(","));
    $kindDetails.append(
      $('<summary class="td-routing-capsule-btn"></summary>')
        .append($('<span class="td-routing-capsule-k" data-i18n="routing.rule.kindsLabel"></span>').text(text("routing.rule.kindsLabel")))
        .append($('<span class="td-routing-capsule-v td-mono" data-routing-kinds-summary></span>'))
        .append('<svg class="td-icon td-icon-xs" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6.5 8 10.5 12 6.5" /></svg>')
    );
    var $kindUl = $('<ul class="dropdown-content td-routing-capsule-panel" role="group"></ul>')
      .attr("data-i18n-aria-label", "routing.rule.kindsLabel")
      .attr("aria-label", text("routing.rule.kindsLabel"));
    $kindUl.append(
      $("<li></li>").append(
        $('<button type="button" class="td-routing-opt" data-routing-kind-opt="all" data-i18n="routing.rule.allKinds"></button>').text(text("routing.rule.allKinds"))
      )
    );
    ROUTING_KINDS.forEach(function (k) {
      $kindUl.append(
        $("<li></li>").append(
          $('<button type="button" class="td-routing-opt td-mono"></button>')
            .attr("data-routing-kind-opt", k)
            .text(k)
        )
      );
    });
    $kindDetails.append($kindUl);
    $top.append($kindDetails);

    var $actions = $('<div class="td-routing-rule-actions"></div>');
    $actions.append(
      $('<button type="button" class="td-iconbtn td-routing-act" data-routing-move-up></button>')
        .attr("data-i18n-aria-label", "routing.rule.moveUp")
        .attr("data-i18n-title", "routing.rule.moveUp")
        .attr("aria-label", text("routing.rule.moveUp"))
        .attr("title", text("routing.rule.moveUp"))
        .append('<svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M18 15l-6-6-6 6" /></svg>')
    );
    $actions.append(
      $('<button type="button" class="td-iconbtn td-routing-act" data-routing-move-down></button>')
        .attr("data-i18n-aria-label", "routing.rule.moveDown")
        .attr("data-i18n-title", "routing.rule.moveDown")
        .attr("aria-label", text("routing.rule.moveDown"))
        .attr("title", text("routing.rule.moveDown"))
        .append('<svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 9l6 6 6-6" /></svg>')
    );
    $actions.append(
      $('<button type="button" class="td-iconbtn td-routing-act" data-routing-delete></button>')
        .attr("data-i18n-aria-label", "routing.rule.delete")
        .attr("data-i18n-title", "routing.rule.delete")
        .attr("aria-label", text("routing.rule.delete"))
        .attr("title", text("routing.rule.delete"))
        .append('<svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18" /></svg>')
    );
    $top.append($actions);
    $row.append($top);

    var $body = $('<div class="td-routing-rule-body"></div>');
    var $prompt = $('<textarea rows="2" class="textarea td-input td-routing-prompt" data-routing-prompt></textarea>')
      .attr("data-i18n-aria-label", "routing.rule.promptLabel")
      .attr("aria-label", text("routing.rule.promptLabel"))
      .val(promptVal);
    $body.append($('<div class="td-routing-prompt-wrap"></div>').append($prompt));

    var $target = $('<div class="td-routing-target"></div>');
    var $kindSel = $('<select class="select select-sm td-select td-routing-kind-select" data-routing-target-kind></select>')
      .attr("data-i18n-aria-label", "routing.rule.platformLabel")
      .attr("aria-label", text("routing.rule.platformLabel"));
    $kindSel.append($('<option value="auto" data-i18n="routing.rule.platformAuto"></option>').text(text("routing.rule.platformAuto")));
    ROUTING_PLATFORMS.forEach(function (p) {
      $kindSel.append($("<option></option>").attr("value", p).text(p));
    });
    $kindSel.val(targetKind);
    $target.append($kindSel);

    var $combo = $('<div class="td-combo td-routing-model-combo" data-routing-model-combo></div>');
    $combo.append(
      $('<input type="text" class="input td-input td-mono td-routing-model-input" data-routing-target-model autocomplete="off" />')
        .val(targetModel)
        .attr("data-i18n-aria-label", "routing.rule.modelLabel")
        .attr("data-i18n-placeholder", "routing.rule.modelPlaceholder")
        .attr("aria-label", text("routing.rule.modelLabel"))
        .attr("placeholder", text("routing.rule.modelPlaceholder"))
    );
    $combo.append('<ul class="td-combo-menu td-routing-model-panel" data-routing-model-menu hidden></ul>');
    $target.append($combo);
    $body.append($target);
    $row.append($body);

    return $row;
  }

  function routingCatalogEntries(platform) {
    var entries = [];
    var seen = {};
    var kinds = platform === "auto" ? ROUTING_PLATFORMS : [platform];
    kinds.forEach(function (k) {
      (ROUTING_MODELS[k] || []).forEach(function (modelId) {
        var key = k + "::" + modelId;
        if (seen[key]) return;
        seen[key] = true;
        entries.push({ model: modelId, platform: k });
      });
    });
    return entries;
  }

  function openRoutingModelMenu($input) {
    var $row = $input.closest("[data-routing-rule]");
    var $combo = $input.closest("[data-routing-model-combo]");
    var $panel = $combo.find("[data-routing-model-menu]");
    var platform = String($row.find("[data-routing-target-kind]").val() || "auto");
    var query = $.trim(String($input.val() || "")).toLowerCase();
    var entries = routingCatalogEntries(platform);

    $("[data-routing-model-menu]").not($panel).prop("hidden", true);
    $panel.empty();

    var exact = false;
    entries.forEach(function (entry) {
      if (entry.model.toLowerCase() === query) exact = true;
      if (query && entry.model.toLowerCase().indexOf(query) === -1 && entry.platform.indexOf(query) === -1) {
        return;
      }
      var $btn = $('<button type="button" class="td-routing-model-opt"></button>')
        .attr("data-routing-model-opt", entry.model)
        .append($('<span class="td-routing-model-id td-mono"></span>').text(entry.model))
        .append($('<span class="td-routing-model-meta td-mono"></span>').text(entry.platform));
      $panel.append($("<li></li>").append($btn));
    });

    var rawVal = $.trim(String($input.val() || ""));
    if (rawVal && !exact && ROUTING_MODEL_RE.test(rawVal)) {
      var $custom = $('<button type="button" class="td-routing-model-opt"></button>')
        .attr("data-routing-model-opt", rawVal)
        .append($('<span class="td-routing-model-id td-mono"></span>').text(rawVal))
        .append($('<span class="td-routing-model-meta"></span>').text(text("routing.rule.customModel")));
      $panel.append($("<li></li>").append($custom));
    }

    $panel.prop("hidden", $panel.children().length === 0);
  }

  function closeRoutingModelMenus() {
    $("[data-routing-model-menu]").prop("hidden", true);
  }

  function validateAndSaveRoutingRules() {
    var valid = true;
    var firstError = null;
    $("[data-routing-rules] [data-routing-rule]").each(function () {
      var $row = $(this);
      var $prompt = $row.find("[data-routing-prompt]");
      var $model = $row.find("[data-routing-target-model]");
      var roles = splitRoutingValues($row.find("[data-routing-roles]").attr("data-routing-values"));
      var kinds = splitRoutingValues($row.find("[data-routing-kinds]").attr("data-routing-values"));
      var promptVal = $.trim(String($prompt.val() || ""));
      var modelVal = $.trim(String($model.val() || ""));

      var condOk = promptVal.length > 0 || roles.length > 0 || kinds.length > 0;
      $prompt.attr("aria-invalid", condOk ? "false" : "true");
      if (!condOk && valid) {
        valid = false;
        firstError = "routing.draft.invalidCondition";
      }

      var modelOk = ROUTING_MODEL_RE.test(modelVal);
      $model.attr("aria-invalid", modelOk ? "false" : "true");
      if (!modelOk && valid) {
        valid = false;
        firstError = "routing.draft.invalidModel";
      }
    });

    if (!valid) {
      setRoutingError(firstError);
      return;
    }

    setRoutingError(null);
    routingSavedRules = snapshotRoutingRules();
    setRoutingDirty(false);
    bumpRevision();
    toast(text("routing.savedToast"), "success");
  }

  function readAgentsQuery() {
    var search = window.location.search || "";
    if (!search) return;
    var qs = search.charAt(0) === "?" ? search.slice(1) : search;
    var tabParam = null;
    qs.split("&").forEach(function (pair) {
      var bits = pair.split("=");
      if (decodeURIComponent(bits[0] || "") === "tab") {
        tabParam = decodeURIComponent(bits[1] || "");
      }
    });
    if (tabParam === "routing") {
      setView("agents");
      selectAgentsTab("routing");
    }
  }

  /* List rows are derived from the cards that survived the current filters. */
  function renderList() {
    var $host = $("[data-list-rows]");
    var markup = $.trim($("[data-list-row-template]").html() || "");
    if (!$host.length || !markup) return;

    $host.empty();

    var rows = 0;
    $("[data-card]:not([hidden])").each(function () {
      var $card = $(this);
      var $row = $(markup);
      var status = attr($card, "status");
      var priority = attr($card, "priority");

      var identifier = attr($card, "identifier");
      $row.attr("data-identifier", identifier);
      $row
        .find("[data-list-identifier]")
        .text(identifierText(identifier))
        .attr("title", identifier);
      $row.find("[data-list-title]").text($card.find("[data-card-title]").text());
      $row
        .find("[data-list-status]")
        .attr("data-status", status)
        .find("[data-list-status-label]")
        .text(statusLabel(status));
      $row.find("[data-list-assignee]").text(attr($card, "assignee"));
      $row
        .find("[data-list-priority]")
        .attr("data-priority", priority)
        .attr("aria-label", text("prop.priorityValue", priorityLabel(priority)))
        .find("[data-list-priority-label]")
        .text(priorityLabel(priority));
      $row.find("[data-list-revision]").text(attr($card, "version"));
      $host.append($row);
      rows++;
    });

    if (!rows) {
      $host.append(
        $('<div class="td-empty"></div>').append(
          $('<span class="td-empty-title"></span>').text(text("list.emptyRow"))
        )
      );
    }

    /* the rows are on screen, so the skeleton goes — and the attribute says so */
    setListState("data");
  }

  /* ------------------------------------------------------- i18n · switch -- */

  /* One pass over every translated hook in the document: `data-i18n` sets the
     text, the three attribute variants set placeholder / aria-label / title.
     `data-i18n-arg` supplies a `%s` value that is itself looked up as a key, so
     a column hint can name its own status in whatever language is active. */
  function applyLang(lang) {
    if (LANGS.indexOf(lang) === -1) lang = "en";
    state.lang = lang;
    $("html").attr("lang", lang === "zh" ? "zh-CN" : "en");

    translateTree($(document));

    applyLanguageOptions();

    refreshGeneratedCopy();
  }

  /* Resolves one hook. The optional `data-i18n-arg` is looked up as a key
     first, so `column.add` + `status.todo` reads "Add task to To Do" in
     English and "在待办中新建任务" in Chinese. */
  function translated($el, keyAttribute) {
    var key = $el.attr(keyAttribute);
    var arg = $el.attr("data-i18n-arg");
    return arg ? text(key, text(arg)) : text(key);
  }

  /* Rewrites every translation hook inside a subtree. Called for the whole
     document on a language switch, and for the drawer on open — the drawer's
     body is copied out of an inert <template>, which the document pass cannot
     reach, so it needs the same treatment once it lands. */
  function translateTree($scope) {
    $scope.find("[data-i18n]").each(function () {
      $(this).text(translated($(this), "data-i18n"));
    });

    $scope.find("[data-i18n-placeholder]").each(function () {
      $(this).attr("placeholder", translated($(this), "data-i18n-placeholder"));
    });

    $scope.find("[data-i18n-aria-label]").each(function () {
      $(this).attr("aria-label", translated($(this), "data-i18n-aria-label"));
    });

    $scope.find("[data-i18n-title]").each(function () {
      $(this).attr("title", translated($(this), "data-i18n-title"));
    });
  }

  /* The two glyphs are inline SVG, and SVG elements carry no `hidden` IDL
     attribute — `prop("hidden", …)` writes a JS expando and the `[hidden]` rule
     never matches. The attribute is what hides them. */
  function showGlyph($glyph, show) {
    if (show) $glyph.removeAttr("hidden");
    else $glyph.attr("hidden", "");
  }

  /* The theme cell is a three-state cycle — Light → Dark → Auto → Light — and
     this function is its only writer. `data-theme-mode` on `<html>` (mirrored
     on the cell) is the machine-checkable state, `data-theme` on `<html>` is
     what the CSS reads, the glyph and the name say the state in force, and
     `aria-label` names both the state in force and the one a press reaches —
     so the switch and the document can never disagree.

     `Auto` is resolved by CSS alone: `html[data-theme="auto"]` follows
     `prefers-color-scheme` in `src/input.css`. Nothing here reads `matchMedia`,
     and nothing is written to storage. Light is the no-record default, which
     is why the markup ships `data-theme-mode="light"`. */
  var THEME_MODES = ["light", "dark", "auto"];

  /* `data-theme` is the CSS hook: Light keeps the explicit light theme name
     (`meerkat-taskpanel`), and Auto gets a value of its own so the media query can
     match it. */
  var THEME_ATTR = { light: "meerkat-taskpanel", dark: "dark", auto: "auto" };

  /* One toast per mode; the cycle reports the mode it landed on. */
  var THEME_TOAST = {
    light: "toast.themeLight",
    dark: "toast.themeDark",
    auto: "toast.themeAuto",
  };

  function themeMode() {
    var mode = $("html").attr("data-theme-mode");
    return THEME_MODES.indexOf(mode) === -1 ? THEME_MODES[0] : mode;
  }

  function nextThemeMode(mode) {
    return THEME_MODES[(THEME_MODES.indexOf(mode) + 1) % THEME_MODES.length];
  }

  function applyTheme(mode) {
    if (THEME_MODES.indexOf(mode) === -1) mode = THEME_MODES[0];
    var $switch = $("[data-theme-switch]");
    var label = text(
      "access.theme.aria",
      text("access.theme." + mode),
      text("access.theme." + nextThemeMode(mode))
    );
    $("html")
      .attr("data-theme", THEME_ATTR[mode])
      .attr("data-theme-mode", mode);
    showGlyph($switch.find('[data-theme-icon="light"]'), mode === "light");
    showGlyph($switch.find('[data-theme-icon="dark"]'), mode === "dark");
    showGlyph($switch.find('[data-theme-icon="auto"]'), mode === "auto");
    $switch
      .attr("data-theme-mode", mode)
      .attr("aria-label", label)
      .attr("title", label)
      .find("[data-theme-label]")
      .text(text("access.theme." + mode));
  }

  /* Same idea for the language: `<html lang>`, the language's own short name in
     the footer trigger, and which option in the menu reads as chosen. */
  function applyLanguageOptions() {
    $("[data-lang-label]").text(text("access.lang.short." + state.lang));
    $("[data-lang-option]").each(function () {
      var $option = $(this);
      $option.attr("aria-pressed", String($option.attr("data-lang-option") === state.lang));
    });
  }

  /* Copy the interaction layer writes itself — card attributes, drawer property
     values, the theme button's promise — has no static hook to rewrite, so it
     is regenerated from the current state on every language change. */
  function refreshGeneratedCopy() {
    applyTheme(themeMode());

    $("[data-card]").each(function () {
      var $card = $(this);
      var priorityCopy = text(
        "prop.priorityValue",
        priorityLabel(attr($card, "priority"))
      );
      $card
        .find("[data-card-stripe]")
        .attr("title", statusLabel(attr($card, "status")));
      $card
        .find("[data-card-priority]")
        .attr("aria-label", priorityCopy)
        .attr("title", priorityCopy);
      $card
        .find("[data-card-menu]")
        .attr("aria-label", text("card.move", attr($card, "identifier")));
    });

    var $drawer = $("[data-detail-drawer]");
    if ($drawer.attr("data-state") === "open") {
      var status = $drawer.find("[data-detail-status]").attr("data-status");
      var priority = $drawer.find("[data-detail-priority]").attr("data-priority");
      $drawer
        .find("[data-detail-status-label], [data-detail-status-chip-label]")
        .text(statusLabel(status));
      $drawer.find("[data-detail-priority-label]").text(priorityLabel(priority));
      $drawer
        .find("[data-detail-priority] .td-pri")
        .attr("aria-label", text("prop.priorityValue", priorityLabel(priority)));

      /* TP-0234 — an open drawer's evolution counts are regenerated in the new
         language from the card they belong to, not from the drawer's own last
         render. */
      var $openCard = $(
        '[data-card][data-identifier="' +
          $drawer.attr("data-identifier") +
          '"]'
      );
      if ($openCard.length) renderEvolutionDetail($openCard);
    }

    renderToken();

    /* R12x — the feed's computed copy rides the same pass: the elapsed-time
       cells and the fixed date headings are words, and the entry count is a
       sentence around a number. */
    refreshActivityCopy();

    /* R15 ① — and so do the three activity triggers: their copy is the chosen
       row's, which `translateTree` has just re-worded, so the restatement has to
       come after it. */
    renderActivityFilters();

    refreshRoutingLedger();

    applyFilters();
  }

  function setLang(lang) {
    if (LANGS.indexOf(lang) === -1 || lang === state.lang) return;
    applyLang(lang);
    toast(lang === "zh" ? text("toast.langZh") : text("toast.langEn"), "info");
  }

  /* ------------------------------------------------ overlay focus helper -- */

  /* A panel that is still `visibility: hidden` on the frame it opens cannot
     take focus, so the whole opening is deferred by one transition length —
     the same 200ms the closing paths wait out. Shared by the drawer, the states
     showcase and all three dialogs so they behave alike. */
  function focusWhenOpen($target, $panel) {
    window.setTimeout(function () {
      if ($panel.attr("data-state") === "open") $target.trigger("focus");
    }, 200);
  }

  /* ------------------------------------------ the language menu ----------- */

  /* The footer's centre cell is a dropdown, not an entry to a dialog. It is
     positioned the way the card's "Move to" menu is — `position: fixed` beside
     the invoking control — for the same reason: the sidebar is a scroll
     container, so an absolutely positioned menu would be clipped by it and
     would drag a scrollbar along with it. It opens upward, because the cell it
     belongs to sits at the bottom of the rail.
     The trigger's own box is read in viewport coordinates, which is what
     `position: fixed` is measured against; `offset()` is document-relative and
     so drifts once the sidebar has been scrolled. */
  function closeLangMenu() {
    $("[data-lang-menu]").prop("hidden", true).removeAttr("style");
    $("[data-lang-select]").attr("aria-expanded", "false");
  }

  function openLangMenu($button) {
    var $menu = $("[data-lang-menu]");
    var box = $button[0].getBoundingClientRect();
    $menu.prop("hidden", false);
    var width = $menu.outerWidth();
    var left = Math.max(
      8,
      Math.min(box.left + box.width - width, $(window).width() - width - 8)
    );
    $menu
      .css({
        position: "fixed",
        top: Math.max(8, box.top - $menu.outerHeight() - 4) + "px",
        left: left + "px",
        zIndex: 70,
      });
    $button.attr("aria-expanded", "true");
  }

  /* ------------------------------------------ dialog · B19 access --------- */

  /* The one remaining dialog. `data-state` drives the transition and `hidden`
     keeps the panel out of the static document; the panel leaves `hidden` a
     frame before `data-state` flips so the transition has a start point, and
     focus moves inside once it can take it. Closing lands the caret back on the
     footer cell that opened it. */
  function openAccess() {
    var $panel = $("[data-access-panel]");
    if ($panel.attr("data-state") === "open") return;
    $("[data-access-overlay]").prop("hidden", false).width();
    $("[data-access-overlay]").attr("data-state", "open");
    $panel.prop("hidden", false).width();
    $panel.attr("data-state", "open").attr("aria-hidden", "false");
    focusWhenOpen($("[data-access-close]"), $panel);
  }

  function closeAccess() {
    var $panel = $("[data-access-panel]");
    if ($panel.attr("data-state") !== "open") return;
    $panel.attr("data-state", "closed").attr("aria-hidden", "true");
    $("[data-access-overlay]").attr("data-state", "closed");
    window.setTimeout(function () {
      if ($panel.attr("data-state") !== "closed") return;
      $panel.prop("hidden", true);
      $("[data-access-overlay]").prop("hidden", true);
    }, 200);
    $("[data-access-open]").trigger("focus");
  }

  /* -------------------------------------------- B19 · access + token ------ */

  /* The panel shows a stand-in credential, never a real one: the value is
     generated here, masked here, and reset here. It is written to the DOM and
     to nothing else — no storage, no transport, no clipboard. */
  function maskToken(token) {
    var value = String(token);
    var head = value.slice(0, TOKEN_PREFIX.length);
    var bullets = "";
    for (var i = head.length; i < value.length; i++) bullets += "•";
    return head + bullets;
  }

  /* Seeded from Math.random() and Date.now(), then stretched with a Lehmer
     generator so the stand-in reads like a credential and differs on every
     reset while staying in memory only. */
  function newToken() {
    var alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    var seed =
      ((new Date().getTime() + Math.floor(Math.random() * 1000000000)) %
        2147483646) +
      1;
    var out = "";
    for (var i = 0; i < TOKEN_LENGTH; i++) {
      seed = (seed * 48271) % 2147483647;
      out += alphabet.charAt(seed % alphabet.length);
    }
    return TOKEN_PREFIX + out;
  }

  function renderToken() {
    var revealed = state.token.revealed;
    $("[data-token-value]").text(
      revealed ? state.token.value : maskToken(state.token.value)
    );
    $("[data-token-block]").attr("data-token-revealed", String(revealed));

    var $reveal = $("[data-token-reveal]");
    var label = revealed ? text("access.token.hide") : text("access.token.reveal");
    $reveal.attr("aria-pressed", String(revealed));
    $reveal.attr("aria-label", label).attr("title", label);
    $reveal.find('[data-token-icon="hidden"]').prop("hidden", revealed);
    $reveal.find('[data-token-icon="shown"]').prop("hidden", !revealed);
  }

  /* One whitelist row, built from the same markup the three seeded rows carry,
     so a row added at runtime is indistinguishable from a seeded one: same
     delegated handlers, same translation hooks. The row is a placeholder —
     the value is never validated, compared, stored or sent anywhere. */
  function cidrRow(value) {
    var $row = $('<li class="td-cidr-row" data-cidr-row></li>');

    var $input = $(
      '<input class="td-input td-mono td-cidr-value" type="text" autocomplete="off" spellcheck="false" data-cidr-value>'
    )
      .attr("data-i18n-aria-label", "access.cidr.value")
      .attr("aria-label", text("access.cidr.value"))
      .val(value || "");

    var $remove = $(
      '<button type="button" class="td-iconbtn" data-cidr-remove></button>'
    )
      .attr("data-i18n-aria-label", "access.cidr.remove")
      .attr("data-i18n-title", "access.cidr.remove")
      .attr("aria-label", text("access.cidr.remove"))
      .attr("title", text("access.cidr.remove"))
      .append(ICON_CLOSE);

    return $row.append($input).append($remove);
  }

  /* ------------------------------------------------------- I3 · details --- */

  function openDetail($card) {
    if (!$card || !$card.length) return;

    var data = {
      identifier: attr($card, "identifier"),
      internalId: attr($card, "id"),
      status: attr($card, "status"),
      priority: attr($card, "priority"),
      project: attr($card, "project"),
      assignee: attr($card, "assignee"),
      /* `kind` here has always meant the *actor* kind (the avatar's domain).
         The card's own kind is a different scalar, so it gets its own name. */
      kind: attr($card, "assignee-kind"),
      cardKind: attr($card, "kind") || "task",
      labels: attr($card, "labels"),
      version: attr($card, "version"),
    };

    var $drawer = $("[data-detail-drawer]");
    $drawer.attr("data-identifier", data.identifier);

    /* head + property grid -------------------------------------------------- */
    /* R12 — the head shows the card's whole id: this is the one identifier
       render point that is not capped (B07/B08 keep R8's ten characters plus
       an ellipsis), which is why `.td-id-full` rides on the span. The root's
       `data-identifier` above already carries the same value. */
    $drawer
      .find("[data-detail-identifier]")
      .text(data.identifier)
      .attr("title", data.identifier);
    $drawer
      .find("[data-detail-title]")
      .text($card.find("[data-card-title]").text() || data.identifier);

    $drawer
      .find("[data-detail-status-chip]")
      .attr("data-status", data.status)
      .find("[data-detail-status-chip-label]")
      .text(statusLabel(data.status));

    /* TP-0234 — the card's kind, beside its status. Task is the default and
       stays unmarked; every other kind carries the word. A container is also
       never claimable, so its Assignee row leaves rather than sitting there as
       an empty control — both halves of the pair carry the row hook because
       the property grid is flat. */
    var isContainer = data.cardKind === "evolution" || data.cardKind === "epic";
    var $kindChip = $drawer.find("[data-detail-kind]");
    $kindChip
      .attr("data-kind", data.cardKind)
      .prop("hidden", data.cardKind === "task")
      .find("[data-detail-kind-label]")
      .text(data.cardKind === "task" ? "" : text("kind." + data.cardKind));
    $drawer.find("[data-detail-assignee-row]").prop("hidden", isContainer);

    $drawer
      .find("[data-detail-status]")
      .attr("data-status", data.status)
      .find("[data-detail-status-label]")
      .text(statusLabel(data.status));

    var $priority = $drawer.find("[data-detail-priority]");
    $priority.attr("data-priority", data.priority);
    $priority.find("[data-detail-priority-label]").text(
      priorityLabel(data.priority)
    );
    $priority
      .find(".td-pri")
      .attr("aria-label", text("prop.priorityValue", priorityLabel(data.priority)));

    /* reuse the card's own monogram so card, list and drawer never disagree */
    var $avatar = $drawer.find("[data-detail-assignee-avatar]");
    var cardMono = $.trim($card.find("[data-card-assignee]").text());
    $avatar
      .text(cardMono || monogram(data.assignee))
      .attr("data-assignee-kind", data.kind);
    $avatar.attr("title", data.assignee);
    /* re-assignment reads off the same roster the create dialog offers */
    $drawer.find("[data-detail-assignee-label]").val(data.assignee);
    $drawer.find("[data-detail-assignee]").attr("data-assignee-kind", data.kind);

    /* agent cards advertise their platform next to the role name */
    var platform = $card.find("[data-card-agent-badge]").attr("data-agent-platform") || "";
    var $platformChip = $drawer.find("[data-detail-assignee-platform]");
    if (platform) {
      $platformChip
        .prop("hidden", false)
        .attr("data-agent-platform", platform)
        .text(platform);
    } else {
      $platformChip.prop("hidden", true);
    }

    /* reporter stands in for "created by" until the activity block takes over */
    var reporter = attr($card, "reporter") || ME;
    reporters.upsert(reporter);
    $drawer.find("[data-detail-reporter-label]").val(reporter);
    $drawer
      .find("[data-detail-reporter-avatar]")
      .text(monogram(reporter))
      .attr("title", reporter);

    /* R10 ② — opening a card is the baseline the drawer's editable fields are
       measured against, and it starts clean: these are the values a commit
       would have to differ from, and a drawer that still wore the previous
       card's verdict would be reporting on the wrong card. T-20261014-212017-3
       extended the set with the four surfaces this round made editable, so
       every field's baseline is seeded in the same place. */
    state.detailSaved = {
      assignee: data.assignee,
      reporter: reporter,
      status: data.status,
      priority: data.priority,
      description: "",
      attachments: "",
      depends: "",
    };
    state.detailSaveFailed = false;
    window.clearTimeout(state.detailSaveTimer);
    setDetailSaveState("idle");

    $drawer.find("[data-detail-project-label]").text(data.project);

    /* Labels are editable here too: the drawer carries the same control as the
       create dialog, with its own hook family. Fill the chips from the card's
       `data-labels`, naming each label in the spelling the card was written
       with — the board's adopted spelling — then clear the input and close the
       menu so a previously opened card leaves nothing behind. */
    var $detailLabelInput = $drawer.find("[data-detail-label-input]");
    $drawer.find("[data-detail-label-chips]").empty();
    $.each(String(data.labels || "").split(","), function (index, name) {
      var trimmed = $.trim(name);
      if (!trimmed) return;
      addComboChip($detailLabelInput, COMBO.detailLabels, trimmed, "");
    });
    $detailLabelInput.val("");
    $drawer.find("[data-detail-label-menu]").prop("hidden", true);

    $drawer.find("[data-detail-id]").text(data.internalId);
    $drawer.find("[data-detail-id-copy]").attr("data-copy-value", data.internalId);
    $drawer.find("[data-detail-version]").text(data.version);

    /* per-card body sections (inline <template data-detail-for="…">) -------- */
    var markup = $.trim(
      $('template[data-detail-for="' + data.identifier + '"]').html() || ""
    );
    var $source = $('<div data-detail-slot-source hidden></div>').append(
      markup ? $(markup) : ""
    );

    function fill(target, name, emptyKey) {
      var $target = $drawer.find(target);
      var $slot = $source.find('[data-slot="' + name + '"]');
      $target.empty();
      if ($slot.length && $slot.children().length) {
        $target.append($slot.children());
      } else if (emptyKey) {
        $target.append(
          $('<span class="text-xs text-td-ink-3"></span>')
            .attr("data-i18n", emptyKey)
            .text(text(emptyKey))
        );
      }
    }

    fill("[data-detail-description]", "description", "description.none");
    fill("[data-detail-relations]", "relations", "relations.none");
    fill("[data-detail-attachments]", "attachments", "attachments.none");
    fill("[data-detail-comments]", "comments", null);
    fill("[data-detail-activity]", "activity", null);

    var $sessionSlot = $source.find('[data-slot="agent-session"]');
    var $sessionSection = $drawer.find("[data-detail-agent-session]");
    var $sessionBody = $drawer.find("[data-detail-agent-session-body]");
    $sessionBody.empty();
    if ($sessionSlot.length && $sessionSlot.children().length) {
      $sessionBody.append($sessionSlot.children());
      $sessionSection.prop("hidden", false);
    } else {
      $sessionSection.prop("hidden", true);
    }

    /* TP-0234 — the evolution brief. Like the session trail it is card data
       rather than a shared shell: a task has no goal or round budget, so a card
       without the slot hides the whole section instead of showing an empty one.
       TP-0367 moved the criteria ledger to the Acceptance tab; this section
       keeps the goal, the progress counts and the budget. */
    var $evolutionSlot = $source.find('[data-slot="evolution"]');
    var $evolutionSection = $drawer.find("[data-detail-evolution]");
    var $evolutionBody = $drawer.find("[data-detail-evolution-body]");
    $evolutionBody.empty();
    if ($evolutionSlot.length && $evolutionSlot.children().length) {
      $evolutionBody.append($evolutionSlot.children());
      $evolutionSection.prop("hidden", false);
    } else {
      $evolutionSection.prop("hidden", true);
    }

    /* TP-0367 — the evolution's frozen criteria are its Acceptance list, and
       this is the one place they are rendered. The rows are card data like the
       description's: a card with no `acceptance` slot gets the shared demo rows
       back, so opening an evolution and then an ordinary task cannot leak the
       evolution's items into the task's tab. */
    if ($source.find('[data-slot="acceptance"]').length) {
      fill("[data-detail-acceptance-list]", "acceptance", null);
    } else {
      $drawer.find("[data-detail-acceptance-list]").html(acceptanceSampleHtml);
    }

    /* T-20261014-212017-3 — the markdown *source* this card's editor opens
       with. It rides beside the rendered description slot rather than in it
       (`fill` only ever reads `description`), and it has to be read before the
       scratch source is dropped — after this line the string is all that is
       left of it. A card without one falls back to the rendered text at edit
       time, which is what keeps the control working on the cards that predate
       the slot. */
    var $descriptionSource = $source.find('[data-slot="description-src"]');
    state.detailDescriptionSource = $descriptionSource.length
      ? String($descriptionSource.text())
      : "";

    $source.remove();

    /* the copied template still carries the language it was authored in */
    translateTree($drawer);

    /* T-20261014-154730-4 · I-3 — the pass above re-resolves every `data-i18n`
       hook it meets, and the status chip's label ships with a static
       `data-i18n="status.todo"` in the template, so the per-card status written
       into it at the top of this function is overwritten by the template's own
       default. The chip's text has to be restated *after* the translation —
       the same restatement `applyLang()` already makes for the drawer. */
    var restatedStatus = $drawer.find("[data-detail-status]").attr("data-status");
    $drawer
      .find("[data-detail-status-label], [data-detail-status-chip-label]")
      .text(statusLabel(restatedStatus));

    /* TP-0234 — the evolution section's numbers are copy, not content: the
       translate pass above has just re-worded the labels, and this restates
       the counts in the same language. It runs after the copy-in because the
       hooks it writes only exist once the slot has landed. */
    renderEvolutionDetail($card);

    /* ------------------- T-20261014-212017-3 · the edit surface ------------ */

    /* Everything below runs *after* the translation pass and the status
       restatement above, on purpose: the pass re-resolves every `data-i18n`
       seat it meets — including the ones the controls below carry — and a
       control left in a half-written state at that point would be re-worded
       out from under the card it belongs to. */

    /* depends_on. The card's `blocks` relation and this control are the same
       fact, so the card is the seed: each read-only link becomes
       a chip, and the row that carried them goes — one fact, one source, from
       here on the chips. */
    var $dependsInput = $drawer.find("[data-detail-depends-input]");
    $drawer.find("[data-detail-depends-chips]").empty();
    $drawer
      .find("[data-detail-relations] .td-rel-item")
      .each(function () {
        var $item = $(this);
        if (!$item.find('[data-i18n="relations.blocks"]').length) return;
        $item.find("[data-relation-link]").each(function () {
          var id = $.trim($(this).text());
          if (!id) return;
          addComboChip($dependsInput, COMBO.detailDepends, id, "");
        });
        $item.remove();
      });
    $dependsInput.val("");
    $drawer.find("[data-detail-depends-menu]").prop("hidden", true);

    /* Attachments — the card's rows are the same rows an upload makes, so both
       go through one decorator and neither can drift from the other. */
    $drawer.find("[data-detail-attachments] .td-file").each(function () {
      decorateAttachmentRow($(this));
    });

    /* Description — always opens on the rendered face, never on a draft a
       previous card left behind. */
    setDescriptionMode("read");

    /* Status and priority — menus shut, and the current value marked, so the
       ring starts where the card is rather than where the last card was. */
    closePropMenus();
    $.each(["[data-detail-status]", "[data-detail-priority]"], function (index, selector) {
      var $button = $drawer.find(selector);
      var shape = propMenuShape($button);
      $button
        .closest(".td-combo")
        .find(shape.option)
        .attr("aria-selected", "false")
        .filter("[" + shape.valueAttr + '="' + shape.current + '"]')
        .attr("aria-selected", "true");
    });

    /* Read-only. A terminal card — `done` or `canceled` — is not reversible,
       so the drawer shows it and offers no way to move it: every
       edit affordance is disabled together, from one list, so a control added
       later has one place to be enrolled. Elon's reopen is a privileged path
       and is deliberately not part of this surface. */
    var readOnly = data.status === "done" || data.status === "canceled";
    if (readOnly) $drawer.attr("data-readonly", "true");
    else $drawer.removeAttr("data-readonly");
    $drawer.find("[data-detail-readonly]").prop("hidden", !readOnly);
    var $editControls = $drawer.find(
      "[data-detail-status], [data-detail-priority], [data-detail-description-edit], " +
        "[data-attachment-upload], [data-attachment-download], [data-attachment-remove], " +
        "[data-detail-depends-input], [data-detail-depends-remove]"
    );
    if (readOnly) {
      $editControls.prop("disabled", true).attr("aria-disabled", "true");
    } else {
      $editControls.prop("disabled", false).removeAttr("aria-disabled");
    }

    /* selection + open state ----------------------------------------------- */
    $("[data-card]").attr("aria-selected", "false");
    $card.attr("aria-selected", "true");
    $("[data-detail-overlay]").prop("hidden", false).width();
    $("[data-detail-overlay]").attr("data-state", "open");
    $drawer.attr("data-state", "open").attr("aria-hidden", "false");
    focusWhenOpen($drawer.find("[data-detail-close]"), $drawer);
  }

  /* ------------------------------------------ B18 · states showcase ------- */

  function openStates() {
    var $panel = $("[data-states-panel]");
    if ($panel.attr("data-state") === "open") return;
    $("[data-states-overlay]").prop("hidden", false).width();
    $("[data-states-overlay]").attr("data-state", "open");
    $panel.attr("data-state", "open").attr("aria-hidden", "false");
    focusWhenOpen($("[data-states-close]"), $panel);
  }

  function closeStates() {
    var $panel = $("[data-states-panel]");
    if ($panel.attr("data-state") !== "open") return;
    $panel.attr("data-state", "closed").attr("aria-hidden", "true");
    $("[data-states-overlay]").attr("data-state", "closed");
    window.setTimeout(function () {
      if ($("[data-states-overlay]").attr("data-state") === "closed") {
        $("[data-states-overlay]").prop("hidden", true);
      }
    }, 200);
    $("[data-states-open]").trigger("focus");
  }

  function closeDetail() {
    var $drawer = $("[data-detail-drawer]");
    if ($drawer.attr("data-state") !== "open") return;
    $drawer.attr("data-state", "closed").attr("aria-hidden", "true");
    /* T-20261014-212017-3 — the read-only face belongs to the card that was
       open, not to the drawer: a closed drawer must not carry one card's
       verdict into the next one it is asked to show. */
    $drawer.removeAttr("data-readonly");
    $drawer.find("[data-detail-readonly]").prop("hidden", true);
    $("[data-detail-overlay]").attr("data-state", "closed");
    window.setTimeout(function () {
      if ($("[data-detail-overlay]").attr("data-state") === "closed") {
        $("[data-detail-overlay]").prop("hidden", true);
      }
    }, 200);
    $("[data-card]").attr("aria-selected", "false");
  }

  /* ------------------------------------------------------- I2 · move menu - */

  function closeMoveMenu() {
    $("[data-move-menu]").prop("hidden", true).removeAttr("style");
    $("[data-card-menu]").attr("aria-expanded", "false");
  }

  function openMoveMenu($button) {
    var $menu = $("[data-move-menu]");
    var $card = $button.closest("[data-card]");
    state.moveIdentifier = attr($card, "identifier");

    $menu.prop("hidden", false);
    var offset = $button.offset();
    var width = $menu.outerWidth();
    var left = Math.max(
      8,
      Math.min(
        offset.left + $button.outerWidth() - width,
        $(window).width() - width - 8
      )
    );
    $menu
      .css({
        position: "fixed",
        top: offset.top + $button.outerHeight() + 4 + "px",
        left: left + "px",
        zIndex: 70,
      })
      .find("[data-move-to]")
      .each(function () {
        var current = $(this).attr("data-move-to") === attr($card, "status");
        $(this).attr("aria-current", String(current));
      });

    $button.attr("aria-expanded", "true");
  }

  /* --------------------------------------------------------- I9/I10 · modal */

  /* The composer holds one value, so the native reset plus the project and the
     box is the whole opening state. */
  function resetCreateTask($form) {
    if ($form[0] && typeof $form[0].reset === "function") $form[0].reset();
    $("[data-create-task-project]").val(state.project);
    $form.find("[data-create-task-text]").val("");
  }


  /* A native <dialog> can only be opened through showModal()/close(), which
     jQuery has no equivalent for — hence the direct element calls below. */
  function openModal(selector) {
    var el = $(selector)[0];
    if (el && typeof el.showModal === "function" && !el.open) el.showModal();
    else if (el) el.setAttribute("open", "open");
  }

  function closeModal(selector) {
    var el = $(selector)[0];
    if (el && typeof el.close === "function") el.close();
  }

  function nextIdentifier(project) {
    var prefix = PROJECT_PREFIX[project] || "TD";
    var highest = 0;
    $("[data-card]").each(function () {
      var id = attr($(this), "identifier");
      if (id.indexOf(prefix + "-") === 0) {
        highest = Math.max(highest, numeric(id));
      }
    });
    return prefix + "-" + (highest + 1);
  }

  function newInternalId() {
    var stamp = String(new Date().getTime()).slice(-8);
    return "td_01HQ9" + stamp;
  }

  var PRI_GLYPH =
    '<svg class="td-pri-glyph" viewBox="0 0 12 12" aria-hidden="true" focusable="false">' +
    '<rect x="2.5" y="2.5" width="7" height="7" rx="1"></rect>' +
    '<line x1="2" y1="6" x2="10" y2="6"></line></svg>';

  var ICON_RELATION =
    '<svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M10 14a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1 1M14 10a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1-1"></path></svg>';
  var ICON_ATTACH =
    '<svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M21 11 12.3 20a5 5 0 0 1-7-7l9.2-9.2a3.3 3.3 0 1 1 4.7 4.7l-9.2 9.2a1.7 1.7 0 1 1-2.3-2.4l8.5-8.5"></path></svg>';
  var ICON_COMMENT =
    '<svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M20 12a7.5 7.5 0 0 1-7.5 7.5H8l-4 2.5V12A7.5 7.5 0 0 1 11.5 4.5h1A7.5 7.5 0 0 1 20 12Z"></path></svg>';
  var ICON_KEBAB =
    '<svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<circle cx="12" cy="5" r="1.4" fill="currentColor" stroke="none"></circle>' +
    '<circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"></circle>' +
    '<circle cx="12" cy="19" r="1.4" fill="currentColor" stroke="none"></circle></svg>';
  var ICON_CLOSE =
    '<svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M6 6l12 12M18 6 6 18"></path></svg>';

  /* Builds the same hook-complete card markup as the static board. */
  function buildCard(task) {
    var $card = $('<article class="td-card" data-card draggable="true"></article>');
    $card.attr({
      "data-identifier": task.identifier,
      "data-id": task.internalId,
      "data-status": task.status,
      "data-priority": task.priority,
      "data-project": task.project,
      "data-assignee": task.assignee,
      "data-assignee-kind": task.kind,
      "data-labels": task.labels.join(","),
      "data-version": "v1",
      "data-comments": "0",
      "data-attachments": "0",
      "data-relations-parent": "0",
      "data-relations-blocks": "0",
      "data-relations-related": "0",
      "data-reporter": task.reporter,
      "data-done": String(task.status === "done"),
      "data-canceled": String(task.status === "canceled"),
    });

    var $stripe = $(
      '<span class="td-card-stripe" data-card-stripe aria-hidden="true"></span>'
    ).attr("title", statusLabel(task.status));
    $card.append($stripe);

    var $menu = $(
      '<button type="button" class="td-card-menu" data-card-menu aria-haspopup="menu" aria-expanded="false"></button>'
    )
      .attr("aria-label", text("card.move", task.identifier))
      .append(ICON_KEBAB);
    $card.append(
      $('<div class="td-card-top"></div>')
        .append(
          $('<span class="td-card-id td-id" data-card-identifier></span>')
            .text(identifierText(task.identifier))
            .attr("title", task.identifier)
        )
        .append($menu)
    );

    $card.append(
      $('<button type="button" class="td-card-title" data-card-title></button>').text(
        task.title
      )
    );

    var $labels = $('<div class="td-card-labels" data-card-labels></div>');
    $.each(task.labels, function (index, label) {
      $labels.append(
        $('<span class="td-chip td-chip-label"></span>')
          .attr("data-label", label)
          .text(label)
      );
    });
    if (task.labels.length) $card.append($labels);

    var $priority = $('<span class="td-pri" data-card-priority role="img"></span>')
      .attr("aria-label", text("prop.priorityValue", priorityLabel(task.priority)))
      .attr("title", text("prop.priorityValue", priorityLabel(task.priority)))
      .append(PRI_GLYPH);

    var $avatar = $('<span class="td-avatar" data-card-assignee></span>')
      .attr("title", task.assignee)
      .text(monogram(task.assignee));

    var $badge = $('<span class="td-agent-badge" data-card-agent-badge hidden></span>');
    var $role = $('<span class="td-agent-role td-mono" data-card-agent-role hidden></span>')
      .attr("title", task.assignee)
      .text(task.assignee);
    if (task.kind === "agent") {
      $avatar.prop("hidden", true);
      $badge
        .prop("hidden", false)
        .attr("data-agent-platform", task.platform)
        .text(task.platform);
      $role.prop("hidden", false);
    }

    var $meta =
      '<span class="td-meta" data-card-relations hidden>' +
      '<span data-relation-parent hidden>' +
      ICON_RELATION +
      '<span class="td-mono">0</span></span>' +
      '<span data-relation-blocks hidden>' +
      ICON_RELATION +
      '<span class="td-mono">0</span></span>' +
      '<span data-relation-related hidden>' +
      ICON_RELATION +
      '<span class="td-mono">0</span></span></span>' +
      '<span class="td-meta" data-card-attachment-count hidden title="Attachments">' +
      ICON_ATTACH +
      '<span class="td-mono">0</span></span>' +
      '<span class="td-meta" data-card-comment-count hidden title="Comments">' +
      ICON_COMMENT +
      '<span class="td-mono">0</span></span>';

    $card.append(
      $('<div class="td-card-foot"></div>')
        .append($priority)
        .append($avatar)
        .append($badge)
        .append($role)
        .append($('<div class="td-card-foot-right"></div>').append($meta))
    );

    return $card;
  }

  function insertCard($card, status) {
    var $body = $('[data-column][data-status="' + status + '"] [data-column-body]');
    if (!$body.length) return false;
    var $empty = $body.find('[data-empty][data-empty-kind="column"]');
    if ($empty.length) {
      $empty.before($card);
    } else {
      $body.append($card);
    }
    return true;
  }

  function setProject(project, announce) {
    state.project = project;
    $("[data-project-current]").text(project);

    $("[data-project-option]").each(function () {
      var $option = $(this);
      if ($option.attr("data-project-option") === project) {
        $option.attr("aria-current", "true");
      } else {
        $option.removeAttr("aria-current");
      }
    });

    $("[data-project-list] [data-project]").each(function () {
      var $item = $(this);
      if ($item.attr("data-project") === project) {
        $item.attr("aria-current", "page");
      } else {
        $item.removeAttr("aria-current");
      }
    });

    applyFilters();

    if (announce) {
      toast(text("toast.projectSwitched") + " " + project, "info");
    }
  }

  /* ---------------------------------------------------- clipboard helper -- */

  /* Clipboard writes need the Selection API and document.execCommand, which
     have no jQuery equivalent — used only here, with a throwaway helper node. */
  function copyText(value) {
    if (!value) return;
    var helper = document.createElement("textarea");
    helper.value = value;
    helper.setAttribute("readonly", "readonly");
    document.body.appendChild(helper);
    helper.select();
    var ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (error) {
      ok = false;
    }
    document.body.removeChild(helper);
    toast(ok ? text("toast.copied") + ": " + value : value, ok ? "success" : "info");
  }

  /* ------------------------------------- assignee / reporter rosters ----- */

  /* Two in-memory rosters, and nothing else. There is no roster editor in the
     interface, by design: the list is not something a person maintains, it is
     something the board accumulates.

     The assignee roster is seeded with the team this prototype already ships
     — the seven handles the board and the sidebar name. The reporter roster is
     derived at first pass from the cards themselves, so "reporters" means
     exactly "who has reported here before".

     Neither list is ever rejected at the edges: a name typed that is not yet
     known is upserted the moment it is used. That upsert is the only way a
     roster grows, which is why nothing here needs a maintenance screen. */
  var ASSIGNEE_SEED = [
    { name: "elon", kind: "agent", platform: "openclaw" },
    { name: "jobs", kind: "agent", platform: "claude" },
    { name: "linus", kind: "agent", platform: "claude" },
    { name: "turing", kind: "agent", platform: "codex" },
    { name: "simons", kind: "agent", platform: "claude" },
    { name: "assistant", kind: "agent", platform: "pi" },
    { name: "Terry", kind: "human", platform: "" },
  ];

  function rosterKey(name) {
    return $.trim(String(name === undefined || name === null ? "" : name)).toLowerCase();
  }

  /* Case-insensitive subsequence test — `lns` finds `linus`. Shared by the
     people roster and the task roster the relation pickers read. */
  function subsequence(haystack, needle) {
    var at = 0;
    for (var i = 0; i < haystack.length && at < needle.length; i++) {
      if (haystack.charAt(i) === needle.charAt(at)) at++;
    }
    return at === needle.length;
  }

  /* A tiny ordered map. `match` is the fuzzy pass the controls run on every
     keystroke: a case-insensitive substring first, and — only when nothing
     contains the query — a subsequence pass, so `lns` still finds `linus`
     without ever outranking a name that genuinely contains what was typed. */
  function makeRoster(seed) {
    var byKey = {};
    var order = [];

    function put(name, kind, platform) {
      var trimmed = $.trim(String(name === undefined || name === null ? "" : name));
      if (!trimmed) return null;
      var key = rosterKey(trimmed);
      if (!byKey[key]) {
        byKey[key] = {
          name: trimmed,
          kind: kind || "human",
          platform: platform || "",
        };
        order.push(key);
      }
      return byKey[key];
    }

    $.each(seed || [], function (index, entry) {
      if (typeof entry === "string") put(entry, "human", "");
      else put(entry.name, entry.kind, entry.platform);
    });

    return {
      all: function () {
        return $.map(order, function (key) {
          return byKey[key];
        });
      },
      get: function (name) {
        return byKey[rosterKey(name)] || null;
      },
      upsert: put,
      /* Ranked matches for `query`. An empty query returns the whole roster in
         seeding order, so the menu opens as a browsable list. */
      match: function (query) {
        var needle = rosterKey(query);
        var entries = this.all();
        if (!needle) return entries;

        var starts = [];
        var contains = [];
        var fuzzy = [];
        $.each(entries, function (index, entry) {
          var haystack = rosterKey(entry.name);
          var at = haystack.indexOf(needle);
          if (at === 0) starts.push(entry);
          else if (at > 0) contains.push(entry);
          else if (subsequence(haystack, needle)) fuzzy.push(entry);
        });
        return starts.concat(contains, fuzzy);
      },
    };
  }

  var assignees = makeRoster(ASSIGNEE_SEED);
  var reporters = makeRoster([]);
  /* Labels have no declared roster at all: the roster is read back off the
     cards, so "labels" means exactly "what the board already carries", and a
     name used for the first time is added to it by the act of being used. */
  var labels = makeRoster([]);

  function seedLabels() {
    $("[data-card]").each(function () {
      var raw = attr($(this), "labels") || "";
      $.each(String(raw).split(","), function (index, name) {
        labels.upsert(name);
      });
    });
  }

  /* The relation pickers choose from the working project's cards rather than a
     people roster: the value is the task identifier and the title rides along
     for the menu row. A roster-shaped façade — `get` and `match` only — keeps
     the combo's read contract unchanged. */
  function taskCandidates() {
    var project = $("[data-create-task-project]").val() || state.project;
    var entries = [];
    $("[data-card]").each(function () {
      var $card = $(this);
      if (attr($card, "project") !== project) return;
      var identifier = attr($card, "identifier");
      if (!identifier) return;
      entries.push({
        name: identifier,
        identifier: identifier,
        title: $.trim($card.find("[data-card-title]").text()),
      });
    });
    return entries;
  }

  var taskRoster = {
    get: function (key) {
      var needle = rosterKey(key);
      var found = $.grep(taskCandidates(), function (entry) {
        return rosterKey(entry.identifier) === needle;
      })[0];
      return found || null;
    },
    match: function (query) {
      var needle = rosterKey(query);
      var entries = taskCandidates();
      if (!needle) return entries;
      var starts = [];
      var contains = [];
      var fuzzy = [];
      $.each(entries, function (index, entry) {
        var id = rosterKey(entry.identifier);
        var title = rosterKey(entry.title);
        if (id.indexOf(needle) === 0 || title.indexOf(needle) === 0) starts.push(entry);
        else if (id.indexOf(needle) > 0 || title.indexOf(needle) > 0) contains.push(entry);
        else if (subsequence(id, needle) || subsequence(title, needle)) fuzzy.push(entry);
      });
      return starts.concat(contains, fuzzy);
    },
  };

  /* The controls are the same control repeatedly, so they share one
     implementation and differ only in the hooks they answer to and the roster
     they read — which is exactly the contract the markup carries. */
  var COMBO = {
    assignee: {
      roster: assignees,
      input: "[data-assignee-input]",
      menu: "[data-assignee-menu]",
      option: "[data-assignee-option]",
      optionAttr: "data-assignee-option",
      valueAttr: "data-assignee-value",
      kindAttr: "data-assignee-kind",
    },
    reporter: {
      roster: reporters,
      input: "[data-reporter-input]",
      menu: "[data-reporter-menu]",
      option: "[data-reporter-option]",
      optionAttr: "data-reporter-option",
      valueAttr: "data-reporter-value",
      kindAttr: "",
    },
    /* The drawer's own Labels control: the same label control the create dialog
       carries, so it is configured identically and differs only in the hook
       family it answers to — the two live in one document, so distinct hooks
       keep their delegated selectors from colliding. */
    detailLabels: {
      roster: labels,
      input: "[data-detail-label-input]",
      menu: "[data-detail-label-menu]",
      option: "[data-detail-label-option]",
      optionAttr: "data-detail-label-option",
      valueAttr: "data-detail-label-value",
      kindAttr: "",
      freeText: true,
      multi: true,
      chips: "[data-detail-label-chips]",
      chipAttr: "data-detail-label-chip",
      removeAttr: "data-detail-label-remove",
      chipMono: false,
      emptyKey: "combo.noLabels",
    },
    /* T-20261014-212017-3 — the drawer's own prerequisite control: the same
       multi-select relation combo the create dialog carries (B24), pointed at
       this surface's hook family. `depends_on` is the `blocks` relation,
       which is why its label is `relations.blocks`. */
    detailDepends: {
      roster: taskRoster,
      input: "[data-detail-depends-input]",
      menu: "[data-detail-depends-menu]",
      option: "[data-detail-depends-option]",
      optionAttr: "data-detail-depends-option",
      valueAttr: "data-detail-depends-value",
      kindAttr: "",
      freeText: false,
      multi: true,
      chips: "[data-detail-depends-chips]",
      chipAttr: "data-detail-depends-chip",
      removeAttr: "data-detail-depends-remove",
      emptyKey: "combo.noTasks",
    },
  };

  function comboMenu($input, config) {
    return $input.closest(".td-combo").find(config.menu);
  }

  function closeCombos() {
    $.each(COMBO, function (name, config) {
      $(config.menu).prop("hidden", true);
      $(config.input).removeAttr("aria-expanded");
    });
  }

  /* The identifiers already committed as chips in this control. */
  function comboChosenValues($input, config) {
    var values = [];
    if (!config.chips) return values;
    $input
      .closest(".td-combo")
      .find("[" + config.chipAttr + "]")
      .each(function () {
        values.push($(this).attr(config.valueAttr));
      });
    return values;
  }

  function comboOptionMarkup(entry, config, isNew) {
    var $option = $("<button type='button'></button>")
      .attr(config.optionAttr, "")
      .attr(config.valueAttr, entry.name)
      .attr("aria-selected", "false");

    /* A task row: identifier first, then the title it carries. The identifier
       wears the same cap a card and a list row wear — `identifierText`, the
       one truncation in this document — while the row's `title` keeps the
       whole value readable. */
    if (entry.identifier) {
      $option
        .append(
          $("<span class='td-mono td-combo-id'></span>").text(
            identifierText(entry.identifier)
          )
        )
        .append($("<span class='td-combo-title'></span>").text(entry.title));
      if (entry.title) $option.attr("title", entry.title);
      return $("<li></li>").append($option);
    }

    $option.append($("<span></span>").text(entry.name));

    /* Only the assignee control carries identity: for a reporter, whether the
       name is an agent is not part of what the board records. */
    if (config.kindAttr) {
      $option.attr(config.kindAttr, entry.kind === "agent" ? "agent" : "human");
      if (entry.kind === "agent" && entry.platform) {
        $option.attr("data-agent-platform", entry.platform);
        $option.append(
          $("<span class='badge badge-xs td-agent-badge'></span>").text(entry.platform)
        );
      }
    }
    if (isNew) {
      $option
        .attr("data-combo-new", "true")
        .append(
          $("<span class='td-combo-new'></span>").text(text("combo.new"))
        );
    }
    return $("<li></li>").append($option);
  }

  /* Rebuilds one control's menu from what has been typed. The typed value is
     never discarded: when it is not in the roster it is offered as a new row,
     because using a new name is the one thing the roster controls may add. A
     relation control owns no roster, so it only ever offers rows that exist —
     and, in the multi case, only the ones not already chosen. */
  function renderCombo($input, config) {
    var $menu = comboMenu($input, config);
    if (!$menu.length) return;

    var typed = $.trim(String($input.val() || ""));
    var matches = config.roster.match(typed);
    var exact = config.roster.get(typed);
    var chosen = comboChosenValues($input, config);
    var $list = $("<div></div>");

    if (config.freeText !== false && typed && !exact) {
      $list.append(
        comboOptionMarkup({ name: typed, kind: "human", platform: "" }, config, true)
      );
    }
    $.each(matches, function (index, entry) {
      if (config.multi && chosen.indexOf(entry.name) !== -1) return;
      $list.append(comboOptionMarkup(entry, config, false));
    });

    $menu.empty();
    if (!$list.children().length) {
      $menu.append(
        $("<li class='td-combo-empty'></li>").text(
          text(config.emptyKey || "combo.empty")
        )
      );
    } else {
      $menu.append($list.children());
    }
    $menu.prop("hidden", false);
    $input.attr("aria-expanded", "true");
    positionComboMenu($input, config);
  }

  /* A floating menu hanging off a control near the bottom of a scrolling
     container would be clipped by it, so it flips above its control instead.
     Measured in viewport coordinates — which already account for the
     container's scroll — against the container the caller names; with no
     container there is nothing to be clipped by and the menu stays put.
     T-20261014-212017-3 lifted this out of `positionComboMenu` so the drawer's
     own status/priority dropdowns can reuse it against the drawer body. */
  function positionDropdown($combo, container) {
    $combo.removeAttr("data-drop");
    var $menu = $combo.find(".td-combo-menu").first();
    var box = container || $combo.closest(".td-modal-box")[0];
    if (!box || !$menu.length) return;
    if ($menu[0].getBoundingClientRect().bottom > box.getBoundingClientRect().bottom - 8) {
      $combo.attr("data-drop", "up");
    }
  }

  function positionComboMenu($input, config) {
    positionDropdown($input.closest(".td-combo"), $input.closest(".td-modal-box")[0]);
  }

  /* The row the arrow keys are on. `aria-selected` is the single source of
     truth for both the paint and what Enter will accept. */
  function comboRows($input, config) {
    return comboMenu($input, config).find(config.option);
  }

  function comboSelected($input, config) {
    var $rows = comboRows($input, config);
    var $current = $rows.filter('[aria-selected="true"]');
    return $current.length ? $current : $rows.first();
  }

  function comboMove($input, config, step) {
    var $rows = comboRows($input, config);
    if (!$rows.length) return;
    var index = $rows.index(comboSelected($input, config));
    var next = Math.max(0, Math.min($rows.length - 1, index + step));
    $rows.attr("aria-selected", "false");
    $rows.eq(next).attr("aria-selected", "true");
  }

  /* Turns an accepted row into a chip in the multi control. A relation chip
     states the task's identifier in mono — capped by `identifierText`, exactly
     as a card or an option row does — and then the task's title, truncated by
     `.td-chip .td-combo-title`; the whole title stays on the chip's `title`. A
     label chip states the label's display name and is not an identifier, so it
     carries neither the cap nor a title span. */
  function addComboChip($input, config, value, title) {
    var $remove = $("<button type='button' class='td-chip-remove'></button>")
      .attr(config.removeAttr, "")
      .attr("aria-label", text("combo.clear") + " " + value)
      .attr("title", text("combo.clear"))
      .append($(ICON_CLOSE));
    var isIdentifier = config.chipMono !== false;
    var $text = isIdentifier
      ? $("<span class='td-mono'></span>").text(identifierText(value))
      : $("<span></span>").text(value);
    var $chip = $("<span class='badge td-chip'></span>")
      .attr(config.chipAttr, "")
      .attr(config.valueAttr, value)
      .attr("title", title || value)
      .append($text);

    if (isIdentifier && title) {
      $chip.append($("<span class='td-combo-title'></span>").text(title));
    }
    $chip.append($remove);

    $input.closest(".td-combo").find(config.chips).append($chip);
  }

  /* Accepting a row is the only mutation. A roster control takes the name into
     its roster — an unknown name is created by the act of using it, and a name
     that differs only in case or spacing resolves to the entry already there,
     which keeps the spelling it was first written with. A relation control has
     no roster; it only ever names something that already exists. Either way
     nothing is sent anywhere and nothing is stored. */
  function comboAccept($input, config, $row) {
    if (!$row || !$row.length) return;
    var value = $.trim(String($row.attr(config.valueAttr) || ""));
    if (!value) return;

    if (config.freeText === false) {
      if (config.multi) {
        if (comboChosenValues($input, config).indexOf(value) === -1) {
          addComboChip(
            $input,
            config,
            value,
            $.trim(String($row.find(".td-combo-title").text() || ""))
          );
        }
        /* clear the query and rebuild so the menu offers the rest */
        $input.val("");
        renderCombo($input, config);
        $input.trigger("change");
        return;
      }
      /* A single-select relation has no roster and no second choice: accepting
         a row replaces whatever the field held. The chip is emptied first so
         the control never shows two parents, and the input is emptied after
         because the chip now carries the display — the field keeps its own
         clear ✕ through that chip (see `.td-combo-clear`). */
      $input.closest(".td-combo").find(config.chips).empty();
      addComboChip(
        $input,
        config,
        value,
        $.trim(String($row.find(".td-combo-title").text() || ""))
      );
      $input.val("");
      closeCombos();
      $input.trigger("change");
      return;
    }

    var entry = config.roster.upsert(
      value,
      (config.kindAttr && $row.attr(config.kindAttr)) || "human",
      (config.kindAttr && $row.attr("data-agent-platform")) || ""
    );
    var name = entry ? entry.name : value;

    if (config.multi) {
      if (comboChosenValues($input, config).indexOf(name) === -1) {
        addComboChip($input, config, name, "");
      }
      $input.val("");
      renderCombo($input, config);
      $input.trigger("change");
      return;
    }

    $input.val(name);
    closeCombos();
    $input.trigger("change");
  }

  /* ------------------------------------------------- the Markdown editor -- */

  /* Both panes are drawn from the same source string on every keystroke: the
     highlight layer behind the textarea, and the rendered preview. The two
     vendored files do the work — this function only decides what to ask them
     for, so a missing vendor file degrades to an empty pane rather than an
     exception. */
  function renderMarkdown($editor) {
    var source = String($editor.find("[data-md-source]").val() || "");
    var $highlight = $editor.find("[data-md-highlight]");
    var $preview = $editor.find("[data-md-preview]");

    if ($highlight.length && window.HighlightLite) {
      $highlight.html(window.HighlightLite.markdown(source));
    }
    if ($preview.length && window.MarkdownLite) {
      $preview.html(
        window.MarkdownLite.render(source, {
          highlight: function (code, language) {
            return window.HighlightLite
              ? window.HighlightLite.code(code, language)
              : window.MarkdownLite.escape(code);
          },
        })
      );
    }
  }

  /* The highlight layer is painted, not scrolled: it follows the textarea. */
  function syncMarkdownScroll($source) {
    var $editor = $source.closest("[data-md-editor]");
    var $highlight = $editor.find("[data-md-highlight]");
    if (!$highlight.length) return;
    $highlight.scrollTop($source.scrollTop()).scrollLeft($source.scrollLeft());
  }

  function setMarkdownMode($editor, mode) {
    $editor.find(".td-md-panes").attr("data-md-mode", mode);
    $editor.find("[data-md-toggle]").each(function () {
      var $button = $(this);
      $button.attr("aria-pressed", String($button.attr("data-md-toggle") === mode));
    });
  }

  /* =========================================================== R12x · activity */

  /* B26, the Activity view, inside the shipped board. The design lives in
     `design/activity/` as its own page and its own evidence; what this section
     carries is the same view with the same hooks, the same admission rules and
     the same numbers. Exactly two things are this file's rather than the design
     page's: the copy is read from `MESSAGES` (one dictionary for the whole
     document, R-3), and a row's "open" path lands on the board's own B09 detail
     surface instead of on a stand-in shell.

     The feed is measured from one fixed instant rather than from the wall clock: a
     page reading `Date.now()` would render a different board every morning, and
     no capture of it would be reproducible. 09:51Z sits nine minutes after the
     newest entry. */
  var ACTIVITY_NOW = Date.parse("2026-10-13T09:51:00Z");
  var ACTIVITY_DAY_MS = 86400000;

  /* Which events each of the three event-filter values addresses. Everything
     else is the backdrop: the control answers "what changed state / what was
     said / what was delivered" and nothing more, so the rest reads under All
     alone — the rule design/activity/DESIGN-activity.md §3.4 fixes. */
  var ACTIVITY_EVENT_GROUPS = {
    status: "status",
    comment: "comment",
    delivery: "delivery",
  };

  var activity = {
    filters: { actor: "all", event: "all", task: "all" },
    page: 1,
    unread: 0,
    shown: 0,
  };

  function activityRows() {
    return $("[data-activity-row]");
  }

  function activityPageOf($row) {
    return Number(
      $row.closest("[data-activity-day]").attr("data-activity-page") || 1
    );
  }

  /* Each `[data-activity-at]` already carries the exact instant on its
     `datetime` and the full stamp on its `title`; the cell the reader sees is
     the short form, recomputed here rather than frozen in the markup, so a
     language switch re-words it. */
  function activityTime(iso) {
    var ms = Date.parse(iso);
    if (isNaN(ms)) return "";
    var mins = Math.max(0, Math.round((ACTIVITY_NOW - ms) / 60000));
    if (mins < 1) return text("time.minutesAgo", 1);
    if (mins < 60) return text("time.minutesAgo", mins);
    var hours = Math.round(mins / 60);
    if (hours < 24) return text("time.hoursAgo", hours);
    return text("time.daysAgo", Math.round((ACTIVITY_NOW - ms) / ACTIVITY_DAY_MS));
  }

  /* The feed's two oldest day headings are fixed dates rather than Today /
     Yesterday: there is no sentence to translate, only a date to localise, so
     it is formatted by the platform. An engine without `Intl` keeps the English
     date already in the markup — degraded, never blank. */
  function activityDayLabels() {
    $('[data-activity-day-kind="absolute"] time').each(function () {
      var $el = $(this);
      var ms = Date.parse($el.attr("datetime") + "T12:00:00Z");
      if (isNaN(ms)) return;
      try {
        $el.text(
          new Intl.DateTimeFormat(state.lang === "zh" ? "zh-CN" : "en-US", {
            weekday: "long",
            month: "short",
            day: "numeric",
          }).format(new Date(ms))
        );
      } catch (err) {
        /* keep the markup's own English date */
      }
    });
  }

  /* Copy this view computes rather than reads: the elapsed-time cells, the
     fixed date headings, the entry count and the unread pill. Called on every language
     change, so one pass re-words the whole feed. */
  function refreshActivityCopy() {
    $("[data-activity-at]").each(function () {
      var $el = $(this);
      $el.text(activityTime($el.attr("datetime")));
    });
    activityDayLabels();
    applyActivityFilters();
  }

  function activityMatches($row) {
    var f = activity.filters;
    if (f.actor !== "all" && $row.attr("data-assignee-kind") !== f.actor) return false;
    if (f.event !== "all" && $row.attr("data-activity-group") !== ACTIVITY_EVENT_GROUPS[f.event]) return false;
    if (f.task !== "all" && $row.attr("data-task") !== f.task) return false;
    return true;
  }

  function applyActivityFilters() {
    var shown = 0;
    var unread = 0;

    activityRows().each(function () {
      var $row = $(this);
      var ok = activityPageOf($row) <= activity.page && activityMatches($row);
      if (ok) {
        shown += 1;
        if ($row.is("[data-activity-unread]")) unread += 1;
      }
      $row.attr("hidden", ok ? null : "hidden");
    });

    /* A day group with nothing left in it goes too — an empty Today heading
       reads as a fault, not as an empty day. */
    $("[data-activity-day]").each(function () {
      var $day = $(this);
      var revealed = Number($day.attr("data-activity-page") || 1) <= activity.page;
      var any = $day.find("[data-activity-row]").filter(function () {
        return activityMatches($(this));
      }).length;
      $day.attr("hidden", revealed && any > 0 ? null : "hidden");
    });

    activity.shown = shown;
    applyActivityUnread(unread);
    applyActivityEmptiness(shown);
  }

  function applyActivityEmptiness(shown) {
    var admissible = activityRows().length;

    $('[data-activity-empty][data-activity-empty-kind="project"]').attr(
      "hidden",
      admissible === 0 ? null : "hidden"
    );
    $('[data-activity-empty][data-activity-empty-kind="filter"]').attr(
      "hidden",
      admissible > 0 && shown === 0 ? null : "hidden"
    );

    var $count = $("[data-activity-filter-count]");
    $count.attr("data-i18n-arg", String(shown));
    $count.text(text("activity.filter.count", shown));

    refreshActivityFoot();
  }

  /* Load older is offered only when there is both another page and a log to
     extend. A project with no events at all has nothing older to load, and a
     button promising otherwise is the same lie the nav item used to tell. Under
     a filter that matches nothing the button stays: the match may be sitting on
     the page that has not been unfolded. */
  function refreshActivityFoot() {
    var more =
      $('[data-activity-day][data-activity-page="' + (activity.page + 1) + '"]')
        .length > 0;
    $(".td-activity-foot").attr(
      "hidden",
      more && activityRows().length > 0 ? null : "hidden"
    );
  }

  function readActivityFilters() {
    $("[data-activity-filter]").each(function () {
      var $el = $(this);
      var name = $el.attr("data-activity-filter");
      var value = $el.attr("data-activity-filter-value");
      if (activity.filters[name] !== undefined && value) {
        activity.filters[name] = value;
      }
    });
  }

  /* R15 ① — the three controls are dropdown panels now, so each one states its
     chosen row twice: on the control's own value attribute, and on the trigger's
     copy (the chosen row's own text, in the active language). Run from the same
     place `readActivityFilters()` is, so a language switch restates them for
     free — the trigger spans carry no `data-i18n` seat for exactly that reason,
     the way the board's label and status triggers do not. */
  function renderActivityFilters() {
    $("[data-activity-filter]").each(function () {
      var $control = $(this);
      var value = $control.attr("data-activity-filter-value") || "all";

      $control.find("[data-activity-filter-option]").each(function () {
        var $row = $(this);
        $row.attr(
          "aria-current",
          String($row.attr("data-activity-value") === value)
        );
      });

      var $chosen = $control.find(
        '[data-activity-filter-option][data-activity-value="' + value + '"]'
      );
      $control
        .find("[data-activity-filter-text]")
        .text($chosen.length ? $.trim($chosen.text()) : value);
    });
  }

  function syncActivityControls() {
    ["actor", "event", "task"].forEach(function (name) {
      $('[data-activity-filter="' + name + '"]').attr(
        "data-activity-filter-value",
        activity.filters[name]
      );
    });
    renderActivityFilters();
  }

  function resetActivityFilters() {
    activity.filters = { actor: "all", event: "all", task: "all" };
    syncActivityControls();
    writeActivityHash();
    applyActivityFilters();
  }

  /* The chosen filters ride in the URL, so the narrowed log is shareable and a
     reload does not lose it. The path is `#/activity`, which cannot collide with
     the task links' own `#/task/…`. */
  function writeActivityHash() {
    var parts = [];
    ["actor", "event", "task"].forEach(function (name) {
      if (activity.filters[name] !== "all") {
        parts.push(name + "=" + encodeURIComponent(activity.filters[name]));
      }
    });
    var hash = "#/activity" + (parts.length ? "?" + parts.join("&") : "");
    if (window.location.hash === hash) return;
    try {
      window.history.replaceState(null, "", hash);
    } catch (err) {
      window.location.hash = hash;
    }
  }

  function readActivityHash() {
    var hash = window.location.hash || "";
    if (hash.indexOf("#/activity") !== 0) return;
    var qs = hash.indexOf("?") === -1 ? "" : hash.slice(hash.indexOf("?") + 1);
    if (!qs) return;
    qs.split("&").forEach(function (pair) {
      var bits = pair.split("=");
      var name = decodeURIComponent(bits[0]);
      var value = decodeURIComponent(bits[1] || "");
      if (activity.filters[name] !== undefined && value) {
        activity.filters[name] = value;
      }
    });
  }

  /* One number, one meaning: the unread rows the reader can currently see. The
     sidebar pill, the boundary in the feed and the boundary's own counter all
     read it, so the three cannot disagree — and when a filter hides the new
     rows, all three say so by going away rather than by showing a number with
     nothing under it. At zero the pill is hidden, the rule `waiting` follows. */
  function applyActivityUnread(unread) {
    activity.unread = unread;

    var $pill = $('[data-nav-count="activity"]');
    if ($pill.length) {
      $pill.text(String(unread));
      $pill.attr("data-i18n-arg", String(unread));
      $pill.attr("aria-label", text("activity.navCount", unread));
      $pill.attr("hidden", unread === 0 ? "hidden" : null);
    }

    var $divider = $("[data-activity-unread-divider]");
    if ($divider.length) {
      $divider.attr("hidden", unread === 0 ? "hidden" : null);
      $divider.find("[data-activity-unread-count]").text(String(unread));
    }
  }

  function markActivityRead() {
    activityRows().removeAttr("data-activity-unread");
    applyActivityFilters();
  }

  function loadOlderActivity() {
    var next = activity.page + 1;
    if (!$('[data-activity-day][data-activity-page="' + next + '"]').length) {
      return false;
    }
    activity.page = next;
    applyActivityFilters();
    return true;
  }

  /* A row's task, found the way the rest of the document finds a task: by the
     internal id the row's own href carries, and by the human identifier when
     that id is not on this board. */
  function activityCard($row) {
    var href = $row.find("[data-activity-task]").attr("href") || "";
    var internal = href.indexOf("#/task/") === 0 ? href.slice("#/task/".length) : "";
    var $card = internal ? $('[data-card][data-id="' + internal + '"]') : $();
    if (!$card.length) {
      $card = $('[data-card][data-identifier="' + $row.attr("data-task") + '"]');
    }
    return $card.first();
  }

  /* The row body is the pointer affordance and `[data-activity-open]` its
     keyboard twin; both land on the board's own detail surface, so a feed row
     opens the same B09 a card does. A press on the task's own address or on the
     disclosure is left alone — neither is a request for this drawer. */
  function openActivityRow($row) {
    if (!$row || !$row.length) return false;
    var $card = activityCard($row);
    if (!$card.length) return false;
    openDetail($card);
    return true;
  }

  function activityFocusableRows() {
    return $("[data-activity-open]").filter(function () {
      return !$(this).closest("[hidden]").length;
    });
  }

  function moveActivityFocus(delta, from) {
    var $focusable = activityFocusableRows();
    if (!$focusable.length) return false;
    var index = $focusable.index(from);
    if (index === -1) index = delta > 0 ? -1 : 0;
    var next = index + delta;
    if (next < 0) next = $focusable.length - 1;
    if (next >= $focusable.length) next = 0;
    $focusable.eq(next).trigger("focus");
    return true;
  }

  /* B27 · the waiting queue --------------------------------------------- */

  /* A waiting row names its task by the human identifier rather than by an
     internal id: the queue is what the reader owes, and the identifier is what
     the board, the drawer and the row all call that task. The route out is the
     board's own B09 — the same surface a card and a feed row open — because
     the queue is a way *into* the task, never a second task page. */
  function waitingCard($item) {
    var identifier = $item.attr("data-task");
    if (!identifier) return $();
    return $('[data-card][data-identifier="' + identifier + '"]').first();
  }

  function openWaitingItem($item) {
    if (!$item || !$item.length) return false;
    var $card = waitingCard($item);
    if (!$card.length) return false;
    openDetail($card);
    return true;
  }

  /* =========================================================== bindings === */

  $(function () {
    /* the label roster is read off the board before anything binds to it */
    seedLabels();

    /* I7 · view toggle ----------------------------------------------------- */
    $("[data-view-toggle]").on("click", "[data-view]", function () {
      setView($(this).attr("data-view"));
    });

    /* R12x — one rule for all four destinations. The stand-in that answered
       `activity` and `waiting` with a revision toast is gone: a press that
       reports a number instead of opening the view it names is the defect the
       round exists to remove. */
    $("[data-nav]").on("click", "[data-nav-item]", function () {
      setView($(this).attr("data-nav-item"));
    });

    /* B26 · the activity feed ---------------------------------------------- */
    /* R15 ① — a filter is a press on a dropdown row now: write the control's
       value, close its menu, restate the trigger and re-run the pass. */
    $("[data-activity-filters]").on(
      "click",
      "[data-activity-filter-option]",
      function () {
        var $control = $(this).closest("[data-activity-filter]");
        $control.attr(
          "data-activity-filter-value",
          $(this).attr("data-activity-value")
        );
        $control.removeAttr("open");
        readActivityFilters();
        renderActivityFilters();
        writeActivityHash();
        applyActivityFilters();
      }
    );

    /* R15 ② — the three activity filters' Clear is B04's own control, so the
       bar no longer binds a hook of its own; only the *filter-empty* state's
       inline reset keeps `[data-activity-empty-reset]` (it is a different
       affordance in a different place — the empty state, not the bar). */
    $("[data-activity-empty-reset]").on("click", resetActivityFilters);

    $("[data-activity-mark-read]").on("click", markActivityRead);
    $("[data-activity-more]").on("click", loadOlderActivity);

    $("[data-activity-line]").on("click", function (event) {
      if ($(event.target).closest("a, button, details, summary").length) return;
      openActivityRow($(this).closest("[data-activity-row]"));
    });

    $("[data-activity-open]").on("click", function () {
      openActivityRow($(this).closest("[data-activity-row]"));
    });

    /* B27 · the waiting queue. The row body is the pointer affordance and
       `[data-waiting-open]` its keyboard twin — the same pair B26's rows are.
       A queue whose only live part is a 24px glyph would be the defect this
       round exists to remove, one view over. */
    $("[data-waiting-list]").on("click", "[data-waiting-item]", function (event) {
      if ($(event.target).closest("button, form, input, textarea, a").length) return;
      openWaitingItem($(this));
    });

    $("[data-waiting-open]").on("click", function () {
      openWaitingItem($(this).closest("[data-waiting-item]"));
    });

    /* TP-0661 — category tab appearance filter on the board-wide waiting desk. */
    $("[data-waiting-tabs]").on("click", "[data-waiting-tab]", function () {
      var kind = $(this).attr("data-waiting-tab") || "all";
      $("[data-waiting-tab]").attr("aria-pressed", "false");
      $(this).attr("aria-pressed", "true");
      $("[data-waiting-group]").each(function () {
        var groupKind = $(this).attr("data-waiting-group");
        if (kind === "all" || groupKind === kind) $(this).removeAttr("hidden");
        else $(this).attr("hidden", "hidden");
      });
    });

    $("[data-waiting-list]").on("submit", "[data-waiting-reply]", function (event) {
      event.preventDefault();
      var $input = $(this).find("[data-waiting-reply-input]");
      if (!String($input.val() || "").trim()) return;
      $input.val("");
      toast(text("toast.commented"), "success");
    });

    /* The identifier and the title open the same drawer the row body opens, in
       place: the anchor stays a real anchor for a reader without the script, and
       with it the press opens the board's own detail surface without leaving the
       activity view. */
    $("[data-activity-feed]").on("click", "[data-activity-task]", function (event) {
      var $card = activityCard($(this).closest("[data-activity-row]"));
      if (!$card.length) return;
      event.preventDefault();
      openDetail($card);
    });

    /* `j` / `k` walk the visible rows' own buttons, so the feed is usable
       without a pointer. Typing in a control is never a navigation. */
    $(document).on("keydown", function (event) {
      if (event.key !== "j" && event.key !== "k") return;
      if ($(event.target).is("input, textarea, select")) return;
      var moved = moveActivityFocus(
        event.key === "j" ? 1 : -1,
        $(event.target).closest("[data-activity-open]")
      );
      if (moved) event.preventDefault();
    });

    /* B04 · filters -------------------------------------------------------- */
    var debouncedFilter = function () {
      window.clearTimeout(state.searchTimer);
      state.searchTimer = window.setTimeout(applyFilters, 150);
    };

    $("[data-search]").on("input", "[data-search-input]", debouncedFilter);

    /* R15 ② — the assignee and priority controls are dropdowns now, so choosing
       is a press on a menu row: write the value, restate the trigger and re-run
       the filter pass. The assignee control keeps R13's single writer
       (`writeAssigneeFilter`), so a roster press and a menu press are the same
       move. Both close their own menu on the choice, the way the label control
       does. */
    $("[data-filter-assignee]").on(
      "click",
      "[data-assignee-filter-option]",
      function () {
        writeAssigneeFilter($(this).attr("data-assignee-filter-option"));
        closeAssigneeMenu();
        applyFilters();
      }
    );

    $("[data-filter-priority]").on(
      "click",
      "[data-filter-priority-option]",
      function () {
        writePriorityFilter($(this).attr("data-priority-value"));
        closePriorityMenu();
        applyFilters();
      }
    );

    /* the label dropdown: choosing a row writes the value, restates the
       trigger and re-runs the filter pass in one move */
    $("[data-filter-label]").on(
      "click",
      "[data-filter-label-option]",
      function () {
        $(this)
          .closest("[data-filter-label]")
          .attr("data-filter-label-value", $(this).attr("data-label-value"));
        closeLabelMenu();
        applyFilters();
      }
    );

    /* TP-0074 — the two search panels. The rows are rendered by
       `renderAssigneeFilter()` / `renderLabelFilter()`, so each panel only owns
       the keyboard and the open/close query reset. */
    wireFilterSearch(
      $("[data-filter-assignee]"),
      "[data-filter-assignee-search]",
      function ($row) {
        return (
          ASSIGNEE_STATIC_VALUES.indexOf(
            $row.attr("data-assignee-filter-option")
          ) !== -1
        );
      },
      renderAssigneeFilter
    );
    wireFilterSearch(
      $("[data-filter-label]"),
      "[data-filter-label-search]",
      function ($row) {
        return $row.attr("data-label-value") === "all";
      },
      renderLabelFilter
    );

    /* R15 ② — `[data-filter-clear]` now sits on two bars: B04's, and B26's
       activity filter bar (R15 ②). The press is told apart by **the bar it came
       from**, not by a second hook name: `[data-activity-filters]` is the
       activity bar's own root, so a Clear inside it resets the three activity
       filters and leaves every board filter alone — and a Clear inside
       `[data-filters]` does the reverse. Two bars, one control family. */
    $(document).on("click", "[data-filter-clear]", function () {
      if ($(this).closest("[data-activity-filters]").length) {
        resetActivityFilters();
        return;
      }
      resetFilters();
      toast(text("toast.filtersCleared"), "info");
    });

    /* the status dropdown: a press toggles one status in or out of the chosen
       set and re-runs the filter pass. `all` is not a toggle — it clears. The
       rows restate themselves from the single writer, so the menu, the trigger
       and the value attribute move together. */
    $("[data-filter-status]").on(
      "click",
      "[data-filter-status-option]",
      function () {
        var value = $(this).attr("data-status-value");
        var values = statusFilterValues();
        if (value === "all") {
          writeStatusFilter([]);
        } else {
          writeStatusFilter(
            values.indexOf(value) === -1
              ? values.concat([value])
              : values.filter(function (key) {
                  return key !== value;
                })
          );
        }
        closeStatusMenu();
        applyFilters();
      }
    );

    /* TP-0234 — the kind dropdown is single-select: a press writes the row's
       value (including `all`) and re-runs the pass. The control closes itself
       like the status menu does, so the chosen value is visible in the trigger
       the moment the press lands. */
    $("[data-filter-kind]").on(
      "click",
      "[data-filter-kind-option]",
      function () {
        writeKindFilter($(this).attr("data-kind-value"));
        closeKindMenu();
        applyFilters();
      }
    );

    /* I24 · Active-agents design round (TP-0613) — a roster name is the role
       parameter and nothing else. The three earlier semantics are all retired
       and recorded (fidelity-r13.md §11): R11 routed to the list with the two
       in-flight statuses; R13 wrote the name into the assignee control (whose
       domain gained given names); R13 修订（决定甲）kept the write and dropped
       the route. This round drops the write: the press is `setView("agents")`
       plus the name as the role parameter — the same move as the `Agents` nav
       row, landed on that name. It writes no filter value, no status set, and
       opens no menu; the assignee control is not touched, and its own search
       rows remain the only writer of a named assignee value.
       The same one call serves the view's own roster rows (`[data-agents-select]`),
       so a role can be re-scoped without leaving the page; a nav-row press
       clears the role and shows the overview face. */
    $("[data-agents-presence]").on(
      "click",
      "[data-agent-assignee]",
      function () {
        setView("agents");
        selectAgentsRole($(this).attr("data-assignee"));
      }
    );

    $("[data-agents-view]").on("click", "[data-agents-select]", function () {
      selectAgentsRole($(this).closest("[data-agents-row]").attr("data-agents-name"));
    });

    /* I25 · B28.3 Routing rules sub-tab and editor interactions (TP-0747) */
    $("[data-agents-view]").on("click", "[data-agents-tab]", function () {
      selectAgentsTab($(this).attr("data-agents-tab"));
    });

    $("[data-agents-view]").on("change", "[data-routing-enabled]", function () {
      setRoutingError(null);
      setRoutingDirty(true);
      refreshRoutingLedger();
    });

    $("[data-agents-view]").on("click", "[data-routing-role-opt], [data-routing-kind-opt]", function () {
      var $opt = $(this);
      var isRole = $opt.is("[data-routing-role-opt]");
      var val = $opt.attr(isRole ? "data-routing-role-opt" : "data-routing-kind-opt");
      var $capsule = $opt.closest(isRole ? "[data-routing-roles]" : "[data-routing-kinds]");
      var next = [];
      if (val !== "all") {
        next = splitRoutingValues($capsule.attr("data-routing-values"));
        var idx = next.indexOf(val);
        if (idx === -1) next.push(val);
        else next.splice(idx, 1);
      }
      $capsule.attr("data-routing-values", next.join(","));
      $capsule.closest("[data-routing-rule]").find("[data-routing-prompt]").attr("aria-invalid", "false");
      setRoutingError(null);
      setRoutingDirty(true);
      refreshRoutingLedger();
    });

    $("[data-agents-view]").on("input", "[data-routing-prompt]", function () {
      $(this).attr("aria-invalid", "false");
      setRoutingError(null);
      setRoutingDirty(true);
    });

    $("[data-agents-view]").on("change", "[data-routing-target-kind]", function () {
      setRoutingError(null);
      setRoutingDirty(true);
      var $modelInput = $(this).closest("[data-routing-rule]").find("[data-routing-target-model]");
      if (!$modelInput.closest("[data-routing-model-combo]").find("[data-routing-model-menu]").prop("hidden")) {
        openRoutingModelMenu($modelInput);
      }
    });

    $("[data-agents-view]").on("focus input", "[data-routing-target-model]", function (event) {
      var $input = $(this);
      $input.attr("aria-invalid", "false");
      if (event.type === "input") {
        setRoutingError(null);
        setRoutingDirty(true);
      }
      openRoutingModelMenu($input);
    });

    $("[data-agents-view]").on("click", "[data-routing-model-opt]", function () {
      var $opt = $(this);
      var $combo = $opt.closest("[data-routing-model-combo]");
      $combo
        .find("[data-routing-target-model]")
        .val($opt.attr("data-routing-model-opt"))
        .attr("aria-invalid", "false");
      closeRoutingModelMenus();
      setRoutingError(null);
      setRoutingDirty(true);
    });

    $("[data-agents-view]").on("click", "[data-routing-move-up]", function () {
      var $row = $(this).closest("[data-routing-rule]");
      var $prev = $row.prev("[data-routing-rule]");
      if (!$prev.length) return;
      $prev.before($row);
      setRoutingError(null);
      setRoutingDirty(true);
      refreshRoutingLedger();
    });

    $("[data-agents-view]").on("click", "[data-routing-move-down]", function () {
      var $row = $(this).closest("[data-routing-rule]");
      var $next = $row.next("[data-routing-rule]");
      if (!$next.length) return;
      $next.after($row);
      setRoutingError(null);
      setRoutingDirty(true);
      refreshRoutingLedger();
    });

    $("[data-agents-view]").on("click", "[data-routing-delete]", function () {
      $(this).closest("[data-routing-rule]").remove();
      setRoutingError(null);
      setRoutingDirty(true);
      refreshRoutingLedger();
    });

    $("[data-agents-view]").on("click", "[data-routing-add], [data-routing-empty-add]", function () {
      if ($("[data-routing-rules] [data-routing-rule]").length >= ROUTING_MAX_RULES) return;
      var $newRow = buildRoutingRuleRow({
        enabled: true,
        roles: [],
        kinds: [],
        prompt: "",
        targetKind: "auto",
        targetModel: "",
      });
      $("[data-routing-rules]").append($newRow);
      setRoutingError(null);
      setRoutingDirty(true);
      refreshRoutingLedger();
      $newRow.find("[data-routing-prompt]").trigger("focus");
    });

    /* TP-0751 — empty-state one-click bootstrap prototype interaction. */
    var routingBootstrapTimer = null;
    function setRoutingBootstrapState(nextState, errorText) {
      var $empty = $("[data-routing-empty]");
      $empty.attr("data-routing-bootstrap-state", nextState);
      var isPending = nextState === "pending";
      var isFailed = nextState === "failed";
      $empty.find("[data-routing-empty-actions]").prop("hidden", isPending);
      $empty.find("[data-routing-bootstrap-pending]").prop("hidden", !isPending);
      $empty.find("[data-routing-bootstrap-error]").prop("hidden", !isFailed);
      $empty.find("[data-routing-bootstrap-error-detail]").text(isFailed ? String(errorText || "") : "");
      $empty
        .find("[data-routing-bootstrap] span")
        .attr("data-i18n", isFailed ? "routing.bootstrap.retry" : "routing.bootstrap.action")
        .text(text(isFailed ? "routing.bootstrap.retry" : "routing.bootstrap.action"));
    }

    $("[data-agents-view]").on("click", "[data-routing-bootstrap]", function () {
      if (routingBootstrapTimer !== null) {
        clearTimeout(routingBootstrapTimer);
        routingBootstrapTimer = null;
      }
      setRoutingBootstrapState("pending");
      routingBootstrapTimer = setTimeout(function () {
        routingBootstrapTimer = null;
        var $host = $("[data-routing-rules]").empty();
        (routingSavedRules || []).forEach(function (spec) {
          $host.append(buildRoutingRuleRow(spec));
        });
        setRoutingBootstrapState("idle");
        setRoutingError(null);
        setRoutingDirty(false);
        refreshRoutingLedger();
        toast(text("routing.bootstrap.completedToast", $host.find("[data-routing-rule]").length), "success");
      }, 300);
    });

    $("[data-agents-view]").on("click", "[data-routing-bootstrap-cancel]", function () {
      if (routingBootstrapTimer !== null) {
        clearTimeout(routingBootstrapTimer);
        routingBootstrapTimer = null;
      }
      setRoutingBootstrapState("idle");
      toast(text("routing.bootstrap.canceledToast"), "info");
    });

    $("[data-agents-view]").on("click", "[data-routing-discard]", function () {
      var $host = $("[data-routing-rules]").empty();
      (routingSavedRules || []).forEach(function (spec) {
        $host.append(buildRoutingRuleRow(spec));
      });
      setRoutingError(null);
      setRoutingDirty(false);
      refreshRoutingLedger();
    });

    $("[data-agents-view]").on("click", "[data-routing-save]", validateAndSaveRoutingRules);

    $(document).on("click", function (event) {
      if (!$(event.target).closest("[data-routing-model-combo]").length) {
        closeRoutingModelMenus();
      }
    });

    $(document).on("keydown", function (event) {
      if (event.key === "Escape") {
        closeRoutingModelMenus();
      }
    });

    $("[data-filter-toggle]").on("click", function () {
      var $button = $(this);
      var open = $button.attr("aria-pressed") !== "true";
      $button.attr("aria-pressed", String(open));
      /* R12x — the press is remembered either way, but the bar itself only shows
         where it narrows something (see `boardAreaShowsBar()`). */
      $("[data-filters]").prop("hidden", !boardAreaShowsBar());
    });

    /* I8 · project switching ---------------------------------------------- */
    $("[data-project-switcher]").on("click", "[data-project-option]", function () {
      $("[data-project-switcher]").removeAttr("open");
      setProject($(this).attr("data-project-option"), true);
    });
    $("[data-project-list]").on("click", "[data-project]", function () {
      setProject($(this).attr("data-project"), true);
    });

    /* I3 · open detail (card body, or the title button inside it) --------- */
    $("[data-board], [data-list]").on("click", "[data-card]", function (event) {
      if ($(event.target).closest("[data-card-menu], [data-move-menu]").length) {
        return;
      }
      openDetail($(this));
    });

    /* I4 · close detail ---------------------------------------------------- */
    $("[data-detail-close]").on("click", closeDetail);
    $("[data-detail-overlay]").on("click", closeDetail);

    $(document).on("keydown", function (event) {
      if (event.key === "Escape" || event.key === "Esc") {
        closeMoveMenu();
        closeLangMenu();
        /* R9 ① — the same hook decides who answers Escape: every dropdown that
           took the light-dismiss rule closes on it too */
        $("[data-dismiss-on-outside]").removeAttr("open");
        closeDetail();
        closeStates();
        closeAccess();
      }
    });

    /* B18 · states showcase ------------------------------------------------ */
    $("[data-states-open]").on("click", openStates);
    $("[data-states-close]").on("click", closeStates);
    $("[data-states-overlay]").on("click", closeStates);

    /* I11 · theme (left footer cell) -------------------------------------- */

    /* A three-state cycle, not a chooser: each press applies the *next* mode —
       Light → Dark → Auto → Light — to the document, the glyph and the cell's
       own name at once. There is no intermediate surface and nothing to
       dismiss. `applyTheme` writes the label, so the cell and the document
       agree the moment this runs. `Auto` is resolved by the CSS media query
       rather than here, so its toast names the mode, never the colours. */
    $("[data-theme-switch]").on("click", function () {
      var mode = nextThemeMode(themeMode());
      applyTheme(mode);
      toast(text(THEME_TOAST[mode]), "info");
    });

    /* Language (centre footer cell) — a dropdown, not a chooser ------------ */

    /* The trigger toggles the menu the same way a card kebab does; the menu
       floats above the cell, so it is never clipped by the scrolling rail. */
    $("[data-lang-select]").on("click", function () {
      closeMoveMenu();
      if ($(this).attr("aria-expanded") === "true") closeLangMenu();
      else openLangMenu($(this));
    });

    /* `setLang` runs the document-wide pass, which also rewrites the short name
       in the middle footer cell. Choosing closes the menu either way; picking
       the language already in force is a no-op in `setLang`, so it reports
       nothing — there is no switch to announce. */
    $("[data-lang-menu]").on("click", "[data-lang-option]", function () {
      closeLangMenu();
      setLang($(this).attr("data-lang-option"));
    });

    /* B19 · access + token settings ---------------------------------------- */
    $("[data-access-open]").on("click", openAccess);
    $("[data-access-close]").on("click", closeAccess);
    $("[data-access-overlay]").on("click", closeAccess);

    $("[data-token-reveal]").on("click", function () {
      state.token.revealed = !state.token.revealed;
      renderToken();
    });

    /* Announced, not performed: the prototype reports the action in a toast
       and never touches the clipboard. */
    $("[data-token-copy]").on("click", function () {
      toast(text("toast.tokenCopied"), "success");
    });

    $("[data-token-reset]").on("click", function () {
      state.token.value = newToken();
      state.token.revealed = true;
      renderToken();
      toast(text("toast.tokenReset"), "success");
    });

    /* CIDR whitelist — a front-end-only list. Add appends an empty row and puts
       the caret in it; remove drops the row it belongs to. Neither touches
       anything outside the DOM. */
    $("[data-cidr-add]").on("click", function () {
      var $row = cidrRow("");
      $("[data-cidr-list]").append($row);
      $row.find("[data-cidr-value]").trigger("focus");
    });

    $("[data-cidr-list]").on("click", "[data-cidr-remove]", function () {
      $(this).closest("[data-cidr-row]").remove();
    });

    /* B17 · error state — Retry re-runs the real render pass */
    $("[data-error-retry]").on("click", function () {
      applyFilters();
      toast(text("toast.reloaded"), "success");
    });

    /* I2 · card menu → move ------------------------------------------------- */
    $("[data-board]").on("click", "[data-card-menu]", function (event) {
      event.stopPropagation();
      closeMoveMenu();
      /* the press stops propagating, so the document handler below never gets
         the chance to shut the other floating menu */
      closeLangMenu();
      openMoveMenu($(this));
    });

    $("[data-move-menu]").on("click", "[data-move-to]", function () {
      var status = $(this).attr("data-move-to");
      var $card = $(
        '[data-card][data-identifier="' + state.moveIdentifier + '"]'
      );
      closeMoveMenu();
      moveCard($card, status, true);
    });

    /* Both menus float away from the control that opened them, so both close on
       a press that lands outside themselves and their triggers. */
    $(document).on("click", function (event) {
      if (
        !$(event.target).closest(
          "[data-move-menu], [data-card-menu], [data-lang-menu], [data-lang-select]"
        ).length
      ) {
        closeMoveMenu();
        closeLangMenu();
      }
      /* the label dropdown and both roster menus float the same way */
      if (!$(event.target).closest("[data-filter-label]").length) {
        closeLabelMenu();
      }
      if (!$(event.target).closest(".td-combo").length) {
        closeCombos();
        /* T-20261014-212017-3 — the drawer's status/priority panels are dropdowns
           too, and the same light-dismiss rule reaches them: a press anywhere
           else in the document puts them away. */
        closePropMenus();
      }
    });

    /* R9 ① — one rule for every floating control that has to give way when the
       press lands somewhere else. Membership is the hook, not a class or a
       list: the project switcher and the label selector carry it today, and a
       third dropdown joins by carrying the attribute and nothing else.
       `closest` is measured against the target, so a press on a control's own
       `<summary>` or inside its menu counts as inside it and leaves it alone. */
    $(document).on("click", function (event) {
      if (!$(event.target).closest("[data-dismiss-on-outside]").length) {
        $("[data-dismiss-on-outside][open]").removeAttr("open");
      }
    });

    /* …and only one of them is open at a time. At dispatch time the `<details>`
       has not toggled yet, so an already-open one is on its way *closed* and
       must not take its sibling down with it. */
    $(document).on("click", "[data-dismiss-on-outside] > summary", function () {
      var $self = $(this).closest("[data-dismiss-on-outside]");
      if ($self.attr("open") !== undefined) return;
      $("[data-dismiss-on-outside][open]").not($self).removeAttr("open");
    });

    /* ------------------------------------ I13 · assignee / reporter ------ */

    /* One delegated pass per roster control. Every binding is keyed off the
       hook the markup carries, so the create dialog and the detail drawer run
       the same code with no second registration. */
    $.each(COMBO, function (name, config) {
      var input = config.input;

      $(document).on("input", input, function () {
        renderCombo($(this), config);
      });

      $(document).on("focus", input, function () {
        var $input = $(this);
        closeCombos();
        renderCombo($input, config);
      });

      $(document).on("keydown", input, function (event) {
        var $input = $(this);
        var open = !comboMenu($input, config).prop("hidden");

        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          if (!open) renderCombo($input, config);
          comboMove($input, config, event.key === "ArrowDown" ? 1 : -1);
          return;
        }
        if (event.key === "Enter") {
          /* a relation control, and the label control, never submit the form
             from their input: Enter opens the menu when it is closed, and
             accepts when it is open */
          if (config.freeText === false || config.multi) {
            event.preventDefault();
            if (!open) renderCombo($input, config);
            else comboAccept($input, config, comboSelected($input, config));
            return;
          }
          if (!open) return;
          event.preventDefault();
          comboAccept($input, config, comboSelected($input, config));
          return;
        }
        if (event.key === "Escape") {
          if (!open) return;
          /* the drawer also listens for Escape, so this one stops here */
          event.stopPropagation();
          closeCombos();
          return;
        }
        if (event.key === "Tab") closeCombos();
      });

      $(document).on("click", config.option, function () {
        var $option = $(this);
        comboAccept($option.closest(".td-combo").find(input), config, $option);
      });
    });

    /* the drawer's label chips remove the same way, against the drawer's own
       hooks, so dropping a chip behaves identically in both places */
    $("[data-detail-drawer]").on("click", "[data-detail-label-remove]", function () {
      var $scope = $(this).closest(".td-combo");
      var $input = $scope.find("[data-detail-label-input]");
      $(this).closest("[data-detail-label-chip]").remove();
      if (!$scope.find("[data-detail-label-menu]").prop("hidden")) {
        renderCombo($input, COMBO.detailLabels);
      }
      $input.trigger("change");
    });

    /* ------------------- T-20261014-212017-3 · the drawer's edit surface -- */

    /* Status / priority — one trigger pair, one panel each. The press is a
       toggle, and opening one panel is what shuts the other: the two are
       siblings in the same grid and both hang over the sections below, so two
       open at once would overlap. */
    $("[data-detail-drawer]").on(
      "click",
      "[data-detail-status], [data-detail-priority]",
      function () {
        var $button = $(this);
        if ($button.prop("disabled")) return;
        if (propMenuOpen($button)) {
          closePropMenu($button);
          return;
        }
        openPropMenu($button);
      }
    );

    $("[data-detail-drawer]").on(
      "click",
      "[data-detail-status-option], [data-detail-priority-option]",
      function () {
        var $option = $(this);
        if ($option.prop("disabled")) return;
        applyPropChoice($option);
      }
    );

    /* The arrow ring. Bound to the trigger *and* the rows, so the keys work
       whether focus is still on the control or has moved into the panel — and
       Escape stops here, because the drawer itself answers Escape by closing
       and a reader dismissing a menu means only the menu. */
    $("[data-detail-drawer]").on(
      "keydown",
      "[data-detail-status], [data-detail-priority], [data-detail-status-option], [data-detail-priority-option]",
      function (event) {
        var $target = $(this);
        var $button = $target.is("[data-detail-status], [data-detail-priority]")
          ? $target
          : $target.closest(".td-combo").find("[data-detail-status], [data-detail-priority]");
        if ($button.prop("disabled")) return;
        var open = propMenuOpen($button);

        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          if (!open) {
            openPropMenu($button);
            return;
          }
          propMenuMove($button, event.key === "ArrowDown" ? 1 : -1);
          return;
        }
        if (event.key === "Enter" || event.key === " ") {
          if (!open) return;
          event.preventDefault();
          var shape = propMenuShape($button);
          var $selected = $button
            .closest(".td-combo")
            .find(shape.menu)
            .find(shape.option)
            .filter('[aria-selected="true"]');
          if (!$selected.length) $selected = $button.closest(".td-combo").find(shape.option).first();
          if ($selected.length) applyPropChoice($selected);
          return;
        }
        if (event.key === "Escape") {
          if (!open) return;
          event.stopPropagation();
          closePropMenu($button);
          return;
        }
        if (event.key === "Tab") closePropMenu($button);
      }
    );

    /* Description — the section's button opens the editor on the card's own
       markdown, Save renders and commits, Cancel is a dismissal. */
    $("[data-detail-drawer]").on("click", "[data-detail-description-edit]", function () {
      if ($(this).prop("disabled")) return;
      openDescriptionEditor();
    });

    $("[data-detail-drawer]").on("click", "[data-detail-description-save]", function () {
      if ($(this).prop("disabled")) return;
      saveDescription();
    });

    $("[data-detail-drawer]").on("click", "[data-detail-description-cancel]", function () {
      closeDescriptionEditor();
      $("[data-detail-drawer]").find("[data-detail-description-edit]").trigger("focus");
    });

    /* Attachments — the section's Upload is the picker's handle, and the change
       that follows is the whole of the write: each file becomes the row its
       name and size describe. The input is cleared so picking the same file
       twice in a row still fires. */
    $("[data-detail-drawer]").on("click", "[data-attachment-upload]", function () {
      if ($(this).prop("disabled")) return;
      $("[data-detail-drawer]").find("[data-attachment-file]").trigger("click");
    });

    $("[data-detail-drawer]").on("change", "[data-attachment-file]", function () {
      var $input = $(this);
      var files = $input[0] && $input[0].files ? $input[0].files : [];
      if (!files.length) return;
      var $list = $("[data-detail-drawer]").find("[data-detail-attachments]");
      $list.find('[data-i18n="attachments.none"]').remove();
      $.each(files, function (index, file) {
        $list.append(attachmentRow(file.name, attachmentSizeLabel(file.size)));
      });
      $input.val("");
      detailCommit("attachments", false);
    });

    /* Download is a display state and says so: the button reports the work for
       as long as a save would take and then stops. Nothing is transferred,
       because there is nowhere to transfer it from. */
    $("[data-detail-drawer]").on("click", "[data-attachment-download]", function () {
      var $button = $(this);
      if ($button.prop("disabled")) return;
      $button.attr("aria-busy", "true").addClass("is-loading");
      window.setTimeout(function () {
        $button.attr("aria-busy", "false").removeClass("is-loading");
      }, DETAIL_SAVE_MS);
    });

    /* Removing the last row leaves the section saying so rather than empty. */
    $("[data-detail-drawer]").on("click", "[data-attachment-remove]", function () {
      var $button = $(this);
      if ($button.prop("disabled")) return;
      var $list = $("[data-detail-drawer]").find("[data-detail-attachments]");
      $button.closest(".td-file").remove();
      if (!$list.find(".td-file").length) $list.append(attachmentEmptyState());
      detailCommit("attachments", false);
    });

    /* depends_on — dropping a chip. The mirror of the create form's own
       removal: the menu, if it is open, puts the task back among the offers,
       and either way the drop commits. */
    $("[data-detail-drawer]").on("click", "[data-detail-depends-remove]", function () {
      var $scope = $(this).closest(".td-combo");
      var $input = $scope.find("[data-detail-depends-input]");
      $(this).closest("[data-detail-depends-chip]").remove();
      if (!$scope.find("[data-detail-depends-menu]").prop("hidden")) {
        renderCombo($input, COMBO.detailDepends);
      }
      detailCommit("depends", false);
    });

    /* …and adding one, which `comboAccept` announces through `change` exactly
       as it does for the drawer's label control. */
    $("[data-detail-drawer]").on("change", "[data-detail-depends-input]", function () {
      detailCommit("depends", false);
    });

    /* ---------------------------------------- R10 ② · drawer auto-save ---- */

    /* The drawer's three editable fields commit as they are changed: the two
       single-valued ones when the reader leaves a field whose value moved (or
       accepts a roster row, which is the `change` half), and the label set
       whenever a chip arrives or is dropped. Both of the label paths already
       end in `change` on `[data-detail-label-input]` — the chip removal above
       and `comboAccept` — so one handler covers them and there is no second
       registration to drift.

       The focus-loss trigger is bound as `focusout`, its bubbling form, rather
       than as the non-bubbling `focus`-loss event of the same meaning: this is
       a delegated binding on the drawer, so it needs an event that reaches the
       drawer, and `focusout` is that event natively rather than by a library's
       remapping. */
    $("[data-detail-drawer]").on(
      "focusout",
      "[data-detail-assignee-label], [data-detail-reporter-label]",
      function () {
        var $input = $(this);
        detailFieldCommit(
          $input,
          $input.is("[data-detail-assignee-label]") ? "assignee" : "reporter"
        );
      }
    );

    $("[data-detail-drawer]").on(
      "change",
      "[data-detail-assignee-label], [data-detail-reporter-label]",
      function () {
        var $input = $(this);
        detailFieldCommit(
          $input,
          $input.is("[data-detail-assignee-label]") ? "assignee" : "reporter"
        );
      }
    );

    $("[data-detail-drawer]").on(
      "change",
      "[data-detail-label-input]",
      function () {
        detailCommit("labels", false);
      }
    );

    /* ----------------------------------------- I14 · Markdown editor ----- */

    $("[data-md-editor]").on("input", "[data-md-source]", function () {
      renderMarkdown($(this).closest("[data-md-editor]"));
    });

    /* R4 — bound directly, not delegated: `scroll` does not bubble, so a
       delegated handler on the editor never fires and the highlight layer
       stays put while the textarea scrolls under it (the "Write mode will not
       scroll" report). One direct binding per source keeps the two in step. */
    $("[data-md-source]").on("scroll", function () {
      syncMarkdownScroll($(this));
    });

    $("[data-md-editor]").on("click", "[data-md-toggle]", function () {
      setMarkdownMode(
        $(this).closest("[data-md-editor]"),
        $(this).attr("data-md-toggle")
      );
    });

    /* ------------------------------------------- B19 · allow-list toggle -- */

    /* Display only: the switch moves, the list beneath it dims, and a toast
       says so. Nothing is written, sent or enforced. */
    $("[data-cidr-switch]").on("change", function () {
      var on = $(this).prop("checked");
      $("[data-cidr-whitelist]").attr("data-cidr-enabled", String(on));
      toast(
        text(on ? "access.cidr.enabled" : "access.cidr.disabled"),
        on ? "success" : "info"
      );
    });

    /* I1 · drag and drop --------------------------------------------------- */
    $("[data-board]").on("dragstart", "[data-card]", function (event) {
      var original = event.originalEvent;
      var $card = $(this);
      state.moveIdentifier = attr($card, "identifier");
      $card.attr("data-dragging", "true");
      if (original && original.dataTransfer) {
        original.dataTransfer.effectAllowed = "move";
        original.dataTransfer.setData("text/plain", state.moveIdentifier);
      }
    });

    $("[data-board]").on("dragend", "[data-card]", function () {
      $(this).removeAttr("data-dragging");
      $("[data-column]").removeAttr("data-drag-over");
      $("[data-drop-placeholder]").remove();
    });

    $("[data-board]").on("dragover", "[data-column-body]", function (event) {
      event.preventDefault();
      var original = event.originalEvent;
      var $body = $(this);
      if (original && original.dataTransfer) {
        original.dataTransfer.dropEffect = "move";
      }
      $("[data-column]").not($body.closest("[data-column]")).removeAttr("data-drag-over");
      $body.closest("[data-column]").attr("data-drag-over", "true");
      if (!$body.find("[data-drop-placeholder]").length) {
        $body.append('<div class="td-drop-placeholder" data-drop-placeholder></div>');
      }
    });

    $("[data-board]").on("dragleave", "[data-column-body]", function (event) {
      var original = event.originalEvent;
      if (original && original.relatedTarget && $.contains(this, original.relatedTarget)) {
        return;
      }
      $(this).closest("[data-column]").removeAttr("data-drag-over");
      $(this).find("[data-drop-placeholder]").remove();
    });

    $("[data-board]").on("drop", "[data-column-body]", function (event) {
      event.preventDefault();
      var $body = $(this);
      var original = event.originalEvent;
      var identifier =
        state.moveIdentifier ||
        (original && original.dataTransfer
          ? original.dataTransfer.getData("text/plain")
          : "");

      $("[data-column]").removeAttr("data-drag-over");
      $("[data-drop-placeholder]").remove();

      moveCard(
        $('[data-card][data-identifier="' + identifier + '"]'),
        $body.closest("[data-column]").attr("data-status"),
        true
      );
    });

    /* I5 · comment --------------------------------------------------------- */
    $("[data-comment-form]").on("submit", function (event) {
      event.preventDefault();
      var $form = $(this);
      var $input = $form.find("[data-comment-input]");
      var body = $.trim(String($input.val() || ""));
      if (!body) {
        $input.trigger("focus");
        return;
      }

      var $comment = $('<article class="td-comment"></article>');
      $comment.append(
        $('<span class="td-avatar"></span>').text(monogram(ME))
      );
      $comment.append(
        $("<div></div>")
          .append(
            $('<div class="td-comment-meta"></div>')
              .append(
                $('<span class="font-medium text-td-ink"></span>').text(ME)
              )
              .append(
                $("<span></span>")
                  .attr("data-i18n", "comment.human")
                  .text(text("comment.author"))
              )
              .append(
                $('<span class="td-mono"></span>').text(text("comment.now"))
              )
          )
          .append($('<div class="td-comment-body"></div>').text(body))
      );

      $("[data-detail-comments]").prepend($comment);
      $input.val("");

      var identifier = $("[data-detail-drawer]").attr("data-identifier");
      var $card = $('[data-card][data-identifier="' + identifier + '"]');
      if ($card.length) {
        var count = parseInt(attr($card, "comments"), 10) + 1;
        if (isNaN(count)) count = 1;
        $card.attr("data-comments", count);
        $card
          .find("[data-card-comment-count]")
          .prop("hidden", false)
          .find(".td-mono")
          .text(count);
      }

      toast(text("toast.commented"), "success");
      bumpRevision();
    });

    /* I9 · create-task composer -------------------------------------------- */
    $("[data-new-task]").on("click", function () {
      resetCreateTask($("[data-create-task-form]"));
      openModal("[data-create-task]");
    });

    /* a column's add button opens the same composer: the decision lane chooses
       the card's status, so the column no longer routes the submission */
    $("[data-board]").on("click", "[data-column-add]", function () {
      resetCreateTask($("[data-create-task-form]"));
      openModal("[data-create-task]");
    });

    /* an example chip fills the box, and the human can then edit it */
    $("[data-create-task-form]").on("click", "[data-create-task-example]", function () {
      $("[data-create-task-text]").val(String($(this).text() || ""));
    });

    /* The prototype has no supervisor, so the submit is the receipt the
       implementation shows: the request was accepted for the decision lane. */
    $("[data-create-task-form]").on("submit", function (event) {
      event.preventDefault();
      var $form = $(this);

      var description = $.trim(String($form.find("[data-create-task-text]").val() || ""));
      if (!description) {
        $form.find("[data-create-task-text]").trigger("focus");
        return;
      }
      closeModal("[data-create-task]");
      resetCreateTask($form);
      toast(text("toast.intakeAccepted"), "success");
      bumpRevision();
    });

    /* I10 · create project ------------------------------------------------- */
    $("[data-project-switcher]").on("click", "[data-project-new]", function () {
      $("[data-project-switcher]").removeAttr("open");
      openModal("[data-create-project]");
    });

    $("[data-create-project-form]").on("submit", function (event) {
      event.preventDefault();
      var $form = $(this);
      var name = $.trim(String($form.find("[data-create-project-name]").val() || ""));
      var prefix = $.trim(
        String($form.find("[data-create-project-prefix]").val() || "")
      ).toUpperCase();
      if (!name || !prefix) {
        $form.find("[data-create-project-name]").trigger("focus");
        return;
      }

      var $entry = $(
        '<button type="button" class="td-side-item" data-project></button>'
      )
        .attr("data-project", name)
        .append($('<span class="td-side-name td-mono"></span>').text(name))
        .append($('<span class="td-count" data-project-count></span>').text("0"));
      $("[data-project-list]").append($entry);

      var $option = $(
        '<li><button type="button" data-project-option></button></li>'
      );
      $option
        .find("button")
        .attr("data-project-option", name)
        .append($('<span class="td-mono"></span>').text(name));
      $("[data-project-switcher] .menu [data-project-new]")
        .closest("li")
        .before($option);

      $("[data-create-task-project]").append(
        $("<option></option>").attr("value", name).text(name)
      );
      PROJECT_PREFIX[name] = prefix;

      closeModal("[data-create-project]");
      /* jQuery has no form-reset equivalent, so the native method is used. */
      $form[0].reset();
      setProject(name, false);
      toast(text("toast.projectCreated") + " " + name, "success");
    });

    /* modals — the Cancel buttons close their own dialog ------------------- */
    $("[data-create-task]").on("click", "[data-modal-close]", function () {
      closeModal("[data-create-task]");
    });
    $("[data-create-project]").on("click", "[data-modal-close]", function () {
      closeModal("[data-create-project]");
    });

    /* detail extras -------------------------------------------------------- */
    $("[data-detail-id-copy]").on("click", function () {
      copyText($(this).attr("data-copy-value"));
    });

    $("[data-detail-drawer]").on("click", "[data-agent-session-id]", function () {
      copyText($.trim($(this).text()));
    });

    $("[data-detail-drawer]").on("click", "[data-agent-resume]", function () {
      toast(text("toast.resume"), "info");
    });

    $("[data-detail-drawer]").on("click", "[data-relation-link]", function () {
      var identifier = $.trim($(this).text());
      var $card = $('[data-card][data-identifier="' + identifier + '"]');
      if ($card.length) {
        openDetail($card);
        toast(text("toast.linked") + " " + identifier, "info");
      } else {
        toast(identifier, "info");
      }
    });

    /* list rows open the same drawer -------------------------------------- */
    $("[data-list]").on("click", "[data-list-row]", function () {
      var $card = $(
        '[data-card][data-identifier="' + $(this).attr("data-identifier") + '"]'
      );
      if ($card.length) openDetail($card);
    });

    /* ---------------------------------------------------------- first pass */
    $("[data-detail-overlay]").prop("hidden", true);
    $("[data-detail-drawer]").attr("aria-hidden", "true");
    $("[data-states-overlay]").prop("hidden", true);
    $("[data-states-panel]").attr("aria-hidden", "true");
    $("[data-access-overlay]").prop("hidden", true);
    $("[data-access-panel]").attr("aria-hidden", "true");
    $("[data-lang-menu]").prop("hidden", true);
    $("[data-assignee-menu], [data-reporter-menu]").prop("hidden", true);

    /* The reporter roster is the board's own history: it is read off the
       cards rather than declared anywhere, so it cannot drift from them. */
    $("[data-card]").each(function () {
      var name = attr($(this), "reporter");
      if (name) reporters.upsert(name, "human");
    });

    /* TP-0367 — acceptance rows are card data, so the shared demo list is
       captured before any drawer can replace it with another card's rows. */
    acceptanceSampleHtml = $("[data-detail-acceptance-list]").html() || "";

    /* The static menus are already in the document, so the first paint needs
       no rebuild — only the editor's two panes, which are derived. */
    renderMarkdown($("[data-md-editor]"));

    /* The activity feed's filters can be carried in by the URL, and the
       controls have to start on whatever they carried in. Both run before the
       first `applyLang`, which is what draws the feed's first pass. */
    readActivityHash();
    syncActivityControls();

    /* B28 starts on its overview face; the first pass restates the static
       markup's resting state explicitly, so the invariant does not depend on
       the markup staying hand-aligned. */
    routingSavedRules = snapshotRoutingRules();
    renderAgentsView();
    refreshRoutingLedger();
    readAgentsQuery();

    /* The stand-in token is minted once per load, then rendered masked. */
    state.token.value = newToken();
    /* applyLang re-renders the generated copy and finishes with a filter pass,
       so the English default and the derived counts settle together. */
    applyLang("en");
  });
})(jQuery);
