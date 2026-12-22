// Filesystem service for Editor sessions. All access is scoped to a session's
// project root (resolved in main from the session id — never trusted from the
// renderer). Directory watching drives the "pick up external changes" feature.
//
// Path identity: every path is resolved lexically (resolve + ~expansion, NO
// symlink resolution) so the strings the renderer builds by joining match the
// strings we emit. Symlink-escape is guarded separately with realpath.

import {
  existsSync,
  promises as fsp,
  realpathSync,
  statSync,
  watch,
  type Dirent,
  type FSWatcher,
} from 'node:fs'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { BrowserWindow } from 'electron'
import { Channels } from '../shared/channels'
import type { DirEntry, FileBytesResult, FileListResult, FileReadResult, FsChange } from '../shared/types'
import { parseWslUnc } from '../shared/wsl-path'
import { wslExec } from './wsl'

const pExecFile = promisify(execFile)

/** Files larger than this are refused (returned as `tooLarge`, not read). */
const MAX_BYTES = 2 * 1024 * 1024
/**
 * The same for a raw read (a PDF pane's document). Far larger, because nobody is
 * going to type into it — but still a ceiling, since the whole file crosses IPC
 * as one buffer.
 */
const MAX_RAW_BYTES = 256 * 1024 * 1024
/** Trailing-debounce window for coalescing watcher events, per path. */
const DEBOUNCE_MS = 120
/** How long a self-write suppresses its own watcher echo. */
const SELF_WRITE_MS = 800
/**
 * How often a polled directory is looked at. Polling is what a WSL session's files
 * get (see `pollDir`), so this is how long an edit Claude makes there takes to show.
 */
const POLL_MS = 1000
/** A polled write is only seen on the next tick, so its echo has to be suppressed for longer. */
const SELF_WRITE_POLLED_MS = POLL_MS * 2 + 500
/** Our atomic-write temp suffix — skipped in tree/file change detection. */
const TMP_RE = /\.\d+\.tmp$/
/** Most files `listFiles` hands Quick Open; past this it says the list is truncated. */
const MAX_LISTED = 50_000
/** How long `git ls-files` gets before Quick Open walks the tree instead. */
const GIT_LIST_MS = 15_000
/** How long the walk gets before it stops and says the list is truncated. */
const WALK_MS = 10_000
/** Directories the walk never enters: version-control internals and installed dependencies. */
const WALK_SKIP = new Set(['.git', '.hg', '.svn', 'node_modules'])
/** Finder's folder-view state, which it leaves in every folder it opens: never a file anyone means. */
const isFinderLitter = (name: string): boolean => name === '.DS_Store'
/**
 * Tracked files plus untracked ones `.gitignore` doesn't exclude, NUL-separated.
 * `core.fsmonitor` off because it names a program for git to run, and a project's
 * own config can set it.
 */
const GIT_LIST = ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard']

let mainWindow: BrowserWindow | null = null

export function setWindow(w: BrowserWindow): void {
  mainWindow = w
}

function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

/** Absolute, ~-expanded, lexically-normalized (symlinks NOT resolved). */
function toAbs(p: string): string {
  return resolve(expandHome(p))
}

/**
 * Absolute files that are open for editing right now, allowed through the root
 * check below. There is one caller: a Ctrl+G prompt hand-off, whose file Claude
 * wrote into the system temp dir — outside every session root by definition, and
 * so unreachable by `safe` no matter which Editor pane shows it.
 *
 * Narrow on purpose. An entry is one exact absolute path, put here by a request
 * that carried the report server's token, and taken out again the moment that
 * edit ends — prompt-edit.ts owns both halves and funnels every way an edit can
 * end through one of them. It grants nothing about the folder the file sits in,
 * and nothing about any other file.
 */
const granted = new Set<string>()

/** The absolute form of a path, as `safe` below would compute it. */
export function absPath(p: string): string {
  return toAbs(p)
}

/** Open one absolute file to the editor until `revokePath`. Returns its abs form. */
export function grantPath(p: string): string {
  const abs = toAbs(p)
  granted.add(abs)
  return abs
}

export function revokePath(p: string): void {
  granted.delete(toAbs(p))
}

