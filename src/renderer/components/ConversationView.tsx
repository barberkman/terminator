import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ConversationItem, Session, SessionStatus, ToolOutput } from '../../shared/types'
import { C, accentA, dotStyle, ink, sz } from '../theme'
import { Icon } from '../icons'
import { CodeBlock, renderMarkdown } from '../markdown'
import { languageForTag } from '../editor/language'
import { quotePaths } from '../../shared/prompt-path'
import { PENDING_UNSURE_MS, reconcile, replyText, toTurns, type Turn } from '../../shared/conversation-turns'
import * as registry from '../term/registry'
import { useStore, type PendingPrompt, type ReadingSpot, type RowState } from '../state/store'
import { useDomFind, useFindKeys } from '../find'
import { Composer, blockedReason } from './Composer'
import { FindBar } from './FindBar'

/**
 * How often the view asks for what's been appended. Claude writes a transcript
 * record when a message completes, not per token, so a sub-second poll reads as
 * live. Each tick is one stat and (usually) no read — cheaper than a watcher
 * that would have to cope with the project directory not existing yet.
 */
const POLL_MS = 700

/** How much of a tool's output is shown before "show all" — copying takes it all. */
const OUTPUT_PREVIEW_LINES = 14

/** How often a pending prompt's quiet clock advances (see `PENDING_UNSURE_MS`). */
const PENDING_TICK_MS = 2_000

/** A stable empty list: a fresh array out of a selector would loop the store. */
const NO_PENDING: PendingPrompt[] = []

/** No rows opened yet. Stable, so the memoized rows aren't handed a new one each time. */
const NO_ROWS: Record<string, RowState> = {}

/** A row was opened, folded, or had its output expanded — remembered per session. */
type OnRow = (itemId: string, state: RowState | null) => void

let nextPendingKey = 1

/**
 * Marks each drawn transcript item — prompt, prose, thinking, tool call — on the
 * item's own root element, so the reading position can be pinned to one. Written
 * out as `data-cv-item` on those four elements; this is the selectors' spelling.
 */
const ITEM_ATTR = 'data-cv-item'

/**
 * The item at the top edge of the reading area, and where that edge falls inside
 * it. The items are blocks stacked in document order, so their bottoms only
 * increase and a binary search finds the first one still showing below the edge.
 * If none is — the edge is down among the queued prompts or the working row — the
 * last item stands in: it is the nearest thing above where you are.
 */
function topItem(scroller: HTMLElement): Omit<ReadingSpot, 'lastItemId' | 'behind'> | null {
  const els = scroller.querySelectorAll<HTMLElement>(`[${ITEM_ATTR}]`)
  if (!els.length) return null
  const edge = scroller.getBoundingClientRect().top
  let lo = 0
  let hi = els.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (els[mid].getBoundingClientRect().bottom > edge) hi = mid
    else lo = mid + 1
  }
  const rect = els[lo].getBoundingClientRect()
  return { itemId: els[lo].getAttribute(ITEM_ATTR) ?? '', offset: edge - rect.top, height: rect.height }
}

/**
 * The `scrollTop` that shows `spot` again, or null when nothing it points at is
 * drawn. An item can be off the page without being out of the conversation — a
 * tool call while Tools is off — so the search walks on through `items` to the
 * first one that is drawn, and lands on its top.
 */
function scrollFor(scroller: HTMLElement, spot: ReadingSpot, items: ConversationItem[]): number | null {
  const at = items.findIndex((i) => i.id === spot.itemId)
  if (at < 0) return null
  for (let i = at; i < items.length; i++) {
    const el = scroller.querySelector<HTMLElement>(`[${ITEM_ATTR}="${CSS.escape(items[i].id)}"]`)
    if (!el) continue
    const rect = el.getBoundingClientRect()
    // Scaled by how much the item's height changed: a long reply re-wrapped to a
    // narrower pane is still read from the same share of the way through it.
    // A negative offset is the gap above the first item, and is left as it was.
    const inside =
      i !== at
        ? 0
        : spot.offset <= 0 || spot.height <= 0
          ? spot.offset
          : Math.min((spot.offset * rect.height) / spot.height, Math.max(0, rect.height - 1))
    return rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop + inside
  }
  return null
}

function clock(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/**
 * A copy control that confirms in place. Every copy in this view is of the text
 * as Claude wrote it — the transcript's bytes, never anything the terminal drew.
 */
function CopyButton({
  text,
  label = 'Copy',
  title,
  hoverReveal = true,
}: {
  text: string
  label?: string
  title?: string
  hoverReveal?: boolean
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <button
      className={hoverReveal ? 'cv-copy' : undefined}
      title={title}
      onClick={(e) => {
        e.stopPropagation()
        window.terminator.clipboardWrite(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1200)
      }}
      style={{
        padding: '3px 9px',
        background: C.panel2,
        border: `1px solid ${C.border3}`,
        borderRadius: 6,
        color: copied ? C.accentSoft : C.muted,
        font: 'inherit',
        fontSize: 10.5,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        flex: 'none',
      }}
    >
      {copied ? 'Copied' : label}
    </button>
  )
}

/** "…and 4200 more characters" — said out loud rather than silently swallowed. */
function ClippedNote({ shown }: { shown: number }): React.JSX.Element {
  return (
    <div data-find-skip style={{ fontSize: 10.5, color: C.faint2, marginTop: 4 }}>
      Cut after {shown.toLocaleString()} characters — read the rest in the terminal or the file.
    </div>
  )
}

function ToolOutputBlock({
  output,
  revealed,
  full,
  onFull,
}: {
  output: ToolOutput
  revealed?: boolean
  /** Held by the row, so it is remembered with the row's own open state. */
  full: boolean
  onFull: (full: boolean) => void
}): React.JSX.Element {
  const lines = useMemo(() => output.text.split('\n'), [output.text])
  const long = lines.length > OUTPUT_PREVIEW_LINES
  // `revealed` is the find's override, not a replacement for `full`: the match it
  // is showing you may be on line 200, and when the find closes the block goes
  // back to however you had left it.
  const shown = full || revealed || !long ? output.text : lines.slice(0, OUTPUT_PREVIEW_LINES).join('\n')

  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 5 }}>
        <span
          data-find-skip
          style={{ fontSize: 9.5, letterSpacing: 0.6, fontWeight: 700, color: output.isError ? C.danger : C.dim }}
        >
          {output.isError ? 'ERROR' : 'OUTPUT'}
        </span>
        {long && (
          <button
            onClick={() => onFull(!full)}
            style={{
              padding: 0,
              background: 'transparent',
              border: 'none',
              color: C.accentSoft,
              font: 'inherit',
              fontSize: 10.5,
              cursor: 'pointer',
            }}
          >
            {full ? 'Show less' : `Show all ${lines.length} lines`}
          </button>
        )}
        <span style={{ marginLeft: 'auto' }}>
          <CopyButton text={output.text} label="Copy output" hoverReveal={false} />
        </span>
      </div>
      <pre
        style={{
          margin: 0,
          padding: '10px 12px',
          background: C.input,
          border: `1px solid ${output.isError ? C.danger : C.border2}`,
          borderRadius: 8,
          overflowX: 'auto',
          fontSize: 11.5,
          lineHeight: 1.5,
          color: C.body,
          whiteSpace: 'pre',
        }}
      >
        {shown}
      </pre>
      {output.clipped && <ClippedNote shown={output.text.length} />}
    </div>
  )
}

