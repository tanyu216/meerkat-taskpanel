# Business strings — one source, and the gate that keeps it

A **business string** is a literal whose meaning is a fact of the model rather than prose: a
status, a card kind, a relation type, a comment kind, an activity event, an acceptance mode, an
error code, a configuration key, the CLI's own name. The standard already says each has one
source — [TS-11](../tech-spec.md) for a shared literal, [TS-12](../tech-spec.md) for a closed
enumeration — but until this page and its checker existed, both depended on a reviewer noticing.

## The rule

1. **A business value is declared in the module that owns its enumeration** — or, when a layer
   that may not import `core` must spell it, in the foundation module that holds its wire
   literal while `src/core/domain/enums.mjs` keeps the enumeration's definition. The card's
   acceptance vocabulary lives in `src/core/domain/acceptance-mode.mjs`; the error codes in
   `src/foundation/errors.mjs`; the configuration inventory and the CLI names in
   `src/foundation/constants.mjs`; the closed card vocabularies listed in the ownership map
   below (`src/foundation/board-vocabulary.mjs`, `src/foundation/loop-state.mjs`,
   `src/foundation/constants.mjs`) hold one literal each, and `enums.mjs` derives its arrays
   from them. The statuses are split by TS-11 and TS-12: their **wire values** are the
   `STATUS_*` literals in `src/foundation/constants.mjs`, and `src/core/domain/enums.mjs`
   composes the closed `STATUSES`/`STATUS` from them — the enumeration stays the domain's
   definition, the literals have one home reachable from `foundation` and `orchestrator`.
   Those modules are the sources; a second module that needs one of their values **references
   it through the source** (the named enum member — `STATUS.BLOCKED`, `TASK_KIND.EPIC` — or
   the owning constant) instead of spelling the string again.

   A closed vocabulary **two layers below `core` need** has its wire literal in `foundation`,
   because `src/orchestrator/**` may import only `src/foundation/**`. `board-vocabulary.mjs`
   (kinds, comment kinds, blocked reasons, acceptance modes, intake statuses, activity events;
   and — since TP-0522 — session statuses, dictionary kinds, evidence/attachment kinds,
   acceptance statuses, awaiting reasons, priorities, relation types, the landing tier and the
   role lane) and `loop-state.mjs` (queue/ledger statuses, queue kinds, control modes,
   pool/supervisor verdicts) hold one literal per value; `enums.mjs` and
   `acceptance-mode.mjs` derive their arrays from those objects and remain the enumeration's
   definition (TS-12). Both those foundation modules and the deriving module are legitimate
   owners of the value. The same word in two vocabularies is two constants:
   `BLOCKED_REASON.EXTERNAL` is not `CONTROL_MODE.EXTERNAL`, and `QUEUE_STATUS.FAILED` is not
   `LEDGER_STATUS.FAILED`. Which constant a given spelling means is the do-not-bind list
   below, not the word.

   The error codes are the one family where the source is the `ERROR_CODES` table while the
   throw sites still spell the code; the baseline records those (they are most of it), and the
   error-code sweep card is what gives the throw sites a shared reference. Until then, a *new*
   code spelled in a new file is a baseline raise, not a silent one.
2. **The check is mechanical.** `scripts/verify/business-strings.mjs` derives the candidate
   values from those modules and from the foundation vocabularies above (it never keeps a
   hand-written value list), reads the JS source surface, and counts every literal equal to a
   candidate outside its source module. A foundation module is recorded as a source only for a
   value the domain already declares, so extending the model does not silently widen the set of
   words the gate sweeps. Today's counts are the committed baseline in
   `test/fixtures/business-strings.baseline.json`; the gate fails when any `(value, file)` pair
   grows above it, naming both.
3. **The baseline only goes down.** `node scripts/verify/business-strings.mjs --update` lowers
   the recorded counts after a sweep. Raising one is a deliberate act — `--allow-increase` —
   and needs its reason in the review. The sweep cards (error codes, status values) exist
   precisely so the number this baseline records keeps falling.
4. **Every baseline pair has a stated decision.** The committed baseline is the gate's ceiling,
   not its explanation: a pair inside it is a copy the tree still carries. The register at the
   end of this page gives every `(value, file, meaning)` one of two answers — bind it to the
   named constant, or exempt it as a local/language-necessary word — and
   `test/verify/business-strings.test.mjs` fails when a baseline pair has no row. "Next round"
   is not a disposition.

The scan surface is `src/**` and `web/src/**`, for `.mjs`, `.js` and a `.vue` file's
`<script>` block. `test/`, `docs/`, `design/`, `skills/` and `scripts/` are not read.

## The ownership map

Each cross-layer vocabulary has **one source module**; that module declares the wire literal,
and `core/domain` keeps the enumeration's definition (membership, order, unknown-value policy —
TS-12) derived from it. A call site references the named member, never the word.

