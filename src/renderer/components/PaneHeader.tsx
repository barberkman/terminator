import { useRef, useState } from 'react'
import { EFFORT_LEVELS, type Session } from '../../shared/types'
import { editorLabel } from '../../shared/editor-name'
import { C, STATUS_COLORS, STATUS_LABELS, accentA, ink, dotStyle, sz } from '../theme'
import { Icon } from '../icons'
import { useStore } from '../state/store'
import { RuntimeChip } from './RuntimeChip'
import * as registry from '../term/registry'
import { openProjectEditor } from '../menus'

/**
 * The header's icon buttons (lock, transcript, folder, git, editor, power).
 *
 * The border is three longhands rather than the `border` shorthand on purpose.
 * Palette tokens are `var()` references, so a `border: 1px solid var(…)` shorthand
 * is stored as a pending-substitution value that the whole declaration shares —
 * and the transcript toggle, the one button that overrides `borderColor` while
 * it's on, would leave it in ruins on the way back: React clears the now-absent
 * `borderColor` key, that takes the pending substitution with it, and React skips
 * re-applying `border` because its string never changed. What's left is a button
 * with no border declaration at all, wearing the UA's pale default one — which
 * reads exactly like a stuck "pressed" ring. A longhand `borderColor` is present
 * in every state, so it's updated instead of removed, and nothing can shred.
 *
 * `outline: none` drops the UA focus ring, the way every other interactive style
 * in the renderer does; these buttons are pointer targets, not a keyboard path.
 */
function iconBtn(extra?: React.CSSProperties): React.CSSProperties {
  return {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: sz(30),
    height: sz(30),
    borderRadius: 7,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: C.border2,
    background: 'transparent',
    color: C.textSubtle,
    cursor: 'pointer',
    outline: 'none',
    ...extra,
  }
}

function Metric({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <span style={{ fontSize: 9, letterSpacing: 0.6, color: C.dim, fontWeight: 700 }}>{label}</span>
      <div style={{ fontSize: 12, color: C.textStrong, whiteSpace: 'nowrap' }}>{children}</div>
    </div>
  )
}

// Slash-command aliases sent into the live Claude session via writePty.
const MODEL_OPTIONS = ['fable', 'opus', 'sonnet', 'haiku'] as const

/**
 * Click-to-open picker for a header metric (model/effort). Selecting an option
 * fires onPick; the displayed value comes from Claude's statusLine report, so it
 * refreshes itself after the slash command applies.
 */