/**
 * A tool call: one line in the flow, opening to what it was given and what came
 * back. Collapsed by default — the working is available, not in the way.
 */
const ToolRow = memo(function ToolRow({
  item,
  output,
  revealed,
  initial,
  onRow,
}: {
  item: Extract<ConversationItem, { kind: 'tool' }>
  output?: ToolOutput
  /** The find has a match in here and is holding it open. */
  revealed?: boolean
  /** How you left it last time this conversation was open. */
  initial?: RowState
  onRow: OnRow
}): React.JSX.Element {
  // One value for the row and its output together, as the store keeps it.
  const [state, setState] = useState<RowState | null>(initial ?? null)
  const change = (next: RowState | null) => {
    setState(next)
    onRow(item.id, next)
  }
  const shown = !!state || revealed
  return (
    <div data-cv-item={item.id} style={{ margin: '3px 0' }}>
      <div
        className="cv-tool"
        onClick={() => change(state ? null : 'open')}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '4px 8px',
          borderRadius: 7,
          cursor: 'pointer',
          color: C.muted,
        }}
      >
        <span
          style={{
            display: 'flex',
            flex: 'none',
            color: C.faint2,
            transform: shown ? 'rotate(0deg)' : 'rotate(-90deg)',
            transition: 'transform 0.12s ease',
          }}
        >
          <Icon name="chevron" size={12} />
        </span>
        <span
          style={{
            flex: 'none',
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: 0.3,
            color: output?.isError ? C.danger : C.textSubtle,
          }}
        >
          {item.name}
        </span>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 11.5,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {item.summary}
        </span>
      </div>
      {shown && (
        // The working, not the reading. Excluded from the find by default so that
        // what a search covers doesn't depend on which rows you happen to have
        // open — and so the matches in here can be counted separately and offered.
        <div data-find-aside style={{ padding: '4px 8px 10px 28px' }}>
          {item.fields.map((f, i) => (
            <div key={`${item.id}-f${i}`} style={{ marginBottom: 6 }}>
              <div
                data-find-skip
                style={{ fontSize: 9.5, letterSpacing: 0.6, fontWeight: 700, color: C.dim, marginBottom: 4 }}
              >
                {f.label.toUpperCase()}
              </div>
              {f.code ? (
                <CodeBlock text={f.text} lang={f.lang ? languageForTag(f.lang) : null} />
              ) : (
                <div style={{ fontSize: 12, color: C.body, wordBreak: 'break-all' }}>{f.text}</div>
              )}
              {f.clipped && <ClippedNote shown={f.text.length} />}
            </div>
          ))}
          {output ? (
            <ToolOutputBlock
              output={output}
              revealed={revealed}
              full={state === 'full'}
              onFull={(full) => change(full ? 'full' : 'open')}
            />
          ) : (
            <div style={{ fontSize: 11.5, color: C.faint2, marginTop: 6 }}>Still running…</div>
          )}
        </div>
      )}
    </div>
  )
})

/** Claude's reasoning, folded away — there when you want it, silent when you don't. */
const ThinkingRow = memo(function ThinkingRow({
  item,
  revealed,
  initial,
  onRow,
}: {
  item: Extract<ConversationItem, { kind: 'thinking' }>
  /** The find has a match in here and is holding it open. */
  revealed?: boolean
  /** How you left it last time this conversation was open. */
  initial?: RowState
  onRow: OnRow
}): React.JSX.Element {
  const [open, setOpen] = useState(!!initial)
  const shown = open || revealed
  return (
    <div data-cv-item={item.id} style={{ margin: '3px 0' }}>
      <div
        className="cv-tool"
        onClick={() => {
          setOpen(!open)
          onRow(item.id, open ? null : 'open')
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '4px 8px',
          borderRadius: 7,
          cursor: 'pointer',
          color: C.muted,
        }}
      >
        <span
          style={{
            display: 'flex',
            flex: 'none',
            color: C.faint2,
            transform: shown ? 'rotate(0deg)' : 'rotate(-90deg)',
            transition: 'transform 0.12s ease',
          }}
        >
          <Icon name="chevron" size={12} />
        </span>
        <span style={{ display: 'flex', flex: 'none', color: C.faint2 }}>
          <Icon name="sparkle" size={12} />
        </span>
        <span data-find-skip style={{ fontSize: 11.5, fontStyle: 'italic' }}>
          Thinking
        </span>
        <span style={{ marginLeft: 'auto' }}>
          <CopyButton text={item.text} />
        </span>
      </div>
      {shown && (
        <div data-find-aside className="md-body" style={{ padding: '2px 8px 8px 28px', color: C.body }}>
          {renderMarkdown(item.text)}
        </div>
      )}
    </div>
  )
})

