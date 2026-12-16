/**
 * Fail-closed adapter capability contract (BM-11, TP-0584).
 *
 * Models optional resident-session capabilities as nullable callbacks on
 * `SessionHandle.capabilities` — mirroring Multica's `Session` capability
 * callbacks where `null` (undeclared) always fails closed with a named
 * semantic rather than optimistically succeeding or guessing from error prose:
 *
 *   - `supplement`       — mid-turn steering input (BM-12; `null` => unsupported, never silently drops)
 *   - `terminalObserved` — protocol terminal frame seen this turn (BM-10; `null` => `false`, never exempts from hang)
 *   - `resumeRejected`   — tri-state resume verdict (BM-09; `null` => `unknown`, never optimistic `not_rejected`)
 *   - `interrupt`        — graceful in-flight turn cancel (`null` => unsupported, never pretends to cancel)
 *
 * Backends whose wire protocol cannot reliably distinguish a resumed session
 * from a freshly opened one explicitly opt into `RESUME_REJECTION_UNDETECTABLE_KINDS`
 * (`pi`). For every backend outside that list, `invokeResumeRejected` cleanly
 * distinguishes `not_rejected` (checked & accepted) from `unknown` (unable to
 * verify) and `rejected` (positive protocol rejection).
 *
 * Pure module; imports only `src/foundation/constants.mjs`, no I/O.
 */

import { UNKNOWN_VALUE } from "../foundation/constants.mjs";

/** Canonical optional capability callback keys on `SessionHandle.capabilities`. */
export const SESSION_CAPABILITIES = Object.freeze({
  SUPPLEMENT: "supplement",
  TERMINAL_OBSERVED: "terminalObserved",
  RESUME_REJECTED: "resumeRejected",
  INTERRUPT: "interrupt",
});

/**
 * Tri-state verdict returned by `resumeRejected`.
 *
 * - `rejected`: positive protocol evidence that the runtime rejected resuming `resumeId`.
 * - `not_rejected`: the runtime explicitly confirmed `resumeId` was accepted.
 * - `unknown`: unable to verify (e.g., transport/spawn failure before handshake,
 *   fresh session, undeclared capability, or backend in the opt-in undetectable list).
 */
export const RESUME_VERDICT = Object.freeze({
  REJECTED: "rejected",
  NOT_REJECTED: "not_rejected",
  UNKNOWN: UNKNOWN_VALUE,
});

const VALID_RESUME_VERDICTS = Object.freeze(new Set(Object.values(RESUME_VERDICT)));

/** Structured fail-closed / diagnostic reasons returned by capability invokers. */
export const CAPABILITY_REASON = Object.freeze({
  CAPABILITY_UNSUPPORTED: "capability_unsupported",
  BACKEND_UNDETECTABLE_OPT_IN: "backend_undetectable_opt_in",
  CAPABILITY_ERROR: "capability_error",
  INVALID_VERDICT: "invalid_verdict",
  SESSION_CLOSED: "capability_session_closed",
  NOT_A_RESUME: "not_a_resume",
  RESUME_NOT_VERIFIED: "resume_not_verified",
  RESUME_CONFIRMED: "resume_confirmed",
  RESUME_RPC_REJECTED: "resume_rpc_rejected",
  RESUME_SESSION_ID_MISMATCH: "resume_session_id_mismatch",
  RESUME_MISSING_SESSION_ID: "resume_missing_session_id",
});

/**
 * Explicit opt-in list of actor-kind backends that CANNOT reliably detect
 * resume rejection at the protocol level.
 *
 * - `pi`: `--mode rpc --session-id <id>` accepts or creates a session id and
 *   `get_state` echoes it without a resume-handshake rejection signal.
 *
 * Listing a backend here forces fail-closed `unknown` (`optInUndetectable: true`)
 * rather than guessing from stderr prose or defaulting optimistic `not_rejected`.
 */
export const RESUME_REJECTION_UNDETECTABLE_KINDS = Object.freeze(new Set(["pi"]));

/**
 * Whether `actorKind` is opted into the resume-rejection undetectable list.
 *
 * @param {unknown} actorKind
 * @param {ReadonlySet<string>} [undetectableKinds]
 * @returns {boolean}
 */
export function isResumeRejectionUndetectable(
  actorKind,
  undetectableKinds = RESUME_REJECTION_UNDETECTABLE_KINDS,
) {
  return typeof actorKind === "string" && actorKind !== "" && undetectableKinds.has(actorKind);
}

