import { describe, expect, test } from 'bun:test'
import {
  agentHouse,
  type Ground,
  PLATE,
  type Pt,
  slopedLot,
} from '../agent-operations/__fixtures__/sloped-lots'
import {
  type AnyNode,
  type AnyNodeId,
  CeilingNode,
  LawnNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  type SiteNode,
  SlabNode,
  WallNode,
} from '../schema'
import {
  type TerrainOverFloorCut,
  terrainOverFloorCuts,
  terrainOverFloors,
} from './below-grade-footprints'
import { earthOverStorey, insideEarthCoveredStorey } from './earth-cover'
import { retainedLawn } from './lawn-scene'
import { area, containsPoint, type MultiPolygon, union } from './polygon-boolean'
import { heightAt } from './terrain-field'
import { persistedTerrainFieldOf } from './terrain-source-persisted'
import { terrainSupportLift } from './terrain-support-query'

type Scene = Record<AnyNodeId, AnyNode>

/** 3.6 m of earth over the house of the lot and 0 before its front wall (z = 4). */
const mound: Ground = (x, z) => {
  if (z >= 4) return 0
  return Math.max(0, 3.6 - Math.max(0, Math.abs(x) - 7, Math.abs(z) - 5) / 2)
}
const bank: Ground = (_x, z) => Math.max(0, Math.min(1.5, -z * 0.4))
const PLATE_AREA = 12 * 8

const ceiling = (height = 2.6, polygon: Pt[] = PLATE, levelId = 'level_ground', id = 'house') =>
  CeilingNode.parse({ id: `ceiling_${id}`, parentId: levelId, polygon, height })

const scene = (ground: Ground | null, ...extra: AnyNode[]) => slopedLot({ ground, extra }) as Scene

const fieldOf = (nodes: Scene) =>
  persistedTerrainFieldOf(nodes['site_lot' as AnyNodeId] as SiteNode, nodes)
const cover = (nodes: Scene, levelId = 'level_ground') =>
  earthOverStorey(nodes, levelId, fieldOf(nodes))
const openTo = (nodes: Scene): MultiPolygon => union(terrainOverFloors(nodes))
const withoutRoofMark = (cuts: TerrainOverFloorCut[]) =>
  cuts.map(({ slabId, ring, floorY }) => ({ slabId, ring, floorY }))

