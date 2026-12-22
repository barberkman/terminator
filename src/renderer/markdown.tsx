// The app's one markdown renderer: a small block/inline subset, rendered to React
// nodes, with a copy button on every fenced code block and click-to-copy on
// inline code. Shared by the Notes preview and the session conversation view —
// a second renderer would mean code blocks that copy differently depending on
// where you found them.
//
// Structural styling lives in styles.css under `.md-body` / `.md-pre` /
// `.md-inline-code`, so a caller only has to put `.md-body` on its container.
//
// A fence's language tag (```cpp) picks the parser its block is highlighted with;
// the colours are the editor's own (editor/highlight.tsx), so code in a reply
// looks like the same code open in a tab.

import { useState } from 'react'
import type { LanguageDescription } from '@codemirror/language'
import { webUrl } from '../shared/url'
import { closesFence, fenceLine, inlineRe, openFence } from './markdown-syntax'
import { C, FONT } from './theme'
import { clickLabel, clickOpens, openMenuForTarget, openWeb, trimUrl } from './term/links'
import { languageForTag } from './editor/language'
import { useHighlighted } from './editor/highlight'

/**
 * A link in rendered markdown. Never a plain anchor.
 *
 * `target="_blank"` handed the URL to Electron's window-open path, and this text
 * came out of a transcript — that is, out of some program's output, which this app
 * has exactly one rule about. So the href goes through the same `webUrl` the main
 * process runs, and the click leaves by the same `openWeb` a URL clicked in a
 * terminal pane does: the same targets, the same configured default, the same
 * right-click menu, the same toast when nothing opens.
 *
 * No session is threaded in. `openWeb` falls back to the focused pane when it isn't
 * told one, and clicking a link in a conversation focuses that pane on the way —
 * so a browser pane still opens under the right project without every markdown
 * call site having to carry a session id it has no other use for.
 *
 * A URL that doesn't pass keeps its text and loses its link: the words are still
 * the author's, they just aren't a door.
 *
 * It takes the same gesture as a terminal link, too — Ctrl/Cmd+click while that
 * setting is on — so there's one rule to remember rather than one per view.
 */
function MdLink({ href, children }: { href: string; children: React.ReactNode }): React.JSX.Element {
  const url = webUrl(href)
  if (!url) return <span title={href}>{children}</span>
  return (
    <a
      href={url}
      title={`${url} — ${clickLabel()} to open`}
      onClick={(e) => {
        e.preventDefault()
        if (!clickOpens(e)) return
        void openWeb(url)
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        openMenuForTarget(e.nativeEvent, { kind: 'web', url })
      }}
    >
      {children}
    </a>
  )
}

/**
 * A fenced code block rendered with a hover-revealed Copy button (top-right).
 *
 * The button floats inside the `<pre>` rather than sitting on top of it: lines
 * wrap, so a long first line would otherwise run underneath it. Floated, the first
 * line wraps short of the button and every line after it gets the full width.
 *
 * `lang` is the language to highlight it in; without one (or until its parser
 * has loaded) it's plain text. Copy always copies `text` as given.
 */
