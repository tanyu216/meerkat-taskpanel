/**
 * The board's declared resource bounds, as one admission decision.
 *
 * A stream is one socket plus one buffer, so three of the four bounds the
 * reliability evolution names (TP-0344) meet at the same moment: the board is
 * about to open a new SSE stream. `streamAdmission` is that question, kept pure
 * and separate from the probes so every reason is testable; the handler in
 * `index.mjs` owns the refusal and its record.
 *
 * The four bounds and their values live in `src/foundation/constants.mjs`
 * (TS-11); this module reads none of them, so a test can inject any combination.
 *
 * The descriptor half of this module is deliberately platform-shaped:
 *
 *   * `/dev/fd` is the process's own table on macOS and a symlink to
 *     `/proc/self/fd` on Linux — the two platforms `taskd` runs on;
 *   * where it cannot be read, the probe returns `null`. That is **not
 *     measured**, never zero: the admission check then skips the descriptor
 *     bound and the concurrent-stream cap remains the descriptor bound. The
 *     failure mode is "the stream cap still holds", not "no bound at all".
 *
 * Node builtins only.
 */

import { readdirSync } from "node:fs";

/** The descriptor table a Node process exposes on macOS and Linux. */
export const OPEN_FD_DIR = "/dev/fd";

/**
 * How many descriptors this process has open, or `null` when the platform does
 * not expose a readable table.
 *
 * @param {string} [dir]
 * @returns {number|null}
 */
export function countOpenFds(dir = OPEN_FD_DIR) {
  try {
    return readdirSync(dir).length;
  } catch {
    return null;
  }
}

/**
 * Why a new stream may not be served right now, or `null` when it may.
 *
 * The order is the order of the bounds a caller reads in `docs/events.md` §4.4:
 * streams, descriptors, memory. A caller checks one deterministic answer, so a
 * process over several bounds does not record whichever probe ran last.
 *
 * @param {{
 *   streams: number, maxStreams: number,
 *   fds: number|null, maxFds: number,
 *   rss: number, maxRssBytes: number,
 * }} input
 * @returns {{reason: "streams"|"fds"|"memory", limit: number, observed: number}|null}
 */
export function streamAdmission({ streams, maxStreams, fds, maxFds, rss, maxRssBytes }) {
  if (Number.isFinite(streams) && Number.isFinite(maxStreams) && streams >= maxStreams) {
    return { reason: "streams", limit: maxStreams, observed: streams };
  }
  // `null` means the platform did not expose a descriptor table; it is not a
  // measurement of zero, so it cannot trip the bound.
  if (Number.isFinite(fds) && Number.isFinite(maxFds) && fds >= maxFds) {
    return { reason: "fds", limit: maxFds, observed: fds };
  }
  if (Number.isFinite(rss) && Number.isFinite(maxRssBytes) && rss >= maxRssBytes) {
    return { reason: "memory", limit: maxRssBytes, observed: rss };
  }
  return null;
}
