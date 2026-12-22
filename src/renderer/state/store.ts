import { create } from 'zustand'
import {
  isProcessless,
  type AttachedItem,
  type BrowserClearWhat,
  type Session,
  type SessionRuntime,
  type Settings,
  type UsageSnapshot,
  type WslDistro,
} from '../../shared/types'
import { groupKey } from '../../shared/wsl-path'
import { buildGroups, reorderInGroup, type ProjectGroup } from '../../shared/sidebar'
import { type CustomTheme, setCustomThemes as publishThemes } from '../../shared/themes'
import type { IconName } from '../icons'
import * as editor from '../editor/registry'
import { listenForScripts } from '../scripting'
import { type PaneNode, type Side, removeAt, resetSizesAt, resizeAt, splitAt } from './paneTree'

// The sidebar's grouping lives in shared/ so `terminator list` reads it too; kept
// importable from here, where everything else about the sidebar's rows lives.
export { buildGroups, type ProjectGroup }

/**
 * What a context menu was opened on. Sessions are a *list* from the start, even
 * though every call site passes exactly one id today: selecting several rows and
 * acting on them together is a wanted future, and this is the shape that makes it
 * new state feeding the menu rather than a rewrite of every action in it.
 *
 * The first two are things you right-clicked *in* the list. 'app' is the odd one
 * out: a menu about the application rather than anything in it, which the
 * collapsed rail needs because it doesn't render the header buttons that would
 * otherwise be the way to Notes and Settings.
 */
export type MenuTarget =
  | { kind: 'sessions'; ids: string[] }
  | {
      kind: 'project'
      name: string
      path: string
      /** Set for a project inside WSL — a WSL `api` and a Windows `api` are two groups. */
      runtime?: SessionRuntime
    }
  | { kind: 'app' }

export interface ContextMenuState {
  target: MenuTarget
  /** Viewport coordinates of the click that opened it. */
  x: number
  y: number
}

/** Seed values for the New Session dialog when it's opened from a menu. */
export interface NewPrefill {
  projectPath: string
  projectName?: string
  /** Where the project lives — WSL, for a project opened from a WSL session. */
  runtime?: SessionRuntime
}

/**
 * Which surface owns the rename input. `editingId` is global, so without this a
 * session that is both open in a pane and visible in the sidebar would render two
 * autofocused inputs fighting over one name.
 */
export type EditSurface = 'pane' | 'sidebar'

export type ConfirmState =
  | {
      kind: 'close' | 'remove' | 'worktree'
      id: string
      name: string
      /** For a worktree prompt reached via close/remove: also remove the session after. */
      removeAfter?: boolean
    }
  | {
      /**
       * A whole project group, in one prompt. Two kinds on one shape because they
       * are two steps of one answer: 'removeGroup' asks, 'worktreeGroup' is the
       * follow-up the worktrees earn. There is no `removeAfter` flag like the
       * single-session worktree prompt has — this step is only ever reached *from*
       * the removal, so a flag could only ever be true.
       */
      kind: 'removeGroup' | 'worktreeGroup'
      /** The group's name — what the header you right-clicked says. */
      name: string
      /**
       * The group's sessions, in sidebar order, as they were when the menu ran.
       * A snapshot rather than a live query: you right-clicked a group of four,
       * and a session created in that project while you read the prompt is not
       * one of the four. `remove()` shrinks the list as its sessions go.
       */
      ids: string[]
    }
  | {
      /**
       * Dropping the in-app browser's stored data — the one prompt here that isn't
       * about a session. It earns a confirm because it throws away the login the
       * browser pane exists to keep; clearing the cache alone doesn't, and doesn't ask.
       */
      kind: 'browserClear'
      what: Exclude<BrowserClearWhat, 'cache'>
    }
  | {
      /**
       * Closing an Editor tab that has unsaved edits. `sessionId`, not `id`: this is
       * about a file, and the prompts with an `id` are the ones about a session.
       */
      kind: 'closeTab'
      sessionId: string
      path: string
      name: string
    }

/** The prompts about exactly one session — the only ones carrying an `id`. */
export function aboutOneSession(c: ConfirmState): c is Extract<ConfirmState, { id: string }> {
  return c.kind === 'close' || c.kind === 'remove' || c.kind === 'worktree'
}

/**
 * A prompt typed into the conversation view's composer and handed to the pty,
 * waiting to turn up in the session's transcript.
 *
 * It exists because there is no receipt: nothing comes back up a pty to say a
 * prompt was accepted, and the transcript is only read every 700ms — and not at
 * all until Claude finishes the turn a mid-turn message was queued behind. So
 * the message is shown from the moment it is sent and retired when the real
 * record arrives (ConversationView reconciles the two).
 *
 * Kept in the store rather than in the view because going back to the terminal, or
 * to another session, unmounts the view, and a message in flight must not vanish
 * with it.
 */
export interface PendingPrompt {
  /** Ours, never a transcript uuid — these have no id until they land. */
  key: string
  /** Exactly what `sendPrompt` wrote, which is what the transcript is matched against. */
  text: string
  /**
   * The typed message alone, set only when attachment paths were folded in front
   * of it. Needed because the TUI rewrites an image path it recognises into an
   * `[Image #1]` chip, so what lands in the transcript is not what was sent and
   * `text` can never match it — but the words after it still do.
   */
  message?: string
  sentAt: number
  /**
   * Time the session has spent *not busy* since this was sent. A prompt queued
   * behind a long turn is normal and must never be called lost, so the clock
   * only runs while there is nothing to wait for.
   */
  quietMs: number
  state: 'pending' | 'unsure'
}

