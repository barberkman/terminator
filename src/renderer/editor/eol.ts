// Line endings, kept out of the editor's way.
//
// CodeMirror holds a document as lines and hands it back joined with `\n`, whatever
// the file used. So the file's own ending is noted when it is read, the editor works
// on `\n` throughout, and the ending is put back when the file is written — a save
// must change the lines you edited, not every line in the file.

export type Eol = '\n' | '\r\n'

/** The ending most of a file's lines use; `\n` for a file with none. */
export function detectEol(text: string): Eol {
  const crlf = text.split('\r\n').length - 1
  const lf = text.split('\n').length - 1 - crlf
  return crlf > lf ? '\r\n' : '\n'
}

/** The text as the editor holds it: every line ending a `\n`. */
export function toLf(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** Editor text (`\n` endings) as it goes back to disk. */
export function withEol(text: string, eol: Eol): string {
  return eol === '\n' ? text : text.replace(/\n/g, eol)
}