export function CodeBlock({
  text,
  lang,
}: {
  text: string
  lang?: LanguageDescription | null
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const code = useHighlighted(text, lang)
  const copy = () => {
    window.terminator.clipboardWrite(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }
  return (
    <div className="md-pre">
      <pre>
        <button
          className="md-copy"
          onClick={copy}
          style={{
            float: 'right',
            // Pulled into the pre's padding: 7px from the outer top and right edges.
            margin: '-6px -8px 0 8px',
            padding: '3px 9px',
            background: C.panel2,
            border: `1px solid ${C.border3}`,
            borderRadius: 6,
            color: copied ? C.accentSoft : C.muted,
            font: 'inherit',
            // The pre's own font is the platform monospace, not the app's.
            fontFamily: FONT,
            fontSize: 10.5,
            cursor: 'pointer',
            userSelect: 'none',
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <code>{code}</code>
      </pre>
    </div>
  )
}

/**
 * Render markdown inline spans (emphasis, code, links) to React nodes. What a span
 * is, is markdown-syntax.ts's to say; this is how each one is drawn.
 */
function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const re = inlineRe()
  let pos = 0
  let n = 0
  while (pos < text.length) {
    re.lastIndex = pos
    const m = re.exec(text)
    if (!m) break
    if (m.index > pos) nodes.push(text.slice(pos, m.index))
    const tok = m[0]
    const g = m.groups ?? {}
    const key = `${keyPrefix}-i${n++}`
    // Usually the whole token; a bare URL gives back the punctuation it swallowed.
    let consumed = tok.length
    if (g.code) {
      const inner = tok.slice(1, -1)
      nodes.push(
        <code
          key={key}
          className="md-inline-code"
          title="Click to copy"
          onClick={() => window.terminator.clipboardWrite(inner)}
        >
          {inner}
        </code>,
      )
    } else if (g.strong) {
      nodes.push(<strong key={key}>{renderInline(tok.slice(2, -2), key)}</strong>)
    } else if (g.strike) {
      nodes.push(<del key={key}>{renderInline(tok.slice(2, -2), key)}</del>)
    } else if (g.link && g.bang) {
      // An image is shown as a link to it, never fetched. This text came out of a
      // transcript, and an <img> asks its server for the picture the moment it is
      // drawn — which makes `![](https://somewhere/?q=…)` a way for anything Claude
      // read to send what it liked to a server of its choosing, with no click.
      nodes.push(
        <MdLink key={key} href={g.href}>
          {g.label || g.href}
        </MdLink>,
      )
    } else if (g.link) {
      nodes.push(<MdLink key={key} href={g.href}>{renderInline(g.label, key)}</MdLink>)
    } else if (g.url) {
      // Trimmed the same way a terminal trims one, so "see https://x/y." and
      // "(https://x/y)" end a character early in both places. A link that behaves
      // differently depending on where you read it is worse than no link.
      const url = trimUrl(tok)
      // `consumed` drives the loop, so a zero-length one would spin forever and
      // take the window with it. trimUrl can't return '' today; this is here so
      // that stays true of the loop rather than of a function somewhere else.
      if (url) {
        consumed = url.length
        nodes.push(
          <MdLink key={key} href={url}>
            {url}
          </MdLink>,
        )
      } else {
        nodes.push(tok)
      }
    } else {
      nodes.push(<em key={key}>{renderInline(tok.slice(1, -1), key)}</em>)
    }
    pos = m.index + consumed
  }
  if (pos < text.length) nodes.push(text.slice(pos))
  return nodes
}

const isBlockStart = (l: string): boolean =>
  openFence(l) !== null ||
  /^#{1,6}\s+/.test(l) ||
  /^(-{3,}|\*{3,}|_{3,})\s*$/.test(l.trim()) ||
  /^>\s?/.test(l) ||
  /^\s*([-*+]|\d+\.)\s+/.test(l)

const splitTableRow = (l: string): string[] =>
  l
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())

/** Minimal block-level markdown renderer covering the subset this app needs. */
export function renderMarkdown(src: string): React.ReactNode[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let i = 0
  let b = 0
  const key = () => `b${b++}`

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code block — at the margin, or indented under the list item it belongs to.
    const fence = openFence(line)
    if (fence) {
      const buf: string[] = []
      i++
      while (i < lines.length && !closesFence(lines[i], fence)) buf.push(fenceLine(lines[i++], fence))
      i++ // closing fence
      blocks.push(<CodeBlock key={key()} text={buf.join('\n')} lang={fence.tag ? languageForTag(fence.tag) : null} />)
      continue
    }

    // Heading (h1–h4; deeper levels clamp to h4 to match available styles)
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      const level = Math.min(h[1].length, 4)
      const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4'
      const k = key()
      blocks.push(<Tag key={k}>{renderInline(h[2], k)}</Tag>)
      i++
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      blocks.push(<hr key={key()} />)
      i++
      continue
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const buf: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''))
      const k = key()
      blocks.push(<blockquote key={k}>{renderInline(buf.join(' '), k)}</blockquote>)
      continue
    }

    // GFM table (header row + |---|---| separator)
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      lines[i + 1].includes('-') &&
      /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1])
    ) {
      const header = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(splitTableRow(lines[i++]))
      const k = key()
      blocks.push(
        <table key={k}>
          <thead>
            <tr>
              {header.map((c, ci) => (
                <th key={`${k}-h${ci}`}>{renderInline(c, `${k}-h${ci}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={`${k}-r${ri}`}>
                {r.map((c, ci) => (
                  <td key={`${k}-r${ri}c${ci}`}>{renderInline(c, `${k}-r${ri}c${ci}`)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      )
      continue
    }

    // List (unordered or ordered)
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line)
      // A list a code block cut in two carries on from its own number, not from 1.
      const start = ordered ? Number(/\d+/.exec(line)![0]) : undefined
      const items: string[] = []
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i]))
        items.push(lines[i++].replace(/^\s*([-*+]|\d+\.)\s+/, ''))
      const k = key()
      const lis = items.map((it, idx) => <li key={`${k}-${idx}`}>{renderInline(it, `${k}-${idx}`)}</li>)
      blocks.push(ordered ? <ol key={k} start={start}>{lis}</ol> : <ul key={k}>{lis}</ul>)
      continue
    }

    // Paragraph (gather consecutive non-blank, non-block lines)
    const buf: string[] = [line]
    i++
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) buf.push(lines[i++])
    const k = key()
    blocks.push(<p key={k}>{renderInline(buf.join(' '), k)}</p>)
  }

  return blocks
}
