import { describe, expect, test } from 'bun:test'
import { type AnyNode, LevelNode, WallNode } from '../../schema'
import { initializeWallLayout } from '../../systems/wall/wall-authoring'
import { planWallInsertion, uncoveredWallSegments } from '../../systems/wall/wall-topology'
import { setWallGeometry } from './set-wall-geometry'
import { applyToScratch, structureChangeBatch } from './shared'
import { retypeOutlineBridges, wallsDoubled } from './wall-overlap'

const LEVEL = 'level_overlap'

function scene(...nodes: AnyNode[]): Record<string, AnyNode> {
  const level = LevelNode.parse({ id: LEVEL })
  const own = nodes.map((node) => ({ ...node, parentId: node.parentId ?? LEVEL }) as AnyNode)
  initializeWallLayout(own)
  return Object.fromEntries([level, ...own].map((node) => [node.id, node]))
}
const wall = (id: string, start: [number, number], end: [number, number], extra = {}) =>
  WallNode.parse({ id: `wall_${id}`, start, end, ...extra })
const walls = (nodes: Record<string, AnyNode>) =>
  Object.values(nodes).filter((node): node is WallNode => node.type === 'wall')
const ends = (node: AnyNode | undefined) => {
  const w = node as WallNode
  return [w.start.map((v) => +v.toFixed(6)), w.end.map((v) => +v.toFixed(6))]
}

describe('walls that stand in each other', () => {
  const doubled = (a: WallNode, b: WallNode) => {
    expect(wallsDoubled(b, a)).toBe(wallsDoubled(a, b))
    return wallsDoubled(a, b)
  }

  test('one over the end of another, inside it, or over the whole of it', () => {
    expect(doubled(wall('a', [1, 5], [10, 5]), wall('b', [-2, 5], [3, 5]))).toBe(true)
    expect(doubled(wall('a', [3, 0], [5, 0]), wall('b', [0, 0], [10, 0]))).toBe(true)
    expect(doubled(wall('a', [0, 0], [6, 0]), wall('b', [4, 0], [2, 0]))).toBe(true)
  })

  test('one that only meets the end of another does not', () => {
    expect(doubled(wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [8, 0]))).toBe(false)
  })

  test('a thinner wall face-aligned inside a thicker one does', () => {
    // Outside 0.2 thick on the line z = 0; a partition 0.1 thick, 5 cm in.
    const partition = wall('partition', [2, 0.05], [6, 0.05], { thickness: 0.1 })
    expect(doubled(partition, wall('outside', [0, 0], [8, 0], { thickness: 0.2 }))).toBe(true)
  })

  test('walls side by side, face to face, do not', () => {
    const placed = wall('placed', [0, 0], [6, 0], { thickness: 0.1 })
    expect(doubled(placed, wall('beside', [0, 0.1], [6, 0.1], { thickness: 0.1 }))).toBe(false)
  })
})

describe('outline jogs', () => {
  // A 10 × 6 outline 0.2 thick, a 0.1 partition at x = 5 splitting top and bottom.
  const house = () =>
    scene(
      wall('top1', [0, 0], [5, 0], { thickness: 0.2 }),
      wall('top2', [5, 0], [10, 0], { thickness: 0.2 }),
      wall('right', [10, 0], [10, 6], { thickness: 0.2 }),
      wall('bot1', [10, 6], [5, 6], { thickness: 0.2 }),
      wall('bot2', [5, 6], [0, 6], { thickness: 0.2 }),
      wall('left', [0, 6], [0, 0], { thickness: 0.2 }),
      wall('part', [5, 0], [5, 6], { thickness: 0.1 }),
    )

  test('pushing an outside wall out past a partition makes an outside jog', () => {
    const nodes = house()
    const plan = setWallGeometry(nodes, {
      wallId: 'wall_top1',
      start: [0, -1],
      end: [5, -1],
      mintId: (kind) => `${kind}_jog`,
    })
    const after = applyToScratch(nodes, structureChangeBatch(plan.changes))
    expect(ends(after.wall_jog)).toEqual([
      [5, 0],
      [5, -1],
    ])
    expect((after.wall_jog as WallNode).thickness).toBe(0.2)
    expect((after.wall_part as WallNode).thickness).toBe(0.1)
  })

  test('a jog inside the house keeps the wall it continues', () => {
    const nodes = house()
    const inside = wall('jog', [5, 3], [7, 3], { thickness: 0.1 })
    nodes[inside.id] = { ...inside, parentId: LEVEL } as AnyNode
    retypeOutlineBridges(nodes, 'wall_top1', ['wall_jog'])
    expect((nodes.wall_jog as WallNode).thickness).toBe(0.1)
  })
})

describe('setWallGeometry', () => {
  const move = (nodes: Record<string, AnyNode>, start: [number, number], end: [number, number]) =>
    setWallGeometry(nodes, { wallId: 'wall_w2', start, end, mintId: (kind) => `${kind}_new` })

  test('landing on a wall’s far end closes nothing that carries anything', () => {
    // A room's left wall at x = 3 over a wider room below whose top runs from x = 0.
    const own = () => [
      wall('w2', [3, 0], [3, 5]),
      wall('topRight', [3, 0], [10, 0]),
      wall('belowLeft', [0, 5], [3, 5], { name: 'Porch wall' }),
      wall('belowRight', [3, 5], [10, 5]),
      wall('w3', [0, 10], [0, 5]),
    ]
    // The wall below still ends where the moved one left: it stays, and the moved one meets its end.
    const nodes = scene(...own())
    const plan = move(nodes, [0, 0], [0, 5])
    expect(plan.conflicts).toBeUndefined()
    const after = applyToScratch(nodes, structureChangeBatch(plan.changes))
    for (const w of walls(after))
      expect(Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1])).toBeGreaterThan(0.01)
    expect(ends(after.wall_belowLeft)).toEqual([
      [0, 5],
      [3, 5],
    ])
    expect(ends(after.wall_belowRight)).toEqual([
      [3, 5],
      [10, 5],
    ])
    // With nothing else at that end it is pressed to no length, and goes, whatever its name.
    const alone = scene(...own().filter(({ id }) => id !== 'wall_belowRight'))
    const pressed = move(alone, [0, 0], [0, 5])
    expect(pressed.conflicts).toBeUndefined()
    const left = applyToScratch(alone, structureChangeBatch(pressed.changes))
    expect(left.wall_belowLeft).toBeUndefined()
  })

  test('a move that stretches a wall over another is refused', () => {
    const nodes = scene(
      wall('w2', [3, 0], [3, 5]),
      wall('c', [3, 5], [10, 5]),
      wall('e', [-2, 5], [2, 5]),
    )
    expect(move(nodes, [1, 0], [1, 5]).conflicts?.[0]?.code).toBe('walls-overlap')
  })
})

describe('drawing over a wall', () => {
  test('along part of another, only what it does not cover yet is drawn', () => {
    expect(uncoveredWallSegments([2, 0], [6, 0], [wall('old', [0, 0], [4, 0])])).toEqual([
      [
        [4, 0],
        [6, 0],
      ],
    ])
  })

  test('exactly over another is refused', () => {
    const nodes = scene(wall('old', [0, 0], [4, 0], { thickness: 0.1 }))
    const refused = planWallInsertion(nodes as never, {
      levelId: LEVEL as never,
      start: [0, 0],
      end: [4, 0],
      joinRadius: 0.05,
    })
    expect(refused.ok).toBe(false)
  })
})
