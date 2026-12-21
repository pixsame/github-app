import { oneLine } from './approval-guard.js';

/** C1 controls, zero-width and bidi override/isolate characters: invisible, so they could disguise text. */
const INVISIBLE =
  /[\u0080-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

/**
 * Makes a manifest-controlled string safe to put into Markdown that GitHub
 * renders (comments, check output): one line, no control or invisible
 * characters, Markdown punctuation backslash-escaped, `<` `>` `&` as entities
 * (so `<!--` and raw HTML are inert), `@` followed by a zero-width space (no
 * mentions), and capped at `max` characters before escaping.
 */
export const mdText = (value: string, max = 200): string =>
  oneLine(value.replace(INVISIBLE, ''), max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]()|~#!{}]/g, '\\$&')
    .replace(/@/g, '@\u200b');

/** For text inside a backtick code span: one line, no backticks, no invisible characters. */
export const codeText = (value: string, max = 200): string =>
  oneLine(value.replace(INVISIBLE, ''), max).replace(/`/g, '');
