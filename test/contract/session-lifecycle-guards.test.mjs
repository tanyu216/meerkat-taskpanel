/**
 * Layer 1 static contract guard (TP-0847):
 *
 * Mutations of the resident session map (`sessions.set` / `sessions.delete`) and
 * asynchronous child-process spawning (`spawn` / `fork`) inside
 * `src/orchestrator/**` are restricted to explicit whitelisted lifecycle
 * functions. Any new direct mutation or ad-hoc spawn outside these boundaries
 * fails this contract test immediately before it can reintroduce process leaks.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const ORCHESTRATOR_DIR = join(ROOT, "src/orchestrator");

const CONTROL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "try",
  "catch",
  "finally",
  "with",
  "return",
  "throw",
  "new",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "class",
  "import",
  "export",
  "function",
]);

/** Explicit whitelist of enclosing functions allowed to call `sessions.delete(...)`. */
export const SESSIONS_DELETE_WHITELIST = Object.freeze({
  "src/orchestrator/session.mjs": new Set([
    "closeEntry",
    "markEntryLeaked",
    "rekeyWorkerEntry",
    "stop",
  ]),
  "src/orchestrator/session-drains.mjs": new Set(["closeEntryBounded"]),
  "src/orchestrator/kind-session.mjs": new Set([
    "close",
    "onSpawnError",
    "onExit",
    "maybeEvictAfterOpenFailure",
  ]),
});

/** Explicit whitelist of enclosing functions allowed to call `sessions.set(...)`. */
export const SESSIONS_SET_WHITELIST = Object.freeze({
  "src/orchestrator/session.mjs": new Set([
    "openWorkerSession",
    "openSession",
    "rekeyWorkerEntry",
  ]),
});

/** Explicit whitelist of enclosing functions allowed to invoke `spawn(...)` or `fork(...)`. */
export const SPAWN_WHITELIST = Object.freeze({
  "src/orchestrator/kind-session.mjs": new Set(["createStdioProcess"]),
  "src/orchestrator/runtime.mjs": new Set(["runCliAsync"]),
  "src/orchestrator/runners.mjs": new Set(["notifyReal"]),
});

function walkMjs(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkMjs(full));
    else if (entry.endsWith(".mjs")) out.push(full);
  }
  return out.sort();
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "await",
  "yield",
  "else",
  "do",
]);