function MetricPicker({
  value,
  options,
  isActive,
  disabled,
  onPick,
  prefix,
}: {
  value: string
  options: readonly string[]
  isActive: (opt: string) => boolean
  disabled?: boolean
  onPick: (opt: string) => void
  prefix?: React.ReactNode
}): React.JSX.Element {
  const [open, setOpen] = useState(false)

  if (disabled) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
        {prefix}
        {value}
      </span>
    )
  }

  return (
    <div style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '2px 6px',
          margin: '-2px -6px',
          borderRadius: 6,
          border: '1px solid transparent',
          background: open ? C.hover : 'transparent',
          color: C.textStrong,
          font: 'inherit',
          fontSize: 12,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        }}
        onMouseEnter={(e) => (e.currentTarget.style.background = C.hover)}
        onMouseLeave={(e) => (e.currentTarget.style.background = open ? C.hover : 'transparent')}
      >
        {prefix}
        {value}
        <span style={{ display: 'flex', color: C.muted, flex: 'none' }}>
          <Icon name="chevron" size={12} />
        </span>
      </button>
      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 30 }} />
          <div
            style={{
              position: 'absolute',
              top: 26,
              left: 0,
              zIndex: 31,
              minWidth: 132,
              padding: 5,
              background: C.panel,
              border: `1px solid ${C.border3}`,
              borderRadius: 10,
              boxShadow: C.shadowMenu,
              animation: 'cc-fade 0.12s ease',
            }}
          >
            {options.map((opt) => {
              const active = isActive(opt)
              return (
                <div
                  key={opt}
                  onClick={() => {
                    onPick(opt)
                    setOpen(false)
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 9,
                    padding: '7px 9px',
                    borderRadius: 6,
                    cursor: 'pointer',
                    color: active ? C.textHi : C.body,
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = C.hover)}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                >
                  <span style={{ flex: 1, fontSize: 12.5 }}>{opt}</span>
                  {active && (
                    <span style={{ display: 'flex', color: C.accent, flex: 'none' }}>
                      <Icon name="check" size={14} />
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

export function PaneHeader({
  session,
  active,
  index,
}: {
  session: Session
  active: boolean
  /** Which split this header belongs to; -1 for a browser pane parked offscreen. */
  index: number
}): React.JSX.Element {
  // The surface has to match, the same way Sidebar's row checks it: `editingId` is
  // global, and a browser pane parked offscreen still has a header — without this,
  // renaming from the sidebar would mount an autofocused input out of sight and
  // take the keyboard with it.
  const editing = useStore((s) => s.editingId === session.id && s.editingWhere === 'pane')
  const startEdit = useStore((s) => s.startEdit)
  const setConfirm = useStore((s) => s.setConfirm)
  const openSession = useStore((s) => s.openSession)
  const showTranscript = useStore((s) => !!s.transcripts[session.id])
  const toggleTranscript = useStore((s) => s.toggleTranscript)
  const closePane = useStore((s) => s.closePane)
  // A parked browser pane has a header but no split, so there is nothing to close.
  const canClosePane = useStore((s) => s.panes.length > 1 && index >= 0)
  // Settings → PROJECT EDITOR. An empty command is how the button is turned off.
  const projectEditor = useStore((s) => s.settings?.projectEditor)
  const inputRef = useRef<HTMLInputElement>(null)

  const isClaude = session.kind === 'claude'
  const m = session.metrics

  const commit = () => {
    const v = inputRef.current?.value.trim()
    if (v) void window.terminator.renameSession(session.id, v)
    startEdit(null)
  }

  const toggleMode = () => {
    void window.terminator.setMode(session.id, session.mode === 'readonly' ? 'normal' : 'readonly')
  }

  // Leaving the conversation hands the keyboard back to the terminal, which the
  // view had taken it from so nothing could be typed into a covered pane.
  const toggleView = () => {
    toggleTranscript(session.id)
    if (showTranscript) registry.focus(session.id)
  }

  // Inject a /model|/effort change into the live session and optimistically reflect
  // it in the header. Claude only re-runs its statusLine (our metrics source) after
  // an assistant message, not after these slash commands, so without this the header
  // value would stay stale until the next turn. The next statusLine report corrects it.
  //
  // Only into an idle session, as `terminator model` does it (scripting.ts): this is
  // typing and Enter, and a permission dialog would read that Enter as its answer.
  const canPick = session.alive && session.status === 'idle'
  const pickMetric = (kind: 'model' | 'effort', opt: string) => {
    if (!canPick) return
    window.terminator.writePty(session.id, `/${kind} ${opt}\r`)
    const store = useStore.getState()
    const cur = store.sessions[session.id]
    if (cur) store.upsert({ ...cur, metrics: { ...cur.metrics, [kind]: opt } })
  }

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '11px 14px',
        borderBottom: `1px solid ${C.border}`,
        background: active ? C.paneHeaderActive : C.paneHeader,
      }}
    >
      <span style={dotStyle(session.status, 9)} />

      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 3 }}>
          {editing ? (
            <input
              ref={inputRef}
              defaultValue={session.name}
              autoFocus
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit()
                else if (e.key === 'Escape') startEdit(null)
              }}
              style={{
                background: ink(0.06),
                border: `1px solid ${accentA(0.45)}`,
                borderRadius: 5,
                color: C.textMax,
                font: 'inherit',
                fontSize: 14.5,
                fontWeight: 600,
                padding: '2px 7px',
                outline: 'none',
                maxWidth: 300,
              }}
            />
          ) : (
            <span
              onDoubleClick={() => startEdit(session.id)}
              title="Double-click to rename"
              style={{
                fontSize: 14.5,
                fontWeight: 600,
                color: C.textMax,
                borderBottom: '1px solid transparent',
                cursor: 'text',
                whiteSpace: 'nowrap',
              }}
            >
              {session.name}
            </span>
          )}
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '2px 8px',
              borderRadius: 20,
              fontSize: 11,
              fontWeight: 600,
              color: STATUS_COLORS[session.status],
              background: ink(0.05),
            }}
          >
            <span style={dotStyle(session.status, 6)} />
            {STATUS_LABELS[session.status]}
          </span>
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            fontSize: 11.5,
            color: C.muted,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          }}
        >
          <RuntimeChip runtime={session.runtime} />
          <span>{session.projectName}</span>
          <span style={{ color: C.faint2 }}>/</span>
          <span>{session.branch}</span>
          <span style={{ color: C.faint2 }}>·</span>
          <span>{session.activity}</span>
          {!!session.branchedFrom && (
            <>
              <span style={{ color: C.faint2 }}>·</span>
              <span
                onClick={() => session.parentId && openSession(session.parentId)}
                title={
                  session.parentId
                    ? `Branched from ${session.branchedFrom} — click to open it`
                    : `Branched from ${session.branchedFrom} (since removed)`
                }
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  color: C.accentSoft,
                  cursor: session.parentId ? 'pointer' : 'default',
                }}
              >
                <Icon name="branch" size={11} />
                from {session.branchedFrom}
                {session.branchPoint !== undefined &&
                  (session.branchPoint > 0 ? ` · after prompt ${session.branchPoint}` : ' · from the start')}
              </span>
            </>
          )}
        </div>
      </div>

      {isClaude && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 18, flex: 'none' }}>
            <Metric label="MODEL">
              <MetricPicker
                value={m?.model ?? '—'}
                options={MODEL_OPTIONS}
                isActive={(opt) => !!m?.model && m.model.toLowerCase().includes(opt)}
                disabled={!canPick}
                onPick={(opt) => pickMetric('model', opt)}
                prefix={<span style={{ ...dotStyle('idle', 6), background: C.accent, animation: undefined }} />}
              />
            </Metric>
            <Metric label="EFFORT">
              <MetricPicker
                value={m?.effort ?? '—'}
                options={EFFORT_LEVELS}
                isActive={(opt) => m?.effort?.toLowerCase() === opt}
                disabled={!canPick}
                onPick={(opt) => pickMetric('effort', opt)}
              />
            </Metric>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: 108 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 9, letterSpacing: 0.6, color: C.dim, fontWeight: 700 }}>CONTEXT</span>
                <span style={{ fontSize: 9, color: C.muted }}>
                  {m?.contextPct != null ? `${Math.round(m.contextPct)}%` : '—'}
                </span>
              </div>
              <span style={{ fontSize: 12, color: C.textStrong, whiteSpace: 'nowrap' }}>
                {m?.contextTokens != null ? `${(m.contextTokens / 1000).toFixed(1)}k tokens` : '—'}
              </span>
              <div style={{ height: 3, borderRadius: 2, background: ink(0.1), overflow: 'hidden' }}>
                <div
                  style={{
                    height: '100%',
                    width: `${Math.min(100, m?.contextPct ?? 0)}%`,
                    background: C.accent,
                  }}
                />
              </div>
            </div>
          </div>
          <div style={{ width: 1, height: 34, background: ink(0.08), flex: 'none' }} />
        </>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
        {isClaude && (
          <button
            onClick={toggleMode}
            title={session.mode === 'readonly' ? 'Read-only — click to allow edits' : 'Switch to read-only'}
            style={iconBtn({ color: session.mode === 'readonly' ? C.accentSoft : C.textSubtle })}
          >
            <Icon name={session.mode === 'readonly' ? 'lock' : 'unlock'} size={15} />
          </button>
        )}
        {isClaude && (
          <button
            onClick={toggleView}
            title={showTranscript ? 'Back to the live terminal' : 'Read this conversation, with copy buttons on every code block'}
            style={iconBtn(
              showTranscript
                ? { color: C.accentSoft, borderColor: C.accentBorder, background: C.accentBg }
                : undefined,
            )}
          >
            <Icon name={showTranscript ? 'terminal' : 'note'} size={15} />
          </button>
        )}
        <button onClick={() => void window.terminator.openInFolder(session.id)} title="Open folder in file manager" style={iconBtn()}>
          <Icon name="folder" size={15} />
        </button>
        <button onClick={() => void window.terminator.openGitGui(session.id)} title="Open folder in git tool" style={iconBtn()}>
          <Icon name="git" size={15} />
        </button>
        {!!projectEditor?.command.trim() && (
          <button
            onClick={() => void openProjectEditor(session.id)}
            title={`Open folder in ${editorLabel(projectEditor)}`}
            style={iconBtn()}
          >
            <Icon name="editor" size={15} />
          </button>
        )}
        <button
          onClick={() => setConfirm({ kind: 'close', id: session.id, name: session.name })}
          title="Close session"
          style={iconBtn()}
        >
          <Icon name="power" size={15} />
        </button>
        {/* Deliberately set apart from the power button next to it. That one
            stops the process and asks first; this one only takes the pane off
            the screen and is instant. Two buttons that both say "close" have to
            be told apart at a glance, so they don't sit in the same cluster. */}
        {canClosePane && (
          <>
            <div style={{ width: 1, height: 20, background: ink(0.08), flex: 'none', margin: '0 2px' }} />
            <button
              onClick={() => closePane(index)}
              title="Close this pane (the session keeps running)"
              style={iconBtn()}
            >
              <Icon name="close" size={15} />
            </button>
          </>
        )}
      </div>
    </div>
  )
}
