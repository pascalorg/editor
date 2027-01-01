import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  belowGradeFootprints,
  LevelNode,
  SlabNode,
  terrainOverFloors,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { getRecessedSlabGroundHoles } from './recessed-slab-ground-holes'

describe('getRecessedSlabGroundHoles', () => {
  test('uses the rendered wall-face footprint instead of the stored centerline polygon', () => {
    const parentId = 'level_ground-holes'
    const slab = SlabNode.parse({
      id: 'slab_ground-holes',
      parentId,
      elevation: -0.15,
      recessed: true,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
    })
    const walls = [
      WallNode.parse({ id: 'wall_ground-holes-a', parentId, start: [0, 0], end: [2, 0] }),
      WallNode.parse({ id: 'wall_ground-holes-b', parentId, start: [2, 0], end: [2, 2] }),
      WallNode.parse({ id: 'wall_ground-holes-c', parentId, start: [2, 2], end: [0, 2] }),
      WallNode.parse({ id: 'wall_ground-holes-d', parentId, start: [0, 2], end: [0, 0] }),
    ]
    const nodes = Object.fromEntries([slab, ...walls].map((node) => [node.id, node])) as Record<
      string,
      AnyNode
    >

    // A typed slab can inherit its extrusion without owning a native floor polygon.
    nodes.element_floor = {
      type: 'slab',
      id: 'element_floor',
      typeId: 'element-type_floor',
      parentId,
      visible: true,
    } as unknown as AnyNode
    const holes = getRecessedSlabGroundHoles(nodes)
    expect(holes).toHaveLength(1)
    const [hole] = holes
    const xs = hole!.map(([x]) => x)
    const zs = hole!.map(([, z]) => z)

    expect(Math.min(...xs)).toBeCloseTo(-0.05)
    expect(Math.max(...xs)).toBeCloseTo(2.05)
    expect(Math.min(...zs)).toBeCloseTo(-0.05)
    expect(Math.max(...zs)).toBeCloseTo(2.05)
  })

  test('excludes non-recessed slabs', () => {
    const slab = SlabNode.parse({
      id: 'slab_ground-holes-raised',
      elevation: 0.15,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
    })

    expect(getRecessedSlabGroundHoles({ [slab.id]: slab })).toEqual([])
  })

  test('keys on the recessed flag, not the elevation sign', () => {
    // A below-plane SOLID (deck underside) must not punch a ground hole.
    const slab = SlabNode.parse({
      id: 'slab_ground-holes-below-plane',
      elevation: -0.15,
      thickness: 0.3,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
    })

    expect(getRecessedSlabGroundHoles({ [slab.id]: slab })).toEqual([])
  })
})

test('ground cut queries stay indexed and only open the lowest recessed slab', () => {
  const previous = useScene.document.retainedView()
  const low = LevelNode.parse({ level: -1 })
  const high = LevelNode.parse({ level: 1 })
  const slab = (parentId: string, x: number) =>
    SlabNode.parse({
      parentId,
      recessed: true,
      elevation: -0.5,
      polygon: [
        [x, 0],
        [x + 2, 0],
        [x + 2, 2],
        [x, 2],
      ],
    })
  const a = slab(low.id, 0)
  const b = slab(high.id, 10)
  low.children = [a.id]
  high.children = [b.id]
  const nodes = Object.fromEntries([low, high, a, b].map((node) => [node.id, node]))
  try {
    useScene.document.load({ ...previous, nodes, rootNodeIds: [low.id, high.id] })
    const current = useScene.document.retainedView().nodes
    const { diagnostics } = useScene.document
    const before = diagnostics.nodeEnumerations
    expect(getRecessedSlabGroundHoles(current)).toEqual([a.polygon])
    belowGradeFootprints(current)
    terrainOverFloors(current)
    expect(diagnostics.nodeEnumerations).toBe(before)
  } finally {
    useScene.document.load(previous)
  }
})

test('a recessed slab whose floor lies over the ground leaves it closed', () => {
  const level = LevelNode.parse({ level: 0 })
  const holes = (elevation?: number) => {
    const slab = SlabNode.parse({
      parentId: level.id,
      recessed: true,
      ...(elevation === undefined ? {} : { elevation }),
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
    })
    return getRecessedSlabGroundHoles({ [level.id]: level, [slab.id]: slab }).length
  }
  // As a slab is made, 0.05 m over its level: recessed in name, it is not dug into anything.
  expect(holes()).toBe(0)
  expect(holes(0)).toBe(0)
  expect(holes(-0.5)).toBe(1)
})
