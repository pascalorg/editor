import { describe, expect, test } from 'bun:test'
import { terrainOverFloors } from '../lib/below-grade-footprints'
import { containsPoint, union } from '../lib/polygon-boolean'
import { levelLocalToWorldXZ } from '../lib/terrain-support-query'
import {
  type AnyNode,
  type AnyNodeId,
  type BuildingNode,
  type SlabNode,
  TerrainBreakNode,
} from '../schema'
import {
  agentHouse,
  GROUNDS,
  type Ground,
  groundAt,
  LOT,
  type Pt,
  runInStore,
  runSettled,
  slopedLot,
} from './__fixtures__/sloped-lots'

type Seated = {
  strategy: string
  movedBuildingByM: number
  groundAtWallsM: number
  floorM: number
  steepestSampledSlopeDeg: number
  unmet: string[]
  earthSheltered: {
    coverM: number
    roofTopM: number
    crestM: number
    openSide: Pt
    openWallsM: number
    apron: Pt[]
    coveredShare: number
    bermReachM: number
  }
  after: { clearHeightM: number; doors: { stepM: number }[]; open: { code: string }[] }
}

const shelter = (nodes: Record<string, AnyNode>, input: Record<string, unknown> = {}) => {
  const run = runSettled(nodes, 'seat_house', { strategy: 'earth_sheltered', ...input })
  return { nodes: run.nodes, result: run.result as unknown as Seated }
}
const houseOf = (nodes: Record<string, AnyNode>) => nodes.building_house as BuildingNode
const openIn = (nodes: Record<string, AnyNode>, point: Pt) =>
  containsPoint(union(terrainOverFloors(nodes as Record<AnyNodeId, AnyNode>)), point)