/**
 * Where you were reading a session's conversation when its view went away — to
 * the terminal, to another session, to another split — so coming back puts you
 * there instead of at the end. No entry means you were following the tail.
 *
 * An item and a place inside it rather than a `scrollTop`: the pane may be a
 * different width when you come back (so everything above has re-wrapped), the
 * Tools toggle is app-wide and may have been flipped elsewhere, and new messages
 * may have arrived. A pixel count survives none of that; an item survives all three.
 */
export interface ReadingSpot {
  /** Transcript id of the item at the top edge of the reading area. */
  itemId: string
  /** How far that item's top sat above the edge, in px. Negative: below it. */
  offset: number
  /** The item's height then, so the offset can be scaled if it has re-wrapped since. */
  height: number
  /** The newest item when you left, so coming back can tell whether more arrived. */
  lastItemId: string | null
  /** "New messages" was already up: there was something below you hadn't seen. */
  behind: boolean
}

/**
 * A folded row in a conversation that you opened. `full` is open with all of its
 * output shown. Only one value, because folding a row drops its output block —
 * "all lines" has never outlived the row being open.
 */
export type RowState = 'open' | 'full'

/**
 * A transient message in the bottom-right corner. The only place the app can tell
 * you an attachment landed (a terminal can't show a thumbnail) — or why it didn't.
 */
export interface ToastItem {
  id: number
  tone: 'ok' | 'error'
  text: string
  sub?: string
  /** data: URL preview of an attached image. */
  thumb?: string
  /** Glyph for a toast that isn't about an attachment. Defaults to the paperclip. */
  icon?: IconName
  /**
   * The attachment this toast can act on — the path main will accept back. Its
   * absence is what makes a card inert rather than disabled: a toast with nothing
   * to open loses the button entirely instead of greying one out, the same bargain
   * the context menu makes by having no `disabled` variant at all.
   *
   * Only a single-item attach sets it. A multi-item one lists names rather than a
   * path, and an error has nothing to point at.
   *
   * `kind` is here to word the label, not to decide anything: main re-reads what's
   * actually on disk before it opens, so this copy is never load-bearing.
   */
  action?: { path: string; kind: AttachedItem['kind'] }
}

/** One sidebar line: a session plus what the branch tree adds around it. */
export interface SidebarRow {
  session: Session
  depth: number
  /** How many branches hang directly off this session. */
  branches: number
  /** True when this session's branches are collapsed out of view. */
  collapsed: boolean
  /** True when a branch hidden under this collapsed session needs attention. */
  hiddenNotified: boolean
}

interface StoreState {
  sessions: Record<string, Session>
  order: string[]
  /**
   * The shape of the splits. Geometry only — it holds no session ids and never
   * renders anything, because the panes themselves must stay a flat,
   * never-reordered child list for the <webview>s' sake (see paneTree.ts and
   * PaneGrid). Its leaves, depth-first, are index-aligned with `panes`:
   * `leafCount(tree) === panes.length` at all times.
   *
   * Not persisted, the same as the old fixed layout wasn't: every launch starts
   * as a single pane. main knows nothing about panes at all.
   */
  tree: PaneNode
  panes: string[]
  /**
   * Who each pane *is*, index-aligned with `panes`: a number handed out when the
   * pane comes into being and kept until it goes, however its index moves. PaneGrid
   * keys the panes by it, so opening a split before yours, or closing one, never
   * hands your pane's component a different session — the terminal, editor or half
   * typed reply you have the keyboard in stays exactly where it is.
   */
  paneKeys: number[]
  /**
   * Sessions put on screen by a script rather than by you: the ones that slide into
   * a pane when a script removes the session that was there (`quietWhenRemoved`).
   * Their panes don't pull the keyboard to themselves the way one you opened does;
   * the mark goes the first time you open, focus or click into one.
   */
  quiet: Record<string, boolean>
  /**
   * The session being dragged out of the sidebar right now, or null.
   *
   * It lives in the store rather than in a module variable because the drop
   * overlay has to *mount* when a drag starts — a pane can't discover a drag
   * crossing it when the pane is a <webview> that swallows drag events, so the
   * overlay goes above everything and is only there while it's needed.
   */
  draggingSessionId: string | null
  /**
   * Browser sessions holding a live pane, in the order they were first shown.
   *
   * A browser pane is the one pane kind that outlives the split it is in: its
   * <webview> dies the moment its element leaves the document, and a dead guest is
   * a page load. So PaneGrid keeps one mounted per entry here, parked offscreen
   * when no split is showing it, until the session is removed.
   *
   * Append-only, and it must stay that way. React moves a keyed child's DOM node
   * when its position among its siblings changes, and to a <webview> a move is a
   * teardown exactly like a re-parent. A list that is only ever appended to and
   * filtered never reorders, so React never moves one. Sorting this "sensibly"
   * would quietly put the reload-on-every-click bug back.
   */
  browserLive: string[]
  focused: number
  collapsed: Record<string, boolean>
  showNew: boolean
  showSettings: boolean
  showNotes: boolean
  /** Id of the custom theme the theme editor is open on, if any. */
  themeEditorFor: string | null
  /** Session whose conversation the branch picker is open for. */
  branchFor: string | null
  /**
   * Sessions the startup prompt is offering to relaunch, in sidebar order. Null
   * whenever the prompt isn't up — which is every run unless `relaunchOnStartup`
   * is on and `init` found something left over from last time.
   */
  relaunchOffer: string[] | null
  /**
   * Sessions whose pane is showing the conversation instead of the terminal.
   * Keyed by session id, not pane index, so the choice follows a session when it
   * moves panes — and the terminal underneath is never torn down either way.
   */
  transcripts: Record<string, boolean>
  /**
   * The session whose find bar is open, or null. One field rather than a flag per
   * pane, because that is the behaviour: a window has one find bar, and opening
   * it somewhere else closes the one you left behind. It also spares the two
   * views that own a bar from drilling "is mine open" through their props.
   *
   * Keyed by session id like `transcripts`, so a bar follows its session when it
   * moves panes rather than staying behind with the pane index.
   */
  findFor: string | null
  /**
   * Whether conversation views draw tool calls, or just the exchange. One flag for
   * the whole app, not one per session: wanting to see what Claude ran is a way of
   * reading, not a property of a particular conversation, and re-flipping it for
   * every pane you glance at is friction with nothing on the other side of it.
   *
   * Thinking is deliberately not governed by this. It was hidden alongside tool
   * calls at first, but a collapsed one-line "Thinking" was never the wall of
   * shell commands the hiding was aimed at — and it is the first thing to appear
   * after a prompt, so hiding it took away the earliest sign of life.
   */
  showTools: boolean
  /** Unsent composer text, so a half-typed message survives a trip to the terminal. */
  drafts: Record<string, string>
  /** Prompts sent from the composer that haven't turned up in the transcript yet. */
  pendings: Record<string, PendingPrompt[]>
  /** Files and images attached to the next message, per session. */
  attachments: Record<string, AttachedItem[]>
  /** Where each conversation was being read when its view went away (see ReadingSpot). */
  readingSpots: Record<string, ReadingSpot>
  /** Rows opened in each conversation: session id → transcript item id → state. */
  rowStates: Record<string, Record<string, RowState>>
  sidebarHidden: boolean
  editingId: string | null
  editingWhere: EditSurface
  confirm: ConfirmState | null
  contextMenu: ContextMenuState | null
  newPrefill: NewPrefill | null
  settings: Settings | null
  /** The user's own themes. Mirrored into shared/themes.ts by `setCustomThemes`. */
  customThemes: CustomTheme[]
  /**
   * Claude's rate-limit windows — one account-wide value, not one per session, so
   * the footer reads the same whichever pane has focus. Null until `init` hydrates it.
   */
  usage: UsageSnapshot | null
  toasts: ToastItem[]
  /**
   * Installed WSL distros, or null until asked. Listing one never boots it, so this
   * is fetched at startup and whenever the New Session dialog opens. Always empty
   * off Windows.
   */
  wslDistros: WslDistro[] | null

