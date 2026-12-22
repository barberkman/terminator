import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { FONT } from '../theme'
import { type ThemePalette, themeById } from '../../shared/themes'
import { useStore } from '../state/store'
import { attachClipboardImage, attachPaths } from '../attach'
import * as links from './links'
import * as chips from './image-chips'
import { IS_MAC, primaryMod } from '../shortcuts'

// One persistent xterm Terminal per session, alive for the session's lifetime
// regardless of which pane (if any) currently shows it. Hidden terminals are
// parked in an offscreen holder so their buffer/scrollback survive layout
// changes. Terminal bytes are written here imperatively, never through React.

interface Entry {
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
}

const entries = new Map<string, Entry>()
let holder: HTMLDivElement | null = null
let wired = false

// Terminal font family is configurable in Settings; size scales with the global
// UI zoom (so the intrinsic xterm size stays fixed and zoom magnifies everything).
const BASE_FONT_SIZE = 13
let curFontFamily = FONT

/**
 * xterm parses colours in JS for its renderer, so unlike the app chrome it can't
 * read the theme's CSS variables — it needs the literal palette. Cursor and
 * selection used to be derived here; they're palette tokens now, derived from the
 * accent and the background exactly as this did, so a theme that says nothing
 * about them still paints the way it always has — and one that does say something
 * (a published palette usually does) is finally able to.
 */
function xtermTheme(p: ThemePalette): ITheme {
  return {
    background: p.bg,
    foreground: p.text,
    cursor: p.cursor,
    cursorAccent: p.cursorText,
    selectionBackground: p.selection,
    ...p.ansi,
  }
}

let curTheme: ITheme = xtermTheme(themeById(undefined))

/** Repaint every live terminal — including the ones parked offscreen. */
export function setTheme(p: ThemePalette): void {
  curTheme = xtermTheme(p)
  for (const e of entries.values()) {
    e.term.options.theme = curTheme
  }
}

/** Link behaviour comes from Settings; the provider reads it on every hover. */
export const setLinkSettings = links.setLinkSettings

let curOptionAsMeta = false

/** Settings → Option key as Meta (macOS only; xterm ignores it elsewhere). */
export function setOptionAsMeta(on: boolean): void {
  curOptionAsMeta = on
  for (const e of entries.values()) e.term.options.macOptionIsMeta = on
}

export function setFontFamily(family: string): void {
  curFontFamily = family || FONT
  for (const e of entries.values()) {
    e.term.options.fontFamily = curFontFamily
  }
  refitVisible()
}

/** Refit all on-screen terminals (after a font-family or UI-zoom change). */
export function refitVisible(): void {
  for (const [id, e] of entries) {
    if (e.host.parentElement && e.host.parentElement !== holder) {
      try {
        e.fit.fit()
      } catch {
        // not measurable yet
      }
      window.terminator.resizePty(id, e.term.cols, e.term.rows)
    }
  }
}

function ensureHolder(): HTMLDivElement {
  if (!holder) {
    holder = document.createElement('div')
    holder.style.cssText =
      'position:absolute;left:-99999px;top:0;width:900px;height:600px;overflow:hidden;'
    document.body.appendChild(holder)
  }
  return holder
}

function wireGlobalStreams(): void {
  if (wired) return
  wired = true
  window.terminator.onPtyData((p) => {
    entries.get(p.id)?.term.write(p.data)
  })
  window.terminator.onPtyExit((p) => {
    entries.get(p.id)?.term.write('\r\n\x1b[2m── process exited ──\x1b[0m\r\n')
  })
  // A relaunch (mode switch, or Relaunch from a context menu) restarts the pty;
  // clear the terminal so the resumed Claude TUI draws into a clean buffer, and
  // return keyboard focus to it so the user can type immediately. Only when it's
  // actually on screen: a session relaunched from the sidebar may be parked in
  // the offscreen holder, and focusing that would take the keyboard nowhere.
  window.terminator.onPtyReset((id) => {
    const e = entries.get(id)
    if (!e) return
    e.term.reset()
    if (e.host.parentElement && e.host.parentElement !== holder) {
      requestAnimationFrame(() => focus(id))
    }
  })
}