describe('seat_house, earth_sheltered', () => {
  const cases: [string, { ground: Ground | null; turn?: number; at?: [number, number, number] }][] =
    [
      ['flat', { ground: null }],
      ['fall to the rear', { ground: GROUNDS.fallToRear }],
      ['rise to the rear', { ground: GROUNDS.riseToRear }],
      ['cross slope', { ground: GROUNDS.cross }],
      ['hillside', { ground: GROUNDS.steep }],
      ['turned on its lot', { ground: null, turn: 0.4 }],
    ]
  for (const [name, options] of cases)
    test(`${name}: earth over the roof, a level apron at the base, the floor where it was drawn`, () => {
      const { nodes, result } = shelter(agentHouse(options))
      const { earthSheltered } = result
      const base = houseOf(nodes).position[1]
      expect(base).toBeCloseTo(result.groundAtWallsM, 5)
      const slab = Object.values(nodes).find((node) => node.type === 'slab') as SlabNode
      expect(slab.elevation).toBeCloseTo(0.05, 5)
      expect(result.floorM).toBeCloseTo(base + 0.05, 2)
      expect(result.after.clearHeightM).toBeCloseTo(2.65, 2)

      const place = (x: number, z: number) => levelLocalToWorldXZ(houseOf(nodes), x, z)
      // In the middle of the plan the cover asked for lies over the roof, and nothing is cut.
      const [cx, cz] = place(0, 0)
      expect(groundAt(nodes, cx, cz)).toBeGreaterThanOrEqual(earthSheltered.roofTopM + 0.8 - 0.01)
      expect(openIn(nodes, [cx, cz])).toBe(false)
      expect(earthSheltered.coveredShare).toBeGreaterThan(0.8)

      // The apron lies level at the base, from the wall to its edge.
      const [a, b, c, d] = earthSheltered.apron as [Pt, Pt, Pt, Pt]
      for (const s of [0.1, 0.5, 0.9])
        for (const t of [0.05, 0.5, 0.95]) {
          const near = [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s]
          const far = [d[0] + (c[0] - d[0]) * s, d[1] + (c[1] - d[1]) * s]
          const x = near[0]! + (far[0]! - near[0]!) * t
          const z = near[1]! + (far[1]! - near[1]!) * t
          expect(Math.abs(groundAt(nodes, x, z) - base), `apron ${s} ${t}`).toBeLessThan(0.02)
        }

      // The wall behind the house holds earth up to the roof.
      const [nx, nz] = earthSheltered.openSide
      const behind: Pt = [cx - nx * (Math.abs(nx) * 6 + Math.abs(nz) * 4 + 0.6), cz - nz * 4.8]
      expect(groundAt(nodes, behind[0], behind[1])).toBeGreaterThan(earthSheltered.roofTopM)
    })

  test('away from the walls the berm is a slope everywhere, and gone at the property line', () => {
    const { nodes, result } = shelter(agentHouse({ ground: null }))
    expect(result.steepestSampledSlopeDeg).toBeLessThan(45)
    for (let x = -14.5; x <= 14; x += 0.5)
      for (let z = -19.5; z <= 19; z += 0.5) {
        // The facade is a cliff, and so is the bank that frames it on both sides, one cell deep.
        if (Math.abs(x) < 7 && z > -5 && z < 5) continue
        if (z >= 3.5 && z <= 4) continue
        const here = groundAt(nodes, x, z)
        const step = Math.max(
          Math.abs(groundAt(nodes, x + 0.5, z) - here),
          Math.abs(groundAt(nodes, x, z + 0.5) - here),
        )
        expect(step, `${x}, ${z}`).toBeLessThan(0.56)
      }
    for (const [x, z] of LOT) expect(Math.abs(groundAt(nodes, x, z))).toBeLessThan(0.03)
    for (let x = -14.5; x < 15; x += 0.5)
      expect(Math.abs(groundAt(nodes, x, -20))).toBeLessThan(0.03)
  })

  test('the sides stay buried up to the corners of the facade', () => {
    const { nodes, result } = shelter(agentHouse({ ground: null }))
    for (const x of [-6.5, 6.5])
      for (let z = -4; z <= 3.5; z += 0.5)
        expect(groundAt(nodes, x, z), `${x}, ${z}`).toBeGreaterThan(result.earthSheltered.roofTopM)
  })

  test('a ceiling alone is said to show the room behind the facade; under a flat roof it is not', () => {
    const bare = agentHouse({ ground: null })
    const said = (result: Seated) => result.unmet.some((line) => line.includes('create_roof'))
    expect(said(shelter(bare).result)).toBe(true)
    const roofed = runSettled(bare, 'create_roof', { roofType: 'flat', overhang: 0.1 }).nodes
    const { nodes, result } = shelter(roofed)
    expect(said(result)).toBe(false)
    expect(openIn(nodes, [0, 0])).toBe(false)
    expect(groundAt(nodes, 0, 0)).toBeGreaterThanOrEqual(result.earthSheltered.roofTopM + 0.8)
  })

  test('a retaining wall standing on the lot keeps its place and its heights', () => {
    const wall = TerrainBreakNode.parse({
      id: 'terrain-break_bed',
      parentId: 'site_lot',
      kind: 'retaining',
      line: [
        [9, 13],
        [13, 13],
        [13, 17],
        [9, 17],
        [9, 13],
      ],
      left: 0.6,
      right: 'ground',
    })
    const { nodes, result } = shelter(agentHouse({ ground: null, extra: [wall] }))
    expect(nodes[wall.id]).toMatchObject({ line: wall.line, left: 0.6 })
    expect(groundAt(nodes, 11, 15)).toBeCloseTo(0.6, 5)
    expect(openIn(nodes, [0, 0])).toBe(false)
    expect(result.earthSheltered.coveredShare).toBeGreaterThan(0.8)
  })

  test('nothing is heaped before the open side: past the apron the lot is as it was', () => {
    const { nodes } = shelter(agentHouse({ ground: null }))
    for (let x = -5.5; x <= 5.5; x += 0.5)
      for (let z = 4.5; z < 20; z += 0.5) expect(groundAt(nodes, x, z)).toBeCloseTo(0, 5)
  })

  test('openToward, apronM and coverM are the caller’s; ground level defaults to +Z', () => {
    const flat = agentHouse({ ground: null })
    expect(shelter(flat).result.earthSheltered.openSide).toEqual([0, 1])
    const { nodes, result } = shelter(flat, { openToward: [3, 0.4], apronM: 5, coverM: 1.2 })
    expect(result.earthSheltered.openSide).toEqual([1, 0])
    expect(result.earthSheltered.coverM).toBe(1.2)
    expect(groundAt(nodes, 10.9, 0)).toBeCloseTo(0, 5)
    expect(groundAt(nodes, 0, 0)).toBeGreaterThanOrEqual(2.7 + 1.2 - 0.01)
    expect(groundAt(nodes, 0, 5)).toBeGreaterThan(2.7)
  })

  test('downhill is the open side where the ground falls', () => {
    expect(shelter(agentHouse({ ground: GROUNDS.steep })).result.earthSheltered.openSide).toEqual([
      0, 1,
    ])
    expect(
      shelter(agentHouse({ ground: GROUNDS.fallToRear })).result.earthSheltered.openSide,
    ).toEqual([0, -1])
  })

  test('the same call again writes nothing; more cover heaps more', () => {
    const { nodes } = shelter(agentHouse({ ground: GROUNDS.steep }))
    expect(() => shelter(nodes)).toThrow(expect.objectContaining({ code: 'no_change' }))
    const more = shelter(nodes, { coverM: 1.6 })
    expect(groundAt(more.nodes, 0, 0)).toBeGreaterThan(groundAt(nodes, 0, 0) + 0.7)
    expect(more.result.movedBuildingByM).toBe(0)
  })

  test('through the store’s own rules the floor and the ground end the same', () => {
    const { nodes, result } = runInStore(agentHouse({ ground: GROUNDS.steep }), 'seat_house', {
      strategy: 'earth_sheltered',
    }) as unknown as { nodes: Record<string, AnyNode>; result: Seated }
    expect(result.after.clearHeightM).toBeCloseTo(2.65, 2)
    expect(openIn(nodes, [0, 0])).toBe(false)
  })

  test('a door left on a buried side is said, the front door meets the apron', () => {
    const { result } = shelter(agentHouse({ ground: null }))
    expect(result.unmet.filter((line) => line.includes('of earth'))).toHaveLength(1)
    expect(result.after.doors.some((door) => Math.abs(door.stepM) < 0.1)).toBe(true)
  })

  test('refuses what it cannot do, before anything is written', () => {
    const flat = agentHouse({ ground: null })
    const code = (value: string) => expect.objectContaining({ code: value })
    expect(() => shelter(flat, { wallM: 1 })).toThrow(code('invalid_input'))
    expect(() => shelter(flat, { apronM: 18 })).toThrow(code('outside_property'))
    expect(() => shelter(flat, { openToward: [0, 0] })).toThrow(code('invalid_input'))
    // Four walls and a floor under the sky.
    expect(() => shelter(slopedLot({ ground: null }))).toThrow(code('invalid_input'))
    expect(() => runSettled(flat, 'seat_house', { strategy: 'cut', coverM: 1 })).toThrow(
      code('invalid_input'),
    )
  })
})