describe('earth over a storey', () => {
  test('the terrain stays whole over the ceiling and is cut open at the facade', () => {
    const nodes = scene(mound, ceiling())
    const open = openTo(nodes)
    for (const point of [
      [0, 0],
      [-5.8, -3.8],
      [5.8, 0],
      [0, 3.4],
    ] as Pt[]) {
      expect(containsPoint(cover(nodes), point), `over ${point}`).toBe(true)
      expect(containsPoint(open, point), `cut at ${point}`).toBe(false)
    }
    // The ground falls from 3.6 m to 0 between z = 3.5 and 4: under the ceiling it is in the room.
    expect(containsPoint(open, [0, 3.8])).toBe(true)
    expect(area(open)).toBeLessThan(12 * 0.5)
    expect(area(open)).toBeGreaterThan(1)
  })

  test('no point under a ceiling keeps ground between the floor and that ceiling', () => {
    const nodes = scene(mound, ceiling())
    const open = openTo(nodes)
    const field = fieldOf(nodes)!
    for (let x = -5.95; x < 6; x += 0.13)
      for (let z = -3.95; z < 3.99; z += 0.07) {
        const ground = heightAt(field, x, z)
        if (ground <= 0.16 || ground >= 2.599) continue
        expect(containsPoint(open, [x, z]), `${x.toFixed(2)}, ${z.toFixed(2)}`).toBe(true)
      }
  })

  test('a room nothing covers is a pit in the hill: cut whole, as before', () => {
    const nodes = scene(mound)
    expect(cover(nodes)).toEqual([])
    expect(area(openTo(nodes))).toBeCloseTo(
      area(openTo(scene((x, z) => (z >= 4 ? 0 : mound(x, z))))),
      6,
    )
    expect(area(openTo(nodes))).toBeGreaterThan(PLATE_AREA - 1)
    expect(terrainOverFloorCuts(nodes).every((cut) => cut.meetsRoof === undefined)).toBe(true)
  })

  test('of two rooms only the one with a ceiling goes under the hill', () => {
    const nodes = scene(
      mound,
      ceiling(2.6, [
        [-6, -4],
        [0, -4],
        [0, 4],
        [-6, 4],
      ]),
    )
    const open = openTo(nodes)
    expect(containsPoint(open, [-3, 0])).toBe(false)
    expect(containsPoint(open, [3, 0])).toBe(true)
  })

  test('a gable is read on its slopes: earth over the eaves only leaves the ridge out', () => {
    const roof = RoofNode.parse({ id: 'roof_house', parentId: 'level_ground', position: [0, 0, 0] })
    const segment = RoofSegmentNode.parse({
      id: 'rseg_house',
      parentId: roof.id,
      roofType: 'gable',
      width: 12,
      depth: 8,
      wallHeight: 2.7,
      pitch: 30,
    })
    const nodes = scene(() => 4, ceiling(), { ...roof, children: [segment.id] } as AnyNode, segment)
    const under = cover(nodes)
    expect(containsPoint(under, [0, 3.7])).toBe(true)
    expect(containsPoint(under, [0, -3.7])).toBe(true)
    expect(containsPoint(under, [0, 0])).toBe(false)
    expect(containsPoint(openTo(nodes), [0, 0])).toBe(true)
  })

  test('a parapet standing out of the earth keeps the ground off itself, not off the roof', () => {
    const nodes = scene(mound, ceiling())
    const wall = nodes['wall_rear' as AnyNodeId] as WallNode
    const raised = { ...nodes, [wall.id]: { ...wall, height: 5 } } as Scene
    expect(containsPoint(cover(nodes), [0, -4])).toBe(true)
    expect(containsPoint(cover(raised), [0, -4])).toBe(false)
    expect(containsPoint(cover(raised), [0, 0])).toBe(true)
  })

  describe('with a storey over the ground floor', () => {
    const upper = (...parts: AnyNode[]) => [
      LevelNode.parse({ id: 'level_upper', parentId: 'building_house', level: 1, height: 2.7 }),
      SlabNode.parse({
        id: 'slab_upper',
        parentId: 'level_upper',
        polygon: PLATE,
        elevation: 0.1,
        thickness: 0.2,
      }),
      ...parts,
    ]
    const rooms = PLATE.map((start, i) =>
      WallNode.parse({
        id: `wall_upper${i}`,
        parentId: 'level_upper',
        start,
        end: PLATE[(i + 1) % 4],
        height: 2.7,
      }),
    )

    test('a bare plate over the rooms is their roof', () => {
      const nodes = scene(mound, ...upper())
      expect(containsPoint(cover(nodes), [0, 0])).toBe(true)
      expect(containsPoint(openTo(nodes), [0, 0])).toBe(false)
    })

    test('a storey standing out of the hill keeps the ground open over the one under it', () => {
      const nodes = scene(
        mound,
        ceiling(),
        ...upper(...rooms, ceiling(2.6, PLATE, 'level_upper', 'upper')),
      )
      expect(cover(nodes)).toEqual([])
      expect(containsPoint(openTo(nodes), [0, 0])).toBe(true)
    })

    test('earth over the upper floor but under no ceiling is in that room, not over a roof', () => {
      const nodes = scene(mound, ceiling(), ...upper(...rooms))
      expect(containsPoint(openTo(nodes), [0, 0])).toBe(true)
    })

    test('both storeys go under a hill higher than the two', () => {
      const nodes = scene(
        (x, z) => mound(x, z) * 1.8,
        ceiling(),
        ...upper(...rooms, ceiling(2.6, PLATE, 'level_upper', 'upper')),
      )
      expect(containsPoint(cover(nodes), [0, 0])).toBe(true)
      expect(containsPoint(openTo(nodes), [0, 0])).toBe(false)
    })
  })

  test('earth on the middle of a roof only: the cut closes round it and is still cut', () => {
    const dome: Ground = (x, z) => Math.max(0.6, 4 - Math.hypot(x, z) * 0.9)
    const nodes = scene(dome, ceiling())
    const cuts = terrainOverFloorCuts(nodes)
    const open = openTo(nodes)
    // Every reader drops an outline with an inner one: none may be needed to say this.
    expect(union(cuts.map((cut) => cut.ring)).every(({ holes }) => holes.length === 0)).toBe(true)
    expect(containsPoint(open, [0, 0])).toBe(false)
    for (const point of [
      [5, 0],
      [-5, 0],
      [0, 3],
      [0, -3],
    ] as Pt[])
      expect(containsPoint(open, [point[0], point[1] + 0.21]), `${point}`).toBe(true)
  })

  test('the rim under the roof is marked so nothing closes it, the rim at the wall is not', () => {
    const [cut, ...more] = terrainOverFloorCuts(scene(mound, ceiling()))
    expect(more).toEqual([])
    const back = cut!.ring.filter(([, z]) => z < 3.7)
    const front = cut!.ring.filter(([, z]) => z > 3.95)
    expect(back.length).toBeGreaterThan(1)
    expect(front.length).toBeGreaterThan(0)
    for (const [x, z] of back) expect(cut!.meetsRoof!(x, z)).toBe(true)
    for (const [x, z] of front) expect(cut!.meetsRoof!(x, z)).toBe(false)
  })
})

