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

The scan surface is `src/**` and `web/src/**`, for `.mjs`, `.js` and a `.vue` file's
`<script>` block. `test/`, `docs/`, `design/`, `skills/` and `scripts/` are not read.

## The ownership map

Each cross-layer vocabulary has **one source module**; that module declares the wire literal,
and `core/domain` keeps the enumeration's definition (membership, order, unknown-value policy —
TS-12) derived from it. A call site references the named member, never the word.

| Vocabulary | Wire-literal source | Meaning | Enumeration (TS-12) |
|---|---|---|---|
| card statuses | `src/foundation/constants.mjs` (`STATUS_*`, TS-11) | a card's stage, plus the `awaiting` overlay | `src/core/domain/enums.mjs` (`STATUSES`/`STATUS`) |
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
| actor kind `human` | `src/foundation/constants.mjs` (`HUMAN_KIND`) | the one reserved actor kind; everything else is an agent/platform | — (open column) |
| display fallback `unknown` | `src/foundation/constants.mjs` (`UNKNOWN_VALUE`) | text a reader shows for an absent field | — |
| queue / ledger statuses, queue kinds, control modes, pool / supervisor verdicts | `src/foundation/loop-state.mjs` | the loop's own row vocabularies (not board card values) | — |
| error codes | `src/foundation/errors.mjs` (`ERROR_CODES`) | the wire code; its message is prose | `ERROR_CODE` bucket |
| configuration keys, CLI and skill names | `src/foundation/constants.mjs` | the config inventory and executable names | — |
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
| `human` | an actor's kind | `HUMAN_KIND` (`constants.mjs`) | `ACCEPTANCE_MODE.HUMAN`, `LANDING_TIER.HUMAN` |
| `human` | a card's acceptance mode (a person closes) | `ACCEPTANCE_MODE.HUMAN` (`board-vocabulary.mjs`) | `HUMAN_KIND`, `LANDING_TIER.HUMAN` |
| `human` | the landing ladder's last resort | `LANDING_TIER.HUMAN` (`board-vocabulary.mjs`) | `HUMAN_KIND`, `ACCEPTANCE_MODE.HUMAN` |
| `assignee` | the dictionary role — which card column an actor fills | `DICTIONARY_KIND.ASSIGNEE` (`board-vocabulary.mjs`) | `LANDING_TIER.ASSIGNEE` |
| `assignee` | a field name in a DTO / query path | a property key (field position — exempt) or the field's own string | `DICTIONARY_KIND.ASSIGNEE`, `LANDING_TIER.ASSIGNEE` |
| `assignee` | the landing ladder's first rung | `LANDING_TIER.ASSIGNEE` (`board-vocabulary.mjs`) | `DICTIONARY_KIND.ASSIGNEE` |
| `worker` | the landing ladder's middle rung | `LANDING_TIER.WORKER` (`board-vocabulary.mjs`) | `ROLE_LANE.WORKER` |
| `worker` | the role lane a dispatch runs in | `ROLE_LANE.WORKER` (`board-vocabulary.mjs`) | `LANDING_TIER.WORKER` |
| `unknown` | a blocked reason the writer could not classify | `BLOCKED_REASON.UNKNOWN` (`board-vocabulary.mjs`) | `UNKNOWN_VALUE` |
| `unknown` | the display fallback for an absent field | `UNKNOWN_VALUE` (`constants.mjs`) | `BLOCKED_REASON.UNKNOWN` |
| `path` | an evidence anchor kind | `EVIDENCE_KIND.PATH` (`EVIDENCE_KINDS` member) | a file-path field name or CLI argument |
| `path` | a field name / CLI name | the field or CLI surface's own source (e.g. `constants.mjs` for an option) | `EVIDENCE_KIND.PATH` |
| `command` | an evidence anchor kind | `EVIDENCE_KIND.COMMAND` (`EVIDENCE_KINDS` member) | a CLI command name |
| `command` | a CLI name | the CLI surface's own source (`constants.mjs`, the CLI contract) | `EVIDENCE_KIND.COMMAND` |

A word not in this list can still be a shared meaning — read the ownership map first. A word
in two rows above is never one constant: each row's meaning is its own source.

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
