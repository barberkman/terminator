// How an Editor pane spells a file's path.
//
// A tab is identified by its path as a string, so every way of opening a file has to
// arrive at the same string for it. The file tree sets the spelling: its root as main
// gave it (`C:\proj`, or a WSL share), and `/` between everything under that.

/**
 * Join a directory and a child name with a POSIX separator (the app targets Linux).
 * Also how Quick Open builds a file's path, so a file it opens is the same tab the
 * tree's click would be.
 */
export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`
}

/**
 * An absolute path as the tree rooted at `root` would have built it. Main resolves a
 * path printed in a terminal with the platform's own separator (`C:\proj\src\a.ts`),
 * where the tree's click on the same file gives `C:\proj/src/a.ts` — and two strings
 * would be two tabs on one file. A path outside `root` comes back as it was.
 */
export function toTreePath(root: string, abs: string): string {
  const base = root.replace(/[/\\]+$/, '')
  if (!base || !(abs.startsWith(`${base}/`) || abs.startsWith(`${base}\\`))) return abs
  return abs
    .slice(base.length)
    .split(/[/\\]+/)
    .filter(Boolean)
    .reduce(joinPath, root)
}