/**
 * Resolve `target` against the session root and confirm containment.
 * Returns the absolute path, or null if it escapes the root. Lexical containment
 * is the identity check; a best-effort realpath check additionally blocks symlink
 * escapes. `root` is already absolute + ~-free (normalized at session creation).
 */
function safe(root: string, target: string): string | null {
  const absRoot = toAbs(root)
  const abs = resolve(absRoot, expandHome(target))
  // A granted file carries its own permission, and is the one thing that reaches
  // outside the root (see `granted` above). Checked first: it has no containment
  // to prove, and the realpath probe below would only re-litigate it.
  if (granted.has(abs)) return abs
  if (abs !== absRoot && !abs.startsWith(absRoot + sep)) return null
  try {
    const realRoot = realpathSync(absRoot)
    const realTarget = existsSync(abs)
      ? realpathSync(abs)
      : join(realpathSync(dirname(abs)), basename(abs))
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) return null
  } catch {
    // realpath can fail on freshly-removed paths — the lexical check already passed.
  }
  return abs
}

// ---- read / list / write ---------------------------------------------------

export async function listDir(root: string, dir: string): Promise<DirEntry[]> {
  const abs = safe(root, dir)
  if (!abs) return []
  let ents: Dirent[]
  try {
    ents = await fsp.readdir(abs, { withFileTypes: true })
  } catch {
    return []
  }
  const out: DirEntry[] = ents
    .filter((e) => !isFinderLitter(e.name))
    .map((e) => ({ name: e.name, isDir: e.isDirectory() }))
  out.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  })
  return out
}

/**
 * Every file under `root`, for Quick Open: root-relative and `/`-separated, so the
 * renderer joins them onto its root the way the tree builds its paths.
 *
 * `git ls-files` first: it knows what `.gitignore` leaves out, and for a WSL session it
 * runs inside the distro, which is far quicker than listing the share a directory at a
 * time. A walk is the fallback for no git, a folder that isn't a repo, or git failing.
 */
export async function listFiles(
  root: string,
  wsl?: { distro: string; cwd: string },
): Promise<FileListResult> {
  const out = await gitListFiles(toAbs(root), wsl)
  if (out === null) return walkFiles(toAbs(root))
  const seen = new Set<string>()
  // A conflicted file is listed once per stage.
  for (const f of out.split('\0')) {
    if (!f || seen.has(f) || isFinderLitter(f.slice(f.lastIndexOf('/') + 1))) continue
    if (seen.size >= MAX_LISTED) return { files: [...seen], truncated: true }
    seen.add(f)
  }
  return { files: [...seen], truncated: false }
}

/** `git ls-files`' output, or null when git couldn't give one. Never throws. */
async function gitListFiles(root: string, wsl?: { distro: string; cwd: string }): Promise<string | null> {
  try {
    if (wsl) {
      const r = await wslExec(wsl.distro, wsl.cwd, ['git', ...GIT_LIST], { timeoutMs: GIT_LIST_MS })
      return r.code === 0 ? r.stdout : null
    }
    // `-C`, not a `cwd`: on Windows a program is looked for in the child's working
    // directory before PATH, so a `git.exe` in the project would be the one to run.
    const { stdout } = await pExecFile('git', ['-C', root, ...GIT_LIST], {
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      timeout: GIT_LIST_MS,
    })
    return stdout
  } catch {
    return null
  }
}

/**
 * Breadth-first, so a cut-off list still has the files nearest the root. Doesn't follow
 * symlinks (`Dirent.isDirectory()` is false for one, as in `listDir`), so it can neither
 * loop nor leave the root. Async throughout: the first read of a WSL share boots its VM.
 */
async function walkFiles(root: string): Promise<FileListResult> {
  const files: string[] = []
  const dirs = ['']
  const deadline = Date.now() + WALK_MS
  for (let i = 0; i < dirs.length; i++) {
    if (Date.now() > deadline) return { files, truncated: true }
    const rel = dirs[i]
    let ents: Dirent[]
    try {
      ents = await fsp.readdir(rel ? join(root, rel) : root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (!WALK_SKIP.has(e.name)) dirs.push(r)
      } else if (!TMP_RE.test(e.name) && !isFinderLitter(e.name)) {
        if (files.length >= MAX_LISTED) return { files, truncated: true }
        files.push(r)
      }
    }
  }
  return { files, truncated: false }
}