| Vocabulary | Wire-literal source | Meaning | Enumeration (TS-12) |
|---|---|---|---|
| card statuses | `src/foundation/constants.mjs` (`STATUS_*`, TS-11) | a card's stage, plus the `awaiting` overlay | `src/core/domain/enums.mjs` (`STATUSES`/`STATUS`) |
| project statuses | `src/foundation/board-vocabulary.mjs` (`PROJECT_STATUS`, `PROJECT_STATUSES`) | a project's lifecycle: active / paused / archived (0021) | `src/core/domain/enums.mjs` (`PROJECT_STATUS`/`PROJECT_STATUSES`) |
| task kinds, comment kinds, blocked reasons, acceptance modes, intake statuses, activity events | `src/foundation/board-vocabulary.mjs` | card kind, comment kind, block category, acceptance mode, intake lifecycle, activity event | `src/core/domain/enums.mjs` |
| agent session statuses | `src/foundation/board-vocabulary.mjs` (`SESSION_STATUSES`) | a session's lifecycle: running / closed / failed | `src/core/domain/enums.mjs` |
| dictionary kinds | `src/foundation/board-vocabulary.mjs` (`DICTIONARY_KINDS`) | which card column an actor fills: assignee / reporter | `src/core/domain/enums.mjs` |
| evidence kinds | `src/foundation/board-vocabulary.mjs` (`EVIDENCE_KINDS`) | report anchor kind, in strength order | `src/core/domain/enums.mjs` |
| attachment kinds | `src/foundation/board-vocabulary.mjs` (`ATTACHMENT_KINDS`) | inline content vs an attached file | `src/core/domain/enums.mjs` |
| acceptance statuses | `src/foundation/board-vocabulary.mjs` (`ACCEPTANCE_STATUSES`) | one report item's status | `src/core/domain/enums.mjs` |
| awaiting reasons | `src/foundation/board-vocabulary.mjs` (`AWAITING_REASONS`) | the E1–E5 category of a human request | `src/core/domain/enums.mjs` |
| priorities | `src/foundation/board-vocabulary.mjs` (`PRIORITIES`) | task priority, low → urgent | `src/core/domain/enums.mjs` |
| relation types | `src/foundation/board-vocabulary.mjs` (`RELATION_TYPES`) | parent / blocks / related | `src/core/domain/enums.mjs` |
| landing tier | `src/foundation/board-vocabulary.mjs` (`LANDING_TIERS`) | the landing ladder: assignee → worker → human | `src/core/domain/enums.mjs` |
| role lane | `src/foundation/board-vocabulary.mjs` (`ROLE_LANE`), re-exported by `roles.mjs` | the line a dispatch runs in: worker / reviewer | `roles.mjs` (`ROLE_LANES`) |
| turn outcome | `src/foundation/board-vocabulary.mjs` (`TURN_OUTCOME` / `TURN_OUTCOMES`) | a settled turn's analytics outcome in `agent_sessions.meta_json`: completed / failed / interrupted | — (foundation cross-layer vocabulary) |
| host disk status | `src/foundation/host-disk.mjs` (`DISK_STATUS`) | a host data-volume low-watermark status: ok / low / unknown / disabled (TP-0826) | — (foundation cross-layer vocabulary) |
| actor kind `human` | `src/foundation/constants.mjs` (`HUMAN_KIND`) | the one reserved actor kind; everything else is an agent/platform | — (open column) |
| display fallback `unknown` | `src/foundation/constants.mjs` (`UNKNOWN_VALUE`) | text a reader shows for an absent field | — |
| queue / ledger / delivery-record outcomes, queue kinds, control modes, pool / supervisor verdicts | `src/foundation/loop-state.mjs` | the loop's own row vocabularies (not board card values) | — |
| error codes | `src/foundation/errors.mjs` (`ERROR_CODES`) | the wire code; its message is prose | `ERROR_CODE` bucket |
| configuration keys, CLI and skill names | `src/foundation/constants.mjs` | the config inventory and executable names; each key has one `*_ENV` name that every inventory array and reader references, never a repeated literal | — |
| the browser copy | `web/src/lib/board-enums.js` (TS-12's named mirror) | every closed vocabulary the browser reads: statuses, priorities, acceptance modes, card/comment kinds, blocked reasons, session statuses, relation types, acceptance/intake statuses, activity events, the reserved actor kind, the error codes it compares, the evolution evaluation word, the awaiting categories | held in lockstep by `test/web/enums.drift.test.mjs` |

The gate's owner model follows the table: a value's source module is exempt for that value,
and a value that only a foundation vocabulary declares (a queue/ledger internal, the role-lane
`reviewer`) is **not** a candidate — extending the map must not silently widen the sweep.

## Same spelling, different meaning — the do-not-bind list

The gate compares **spelling**; it cannot tell two meanings apart. This list is the semantic
guard: when a sweep binds a literal, it binds it to the constant of the meaning **at that call
site**. Binding one meaning to another's constant is wrong even though the gate would accept
the substitution, and the do-not-bind names the trap.

| Spelling | Meaning at this site | Bind to | Do **not** bind to |
|---|---|---|---|
| `failed` | the queue row's terminal failure | `QUEUE_STATUS.FAILED` (`loop-state.mjs`) | `LEDGER_STATUS.FAILED`, `SESSION_STATUSES.FAILED`, `INTAKE_STATUS.FAILED` |
| `failed` | the ledger's subagent row failure | `LEDGER_STATUS.FAILED` (`loop-state.mjs`) | `QUEUE_STATUS.FAILED`, `SESSION_STATUSES.FAILED` |
| `failed` | an agent session that the loop gave up on | `SESSION_STATUS.FAILED` (`SESSION_STATUSES` member) | `QUEUE_STATUS.FAILED`, `LEDGER_STATUS.FAILED` |
| `failed` | a card's own status | **there is none** — the card status vocabulary has no `failed` (the old ACL word was retired); a failed execution is `blocked` or a rejected delivery, not a status | any `*_STATUS.FAILED` |
| `failed` | an intake request the decision lane could not turn into work | `INTAKE_STATUS.FAILED` (`board-vocabulary.mjs`) | the session/queue/ledger `failed` |
| `failed` | a settled turn's analytics outcome in `agent_sessions.meta_json` | `TURN_OUTCOME.FAILED` (`board-vocabulary.mjs`) | `SESSION_STATUS.FAILED`, `QUEUE_STATUS.FAILED`, `LEDGER_STATUS.FAILED`, `INTAKE_STATUS.FAILED` |
| `human` | an actor's kind | `HUMAN_KIND` (`constants.mjs`) | `ACCEPTANCE_MODE.HUMAN`, `LANDING_TIER.HUMAN` |
| `human` | a card's acceptance mode (a person closes) | `ACCEPTANCE_MODE.HUMAN` (`board-vocabulary.mjs`) | `HUMAN_KIND`, `LANDING_TIER.HUMAN` |
| `human` | the landing ladder's last resort | `LANDING_TIER.HUMAN` (`board-vocabulary.mjs`) | `HUMAN_KIND`, `ACCEPTANCE_MODE.HUMAN` |
| `off` | a card's acceptance mode (no review) | `ACCEPTANCE_MODE.OFF` (`board-vocabulary.mjs`) | `LABEL_GC_OFF` |
| `off` | the `TASKD_LABEL_GC` switch word | `LABEL_GC_OFF` (`constants.mjs`, TP-0605) | `ACCEPTANCE_MODE.OFF` |
| `assignee` | the dictionary role — which card column an actor fills | `DICTIONARY_KIND.ASSIGNEE` (`board-vocabulary.mjs`) | `LANDING_TIER.ASSIGNEE` |
| `assignee` | a field name in a DTO / query path | a property key (field position — exempt) or the field's own string | `DICTIONARY_KIND.ASSIGNEE`, `LANDING_TIER.ASSIGNEE` |
| `assignee` | the landing ladder's first rung | `LANDING_TIER.ASSIGNEE` (`board-vocabulary.mjs`) | `DICTIONARY_KIND.ASSIGNEE` |
| `worker` | the landing ladder's middle rung | `LANDING_TIER.WORKER` (`board-vocabulary.mjs`) | `ROLE_LANE.WORKER` |
| `worker` | the role lane a dispatch runs in | `ROLE_LANE.WORKER` (`board-vocabulary.mjs`) | `LANDING_TIER.WORKER` |
| `unknown` | a blocked reason the writer could not classify | `BLOCKED_REASON.UNKNOWN` (`board-vocabulary.mjs`) | `UNKNOWN_VALUE` |
| `unknown` | the display fallback for an absent field | `UNKNOWN_VALUE` (`constants.mjs`) | `BLOCKED_REASON.UNKNOWN` |
| `low` | a card's priority | `PRIORITY.LOW` (`board-vocabulary.mjs`) | `DISK_STATUS.LOW` |
| `low` | a host data-volume low-watermark disk status | `DISK_STATUS.LOW` (`host-disk.mjs`, TP-0826) | `PRIORITY.LOW` |
| `active` | a project's lifecycle status | `PROJECT_STATUS.ACTIVE` (`board-vocabulary.mjs`, 0021) | the `--active` CLI flag or `?active=` non-terminal task query parameter |
| `paused` | a project's lifecycle status | `PROJECT_STATUS.PAUSED` (`board-vocabulary.mjs`, 0021) | host-disk low-watermark transition `"paused"` (`host-disk.mjs` / `passes.mjs`) |
| `archived` | a project's lifecycle status | `PROJECT_STATUS.ARCHIVED` (`board-vocabulary.mjs`, 0021) | web activity-feed display kind `"archived"` for `task_archived` |
| `path` | an evidence anchor kind | `EVIDENCE_KIND.PATH` (`EVIDENCE_KINDS` member) | a file-path field name or CLI argument |
| `path` | a field name / CLI name | the field or CLI surface's own source (e.g. `constants.mjs` for an option) | `EVIDENCE_KIND.PATH` |
| `command` | an evidence anchor kind | `EVIDENCE_KIND.COMMAND` (`EVIDENCE_KINDS` member) | a CLI command name |
| `command` | a CLI name | the CLI surface's own source (`constants.mjs`, the CLI contract) | `EVIDENCE_KIND.COMMAND` |

A word not in this list can still be a shared meaning — read the ownership map first. A word
in two rows above is never one constant: each row's meaning is its own source.

### The loop vocabularies — the outside-gate guard (TP-0540)

`QUEUE_STATUS`, `LEDGER_STATUS`, `QUEUE_KIND`, `CONTROL_MODE`, `POOL_VERDICT` and
`SUPERVISOR_VERDICT` (all `src/foundation/loop-state.mjs`) are **foundation-only**: the
business-strings checker deliberately does not make their internals candidates, so its baseline
cannot see a call site that re-spells `processing` or `handoff`. The outside-the-gate guard is
`test/verify/loop-vocabulary-literals.test.mjs`: it derives the members from `loop-state.mjs`,
scans the JS source of `src/`, `web/src/` and `scripts/install/`, and fails on any literal that
is not its allow-list. That allow-list is the do-not-bind register for these spellings — bind
the loop meaning to its constant, keep the local meaning spelled.

| Spelling | Loop meaning — bind to | Local meaning kept — meaning at this site |
|---|---|---|
| `interrupted` | queue row `QUEUE_STATUS.INTERRUPTED` / ledger row `LEDGER_STATUS.INTERRUPTED` | `TURN_OUTCOME.INTERRUPTED` (`board-vocabulary.mjs`); the card-turn outcome `ok`/`failed`/`interrupted` (the `card_turn` log) |
| `stale` | ledger row `LEDGER_STATUS.STALE` | worker-record phase after a failed resume; patrol alert type; dropped-ref reason; TaskPanel guard state; waiting-queue wait-age band (`web/src/lib/waiting-queue.js`) |
| `running` | ledger row `LEDGER_STATUS.RUNNING`; pool `POOL_VERDICT.RUNNING`; supervisor `SUPERVISOR_VERDICT.RUNNING` | worker/session record phase; board `running` / `presence.running`; continue-lock acquisition reason |
| `done` | queue row `QUEUE_STATUS.DONE` | card status `STATUS_DONE`; CLI flag / message word; watch outcome; browser mirror |
| `starting` | pool `POOL_VERDICT.STARTING` | subscriber connection state; TaskPanel guard state; continue-lock reason |
| `absent` | supervisor `SUPERVISOR_VERDICT.ABSENT` | lane landing state; close-out card state; peer-liveness evidence; role-record state; cron unit presence; the config file's presence state |
| `question` | queue kind `QUEUE_KIND.QUESTION` | `COMMENT_KIND.QUESTION`; waiting-reason kind; CLI flag / wire field name |
| `pending` | queue row `QUEUE_STATUS.PENDING` | `INTAKE_STATUS.PENDING`; acceptance report row status |
| `busy` | supervisor `SUPERVISOR_VERDICT.BUSY` | the cards-queue (`queue.mjs`) and loop-store (`loop-store.mjs`) file locks' fallback busy reason |
| `partial` | supervisor `SUPERVISOR_VERDICT.PARTIAL` | `ACCEPTANCE_STATUS.PARTIAL` |
| `external` | control mode `CONTROL_MODE.EXTERNAL` | the `BLOCKED_REASON.EXTERNAL` declaration |
| `completed` | ledger row `LEDGER_STATUS.COMPLETED`; delivery record `DELIVERY_OUTCOME.COMPLETED` | `TURN_OUTCOME.COMPLETED` (`board-vocabulary.mjs`); ACP `tool_call` / `tool_call_update` wire status (`antigravity.mjs`); delivery sites bind `DELIVERY_OUTCOME.COMPLETED` (TP-0637) |
| `failed` | queue row `QUEUE_STATUS.FAILED` / ledger row `LEDGER_STATUS.FAILED`; delivery record `DELIVERY_OUTCOME.FAILED` | `TURN_OUTCOME.FAILED` (`board-vocabulary.mjs`); ACP `tool_call_update` wire status (`antigravity.mjs`) and Codex turn protocol status (`codex.mjs`); the card-turn outcome, the CLI flag and the board/browser mirrors have their own rows (delivery sites bind `DELIVERY_OUTCOME.FAILED`, TP-0637) |
| `handoff`, `processing`, `dispatched`, `spawned`, `gone`, `unresponsive`, `wedged`, `configured-idle`, `internal` | their one loop constant | none in the tree; a new local meaning needs a recorded allow-list row |

`LIVE_STATUSES` keeps `reattaching` as a plain literal: it is a legacy live-status a stale
`subagents.state.json` row may carry, with no writer in this tree. It is **not** a
`LEDGER_STATUS` member — adding one would invite new writers — while `spawned` and `running`
derive from the frozen members.

The guard compares spelling and cannot tell two meanings apart, so an allow-list row is a
recorded decision, not a hole to widen casually.

## Language-necessary exemptions — four categories, five positions

A string can be spelled somewhere without being a second source of the value. These are the
only exemptions; the checker applies them, and neither a directory glob nor a self-declared
"mirror" can add more.

### 1. Import specifiers and object property keys

Both are syntax, not values.

- an **import specifier** is a location: `import { STATUS } from "./enums.mjs"`. A module path
  is never a business value, and the checker skips it;
- an **object property key** names a field: `{ "blocked": 1 }`. It is skipped when it sits in
  property position (after `{`, `,` or `[` and before `:`). A ternary's arms are values and are
  counted: `cond ? "blocked" : "todo"` is two literal spellings, not two keys.

### 2. SQL text

SQL is a separate language. Enum literals in a `CHECK (status IN ('blocked', …))` clause are
SQL's own spelling — a statement cannot reference a JS constant — and `.sql` migration files are
never read by the checker. A SQL statement embedded in a JS string that needed a business word
would be its own spelling for the same reason; none of this tree's statements spell one today.

### 3. Test descriptions

`test/` is outside the scan surface. A test that says `"blocked"` is describing the behaviour
it asserts, not declaring a second source; the same is true of an example in a document.

### 4. User-visible copy

Translation is not a source. In the two named copy files — `web/src/i18n/catalogue.mjs` and
`web/src/i18n/extra.mjs` — an object *value* is the words shown to a reader and is exempt. A
**code literal** in the same file is still counted: `const kind = "epic"` is a second source,
while `"kind.epic": "epic"` is the label's own text. Vue templates and styles are not read for
the same reason: a template renders copy, and a CSS selector cannot reference a JS constant.

## The named browser mirror

TS-12 records one copy of the closed vocabularies on the browser side:
**`web/src/lib/board-enums.js`**. `web/` cannot import `src/`, so this file re-declares the
domain enumerations, and `test/web/enums.drift.test.mjs` holds the two sides in lockstep. Since
TP-0524 the copy covers **every closed vocabulary the browser reads**, not only statuses,
priorities and acceptance modes: card and comment kinds, blocked reasons, session statuses,
relation types, acceptance and intake statuses, activity events, the reserved actor kind
(`HUMAN_KIND`), the error codes the browser compares and the evolution evaluation word.

It is a single named entry in the checker (`NAMED_MIRRORS`), scoped to the values that the
mirrored modules own — not a blanket file exemption. `mirrors` names those modules: the domain
enumerations, the foundation vocabularies whose wire literals the enumerations derive from, the
error table and the evolution definition. Any other copy of a domain value in `web/src/` is a
duplicate. A second mirror, or widening this one beyond the sites it mirrors, is a design
decision (TS-12), not an edit to the checker.

## When constantising is over-abstraction

The rule has a forcing function, and it is **a second module needs the value**. When it is
absent, hoisting is the over-abstraction the project's principles warn against — an abstraction
with nothing to name as broken if it is deleted.

Do **not**:

- extract a literal used once, in one module, whose meaning is local to that function — a
  parameter name, a field path in one query, a message only that failure writes;
- gather unrelated strings that happen to be equal. `"high"` as a priority and `"high"` in a
  size vocabulary are not one constant; one value, one meaning;
- create a wrapper module for a source that already exists. Import from the owning module;
- hoist user-visible copy, a test description or a SQL clause to "share" it — those are the
  language-necessary positions above, and sharing them couples unrelated languages;
- raise the baseline to silence a genuine second source. Import the constant.

Do **not** go the other way either: a constant is not an excuse to re-export a value through a
convenience module. The source stays the module that declares it.

## When the gate fails

The message names the file, the value and the count. Either:

- **import the constant** from the module the value's source names (the normal fix — it also
  makes the intent readable), or
