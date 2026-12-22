// Asking before unsaved Editor tabs are thrown away with the window.
//
// The edits live in the window's page, so the window is what counts them
// (Channels.editorDirty) and main is what asks: quitting and closing the window are
// main's to stop, and by the time the page could ask, it would be on its way out.

import { dialog, type BrowserWindow } from 'electron'

let dirtyTabs = 0
/** Set once you have said to go ahead, so closing the window and the quit behind it ask once. */
let discardOk = false

/** The window's count of Editor tabs with unsaved edits. */
export function setDirtyTabs(count: unknown): void {
  dirtyTabs = typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0
}

/** Whether the window may go: nothing is unsaved, or you said to lose it. */
export function mayDiscardEdits(win: BrowserWindow | null): boolean {
  if (discardOk || dirtyTabs === 0 || !win || win.isDestroyed()) return true
  const choice = dialog.showMessageBoxSync(win, {
    type: 'warning',
    buttons: ['Quit anyway', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: dirtyTabs === 1 ? 'One file has unsaved changes.' : `${dirtyTabs} files have unsaved changes.`,
    detail: 'They are open in Editor tabs. Quitting discards them.',
  })
  discardOk = choice === 0
  return discardOk
}
