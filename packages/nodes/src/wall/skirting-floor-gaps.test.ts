import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  FloorOpeningNode,
  LevelNode,
  SlabNode,
  WallNode,
} from '@pascal-app/core'
import { buildPlainWallGeometry, resolveWallGeometryDependenciesForNodes } from './plain-geometry'

type Ring = [number, number][]
const rect = (x0: number, z0: number, x1: number, z1: number): Ring => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
/** The floor with its far edge taken away between two points of the wall. */
const notched = (x0: number, x1: number): Ring => [
  [-1, -4],
  [8, -4],
  [8, 4],
  [x1, 4],
  [x1, 0.1],
  [x0, 0.1],
  [x0, 4],
  [-1, 4],
]
const wall = WallNode.parse({
  id: 'wall_gallery',
  parentId: 'level_1',
  start: [0, 0],
  end: [6, 0],
  thickness: 0.2,
  height: 2.5,
  skirting: { enabled: true, sides: 'both' },
})

/** How much of the skirting's length a worker builds, given only what the wall hands it. */
function skirting(
  holes: Ring[],
  opening: Partial<FloorOpeningNode> = {},
  level = 'level_1',
  { floor = rect(-1, -4, 8, 4), revision }: { floor?: Ring; revision?: object } = {},
) {
  const building = BuildingNode.parse({ id: 'building_a', children: ['level_0', 'level_1'] })
  const node = FloorOpeningNode.parse({
    id: 'floor-opening_void',
    parentId: 'level_0',
    polygon: rect(20, 20, 21, 21),
    ...opening,
  })
  const slab = SlabNode.parse({
    id: 'slab_a',
    parentId: level,
    polygon: floor,
    holes,
    holeMetadata: holes.map(() => ({ source: 'floor-opening', openingId: node.id })),
  })
  const levels = [0, 1].map((n) =>
    LevelNode.parse({ id: `level_${n}`, parentId: building.id, level: n }),
  )
  const nodes = Object.fromEntries(
    [building, ...levels, slab, node, wall].map((each) => [each.id, each]),
  ) as Record<string, AnyNode>
  const deps = JSON.parse(
    JSON.stringify(resolveWallGeometryDependenciesForNodes(wall, nodes, revision)),
  )
  const { parts } = buildPlainWallGeometry({ node: wall, deps, detail: 'high', depsVersion: 'a' })
  const covered = (side: 'front' | 'back') => {
    const seen = new Set<number>()
    for (const part of parts) {
      if (!part.partId?.toLowerCase().includes('skirting')) continue
      for (let i = 0; i < part.positions.length; i += 9) {
        const at = (axis: number) => [0, 3, 6].map((k) => part.positions[i + k + axis]!)
        if (Math.sign(at(2)[0]!) !== (side === 'front' ? 1 : -1)) continue
        for (let x = 0.25; x < 6; x += 0.5)
          if (Math.min(...at(0)) < x && Math.max(...at(0)) > x) seen.add(x)
      }
    }
    return seen.size / 2
  }
  return [covered('front'), covered('back')]
}

test('a hole in the floor breaks the skirting of the face it meets, over its span', () => {
  expect(skirting([])).toEqual([6, 6])
  expect(skirting([rect(1, 0.1, 4, 3)])).toEqual([3, 6])
  expect(skirting([rect(1, 0.5, 4, 3)])).toEqual([6, 6])
  // In another storey's floor.
  expect(skirting([rect(1, 0.1, 4, 3)], {}, 'level_0')).toEqual([6, 6])
})

test('the hole counts as the floor has it, whichever opening made it and however it is drawn', () => {
  const shaft = {
    base: { target: 'level_0', feature: 'elevation', offset: 0 },
    top: { target: 'level_1', feature: 'elevation', offset: 0 },
  } as Partial<FloorOpeningNode>
  expect(skirting([rect(1, 0.1, 4, 3)], shaft)).toEqual([3, 6])
  // One that takes the floor's edge away leaves no hole; one on the ceiling below opens it too.
  const over = { parentId: 'level_1', polygon: rect(1, 0.1, 4, 6) }
  const below = { ...over, parentId: 'level_0', drawnOn: 'ceiling', cutsAdjacent: true }
  const drawn = (opening: object, floor?: Ring) =>
    skirting([], opening as Partial<FloorOpeningNode>, 'level_1', { floor })
  for (const opening of [over, below]) {
    expect(drawn(opening, notched(1, 4))).toEqual([3, 6])
    // A floor that stays whole under it carries its skirting on.
    expect(drawn(opening)).toEqual([6, 6])
  }
})

test('an opening below that goes round the whole floor leaves its skirting', () => {
  const round = {
    parentId: 'level_0',
    drawnOn: 'ceiling',
    cutsAdjacent: true,
    polygon: rect(-3, -6, 10, 6),
  } as Partial<FloorOpeningNode>
  expect(skirting([], round)).toEqual([6, 6])
  expect(skirting([], round, 'level_1', { floor: notched(1, 4) })).toEqual([3, 6])
})

test('the skirting follows a floor that is reshaped in a preview of the same walls', () => {
  const revision = {}
  const at = (x0: number, x1: number) =>
    skirting([], { parentId: 'level_1', polygon: rect(x0, 0.1, x1, 6) }, 'level_1', {
      floor: notched(x0, x1),
      revision,
    })
  expect(at(1, 4)).toEqual([3, 6])
  expect(at(3, 4)).toEqual([5, 6])
  expect(skirting([rect(1, 0.1, 3, 3)], {}, 'level_1', { revision })).toEqual([4, 6])
  expect(skirting([rect(1, 0.5, 3, 3)], {}, 'level_1', { revision })).toEqual([6, 6])
})