  init(): Promise<void>
  upsert(s: Session): void
  remove(id: string): void
  openSession(id: string): void
  openInPane(id: string, index: number): void
  splitPane(id: string, index: number, side: Side): void
  /** A script is about to remove `id`: whatever takes its place on screen arrives quietly. */
  quietWhenRemoved(id: string): void
  closePane(index: number): void
  resizeSplit(path: number[], i: number, fraction: number, min?: number): void
  resetSplit(path: number[]): void
  setDraggingSession(id: string | null): void
  reorderWithinGroup(draggedId: string, targetId: string): void
  focusPane(i: number): void
  toggleGroup(name: string): void
  startEdit(id: string | null, where?: EditSurface): void
  setShowNew(v: boolean, prefill?: NewPrefill): void
  openContextMenu(m: ContextMenuState): void
  closeContextMenu(): void
  setShowSettings(v: boolean): void
  setShowNotes(v: boolean): void
  setThemeEditorFor(id: string | null): void
  setBranchFor(id: string | null): void
  setRelaunchOffer(ids: string[] | null): void
  toggleTranscript(id: string): void
  setFindFor(id: string | null): void
  toggleTools(): void
  setDraft(id: string, text: string): void
  setPendings(id: string, list: PendingPrompt[]): void
  setAttachments(id: string, list: AttachedItem[]): void
  /** Null forgets it: you were following the tail. */
  setReadingSpot(id: string, spot: ReadingSpot | null): void
  /** Null folds the row back up. */
  setRowState(id: string, itemId: string, state: RowState | null): void
  toggleSidebar(): void
  setConfirm(c: ConfirmState | null): void
  setSettings(s: Settings): void
  setCustomThemes(list: CustomTheme[]): void
  setUsage(u: UsageSnapshot): void
  pushToast(t: Omit<ToastItem, 'id'>): void
  dismissToast(id: number): void
  loadWslDistros(force?: boolean): Promise<WslDistro[]>
}

let nextPaneKey = 1
/** Sessions a script is removing, whose pane's next occupant should arrive quietly. */
const quietRemovals = new Set<string>()

/** `quiet` without `id`, or the same object when it wasn't marked — a user action on it. */
function unquiet(quiet: Record<string, boolean>, id: string): Record<string, boolean> {
  if (!quiet[id]) return quiet
  const next = { ...quiet }
  delete next[id]
  return next
}

/**
 * Give any browser session now in a split a pane that outlives the split.
 *
 * Folded into every patch that assigns `panes`, rather than run from an effect
 * afterwards, so the two can never be out of step for even one render — PaneGrid
 * decides which splits to leave to the browser layer by reading this list, and a
 * disagreement would show as a hole where a page should be.
 *
 * Lazy the way term/registry.ts is lazy: a pane appears the first time its session
 * is shown, so a browser session restored from last run but never clicked costs
 * nothing. Returns the list unchanged when there is nothing to add, so switching
 * between two terminals doesn't re-render the grid.
 */
