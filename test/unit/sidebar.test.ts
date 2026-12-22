import { describe, expect, it } from 'vitest'
import { buildGroups, reorderInGroup } from '../../src/shared/sidebar'
import type { Session } from '../../src/shared/types'

const session = (id: string, projectName: string, parentId?: string): Session =>
  ({ id, projectName, parentId }) as Session

const byId = (list: Session[]): Record<string, Session> => Object.fromEntries(list.map((s) => [s.id, s]))

describe('reorderInGroup', () => {
  // Two projects whose sessions were made in turn, so they interleave in `order`.
  const sessions = byId([session('s1', 'P1'), session('t1', 'P2'), session('s2', 'P1'), session('s3', 'P1')])
  const order = ['s1', 't1', 's2', 's3']

  it("moves a group's first session down without moving the group", () => {
    const next = reorderInGroup(order, sessions, ['s1'], 's3')
    expect(next).toEqual(['s2', 't1', 's1', 's3'])
    expect(buildGroups(next, sessions).map((g) => g.name)).toEqual(['P1', 'P2'])
  })

  it('moves a session up', () => {
    expect(reorderInGroup(order, sessions, ['s3'], 's1')).toEqual(['s3', 't1', 's1', 's2'])
  })

  it('carries a session and its branches together', () => {
    const tree = byId([
      session('a', 'P1'),
      session('a1', 'P1', 'a'),
      session('b', 'P1'),
      session('x', 'P2'),
      session('c', 'P1'),
    ])
    expect(reorderInGroup(['a', 'a1', 'b', 'x', 'c'], tree, ['a', 'a1'], 'c')).toEqual(['b', 'a', 'a1', 'x', 'c'])
  })

  it('leaves the order alone when the target is in another group', () => {
    expect(reorderInGroup(order, sessions, ['s1'], 't1')).toBe(order)
  })
})