/**
 * Normalize optional session capability callbacks into a frozen struct where
 * every undeclared or non-function slot is strictly `null`.
 *
 * Defense-in-depth: if `options.actorKind` is in the undetectable opt-in list,
 * `resumeRejected` is forced to `null` even if a callback was passed.
 *
 * @param {Partial<Record<string, unknown>>} [callbacks]
 * @param {{actorKind?: string|null, undetectableKinds?: ReadonlySet<string>}} [options]
 * @returns {Readonly<{supplement: Function|null, terminalObserved: Function|null, resumeRejected: Function|null, interrupt: Function|null}>}
 */
export function createSessionCapabilities(callbacks = {}, options = {}) {
  const source = callbacks !== null && typeof callbacks === "object" ? callbacks : {};
  const undetectable = isResumeRejectionUndetectable(
    options.actorKind ?? null,
    options.undetectableKinds ?? RESUME_REJECTION_UNDETECTABLE_KINDS,
  );
  return Object.freeze({
    supplement: typeof source.supplement === "function" ? source.supplement : null,
    terminalObserved: typeof source.terminalObserved === "function" ? source.terminalObserved : null,
    resumeRejected:
      !undetectable && typeof source.resumeRejected === "function" ? source.resumeRejected : null,
    interrupt: typeof source.interrupt === "function" ? source.interrupt : null,
  });
}

function readCapabilitiesObject(handleOrCapabilities) {
  if (handleOrCapabilities === null || handleOrCapabilities === undefined || typeof handleOrCapabilities !== "object") {
    return null;
  }
  if (
    handleOrCapabilities.capabilities !== null &&
    handleOrCapabilities.capabilities !== undefined &&
    typeof handleOrCapabilities.capabilities === "object"
  ) {
    return handleOrCapabilities.capabilities;
  }
  return handleOrCapabilities;
}

/**
 * Inspectable boolean summary of which optional callbacks are declared.
 *
 * @param {object|null|undefined} handleOrCapabilities
 * @returns {Readonly<{supplement: boolean, terminalObserved: boolean, resumeRejected: boolean, interrupt: boolean}>}
 */
export function describeSessionCapabilities(handleOrCapabilities) {
  const caps = readCapabilitiesObject(handleOrCapabilities);
  return Object.freeze({
    supplement: typeof caps?.supplement === "function",
    terminalObserved: typeof caps?.terminalObserved === "function",
    resumeRejected: typeof caps?.resumeRejected === "function",
    interrupt: typeof caps?.interrupt === "function",
  });
}

/**
 * Fail-closed invoker for `supplement` (mid-turn steering; BM-12).
 *
 * @param {object|null|undefined} handle
 * @param {unknown} input
 * @returns {Promise<{ok: boolean, supported: boolean, reason: string|null, error?: string}>}
 */