function keepBrowsersAlive(live: string[], panes: string[], sessions: Record<string, Session>): string[] {
  const add = panes.filter((id) => id && sessions[id]?.kind === 'browser' && !live.includes(id))
  return add.length ? [...live, ...add] : live
}

/**
 * What is left of an open prompt once `id` is gone.
 *
 * A prompt about that one session has nothing left to ask and retires. A group
 * prompt *shrinks* instead: its sessions come back one sessionRemoved at a time,
 * so retiring on the first would close the prompt in the middle of the answer it
 * is still giving — it goes only when the last one has. The browser-clear prompt
 * isn't about a session at all, so it survives.
 *
 * Returning `c` itself when nothing matched is load-bearing: `confirm` is
 * subscribed to, and a fresh object per removal would re-render the dialog for a
 * session it never mentioned.
 */
function retireConfirm(c: ConfirmState | null, id: string): ConfirmState | null {
  if (!c || c.kind === 'browserClear') return c
  if (c.kind === 'closeTab') return c.sessionId === id ? null : c
  if (aboutOneSession(c)) return c.id === id ? null : c
  if (!c.ids.includes(id)) return c
  const ids = c.ids.filter((x) => x !== id)
  return ids.length ? { ...c, ids } : null
}

let initialized = false
let nextToastId = 1

/**
 * Whether anything modal is up — a dialog, the notes overlay, a context menu.
 *
 * The question a key handler asks before acting, written out longhand at each one
 * until there were enough of them that forgetting the next overlay in one of them
 * became the likely outcome.
 *
 * Deliberately *not* used by all of them. App.tsx's session-switch and Notes handlers
 * each check a different subset on purpose — the Notes accelerator has to keep
 * working while Notes is open, or it couldn't close it — and folding those into
 * this would be a behaviour change dressed up as tidying. This is the full list,
 * for the handlers that want the full list.
 *
 * Reads the store rather than taking a snapshot, so a handler bound once still
 * sees the truth — the same reason those handlers call `getState()` themselves.
 */
export function modalOpen(): boolean {
  const st = useStore.getState()
  return !!(
    st.showNew ||
    st.showSettings ||
    st.showNotes ||
    st.confirm ||
    st.themeEditorFor ||
    st.branchFor ||
    st.relaunchOffer ||
    st.contextMenu
  )
}

