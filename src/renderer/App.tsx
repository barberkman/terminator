import { useEffect } from 'react'
import { UI_BASE_FONT_SIZE, UI_BASE_ICON_SCALE } from '../shared/types'
import { buildGroups, modalOpen, shortcutSlots, sidebarNeighbour, useStore } from './state/store'
import * as registry from './term/registry'
import { Sidebar } from './components/Sidebar'
import { PaneGrid } from './components/PaneGrid'
import { Footer } from './components/Footer'
import { TitleBar } from './components/TitleBar'
import { ConfirmDialog } from './components/ConfirmDialog'
import { NewSessionModal } from './components/NewSessionModal'
import { BranchModal } from './components/BranchModal'
import { RelaunchPrompt } from './components/RelaunchPrompt'
import { SessionContextMenu } from './components/SessionContextMenu'
import { SettingsView } from './components/SettingsView'
import { ThemeEditorView } from './components/ThemeEditorView'
import { NotesView } from './components/NotesView'
import { Toasts } from './components/Toasts'
import { wirePromptEdits } from './promptEdit'
import { IS_MAC, matchesAccelerator, primaryMod, sessionDigitMod } from './shortcuts'
import { C } from './theme'
import { applyThemeFromSettings } from './theme-apply'

export function App(): React.JSX.Element {
  const init = useStore((s) => s.init)
  const setShowNew = useStore((s) => s.setShowNew)
  const toggleSidebar = useStore((s) => s.toggleSidebar)
  const termFont = useStore((s) => s.settings?.terminalFont)
  const optionAsMeta = useStore((s) => s.settings?.optionAsMeta)
  const fontSize = useStore((s) => s.settings?.fontSize)
  const iconScale = useStore((s) => s.settings?.iconScale)
  const sidebarSide = useStore((s) => s.settings?.sidebarSide)
  const linkSettings = useStore((s) => s.settings?.links)
  const settings = useStore((s) => s.settings)

  useEffect(() => {
    void init()
  }, [init])

  // Claude's Ctrl+G, when Settings points it at an Editor pane. Wired for the life
  // of the app rather than to any view: a session can be blocked on one of these
  // with no pane of the editor's on screen at all.
  useEffect(() => wirePromptEdits(), [])

  // Terminal font family → xterm panes.
  useEffect(() => {
    if (termFont) registry.setFontFamily(termFont)
  }, [termFont])

  // Option key as Meta → xterm panes (macOS).
  useEffect(() => {
    registry.setOptionAsMeta(!!optionAsMeta)
  }, [optionAsMeta])

  // Link behaviour → the terminal panes' link provider (browsers, on/off).
  useEffect(() => {
    if (linkSettings) registry.setLinkSettings(linkSettings)
  }, [linkSettings])

  // Global UI size → zoom the whole interface (chrome + terminals).
  useEffect(() => {
    if (fontSize) {
      window.terminator.setZoom(fontSize / UI_BASE_FONT_SIZE)
      registry.refitVisible()
    }
  }, [fontSize])

  // Theme → CSS variables on the root element, plus the xterm and CodeMirror
  // palettes. main.tsx has already applied it once before the first paint; this
  // picks up later changes from Settings.
  useEffect(() => {
    if (settings) applyThemeFromSettings(settings)
  }, [settings?.theme, settings?.customTheme])

  // Icon/button size → CSS variable consumed by Icon + button-box styles (via sz()).
  // Independent of the global zoom; multiplies on top of it. No terminal refit needed.
  useEffect(() => {
    const scale = (iconScale ?? UI_BASE_ICON_SCALE) / UI_BASE_ICON_SCALE
    document.documentElement.style.setProperty('--icon-scale', String(scale))
  }, [iconScale])

  // A file dropped anywhere Electron doesn't expect it makes the window navigate
  // to that file — the app effectively disappears. Panes handle their own drops and
  // stop propagation, so anything reaching here landed on the chrome: swallow it,
  // and say where it should have gone instead of eating it silently.
  useEffect(() => {
    const isFileDrag = (e: DragEvent) =>
      !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')
    const onDragOver = (e: DragEvent) => {
      if (isFileDrag(e)) e.preventDefault()
    }
    const onDrop = (e: DragEvent) => {
      if (!isFileDrag(e)) return
      e.preventDefault()
      useStore.getState().pushToast({
        tone: 'error',
        text: 'Nothing attached',
        sub: 'drop onto a session pane to hand the file to that session',
      })
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!primaryMod(e)) return
      // Don't hijack keys while typing in a terminal (let Ctrl+B/N reach the shell).
      // On macOS these are Cmd+N/B, which never reach a shell anyway.
      const active = document.activeElement as HTMLElement | null
      if (!IS_MAC && active && active.closest('.xterm')) return
      const k = e.key.toLowerCase()
      if (k === 'n') {
        e.preventDefault()
        useStore.getState().closeContextMenu()
        // Pressed in a terminal (macOS): the dialog takes no focus of its own, so
        // the keyboard — Esc included — would stay with the program behind it.
        if (active?.closest('.xterm')) active.blur()
        setShowNew(true)
      } else if (k === 'b') {
        e.preventDefault()
        useStore.getState().closeContextMenu()
        // The top bar has nothing to hide: it already takes no width from the panes.
        if (useStore.getState().settings?.sidebarSide !== 'top') toggleSidebar()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setShowNew, toggleSidebar])

  // Alt+1..9 jumps to the Nth session in grouped order — the same slots the sidebar
  // prints beside each session, so both come from `shortcutSlots`. Alt+Down / Alt+Up
  // step to the next / previous row the sidebar shows, wrapping at the ends
  // (`sidebarNeighbour`). Capture phase + stopPropagation so they fire before xterm
  // forwards the key to the PTY, or CodeMirror moves a line — i.e. they work
  // whatever pane has focus. Alt+Shift+Up/Down is left to the editor, which copies
  // a line with it. Reads fresh store state, so it never needs re-binding.
  //
  // A browser page with focus is the exception: the keydown goes to the guest and
  // never reaches this window, so main catches the same keys there and sends their
  // `code` over (`onSessionKey`). When that switches, focus is taken off the
  // <webview> first — the page may be about to be parked, and a parked guest
  // holding focus would swallow every keystroke after the switch somewhere you
  // can't see. When it doesn't, the page keeps focus.
  useEffect(() => {
    const switchByCode = (code: string, fromGuest = false): boolean => {
      const st = useStore.getState()
      if (modalOpen()) return false // don't switch underneath a modal
      const groups = buildGroups(st.order, st.sessions)
      const digit = /^Digit([1-9])$/.exec(code)
      const target = digit
        ? shortcutSlots(groups)[Number(digit[1]) - 1]
        : code === 'ArrowDown' || code === 'ArrowUp'
          ? sidebarNeighbour(
              groups,
              st.collapsed,
              // The top bar, like the rail, shows every session — a folded group as dots.
              st.sidebarHidden || st.settings?.sidebarSide === 'top',
              st.panes[st.focused] ?? '',
              code === 'ArrowDown' ? 1 : -1,
            )
          : ''
      if (!target) return false
      if (fromGuest) (document.activeElement as HTMLElement | null)?.blur()
      st.openSession(target)
      return true
    }
    const onAltKey = (e: KeyboardEvent) => {
      // The digits take Cmd on macOS, where Option types characters (sessionDigitMod).
      const arrow = e.code === 'ArrowDown' || e.code === 'ArrowUp'
      if (arrow ? !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey : !sessionDigitMod(e)) return
      if (!switchByCode(e.code)) return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onAltKey, true)
    const offSessionKey = window.terminator.onSessionKey((code) => switchByCode(code, true))
    return () => {
      window.removeEventListener('keydown', onAltKey, true)
      offSessionKey()
    }
  }, [])

  // Escape closes the topmost open modal. Bubble phase and only acts when a modal
  // is actually open, so a bare Esc still reaches terminals/vim untouched. The
  // Settings shortcut recorder stops propagation of its own keys (incl. Esc), so
  // recording never leaks here.
  useEffect(() => {
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const st = useStore.getState()
      // Close the highest-stacked overlay by zIndex: ContextMenu(78) > Notes(60) >
      // Confirm(55) > ThemeEditor(52) > Settings/New/Branch/Relaunch(50). The menu normally
      // handles its own Escape (capture phase, so it runs before this and stops
      // propagation); this branch is the fallback for when focus has drifted off
      // the panel. The theme editor sits above Settings, which stays open with its
      // draft intact underneath — so Esc out of it lands you back where you were.
      if (st.contextMenu) st.closeContextMenu()
      else if (st.showNotes) st.setShowNotes(false)
      else if (st.confirm) st.setConfirm(null)
      else if (st.themeEditorFor) st.setThemeEditorFor(null)
      else if (st.showSettings) st.setShowSettings(false)
      else if (st.showNew) st.setShowNew(false)
      else if (st.branchFor) st.setBranchFor(null)
      // Esc on the startup prompt means "not now", same as its Cancel: nothing is
      // relaunched, and every session keeps its own Relaunch where it always was.
      else if (st.relaunchOffer) st.setRelaunchOffer(null)
      // No modal open: leave the key alone. A bare Esc typed at a terminal (or in
      // vim) reaches the program, and in a conversation it does nothing — it used
      // to drop you back to the terminal, which lost your reading for a stray key.
      // The header's terminal button and the view's own Terminal button do that.
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [])

  // Configurable accelerator toggles the Notes overlay. Capture phase + stopPropagation
  // (like Alt+digit) so it fires before xterm forwards the combo to the PTY — i.e. it
  // works even while a terminal is focused. Reads fresh store state, so no re-binding.
  useEffect(() => {
    const onNotesKey = (e: KeyboardEvent) => {
      const st = useStore.getState()
      const accel = st.settings?.notesShortcut ?? ''
      if (!accel || !matchesAccelerator(e, accel)) return
      if (st.showNew || st.showSettings || st.themeEditorFor || st.confirm || st.branchFor || st.relaunchOffer || st.contextMenu) return // don't toggle underneath another modal
      e.preventDefault()
      e.stopPropagation()
      // Opened from a terminal: the overlay takes no focus of its own, so the
      // keyboard — Esc included — would stay with the program behind it.
      const active = document.activeElement as HTMLElement | null
      if (!st.showNotes && active?.closest('.xterm')) active.blur()
      st.setShowNotes(!st.showNotes)
    }
    window.addEventListener('keydown', onNotesKey, true)
    return () => window.removeEventListener('keydown', onNotesKey, true)
  }, [])

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        width: '100%',
        overflow: 'hidden',
        background: C.bg,
      }}
    >
      {(window.terminator.platform === 'win32' || window.terminator.platform === 'darwin') && <TitleBar />}
      <div
        style={{
          display: 'flex',
          flexDirection: sidebarSide === 'top' ? 'column' : sidebarSide === 'right' ? 'row-reverse' : 'row',
          flex: 1,
          minHeight: 0,
          width: '100%',
        }}
      >
        <Sidebar />
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bg }}>
          <PaneGrid />
        </div>
      </div>
      <Footer />
      <SessionContextMenu />
      <ConfirmDialog />
      <NewSessionModal />
      <BranchModal />
      <RelaunchPrompt />
      <SettingsView />
      <ThemeEditorView />
      <NotesView />
      <Toasts />
    </div>
  )
}