export async function invokeSupplement(handle, input) {
  const fn = handle?.capabilities?.supplement;
  if (typeof fn !== "function") {
    return {
      ok: false,
      supported: false,
      retryable: false,
      reason: CAPABILITY_REASON.CAPABILITY_UNSUPPORTED,
    };
  }
  try {
    const res = await fn(input);
    if (res && typeof res === "object" && res.ok === true) {
      return { ...res, ok: true, supported: true, retryable: false, reason: null };
    }
    return {
      ok: false,
      supported: true,
      retryable: res?.retryable === true,
      reason:
        typeof res?.reason === "string" && res.reason !== ""
          ? res.reason
          : CAPABILITY_REASON.CAPABILITY_ERROR,
      ...(typeof res?.error === "string" && res.error !== "" ? { error: res.error } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      supported: true,
      retryable: false,
      reason: CAPABILITY_REASON.CAPABILITY_ERROR,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Fail-closed invoker for `terminalObserved` (BM-10 hang exemption).
 *
 * Undeclared (`null`), throwing, or non-boolean returns all fail closed to
 * `observed: false` so an uninstrumented adapter never falsely exempts a hung
 * turn from watchdog detection.
 *
 * @param {object|null|undefined} handle
 * @returns {{observed: boolean, supported: boolean, reason: string|null, error?: string}}
 */
export function invokeTerminalObserved(handle) {
  const fn = handle?.capabilities?.terminalObserved;
  if (typeof fn !== "function") {
    return {
      observed: false,
      supported: false,
      reason: CAPABILITY_REASON.CAPABILITY_UNSUPPORTED,
    };
  }
  try {
    const res = fn();
    return {
      observed: res === true,
      supported: true,
      reason: null,
    };
  } catch (err) {
    return {
      observed: false,
      supported: true,
      reason: CAPABILITY_REASON.CAPABILITY_ERROR,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Fail-closed invoker for tri-state `resumeRejected` (BM-09 / BM-11).
 *
 * Evaluation order:
 *   1. If `handle.actorKind` is in `undetectableKinds`, fail closed immediately
 *      to `unknown` (`checked: false, optInUndetectable: true`).
 *   2. If `handle.capabilities.resumeRejected` is not a function, fail closed
 *      to `unknown` (`checked: false, supported: false`).
 *   3. Invoke callback inside `try/catch` and validate against `RESUME_VERDICT`;
 *      any error or invalid return fails closed to `unknown` (`checked: false`).
 *
 * @param {object|null|undefined} handle
 * @param {{undetectableKinds?: ReadonlySet<string>}} [options]
 * @returns {{verdict: string, checked: boolean, rejected: boolean, supported: boolean, optInUndetectable: boolean, reason: string|null, error?: string}}
 */
export function invokeResumeRejected(handle, options = {}) {
  const undetectableKinds = options.undetectableKinds ?? RESUME_REJECTION_UNDETECTABLE_KINDS;
  if (isResumeRejectionUndetectable(handle?.actorKind, undetectableKinds)) {
    return {
      verdict: RESUME_VERDICT.UNKNOWN,
      checked: false,
      rejected: false,
      supported: false,
      optInUndetectable: true,
      reason: CAPABILITY_REASON.BACKEND_UNDETECTABLE_OPT_IN,
    };
  }
  const fn = handle?.capabilities?.resumeRejected;
  if (typeof fn !== "function") {
    return {
      verdict: RESUME_VERDICT.UNKNOWN,
      checked: false,
      rejected: false,
      supported: false,
      optInUndetectable: false,
      reason: CAPABILITY_REASON.CAPABILITY_UNSUPPORTED,
    };
  }
  try {
    const raw = fn();
    const verdict = typeof raw === "string" ? raw : raw?.verdict;
    const reason =
      raw !== null && typeof raw === "object" && typeof raw.reason === "string" && raw.reason !== ""
        ? raw.reason
        : null;
    if (typeof verdict !== "string" || !VALID_RESUME_VERDICTS.has(verdict)) {
      return {
        verdict: RESUME_VERDICT.UNKNOWN,
        checked: false,
        rejected: false,
        supported: true,
        optInUndetectable: false,
        reason: CAPABILITY_REASON.INVALID_VERDICT,
      };
    }
    return {
      verdict,
      checked: verdict !== RESUME_VERDICT.UNKNOWN,
      rejected: verdict === RESUME_VERDICT.REJECTED,
      supported: true,
      optInUndetectable: false,
      reason,
    };
  } catch (err) {
    return {
      verdict: RESUME_VERDICT.UNKNOWN,
      checked: false,
      rejected: false,
      supported: true,
      optInUndetectable: false,
      reason: CAPABILITY_REASON.CAPABILITY_ERROR,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Fail-closed invoker for `interrupt`.
 *
 * @param {object|null|undefined} handle
 * @returns {Promise<{ok: boolean, supported: boolean, reason: string|null, error?: string}>}
 */
export async function invokeInterrupt(handle) {
  const fn = handle?.capabilities?.interrupt;
  if (typeof fn !== "function") {
    return {
      ok: false,
      supported: false,
      reason: CAPABILITY_REASON.CAPABILITY_UNSUPPORTED,
    };
  }
  try {
    const res = await fn();
    if (res && typeof res === "object" && res.ok === false) {
      return {
        ok: false,
        supported: true,
        reason:
          typeof res.reason === "string" && res.reason !== ""
            ? res.reason
            : CAPABILITY_REASON.CAPABILITY_ERROR,
        ...(typeof res.error === "string" && res.error !== "" ? { error: res.error } : {}),
      };
    }
    return {
      ok: true,
      supported: true,
      reason: null,
    };
  } catch (err) {
    return {
      ok: false,
      supported: true,
      reason: CAPABILITY_REASON.CAPABILITY_ERROR,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
