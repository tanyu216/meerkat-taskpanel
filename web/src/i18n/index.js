/**
 * i18n runtime (M6b · F5).
 *
 * A tiny reactive wrapper over the frozen catalogue — no `vue-i18n`, because the
 * runtime is zero-`npm`-dependency beyond Vue itself. The active language is a
 * `ref`; `t()` reads it, so every `computed`/template that calls `t()` re-renders
 * when the language changes. The catalogue itself is pure data and is imported
 * verbatim (`./catalogue.mjs`), so `node --test` can consume the same table the
 * bundle does.
 *
 * The language is mirrored onto `<html lang>` by `applyLang()` (the one writer),
 * and the value is persisted under `meerkat-taskpanel.lang` (F5). Default `en`.
 *
 * The lookup itself lives in `./messages.mjs` (extra table, then catalogue), so
 * the sentences can be asserted in both languages from `node --test`; this
 * module adds only the reactive `lang` ref and the two accessors over it.
 */
import { computed, ref } from "vue";

import { CATALOGUE, DEFAULT_LANGUAGE, LANGUAGES, hasKey, tableFor } from "./catalogue.mjs";
import { EXTRA } from "./extra.mjs";
import { resolveText } from "./messages.mjs";
import { LANG_STORAGE_KEY, readLang } from "../stores/prefs.js";

export { CATALOGUE, DEFAULT_LANGUAGE, LANGUAGES, EXTRA };

/** The active language. One reactive source of truth for the whole app. */
export const lang = ref(readLang());

/** `t(key, ...args)` bound to the active language. */
export function t(key, ...args) {
  return resolveText(lang.value, key, args);
}

/** A computed accessor for templates that prefer `tt.value`. */
export const tt = computed(() => (key, ...args) => resolveText(lang.value, key, args));

/**
 * A counted noun: the catalogue's own singular/plural pair.
 *
 * `unit(1, "evo.cards.one", "evo.cards.many")` reads "1 card", not "1 cards".
 * The prototype's `unit` is the same rule; the two strings are the caller's
 * because the catalogue keeps the pair under its own names.
 *
 * @param {number} value
 * @param {string} oneKey
 * @param {string} manyKey
 */
export function unit(value, oneKey, manyKey) {
  return t(value === 1 ? oneKey : manyKey, value);
}

/** True when the key resolves in the active language (over the en fallback). */
export function has(key) {
  return (
    Object.prototype.hasOwnProperty.call(EXTRA[lang.value] ?? {}, key) ||
    hasKey(lang.value, key) ||
    hasKey(DEFAULT_LANGUAGE, key)
  );
}

/** The catalogue table for the active language. */
export const table = computed(() => tableFor(lang.value));

/**
 * The single writer: set the active language, mirror it onto `<html lang>` and
 * persist it. Returns the language actually applied.
 *
 * @param {"en"|"zh"} value
 */
export function applyLang(value, storage = globalThis.localStorage) {
  const next = LANGUAGES.includes(value) ? value : DEFAULT_LANGUAGE;
  lang.value = next;
  const root = globalThis.document?.documentElement;
  if (root) root.setAttribute("lang", next);
  storage?.setItem(LANG_STORAGE_KEY, next);
  return next;
}