export function getOrCreate(id: string): Entry {
  wireGlobalStreams()
  const existing = entries.get(id)
  if (existing) return existing

  const term = new Terminal({
    fontFamily: curFontFamily,
    fontSize: BASE_FONT_SIZE,
    lineHeight: 1.0,
    cursorBlink: true,
    scrollback: 8000,
    allowProposedApi: true,
    theme: curTheme,
    // macOS. Option+click selects even while a program has mouse reporting on
    // (vim, htop, tmux) — Shift+click does that elsewhere, but not on a Mac.
    macOptionIsMeta: curOptionAsMeta,
    macOptionClickForcesSelection: true,
    // Right-click is the copy gesture here (below); xterm's own Mac default would
    // select the word under the pointer straight after the copy cleared it.
    rightClickSelectsWord: false,
  })
  // OSC 8 hyperlinks — text a program explicitly marked as a link. Detection of
  // plain URLs in output is a link provider, registered in attachLinks below.
  term.options.linkHandler = links.oscLinkHandler(id, term)
  const fit = new FitAddon()
  term.loadAddon(fit)

  const host = document.createElement('div')
  host.style.cssText = 'width:100%;height:100%;'
  ensureHolder().appendChild(host)
  term.open(host)

  // Disable auto copy-on-select: on Linux, xterm registers a mouse selection to the
  // OS primary-selection buffer by writing it into the hidden textarea and calling
  // select() (enabling middle-click paste). Neutralise that select() so selecting
  // text never auto-copies — copying stays explicit via Ctrl/Cmd+C below. Our
  // copy/paste don't rely on the textarea, and no native context menu uses it.
  if (term.textarea) {
    const ta = term.textarea
    ta.select = () => {
      ta.value = ''
    }
  }

  term.onData((d) => window.terminator.writePty(id, d))

  /** Copy the selection to the clipboard; false when nothing was selected. */
  const copySelection = (): boolean => {
    if (!term.hasSelection()) return false
    window.terminator.clipboardWrite(term.getSelection())
    term.clearSelection()
    return true
  }

  // Shift+Enter: start a new line in Claude's prompt instead of submitting it.
  // xterm encodes Shift+Enter as a bare CR — the same byte as plain Enter, so
  // Claude can't tell them apart. ESC+CR is what Alt+Enter already produces and
  // what Claude's /terminal-setup makes other terminals send for Shift+Enter.
  // Shell sessions keep the default, where Shift+Enter runs the command.
  // Copy/paste: Ctrl/Cmd+C copies the selection (and otherwise passes ^C through
  // as SIGINT); Ctrl/Cmd+V pastes — an image if the clipboard holds one (a
  // screenshot is the common case), otherwise text exactly as before. Add Shift to
  // force the text side of that fork: Ctrl/Cmd+Shift+V never attaches, which is
  // the way out when the clipboard carries both (copying from a spreadsheet, say).
  // Returning false stops xterm from sending the key.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true
    if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (useStore.getState().sessions[id]?.kind !== 'claude') return true
      // preventDefault as well as returning false: returning false only stops
      // xterm's own key handling, and the browser would still type the Enter into
      // xterm's hidden textarea, which it forwards as a second, bare CR.
      e.preventDefault()
      window.terminator.writePty(id, '\x1b\r')
      return false
    }
    // Cmd alone on macOS: Ctrl+C there is always the interrupt, Ctrl+V the program's.
    if (!primaryMod(e) || e.altKey) return true
    const k = e.key.toLowerCase()
    if (k === 'c') {
      if (copySelection()) {
        // So macOS's Edit menu doesn't copy again after the selection is cleared.
        e.preventDefault()
        return false
      }
      return true // no selection → let ^C reach the shell (interrupt)
    }
    if (k === 'v') {
      // preventDefault stops the browser's native paste into xterm's textarea;
      // without it both that and the manual paste below fire (pasting twice).
      e.preventDefault()
      // Files copied in Finder go in as files, the way a drop does (macOS).
      const files = e.shiftKey ? [] : window.terminator.clipboardFilePaths()
      if (files.length) {
        void attachPaths(id, files)
        return false
      }
      if (!e.shiftKey && window.terminator.clipboardHasImage()) {
        void attachClipboardImage(id)
        return false
      }
      const text = window.terminator.clipboardRead()
      if (text) term.paste(text)
      return false
    }
    return true
  })

  // Link detection, and the press tracking that tells a click from a selection.
  // Registered before the right-click handler below so a press is recorded (and
  // any open link menu dismissed) before anything else acts on it.
  links.attachLinks(id, term, host)
  // So a pasted image's `[Image #N]` chip can be traced back to its file.
  chips.track(id, term)

  // Right-click copies the selection, same as Ctrl/Cmd+C. Capture phase so xterm
  // never sees the button — it would otherwise report it to a mouse-tracking child
  // app or (on macOS) select the word under the cursor. With nothing selected the
  // event is left untouched so those apps still get their right-click (unless it
  // lands on a link, which offers the other browsers instead). Stopping
  // propagation also hides it from React's root listener, so re-apply the focus
  // TerminalView's onMouseDown would have given the terminal.
  host.addEventListener(
    'mousedown',
    (e) => {
      // Ctrl+click is the right-click on a Mac — the one a trackpad without a
      // second button has — and arrives as a left button with Ctrl held.
      const right = e.button === 2 || (IS_MAC && e.button === 0 && e.ctrlKey)
      if (!right) return
      if (copySelection()) {
        e.preventDefault()
        e.stopPropagation()
        term.focus()
        return
      }
      // Nothing selected, but the pointer is on a link: offer the browsers that
      // aren't the default. Everywhere else right-click still falls through to
      // the program in the pane.
      if (links.openMenuForHovered(e)) {
        e.preventDefault()
        e.stopPropagation()
      }
    },
    true,
  )
  host.addEventListener('contextmenu', (e) => e.preventDefault())

  const entry: Entry = { term, fit, host }
  entries.set(id, entry)
  return entry
}

