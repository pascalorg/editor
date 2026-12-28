import { expect, test } from 'bun:test'
import { slabSupportsItemFootprint } from '../../lib/item-slab-support'
import { getRenderableSlabPolygon } from '../../lib/slab-polygon'
import {
  type AnyNode,
  LevelNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  WallNode,
} from '../../schema'
import { stairBaseElevation } from './stair-base-elevation'
import { getStairFloorPlacedFootprints } from './stair-floor-footprints'

function random(seed: number) {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

function sceneOf(seed: number) {
  const next = random(seed)
  const at = (from: number, to: number) => from + next() * (to - from)
  const level = LevelNode.parse({ level: 0 })
  const slabs = Array.from({ length: 6 }, () => {
    const [x, z, w, d] = [at(-4, 3), at(-4, 3), at(1, 5), at(1, 5)]
    return SlabNode.parse({
      parentId: level.id,
      elevation: [0.05, 0.05, 0.1, 0.3, -0.2][Math.floor(next() * 5)],
      polygon: [
        [x, z],
        [x + w, z],
        [x + w, z + d],
        [x, z + d],
      ],
    })
  })
  const walls = Array.from({ length: 6 }, () =>
    WallNode.parse({
      parentId: level.id,
      start: [at(-4, 4), at(-4, 4)],
      end: [at(-4, 4), at(-4, 4)],
    }),
  )
  const flight = StairSegmentNode.parse({ width: 1, length: 2.5, height: 1.4 })
  const stair = StairNode.parse({
    parentId: level.id,
    position: [at(-3, 3), 0, at(-3, 3)],
    rotation: at(0, 6),
    children: [flight.id],
    ...(next() < 0.3 ? { supportSlabId: slabs[0]!.id } : {}),
  })
  const nodes = Object.fromEntries(
    [level, ...slabs, ...walls, stair, { ...flight, parentId: stair.id }].map((node) => [
      node.id,
      node,
    ]),
  ) as Record<string, AnyNode>
  return { level, nodes, slabs, stair, walls }
}

/** The definition, floor by floor: every outline against every wall and every other floor. */
function plainBase({ nodes, slabs, stair, walls }: ReturnType<typeof sceneOf>) {
  const elevation = (slab: SlabNode) => slab.elevation ?? 0.05
  const footprints = getStairFloorPlacedFootprints(stair, nodes)
  const under = footprints.map((footprint) =>
    slabs.filter((slab) =>
      slabSupportsItemFootprint(
        slab,
        { ...footprint, position: footprint.position ?? stair.position },
        getRenderableSlabPolygon(slab, {
          walls,
          siblingSlabs: slabs.filter((other) => other.id !== slab.id),
        }),
      ),
    ),
  )
  const host = slabs.find((slab) => slab.id === stair.supportSlabId)
  if (host && under.some((carrying) => carrying.includes(host))) return elevation(host)
  return Math.max(
    ...under.map((carrying) => (carrying.length ? Math.max(...carrying.map(elevation)) : 0)),
  )
}

test('a stair stands on the floor its flights stand on, whatever lies around it', () => {
  const bases = new Set<number>()
  for (let seed = 1; seed <= 60; seed++) {
    const scene = sceneOf(seed)
    const base = stairBaseElevation(scene.stair, scene.nodes, scene.level.id)
    expect(base).toBe(plainBase(scene))
    bases.add(base)
  }
  // The scenes reach the ground, the raised floors and the sunken ones.
  expect(bases.size).toBeGreaterThanOrEqual(4)
})