/** A prompt, shown as typed — its own line breaks, not the terminal's wrapping. */
const PromptBlock = memo(function PromptBlock({
  item,
}: {
  item: Extract<ConversationItem, { kind: 'prompt' }>
}): React.JSX.Element {
  return (
    <div
      data-cv-item={item.id}
      style={{
        position: 'relative',
        margin: '4px 0 14px',
        padding: '10px 14px',
        background: accentA(0.06),
        borderLeft: `2px solid ${C.accentBorder}`,
        borderRadius: '0 8px 8px 0',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span data-find-skip style={{ fontSize: 9.5, letterSpacing: 0.7, fontWeight: 700, color: C.accentSoft }}>
          YOU
        </span>
        <span data-find-skip style={{ fontSize: 10.5, color: C.faint2 }}>
          {clock(item.ts)}
        </span>
        <span style={{ marginLeft: 'auto' }}>
          <CopyButton text={item.text} label="Copy prompt" />
        </span>
      </div>
      <div
        style={{
          fontSize: 12.5,
          lineHeight: 1.6,
          color: C.textHi,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          userSelect: 'text',
        }}
      >
        {item.text}
      </div>
    </div>
  )
})

/**
 * A prompt that has been typed into the session but hasn't come back out of the
 * transcript yet. Same shape as a real one at lower emphasis, so sending doesn't
 * leave a gap where the message seems to have gone nowhere.
 */
const PendingBlock = memo(function PendingBlock({
  item,
  busy,
  onTerminal,
  onDismiss,
}: {
  item: PendingPrompt
  busy: boolean
  onTerminal: () => void
  onDismiss: () => void
}): React.JSX.Element {
  const unsure = item.state === 'unsure'
  return (
    <div
      style={{
        position: 'relative',
        margin: '4px 0 14px',
        padding: '10px 14px',
        background: accentA(0.04),
        borderLeft: `2px solid ${unsure ? C.border3 : C.accentBorder}`,
        borderRadius: '0 8px 8px 0',
        opacity: unsure ? 1 : 0.72,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span data-find-skip style={{ fontSize: 9.5, letterSpacing: 0.7, fontWeight: 700, color: C.accentSoft }}>
          YOU
        </span>
        <span data-find-skip style={{ fontSize: 10.5, color: C.faint2, fontStyle: 'italic' }}>
          {unsure ? 'not seen yet' : busy ? 'queued' : 'sending…'}
        </span>
      </div>
      <div
        style={{
          fontSize: 12.5,
          lineHeight: 1.6,
          color: C.textHi,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          userSelect: 'text',
        }}
      >
        {item.text}
      </div>
      {unsure && (
        <div
          data-find-skip
          style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 10.5, color: C.muted }}
        >
          <span style={{ flex: 1, minWidth: 0 }}>
            This hasn’t turned up in the conversation — check the terminal.
          </span>
          <CopyButton text={item.text} label="Copy" hoverReveal={false} />
          <button onClick={onTerminal} style={pendingBtn}>
            Terminal
          </button>
          <button onClick={onDismiss} style={pendingBtn}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  )
})

const pendingBtn: React.CSSProperties = {
  padding: '3px 9px',
  background: C.panel2,
  border: `1px solid ${C.border3}`,
  borderRadius: 6,
  color: C.muted,
  font: 'inherit',
  fontSize: 10.5,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  flex: 'none',
}

/** Claude's prose, rendered — every fenced block arrives with its copy button. */
const MessageText = memo(function MessageText({
  item,
}: {
  item: Extract<ConversationItem, { kind: 'text' }>
}): React.JSX.Element {
  return (
    <div data-cv-item={item.id} className="md-body">
      {renderMarkdown(item.text)}
    </div>
  )
})

/**
 * What a turn actually shows. The filtering happens here rather than before
 * `toTurns` on purpose: a turn's key is derived from its first item, so filtering
 * upstream would change keys when the toggle flips, remounting every row and
 * losing which tool calls you had open.
 *
 * Only tool calls are hidden. Thinking was hidden with them at first and that was
 * wrong twice over: a collapsed one-line "Thinking" is not the wall of shell
 * commands the hiding was aimed at, and it is usually the first record a turn
 * writes — so hiding it took away the earliest sign that anything was happening.
 */
function visibleBody(turn: Turn, showTools: boolean): ConversationItem[] {
  return showTools ? turn.body : turn.body.filter((i) => i.kind !== 'tool')
}

/** Matches the find can't reach, and the items holding them. */
interface AsideMatches {
  count: number
  ids: ReadonlySet<string>
}

const NO_IDS: ReadonlySet<string> = new Set()
const NO_ASIDES: AsideMatches = { count: 0, ids: NO_IDS }

/**
 * The text of an item that the find leaves out — the working.
 *
 * This is the exact complement of what the DOM walk skips: the bodies marked
 * `data-find-aside`, plus — when the Tools toggle is off — the tool rows that
 * aren't rendered at all, summary line and all. Being a complement is the point.
 * A match is either on screen or counted here, never both, so "3/8, +12 more"
 * adds up rather than double-counting the row you happen to have open.
 *
 * The output is taken in full, not at the 14-line preview the block shows: a
 * match on line 200 is a real match, and the reveal expands the block to it.
 */
function asideText(
  item: ConversationItem,
  outputs: Record<string, ToolOutput>,
  showTools: boolean,
): string {
  if (item.kind === 'thinking') return item.text
  if (item.kind !== 'tool') return ''
  const parts: string[] = []
  if (!showTools) parts.push(item.name, item.summary)
  for (const f of item.fields) parts.push(f.text)
  const out = outputs[item.toolId]
  if (out) parts.push(out.text)
  return parts.join('\n')
}

/** How many times `needle` occurs in `hay`, without building an array of matches. */
function occurrences(hay: string, needle: string): number {
  let n = 0
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) n++
  return n
}

/**
 * What a search would find in the working, and which rows hold it. The count is
 * what the find bar offers; the ids are what it opens when the offer is taken.
 */
function asideMatches(
  items: ConversationItem[],
  outputs: Record<string, ToolOutput>,
  showTools: boolean,
  query: string,
): AsideMatches {
  const needle = query.toLowerCase()
  if (!needle) return NO_ASIDES
  let count = 0
  const ids = new Set<string>()
  for (const item of items) {
    const text = asideText(item, outputs, showTools)
    if (!text) continue
    const n = occurrences(text.toLowerCase(), needle)
    if (!n) continue
    count += n
    ids.add(item.id)
  }
  return count ? { count, ids } : NO_ASIDES
}

/**
 * The footnote on a finished turn that spent itself entirely on tool calls — a
 * `git` archaeology turn that never said anything, say. Without it such a turn is
 * a prompt over dead air, which reads as broken rather than quiet.
 *
 * The *live* turn doesn't get this: `WorkingRow` carries the count while a turn is
 * running, so the number never appears twice.
 */
function HiddenWork({ count, onShow }: { count: number; onShow: () => void }): React.JSX.Element {
  return (
    <button
      className="cv-tool"
      onClick={onShow}
      title="Show tool calls"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '4px 8px',
        borderRadius: 7,
        border: 'none',
        background: 'transparent',
        color: C.faint2,
        font: 'inherit',
        fontSize: 11.5,
        fontStyle: 'italic',
        cursor: 'pointer',
      }}
    >
      <span style={{ letterSpacing: 1.5 }}>···</span>
      <span>
        {count} step{count === 1 ? '' : 's'} hidden
      </span>
    </button>
  )
}

/** `74s` under two minutes, then `3m 02s` — short enough to sit inside a line. */
function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 120) return `${s}s`
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