export const useStore = create<StoreState>((set, get) => ({
  sessions: {},
  order: [],
  tree: { kind: 'leaf' },
  panes: [''],
  paneKeys: [0],
  quiet: {},
  draggingSessionId: null,
  browserLive: [],
  focused: 0,
  collapsed: {},
  showNew: false,
  showSettings: false,
  showNotes: false,
  themeEditorFor: null,
  branchFor: null,
  relaunchOffer: null,
  transcripts: {},
  findFor: null,
  showTools: false,
  drafts: {},
  pendings: {},
  attachments: {},
  readingSpots: {},
  rowStates: {},
  sidebarHidden: false,
  editingId: null,
  editingWhere: 'pane',
  confirm: null,
  contextMenu: null,
  newPrefill: null,
  settings: null,
  customThemes: [],
  usage: null,
  toasts: [],
  wslDistros: null,

  async init() {
    if (initialized) return
    initialized = true
    const [list, settings, themes, usage] = await Promise.all([
      window.terminator.listSessions(),
      window.terminator.getSettings(),
      window.terminator.getCustomThemes(),
      // Pulled as well as subscribed to below: this is where the numbers a previous
      // run left on disk come from, and it also covers a report that landed before
      // the subscription existed.
      window.terminator.getUsage(),
    ])
    // main.tsx already published these before the first paint; doing it again is
    // idempotent and keeps the one code path that owns the mirror.
    get().setCustomThemes(themes)
    const sessions: Record<string, Session> = {}
    const order: string[] = []
    for (const s of list) {
      sessions[s.id] = s
      order.push(s.id)
    }
    const panes = order.length ? [order[0]] : ['']
    // Opt-in, and only when there is something to offer: with the setting off, or
    // nothing left over from last time, startup is exactly what it always was.
    const restorable = settings.relaunchOnStartup
      ? order.filter((id) => isRestorable(sessions[id]))
      : []
    set((st) => ({
      sessions,
      order,
      settings,
      panes,
      browserLive: keepBrowsersAlive(st.browserLive, panes, sessions),
      usage,
      relaunchOffer: restorable.length ? restorable : null,
    }))

    void get().loadWslDistros()
    window.terminator.onSessionUpdated((s) => get().upsert(s))
    window.terminator.onSessionRemoved((id) => get().remove(id))
    window.terminator.onNavJump((id) => get().openSession(id))
    window.terminator.onUsageUpdated((u) => get().setUsage(u))
    window.terminator.onSettingsUpdated((s) => get().setSettings(s))
    // Last, once the sessions are in: a script's `terminator new` lands in this
    // layout, so main holds its requests until the window says it's listening.
    listenForScripts()
  },

  upsert(s) {
    set((st) => {
      const isNew = !st.sessions[s.id]
      const sessions = { ...st.sessions, [s.id]: s }
      return {
        sessions,
        order: isNew ? insertInOrder(st.order, sessions, s) : st.order,
      }
    })
  },

  remove(id) {
    // Tear down any editor CodeMirror instances/state for this session (no-op otherwise).
    editor.disposeSession(id)
    set((st) => {
      const sessions = { ...st.sessions }
      delete sessions[id]
      const order = st.order.filter((x) => x !== id)
      // The only exit from the keep-alive list. Skipping it would strand a live
      // <webview> — and the renderer process behind it — with no session left to
      // show it in.
      const stillLive = st.browserLive.filter((x) => x !== id)
      // A pane whose session is gone closes, and its sibling takes the space.
      // It used to backfill from `order` instead, which made sense when panes
      // were fixed furniture you couldn't get rid of — with splits you make
      // yourself, conjuring an unrelated session into the gap is just a layout
      // you didn't ask for.
      //
      // The only pane can't close — there is always exactly one — so it moves to
      // the session nearest the one that went, within the same project: you
      // closed one of a set you were working through, and the empty page would
      // make you go and pick the next yourself. Staying inside the project is
      // what keeps this from being the old backfill. It empties only once the
      // project has nothing left.
      let panes = st.panes.slice()
      const paneKeys = st.paneKeys.slice()
      let tree = st.tree
      let focused = st.focused
      for (let i = panes.length - 1; i >= 0; i--) {
        if (panes[i] !== id) continue
        if (panes.length === 1) {
          panes = [nearestInProject(st.order, st.sessions, id)]
          tree = { kind: 'leaf' }
          focused = 0
          // Shown now, so it has been seen — the same as openSession.
          const next = sessions[panes[0]]
          if (next?.notified) {
            window.terminator.clearNotified(next.id)
            sessions[next.id] = { ...next, notified: false }
          }
        } else {
          panes.splice(i, 1)
          paneKeys.splice(i, 1)
          tree = removeAt(tree, i)
          if (focused > i) focused -= 1
        }
      }
      focused = Math.min(focused, Math.max(0, panes.length - 1))
      // A script removed it: whatever now sits in the focused pane got there on
      // the script's account, and mustn't pull the keyboard to itself.
      let quiet = unquiet(st.quiet, id)
      if (quietRemovals.delete(id)) {
        const now = panes[focused]
        if (now && now !== st.panes[st.focused]) quiet = { ...quiet, [now]: true }
      }
      const transcripts = { ...st.transcripts }
      delete transcripts[id]
      const drafts = { ...st.drafts }
      delete drafts[id]
      const pendings = { ...st.pendings }
      delete pendings[id]
      const attachments = { ...st.attachments }
      delete attachments[id]
      const readingSpots = { ...st.readingSpots }
      delete readingSpots[id]
      const rowStates = { ...st.rowStates }
      delete rowStates[id]
      return {
        sessions,
        order,
        browserLive: keepBrowsersAlive(stillLive, panes, sessions),
        tree,
        panes,
        paneKeys,
        quiet,
        transcripts,
        drafts,
        pendings,
        attachments,
        readingSpots,
        rowStates,
        focused,
        confirm: retireConfirm(st.confirm, id),
        contextMenu:
          st.contextMenu?.target.kind === 'sessions' && st.contextMenu.target.ids.includes(id)
            ? null
            : st.contextMenu,
        editingId: st.editingId === id ? null : st.editingId,
      }
    })
  },

  openSession(id) {
    set((st) => {
      const panes = st.panes.length ? st.panes.slice() : ['']
      const existing = panes.indexOf(id)
      let focused = st.focused
      if (focused >= panes.length) focused = 0
      if (existing >= 0) {
        // Already on screen — just focus its pane.
        focused = existing
      } else {
        // Takes over the focused pane. There is no "find an empty split" case
        // any more: splits are made by dropping a session onto one, so a pane
        // only exists because a session was put in it. Clicking a row means
        // "show me this", not "rearrange my layout" — dropping it on an edge is
        // how you ask for that.
        panes[focused] = id
      }
      const cur = st.sessions[id]
      if (cur?.notified) window.terminator.clearNotified(id)
      const sessions =
        cur && cur.notified ? { ...st.sessions, [id]: { ...cur, notified: false } } : st.sessions
      return {
        panes,
        browserLive: keepBrowsersAlive(st.browserLive, panes, sessions),
        focused,
        sessions,
        quiet: unquiet(st.quiet, id),
        editingId: null,
      }
    })
  },

  /**
   * Put a session in one named split, rather than letting openSession choose. It
   * vacates any other pane holding it first: `remove()`'s backfill assumes a
   * session appears in `panes` at most once, and one xterm host element can only
   * live in one pane anyway.
   */
  openInPane(id, index) {
    set((st) => {
      if (index < 0 || index >= st.panes.length) return {}
      const panes = st.panes.slice()
      const paneKeys = st.paneKeys.slice()
      let tree = st.tree
      let target = index
      const prev = panes.indexOf(id)
      // Vacating *closes* the pane it came from rather than blanking it. Leaving
      // an empty one behind was right when panes were fixed furniture you could
      // not get rid of; now that every pane exists because something was put in
      // it, a blank one is a pane you never asked for and — having no header —
      // no way to close.
      if (prev >= 0 && prev !== index && panes.length > 1) {
        panes.splice(prev, 1)
        paneKeys.splice(prev, 1)
        tree = removeAt(tree, prev)
        if (prev < target) target -= 1
      }
      panes[target] = id
      const cur = st.sessions[id]
      if (cur?.notified) window.terminator.clearNotified(id)
      const sessions =
        cur && cur.notified ? { ...st.sessions, [id]: { ...cur, notified: false } } : st.sessions
      return {
        tree,
        panes,
        paneKeys,
        browserLive: keepBrowsersAlive(st.browserLive, panes, sessions),
        sessions,
        focused: target,
        quiet: unquiet(st.quiet, id),
        editingId: null,
      }
    })
  },

  /**
   * Split the pane at `index` and put `id` in the new half — the drop-on-an-edge
   * action, and the only way a pane comes into being.
   *
   * The vacate step is the fiddly part. A session may appear in `panes` at most
   * once (one xterm host element can only live in one place), so opening one
   * that is already on screen has to close the pane it was in. That shifts every
   * ordinal after it down by one, including possibly the one being split — hence
   * the adjustment rather than splitting first and tidying up after.
   */
  splitPane(id, index, side) {
    const now = get()
    if (index < 0 || index >= now.panes.length) return
    // There is nothing to split: halving an empty pane would leave one half
    // still empty. The only empty pane there can be is the one that stands in
    // for "no sessions open at all", and dropping onto it means fill it.
    if (!now.panes[index]) {
      get().openInPane(id, index)
      return
    }
    set((st) => {
      if (index < 0 || index >= st.panes.length) return {}
      let panes = st.panes.slice()
      const paneKeys = st.paneKeys.slice()
      let tree = st.tree
      let at = index

      const prev = panes.indexOf(id)
      if (prev >= 0) {
        // Already in the pane being split, and there's nowhere for it to come
        // from: closing that pane and splitting it are the same pane.
        if (prev === index) return {}
        panes.splice(prev, 1)
        paneKeys.splice(prev, 1)
        tree = removeAt(tree, prev)
        if (prev < at) at -= 1
      }

      const split = splitAt(tree, at, side)
      panes.splice(split.at, 0, id)
      paneKeys.splice(split.at, 0, nextPaneKey++)
      tree = split.tree

      const cur = st.sessions[id]
      if (cur?.notified) window.terminator.clearNotified(id)
      const sessions =
        cur && cur.notified ? { ...st.sessions, [id]: { ...cur, notified: false } } : st.sessions
      return {
        tree,
        panes,
        paneKeys,
        browserLive: keepBrowsersAlive(st.browserLive, panes, sessions),
        sessions,
        focused: split.at,
        quiet: unquiet(st.quiet, id),
        editingId: null,
      }
    })
  },

  quietWhenRemoved(id) {
    quietRemovals.add(id)
  },

  /**
   * Take a pane off the screen. Its sibling absorbs the space.
   *
   * The session is not touched — it keeps running and stays in the sidebar, the
   * same bargain a browser pane already makes. Closing the last pane leaves the
   * empty one behind rather than no pane at all, because PaneGrid's element has
   * to outlive every session (parked webviews hang from it).
   */
  closePane(index) {
    set((st) => {
      if (index < 0 || index >= st.panes.length) return {}
      if (st.panes.length <= 1) {
        // The last pane empties instead of disappearing.
        return st.panes[0] === '' ? {} : { tree: { kind: 'leaf' }, panes: [''], focused: 0 }
      }
      const panes = st.panes.slice()
      panes.splice(index, 1)
      const paneKeys = st.paneKeys.slice()
      paneKeys.splice(index, 1)
      const tree = removeAt(st.tree, index)
      // Focus follows the pane that took the space: the one now at this index,
      // or the new last pane when the closed one was at the end.
      const focused = Math.min(st.focused > index ? st.focused - 1 : index, panes.length - 1)
      return {
        tree,
        panes,
        paneKeys,
        browserLive: keepBrowsersAlive(st.browserLive, panes, st.sessions),
        focused: Math.max(0, focused),
        editingId: null,
      }
    })
  },

  resizeSplit(path, i, fraction, min) {
    set((st) => {
      const tree = resizeAt(st.tree, path, i, fraction, min)
      return tree === st.tree ? {} : { tree }
    })
  },

  resetSplit(path) {
    set((st) => {
      const tree = resetSizesAt(st.tree, path)
      return tree === st.tree ? {} : { tree }
    })
  },

  setDraggingSession(id) {
    set((st) => (st.draggingSessionId === id ? {} : { draggingSessionId: id }))
  },

  reorderWithinGroup(draggedId, targetId) {
    if (draggedId === targetId) return
    set((st) => {
      const a = st.sessions[draggedId]
      const b = st.sessions[targetId]
      if (!a || !b || !canReorderOnto(a, b)) return {}
      // A session drags its branches along, so subtrees stay contiguous.
      const block = subtreeIds(st.order, st.sessions, draggedId)
      const order = reorderInGroup(st.order, st.sessions, block, targetId)
      if (order === st.order) return {}
      window.terminator.reorderSessions(order)
      return { order }
    })
  },

  focusPane(i) {
    set((st) => {
      // Clicking into a pane a script put there makes it yours, focused or not.
      const quiet = unquiet(st.quiet, st.panes[i] ?? '')
      if (i === st.focused) return quiet === st.quiet ? {} : { quiet }
      return { focused: i, editingId: null, quiet }
    })
  },

  toggleGroup(name) {
    set((st) => ({ collapsed: { ...st.collapsed, [name]: !st.collapsed[name] } }))
  },

  startEdit(id, where = 'pane') {
    set({ editingId: id, editingWhere: where })
  },

  setShowNew(v, prefill) {
    set({ showNew: v, newPrefill: v ? (prefill ?? null) : null })
  },

  openContextMenu(m) {
    // Deliberately touches nothing else: a right-click is not an open, so panes,
    // focus, `notified` and any in-progress rename are all left alone.
    set({ contextMenu: m })
  },
  closeContextMenu() {
    set({ contextMenu: null })
  },
  setShowSettings(v) {
    set({ showSettings: v })
  },
  setShowNotes(v) {
    set({ showNotes: v })
  },
  setThemeEditorFor(id) {
    set({ themeEditorFor: id })
  },
  setBranchFor(id) {
    set({ branchFor: id })
  },
  setRelaunchOffer(ids) {
    set({ relaunchOffer: ids })
  },
  toggleTranscript(id) {
    set((st) => ({ transcripts: { ...st.transcripts, [id]: !st.transcripts[id] } }))
  },
  setFindFor(id) {
    set({ findFor: id })
  },
  toggleTools() {
    set((st) => ({ showTools: !st.showTools }))
  },
  setDraft(id, text) {
    set((st) => ({ drafts: { ...st.drafts, [id]: text } }))
  },
  setPendings(id, list) {
    set((st) => ({ pendings: { ...st.pendings, [id]: list } }))
  },
  setAttachments(id, list) {
    set((st) => ({ attachments: { ...st.attachments, [id]: list } }))
  },
  // Both ignore a session that's gone. Removing one deletes its entries and the
  // commit after that unmounts its view — whose cleanup saves the spot. Without
  // the check that save would put back what `remove` had just taken out.
  setReadingSpot(id, spot) {
    set((st) => {
      if (!st.sessions[id]) return st
      const readingSpots = { ...st.readingSpots }
      if (spot) readingSpots[id] = spot
      else delete readingSpots[id]
      return { readingSpots }
    })
  },
  setRowState(id, itemId, state) {
    set((st) => {
      if (!st.sessions[id]) return st
      const rows = { ...st.rowStates[id] }
      if (state) rows[itemId] = state
      else delete rows[itemId]
      return { rowStates: { ...st.rowStates, [id]: rows } }
    })
  },
  toggleSidebar() {
    set((s) => ({ sidebarHidden: !s.sidebarHidden }))
  },
  setConfirm(c) {
    set({ confirm: c })
  },
  setSettings(s) {
    set({ settings: s })
  },
  /**
   * The store holds the themes so React re-renders on a change; shared/themes.ts
   * holds them so `resolveTheme` can find one by id. Both are set here, so the
   * lookup can never be a step behind what the picker is showing.
   */
  setCustomThemes(list) {
    publishThemes(list)
    set({ customThemes: list })
  },
  setUsage(u) {
    set({ usage: u })
  },
  pushToast(t) {
    // Newest first, and never more than a few on screen at once.
    set((st) => ({ toasts: [{ ...t, id: nextToastId++ }, ...st.toasts].slice(0, 4) }))
  },
  dismissToast(id) {
    set((st) => ({ toasts: st.toasts.filter((t) => t.id !== id) }))
  },
  async loadWslDistros(force) {
    if (window.terminator.platform !== 'win32') {
      set({ wslDistros: [] })
      return []
    }
    let list: WslDistro[] = []
    try {
      list = await window.terminator.wslDistros(force)
    } catch {
      // no WSL, or it didn't answer: the same as none installed
    }
    set({ wslDistros: list })
    return list
  },
}))