describe('what a storey under the earth stands on', () => {
  const lift = (nodes: Scene, x: number, z: number) =>
    terrainSupportLift(nodes, 'level_ground', x, z)

  test('earth over the roof does not carry the floor; the ground outside still does', () => {
    const nodes = scene(mound, ceiling())
    for (const [x, z] of [
      [0, 0],
      [6, -4],
      [-6, -4],
      [0, 3.8],
    ] as Pt[])
      expect(lift(nodes, x, z), `${x}, ${z}`).toBe(0)
    expect(lift(nodes, 0, -6)).toBeCloseTo(3.1, 5)
    expect(insideEarthCoveredStorey(nodes, 'level_ground', [0, -6], fieldOf(nodes)!)).toBe(false)
  })

  test('a slope under the ceiling carries the floor as it always did', () => {
    const nodes = scene(bank, ceiling())
    expect(cover(nodes)).toEqual([])
    expect(lift(nodes, 0, -3)).toBeCloseTo(1.2, 5)
  })
})

describe('the lawn over a house in the hill', () => {
  const lawn = LawnNode.parse({
    id: 'lawn_lot',
    parentId: 'site_lot',
    outline: [
      [-14, -19],
      [14, -19],
      [14, 19],
      [-14, 19],
    ],
  })
  const grown = (nodes: Scene) => retainedLawn(lawn, nodes)

  test('it grows over the roof and stops at the facade', () => {
    const nodes = scene(mound, ceiling())
    const { polygons, exclusions } = grown(nodes)
    for (const point of [
      [0, 0],
      [5.9, -3.9],
      [6.02, 0],
      [0, -4.03],
      [0, 3.4],
      [0, 5],
    ] as Pt[])
      expect(containsPoint(polygons, point), `${point}`).toBe(true)
    expect(containsPoint(polygons, [0, 3.85])).toBe(false)
    const building = exclusions.find(({ category }) => category === 'building')
    expect(building!.areaM2).toBeLessThan(8)
  })

  test('it never grows where the ground is cut open', () => {
    const nodes = scene(mound, ceiling())
    const { polygons } = grown(nodes)
    for (const [x, z] of terrainOverFloorCuts(nodes).flatMap(({ ring }) => {
      const cx = ring.reduce((sum, [px]) => sum + px, 0) / ring.length
      const cz = ring.reduce((sum, [, pz]) => sum + pz, 0) / ring.length
      return ring.map(([px, pz]): Pt => [px + (cx - px) * 0.02, pz + (cz - pz) * 0.02])
    }))
      if (containsPoint(openTo(nodes), [x, z]))
        expect(containsPoint(polygons, [x, z]), `${x}, ${z}`).toBe(false)
  })

  test('a house on the ground, or with a bank against it, clears its whole footprint', () => {
    for (const ground of [null, bank]) {
      const { polygons, exclusions } = grown(scene(ground, ceiling()))
      const building = exclusions.find(({ category }) => category === 'building')
      expect(building!.areaM2).toBeGreaterThan(PLATE_AREA)
      for (const point of [
        [0, 0],
        [5.9, -3.9],
        [0, -4.03],
      ] as Pt[])
        expect(containsPoint(polygons, point)).toBe(false)
    }
  })
})

test('a house on ordinary ground cuts what it cut before the cover was read', () => {
  // The cut with the ceiling taken away reads no cover at all: the same rings, point for point.
  for (const ground of [bank, ((_x, z) => 0.4 - z * 0.1) as Ground]) {
    const covered = scene(ground, ceiling())
    expect(terrainOverFloorCuts(covered)).toEqual(terrainOverFloorCuts(scene(ground)))
    expect(terrainOverFloorCuts(covered).length).toBeGreaterThan(0)
    expect(withoutRoofMark(terrainOverFloorCuts(covered))).toEqual(terrainOverFloorCuts(covered))
  }
})

test('the automatic floor of a house made by an agent stays on its base under the hill', () => {
  const nodes = agentHouse({ ground: mound }) as Scene
  const slab = Object.values(nodes).find((node) => node.type === 'slab') as SlabNode
  expect(slab.elevation).toBeCloseTo(0.05, 5)
})
