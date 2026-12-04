/**
 * The one reader for a CLI flag whose value is `<path|->`.
 *
 * `-` reads stdin; anything else is a path. Five commands carried copies of
 * that ternary (`comment`, `issue deliver`, `role sync`, `role record`,
 * `project readme`) until TP-0563 folded them here — and every `--*-file`
 * body flag reads through `readTextSourceNamed`, so a file that cannot be
 * read is refused as `CLI_IO` with the source named in the message (the
 * `parseReport` precedent) instead of surfacing as a bare ENOENT stack.
 *
 * Only `foundation` is imported: the CLI must not reach `src/core` from here,
 * and the reader has no use for it (`test/cli/imports.test.mjs` pins the
 * CLI's one allowed core import, and this is not it).
 */

import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";

/**
 * Read a `<path|->` value: `-` is stdin, anything else a path.
 *
 * Both branches are `await`ed so the injected `readFile` may be sync
 * (`readFileSync`, as `src/cli/index.mjs` builds it) or async — a test double
 * is free to be either.
 *
 * @param {object} ctx the command context (`readStdin`, `readFile`)
 * @param {string} value the flag's value
 * @returns {Promise<string>} the text
 */
export async function readTextSource(ctx, value) {
  return value === "-" ? await ctx.readStdin() : await ctx.readFile(value);
}

/**
 * `readTextSource`, with a failed read refused as `CLI_IO`.
 *
 * @param {object} ctx the command context (`readStdin`, `readFile`)
 * @param {string} value the flag's value
 * @param {string} what what the text is, in the caller's words —
 *   `"description"`, `"comment body"` — so the message names the field
 * @returns {Promise<string>} the text
 */
export async function readTextSourceNamed(ctx, value, what) {
  try {
    return await readTextSource(ctx, value);
  } catch (err) {
    throw new DomainError(ERROR_CODE.CLI_IO, {
      message: `could not read the ${what} from ${value === "-" ? "stdin" : value}: ${
        err?.code ?? err?.message ?? String(err)
      }`,
      details: { source: value },
      hint: { fix: "check the path and that the file is readable (`-` reads stdin)" },
    });
  }
}