/**
 * The only thing on screen that says a turn is actually running.
 *
 * It exists because three separate gaps used to leave the view looking stalled
 * after you pressed Enter. `sendPrompt` moves no status, so there is a window —
 * milliseconds if the session was idle, *minutes* if the prompt is queued behind a
 * running turn — where nothing has changed at all; that's what the `starting`
 * state covers. And the old signal only rendered for a turn with nothing visible,
 * so it vanished the moment Claude wrote one sentence, however long the tools then
 * ran for.
 *
 * The dot carries the liveness, not the words: `activity` oscillates between
 * `using X` and `working` and can sit unchanged for minutes on one long command or
 * a subagent run, so it is a label, and `cc-breathe` (via `dotStyle`) is the pulse.
 */
function WorkingRow({
  status,
  activity,
  since,
  hidden,
  onShowWorking,
}: {
  status: SessionStatus
  /** The session's own activity line, or '' while nothing has come back yet. */
  activity: string
  since: number
  /** Tool calls hidden in the live turn, 0 when there are none or they're shown. */
  hidden: number
  onShowWorking: () => void
}): React.JSX.Element {
  // The clock lives here rather than in the view so a tick re-renders one line
  // instead of every turn in the transcript.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  // Never the session's own status: this row renders during the window where that
  // status hasn't caught up yet, and `dotStyle` only animates `busy` and
  // `waiting` — so keying the dot off it would leave the one moment this row
  // exists for as a dot that doesn't move.
  const dot = status === 'waiting' ? 'waiting' : 'busy'
  return (
    <div
      // The view narrating itself — "using Bash", and a clock that rewrites every
      // second. Searching a conversation for `bash` should find the command, not
      // this line describing it.
      data-find-skip
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        margin: '2px 0 18px',
        padding: '4px 8px',
        fontSize: 11.5,
        color: C.muted,
      }}
    >
      <span style={dotStyle(dot, 7)} />
      <span style={{ fontStyle: 'italic' }}>{activity || 'sending…'}</span>
      <span style={{ color: C.faint2 }}>·</span>
      <span style={{ color: C.faint2, fontVariantNumeric: 'tabular-nums' }}>
        {elapsed(now - since)}
      </span>
      {hidden > 0 && (
        <button
          className="cv-tool"
          onClick={onShowWorking}
          title="Show tool calls"
          style={{
            marginLeft: 'auto',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '3px 8px',
            borderRadius: 7,
            border: 'none',
            background: 'transparent',
            color: C.faint2,
            font: 'inherit',
            fontSize: 11.5,
            fontStyle: 'italic',
            cursor: 'pointer',
          }}
        >
          <span style={{ letterSpacing: 1.5 }}>···</span>
          {hidden} step{hidden === 1 ? '' : 's'} hidden
        </button>
      )}
    </div>
  )
}

function TurnBlock({
  turn,
  outputs,
  showTools,
  onShowWorking,
  working,
  revealed,
  rows,
  onRow,
}: {
  turn: Turn
  outputs: Record<string, ToolOutput>
  showTools: boolean
  onShowWorking: () => void
  /** This is the newest turn and the session is still going — WorkingRow speaks for it. */
  working: boolean
  /** Items the find is holding open because a match is inside them. */
  revealed: ReadonlySet<string>
  /** The rows you had opened when this conversation was last on screen. */
  rows: Record<string, RowState>
  onRow: OnRow
}): React.JSX.Element {
  const reply = replyText(turn)
  const body = visibleBody(turn, showTools)
  const hidden = turn.body.length - body.length
  return (
    <section className="cv-msg" style={{ marginBottom: 18 }}>
      {turn.prompt && <PromptBlock item={turn.prompt} />}
      {!!reply && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 4px 2px' }}>
          <span data-find-skip style={{ fontSize: 9.5, letterSpacing: 0.7, fontWeight: 700, color: C.dim }}>
            CLAUDE
          </span>
          <span style={{ marginLeft: 'auto' }}>
            <CopyButton text={reply} label="Copy reply" title="Copy everything Claude wrote in this turn" />
          </span>
        </div>
      )}
      {body.map((item) => {
        if (item.kind === 'text') return <MessageText key={item.id} item={item} />
        if (item.kind === 'thinking')
          return (
            <ThinkingRow
              key={item.id}
              item={item}
              revealed={revealed.has(item.id)}
              initial={rows[item.id]}
              onRow={onRow}
            />
          )
        if (item.kind === 'tool')
          return (
            <ToolRow
              key={item.id}
              item={item}
              output={outputs[item.toolId]}
              revealed={revealed.has(item.id)}
              initial={rows[item.id]}
              onRow={onRow}
            />
          )
        return null
      })}
      {!working && !body.length && hidden > 0 && (
        <HiddenWork count={hidden} onShow={onShowWorking} />
      )}
    </section>
  )
}

