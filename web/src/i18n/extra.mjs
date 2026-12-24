/**
 * UI strings the prototype catalogue does not carry.
 *
 * `catalogue.mjs` is a byte-locked copy of the prototype's `MESSAGES` (220 keys,
 * en/zh in exact parity). It carries every string the prototype's own markup can
 * render; the prototype has no network, so it has no copy for a live-update
 * conflict, a reconnect or a resync. Those states are new in M6b, so their
 * strings live here, in the same two languages and with the same parity contract.
 * `test/web/i18n.parity.test.mjs` checks this table for the same en/zh key parity
 * the catalogue promises, and that nothing here shadows a catalogue key.
 *
 * One M1 key deliberately lives on the other side: `nav.waiting` names the 4th
 * nav item, which the prototype's own markup now authors (`design/prototype/
 * index.html`, the B03 extension approved with `count [data-nav-item] 3→4`), and
 * a prototype hook must resolve against the *catalogue* — see
 * `i18n.catalogue.test.mjs`, "covers every translated hook". So it is in
 * `catalogue.mjs`, not duplicated here. The rest of M1's `waiting.*` vocabulary
 * has no prototype consumer and stays below.
 */
export const EXTRA = {
  en: {
    // B19 · the access panel's persistent states. The prototype has no network,
    // so its catalogue stops at the demo strings; these are the save/load and
    // staged-rotation sentences the shipped panel needs.
    "access.token.placeholder": "A new token will be generated on save",
    "access.save": "Save",
    "access.saving": "Saving…",
    "access.saved": "Access settings saved",
    "access.loading": "Loading access settings…",
    "access.loadFailed": "Could not load the access settings.",
    "access.envManaged": "Managed by TASKD_ALLOW_CIDRS on the host — edit the service environment to change it.",
    "access.cidr.empty": "Every range needs a value before it can be saved.",
    "access.cidr.none": "No ranges — every remote address will be refused.",
    // TP-0261 — the fifth Kind row. Implementation-only: the prototype's Kind
    // filter predates review cards, so its catalogue stops at the four kinds.
    // The separate ADR 0014 review switch is gone; `review` is a value here.
    "filters.kind.review": "Kind: Review",
    "conflict.title": "This task changed elsewhere",
    "conflict.hint": "Your change was not applied. Reload the task to see the current version, then try again.",
    "conflict.reload": "Reload task",
    "conflict.dismiss": "Dismiss",
    // TP-0125 — the shared confirmation dialog. Implementation-only: the
    // prototype has no destructive move, so it has no copy for one.
    "confirm.cancelCard.title": "Cancel this card?",
    "confirm.cancelCard.body":
      "If the loop is running it, the turn is interrupted and the next claim starts a fresh session. Canceled work can be reopened to the queue.",
    "confirm.cancelCard.action": "Cancel card",
    "confirm.keep": "Keep card",
    // TP-0092 — the board's working-set banner. The prototype has no network, so
    // it cannot demonstrate a truncated read; these states are implementation
    // only. The hint states the project's real size; the active line is reserved
    // for the stronger case (the non-terminal read itself was incomplete).
    "board.truncated.title": "Some active cards could not be read",
    "board.truncated.hint": "The waiting and acceptance queues may be incomplete — %s active tasks are known.",
    "board.truncated.active": "Reload the board to try again.",
    // TP-0094 — the list's server pagination. The prototype has no network, so
    // it has no "show more" control to copy; the label is implementation only.
    "list.more": "Show more",
    "toast.moveFailed": "Could not move %s — the transition is not allowed",
    // C-PREFIX-1 M7 — a refused create-project. The wire explains itself in
    // English and technical terms, so these four are the dialog's own words;
    // which one is shown follows the refusal's `details.field`, then
    // `conflictProjectId`, then `max` (see `CreateProjectModal.vue`). No
    // catalogue key exists for any of them: the prototype has no network, so it
    // has no refused create at all.
    "toast.projectCreateFailed": "Could not create the project",
    "toast.projectPrefixUnusable": "Could not create the project — the identifier prefix has no letters or digits",
    "toast.projectPrefixTooLong": "Could not create the project — the identifier prefix must be 1 to 4 characters of A-Z and 0-9",
    "toast.projectPrefixTaken": "Could not create the project — another project already numbers its cards with that prefix",
    "toast.reportRequired": "Moving %s to In Review needs a report",
    "toast.reopened": "Reopened",
    "toast.moveConflict": "Conflict on %s — reload and retry",
    "toast.resynced": "Board resynced",
    "toast.relationNone": "No relations",
    // T-20261014-152924 ④ — the sentences a **failure code** resolves to.
    //
    // The board used to print the server's own `message`, which for a refused
    // write is the storage engine talking (`CHECK constraint failed: claimed_by
    // IS NULL OR status <> 'backlog'`, the string Terry saw on a drag). Every
    // refusal now renders `t(errorTextKey(err))` instead — a code is the only
    // half of an error a client may branch on, so it is the only half the UI
    // reads (`web/src/i18n/messages.mjs`, `web/src/stores/board.js`).
    //
    // `error.generic` is the **fallback for every code without a sentence**,
    // including the technical ones (`EXECUTION_STATE_CORRUPT`, `VALIDATION_FAILED`,
    // `SQLITE_UNAVAILABLE`) and any code a newer server invents. A refusal whose
    // code the board does not know must still say something readable, and it
    // must not be the wire's own words.
    "error.generic": "That action did not complete — retry, or contact an administrator.",
    "error.notFound": "%s is no longer on the board — reload it.",
    "error.intakeNotFound": "That request is no longer on the board.",
    "error.routingBootstrapNotFound": "That initialization request is no longer on the board.",
    "error.busy": "The board is writing — try again in a moment.",
    "error.network": "The board did not respond. Check that taskd is running, then retry.",
    "error.notAssignee": "%s is assigned to somebody else.",
    "error.executionActive": "%s is being worked on by somebody else right now.",
    "error.claimOnBacklog": "%s is in Backlog, where nothing can be claimed.",
    "error.acceptanceForbidden": "%s cannot be closed by you under this card's acceptance mode.",
    "error.reviewPending": "%s still has an open review for this delivery round — finish or cancel it first.",
    "error.reviewAuthorMismatch": "Only this review card's assigned reviewer (or a human) may write its report.",
    "error.childrenOpen": "%s still has an unfinished child card — finish or cancel it first.",
    // ADR 0027 §6.1 — the evolution APPROVE gate. The two shaped failures have
    // their own sentences; this one is the generic "not every criterion is met".
    "error.acceptanceIncomplete": "The current-round report does not satisfy every frozen acceptance criterion.",
    "error.evolutionCriterionNa": "A frozen evolution criterion cannot be answered not_applicable — prove it, or reject the round.",
    "error.evolutionEvaluationMissing": "A command-evaluated evolution criterion has no successful run recorded — run it and record its exit code.",
    // T-20261014-212017-4 — the sentences the drawer's four new edit surfaces
    // need. Each names a refusal the reader can act on: a status that the state
    // machine will not take, a dependency that would close a loop, a file the
    // board will not store. Without them all four would fall back to
    // `error.generic`, which is readable but says nothing about the repair.
    "error.relationCycle": "That dependency would create a loop — a card cannot wait on itself.",
    // T-20261015-175921 ③ — `RELATION_CYCLE`'s **third** shape, an edge that
    // joins an ancestor and a descendant of the parent chain (`details.chain =
    // "ancestor"`, set by `domain/relation.mjs#assertBlockEdgeAllowed`). What:
    // one sentence that names both ends and the reason, in place of the loop's
    // own words. Why: that refusal is not a loop — nothing waits on itself and
    // no edge closes a cycle — so the shared sentence told the reader the wrong
    // thing about the graph they are looking at. Implementation-authored, like
    // every `error.*` key here: the prototype has no network, so it carries no
    // refusal vocabulary to contradict or to extend.
    "error.relationAncestor": "That dependency would join an ancestor and a descendant — cards on one parent chain cannot depend on each other.",
    "error.relationCrossProject": "Dependencies must stay inside one project.",
    "error.attachTooLarge": "That file is larger than the board's 64 MiB limit.",
    "error.attachType": "That file type is not allowed on the board.",
    "attach.placeholder": "No attachments",
    // The drawer's relative-time ladder reaches under a minute. The prototype's
    // own "just now" is `comment.now`, a comment-scoped key that only its demo
    // composer writes; the drawer's comments **and** activity trail share this
    // generic rung, so the word lives here rather than under a comment name.
    "time.justNow": "just now",
    // The drawer's inline preview: a previewable row's filename is a disclosure
    // button, and the region it opens is a named surface of its own.
    "attachment.preview": "Attachment preview",
    "attachment.previewOpen": "Preview",
    "attachment.previewClose": "Close preview",
    "attachment.previewLoading": "Loading preview…",
    "attachment.previewError": "This attachment could not be loaded.",
    // R13 修订（seg3 · 决定甲）— `assignee.clear` is gone from here too. R15 ②
    // authored it locally (the prototype had already withdrawn the key, while the
    // implementation still shipped the `✕`); with the `✕` withdrawn on **both**
    // sides there is no consumer left, so the implementation-authored string goes
    // with the control. The two byte-locked catalogue copies already ship one key
    // fewer, which is why nothing needs re-adding there.
    // R15 ① — the Activity bar's own accessible name. The prototype reuses
    // `filters.label` for both bars; the implementation card's ruling (Elon
    // 2026-10-13T10:45Z, ⑤) gives this one a **dedicated** word instead, so the
    // two named landmarks do not read as the same region to a screen reader.
    "activity.filters.label": "Activity filters",
    // TP-0090 — the Activity bar's Assignee control reuses the board bar's
    // static / named row copy, so only its label, the task menu's search box and
    // the backfill failure sentence are new here.
    "activity.filter.assignee.label": "Assignee",
    "activity.filter.task.search": "Filter tasks…",
    "activity.taskReadFailed": "Could not load that task's full history.",
    // R10 ② — the drawer's save failure. The prototype inlines this one string
    // (its catalogue is mirrored byte for byte by `test/web/i18n.catalogue.mjs`),
    // so it has no catalogue key to reuse: it lives here, like every other
    // implementation-authored state, and reaches the block through `data-i18n`.
    "detail.saveError": "Couldn’t save — try again.",
    // B26 → B09 — the entry a feed row named is older than the drawer's loaded
    // history (comments cap at 200; a report may be gone). The tab still lands;
    // this is the one info toast that says why the entry is not focused.
    "detail.focusMiss": "That entry is older than the loaded history.",
    // v4 — the drawer's tab shell. The prototype's tab labels are literals,
    // but the shipped board is localised, so the same words live here (the
    // prototype has no copy for a live session trail or a reports panel at
    // all). `relations` is the implementation's own tab — the prototype keeps
    // those groups inside Details — and reuses the catalogue's word for the
    // section it holds (`drawer.relations`).
    "drawer.tabs.label": "Task detail sections",
    // The panel's accessible name while its card is being read. The real title is
    // not available yet, so the loading branch names the dialog by what it is
    // doing; the skeleton itself is decorative.
    "drawer.loading": "Loading card",
    "drawer.tab.details": "Details",
    "drawer.tab.relations": "Relations",
    "drawer.tab.activity": "Activity",
    "drawer.tab.reports": "Reports",
    "drawer.tab.acceptance": "Acceptance",
    "drawer.tab.leftovers": "Leftovers",
    "drawer.tab.sessions": "Sessions",
    // TP-0407 — the property grid's created row. Implementation-only: the
    // prototype's grid carries no creation stamp, so its catalogue is silent
    // and this seat must not shadow a catalogue key.
    "prop.created": "Created",
    // TP-0075 — the head's kind badge and the Relations area's new groups. The
    // badge is a word, not a colour; `epic` keeps its English spelling in the
    // Chinese mirror (GLOSSARY.md: 中文镜像沿用英文). ADR 0014 adds the third
    // kind: a review card reads Review / 审核 (GLOSSARY.md: 审核卡).
    "kind.task": "Task",
    "kind.epic": "Epic",
    "kind.review": "Review",
    // B07 — the board card's subtask meter. `done / all children`; the same
    // ratio the evolution drawer states for criteria, said as subtasks.
    "card.subtasks": "%s of %s subtasks done",
    // TP-0352 — the evolution ledger's split line. The delivery report is the
    // producer's self-assessment; the review report is what closed the round.
    // When the two counts disagree the drawer states both, never one half.
    "evo.criteriaSplit": "Delivery %s / %s · Review %s / %s",
    "drawer.children": "Children",
    "drawer.childrenEmpty": "No child cards",
    "relations.depends": "Depends on",
    // TP-0388 — the downstream group's word. The catalogue already carries
    // `relations.blocks` ("Blocks" / 「阻塞」), but it is the prototype's
    // byte-locked label for its legacy chip group and a prototype hook resolves
    // against it (`i18n.catalogue.test.mjs`), so the shipped group's word —
    // 「后置」 against the card's 「前置依赖」 — is a key of its own here.
    "relations.blocksGroup": "Blocks",
    // …and the one-line gloss under that word. 后置 says nothing about the
    // edge's direction on its own, so the group states it: these are the cards
    // that wait for this one.
    "relations.blocksHint": "Cards that depend on this one — this card is their prerequisite.",
    // TP-0339 — the epic card's progress line and the review card's target.
    // `done` counts both `done` and `canceled` (the epic's closing vocabulary).
    "epic.subtasks.one": "%s subtask",
    "epic.subtasks.many": "%s subtasks",
    "epic.done": "%s done",
    "review.reviews": "Reviews %s",
    "review.round": "Round %s",
    // …and the drawer's fifth Relations group, which lists the audited card.
    "relations.reviews": "Reviews",
    // TP-0390 — the reverse direction: the review cards auditing this card.
    // The audited card's word above is the catalogue's; this group needs a key
    // of its own, and its zh word is GLOSSARY's 审核卡 for a review card.
    "relations.reviewedBy": "Reviewed by",
    // The drawer's third author word. The prototype knows only `comment.agent`
    // and `comment.human`; the board's own writes carry the `system` kind, and
    // saying "human" for them is the lie this key exists to stop.
    "comment.system": "system",
    "drawer.report.round": "round %s",
    "drawer.reports.empty": "No reports yet.",
    "drawer.commentHintAwaiting": "Submitting answers the question — the card is re-queued for the agent.",
    // The tab shows the card's criteria unconditionally; only the *verdicts*
    // are absent before a delivery, so this copy must never claim the card has
    // no criteria (that was the defect). It speaks about verdicts alone.
    "drawer.acceptance.empty": "No acceptance verdicts yet.",
    "drawer.leftovers.empty": "No leftovers — this round closed with nothing outstanding.",
    "drawer.leftovers.round": "round %s",
    "drawer.acceptance.met": "Met",
    "drawer.acceptance.partial": "Partial",
    "drawer.acceptance.not_met": "Not met",
    "drawer.acceptance.not_applicable": "Not applicable",
    // The UI-only face of a criterion no report has answered yet: the card has
    // criteria, the verdict list does not. Not a wire status.
    "drawer.acceptance.pending": "Pending",
    // The tab's delivery summary and its two actions. The prototype's panel is
    // read-only (it has no board), so this whole vocabulary is
    // implementation-only, like Reopen's: the card's own `acceptance_mode`
    // assigns the act to the human, and these are the words for it.
    "drawer.acceptance.summary": "Delivery",
    "drawer.acceptance.author": "Reported by %s",
    "drawer.acceptance.reviews": "Review rounds",
    // TP-0242 — a `human` card in review whose round is not finished: the
    // accept controls are withheld and this says why (the board's own
    // `acceptance_ready` is the gate).
    "drawer.acceptance.notReady": "The review for this round is not finished, so the card cannot be accepted yet.",
    "drawer.accept": "Accept and close",
    "drawer.sendBack": "Send back for rework",
    "drawer.sendBackReason": "What should the worker fix before resubmitting?",
    "drawer.sendBackConfirm": "Send back",
    "drawer.session.status.running": "Running",
    "drawer.session.status.closed": "Closed",
    "drawer.session.status.failed": "Failed",
    "drawer.session.owner": "owner",
    "drawer.session.seg": "seg",
    "drawer.session.phase": "phase",
    // TP-0500 — the workspace a session runs in. Implementation-only: the
    // prototype's session block has no workspace seat, and the two values are
    // the loop's own `meta` observations, rendered verbatim.
    "drawer.session.workspace.dir": "Directory",
    "drawer.session.workspace.branch": "Branch",
    // The resume command is implementation-only copy. The prototype's Resume
    // *button* was withdrawn (the board cannot resume a conversation); this is
    // a string the human pastes into their own terminal, not a board action, so
    // the prototype has no equivalent to copy from.
    "drawer.session.resume": "Resume command",
    "drawer.session.resumeMissing": "No runtime session id was recorded for this row, so there is no resume command.",
    "drawer.session.resumeRunning": "This session is still running: opening it in place shares its transcript and worktree with the live turn. Wait for the turn to end, or move the card out of its claim first.",
    // 0019 / BM-12 — Run Steering panel inside the Sessions tab.
    "drawer.steer.title": "Mid-run guidance",
    "drawer.steer.quota": "%s / %s used",
    "drawer.steer.placeholder": "Guide the active turn without interrupting it…",
    "drawer.steer.send": "Send guidance",
    "drawer.steer.sending": "Sending…",
    "drawer.steer.sent": "Mid-run guidance queued",
    "drawer.steer.unsupported": "The active platform (%s) does not support mid-run steering. Add a regular comment for the next turn instead.",
    "drawer.steer.capReached": "This run has reached its mid-run guidance limit (%s / %s). Add a regular comment for the next turn.",
    "drawer.steer.historyTitle": "Earlier runs (%s)",
    "drawer.steer.runHeader": "Run gen #%s",
    "drawer.steer.attempts": "Attempts: %s",
    "drawer.steer.status.pending": "Pending",
    "drawer.steer.status.delivered": "Delivered",
    "drawer.steer.status.retryable": "Retrying",
    "drawer.steer.status.failed": "Failed",
    "drawer.steer.reason.capability_unsupported": "Platform does not support mid-run steering",
    "drawer.steer.reason.run_ended": "Run ended before delivery",
    "drawer.steer.reason.stale_dispatch": "Superseded by a newer dispatch generation",
    "drawer.steer.reason.turn_not_ready": "Turn not ready yet — retrying",
    "drawer.steer.reason.session_closed": "Session closed before delivery",
    "drawer.steer.reason.timeout": "Adapter timed out",
    "drawer.steer.reason.transport_error": "Transport error during delivery",
    "drawer.steer.reason.rejected_by_runtime": "Rejected by agent runtime",
    "error.noInflightRun": "No live running session is active on this card.",
    "error.supplementSelfSteer": "This identity cannot steer the active run.",
    "error.supplementCapReached": "This run has reached its mid-run guidance limit.",
    "error.supplementUnsupported": "The active platform does not support mid-run steering.",
    // Reopen is implementation-only — the prototype deliberately offers no
    // terminal action — so its copy lives here, not in the catalogue.
    "drawer.reopen": "Reopen",
    "drawer.reopenReason": "Why is this card being reopened? (at least 8 characters)",
    "drawer.reopenTooShort": "Say why — at least 8 characters.",
    "drawer.reopenConfirm": "Reopen card",
    "drawer.reopenCancel": "Cancel",
    // TP-0392 / TP-0823 — the stall watchdog. The reason labels and actionable
    // guidance are localized by `(reason, hold_code, needs_human)` across cards,
    // list rows, the filters bar and the detail drawer.
    "drawer.stall.badge": "Stalled",
    "drawer.stall.paths": "Affected files",
    "drawer.stall.pathsSummary": "Affected files (%s)",
    "drawer.stall.projectDir": "Target repository",
    "drawer.stall.commandLabel": "Inspect command",
    "drawer.stall.copyCommand": "Copy command",
    "drawer.stall.kind.human": "Needs action",
    "drawer.stall.kind.auto": "Auto-resolving",
    "drawer.stall.sinceDuration": "Stalled %s",
    "drawer.stall.duration.ltMinute": "<1m",
    "drawer.stall.duration.minutes": "%sm",
    "drawer.stall.duration.hours": "%sh",
    "drawer.stall.duration.days": "%sd",
    "drawer.stall.files.one": "1 file",
    "drawer.stall.files.many": "%s files",
    "drawer.stall.retries": "%s retries",
    "drawer.stall.short.landing_conflict": "Merge conflict",
    "drawer.stall.short.landing_unlanded": "Not landed",
    "drawer.stall.reason.landing_hold": "Landing paused",
    "drawer.stall.reason.review_unapplied": "Review verdict not applied",
    "drawer.stall.reason.awaiting_question": "Waiting on an answer",
    "drawer.stall.reason.dependency_stall": "Waiting on a dependency",
    "drawer.stall.reason.blocked_clarify": "Waiting on your clarification",
    "drawer.stall.reason.blocked_decision": "Blocked on a decision",
    "drawer.stall.reason.blocked_dependency": "Waiting on a dependency",
    "drawer.stall.reason.blocked_out_of_bounds": "Outside the loop's bounds",
    "drawer.stall.reason.blocked_defect": "Waiting on a defect fix",
    "drawer.stall.reason.blocked_external": "Blocked externally",
    "drawer.stall.reason.blocked_resource": "Waiting on a resource",
    "drawer.stall.reason.blocked_worker_no_delivery": "Worker ended without delivering",
    "drawer.stall.reason.blocked_unknown": "Blocked (unclassified)",
    "drawer.stall.reason.unknown_stall": "No progress",
    "drawer.stall.guide.landing_busy": "Option 1: commit, stash or clean the listed files in the target checkout. Option 2: switch the main checkout away from the integration branch. Do not manually move the card status — the loop retries landing automatically on the next tick.",
    "drawer.stall.guide.landing_conflict_auto": "Merge conflict detected; the loop is handling it via a conflict resolution card. Wait for the resolution round to land — do not manually move the card status.",
    "drawer.stall.guide.landing_conflict_manual": "Merge conflict in the listed files with no active conflict resolution card. Resolve the conflict or inspect with taskctl doctor.",
    "drawer.stall.guide.landing_unlanded": "The card finished without landing its lane branch. Merge the lane branch by hand or reopen the card for a fresh lane.",
    "drawer.stall.guide.review_unapplied": "The delivered review verdict has not been applied yet. Inspect taskctl doctor and the loop log.",
    "drawer.stall.guide.awaiting_question": "Waiting for your answer. Reply to the open question in the Activity tab so work can resume.",
    "drawer.stall.guide.dependency_stall": "This card is held by an open prerequisite. Wait for active predecessors, clear blocked ones, or remove the blocks edge / reopen if a predecessor was canceled.",
    "drawer.stall.guide.blocked_clarify": "Answer the open clarification question on the card, then move it out of blocked.",
    "drawer.stall.guide.blocked_decision": "Record your decision on the card, then move it out of blocked.",
    "drawer.stall.guide.blocked_dependency": "Clear the blocking dependency or blocker card, then move this card out of blocked.",
    "drawer.stall.guide.blocked_out_of_bounds": "Work is outside the loop's bounds. Decide whether to take it over and update the status.",
    "drawer.stall.guide.blocked_defect": "The blocking defect fix is still pending. Land it, then move this card out of blocked.",
    "drawer.stall.guide.blocked_external": "Clear the external blocker named on the card, then move it out of blocked.",
    "drawer.stall.guide.blocked_resource": "Free or provision the required resource, then move the card out of blocked.",
    "drawer.stall.guide.blocked_worker_no_delivery": "Read the last assistant message and background-task status on the card, then decide whether to resume or release it.",
    "drawer.stall.guide.blocked_unknown": "No block category is set. Inspect with taskctl doctor and decide the next step.",
    "drawer.stall.guide.unknown_stall": "No progress or live session detected. Run taskctl doctor to inspect dispatch state.",
    "filters.stall.label": "Stalled",
    "filters.stall.aria": "Filter stalled cards (%s stalled, %s need action)",
    // M1 · first-class `awaiting` and the 「等你回复」view (design §5). The
    // count key uses `%s` because the runtime fills positionally — `{n}` would
    // print itself (design §10-C2).
    //
    // `waiting.count` / `waiting.empty` (and the two `waiting.payload.*` keys,
    // whose only consumer was M1's inline payload) moved out in R12x
    // (`T-20261013-014701-7`): the shipped 「等你回复」view is now B27, whose copy
    // lives in the prototype catalogue, and `extra.mjs` may not shadow a
    // catalogue key. `status.awaiting`, the badge's own `waiting.aria.badge` and
    // the five `waiting.reason.E*` categories stay — the card still wears them.
    "status.awaiting": "Awaiting you",
    "waiting.aria.badge": "Awaiting your reply",
    "waiting.reason.E1": "Business strategy",
    "waiting.reason.E2": "Change of the acceptance baseline",
    "waiting.reason.E3": "Design / aesthetic direction",
    "waiting.reason.E4": "Security / data safety",
    "waiting.reason.E5": "Architecture / implementation approach",
    // TP-0019 — the queue states the human's **act**, not only the card's
    // state, and gives the ask a second line. The chip's copy is the action;
    // the opener repeats it as its visible label and names it in the accessible
    // name. The acceptance preview is two positional `%s` (round, count) drawn
    // from `delivery_round` and the frozen acceptance list — no report read.
    "waiting.action.question": "Answer",
    "waiting.action.blocked": "Unblock",
    "waiting.action.acceptance": "Accept",
    "waiting.open.answer": "Answer %s",
    "waiting.open.unblock": "Unblock %s",
    "waiting.open.accept": "Accept %s",
    "waiting.preview.acceptance": "Round %s · %s acceptance items",
    // TP-0661 — app-only copy for the global inbox desk (the prototype's static
    // markup has no live submit state, empty-actor fallback, or switcher swap).
    "topbar.allProjects": "All projects",
    "sidebar.projectWaiting": "%s waiting on you",
    "waiting.reply.sending": "Sending…",
    "waiting.reply.aria": "Reply to %s",
    "waiting.reply.placeholderAny": "Write a reply…",
    // The event vocabulary the prototype never had: archive, sessions, import
    // progress, and the generic fallback an unknown event reads as.
    "activity.archived": "archived this task",
    "activity.session": "recorded a session",
    "activity.progress": "recorded progress",
    "activity.other": "recorded an event",
    "activity.detail.archived": "Archived from",
    "review.chip": "Needs review",
    "review.label": "Acceptance",
    "review.mode.off": "Off",
    "review.mode.auto": "Automatic",
    "review.mode.human": "Human",
    "error.reviewRequired": "%s needs an approved review before it can be done.",
    // TP-0260 — the card's live-session badge. The visible word is the product
    // term `Live` in every language; this key is the accessible name, so a
    // screen reader hears what the dot means rather than the colour.
    "card.live": "Live session",
    // TP-0440 — the card's platform badge when the card's own assignment
    // snapshot recorded the category `agent` rather than a platform. The badge
    // states that fact; it never guesses a platform. The product term stays
    // English in every language (GLOSSARY.md: 中文镜像沿用英文).
    "card.agentUnrecorded": "agent",
    // B28 · 7d Fleet Pulse strip at the top of AgentsView.
    "agents.pulse.label": "7-day fleet pulse",
    "agents.pulse.roles.label": "Active roles",
    "agents.pulse.roles.sub": "%s running · %s idle",
    "agents.pulse.turns.label": "7d turns & completion",
    "agents.pulse.turns.rate": "%s% settled",
    "agents.pulse.turns.sub": "%s ✓ · %s ✗ · %s interrupted",
    "agents.pulse.turns.empty": "No turns recorded in the last 7 days",
    "agents.pulse.workload.label": "Board workload",
    "agents.pulse.workload.live": "%s live",
    "agents.pulse.workload.sub": "%s active · %s review · %s held · %s queued",
    "agents.pulse.cost.label": "7d reported cost",
    "agents.pulse.cost.window": "Window %s",
    "agents.pulse.cost.sub": "Claude (%s roles) · %s",
    "agents.pulse.cost.subNoRange": "Claude (%s roles)",
    "agents.pulse.cost.none": "Claude-only metric · none reported",
    "agents.runs.allRoles": "All roles",
    "agents.runs.showAll": "Show all roles",
    "agents.runs.emptyAll": "No runs from any role in the last 7 days.",
    "agents.runs.col.task": "Task",
    // B27 · Global inbox desk summary strip, item context, pipeline watchlist & rail legend.
    "waiting.summary.label": "Inbox desk summary",
    "waiting.summary.waiting.label": "Waiting on you",
    "waiting.summary.waiting.sub": "%s reply · %s decision · %s accept",
    "waiting.summary.waiting.clear": "Queue clear across all projects",
    "waiting.summary.waiting.warn": "%s >12h",
    "waiting.summary.waiting.stale": "%s >72h",
    "waiting.summary.running.label": "Agents advancing",
    "waiting.summary.running.live": "%s live",
    "waiting.summary.running.sub": "%s roles on active work",
    "waiting.summary.review.label": "Review pipeline",
    "waiting.summary.review.sub": "%s auditing · %s ready for you",
    "waiting.summary.pool.label": "Holds & ready queue",
    "waiting.summary.pool.sub": "%s other holds · %s ready todo",
    "waiting.summary.pool.stalled": "%s stalled",
    "waiting.item.fullAsk": "Full question & context",
    "waiting.item.round": "Round %s",
    "waiting.item.subtasks": "%s/%s subtasks",
    "waiting.blocked.decision": "Decision hold",
    "waiting.blocked.dependency": "Dependency",
    "waiting.blocked.clarify": "Clarification",
    "waiting.blocked.defect": "Defect fix",
    "waiting.blocked.resource": "Resource",
    "waiting.blocked.external": "External",
    "waiting.blocked.out_of_bounds": "Out of bounds",
    "waiting.blocked.worker_no_delivery": "No delivery",
    "waiting.watch.label": "Board pipeline watch",
    "waiting.watch.title": "In-flight & upcoming handoffs",
    "waiting.watch.subtitle": "Work currently advancing or under review across all projects — what moves toward you next.",
    "waiting.watch.inflight.title": "Advancing & under review",
    "waiting.watch.inflight.empty": "No cards currently in progress or under review.",
    "waiting.watch.holds.title": "Other holds & next up",
    "waiting.watch.holds.empty": "No non-decision holds or queued todo cards.",
    "waiting.watch.showing": "%s of %s",
    "waiting.watch.auditing": "Auditing %s",
    "waiting.rail.legend.fresh": "≤12h normal",
    "waiting.rail.legend.warn": ">12h amber",
    "waiting.rail.legend.stale": ">72h overdue",
    "waiting.rail.live": "%s live",
    // TP-0816 — optional Label pre-filter capsule in B28.3 Routing rules panel.
    "routing.rule.labelsLabel": "Labels",
    "routing.rule.allLabels": "All labels",
    "routing.rule.noLabels": "No labels on board yet",
    // TP-0844 — claimed-actor provenance tooltips and read-only drawer property row.
    "owner.claimedBy": "Claimed by %s",
    "owner.assignedTo": "Assigned to %s",
    "owner.originallyAssigned": "Assigned to %s",
    "prop.claimedBy": "Claimed by",
    // TP-0852 — project lifecycle status management (active / paused / archived).
    "project.status.active": "Active",
    "project.status.paused": "Paused",
    "project.status.archived": "Archived",
    "project.status.active.desc": "Tasks can be claimed and executed",
    "project.status.paused.desc": "New claims are paused; other actions keep working",
    "project.status.archived.desc": "Claims stopped; shown only in header project dropdown",
    "project.status.menuLabel": "Project status",
    "project.status.banner.paused": "This project is paused — new tasks cannot be claimed; other actions keep working.",
    "project.status.banner.archived": "This project is archived — new tasks cannot be claimed; other actions keep working.",
    "project.status.resume": "Resume",
    "project.status.unarchive": "Unarchive",
    "topbar.archivedProjects": "Archived (%s)",
    "confirm.archiveProject.title": "Archive this project?",
    "confirm.archiveProject.body": "Tasks in this project can no longer be claimed. It will be hidden from the sidebar and task creation dialog, and remain accessible from the header project dropdown.",
    "confirm.archiveProject.action": "Archive project",
    "toast.projectStatusUpdated": "Project status updated · %s → %s",
    "toast.projectStatusFailed": "Could not update project status",
    "error.projectNotActive": "This project is not active; tasks cannot be claimed.",
  },
  zh: {
    "access.token.placeholder": "保存时将重新生成 access token",
    "access.save": "保存",
    "access.saving": "保存中…",
    "access.saved": "访问设置已保存",
    "access.loading": "正在读取访问设置…",
    "access.loadFailed": "无法读取访问设置。",
    "access.envManaged": "由主机上的 TASKD_ALLOW_CIDRS 管理；请修改服务环境变量。",
    "access.cidr.empty": "每个网段都需要填写内容后才能保存。",
    "access.cidr.none": "列表为空 —— 所有远程地址都将被拒绝。",
    // TP-0261 —— Kind 的第五行；仅供界面：原型的 Kind 过滤器早于 review 卡，
    // 它的文案止于四种 kind。ADR 0014 的独立 review 开关已删除，`review` 是一个取值。
    "filters.kind.review": "类型：Review",
    "conflict.title": "此任务已在别处被修改",
    "conflict.hint": "你的修改未生效。请重新载入该任务以获取最新版本，然后再试一次。",
    "conflict.reload": "重新载入任务",
    "conflict.dismiss": "忽略",
    // TP-0125 —— 共享确认框；原型没有破坏性移动，所以没有对应文案。
    "confirm.cancelCard.title": "取消这张卡？",
    "confirm.cancelCard.body":
      "若 loop 正在执行，它的 turn 会被中断，下次认领会使用全新会话。已取消的卡可以重开到待办。",
    "confirm.cancelCard.action": "取消卡片",
    "confirm.keep": "保留卡片",
    "board.truncated.title": "部分活动卡未能读取",
    "board.truncated.hint": "「等你回复」与验收队列可能不完整 —— 已知 %s 个活动任务。",
    "board.truncated.active": "刷新看板以重试。",
    "list.more": "显示更多",
    "toast.moveFailed": "无法移动 %s —— 该状态迁移不被允许",
    "toast.projectCreateFailed": "无法创建项目",
    "toast.projectPrefixUnusable": "无法创建项目 —— 标识前缀不含任何字母或数字",
    "toast.projectPrefixTooLong": "无法创建项目 —— 标识前缀必须为 1 到 4 个字母或数字",
    "toast.projectPrefixTaken": "无法创建项目 —— 已有项目用该前缀编号",
    "toast.reportRequired": "将 %s 移至待评审需要一份报告",
    "toast.reopened": "已重开",
    "toast.moveConflict": "%s 发生冲突 —— 请重新载入后重试",
    "toast.resynced": "看板已补齐",
    "toast.relationNone": "无关联",
    "error.generic": "操作未完成，请重试或联系管理员。",
    "error.notFound": "%s 已不在看板上 —— 请重新载入。",
    "error.intakeNotFound": "那条需求已不在看板上。",
    "error.routingBootstrapNotFound": "该初始化请求已不在看板上。",
    "error.busy": "看板正在写入 —— 请稍后重试。",
    "error.network": "看板没有响应。请确认 taskd 正在运行，然后重试。",
    "error.notAssignee": "%s 已指派给他人。",
    "error.executionActive": "%s 正由他人处理中。",
    "error.claimOnBacklog": "%s 位于 Backlog，其中的卡片不能认领。",
    "error.acceptanceForbidden": "按这张卡的验收模式，%s 不能由你关闭。",
    "error.reviewPending": "%s 本轮仍有一张未解决的审核卡 —— 请先完成或取消它。",
    "error.reviewAuthorMismatch": "只有该审核卡指派的评审者（或人工）才能写入报告。",
    "error.childrenOpen": "%s 仍有未完成的子任务卡 —— 请先完成或取消它。",
    "error.acceptanceIncomplete": "本轮报告未能满足全部冻结的验收判据。",
    "error.evolutionCriterionNa": "冻结的持续改进判据不能用“不适用”作答 —— 请给出证据，或驳回本轮。",
    "error.evolutionEvaluationMissing": "以命令评估的持续改进判据缺少成功运行记录 —— 请执行该命令并记录退出码。",
    "error.relationCycle": "该依赖会形成环 —— 卡片不能等待自己。",
    // 同上：`RELATION_CYCLE` 的第三种形状（祖先/后代），与「环 / 自环」那句分开。
    "error.relationAncestor": "该依赖会把祖先与后代连起来 —— 同一条父链上的卡片不能互相依赖。",
    "error.relationCrossProject": "依赖必须留在同一个项目内。",
    "error.attachTooLarge": "该文件超过看板 64 MiB 的上限。",
    "error.attachType": "看板不接受该文件类型。",
    "attach.placeholder": "无附件",
    // 同上：抽屉的相对时间阶梯向下延伸到 1 分钟以内。
    "time.justNow": "刚刚",
    "attachment.preview": "附件预览",
    "attachment.previewOpen": "查看",
    "attachment.previewClose": "关闭预览",
    "attachment.previewLoading": "正在加载预览…",
    "attachment.previewError": "该附件无法加载。",
    "activity.filters.label": "动态筛选",
    "activity.filter.assignee.label": "负责人",
    "activity.filter.task.search": "筛选任务…",
    "activity.taskReadFailed": "无法加载该任务的完整历史。",
    "detail.saveError": "保存失败 —— 请重试。",
    "detail.focusMiss": "该记录较旧，未在已加载历史中",
    // 同上：抽屉的六枚 tab 与报告/验收/会话轨迹文案。
    "drawer.tabs.label": "任务详情分区",
    "drawer.loading": "正在加载卡片",
    "drawer.tab.details": "详情",
    "drawer.tab.relations": "关联",
    "drawer.tab.activity": "活动",
    "drawer.tab.reports": "报告",
    "drawer.tab.acceptance": "验收",
    "drawer.tab.leftovers": "遗留",
    "drawer.tab.sessions": "会话",
    // TP-0407 —— 属性网格的创建时间行；原型没有这个字段，所以只落在本表。
    "prop.created": "创建时间",
    // 同上：头部卡类型徽章与 Relations 的四个分组；epic 中文沿用英文。
    // ADR 0014 —— review 成为第三 kind，徽章读「审核」（GLOSSARY.md：审核卡）。
    "kind.task": "任务",
    "kind.epic": "epic",
    "kind.review": "审核",
    // 同上：看板卡片上的子任务进度条（done / 全部子卡）。
    "card.subtasks": "已完成 %s / %s 个子任务",
    "evo.criteriaSplit": "交付自评 %s / %s · 评审 %s / %s",
    "drawer.children": "子任务",
    "drawer.childrenEmpty": "暂无子任务",
    "relations.depends": "前置依赖",
    // TP-0388 —— 后置组:本卡阻塞的卡(blocks 边 source = 本卡);前置依赖是另一侧。
    "relations.blocksGroup": "后置",
    // ……以及这一组标题下的一行说明:只说「后置」读者分不清方向,
    // 这一行点明是哪些卡在依赖本卡。
    "relations.blocksHint": "依赖本卡的卡片 —— 本卡是它们的前置依赖。",
    // TP-0339 —— epic 卡的进度行与 review 卡的被审对象;done 含 done + canceled。
    "epic.subtasks.one": "%s 个子任务",
    "epic.subtasks.many": "%s 个子任务",
    "epic.done": "%s 个已完成",
    "review.reviews": "审核 %s",
    "review.round": "第 %s 轮",
    // ……以及抽屉 Relations 的第五组:被审卡片。
    "relations.reviews": "审核对象",
    // TP-0390 —— 反方向:审核本卡的审核卡组。
    "relations.reviewedBy": "审核卡",
    "comment.system": "系统",
    "drawer.report.round": "第 %s 轮",
    "drawer.reports.empty": "暂无报告。",
    "drawer.commentHintAwaiting": "提交即作为答复 —— 卡片会重新排队交给 Agent。",
    // 同上：只说没有验收结论，不说卡片没有验收项。
    "drawer.acceptance.empty": "暂无验收结论。",
    "drawer.leftovers.empty": "本轮无遗留。",
    "drawer.leftovers.round": "第 %s 轮",
    "drawer.acceptance.met": "已满足",
    "drawer.acceptance.partial": "部分满足",
    "drawer.acceptance.not_met": "未满足",
    "drawer.acceptance.not_applicable": "不适用",
    // 仅供界面：卡片有验收项、报告尚未给出结论。
    "drawer.acceptance.pending": "待判定",
    // 同上：原型里的验收面板只读（原型没有看板），这组词只属于实现。
    "drawer.acceptance.summary": "本次交付",
    "drawer.acceptance.author": "提交人：%s",
    "drawer.acceptance.reviews": "评审轮次",
    // TP-0242 — 人审卡本轮评审未完成：不展示验收控件，并说明原因。
    "drawer.acceptance.notReady": "本轮评审尚未完成，暂时无法验收。",
    "drawer.accept": "验收并关闭",
    "drawer.sendBack": "退回重做",
    "drawer.sendBackReason": "说明需要返工的地方，让执行者知道改什么。",
    "drawer.sendBackConfirm": "退回",
    "drawer.session.status.running": "运行中",
    "drawer.session.status.closed": "已关闭",
    "drawer.session.status.failed": "失败",
    "drawer.session.owner": "负责人",
    "drawer.session.seg": "分段",
    "drawer.session.phase": "阶段",
    // TP-0500 —— 会话所在的工作目录与分支，原样显示循环写入的 meta。
    "drawer.session.workspace.dir": "目录",
    "drawer.session.workspace.branch": "分支",
    // 仅供界面：这条命令是给人复制到终端用的，看板本身仍然不能恢复会话
    // （原型撤销的是 Resume 按钮），所以目录里没有可抄的对照。
    "drawer.session.resume": "继续会话命令",
    "drawer.session.resumeMissing": "该会话未记录运行时会话 id，无法生成继续命令。",
    "drawer.session.resumeRunning": "该会话仍在运行：直接打开会与正在执行的那一轮共用 transcript 和工作树。请等这一轮结束，或先把卡移出 claim。",
    // 0019 / BM-12 — 运行中引导面板（会话标签页内）。
    "drawer.steer.title": "运行中引导",
    "drawer.steer.quota": "已用 %s / %s",
    "drawer.steer.placeholder": "在不打断当前轮次的前提下补充引导信息…",
    "drawer.steer.send": "发送引导",
    "drawer.steer.sending": "发送中…",
    "drawer.steer.sent": "已提交运行中引导",
    "drawer.steer.unsupported": "当前运行平台（%s）不支持运行中引导，请改用普通评论留给下一轮。",
    "drawer.steer.capReached": "本次运行已达引导上限（%s / %s），请改用普通评论留给下一轮。",
    "drawer.steer.historyTitle": "历史运行记录（%s）",
    "drawer.steer.runHeader": "第 %s 代运行",
    "drawer.steer.attempts": "尝试次数：%s",
    "drawer.steer.status.pending": "投递中",
    "drawer.steer.status.delivered": "已送达",
    "drawer.steer.status.retryable": "重试中",
    "drawer.steer.status.failed": "失败",
    "drawer.steer.reason.capability_unsupported": "当前平台不支持运行中引导",
    "drawer.steer.reason.run_ended": "送达前运行已结束",
    "drawer.steer.reason.stale_dispatch": "已被更新的运行代际取代",
    "drawer.steer.reason.turn_not_ready": "当前轮次尚未就绪，正在重试",
    "drawer.steer.reason.session_closed": "送达前会话已关闭",
    "drawer.steer.reason.timeout": "投递超时",
    "drawer.steer.reason.transport_error": "投递通道异常",
    "drawer.steer.reason.rejected_by_runtime": "被运行端拒绝",
    "error.noInflightRun": "当前卡片没有存活的运行中会话。",
    "error.supplementSelfSteer": "当前身份不允许引导该运行中的会话。",
    "error.supplementCapReached": "本次运行已达到运行中引导条数上限。",
    "error.supplementUnsupported": "当前运行平台不支持运行中引导。",
    "drawer.reopen": "重开",
    "drawer.reopenReason": "为什么要重开这张卡？（至少 8 个字符）",
    "drawer.reopenTooShort": "请说明原因 —— 至少 8 个字符。",
    "drawer.reopenConfirm": "重开卡片",
    "drawer.reopenCancel": "取消",
    // TP-0392 / TP-0823 —— 卡住看门狗。按 `(reason, hold_code, needs_human)`
    // 提供卡片、列表、筛选栏与详情抽屉的统一中/英本地化提示与处理指引。
    "drawer.stall.badge": "已卡住",
    "drawer.stall.paths": "受阻文件",
    "drawer.stall.pathsSummary": "受阻文件 (%s)",
    "drawer.stall.projectDir": "目标仓库",
    "drawer.stall.commandLabel": "排查命令",
    "drawer.stall.copyCommand": "复制命令",
    "drawer.stall.kind.human": "需人工介入",
    "drawer.stall.kind.auto": "系统处理中",
    "drawer.stall.sinceDuration": "已持续 %s",
    "drawer.stall.duration.ltMinute": "<1 分钟",
    "drawer.stall.duration.minutes": "%s 分钟",
    "drawer.stall.duration.hours": "%s 小时",
    "drawer.stall.duration.days": "%s 天",
    "drawer.stall.files.one": "1 个文件",
    "drawer.stall.files.many": "%s 个文件",
    "drawer.stall.retries": "重试 %s 次",
    "drawer.stall.short.landing_conflict": "合入冲突",
    "drawer.stall.short.landing_unlanded": "未合入",
    "drawer.stall.reason.landing_hold": "落地暂停",
    "drawer.stall.reason.review_unapplied": "评审结论未应用",
    "drawer.stall.reason.awaiting_question": "等待答复",
    "drawer.stall.reason.dependency_stall": "等待前置依赖",
    "drawer.stall.reason.blocked_clarify": "等待你的澄清",
    "drawer.stall.reason.blocked_decision": "等待决策",
    "drawer.stall.reason.blocked_dependency": "等待依赖",
    "drawer.stall.reason.blocked_out_of_bounds": "超出调度范围",
    "drawer.stall.reason.blocked_defect": "等待缺陷修复",
    "drawer.stall.reason.blocked_external": "外部阻塞",
    "drawer.stall.reason.blocked_resource": "等待资源",
    "drawer.stall.reason.blocked_worker_no_delivery": "未交付即结束",
    "drawer.stall.reason.blocked_unknown": "阻塞(未分类)",
    "drawer.stall.reason.unknown_stall": "无进展",
    "drawer.stall.guide.landing_busy": "方案 1：在目标仓库清理、暂存或提交以下受阻文件；方案 2：将主工作区切换至非合入分支。请勿手动移动卡片状态，清理后调度器会在下一轮自动重试合入。",
    "drawer.stall.guide.landing_conflict_auto": "合入分支存在代码冲突，系统已触发冲突解决卡自动处理中。请等待解决卡完成合入，请勿手动移动卡片状态。",
    "drawer.stall.guide.landing_conflict_manual": "合入分支存在代码冲突，且当前无运行中的冲突解决卡。请排查冲突文件并完成合并，或运行 taskctl doctor 检查。",
    "drawer.stall.guide.landing_unlanded": "卡片已结束但分支未合入目标仓库。请手动合并对应分支，或重开卡片重新生成工作分支。",
    "drawer.stall.guide.review_unapplied": "评审结论尚未被调度器应用，请检查 taskctl doctor 与调度日志。",
    "drawer.stall.guide.awaiting_question": "卡片正在等待你的回复，请在「动态」标签页回答提问以恢复推进。",
    "drawer.stall.guide.dependency_stall": "该卡片被未完成的前置依赖阻塞。若前置卡进行中请等待推进；若前置卡已阻塞请先解除其阻塞；若前置卡已取消，请移除依赖边或重开前置卡。",
    "drawer.stall.guide.blocked_clarify": "请在卡片评论中补充澄清，随后将卡片移出阻塞状态。",
    "drawer.stall.guide.blocked_decision": "请在卡片上记录你的决策，随后将卡片移出阻塞状态。",
    "drawer.stall.guide.blocked_dependency": "请先解除前置依赖卡或阻塞项，随后将卡片移出阻塞状态。",
    "drawer.stall.guide.blocked_out_of_bounds": "该任务超出自动调度边界，请决定是否人工接管并调整状态。",
    "drawer.stall.guide.blocked_defect": "关联缺陷修复尚未落地，待修复合入后将卡片移出阻塞状态。",
    "drawer.stall.guide.blocked_external": "请先解除卡片注明的外部阻塞条件，随后将卡片移出阻塞状态。",
    "drawer.stall.guide.blocked_resource": "请先释放或就绪所需资源，随后将卡片移出阻塞状态。",
    "drawer.stall.guide.blocked_worker_no_delivery": "请查看卡片评论中的最后一条助手消息与后台任务状态，决定续跑或释放卡片。",
    "drawer.stall.guide.blocked_unknown": "阻塞未注明具体类别，请运行 taskctl doctor 检查并决定下一步。",
    "drawer.stall.guide.unknown_stall": "卡片长时间无进展且无运行中会话，请运行 taskctl doctor 检查调度状态。",
    "filters.stall.label": "已卡住",
    "filters.stall.aria": "筛选已卡住卡片（共 %s 张卡住，%s 张需人工介入）",
    "status.awaiting": "等你回复",
    "waiting.aria.badge": "等待你的回复",
    "waiting.reason.E1": "业务策略",
    "waiting.reason.E2": "验收基线变更",
    "waiting.reason.E3": "设计 / 美学方向",
    "waiting.reason.E4": "安全 / 数据安全",
    "waiting.reason.E5": "架构 / 实现方案",
    // TP-0019 — 行动与问题：标签写「你该做什么」，第二行写「在问什么」。
    "waiting.action.question": "回答",
    "waiting.action.blocked": "解除阻塞",
    "waiting.action.acceptance": "验收",
    "waiting.open.answer": "回答 %s",
    "waiting.open.unblock": "解除阻塞 %s",
    "waiting.open.accept": "验收 %s",
    "waiting.preview.acceptance": "第 %s 轮 · %s 条验收项",
    // TP-0661 — 跨项目收件箱台的应用侧独有文案（顶栏全板范围、侧栏徽标提示、
    // 卡内联回复发送中与无障碍标签）。
    "topbar.allProjects": "全部项目",
    "sidebar.projectWaiting": "%s 件在等你",
    "waiting.reply.sending": "发送中…",
    "waiting.reply.aria": "回复 %s",
    "waiting.reply.placeholderAny": "输入回复…",
    "activity.archived": "归档了任务",
    "activity.session": "记录了会话",
    "activity.progress": "记录了进度",
    "activity.other": "记录了一次事件",
    "activity.detail.archived": "归档前状态",
    "review.chip": "需验收",
    "review.label": "验收",
    "review.mode.off": "关闭",
    "review.mode.auto": "自动",
    "review.mode.human": "人工",
    "error.reviewRequired": "%s 需要先通过本轮审核才能完成。",
    // TP-0260 — 卡片的实时会话标识。可见文字是产品术语 `Live`（各语言一致），
    // 这个键是它的无障碍名称。
    "card.live": "实时会话",
    // TP-0440 —— 卡片自己的指派快照只记了类别 `agent`、没记平台时的平台 badge
    // 文案。它陈述这一事实，不猜平台；产品术语两语言一致（GLOSSARY.md：中文镜像
    // 沿用英文）。
    "card.agentUnrecorded": "agent",
    // B28 · Agents 视图顶部 7 天团队脉搏条。
    "agents.pulse.label": "近 7 天团队脉搏",
    "agents.pulse.roles.label": "在岗角色",
    "agents.pulse.roles.sub": "%s 运行中 · %s 空闲",
    "agents.pulse.turns.label": "近 7 天 Turn 与完成率",
    "agents.pulse.turns.rate": "%s% 完成",
    "agents.pulse.turns.sub": "%s ✓ · %s ✗ · %s 中断",
    "agents.pulse.turns.empty": "近 7 天暂无运行记录",
    "agents.pulse.workload.label": "全板在途负载",
    "agents.pulse.workload.live": "%s 实时",
    "agents.pulse.workload.sub": "%s 进行 · %s 在审 · %s 挂起 · %s 待办",
    "agents.pulse.cost.label": "近 7 天累计成本",
    "agents.pulse.cost.window": "窗口 %s",
    "agents.pulse.cost.sub": "Claude（%s 角色）· %s",
    "agents.pulse.cost.subNoRange": "Claude（%s 角色）",
    "agents.pulse.cost.none": "仅 Claude 上报 · 暂无记录",
    "agents.runs.allRoles": "全部角色",
    "agents.runs.showAll": "查看全部角色",
    "agents.runs.emptyAll": "所有角色近 7 天暂无运行记录。",
    "agents.runs.col.task": "任务",
    // B27 · 全局收件箱台顶部四格摘要、卡片上下文、常驻在途瞭望与脉搏图例。
    "waiting.summary.label": "收件箱台全局摘要",
    "waiting.summary.waiting.label": "等你处理",
    "waiting.summary.waiting.sub": "%s 回复 · %s 放行 · %s 验收",
    "waiting.summary.waiting.clear": "全板当前无待你处理事项",
    "waiting.summary.waiting.warn": "%s 件 >12h",
    "waiting.summary.waiting.stale": "%s 件 >72h",
    "waiting.summary.running.label": "Agent 推进中",
    "waiting.summary.running.live": "%s 实时会话",
    "waiting.summary.running.sub": "%s 个角色正在执勤",
    "waiting.summary.review.label": "评审流水线",
    "waiting.summary.review.sub": "%s 独立审核中 · %s 待你验收",
    "waiting.summary.pool.label": "其他受阻与待办池",
    "waiting.summary.pool.sub": "%s 非决策受阻 · %s 待办就绪",
    "waiting.summary.pool.stalled": "%s 已卡住",
    "waiting.item.fullAsk": "完整问题与上下文",
    "waiting.item.round": "第 %s 轮",
    "waiting.item.subtasks": "子任务 %s/%s",
    "waiting.blocked.decision": "决策挂起",
    "waiting.blocked.dependency": "等待依赖",
    "waiting.blocked.clarify": "等待澄清",
    "waiting.blocked.defect": "等待修障",
    "waiting.blocked.resource": "等待资源",
    "waiting.blocked.external": "外部阻塞",
    "waiting.blocked.out_of_bounds": "超出范围",
    "waiting.blocked.worker_no_delivery": "未交付",
    "waiting.watch.label": "全板在途瞭望",
    "waiting.watch.title": "在途推进与即将交接",
    "waiting.watch.subtitle": "跨全部项目正在执行、评审或排队的活跃工作 —— 即将流转到你的下一批事项。",
    "waiting.watch.inflight.title": "正在推进与评审中",
    "waiting.watch.inflight.empty": "当前无正在执行或评审中的卡片。",
    "waiting.watch.holds.title": "其他受阻与下一批待办",
    "waiting.watch.holds.empty": "当前无其他受阻或待办就绪卡片。",
    "waiting.watch.showing": "显示 %s / %s",
    "waiting.watch.auditing": "审核 %s",
    "waiting.rail.legend.fresh": "≤12h 正常",
    "waiting.rail.legend.warn": ">12h 提醒",
    "waiting.rail.legend.stale": ">72h 逾期",
    "waiting.rail.live": "%s 实时",
    // TP-0816 — B28.3 路由规则可选标签多选粗筛胶囊。
    "routing.rule.labelsLabel": "标签",
    "routing.rule.allLabels": "全部标签",
    "routing.rule.noLabels": "看板暂无标签",
    // TP-0844 — 认领者/原指派溯源提示与抽屉只读认领者属性行。
    "owner.claimedBy": "认领者：%s",
    "owner.assignedTo": "指派给：%s",
    "owner.originallyAssigned": "原指派：%s",
    "prop.claimedBy": "认领者",
    // TP-0852 — 项目状态管理（进行中 / 已暂停 / 已归档）。
    "project.status.active": "进行中",
    "project.status.paused": "已暂停",
    "project.status.archived": "已归档",
    "project.status.active.desc": "允许领取并执行任务",
    "project.status.paused.desc": "暂停领取新任务，其它操作不受影响",
    "project.status.archived.desc": "停止领取任务，仅在顶部项目下拉列表中可见",
    "project.status.menuLabel": "项目状态",
    "project.status.banner.paused": "当前项目已暂停 — 无法领取新任务，其它操作不受影响",
    "project.status.banner.archived": "当前项目已归档 — 无法领取新任务，其它操作不受影响",
    "project.status.resume": "恢复进行中",
    "project.status.unarchive": "取消归档",
    "topbar.archivedProjects": "已归档 (%s)",
    "confirm.archiveProject.title": "归档此项目？",
    "confirm.archiveProject.body": "归档后将无法领取该项目中的任务；项目将从左侧边栏和创建任务弹窗中隐藏，但仍可在顶部项目下拉列表中查看或取消归档。",
    "confirm.archiveProject.action": "确认归档",
    "toast.projectStatusUpdated": "项目状态已更新 · %s → %s",
    "toast.projectStatusFailed": "无法更新项目状态",
    "error.projectNotActive": "当前项目未处于进行中，无法领取任务",
  },
};
