/**
 * How a caller turns a failure into an exit code and a message (§F-C2).
 *
 * The exit ladder is `CLI_EXIT`: 0 ok · 1 general · 2 network · 3 auth ·
 * 4 not-found · 5 validation · 6 notable outcome · 78 `EX_CONFIG`. A failure
 * maps onto it through `exitCodeFor` — the CLI's own vocabulary by code, every
 * other `DomainError` by its HTTP status, anything else general — and a
 * completed-but-notable result (`export md --check` stale, `issue wait`
 * timeout) is the command's own `exit`, never an error class.
 *
 * The rendered error is `DomainError.toJSON()` passed straight through — the CLI
 * adds no vocabulary of its own, which is what makes `--json` errors stable for
 * scripts. Everything is funneled through `redactDeep`, so a token can never
 * reach a terminal or a log even if it got into a message.
 *
 * Shared (extracted from `src/cli`): the exit-code contract is a CLI notion, but
 * it sits here so the transport seam can be reused whole without reaching into
 * `src/cli`.
 */

import { CLI_EXIT } from "../constants.mjs";
import { DomainError, ERROR_CODE, isDomainError, toErrorPayload } from "../errors.mjs";
import { redactDeep, redactText } from "../redact.mjs";

/**
 * "You typed it wrong." Exits 5 (validation).
 * @param {string} message
 * @param {{details?: object, hint?: object}} [options]
 */
export function usageError(message, options = {}) {
  return new DomainError(ERROR_CODE.CLI_USAGE, { message, ...options });
}

/**
 * "The board could not be reached (or its answer made no sense)." Exits 2 (network).
 * @param {string} message
 * @param {{details?: object, hint?: object, cause?: unknown}} [options]
 */
export function ioError(message, options = {}) {
  return new DomainError(ERROR_CODE.CLI_IO, { message, ...options });
}

/**
 * The CLI's own vocabulary, by code: `CLI_IO` is always the wire (its *default*
 * http is 400, which must not read as "your input was wrong"), and a usage
 * error is argv validation.
 */
const EXIT_BY_CODE = Object.freeze({
  [ERROR_CODE.CLI_IO]: CLI_EXIT.NETWORK,
  [ERROR_CODE.CLI_USAGE]: CLI_EXIT.VALIDATION,
});

/**
 * Everything else reads the status the failure carries — including a rebuilt
 * wire error, where the payload's http is authoritative (`http.mjs#
 * domainErrorFromPayload`): the server answers auth refusals as
 * `VALIDATION_FAILED` at 401/403, so the status is the only honest classifier
 * for a code this client cannot know.
 */
const EXIT_BY_HTTP = Object.freeze({
  400: CLI_EXIT.VALIDATION,
  401: CLI_EXIT.AUTH,
  403: CLI_EXIT.AUTH,
  404: CLI_EXIT.NOT_FOUND,
  409: CLI_EXIT.VALIDATION,
  413: CLI_EXIT.VALIDATION,
  422: CLI_EXIT.VALIDATION,
});

/** How deep a `cause` chain `--debug` will walk. */
const CAUSE_CHAIN_DEPTH = 8;

/**
 * The process exit code for a failure. Total and deterministic: anything that
 * is not a domain failure is general (1).
 * @param {unknown} err
 */
export function exitCodeFor(err) {
  // `isDomainError` demands a known code, but `domainErrorFromPayload` keeps a
  // newer server's unknown code verbatim on an error wearing the DomainError
  // name — its http still classifies.
  const domain = isDomainError(err) || (err !== null && typeof err === "object" && err.name === "DomainError");
  if (!domain) return CLI_EXIT.ERROR;
  const byCode = EXIT_BY_CODE[err.code];
  if (byCode !== undefined) return byCode;
  const byHttp = EXIT_BY_HTTP[err.http];
  return byHttp ?? CLI_EXIT.ERROR;
}

/** The `error` half of the `--json` envelope: exactly `DomainError.toJSON()`. */
export function errorPayload(err) {
  return redactDeep(toErrorPayload(err));
}

/** One terminal-safe line: internal newlines and runs of blanks collapsed. */
function oneLine(text) {
  return redactText(String(text)).replace(/\s+/g, " ").trim();
}

/**
 * The failure's chain, as `debug:` lines: the full redacted payload as one JSON
 * line, the hint's secondary routes and the detail lists in their readable
 * shape, then each `cause` (bounded, so a cycle cannot spin). The default line
 * hides all of this — the funnel owes one actionable line, and `--debug` owes
 * the rest.
 *
 * @param {unknown} err
 * @param {object} payload the error's redacted payload
 * @returns {string[]}
 */
function debugLines(err, payload) {
  const lines = [`debug: ${JSON.stringify(payload)}`];

  const hint = payload.hint ?? {};
  if (typeof hint.alternative === "string") lines.push(oneLine(`debug: or: ${hint.alternative}`));
  if (typeof hint.note === "string") lines.push(oneLine(`debug: note: ${hint.note}`));

  const issues = payload.details?.issues;
  if (Array.isArray(issues)) {
    for (const issue of issues) {
      lines.push(oneLine(`debug: issue ${issue?.path ?? ""}: ${issue?.message ?? ""}`));
    }
  }

  // An unmatched acceptance key, the frozen criterion it probably meant, and
  // the slip — the same shape the default rendering used to carry.
  const mismatches = payload.details?.mismatches;
  if (Array.isArray(mismatches)) {
    for (const mismatch of mismatches) {
      lines.push(
        oneLine(
          `debug: mismatch report key "${mismatch?.report ?? ""}" (normalised "${mismatch?.normalized ?? ""}")` +
            ` vs frozen "${mismatch?.closest ?? ""}"` +
            (typeof mismatch?.hint === "string" ? ` — ${mismatch.hint}` : ""),
        ),
      );
    }
  }

  let cause = err?.cause;
  for (let depth = 0; cause !== null && cause !== undefined && depth < CAUSE_CHAIN_DEPTH; depth += 1) {
    lines.push(oneLine(`debug: cause[${depth}] ${cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)}`));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines;
}

/**
 * The human rendering. The default is **one actionable line** — code, message
 * and the first thing to do about it; `--debug` appends the full chain. The
 * first action is the hint's `command`, else its `fix`; `alternative`, `note`,
 * `details.issues`, `details.mismatches` and the causes are debug facts.
 *
 *   REPORT_REQUIRED: cannot move PROJ-0007 to in_review: … — try: taskctl issue deliver PROJ-0007 --report-file -
 *
 * @param {unknown} err
 * @param {{debug?: boolean}} [options]
 * @returns {string}
 */
export function renderErrorText(err, options = {}) {
  const payload = errorPayload(err);
  const lines = [oneLine(`${payload.code}: ${payload.message}`)];

  const hint = payload.hint ?? {};
  const action =
    typeof hint.command === "string"
      ? `try: ${hint.command}`
      : typeof hint.fix === "string"
        ? `fix: ${hint.fix}`
        : null;
  if (action !== null) lines[0] = `${lines[0]} — ${oneLine(action)}`;

  if (options.debug === true) lines.push(...debugLines(err, payload));
  return lines.join("\n");
}
