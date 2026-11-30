# Business strings — one source, and the gate that keeps it

A **business string** is a literal whose meaning is a fact of the model rather than prose: a
status, a card kind, a relation type, a comment kind, an activity event, an acceptance mode, an
error code, a configuration key, the CLI's own name. The standard already says each has one
source — [TS-11](../tech-spec.md) for a shared literal, [TS-12](../tech-spec.md) for a closed
enumeration — but until this page and its checker existed, both depended on a reviewer noticing.

## The rule

1. **A business value is declared in the module that owns its enumeration.** Kinds, comment
   kinds, activity events and the rest live in `src/core/domain/enums.mjs`; the card's acceptance
   vocabulary in `src/core/domain/acceptance-mode.mjs`; the error codes in
   `src/foundation/errors.mjs`; the configuration inventory and the CLI names in
   `src/foundation/constants.mjs`. The statuses are split by TS-11 and TS-12: their **wire
   values** are the `STATUS_*` literals in `src/foundation/constants.mjs`, and
   `src/core/domain/enums.mjs` composes the closed `STATUSES`/`STATUS` from them — the
   enumeration stays the domain's definition, the literals have one home reachable from
   `foundation` and `orchestrator`. Those modules are the sources; a second module that needs one
   of their values **references it through the source** (the named enum member —
   `STATUS.BLOCKED`, `TASK_KIND.EPIC` — or the owning constant) instead of spelling the string
   again.

   A closed vocabulary **two layers below `core` need** has its wire literal in `foundation`,
   because `src/orchestrator/**` may import only `src/foundation/**`. `board-vocabulary.mjs`
   (kinds, comment kinds, blocked reasons, acceptance modes, intake statuses, activity events)
   and `loop-state.mjs` (queue/ledger statuses, queue kinds, control modes, pool/supervisor
   verdicts) hold one literal per value; `enums.mjs` and `acceptance-mode.mjs` derive their
   arrays from those objects and remain the enumeration's definition (TS-12). Both those
   foundation modules and the deriving module are legitimate owners of the value. The same word
   in two vocabularies is two constants: `BLOCKED_REASON.EXTERNAL` is not
   `CONTROL_MODE.EXTERNAL`, and `QUEUE_STATUS.FAILED` is not `LEDGER_STATUS.FAILED`.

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
domain enumerations, and `test/web/enums.drift.test.mjs` holds the two sides in lockstep.

It is a single named entry in the checker (`NAMED_MIRRORS`), scoped to the values that the
mirrored modules own — not a blanket file exemption. Any other copy of a domain value in
`web/src/` is a duplicate. A second mirror, or widening this one beyond the sites it mirrors, is
a design decision (TS-12), not an edit to the checker.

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