/** Move a session's terminal into a visible pane element and size it. */
export function attach(id: string, parent: HTMLElement): void {
  const e = getOrCreate(id)
  if (e.host.parentElement !== parent) parent.appendChild(e.host)
}

/** Park a terminal offscreen (keeps it alive + receiving output). */
export function detach(id: string): void {
  const e = entries.get(id)
  if (e) ensureHolder().appendChild(e.host)
}

/** Fit to current container and push the new size to the PTY. */
export function refit(id: string): { cols: number; rows: number } {
  const e = entries.get(id)
  if (!e) return { cols: 80, rows: 24 }
  try {
    e.fit.fit()
  } catch {
    // container not measurable yet
  }
  window.terminator.resizePty(id, e.term.cols, e.term.rows)
  return { cols: e.term.cols, rows: e.term.rows }
}

export function focus(id: string): void {
  // Under the conversation view the terminal is covered, and the keyboard is the
  // composer's (ConversationView): typing here would go to a program you can't see,
  // and a permission dialog on it would take a digit or Enter as its answer.
  if (useStore.getState().transcripts[id]) return
  entries.get(id)?.term.focus()
}

export function size(id: string): { cols: number; rows: number } {
  const e = entries.get(id)
  return e ? { cols: e.term.cols, rows: e.term.rows } : { cols: 80, rows: 24 }
}

export function dispose(id: string): void {
  const e = entries.get(id)
  if (!e) return
  // The tooltip lives inside the terminal's own element; the menu doesn't.
  links.closeMenu()
  links.hideTooltip()
  chips.forget(id)
  try {
    e.term.dispose()
  } catch {
    // ignore
  }
  e.host.remove()
  entries.delete(id)
}