export async function readFile(root: string, path: string): Promise<FileReadResult> {
  const abs = safe(root, path)
  if (!abs) return { ok: false, reason: 'missing' }
  let st
  try {
    st = await fsp.stat(abs)
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (!st.isFile()) return { ok: false, reason: 'missing' }
  if (st.size > MAX_BYTES) return { ok: false, reason: 'tooLarge' }
  const buf = await fsp.readFile(abs)
  // Binary sniff: a NUL byte in the first 8 KB means "don't try to edit this".
  if (buf.subarray(0, 8192).includes(0)) return { ok: false, reason: 'binary' }
  // Only UTF-8 is opened. A lenient decode would put U+FFFD wherever a Windows-1254
  // or Latin-1 file has a letter outside ASCII, and the next save would write those
  // back — over every such letter in the file, not just the lines that were edited.
  // `ignoreBOM` keeps a byte-order mark in the text, so a save writes it back too.
  try {
    return { ok: true, content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf) }
  } catch {
    return { ok: false, reason: 'encoding' }
  }
}

/**
 * A file's raw bytes, for a PDF pane. The same root scoping as `readFile` (a PDF
 * session's root is its one document, wherever that is), but no
 * binary sniff — a PDF is binary by definition — and a far larger cap. Electron
 * structured-clones the Buffer, so it reaches the renderer as a Uint8Array.
 */