/**
 * Whether a session is one the startup prompt can bring back: it has a process
 * behind it (editor and browser sessions have none — they restore immediately
 * usable), it
 * isn't running, and it ran at least once, so starting it is a *re*-start. That
 * last pair is the same test the pane's own Relaunch overlay uses.
 */
export function isRestorable(s: Session | undefined): boolean {
  return !!s && !isProcessless(s.kind) && !s.alive && s.everStarted
}

/** Whether `id` sits anywhere under `ancestorId` in the branch tree. */
function isDescendantOf(id: string, ancestorId: string, sessions: Record<string, Session>): boolean {
  let cur = sessions[id]?.parentId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    if (cur === ancestorId) return true
    seen.add(cur)
    cur = sessions[cur]?.parentId
  }
  return false
}

/**
 * Where a newly arrived session goes in the display order: a branch lands right
 * after its parent's existing subtree (mirroring state.ts, which does the same to
 * the persisted order), anything else at the end.
 */
function insertInOrder(order: string[], sessions: Record<string, Session>, s: Session): string[] {
  const parentId = s.parentId
  if (!parentId) return [...order, s.id]
  const at = order.indexOf(parentId)
  if (at < 0) return [...order, s.id]
  let insert = at + 1
  while (insert < order.length && isDescendantOf(order[insert], parentId, sessions)) insert++
  const next = order.slice()
  next.splice(insert, 0, s.id)
  return next
}

