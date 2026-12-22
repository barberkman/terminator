// What counts as markdown here, apart from how it is drawn (markdown.tsx). Kept free
// of React and of the app, so the rules can be tested on their own.

import { webUrlRe } from '../shared/url'

/** A letter, digit or underscore: what `_` must not touch to be emphasis. */
const WORD = '[\\p{L}\\p{N}_]'

// The next inline token: `code`, **bold**/__bold__, ~~strike~~, an image or
// [link](url), *italic*/_italic_, or a bare URL. Order matters — code and bold are
// tried before italic so their markers aren't mistaken for single-emphasis markers,
// and the bare URL is last so `[text](url)` still wins over the URL inside it
// (alternation is leftmost-first, and the link starts earlier).
//
// Emphasis is held to the rule that makes it emphasis rather than punctuation: a
// marker hugs the text it marks (`2 * 3 * 4` is arithmetic), and an underscore
// inside a word is part of the word (`snake_case_name`, a URL's `a_b`).
//
// A link's URL may hold one level of brackets — `…/wiki/Mercury_(planet)` — and may
// be followed by a "title", which is dropped.
//
// The URL pattern is the one terminal output is scanned with. Claude prints bare
// URLs constantly, and the same text being a link in a pane and inert in that
// pane's own conversation is the confusing half of not doing this.
const INLINE =
  '(?<code>`[^`]+`)' +
  `|(?<strong>\\*\\*(?!\\s)[^*]+(?<!\\s)\\*\\*|(?<!${WORD})__(?!\\s)[^_]+(?<!\\s)__(?!${WORD}))` +
  '|(?<strike>~~[^~]+~~)' +
  '|(?<link>(?<bang>!?)\\[(?<label>[^\\]]*)\\]\\((?<href>(?:[^()\\s]|\\([^()\\s]*\\))+)(?:\\s+"[^"]*")?\\))' +
  `|(?<em>\\*(?!\\s)[^*]+(?<!\\s)\\*|(?<!${WORD})_(?!\\s)[^_]+(?<!\\s)_(?!${WORD}))` +
  `|(?<url>${webUrlRe('').source})`

/**
 * A matcher for the next inline token, to be run over a whole string with
 * `lastIndex` — never over a slice of one, which would hide the character before a
 * marker from the rules above. A fresh one per use: a global regex carries state.
 */
export function inlineRe(): RegExp {
  return new RegExp(INLINE, 'gu')
}

/** The line that opens a fenced code block. */
export interface Fence {
  /** How far the fence is indented — a block under a list item is, with its lines. */
  indent: number
  /** How many backticks it is: a block that shows ``` itself is fenced with four. */
  ticks: number
  /** The info string's first word, the language: ```cpp, ```py title="x". */
  tag: string
}

/** `line` as the opening of a fenced block, or null when it isn't one. */
export function openFence(line: string): Fence | null {
  const m = /^([ \t]*)(`{3,})[ \t]*([^\s`]*)[^`]*$/.exec(line)
  return m ? { indent: m[1].length, ticks: m[2].length, tag: m[3] } : null
}

/** Whether `line` closes the block `open` began: backticks alone, at least as many. */
export function closesFence(line: string, open: Fence): boolean {
  const m = /^[ \t]*(`{3,})[ \t]*$/.exec(line)
  return !!m && m[1].length >= open.ticks
}

/** A line inside a fenced block, without the indentation its fence had. */
export function fenceLine(line: string, open: Fence): string {
  let i = 0
  while (i < open.indent && (line[i] === ' ' || line[i] === '\t')) i++
  return line.slice(i)
}