function canStartRegex(prevToken) {
  if (prevToken === "") return true;
  if (REGEX_PREV_KEYWORDS.has(prevToken)) return true;
  return /^[(\[{,;:?=!&|^~+\-*%<>]$/.test(prevToken) || prevToken === "=>";
}

/**
 * Strip JS comments, regex literal bodies, and string literal contents while
 * preserving newlines so line numbers stay exact and braces/quotes/calls inside
 * comments, regexes, or strings never confuse structural analysis.
 *
 * @param {string} source
 * @returns {string}
 */
export function stripCommentsAndStrings(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  let prevToken = "";
  const templateBraceDepths = [];

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : "";

    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < len && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < len) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (ch === "/" && canStartRegex(prevToken)) {
      out += "/";
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === "\\" && i + 1 < len) {
          out += source[i + 1] === "\n" ? "\n" : "  ";
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          out += "/";
          i += 1;
          while (i < len && /[a-z]/i.test(source[i])) {
            out += source[i];
            i += 1;
          }
          break;
        }
        out += c === "\n" ? "\n" : " ";
        i += 1;
      }
      prevToken = "regex";
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < len) {
          out += source[i + 1] === "\n" ? "\n" : "  ";
          i += 2;
          continue;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < len) {
        out += quote;
        i += 1;
      }
      prevToken = "string";
      continue;
    }
    if (ch === "`") {
      out += "`";
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === "\\" && i + 1 < len) {
          out += source[i + 1] === "\n" ? "\n" : "  ";
          i += 2;
          continue;
        }
        if (c === "`") {
          out += "`";
          i += 1;
          prevToken = "string";
          break;
        }
        if (c === "$" && source[i + 1] === "{") {
          out += "  ";
          i += 2;
          templateBraceDepths.push(0);
          prevToken = "{";
          break;
        }
        out += c === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
        out += "{";
        i += 1;
        prevToken = "{";
        continue;
      }
      if (ch === "}") {
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          out += " ";
          i += 1;
          // Resume scanning the enclosing template literal.
          while (i < len) {
            const c = source[i];
            if (c === "\\" && i + 1 < len) {
              out += source[i + 1] === "\n" ? "\n" : "  ";
              i += 2;
              continue;
            }
            if (c === "`") {
              out += "`";
              i += 1;
              prevToken = "string";
              break;
            }
            if (c === "$" && source[i + 1] === "{") {
              out += "  ";
              i += 2;
              templateBraceDepths.push(0);
              prevToken = "{";
              break;
            }
            out += c === "\n" ? "\n" : " ";
            i += 1;
          }
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] -= 1;
        out += "}";
        i += 1;
        prevToken = "}";
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[\w$]/.test(source[i])) {
        out += source[i];
        i += 1;
      }
      prevToken = source.slice(start, i);
      continue;
    }
    if (ch === "=" && next === ">") {
      out += "=>";
      i += 2;
      prevToken = "=>";
      continue;
    }
    if (!/\s/.test(ch)) {
      prevToken = ch;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Infer a function/method name immediately preceding an opening `{` at `braceIndex`.
 *
 * @param {string} clean
 * @param {number} braceIndex
 * @returns {string|null}
 */
function detectFunctionHeader(clean, braceIndex) {
  const windowStart = Math.max(0, braceIndex - 320);
  const before = clean.slice(windowStart, braceIndex).trimEnd();
  if (before === "") return null;

  // 1. Arrow function assigned to variable or object property:
  //    `const foo = async (...) =>` or `foo: async (...) =>`
  if (before.endsWith("=>")) {
    const arrowPrefix = before.slice(0, -2).trimEnd();
    // Strip parameter list `(...)` or single identifier `arg`.
    let head = arrowPrefix;
    if (head.endsWith(")")) {
      let depth = 0;
      let idx = head.length - 1;
      for (; idx >= 0; idx -= 1) {
        if (head[idx] === ")") depth += 1;
        else if (head[idx] === "(") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      head = head.slice(0, idx).trimEnd();
    } else {
      head = head.replace(/[A-Za-z_$][\w$]*$/, "").trimEnd();
    }
    head = head.replace(/\basync\s*$/, "").trimEnd();
    const assignMatch = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=$/.exec(head);
    if (assignMatch !== null && !CONTROL_KEYWORDS.has(assignMatch[1])) return assignMatch[1];
    const propMatch = /([A-Za-z_$][\w$]*)\s*:$/.exec(head);
    if (propMatch !== null && !CONTROL_KEYWORDS.has(propMatch[1])) return propMatch[1];
    return null;
  }

  // 2. Standard function declaration/expression or object/class method ending in `)`.
  if (before.endsWith(")")) {
    let depth = 0;
    let idx = before.length - 1;
    for (; idx >= 0; idx -= 1) {
      if (before[idx] === ")") depth += 1;
      else if (before[idx] === "(") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) return null;
    const head = before.slice(0, idx).trimEnd();

    const namedFn = /\bfunction\s*\*?\s+([A-Za-z_$][\w$]*)$/.exec(head);
    if (namedFn !== null && !CONTROL_KEYWORDS.has(namedFn[1])) return namedFn[1];

    const assignedAnonFn = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\s*\*?$/.exec(head);
    if (assignedAnonFn !== null && !CONTROL_KEYWORDS.has(assignedAnonFn[1])) return assignedAnonFn[1];

    const propAnonFn = /([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?function\s*\*?$/.exec(head);
    if (propAnonFn !== null && !CONTROL_KEYWORDS.has(propAnonFn[1])) return propAnonFn[1];

    // Object/class method shorthand: `async close(...) {` or `onLine(...) {`
    const methodMatch = /(?:^|[;{},]\s*)(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)$/.exec(head);
    if (methodMatch !== null && !CONTROL_KEYWORDS.has(methodMatch[1])) return methodMatch[1];
  }

  return null;
}

/**
 * Scan a cleaned JS source file for regex matches and annotate each match with
 * its line number and nearest enclosing named function/method.
 *
 * @param {string} source
 * @param {RegExp} pattern
 * @returns {Array<{line: number, fn: string, text: string}>}
 */
export function scanCallsWithEnclosingFunction(source, pattern) {
  const clean = stripCommentsAndStrings(source);
  const rawLines = source.split("\n");

  // Map every character index's enclosing named-function stack via brace depth.
  const lineStartOffsets = [0];
  for (let i = 0; i < clean.length; i += 1) {
    if (clean[i] === "\n") lineStartOffsets.push(i + 1);
  }
  const braceStack = [];
  const fnAtOffset = [];

  const currentFn = () => {
    for (let i = braceStack.length - 1; i >= 0; i -= 1) {
      if (braceStack[i] !== null) return braceStack[i];
    }
    return "<top-level>";
  };

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "{") {
      braceStack.push(detectFunctionHeader(clean, i));
      fnAtOffset.push({ offset: i, fn: currentFn() });
    } else if (ch === "}") {
      braceStack.pop();
      fnAtOffset.push({ offset: i, fn: currentFn() });
    }
  }

  const enclosingFnAt = (offset) => {
    let lo = 0;
    let hi = fnAtOffset.length - 1;
    let ans = "<top-level>";
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fnAtOffset[mid].offset <= offset) {
        ans = fnAtOffset[mid].fn;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  };

  const results = [];
  const cleanLines = clean.split("\n");
  for (let lineIdx = 0; lineIdx < cleanLines.length; lineIdx += 1) {
    const codeLine = cleanLines[lineIdx];
    const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    let match;
    while ((match = re.exec(codeLine)) !== null) {
      const absOffset = lineStartOffsets[lineIdx] + match.index;
      results.push({
        line: lineIdx + 1,
        fn: enclosingFnAt(absOffset),
        text: rawLines[lineIdx].trim(),
      });
    }
  }
  return results;
}

function auditOrchestratorPattern(pattern, whitelist) {
  const offenders = [];
  const observed = new Map();
  for (const file of walkMjs(ORCHESTRATOR_DIR)) {
    const rel = relative(ROOT, file).replace(/\\/g, "/");
    const source = readFileSync(file, "utf8");
    const hits = scanCallsWithEnclosingFunction(source, pattern);
    const allowed = whitelist[rel] ?? null;
    for (const hit of hits) {
      if (!observed.has(rel)) observed.set(rel, new Set());
      observed.get(rel).add(hit.fn);
      if (allowed === null || !allowed.has(hit.fn)) {
        offenders.push(`${rel}:${hit.line} (in ${hit.fn}): ${hit.text}`);
      }
    }
  }
  return { offenders, observed };
}

describe("session lifecycle static contract guards (TP-0847 Layer 1)", () => {
  it("sessions.delete() in src/orchestrator/** only appears inside whitelisted lifecycle functions", () => {
    const { offenders, observed } = auditOrchestratorPattern(
      /\bsessions\.delete\s*\(/g,
      SESSIONS_DELETE_WHITELIST,
    );
    assert.deepEqual(
      offenders,
      [],
      `unauthorized sessions.delete() outside lifecycle whitelist:\n${offenders.join("\n")}`,
    );
    // Keep whitelist tight: every whitelisted file/function must still be real.
    for (const [rel, fns] of Object.entries(SESSIONS_DELETE_WHITELIST)) {
      const seen = observed.get(rel) ?? new Set();
      for (const fn of fns) {
        assert.ok(seen.has(fn), `stale whitelist entry ${rel}:${fn} no longer calls sessions.delete()`);
      }
    }
  });

  it("sessions.set() in src/orchestrator/** only appears inside whitelisted lifecycle functions", () => {
    const { offenders, observed } = auditOrchestratorPattern(
      /\bsessions\.set\s*\(/g,
      SESSIONS_SET_WHITELIST,
    );
    assert.deepEqual(
      offenders,
      [],
      `unauthorized sessions.set() outside lifecycle whitelist:\n${offenders.join("\n")}`,
    );
    for (const [rel, fns] of Object.entries(SESSIONS_SET_WHITELIST)) {
      const seen = observed.get(rel) ?? new Set();
      for (const fn of fns) {
        assert.ok(seen.has(fn), `stale whitelist entry ${rel}:${fn} no longer calls sessions.set()`);
      }
    }
  });

  it("async spawn() / fork() in src/orchestrator/** only appears inside whitelisted process seams", () => {
    const { offenders, observed } = auditOrchestratorPattern(
      /(?<![.\w$])\b(?:spawn|fork)\s*\(/g,
      SPAWN_WHITELIST,
    );
    assert.deepEqual(
      offenders,
      [],
      `unauthorized spawn()/fork() outside process-seam whitelist:\n${offenders.join("\n")}`,
    );
    for (const [rel, fns] of Object.entries(SPAWN_WHITELIST)) {
      const seen = observed.get(rel) ?? new Set();
      for (const fn of fns) {
        assert.ok(seen.has(fn), `stale whitelist entry ${rel}:${fn} no longer calls spawn()`);
      }
    }
  });

  it("scanner detects synthetic unauthorized calls and ignores comments/strings", () => {
    const sample = `
      // sessions.delete("ignored-comment");
      const msg = "sessions.set(k, v) spawn('nope')";
      function badHelper() {
        sessions.delete("k1");
        spawn("node", ["-e", "1"]);
      }
      async function closeEntry(entry) {
        sessions.delete(entry.key);
      }
    `;
    const deletes = scanCallsWithEnclosingFunction(sample, /\bsessions\.delete\s*\(/g);
    assert.deepEqual(
      deletes.map((d) => d.fn),
      ["badHelper", "closeEntry"],
    );
    const sets = scanCallsWithEnclosingFunction(sample, /\bsessions\.set\s*\(/g);
    assert.deepEqual(sets, []);
    const spawns = scanCallsWithEnclosingFunction(sample, /(?<![.\w$])\b(?:spawn|fork)\s*\(/g);
    assert.deepEqual(
      spawns.map((s) => s.fn),
      ["badHelper"],
    );
  });
});
