/**
 * The `taskctl` exit-code ladder (§F-C2) — the contract agents and scripts
 * branch on.
 *
 *   0 ok · 1 general · 2 network · 3 auth · 4 not-found · 5 validation
 *   6 notable outcome (a result, not a failure) · 78 `EX_CONFIG` startup fault
 *
 * The mapping from a failure to a code is **total**: the CLI's own vocabulary
 * by code (`CLI_IO`, `CLI_USAGE`), every other `DomainError` by its HTTP
 * status, and anything else is general. Frozen here — a caller branches on the
 * number, never on prose — with each class read from the error the real seam
 * raises, never from the table itself.
 */

import assert from "node:assert/strict";
import test, { describe, it } from "node:test";

import { CLI_EXIT } from "../../src/foundation/constants.mjs";
import { DomainError, ERROR_CODES, isDomainError } from "../../src/foundation/errors.mjs";
import { exitCodeFor, ioError, usageError } from "../../src/foundation/transport/errors.mjs";

describe("cli exit codes — the ladder", () => {
  it("is exactly the published layering", () => {
    assert.deepEqual(CLI_EXIT, {
      OK: 0,
      ERROR: 1,
      NETWORK: 2,
      AUTH: 3,
      NOT_FOUND: 4,
      VALIDATION: 5,
      OUTCOME: 6,
      CONFIG: 78,
    });
  });
});

describe("cli exit codes — failure classes", () => {
  it("maps the cannot-reach vocabulary to 2 network", () => {
    assert.equal(exitCodeFor(ioError("cannot reach the board")), CLI_EXIT.NETWORK);
    assert.equal(exitCodeFor(new DomainError("CLI_IO")), CLI_EXIT.NETWORK);
  });

  it("maps a wire auth refusal to 3 auth — the server answers VALIDATION_FAILED at 401/403", () => {
    // What `server/auth.mjs` answers for a missing or bad token and for an
    // address outside the allow-list, after `domainErrorFromPayload` makes the
    // payload's http authoritative on the rebuilt error.
    for (const http of [401, 403]) {
      const err = new DomainError("VALIDATION_FAILED");
      err.http = http;
      assert.equal(exitCodeFor(err), CLI_EXIT.AUTH, `http ${http}`);
    }
  });

  it("maps a foreign-shape domain error by its http too", () => {
    // `domainErrorFromPayload` keeps a newer server's unknown code verbatim on
    // a plain error wearing the DomainError name — the status still classifies.
    const err = new Error("the access token is not valid for this board");
    err.name = "DomainError";
    err.code = "AUTH_REQUIRED"; // unknown to this client
    err.http = 401;
    assert.equal(isDomainError(err), false);
    assert.equal(exitCodeFor(err), CLI_EXIT.AUTH);
  });

  it("maps a miss to 4 not-found", () => {
    assert.equal(exitCodeFor(new DomainError("NOT_FOUND")), CLI_EXIT.NOT_FOUND);
    assert.equal(exitCodeFor(new DomainError("INTAKE_NOT_FOUND")), CLI_EXIT.NOT_FOUND);
    assert.equal(exitCodeFor(new DomainError("WORKTREE_NOT_FOUND")), CLI_EXIT.NOT_FOUND);
  });

  it("maps usage and board refusals to 5 validation", () => {
    assert.equal(exitCodeFor(usageError("bad flag")), CLI_EXIT.VALIDATION);
    assert.equal(exitCodeFor(new DomainError("VALIDATION_FAILED")), CLI_EXIT.VALIDATION);
    assert.equal(exitCodeFor(new DomainError("INVALID_TRANSITION")), CLI_EXIT.VALIDATION);
    assert.equal(exitCodeFor(new DomainError("REPORT_REQUIRED")), CLI_EXIT.VALIDATION);
    assert.equal(exitCodeFor(new DomainError("VERSION_CONFLICT")), CLI_EXIT.VALIDATION);
    assert.equal(exitCodeFor(new DomainError("ASSIGNEE_NOT_IN_CATALOG")), CLI_EXIT.VALIDATION);
  });

  it("maps board faults and anything unclassified to 1 general", () => {
    assert.equal(exitCodeFor(new DomainError("DB_BUSY")), CLI_EXIT.ERROR);
    assert.equal(exitCodeFor(new DomainError("EXECUTION_STATE_CORRUPT")), CLI_EXIT.ERROR);
    assert.equal(exitCodeFor(new Error("boom")), CLI_EXIT.ERROR);
    assert.equal(exitCodeFor(null), CLI_EXIT.ERROR);
  });
});

describe("cli exit codes — the mapping is total", () => {
  it("classifies every ERROR_CODES entry, and no code falls off the table", () => {
    // The second opinion, spelled here so a drift in either table is a diff:
    // the CLI's own vocabulary by code, everything else by its http status.
    const BY_CODE = { CLI_IO: CLI_EXIT.NETWORK, CLI_USAGE: CLI_EXIT.VALIDATION };
    const BY_HTTP = {
      400: CLI_EXIT.VALIDATION,
      401: CLI_EXIT.AUTH,
      403: CLI_EXIT.AUTH,
      404: CLI_EXIT.NOT_FOUND,
      409: CLI_EXIT.VALIDATION,
      413: CLI_EXIT.VALIDATION,
      422: CLI_EXIT.VALIDATION,
    };
    for (const code of Object.keys(ERROR_CODES)) {
      const err = new DomainError(code);
      const expected = BY_CODE[code] ?? BY_HTTP[err.http] ?? CLI_EXIT.ERROR;
      assert.equal(exitCodeFor(err), expected, `${code} (http ${err.http})`);
    }
  });
});