export async function readBytes(root: string, path: string): Promise<FileBytesResult> {
  const abs = safe(root, path)
  if (!abs) return { ok: false, reason: 'missing' }
  let st
  try {
    st = await fsp.stat(abs)
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (!st.isFile()) return { ok: false, reason: 'missing' }
  if (st.size > MAX_RAW_BYTES) return { ok: false, reason: 'tooLarge' }
  try {
    return { ok: true, data: await fsp.readFile(abs), mtimeMs: st.mtimeMs }
  } catch {
    // Removed between the stat and the read — a rebuild replacing it, say.
    return { ok: false, reason: 'missing' }
  }
}

/**
 * A regular `.pdf` file, as its absolute path — or null. A relative `path` is
 * resolved against `root`, but not held inside it: a PDF session can show a
 * document from anywhere. What keeps that narrow is that the session can then read
 * that one file and nothing else (see `editorRoot` in ipc.ts), and that it has to
 * be a PDF — which is all any way of opening one offers.
 */
export async function pdfFile(root: string, path: string): Promise<string | null> {
  const abs = resolve(toAbs(root), expandHome(path))
  if (!/\.pdf$/i.test(abs)) return null
  try {
    return (await fsp.stat(abs)).isFile() ? abs : null
  } catch {
    return null
  }
}

export async function writeFile(root: string, path: string, content: string): Promise<void> {
  const abs = safe(root, path)
  if (!abs) throw new Error('path is outside the project root')
  // A file inside WSL is written in place. Replacing it by rename would make a new
  // Linux file with the share's default mode and owner — a script would lose its
  // +x on every save — and that matters more there than atomicity does.
  if (parseWslUnc(abs)) {
    markSelfWrite(abs, SELF_WRITE_POLLED_MS)
    await fsp.writeFile(abs, content, 'utf8')
    return
  }
  markSelfWrite(abs)
  // Atomic temp+rename (same pattern as settings/persistence) so a crash mid-write
  // never leaves a truncated file. Content is written verbatim — callers preserve
  // the file's existing EOL/final-newline so saves don't churn git diffs.
  //
  // The rename replaces a file, so what the old one had that a new one wouldn't is
  // carried across: a symlink is written through to the file it names rather than
  // replaced by a copy, and the mode is kept, so a script stays executable.
  let dest = abs
  let mode: number | undefined
  try {
    dest = await fsp.realpath(abs)
    mode = (await fsp.stat(dest)).mode
  } catch {
    // a new file: nothing to carry across
  }
  const tmp = `${dest}.${process.pid}.tmp`
  try {
    await fsp.writeFile(tmp, content, mode === undefined ? 'utf8' : { encoding: 'utf8', mode })
    await fsp.rename(tmp, dest)
  } catch (e) {
    // A refused rename — the file open elsewhere, on Windows — must not leave the
    // temp file lying in the project.
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

// ---- self-write suppression ------------------------------------------------

const selfWrites = new Map<string, number>()

function markSelfWrite(abs: string, ms = SELF_WRITE_MS): void {
  selfWrites.set(abs, Date.now() + ms)
}

function isSelfWrite(abs: string): boolean {
  const exp = selfWrites.get(abs)
  if (exp == null) return false
  if (Date.now() > exp) {
    selfWrites.delete(abs)
    return false
  }
  return true
}

// ---- watching --------------------------------------------------------------
// One FSWatcher per physical directory (deduped, ref-counted by its interested
// targets). fs.watch is non-recursive on Linux, so a file is watched via its
// parent directory — this also catches atomic temp+rename replaces that swap the
// file's inode (a direct inode watch would go deaf).

interface DirWatch {
  /** An fs.watch watcher, or a poller standing in for one (see `pollDir`). */
  watcher: FSWatcher | Poller | null
  /** basename -> renderer path id, for open files living in this dir. */
  fileIds: Map<string, string>
  /** Renderer path id of this dir when it's an expanded tree node. */
  treeId: string | null
}

interface SessionWatch {
  dirs: Map<string, DirWatch>
  timers: Map<string, NodeJS.Timeout>
}

const watches = new Map<string, SessionWatch>()

function emitChange(c: FsChange): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(Channels.fsChanged, c)
}

function schedule(sw: SessionWatch, key: string, fn: () => void): void {
  const prev = sw.timers.get(key)
  if (prev) clearTimeout(prev)
  sw.timers.set(
    key,
    setTimeout(() => {
      sw.timers.delete(key)
      fn()
    }, DEBOUNCE_MS),
  )
}

function onDirEvent(sessionId: string, absDir: string, filename: string | null): void {
  const sw = watches.get(sessionId)
  const dw = sw?.dirs.get(absDir)
  if (!sw || !dw) return

  const emitFile = (id: string) =>
    schedule(sw, id, () => {
      const abs = toAbs(id)
      if (isSelfWrite(abs)) return
      try {
        if (statSync(abs).isFile()) emitChange({ sessionId, path: id, kind: 'modified' })
      } catch {
        emitChange({ sessionId, path: id, kind: 'removed' })
      }
    })

  if (filename && !TMP_RE.test(filename)) {
    const id = dw.fileIds.get(filename)
    if (id) emitFile(id)
  } else if (!filename) {
    // Some platforms omit the filename — refresh every tracked file in this dir.
    for (const id of dw.fileIds.values()) emitFile(id)
  }

  // Any create/delete/rename inside an expanded dir → re-list just that dir.
  if (dw.treeId && !(filename && TMP_RE.test(filename))) {
    schedule(sw, `dir:${absDir}`, () => emitChange({ sessionId, path: dw.treeId!, kind: 'dir' }))
  }
}

interface Poller {
  close(): void
}

/**
 * The stand-in for fs.watch where there is none. A WSL session's files sit behind the
 * distro's \\wsl.localhost share, where fs.watch doesn't work at all (it throws), so
 * without this an edit Claude made there would never reach an open tab — and saving
 * that tab would quietly write over it.
 *
 * It reports what fs.watch would have, through the same `onDirEvent`, so the debounce,
 * the self-write suppression and the temp-file filter all apply unchanged: a changed
 * listing for an expanded directory, a changed size or mtime (or a disappearance) for
 * an open file. Asynchronous throughout — a share can be slow to answer, and this
 * runs on the main process's thread.
 */
function pollDir(sessionId: string, absDir: string): Poller {
  let listing: string | null = null
  const files = new Map<string, string>()
  let busy = false
  const tick = async (): Promise<void> => {
    const dw = watches.get(sessionId)?.dirs.get(absDir)
    if (!dw || busy) return
    busy = true
    try {
      if (dw.treeId !== null) {
        let sig: string
        try {
          sig = (await fsp.readdir(absDir)).filter((n) => !TMP_RE.test(n)).sort().join('\0')
        } catch {
          sig = '\0gone'
        }
        // '.' is never a tracked file, so this re-lists the directory and nothing else.
        if (listing !== null && sig !== listing) onDirEvent(sessionId, absDir, '.')
        listing = sig
      } else {
        listing = null
      }
      for (const name of [...dw.fileIds.keys()]) {
        let sig: string
        try {
          const st = await fsp.stat(join(absDir, name))
          sig = `${st.mtimeMs}:${st.size}`
        } catch {
          sig = 'gone'
        }
        const before = files.get(name)
        if (before !== undefined && before !== sig) onDirEvent(sessionId, absDir, name)
        files.set(name, sig)
      }
      for (const name of [...files.keys()]) if (!dw.fileIds.has(name)) files.delete(name)
    } finally {
      busy = false
    }
  }
  const timer = setInterval(() => void tick(), POLL_MS)
  // The baseline, taken once the caller has registered this directory (it does so
  // right after this returns), so the first real change is seen on the next tick.
  setTimeout(() => void tick(), 0)
  return { close: () => clearInterval(timer) }
}

function ensureDir(sessionId: string, sw: SessionWatch, absDir: string): DirWatch {
  let dw = sw.dirs.get(absDir)
  if (dw) return dw
  let watcher: FSWatcher | Poller | null = null
  if (parseWslUnc(absDir)) {
    watcher = pollDir(sessionId, absDir)
  } else {
    try {
      const w = watch(absDir, { persistent: false }, (event, fn) =>
        onDirEvent(sessionId, absDir, fn ? fn.toString() : null),
      )
      w.on('error', () => {
        try {
          w.close()
        } catch {
          // already gone
        }
      })
      watcher = w
    } catch {
      // No watching here (some network shares): look instead of listening.
      watcher = pollDir(sessionId, absDir)
    }
  }
  dw = { watcher, fileIds: new Map(), treeId: null }
  sw.dirs.set(absDir, dw)
  return dw
}

function pruneDir(sw: SessionWatch, absDir: string): void {
  const dw = sw.dirs.get(absDir)
  if (!dw) return
  if (dw.treeId === null && dw.fileIds.size === 0) {
    try {
      dw.watcher?.close()
    } catch {
      // ignore
    }
    sw.dirs.delete(absDir)
  }
}

export function watchPath(sessionId: string, root: string, path: string): void {
  const abs = safe(root, path)
  if (!abs) return
  // A path that isn't there is watched as a file, through its folder: that is how a
  // PDF being rebuilt, or a file deleted and written again, is heard coming back.
  let isDir = false
  try {
    isDir = statSync(abs).isDirectory()
  } catch {
    // not there yet
  }
  let sw = watches.get(sessionId)
  if (!sw) {
    sw = { dirs: new Map(), timers: new Map() }
    watches.set(sessionId, sw)
  }
  if (isDir) {
    ensureDir(sessionId, sw, abs).treeId = path
  } else {
    ensureDir(sessionId, sw, dirname(abs)).fileIds.set(basename(abs), path)
  }
}

export function unwatchPath(sessionId: string, root: string, path: string): void {
  const sw = watches.get(sessionId)
  if (!sw) return
  const abs = safe(root, path)
  if (!abs) return
  const asTree = sw.dirs.get(abs)
  if (asTree && asTree.treeId === path) {
    asTree.treeId = null
    pruneDir(sw, abs)
  }
  const parent = dirname(abs)
  const asFile = sw.dirs.get(parent)
  if (asFile && asFile.fileIds.get(basename(abs)) === path) {
    asFile.fileIds.delete(basename(abs))
    pruneDir(sw, parent)
  }
}

export function closeAllForSession(sessionId: string): void {
  const sw = watches.get(sessionId)
  if (!sw) return
  for (const dw of sw.dirs.values()) {
    try {
      dw.watcher?.close()
    } catch {
      // ignore
    }
  }
  for (const t of sw.timers.values()) clearTimeout(t)
  watches.delete(sessionId)
}

export function closeAll(): void {
  for (const id of [...watches.keys()]) closeAllForSession(id)
}
