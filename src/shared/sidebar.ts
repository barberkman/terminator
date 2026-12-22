// What the sidebar shows, as data: its groups in order, and the word for each
// status dot. Shared so `terminator list` prints exactly the rows and words the
// window does — the renderer re-exports both from where they used to live.

import type { Session, SessionRuntime, SessionStatus } from './types'
import { groupKey } from './wsl-path'

export interface ProjectGroup {
  /** What the header says. */
  name: string
  /**
   * What the group *is* (see `groupKey`): the name for a Windows project, the name
   * and distro for a WSL one. Collapse state and "the sessions in this group" go by it.
   */
  key: string
  /** Set when the group's project lives inside WSL. */
  runtime?: SessionRuntime
  sessions: Session[]
  /** Nesting depth per session id — a branch sits one level under its parent. */
  depth: Record<string, number>
}

/** What a status dot is called — its tooltip, the pane header, `terminator list`. */
export const STATUS_LABELS: Record<SessionStatus, string> = {
  busy: 'Working',
  waiting: 'Waiting',
  idle: 'Idle',
  error: 'Error',
  closed: 'Closed',
}

/**
 * `order` with `block` — a session and the branches under it — moved to sit just
 * before `targetId`, inside their own group.
 *
 * Only the places the group's sessions already hold are rewritten. A group is
 * drawn where its first session falls in `order` (`buildGroups`), and the sessions
 * of several groups are interleaved there in the order they were made — so lifting
 * the block out and splicing it in at the target would carry the group's first
 * place off with it, and the whole group would jump down the sidebar.
 *
 * `order` itself, unchanged, when the target isn't a session of that group.
 */
export function reorderInGroup(
  order: string[],
  sessions: Record<string, Session>,
  block: string[],
  targetId: string,
): string[] {
  const target = sessions[targetId]
  if (!target || block.includes(targetId)) return order
  const key = groupKey(target)
  const slots = order.flatMap((id, i) => (sessions[id] && groupKey(sessions[id]) === key ? [i] : []))
  const rest = slots.map((i) => order[i]).filter((id) => !block.includes(id))
  const at = rest.indexOf(targetId)
  const members = [...rest.slice(0, at), ...block, ...rest.slice(at)]
  // The block was all in the group, or this isn't a move within it.
  if (at < 0 || members.length !== slots.length) return order
  const next = [...order]
  slots.forEach((slot, i) => (next[slot] = members[i]))
  return next
}

/**
 * Sessions grouped by project, preserving creation order. Takes the stable
 * `order` and `sessions` slices so callers can wrap it in useMemo — returning a
 * fresh array straight from a zustand selector would loop useSyncExternalStore.
 */
export function buildGroups(order: string[], sessions: Record<string, Session>): ProjectGroup[] {
  const groups: ProjectGroup[] = []
  const byKey = new Map<string, ProjectGroup>()
  for (const id of order) {
    const s = sessions[id]
    if (!s) continue
    const key = groupKey(s)
    let g = byKey.get(key)
    if (!g) {
      g = { name: s.projectName, key, runtime: s.runtime, sessions: [], depth: {} }
      byKey.set(key, g)
      groups.push(g)
    }
    g.sessions.push(s)
    // Branches follow their parent in `order`, so one forward pass is enough.
    // Depth is capped so a long chain can't indent a row off the sidebar.
    const parentDepth = s.parentId ? g.depth[s.parentId] : undefined
    g.depth[s.id] = parentDepth === undefined ? 0 : Math.min(parentDepth + 1, 4)
  }
  return groups
}
