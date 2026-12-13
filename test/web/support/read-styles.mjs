/**
 * Recursive authored-stylesheet reader for `web/src/styles/` (TP-0782).
 *
 * Replaces single-file `styles/app.css` reads across `test/web/` so CSS source
 * invariants (C03–C09, live/stall badges, UI-primitive guards) scan the whole
 * modular stylesheet tree regardless of which file owns a rule.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
export const STYLE_DIR = resolve(ROOT, "web/src/styles");

function walkCss(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walkCss(abs, out);
    } else if (entry.name.endsWith(".css")) {
      out.push({
        name: relative(STYLE_DIR, abs).replaceAll("\\", "/"),
        rel: relative(ROOT, abs).replaceAll("\\", "/"),
        abs,
        css: readFileSync(abs, "utf8"),
      });
    }
  }
  return out;
}

/**
 * Return every authored stylesheet under `dir` (default `web/src/styles`),
 * sorted deterministically by POSIX relative path.
 */
export function readStyleFiles(dir = STYLE_DIR) {
  return walkCss(dir).sort((a, b) => a.name.localeCompare(b.name));
}

/** Return the concatenated text of every authored stylesheet under `dir`. */
export function readAllStyles(dir = STYLE_DIR) {
  return readStyleFiles(dir)
    .map((entry) => entry.css)
    .join("\n");
}