/**
 * A session plus its branches, as the contiguous run they occupy in `order`.
 * Both the main process and `insertInOrder` keep subtrees contiguous.
 */
export function subtreeIds(
  order: string[],
  sessions: Record<string, Session>,
  rootId: string,
): string[] {
  const at = order.indexOf(rootId)
  if (at < 0) return [rootId]
  const ids = [rootId]
  for (let i = at + 1; i < order.length && isDescendantOf(order[i], rootId, sessions); i++) {
    ids.push(order[i])
  }
  return ids
}

/**
 * What the only pane shows once `id` is removed: the next session down in its
 * project group, in sidebar order, or the one above when `id` was the last.
 * '' when it was the project's only session. Takes the slices from *before* the
 * removal, since `id` has to be found to have neighbours.
 */
function nearestInProject(order: string[], sessions: Record<string, Session>, id: string): string {
  const s = sessions[id]
  if (!s) return ''
  const key = groupKey(s)
  const same = order.filter((x) => x === id || (sessions[x] && groupKey(sessions[x]) === key))
  const at = same.indexOf(id)
  if (at < 0) return ''
  return same[at + 1] ?? same[at - 1] ?? ''
}

/**
 * Whether a drag-reorder is allowed: same project group, and siblings under the
 * same parent — dropping a branch outside its parent's subtree would leave the
 * tree unreadable rather than reordered.
 */