- if the new copy is genuinely a new source, make it a **recorded decision**: add the declaration
  to the owning module (so there is still one source) rather than duplicating the literal; only a
  value with no owning module belongs in `constants.mjs`;
- if a count has to rise without either, `--update --allow-increase`, and say why in the review.
  A baseline rise is a visible, reviewable diff; it is never silent.

## Appendix — the per-pair register

Every pair in `test/fixtures/business-strings.baseline.json` has a row here, one per
(value, file, meaning) — a file that carries two meanings of one word has two rows. This is the
per-pair decision the sweep cards work from, and the reason a baseline raise can no longer land
unclassified.

- **bind** — a genuine second spelling. The row names the constant the call site imports; the
  sweep card performs the rebinding (this page only records it). The constant is chosen by the
  meaning at that site — the do-not-bind list above is what keeps `external` on the orchestrator
  from binding `BLOCKED_REASON.EXTERNAL` when it means `CONTROL_MODE.EXTERNAL`.
- **exempt** — the literal is one of the language-necessary positions above, or a local
  vocabulary owned by the module that spells it (an SLA confidence, a worker phase, a theme
  mode, a filter slot). Hoisting it would be the over-abstraction the section above forbids.
- **bound in this card** — a configuration key whose duplicate spelling TP-0531 removed: the
  reader now imports the name from `src/foundation/constants.mjs`, so the pair is gone from
  the baseline and stays gone (any re-spelling is a pair above baseline 0).

The web rows record the 22 browser pairs TP-0524 decided and this card writes down: they are
the same-spelling-different-meaning web vocabularies and field positions, never a second source
of a domain value.

