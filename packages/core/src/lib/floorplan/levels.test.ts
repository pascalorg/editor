import { expect, test } from 'bun:test'
import type { GeometryContext } from '../../registry/types'
import { type AnyNode, LevelNode, WallNode } from '../../schema'
import { prepareFloorplanLevel } from './levels'

test('a detached floor plan does not enumerate the scene for each wall and refreshes between passes', () => {
  const walls = Array.from({ length: 40 }, (_, i) =>
    WallNode.parse({
      id: `wall_${i}`,
      parentId: 'level_main',
      start: [i, 0],
      end: [i, 1],
    }),
  )
  const level = LevelNode.parse({ id: 'level_main', children: walls.map((w) => w.id) })
  let scans = 0
  const nodes = new Proxy<Record<string, AnyNode>>(
    Object.fromEntries([level, ...walls].map((n) => [n.id, n])),
    {
      ownKeys(target) {
        scans++
        return Reflect.ownKeys(target)
      },
    },
  )
  const ctx = { children: [], siblings: [], parent: level } as unknown as GeometryContext
  function render() {
    const { entries, context } = prepareFloorplanLevel(nodes, level.id)
    const start = scans
    const result = entries
      .filter((n) => n.type === 'wall')
      .map((n) => context(ctx, n).siblings.map((s) => s.id))
    expect(scans - start).toBe(0)
    return result
  }
  expect(render()[0]).toEqual(walls.slice(1).map((w) => w.id))
  nodes[level.id] = { ...level, children: level.children.slice(0, 2) }
  expect(render()).toEqual([[walls[1]!.id], [walls[0]!.id]])
})