function Empty({ text, sub }: { text: string; sub: string }): React.JSX.Element {
  return (
    <div
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        color: C.dim,
      }}
    >
      <span style={{ opacity: 0.4 }}>
        <Icon name="note" size={26} />
      </span>
      <div style={{ fontSize: 13 }}>{text}</div>
      <div style={{ fontSize: 11.5, color: C.faint2 }}>{sub}</div>
    </div>
  )
}

/**
 * A Claude session's conversation as a document: prompts, replies as rendered
 * markdown (so every fenced block carries a copy button), and the working —
 * thinking and tool calls — folded away one line each.
 *
 * The text comes from the session's transcript file, not from the terminal, so a
 * copied block has its original indentation, no wrapping, and nothing the TUI
 * drew around it — and it reaches back to the first message rather than stopping
 * where the scrollback does.
 *
 * It lies over the live terminal rather than replacing it: the pane's xterm stays
 * mounted underneath, unresized and still receiving output, so switching back is
 * instant and the session never notices.
 */
export function ConversationView({ session, active }: { session: Session; active: boolean }): React.JSX.Element {
  const [items, setItems] = useState<ConversationItem[]>([])
  const [outputs, setOutputs] = useState<Record<string, ToolOutput>>({})
  const [exists, setExists] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const [behind, setBehind] = useState(false)

  const scroller = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const offset = useRef(0)
  const busy = useRef(false)
  const following = useRef(true)
  /** Set when Relaunch was clicked *here*, so focus comes back when it works. */
  const relaunchedHere = useRef(false)
  /** Where you were reading last time, until the first load has been placed there. */
  const resumeAt = useRef<ReadingSpot | null>(null)
  /**
   * Whether the first load has been placed — at the bottom, or back where you were.
   * Until then the view has nothing of its own to remember, and leaving must not
   * overwrite the spot it was still on its way to.
   */
  const settled = useRef(false)
  /** The newest item's id, so "New messages" means a new message and not a redraw. */
  const newest = useRef<string | null>(null)
  /** `behind`, for the cleanup that saves it — which only sees the first render's. */
  const behindNow = useRef(false)
  behindNow.current = behind
  const sessionId = session.id

  // The rows you've opened. Each row keeps its own state while it's mounted and
  // only starts from this, so a row that mounts again — coming back to this
  // session, or Tools off and on — opens the way you left it. Written on each
  // click rather than on the way out, so it's always current when read.
  const rows = useStore((s) => s.rowStates[sessionId]) ?? NO_ROWS
  const onRow = useCallback<OnRow>(
    (itemId, state) => useStore.getState().setRowState(sessionId, itemId, state),
    [sessionId],
  )

  const toggleTranscript = useStore((s) => s.toggleTranscript)
  const showTools = useStore((s) => s.showTools)
  const toggleTools = useStore((s) => s.toggleTools)
  // `?? NO_PENDING` outside the selector: returning a fresh array from inside one
  // would loop useSyncExternalStore.
  const pendings = useStore((s) => s.pendings[sessionId]) ?? NO_PENDING

  // The find bar. Open-ness lives in the store because a window has one find bar,
  // so opening one in another pane closes this. The query is local: leaving
  // unmounts this view, and a search you have finished with should not outlive it.
  const focusedHere = useStore((s) => s.panes[s.focused] === sessionId)
  const findOpen = useStore((s) => s.findFor === sessionId)
  const setFindFor = useStore((s) => s.setFindFor)
  const [findQuery, setFindQuery] = useState('')
  // Whether the working has been brought into the search. Off until asked for:
  // opening every matching tool call the moment you typed would relayout the
  // document under someone who is reading it.
  const [includeAsides, setIncludeAsides] = useState(false)
  const findInput = useRef<HTMLInputElement>(null)

  const pull = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    try {
      const slice = await window.terminator.readConversation(sessionId, offset.current)
      offset.current = slice.nextOffset
      setExists(slice.exists)
      setLoaded(true)

      // Retire sent prompts in the same commit that shows the real ones. React
      // batches this continuation, so the pending block and its transcript
      // record never both appear — which is the whole "no duplicate, no gap".
      // Read the store rather than closing over it: `pull` is keyed on sessionId
      // alone, and a new dependency here would reset the byte offset and re-read
      // the whole transcript on every send.
      const st = useStore.getState()
      const held = st.pendings[sessionId]
      if (held?.length) {
        const next = slice.reset
          ? held.map((x) => (x.state === 'unsure' ? x : { ...x, state: 'unsure' as const }))
          : reconcile(slice.items, held)
        if (next !== held) st.setPendings(sessionId, next)
      }

      if (slice.reset) {
        setItems(slice.items)
        setOutputs(slice.outputs)
        return
      }
      if (slice.items.length) setItems((prev) => [...prev, ...slice.items])
      if (Object.keys(slice.outputs).length) setOutputs((prev) => ({ ...prev, ...slice.outputs }))
    } catch {
      // A transient read failure just means this tick had nothing; the next one retries.
    } finally {
      busy.current = false
    }
  }, [sessionId])

  // Read the conversation, then keep up by polling. Once per mount: TerminalPane
  // keys this view by session, so another session is another instance.
  //
  // Where you were reading is picked up here, in an effect, and not during render.
  // A session dragged to another split is unmounted there and mounted here in one
  // commit; the old view saves its spot in that commit's layout phase, which runs
  // after this render but before this effect.
  useEffect(() => {
    offset.current = 0
    resumeAt.current = useStore.getState().readingSpots[sessionId] ?? null
    following.current = !resumeAt.current
    settled.current = false
    newest.current = null
    setItems([])
    setOutputs({})
    setLoaded(false)
    setBehind(false)
    setAtBottom(true)
    void pull()
    const timer = setInterval(() => void pull(), POLL_MS)
    return () => clearInterval(timer)
  }, [pull, sessionId])

  // A status change means the session just did something — don't wait for the tick.
  useEffect(() => {
    void pull()
  }, [session.status, pull])

  // Take focus off the terminal underneath: it's covered, and typing into a pane
  // you can't see would be worse than the wrapped selections this replaces. The
  // composer takes it rather than the scroller now — and the scroller stays as
  // the fallback, so the keyboard is never left on the terminal under the view.
  const takeFocus = (): void => {
    const el = composer.current ?? scroller.current
    el?.focus({ preventScroll: true })
    if (el instanceof HTMLTextAreaElement) {
      // Resume a restored draft at its end rather than in front of it.
      el.selectionStart = el.selectionEnd = el.value.length
    }
  }
  useEffect(takeFocus, [sessionId])

  // And again when this pane becomes the focused one with the view already up — a
  // switch by Alt+digit, say. The terminal underneath declines the keyboard while it
  // is covered (term/registry.ts `focus`), so it has to be taken here. A click that
  // focused the pane still lands where it was aimed: the browser moves focus for
  // the click after this has run. Not for a session a script put on screen.
  useEffect(() => {
    if (active && !useStore.getState().quiet[sessionId]) takeFocus()
  }, [active])

  // Relaunching from the composer is a deliberate act in this surface, so the
  // caret comes back when the session is up. Deliberately not a general "focus
  // whenever it becomes sendable": Claude finishing a turn is not the user's
  // action and must not pull focus out of wherever they actually are.
  useEffect(() => {
    if (!session.alive || !relaunchedHere.current) return
    relaunchedHere.current = false
    composer.current?.focus({ preventScroll: true })
  }, [session.alive])

  /** Stick to the tail, when that's where you were. Three callers need it. */
  const pin = useCallback(() => {
    const el = scroller.current
    if (el && following.current) el.scrollTop = el.scrollHeight
  }, [])

  /** Whether you're at the tail, read off the scroller. The scroll handler, and the restore. */
  const measure = () => {
    const el = scroller.current
    if (!el) return
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
    following.current = bottom
    setAtBottom(bottom)
    if (bottom) setBehind(false)
  }

  // Follow the tail while pinned to the bottom; when you've scrolled up to read,
  // stay put and offer the jump instead of yanking the page.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const last = items.length ? items[items.length - 1].id : null
    const grew = last !== newest.current
    newest.current = last

    // The first load: put it where you were, or at the tail. Before paint, so the
    // page never shows one place and then jumps to the other.
    if (!settled.current) {
      // Not until there's something to place. An empty slice — a read that failed
      // this tick — sets `loaded` too, and settling on it would lose your place.
      if (!loaded || (exists && !items.length)) {
        if (following.current) el.scrollTop = el.scrollHeight
        return
      }
      settled.current = true
      const spot = resumeAt.current
      resumeAt.current = null
      const top = spot ? scrollFor(el, spot, items) : null
      if (spot && top !== null) {
        following.current = false
        el.scrollTop = top
        // Now, not from the scroll event: setting scrollTop to where it already
        // is fires none.
        measure()
        // Unread when you left, or arrived since: either way it's still below you.
        if (!following.current) setBehind(spot.behind || last !== spot.lastItemId)
        return
      }
      // No spot, or nothing it pointed at is still here — `/clear`, or a
      // transcript that started over. The tail is the honest place to be.
      following.current = true
      el.scrollTop = el.scrollHeight
      return
    }

    if (following.current) el.scrollTop = el.scrollHeight
    // Only for a new item. The pending prompts, the Tools toggle and the working
    // row all change the flow too, and none of them is a message you haven't seen.
    else if (grew) setBehind(true)
    // `session.status` is in here for the working row: it appears and disappears
    // with the turn, which changes the flow's height without changing `items`.
  }, [items, pendings, showTools, session.status, loaded, exists])

  // Remember where you were as the view goes — to the terminal, to another
  // session, to another split. A layout cleanup, not a passive one: React runs it
  // while this view's DOM is still in the page, so there is something to measure,
  // and before the effects of whatever view mounts in the same commit.
  useLayoutEffect(() => {
    const el = scroller.current
    return () => {
      if (!settled.current || !el) return
      const top = following.current ? null : topItem(el)
      useStore
        .getState()
        .setReadingSpot(sessionId, top ? { ...top, lastItemId: newest.current, behind: behindNow.current } : null)
    }
  }, [sessionId])

  const onScroll = measure

  const toBottom = () => {
    const el = scroller.current
    if (!el) return
    following.current = true
    el.scrollTop = el.scrollHeight
    setAtBottom(true)
    setBehind(false)
  }

  const blocked = blockedReason(session)

  const toTerminal = useCallback(() => {
    toggleTranscript(sessionId)
    registry.focus(sessionId)
  }, [toggleTranscript, sessionId])

  const send = useCallback(
    async (raw: string) => {
      // Snap to the bottom first: sending your own message should always land you
      // where it will appear, even if you'd scrolled up to read.
      following.current = true
      setBehind(false)
      setAtBottom(true)

      // Attachments go in front of the message as paths — Claude reads the file
      // itself, which is what every other route into a session does too. Quoted
      // the way attachments.ts quotes them, so a path with spaces stays one path.
      const held = useStore.getState().attachments[sessionId] ?? []
      // As the session's own process names them: a WSL session reads `/mnt/c/…`.
      const paths = quotePaths(held.map((a) => a.sessionPath ?? a.path))
      const text = paths ? (raw.trim() ? `${paths}\n${raw}` : paths) : raw

      // Empty the box before the round trip, not after: while it still holds the
      // text a second Enter would send the same message twice.
      useStore.getState().setDraft(sessionId, '')
      if (held.length) useStore.getState().setAttachments(sessionId, [])

      const res = await window.terminator.sendPrompt(sessionId, text)
      const now = useStore.getState()
      if (!res.ok) {
        // Hand back the text *and* the attachments — a refusal must never cost
        // what you typed or make you find that screenshot again.
        now.setDraft(sessionId, raw)
        if (held.length) now.setAttachments(sessionId, held)
        now.pushToast({ tone: 'error', text: 'Not sent', sub: res.reason, icon: 'send' })
        return
      }
      // Keyed on what was actually written, not what was typed: sendPrompt
      // normalises newlines and strips control characters, and the transcript
      // will record the sanitised text.
      now.setPendings(sessionId, [
        ...(now.pendings[sessionId] ?? []),
        {
          key: `p${nextPendingKey++}`,
          text: res.text,
          // Only when paths were prepended: it's the fallback for the transcript
          // recording `[Image #1]` where the path was. See `reconcile`.
          message: paths ? raw.trim() : undefined,
          sentAt: Date.now(),
          quietMs: 0,
          state: 'pending',
        },
      ])
    },
    [sessionId],
  )

  const dropPending = useCallback(
    (key: string) => {
      const st = useStore.getState()
      st.setPendings(sessionId, (st.pendings[sessionId] ?? []).filter((p) => p.key !== key))
    },
    [sessionId],
  )

  // A prompt that never lands has to say so eventually — but only *quiet* time
  // counts. One sent mid-turn sits behind a turn that can run for minutes, and
  // calling that lost would be wrong every time. So while the session is busy
  // the clock doesn't run, and nothing is written to the store either.
  useEffect(() => {
    if (!pendings.length) return
    const timer = setInterval(() => {
      const st = useStore.getState()
      if (st.sessions[sessionId]?.status === 'busy') return
      const held = st.pendings[sessionId]
      if (!held?.length) return
      let changed = false
      const next = held.map((p) => {
        if (p.state === 'unsure') return p
        changed = true
        const quietMs = p.quietMs + PENDING_TICK_MS
        return quietMs >= PENDING_UNSURE_MS
          ? { ...p, quietMs, state: 'unsure' as const }
          : { ...p, quietMs }
      })
      if (changed) st.setPendings(sessionId, next)
    }, PENDING_TICK_MS)
    return () => clearInterval(timer)
  }, [pendings.length, sessionId])

  // Passing an empty query while the bar is shut is what releases the highlights,
  // so there's no separate teardown to forget.
  const find = useDomFind(scroller, findOpen ? findQuery : '', includeAsides)

  const asides = useMemo(
    () => (findOpen && findQuery ? asideMatches(items, outputs, showTools, findQuery) : NO_ASIDES),
    [findOpen, findQuery, items, outputs, showTools],
  )
  // Rows the find is holding open. Empty until the offer is taken — and a stable
  // reference when it is empty, because ToolRow and ThinkingRow are memoized and a
  // fresh Set per render would defeat that.
  const revealed = includeAsides ? asides.ids : NO_IDS

  const openFind = useCallback(() => {
    setFindFor(sessionId)
    // After the bar exists. Focusing an input that hasn't rendered yet is the
    // quiet way for a shortcut to look like it did nothing.
    requestAnimationFrame(() => {
      findInput.current?.focus()
      findInput.current?.select()
    })
  }, [sessionId, setFindFor])

  const closeFind = useCallback(() => {
    setFindFor(null)
    setFindQuery('')
    setIncludeAsides(false)
    // Back to the box you were writing in, rather than leaving the keyboard on
    // <body> where nothing you type goes anywhere.
    composer.current?.focus()
  }, [setFindFor])

  useFindKeys(focusedHere, openFind)

  // A bar left open when the view goes away — the Terminal button, the pane being
  // given to another session — shouldn't be sitting there waiting when you come
  // back. The engine's own cleanup takes the tint with it; this takes the bar.
  // Guarded, because by then the one open bar may belong to another pane.
  useEffect(() => {
    return () => {
      const st = useStore.getState()
      if (st.findFor === sessionId) st.setFindFor(null)
    }
  }, [sessionId])

  const turns = useMemo(() => toTurns(items), [items])
  // A turn with nothing left to draw is dropped rather than rendered as an empty
  // block — which is what a resumed session's leading tool run, or a turn that
  // only ran commands, would otherwise become with the working hidden.
  const shown = useMemo(
    () => turns.filter((t) => t.prompt || visibleBody(t, showTools).length > 0),
    [turns, showTools],
  )
  // Exchanges are prompts, not turns: the synthetic turn a resumed session opens
  // with isn't one, and the count mustn't wobble when the toggle flips.
  const exchanges = useMemo(() => turns.reduce((n, t) => n + (t.prompt ? 1 : 0), 0), [turns])

  // A turn is in flight while Claude says so — or, before the first hook has come
  // back, while a prompt we sent is still unaccounted for. Without that second
  // clause the row would be absent for exactly the seconds after Enter when you
  // most need it, and for the whole time a queued prompt waits its turn.
  // `alive` matters: killing a session with a prompt in flight would otherwise
  // leave a clock counting up next to a dead pane until the pending gave up.
  const running =
    session.alive && (session.status === 'busy' || pendings.some((p) => p.state === 'pending'))

  // When the turn began, from the session itself — so opening the conversation on
  // a session that has been grinding for four minutes says so, instead of
  // counting from zero because this view only just started watching. Falls back
  // to now for the window before Claude has confirmed the turn at all.
  const sentAt = pendings.find((p) => p.state === 'pending')?.sentAt
  const firstSeen = useRef(0)
  if (running && !firstSeen.current) firstSeen.current = Date.now()
  else if (!running && firstSeen.current) firstSeen.current = 0
  const runningSince = session.busySince ?? sentAt ?? firstSeen.current

  // The live turn's hidden tool calls, offered on the row rather than as a
  // separate footnote so the count is never drawn twice. Read from `turns`, not
  // `shown`: a turn with nothing visible is dropped from `shown`, and that is
  // exactly the turn whose hidden count this is.
  const liveTurn = turns.length ? turns[turns.length - 1] : null
  const liveHidden = useMemo(() => {
    if (showTools || !liveTurn) return 0
    return liveTurn.body.length - visibleBody(liveTurn, showTools).length
  }, [liveTurn, showTools])

  return (
    <div
      data-conversation-for={sessionId}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 2,
        display: 'flex',
        flexDirection: 'column',
        background: C.bg,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '7px 12px',
          borderBottom: `1px solid ${C.border}`,
          background: ink(0.02),
          flex: 'none',
        }}
      >
        <span style={{ display: 'flex', color: C.accent }}>
          <Icon name="note" size={13} />
        </span>
        <span style={{ fontSize: 11.5, fontWeight: 600, color: C.textStrong }}>Conversation</span>
        <span style={{ fontSize: 10.5, color: C.faint2 }}>
          {exchanges ? `${exchanges} exchange${exchanges === 1 ? '' : 's'}` : ''}
        </span>
        <button
          onClick={toggleTools}
          title={showTools ? 'Hide tool calls' : 'Show tool calls — what Claude ran to get here'}
          style={{
            marginLeft: 'auto',
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            padding: '5px 11px',
            borderRadius: 7,
            // Longhand borderColor, never the `border` shorthand: the palette is
            // var() references, and a shorthand holding one would be dropped
            // rather than updated when this button's on-state changes it.
            borderWidth: 1,
            borderStyle: 'solid',
            borderColor: showTools ? C.accentBorder : C.border2,
            background: showTools ? accentA(0.12) : 'transparent',
            color: showTools ? C.accentSoft : C.textSubtle,
            font: 'inherit',
            fontSize: 11.5,
            cursor: 'pointer',
          }}
        >
          <Icon name="hammer" size={13} />
          Tools
        </button>
        <button
          onClick={() => {
            toggleTranscript(sessionId)
            registry.focus(sessionId)
          }}
          title="Back to the live terminal"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            padding: '5px 11px',
            borderRadius: 7,
            border: `1px solid ${C.border2}`,
            background: 'transparent',
            color: C.textSubtle,
            font: 'inherit',
            fontSize: 11.5,
            cursor: 'pointer',
          }}
        >
          <Icon name="terminal" size={13} />
          Terminal
        </button>
      </div>

      {/* The scroller gets a wrapper of its own so the "New messages" pill can be
          positioned against the *reading area* rather than the whole view: against
          the view it would sit on top of the composer, and chasing the composer's
          changing height with a measurement is the alternative nobody wants. */}
      <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div
        ref={scroller}
        onScroll={onScroll}
        tabIndex={-1}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '16px 20px 28px',
          outline: 'none',
          userSelect: 'text',
        }}
      >
        {!loaded ? null : !exists ? (
          <Empty
            text="No saved conversation yet"
            sub="Send this session a prompt and it will show up here."
          />
        ) : !turns.length ? (
          <Empty text="Nothing to read yet" sub="The conversation is still empty." />
        ) : !shown.length ? (
          <Empty text="Nothing but tool calls so far" sub="Turn on Tools to see what ran." />
        ) : (
          <div style={{ maxWidth: 900, margin: '0 auto' }}>
            {shown.map((turn) => (
              <TurnBlock
                key={turn.key}
                turn={turn}
                outputs={outputs}
                showTools={showTools}
                onShowWorking={toggleTools}
                // Keyed off the same turn WorkingRow reports for, so the two can
                // never both claim the hidden count.
                working={running && turn.key === liveTurn?.key}
                revealed={revealed}
                rows={rows}
                onRow={onRow}
              />
            ))}
          </div>
        )}
        {!!pendings.length && (
          <div style={{ maxWidth: 900, margin: '0 auto' }}>
            {pendings.map((p) => (
              <PendingBlock
                key={p.key}
                item={p}
                busy={session.status === 'busy'}
                onTerminal={toTerminal}
                onDismiss={() => dropPending(p.key)}
              />
            ))}
          </div>
        )}
        {/* Last of everything, so it sits right above the composer — where you're
            already looking when you press Enter. Below the queued messages, too:
            those are waiting on what this row is describing. */}
        {loaded && running && (
          <div style={{ maxWidth: 900, margin: '0 auto' }}>
            <WorkingRow
              status={session.status}
              activity={
                session.status === 'busy' || session.status === 'waiting' ? session.activity : ''
              }
              since={runningSince}
              hidden={liveHidden}
              onShowWorking={toggleTools}
            />
          </div>
        )}
      </div>

      {behind && !atBottom && (
        <button
          onClick={toBottom}
          style={{
            position: 'absolute',
            bottom: 14,
            left: '50%',
            transform: 'translateX(-50%)',
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            padding: '7px 14px',
            borderRadius: 20,
            border: `1px solid ${C.accentBorder}`,
            background: C.panel,
            boxShadow: C.shadowMenu,
            color: C.accentSoft,
            font: 'inherit',
            fontSize: 11.5,
            cursor: 'pointer',
          }}
        >
          <span style={{ display: 'flex', width: sz(12), height: sz(12) }}>
            <Icon name="chevron" size={12} />
          </span>
          New messages
        </button>
      )}

      {findOpen && (
        <FindBar
          query={findQuery}
          onQuery={setFindQuery}
          hits={find.hits}
          onNext={() => find.go(1)}
          onPrev={() => find.go(-1)}
          onClose={closeFind}
          inputRef={findInput}
          hint={
            !includeAsides && asides.count > 0 ? (
              <button
                onClick={() => {
                  setIncludeAsides(true)
                  // The rows can't be read while the toggle is hiding them
                  // outright, so taking the offer turns it on as well.
                  if (!showTools) toggleTools()
                }}
                title="Search the tool calls too, and open the ones that match"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '3px 6px',
                  borderRadius: 6,
                  border: 'none',
                  background: 'transparent',
                  color: C.accentSoft,
                  font: 'inherit',
                  fontSize: 10.5,
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <span style={{ letterSpacing: 1.5 }}>···</span>
                <span>
                  {asides.count} more in tool calls
                </span>
              </button>
            ) : undefined
          }
        />
      )}
      </div>

      <Composer
        session={session}
        blocked={blocked}
        onSend={send}
        onHeight={pin}
        onRelaunch={() => {
          relaunchedHere.current = true
        }}
        inputRef={composer}
      />
    </div>
  )
}