<!-- register:start -->
| value | file | meaning at this site | decision |
|---|---|---|---|
| `E2` | `src/core/domain/workflow.mjs` | the loop-hold E-code (`e_code`, `loop_hold_e_code`) — the E2 awaiting-reason category | bind `AWAITING_REASON.E2` |
| `active` | `src/cli/argv.mjs` | the boolean `--active` CLI flag name | exempt — CLI flag name — non-terminal task filter, not `PROJECT_STATUS.ACTIVE` |
| `active` | `src/cli/commands/issue.mjs` | the `--active` flag definition and key on `issue list` | exempt — CLI flag name — non-terminal task filter, not `PROJECT_STATUS.ACTIVE` |
| `active` | `src/server/routes/tasks.mjs` | the `?active=` query parameter name on `GET /api/v1/tasks` | exempt — field position — query parameter for non-terminal tasks, not `PROJECT_STATUS.ACTIVE` |
| `archived` | `web/src/lib/activity-feed.js` | the feed row's `kind` for `task_archived` events | exempt — web feed-kind vocabulary — task-archive display kind, not `PROJECT_STATUS.ARCHIVED` |
| `archived` | `web/src/lib/activity.js` | the activity kind label for `task_archived` events | exempt — web feed-kind vocabulary — task-archive display kind, not `PROJECT_STATUS.ARCHIVED` |
| `paused` | `src/foundation/host-disk.mjs` | the host-disk low-watermark transition word (`"paused"` / `"resumed"` / `"none"`) | exempt — host-disk transition vocabulary — not `PROJECT_STATUS.PAUSED` |
| `paused` | `src/orchestrator/passes.mjs` | the host-disk low-watermark transition check (`diskGate.transition === "paused"`) | exempt — host-disk transition vocabulary — not `PROJECT_STATUS.PAUSED` |
| `MEERKAT_TASKPANEL_CONFIG_DIR` | `src/foundation/agent-paths.mjs` | the machine-local config root key | bound in this card: `CONFIG_DIR_ENV` imported from `constants.mjs` |
| `MEERKAT_TASKPANEL_STATE_DIR` | `src/foundation/state-dir.mjs` | the loop state directory key | bound in this card: `STATE_DIR_ENV` imported from `constants.mjs` |
| `TASKCTL_ACTOR_KIND` | `src/foundation/env-config.mjs` | the identity key named in the `CONFIG_FILE_INVALID` refusal | bind `ACTOR_KIND_ENV` |
| `TASKCTL_ACTOR_KIND` | `src/foundation/transport/actor.mjs` | the env key in `ACTOR_ENV_KEYS.kind` | bind `ACTOR_KIND_ENV` |
| `TASKCTL_AGENT` | `src/foundation/transport/actor.mjs` | the env key in `ACTOR_ENV_KEYS.agent` | bind `AGENT_ENV` |
| `TASKCTL_HUMAN` | `src/foundation/transport/actor.mjs` | the env key in `ACTOR_ENV_KEYS.human` | bind `HUMAN_ENV` |
| `TASKCTL_SESSION_ID` | `src/foundation/env-config.mjs` | the identity key named in the `CONFIG_FILE_INVALID` refusal | bind `SESSION_ID_ENV` |
| `TASKCTL_SESSION_ID` | `src/foundation/transport/actor.mjs` | the env key in `ACTOR_ENV_KEYS.session` | bind `SESSION_ID_ENV` |
| `TASKD_ALLOW_CIDRS` | `src/foundation/env-config.mjs` | a case in the key-value parser | bind `ALLOW_CIDRS_ENV` |
| `TASKD_ALLOW_CIDRS` | `src/server/auth.mjs` | the key named in the 403 refusal's fix hint | bind `ALLOW_CIDRS_ENV` |
| `TASKD_ALLOW_LIST_ENABLED` | `src/foundation/env-config.mjs` | a case in the key-value parser | bind `ALLOW_LIST_ENABLED_ENV` |
| `TASKD_ALLOW_LIST_ENABLED` | `src/server/access-config.mjs` | the allow-list master switch key | bound in this card: `ALLOW_LIST_ENABLED_ENV` imported from `constants.mjs` |
| `assignee` | `src/cli/commands/issue.mjs` | error `field` details, the table column label, and the `--assignee` flag/key | exempt — field / CLI / UI position — a name for the column, never the dictionary role |
| `assignee` | `src/core/commands/dictionary.mjs` | the dictionary role compared and listed by `dictionaryKind` | bind `DICTIONARY_KIND.ASSIGNEE` |
| `assignee` | `src/core/commands/tasks-input.mjs` | arguments to the `both` / `wireOnly` field-name helpers | exempt — field position — the patch-field name |
| `assignee` | `src/core/commands/tasks.mjs` | the dictionary role passed to `resolveAssignment`, `getById`, `list` | bind `DICTIONARY_KIND.ASSIGNEE` |
| `assignee` | `src/core/commands/tasks.mjs` | the updatable-field allowlist in the refusal detail | exempt — field position — a DTO/patch key |
| `assignee` | `src/core/storage/md/export.mjs` | the frontmatter key in `CARD_KEY_ORDER` | exempt — field position — the md file's own field name |
| `assignee` | `src/core/storage/md/export.mjs` | the dictionary role passed to `labelOf` | bind `DICTIONARY_KIND.ASSIGNEE` |
| `assignee` | `src/core/storage/repositories/dictionary.mjs` | the allowed kind list of a dictionary row | bind `DICTIONARY_KIND.ASSIGNEE` |
| `assignee` | `src/foundation/scheduling.mjs` | an object field probed with `Object.hasOwn` | exempt — field position — the DTO property |
| `assignee` | `src/server/routes/tasks.mjs` | HTTP query parameter names and the accepted-fields list | exempt — field position — the query surface, not the dictionary role |
| `assignee` | `web/src/components/board/ActivityView.vue` | the activity filter slot name | exempt — web filter-slot vocabulary |
| `assignee` | `web/src/components/detail/DetailDrawer.vue` | the commit-field name and data attribute | exempt — field position |
| `assignee` | `web/src/lib/activity-feed.js` | the feed row's `kind` and its `field` copy keys | exempt — web feed-kind vocabulary — a display grouping, not `DICTIONARY_KIND` |
| `attachment` | `src/cli/commands/index.mjs` | the CLI command-group name | exempt — CLI name, not the row kind (the CLI surface's own source) |
| `attachment` | `src/core/commands/attachments.mjs` | the attachment row's kind | bind `ATTACHMENT_KIND.ATTACHMENT` |
| `attachment` | `src/core/storage/repositories/attachments.mjs` | the default kind and the allowed-kind list | bind `ATTACHMENT_KIND.ATTACHMENT` |
| `attachment` | `src/server/routes/attachments.mjs` | the filename fallback when an upload names none | exempt — local word — a stand-in file name, not the attachment kind |
| `attachment` | `web/src/lib/activity-feed.js` | the feed row's `kind` | exempt — web feed-kind vocabulary |
| `auto` | `src/cli/commands/issue.mjs` | the table fallback for `acceptance_mode` | bind `ACCEPTANCE_MODE.AUTO` |
| `auto` | `src/core/commands/tasks.mjs` | acceptance-mode transitions (`off` → `auto`/`human`, leaving `auto`) | bind `ACCEPTANCE_MODE.AUTO` |
| `auto` | `src/core/domain/task.mjs` | the create resolver's default acceptance mode | bind `ACCEPTANCE_MODE.AUTO` |
| `auto` | `src/core/domain/workflow.mjs` | the unreadable-card fallback and the auto/human branch | bind `ACCEPTANCE_MODE.AUTO` |
| `auto` | `src/core/storage/md/export.mjs` | the acceptance mode that stays absent from the frontmatter | bind `ACCEPTANCE_MODE.AUTO` |
| `auto` | `src/core/storage/repositories/tasks.mjs` | the allowed acceptance-mode values | bind `ACCEPTANCE_MODE.AUTO` |
| `auto` | `src/foundation/scheduling.mjs` | acceptance-mode normalisation and default | bind `ACCEPTANCE_MODE.AUTO` |
| `auto` | `src/foundation/wire.mjs` | the wire fallback for `acceptance_mode` | bind `ACCEPTANCE_MODE.AUTO` |
| `auto` | `src/orchestrator/options.mjs` | the `--resident` default and its `auto`/`no` validation | exempt — the loop's resident-lifecycle vocabulary — `auto` is not a card acceptance mode |
| `auto` | `src/orchestrator/session.mjs` | the `--resident=no` check | exempt — the same resident-lifecycle vocabulary |
| `auto` | `web/src/components/shell/SidebarFooter.vue` | a theme mode | exempt — theme vocabulary (`light`/`dark`/`auto`) |
| `auto` | `web/src/stores/prefs.js` | the theme mode declaration and its doc | exempt — theme vocabulary — declared in its owning store |
| `awaiting` | `src/orchestrator/console.mjs` | the console attention item's `kind` | exempt — presentation kind — the console's own item vocabulary |
| `awaiting` | `src/orchestrator/doctor.mjs` | a table row label | exempt — presentation label — the report row's own text |
| `blocked` | `src/foundation/sla-patrol.mjs` | the SLA `openPredicate` label | exempt — SLA predicate label — the card's condition is already `STATUS_BLOCKED` |
| `blocked` | `src/orchestrator/doctor.mjs` | a worker record's status | exempt — worker-phase vocabulary — not a card status |
| `blocked` | `src/orchestrator/session.mjs` | a worker-session restore plan mode | exempt — restore-plan mode (`fresh`/`resume`/`replay`/`blocked`) |
| `blocked` | `src/orchestrator/worker-session.mjs` | the restore plan's `blocked` result | exempt — the same restore-plan mode vocabulary |
| `blocked` | `web/src/lib/waiting-queue.js` | a waiting-reason kind | exempt — web waiting-kind vocabulary — not `STATUS.BLOCKED` |
| `blocks` | `src/cli/commands/relation.mjs` | the relation type (`type`, edge comparison, error detail) | bind `RELATION_TYPE.BLOCKS` |
| `blocks` | `src/core/commands/relations.mjs` | the relation type (`type`, edge comparison, error detail) | bind `RELATION_TYPE.BLOCKS` |
| `blocks` | `src/core/domain/relation.mjs` | the relation type (`type`, edge comparison, error detail) | bind `RELATION_TYPE.BLOCKS` |
| `change` | `src/cli/commands/comment.mjs` | the `change` comment kind (list, comparison, or written comment) | bind `COMMENT_KIND.CHANGE` |
| `change` | `src/core/commands/tasks.mjs` | the `change` comment kind (list, comparison, or written comment) | bind `COMMENT_KIND.CHANGE` |
| `change` | `src/core/domain/comment.mjs` | the `change` comment kind (list, comparison, or written comment) | bind `COMMENT_KIND.CHANGE` |
| `change` | `src/foundation/sla-patrol.mjs` | the `change` comment kind (list, comparison, or written comment) | bind `COMMENT_KIND.CHANGE` |
| `change` | `src/orchestrator/runners.mjs` | the `change` comment kind (list, comparison, or written comment) | bind `COMMENT_KIND.CHANGE` |
| `clarify` | `src/foundation/sla-patrol.mjs` | the blocked reason that makes a card releasable by a trail answer | bind `BLOCKED_REASON.CLARIFY` |
| `closed` | `src/cli/commands/session.mjs` | the session status written by `session close` | bind `SESSION_STATUS.CLOSED` |
| `closed` | `src/cli/hub/stream.mjs` | the hub subscription's end state | exempt — hub stream state — its own two-word vocabulary |
| `closed` | `src/core/commands/agent-sessions.mjs` | the default close status | bind `SESSION_STATUS.CLOSED` |
| `closed` | `src/core/storage/repositories/agent-sessions.mjs` | the allowed session statuses and the close defaults | bind `SESSION_STATUS.CLOSED` |
| `closed` | `src/orchestrator/session.mjs` | the board-session close status | bind `SESSION_STATUS.CLOSED` |
| `closed` | `web/src/components/detail/DetailDrawer.vue` | the drawer's open state | exempt — web UI-state vocabulary |
| `closed` | `web/src/components/review/AccessPanel.vue` | the panel's state | exempt — web UI-state vocabulary |
| `closed` | `web/src/services/events.js` | the EventSource connection status | exempt — web stream-status vocabulary |
| `closed` | `web/src/stores/board.js` | the connection and drawer states | exempt — web UI-state vocabulary |
| `command` | `src/cli/commands/report.mjs` | the CLI evidence anchor (`kind: "command"`) | bind `EVIDENCE_KIND.COMMAND` |
| `command` | `src/cli/commands/report.mjs` | the `--command` evidence flag | exempt — CLI name — the flag's own key |
| `command` | `src/core/commands/logging.mjs` | a log event name | exempt — log-event vocabulary, not an evidence anchor |
| `command` | `src/core/domain/evolution.mjs` | the evidence anchor kind a criterion must cite | bind `EVIDENCE_KIND.COMMAND` |
| `command` | `src/core/domain/report.mjs` | the evidence anchor kind | bind `EVIDENCE_KIND.COMMAND` |
| `command` | `src/core/storage/md/sections.mjs` | the evidence anchor kind parsed and rendered | bind `EVIDENCE_KIND.COMMAND` |
| `commit` | `src/cli/commands/report.mjs` | the CLI evidence anchor | bind `EVIDENCE_KIND.COMMIT` |
| `commit` | `src/cli/commands/report.mjs` | the `--commit` evidence flag | exempt — CLI name — the flag's own key |
| `commit` | `src/core/commands/acceptance.mjs` | the evidence anchor kind the delivery gate requires | bind `EVIDENCE_KIND.COMMIT` |
| `commit` | `src/core/domain/report.mjs` | the evidence anchor kind | bind `EVIDENCE_KIND.COMMIT` |
| `commit` | `src/core/storage/md/sections.mjs` | the evidence anchor kind parsed and rendered | bind `EVIDENCE_KIND.COMMIT` |
| `confirm` | `src/cli/commands/comment.mjs` | the `confirm` comment kind | bind `COMMENT_KIND.CONFIRM` |
| `confirm` | `src/core/commands/tasks.mjs` | the `confirm` comment kind | bind `COMMENT_KIND.CONFIRM` |
| `confirm` | `src/core/domain/comment.mjs` | the `confirm` comment kind | bind `COMMENT_KIND.CONFIRM` |
| `confirm` | `src/foundation/sla-patrol.mjs` | the `confirm` comment kind | bind `COMMENT_KIND.CONFIRM` |
| `confirm_request` | `src/cli/commands/comment.mjs` | the `confirm_request` comment kind | bind `COMMENT_KIND.CONFIRM_REQUEST` |
| `confirm_request` | `src/core/commands/tasks.mjs` | the `confirm_request` comment kind | bind `COMMENT_KIND.CONFIRM_REQUEST` |
| `confirm_request` | `src/foundation/sla-patrol.mjs` | `CONFIRM_REQUEST_KIND`'s declaration | bind `COMMENT_KIND.CONFIRM_REQUEST` (replace the local constant's RHS) |
| `consumed` | `src/core/commands/intake.mjs` | the intake lifecycle's consumed state | bind `INTAKE_STATUS.CONSUMED` |
| `coverage` | `src/cli/commands/report.mjs` | the CLI evidence anchor | bind `EVIDENCE_KIND.COVERAGE` |
| `coverage` | `src/cli/commands/report.mjs` | the `--coverage` evidence flag | exempt — CLI name — the flag's own key |
| `coverage` | `src/core/domain/report.mjs` | the evidence anchor kind | bind `EVIDENCE_KIND.COVERAGE` |
| `coverage` | `src/core/storage/md/sections.mjs` | the evidence anchor kind parsed and rendered | bind `EVIDENCE_KIND.COVERAGE` |
| `coverage` | `src/foundation/worktree-guard.mjs` | the coverage output directory in the exempt-path prefix list | exempt — a directory name — a path segment, not an evidence anchor |
| `decision` | `src/cli/commands/comment.mjs` | the `decision` comment kind | bind `COMMENT_KIND.DECISION` |
| `decision` | `src/core/domain/comment.mjs` | part of `DECISION_KINDS` | bind `COMMENT_KIND.DECISION` |
| `decision` | `src/core/domain/workflow.mjs` | the blocked reason a loop hold parks under | bind `BLOCKED_REASON.DECISION` |
| `decision` | `src/foundation/sla-patrol.mjs` | part of `LEADER_COMMENT_KINDS` | bind `COMMENT_KIND.DECISION` |
| `decision` | `src/foundation/sla-patrol.mjs` | the blocked reason releasable by a trail answer | bind `BLOCKED_REASON.DECISION` |
| `decision` | `src/orchestrator/console.mjs` | the blocked reason a held card carries | bind `BLOCKED_REASON.DECISION` |
| `decision` | `src/orchestrator/runners.mjs` | the blocked reason a hold falls back to | bind `BLOCKED_REASON.DECISION` |
| `decision` | `src/orchestrator/session.mjs` | the reason a session hold parks under | bind `BLOCKED_REASON.DECISION` |
| `defect` | `src/cli/commands/comment.mjs` | the `defect` comment kind | bind `COMMENT_KIND.DEFECT` |
| `defect` | `src/foundation/sla-patrol.mjs` | the `defect` trail entry's kind | bind `COMMENT_KIND.DEFECT` |
| `dependency` | `src/foundation/sla-patrol.mjs` | the visibility-only blocked reason and its releasability branch | bind `BLOCKED_REASON.DEPENDENCY` |
| `discuss` | `src/cli/commands/comment.mjs` | the `discuss` comment kind | bind `COMMENT_KIND.DISCUSS` |
| `done` | `src/cli/commands/export.mjs` | the watch's completion reason in the brief | exempt — watch/brief reason word — the command's own vocabulary |
| `done` | `src/cli/hub/server.mjs` | a hub stream stop reason | exempt — hub stop-reason vocabulary |
| `done` | `src/cli/watch-core.mjs` | the watch event's own name | exempt — watch event vocabulary — declared in its owning module |
| `done` | `src/foundation/cycle-status.mjs` | a queue row's terminal status | bind `QUEUE_STATUS.DONE` |
| `done` | `src/orchestrator/doctor.mjs` | a queue row's status | bind `QUEUE_STATUS.DONE` |
| `done` | `src/orchestrator/queue.mjs` | the queue row's terminal status (the set is queue rows, despite its name) | bind `QUEUE_STATUS.DONE` — a queue row, not a card status |
| `done` | `src/orchestrator/session.mjs` | the queue row's terminal status | bind `QUEUE_STATUS.DONE` — a queue row, not a card status |
| `epic` | `src/cli/commands/report.mjs` | the `epic` card kind (comparison, list, or wire role) | bind `TASK_KIND.EPIC` |
| `epic` | `src/core/commands/rollup.mjs` | the `epic` card kind (comparison, list, or wire role) | bind `TASK_KIND.EPIC` |
| `epic` | `src/core/domain/claim.mjs` | the `epic` card kind (comparison, list, or wire role) | bind `TASK_KIND.EPIC` |
| `epic` | `src/core/domain/workflow.mjs` | the `epic` card kind (comparison, list, or wire role) | bind `TASK_KIND.EPIC` |
| `epic` | `src/foundation/wire.mjs` | the `epic` card kind (comparison, list, or wire role) | bind `TASK_KIND.EPIC` |
| `evolution` | `src/cli/commands/issue.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/cli/commands/report.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/core/commands/rollup.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/core/domain/claim.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/core/domain/task.mjs` | the updatable-field list, an error `field` detail and the `evolution_json` column map | exempt — field positions — patch keys and a column name |
| `evolution` | `src/core/domain/workflow.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/core/storage/md/export.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/core/storage/repositories/tasks.mjs` | a column name in `TASK_COLUMNS` and the `kind IN ('epic','evolution')` SQL clause | exempt — field position + SQL text — a column list and a statement's own spelling |
| `evolution` | `src/foundation/sla-patrol.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/foundation/wire.mjs` | part of `SUMMARY_OMITS` | exempt — field position — the summary's omitted field name |
| `evolution` | `src/foundation/wire.mjs` | the card-kind comparisons and the wire `role` | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/orchestrator/console.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `evolution` | `src/orchestrator/doctor.mjs` | the `evolution` card kind | bind `TASK_KIND.EVOLUTION` |
| `external` | `src/foundation/sla-patrol.mjs` | part of the visibility-only blocked-reason set | bind `BLOCKED_REASON.EXTERNAL` |
| `external` | `src/orchestrator/console.mjs` | the blocked reason of an operator-owned card | bind `BLOCKED_REASON.EXTERNAL` |
| `external` | `src/orchestrator/options.mjs` | the `--control` mode | bind `CONTROL_MODE.EXTERNAL` — never BLOCKED_REASON.EXTERNAL |
| `external` | `src/orchestrator/session.mjs` | the loop's control mode | bind `CONTROL_MODE.EXTERNAL` — never BLOCKED_REASON.EXTERNAL |
| `failed` | `src/cli/argv.mjs` | a boolean flag name in the global flag list | exempt — CLI flag name |
| `failed` | `src/cli/commands/session.mjs` | the `--failed` flag definition | exempt — CLI flag name |
| `failed` | `src/cli/commands/session.mjs` | the session status chosen by `--failed` | bind `SESSION_STATUS.FAILED` |
| `failed` | `src/core/commands/agent-sessions.mjs` | the status a reaped session is closed with | bind `SESSION_STATUS.FAILED` |
| `failed` | `src/core/commands/intake.mjs` | the intake lifecycle's failed state | bind `INTAKE_STATUS.FAILED` |
| `failed` | `src/core/storage/repositories/agent-sessions.mjs` | part of the allowed session statuses | bind `SESSION_STATUS.FAILED` |
| `failed` | `src/foundation/cycle-status.mjs` | a queue row's failure status | bind `QUEUE_STATUS.FAILED` |
| `failed` | `src/orchestrator/actor-kinds/antigravity.mjs` | the ACP `tool_call_update` wire status | exempt — external runtime vocabulary — ACP's own wire word |
| `failed` | `src/orchestrator/actor-kinds/codex.mjs` | the Codex protocol's turn/command status | exempt — external runtime vocabulary — Codex's own wire word |
| `failed` | `src/orchestrator/deliveries.mjs` | the 待交付 record's outcome word in its declaration | bound in this card: `DELIVERY_OUTCOME.FAILED` declared in `loop-state.mjs` (TP-0637) |
| `failed` | `src/orchestrator/queue.mjs` | a queue row's terminal failure | bind `QUEUE_STATUS.FAILED` |
| `failed` | `src/orchestrator/session.mjs` | queue rows (terminal set, `completeCards`) | bind `QUEUE_STATUS.FAILED` — a queue row |
| `failed` | `src/orchestrator/session.mjs` | the board session's close status | bind `SESSION_STATUS.FAILED` |
| `failed` | `src/orchestrator/session.mjs` | a turn / skill_opener outcome | exempt — local execution result — not a queue, session, ledger or intake status |
| `failed` | `src/server/index.mjs` | the status the session reaper records in its log line | bind `SESSION_STATUS.FAILED` |
| `high` | `src/foundation/sla-patrol.mjs` | the SLA origin's confidence | exempt — SLA confidence vocabulary (`high`/`low`) — not `PRIORITY.HIGH` |
| `human` | `src/cli/commands/events.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/cli/commands/export.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/cli/commands/issue.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/cli/index.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/core/commands/acceptance.mjs` | the card's acceptance mode | bind `ACCEPTANCE_MODE.HUMAN` |
| `human` | `src/core/commands/acceptance.mjs` | the acting actor's kind | bind `HUMAN_KIND` |
| `human` | `src/core/commands/intake.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/core/commands/projects.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/core/commands/tasks.mjs` | the reporter kind / actor kind | bind `HUMAN_KIND` |
| `human` | `src/core/commands/tasks.mjs` | the acceptance mode a transition targets | bind `ACCEPTANCE_MODE.HUMAN` |
| `human` | `src/core/domain/awaiting.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/core/domain/comment.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/core/domain/task.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/core/domain/workflow.mjs` | the acceptance-mode branch | bind `ACCEPTANCE_MODE.HUMAN` |
| `human` | `src/core/domain/workflow.mjs` | the assignee-kind check | bind `HUMAN_KIND` |
| `human` | `src/core/storage/md/export.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/core/storage/repositories/tasks.mjs` | the `assignee_kind` filter | bind `HUMAN_KIND` |
| `human` | `src/core/storage/repositories/tasks.mjs` | the allowed acceptance-mode values | bind `ACCEPTANCE_MODE.HUMAN` |
| `human` | `src/foundation/agent-paths.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/foundation/question-settle.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/foundation/scheduling.mjs` | the assignee/actor kind | bind `HUMAN_KIND` |
| `human` | `src/foundation/scheduling.mjs` | the allowed acceptance modes | bind `ACCEPTANCE_MODE.HUMAN` |
| `human` | `src/foundation/sla-patrol.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/foundation/stall-watch.mjs` | the card's acceptance mode | bind `ACCEPTANCE_MODE.HUMAN` |
| `human` | `src/orchestrator/console.mjs` | the card's acceptance mode | bind `ACCEPTANCE_MODE.HUMAN` |
| `human` | `src/orchestrator/options.mjs` | the `--opened-by human / supervisor` origin | exempt — loop-origin vocabulary — two words naming who opened the loop |
| `human` | `src/orchestrator/runners.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `human` | `src/server/routes/tasks.mjs` | the reserved actor kind (a writer, an assignee kind, or an author test) | bind `HUMAN_KIND` |
| `in_progress` | `src/foundation/sla-patrol.mjs` | the SLA row's `openPredicate` / evidence label | exempt — SLA predicate label — the condition is already `STATUS_IN_PROGRESS` |
| `inline` | `src/core/storage/repositories/attachments.mjs` | the attachment row kind | bind `ATTACHMENT_KIND.INLINE` |
| `inline` | `src/foundation/roles.mjs` | the skill load mode | exempt — skill-load-mode vocabulary (`opener`/`inline`/`none`) — not an attachment kind |
| `inline` | `src/orchestrator/runners.mjs` | the skill load mode | exempt — the same skill-load-mode vocabulary |
| `inline` | `src/orchestrator/session.mjs` | the skill load mode | exempt — the same skill-load-mode vocabulary |
| `label_gc` | `src/server/index.mjs` | the `label_gc` log event name | exempt — log-event vocabulary — the comment there names it: same word, another vocabulary than the `label_gc` activity row |
| `low` | `src/foundation/sla-patrol.mjs` | the SLA origin's confidence | exempt — SLA confidence vocabulary — not `PRIORITY.LOW` |
| `medium` | `web/src/components/create/CreateTaskModal.vue` | an example card-complexity key | exempt — local example vocabulary (`simple`/`medium`/`complex`) — not `PRIORITY.MEDIUM` |
| `meerkat-cli` | `src/foundation/agent-paths.mjs` | the board skill's directory name | bind `SKILL_NAME` |
| `met` | `src/core/commands/rollup.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.MET` |
| `met` | `src/core/domain/acceptance.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.MET` |
| `met` | `src/core/domain/evolution.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.MET` |
| `met` | `src/core/domain/report.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.MET` |
| `met` | `src/foundation/evolution-facts.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.MET` |
| `not_applicable` | `src/cli/commands/report.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_APPLICABLE` |
| `not_applicable` | `src/core/commands/rollup.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_APPLICABLE` |
| `not_applicable` | `src/core/domain/acceptance.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_APPLICABLE` |
| `not_applicable` | `src/core/domain/evolution.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_APPLICABLE` |
| `not_applicable` | `src/core/domain/report.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_APPLICABLE` |
| `not_met` | `src/cli/commands/report.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_MET` |
| `not_met` | `src/core/domain/acceptance.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_MET` |
| `not_met` | `src/core/domain/report.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_MET` |
| `not_met` | `src/core/storage/md/sections.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_MET` |
| `not_met` | `src/foundation/evolution-facts.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.NOT_MET` |
| `note` | `src/cli/commands/comment.mjs` | the `note` comment kind | bind `COMMENT_KIND.NOTE` |
| `note` | `src/core/commands/rollup.mjs` | the `note` comment kind | bind `COMMENT_KIND.NOTE` |
| `note` | `src/core/domain/comment.mjs` | the `note` comment kind | bind `COMMENT_KIND.NOTE` |
| `note` | `src/orchestrator/holds.mjs` | the `note` comment kind | bind `COMMENT_KIND.NOTE` |
| `note` | `src/orchestrator/runners.mjs` | the `note` comment kind | bind `COMMENT_KIND.NOTE` |
| `note` | `src/orchestrator/session.mjs` | the `note` comment kind | bind `COMMENT_KIND.NOTE` |
| `note` | `src/orchestrator/stall-notify.mjs` | the `note` comment kind | bind `COMMENT_KIND.NOTE` |
| `note` | `src/orchestrator/worker-session.mjs` | a worker transcript turn's kind | exempt — transcript turn-kind vocabulary, not a comment kind |
| `off` | `src/cli/index.mjs` | the log level that silences the CLI | exempt — log-level vocabulary — not a card acceptance mode |
| `off` | `src/core/commands/acceptance.mjs` | the `off` acceptance mode | bind `ACCEPTANCE_MODE.OFF` |
| `off` | `src/core/commands/rollup.mjs` | the `off` acceptance mode | bind `ACCEPTANCE_MODE.OFF` |
| `off` | `src/core/commands/tasks.mjs` | the `off` acceptance mode | bind `ACCEPTANCE_MODE.OFF` |
| `off` | `src/core/domain/status.mjs` | the `off` acceptance mode | bind `ACCEPTANCE_MODE.OFF` |
| `off` | `src/core/domain/workflow.mjs` | the `off` acceptance mode | bind `ACCEPTANCE_MODE.OFF` |
| `off` | `src/core/storage/repositories/tasks.mjs` | the `off` acceptance mode | bind `ACCEPTANCE_MODE.OFF` |
| `off` | `src/foundation/env-file.mjs` | part of the config-file FALSE words | exempt — boolean-file vocabulary (`false`/`0`/`no`/`off`) |
| `off` | `src/foundation/log.mjs` | the log level name and its aliases | exempt — log-level vocabulary |
| `off` | `src/foundation/scheduling.mjs` | the `off` acceptance mode | bind `ACCEPTANCE_MODE.OFF` |
| `off` | `src/orchestrator/passes.mjs` | an on/off display word in the startup log | exempt — presentation word in a log line |
| `off` | `src/orchestrator/options.mjs` | the `MEERKAT_TASKPANEL_RUNTIME_GC=off` switch word (TP-0585) | exempt — the GC kill switch's two-word vocabulary, like the label-GC switch |
| `off` | `src/server/index.mjs` | the `TASKD_LABEL_GC=off` switch word | bound in this card: `LABEL_GC_OFF` imported from `constants.mjs` |
| `off` | `web/src/components/combo/ComboField.vue` | the `autocomplete: "off"` HTML attribute value | exempt — language-necessary — an HTML attribute value |
| `out_of_bounds` | `src/foundation/sla-patrol.mjs` | the blocked reason releasable by an assignee change | bind `BLOCKED_REASON.OUT_OF_BOUNDS` |
| `parent` | `src/cli/commands/issue.mjs` | the table column label and the `--parent` flag/key | exempt — field / CLI / UI position |
| `parent` | `src/core/commands/relations.mjs` | the relation type compared | bind `RELATION_TYPE.PARENT` |
| `parent` | `src/core/commands/tasks-input.mjs` | an argument to the `both` field-name helper | exempt — field position |
| `parent` | `src/core/domain/relation.mjs` | the relation type in error details | bind `RELATION_TYPE.PARENT` |
| `parent` | `src/core/storage/md/export.mjs` | the frontmatter key | exempt — field position — the md file's own field name |
| `parent` | `src/orchestrator/board.mjs` | the `--type` value of the relation CLI | bind `RELATION_TYPE.PARENT` |
| `parent` | `src/server/routes/tasks.mjs` | the HTTP query parameter name | exempt — field position — the query surface |
| `partial` | `src/core/commands/rollup.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.PARTIAL` |
| `partial` | `src/core/domain/acceptance.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.PARTIAL` |
| `partial` | `src/core/domain/report.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.PARTIAL` |
| `partial` | `src/foundation/evolution-facts.mjs` | an acceptance item's status (written, compared, or in an allowed set) | bind `ACCEPTANCE_STATUS.PARTIAL` |
| `partial` | `src/orchestrator/doctor.mjs` | a supervisor verdict | bind `SUPERVISOR_VERDICT.PARTIAL` — never ACCEPTANCE_STATUS.PARTIAL |
| `path` | `src/cli/commands/report.mjs` | the CLI evidence anchor | bind `EVIDENCE_KIND.PATH` |
| `path` | `src/cli/commands/report.mjs` | the `--path` evidence flag | exempt — CLI name — the flag's own key |
| `path` | `src/cli/commands/skill.mjs` | the `--path` flag and option key on `skill record` | exempt — CLI name — the flag's own name and key, not `EVIDENCE_KIND.PATH` |
| `path` | `src/core/commands/acceptance.mjs` | the evidence anchor kind | bind `EVIDENCE_KIND.PATH` |
| `path` | `src/core/domain/report.mjs` | the evidence anchor kind | bind `EVIDENCE_KIND.PATH` |
| `path` | `src/core/storage/driver.mjs` | an error detail's `field` name | exempt — field position — a detail key |
| `path` | `src/core/storage/md/sections.mjs` | the evidence anchor kind parsed and rendered | bind `EVIDENCE_KIND.PATH` |
| `pending` | `src/foundation/cycle-status.mjs` | a queue row status (in-flight set) | bind `QUEUE_STATUS.PENDING` |
| `pending` | `src/foundation/stall-watch.mjs` | a queue row status (live-row set) | bind `QUEUE_STATUS.PENDING` |
| `pending` | `src/orchestrator/console.mjs` | the intake-list status filter | bind `INTAKE_STATUS.PENDING` |
| `pending` | `src/orchestrator/doctor.mjs` | a queue row status | bind `QUEUE_STATUS.PENDING` |
| `pending` | `src/orchestrator/queue.mjs` | a queue row status | bind `QUEUE_STATUS.PENDING` |
| `pending` | `src/orchestrator/runtime.mjs` | the intake request's unsettled status | bind `INTAKE_STATUS.PENDING` |
| `pending` | `src/orchestrator/session.mjs` | a queue row status | bind `QUEUE_STATUS.PENDING` |
| `pending` | `web/src/lib/acceptance.js` | the UI-only status for an unanswered criterion | exempt — web UI vocabulary (`PENDING_STATUS`) — not a queue or intake status |
| `progress` | `web/src/lib/activity.js` | the feed copy key for the progress event | exempt — web copy-key vocabulary — a translation key, not the wire event name |
| `question` | `src/cli/commands/comment.mjs` | the `question` comment kind | bind `COMMENT_KIND.QUESTION` |
| `question` | `src/cli/commands/issue.mjs` | the comment-kind query filter | bind `COMMENT_KIND.QUESTION` |
| `question` | `src/cli/commands/issue.mjs` | the `--question` flag/key | exempt — CLI name — the flag's own key |
| `question` | `src/core/commands/tasks-input.mjs` | an argument to the `both` helper | exempt — field position |
| `question` | `src/core/commands/tasks.mjs` | the comment kind written | bind `COMMENT_KIND.QUESTION` |
| `question` | `src/core/commands/tasks.mjs` | an error detail's `field` name | exempt — field position |
| `question` | `src/core/domain/awaiting.mjs` | the comment kind that asks | bind `COMMENT_KIND.QUESTION` |
| `question` | `src/foundation/question-settle.mjs` | the comment kind that asks | bind `COMMENT_KIND.QUESTION` |
| `question` | `src/orchestrator/doctor.mjs` | the question lane's role name | bind `QUESTION_LANE_ROLE` |
| `question` | `src/orchestrator/holds.mjs` | the comment kind a hold writes | bind `COMMENT_KIND.QUESTION` |
| `question` | `src/orchestrator/queue.mjs` | the queue row kind | bind `QUEUE_KIND.QUESTION` |
| `question` | `src/orchestrator/runners.mjs` | the queue row kind | bind `QUEUE_KIND.QUESTION` |
| `question` | `src/orchestrator/runners.mjs` | the question lane's role | bind `QUESTION_LANE_ROLE` |
| `question` | `src/orchestrator/runners.mjs` | the comment kind a hold writes | bind `COMMENT_KIND.QUESTION` |
| `question` | `src/orchestrator/session.mjs` | the queue row kind | bind `QUEUE_KIND.QUESTION` |
| `question` | `src/orchestrator/subscribe.mjs` | the added comment's kind | bind `COMMENT_KIND.QUESTION` |
| `question` | `web/src/lib/waiting-queue.js` | a waiting-reason kind | exempt — web waiting-kind vocabulary |
| `reporter` | `src/cli/commands/issue.mjs` | the table column label | exempt — UI position |
| `reporter` | `src/core/commands/dictionary.mjs` | the dictionary role compared and listed | bind `DICTIONARY_KIND.REPORTER` |
| `reporter` | `src/core/commands/tasks-input.mjs` | an argument to the field-name helpers | exempt — field position |
| `reporter` | `src/core/commands/tasks.mjs` | the dictionary role passed to the resolver | bind `DICTIONARY_KIND.REPORTER` |
| `reporter` | `src/core/commands/tasks.mjs` | the updatable-field allowlist in the refusal detail | exempt — field position — a DTO/patch key (TP-0532) |
| `reporter` | `src/core/storage/md/export.mjs` | the dictionary role passed to `labelOf` | bind `DICTIONARY_KIND.REPORTER` |
| `reporter` | `src/core/storage/repositories/dictionary.mjs` | the allowed kind list | bind `DICTIONARY_KIND.REPORTER` |
| `reporter` | `web/src/stores/board.js` | a field-name comparison | exempt — field position |
| `resource` | `src/foundation/sla-patrol.mjs` | part of the visibility-only blocked-reason set | bind `BLOCKED_REASON.RESOURCE` |
| `resource` | `src/orchestrator/holds.mjs` | the default reason a hold parks a card under | bind `BLOCKED_REASON.RESOURCE` |
| `resource` | `src/orchestrator/runners.mjs` | the blocked reason of a claim-release hold | bind `BLOCKED_REASON.RESOURCE` |
| `resource` | `src/orchestrator/session.mjs` | the blocked reason of every session-restore hold | bind `BLOCKED_REASON.RESOURCE` |
| `review` | `src/core/commands/acceptance.mjs` | the report provenance (`source: "review"` vs `"delivery"`) | exempt — provenance label — its own two-word vocabulary, not `TASK_KIND.REVIEW` |
| `review` | `src/core/domain/evolution.mjs` | the evolution evaluation word | exempt — evaluation vocabulary (`review` vs a command) — declared in its owning module |
| `review` | `src/core/storage/md/sections.mjs` | the evaluation word's render fallback | exempt — the same evaluation vocabulary |
| `review` | `src/foundation/wire.mjs` | the review card kind and the wire `role` | bind `TASK_KIND.REVIEW` |
| `review` | `src/orchestrator/session.mjs` | a word in a turn-result / turn-failed message (live settlement `lastResult` and fallback error text; crash-recovery drain moved to `session-drains.mjs`) | exempt — presentation label in a session message (baseline 2) |
| `review` | `web/src/lib/evolution.js` | the ledger's report source | exempt — provenance label (`review`/`delivery`) |
| `running` | `src/cli/commands/board.mjs` | a display word (`running` / `not running`) | exempt — presentation word |
| `running` | `src/core/commands/agent-sessions.mjs` | a session's live status | bind `SESSION_STATUS.RUNNING` |
| `running` | `src/core/storage/repositories/agent-sessions.mjs` | the allowed/default session status | bind `SESSION_STATUS.RUNNING` |
| `running` | `src/foundation/scheduling.mjs` | a dispatch-skip reason | exempt — skip-reason vocabulary — why a card was not dispatched |
| `running` | `src/orchestrator/board-session.mjs` | the `--status` filter of `session list` | bind `SESSION_STATUS.RUNNING` |
| `running` | `src/orchestrator/runtime.mjs` | a lock-acquisition failure reason | exempt — lock-reason vocabulary |
| `running` | `src/orchestrator/session.mjs` | a board-session status | bind `SESSION_STATUS.RUNNING` |
| `running` | `src/orchestrator/session.mjs` | a worker/pool phase | exempt — worker-phase vocabulary (`running`/`idle`/`stale`/…) |
| `running` | `src/orchestrator/worker-session.mjs` | a worker record's status | exempt — worker-record phase vocabulary |
| `running` | `web/src/components/shell/Sidebar.vue` | an agent presence word | exempt — web presence vocabulary (`running`/`idle`) |
| `task` | `src/cli/commands/relation.mjs` | a table column label | exempt — UI position |
| `task` | `src/cli/commands/session.mjs` | a table column label | exempt — UI position |
| `task` | `src/core/commands/tasks.mjs` | the default/final card kind | bind `TASK_KIND.TASK` |
| `task` | `src/core/domain/idem.mjs` | the default/final card kind | bind `TASK_KIND.TASK` |
| `task` | `src/core/domain/task.mjs` | the default/final card kind | bind `TASK_KIND.TASK` |
| `task` | `src/foundation/wire.mjs` | the default/final card kind | bind `TASK_KIND.TASK` |
| `task` | `web/src/components/board/ActivityView.vue` | the activity filter slot name | exempt — web filter-slot vocabulary |
| `task` | `web/src/lib/route.js` | the activity slot name | exempt — web filter-slot vocabulary |
| `task` | `web/src/stores/activity.js` | the filter name | exempt — web filter-slot vocabulary |
| `taskctl` | `src/cli/argv.mjs` | the CLI's own executable name | bind `CLI_NAME` |
| `taskctl` | `src/cli/index.mjs` | the CLI's own executable name | bind `CLI_NAME` |
| `unknown` | `src/cli/commands/issue.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/cli/commands/report.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/core/commands/tasks.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/core/domain/workflow.mjs` | the stand-in author in an alert de-duplication key | exempt — a key token, not display text — `UNKNOWN_VALUE` is what a reader prints, this is a stable bucket name |
| `unknown` | `src/foundation/cycle-status.mjs` | a cycle-classification reason | exempt — cycle-reason vocabulary — a local word meaning 'nothing matched' |
| `unknown` | `src/foundation/decision-packet.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/actor-kinds/claude.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/actor-kinds/pi.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/board.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/boot-health.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/console.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/dispatch-explain.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/doctor.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/queue.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/role-sync.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/runners.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/runtime.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/session.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/stall-notify.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/status.mjs` | the display fallback for an absent/unreadable field | bind `UNKNOWN_VALUE` |
| `unknown` | `src/orchestrator/turn-errors.mjs` | the failure classifier's deny-by-default verdict (ADR 0050) | exempt — failure-reason vocabulary — a local word meaning 'nothing matched', `FAILURE_REASON.UNKNOWN`'s own declaration (TP-0578; baseline 1, TP-0633) |
| `unknown` | `src/orchestrator/workspace.mjs` | the lane landing-state word | exempt — landing-state vocabulary (`landed`/`absent`/`open`/`unknown`) |
| `unknown` | `src/orchestrator/workspace.mjs` | `CARD_STATE.UNKNOWN`'s declaration | exempt — card-state vocabulary — a second local enumeration in the same module |
| `worker` | `src/orchestrator/deliveries.mjs` | the record's lane default for a row without a role | bound in this card: `ROLE_LANE.WORKER` imported from `board-vocabulary.mjs` (TP-0637) |
<!-- register:end -->