export function canReorderOnto(dragged: Session, target: Session): boolean {
  if (groupKey(dragged) !== groupKey(target)) return false
  return (dragged.parentId ?? null) === (target.parentId ?? null)
}

/** How many sessions the switch shortcut can reach: Alt+1 through Alt+9. */
const SHORTCUT_SLOTS = 9

/**
 * The sessions Alt+1..9 switch to, in slot order — index 0 is Alt+1. The
 * shortcut handler and the numbers the sidebar prints both come from here, so a
 * badge can never name a key that lands somewhere else.
 *
 * Slots follow the grouped order whether or not a session is on screen: one
 * hidden under a folded branch or a collapsed project keeps its number, and the
 * sidebar shows a gap (1, 2, 5, 6) rather than renumbering the rows you can see
 * — which would move every shortcut each time you folded something.
 */
export function shortcutSlots(groups: ProjectGroup[]): string[] {
  const ids: string[] = []
  for (const g of groups) {
    for (const s of g.sessions) {
      if (ids.length === SHORTCUT_SLOTS) return ids
      ids.push(s.id)
    }
  }
  return ids
}

/**
 * The session Alt+Down (dir 1) or Alt+Up (dir -1) steps to from `current`: the
 * next row in the sidebar, wrapping at either end. '' when there is nowhere to go.
 *
 * Unlike `shortcutSlots`, this skips what the sidebar isn't showing — sessions in
 * a collapsed project or under a folded branch. A slot number has to stay put
 * while you fold things; a step has to land on a row you can see, or the
 * highlight vanishes and you're somewhere the sidebar can't tell you about. The
 * rail (`railMode`) shows every session, folded or not, so there everything counts.
 *
 * Walks the full grouped order rather than the visible rows alone, so a `current`
 * that is itself hidden — reached with Alt+N — still steps to its nearest visible
 * neighbour. An empty pane ('' or unknown) starts from before the first row.
 */
export function sidebarNeighbour(
  groups: ProjectGroup[],
  collapsed: Record<string, boolean>,
  railMode: boolean,
  current: string,
  dir: 1 | -1,
): string {
  const all = groups.flatMap((g) => g.sessions.map((s) => s.id))
  const visible = new Set(
    railMode
      ? all
      : groups.flatMap((g) => (collapsed[g.key] ? [] : buildRows(g, collapsed).map((r) => r.session.id))),
  )
  const n = all.length
  const at = all.indexOf(current)
  // Not on the list: pretend we're just outside it, so next lands on the first
  // row and previous on the last.
  const from = at >= 0 ? at : dir === 1 ? -1 : n
  for (let i = 1; i <= n; i++) {
    const id = all[(((from + dir * i) % n) + n) % n]
    if (id !== current && visible.has(id)) return id
  }
  return ''
}

/**
 * A project group's visible sidebar lines: sessions whose parents are all
 * expanded, each carrying its branch count and, when collapsed, whether a hidden
 * branch under it needs attention — so the "which session needs me" signal never
 * disappears behind a collapsed subtree.
 */
export function buildRows(group: ProjectGroup, collapsed: Record<string, boolean>): SidebarRow[] {
  const byId = new Map(group.sessions.map((s) => [s.id, s]))
  const children = new Map<string, Session[]>()
  for (const s of group.sessions) {
    if (!s.parentId || !byId.has(s.parentId)) continue
    const list = children.get(s.parentId)
    if (list) list.push(s)
    else children.set(s.parentId, [s])
  }

  const isCollapsed = (id: string): boolean => !!collapsed[branchKey(id)]
  const hiddenUnder = (id: string): boolean => {
    const stack = [...(children.get(id) ?? [])]
    while (stack.length) {
      const s = stack.pop()!
      if (s.notified) return true
      stack.push(...(children.get(s.id) ?? []))
    }
    return false
  }
  const anyAncestorCollapsed = (s: Session): boolean => {
    let cur = s.parentId
    const seen = new Set<string>()
    while (cur && byId.has(cur) && !seen.has(cur)) {
      if (isCollapsed(cur)) return true
      seen.add(cur)
      cur = byId.get(cur)?.parentId
    }
    return false
  }

  const rows: SidebarRow[] = []
  for (const s of group.sessions) {
    if (anyAncestorCollapsed(s)) continue
    const collapsedHere = isCollapsed(s.id)
    rows.push({
      session: s,
      depth: group.depth[s.id] ?? 0,
      branches: children.get(s.id)?.length ?? 0,
      collapsed: collapsedHere,
      hiddenNotified: collapsedHere && hiddenUnder(s.id),
    })
  }
  return rows
}

/** `collapsed` key for a session's branch subtree (project groups key by `groupKey`). */
export function branchKey(id: string): string {
  return `br:${id}`
}
