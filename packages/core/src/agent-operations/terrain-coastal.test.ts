import { describe, expect, test } from 'bun:test'
import { isAgentRefusal } from '../agent-tools/refusal'
import { COAST_LIMITS } from '../lib/terrain-coastal'
import {
  COAST_LOT,
  causeway,
  coastalLot,
  coastalOpen,
  facts,
  HALF_M,
  type Nodes,
  pier,
  rect,
  SOUTH_SEA,
  seabedAt,
  shape,
  shapeInput,
  shore,
  slab,
  straightShore,
} from './__fixtures__/coastal-lots'
import { runTool } from './__fixtures__/sloped-lots'

function refusal(nodes: Nodes, input: Record<string, unknown>): string {
  try {
    runTool(nodes, 'shape_site_terrain', shapeInput.parse(input))
  } catch (error) {
    if (isAgentRefusal(error)) return `${error.code}: ${error.message}`
    throw error
  }
  return 'written'
}

const along = (from: number, to: number, step = 0.5) =>
  Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => from + i * step)
describe('shape_site_terrain shoreline', () => {
  test('dry upland, a beach at its slope, the swash and the seabed are one continuous fall', () => {
    const { nodes, coast } = shore(coastalLot(), { seabedDepthM: 8 })
    const ground = seabedAt(nodes)
    for (const x of [-70, 0, 70]) {
      const profile = along(-75, 75).map((z) => ground(x, z))
      expect(profile[0]).toBeCloseTo(1, 2)
      expect(profile.at(-1)).toBeCloseTo(-8, 2)
      expect(ground(x, 0)).toBeCloseTo(0, 2)
      expect(ground(x, -10) - ground(x, 8)).toBeCloseTo(18 * 0.06, 1)
      profile.forEach((y, i) => {
        if (!i) return
        expect(y).toBeLessThanOrEqual(profile[i - 1]! + 1e-9)
        expect(profile[i - 1]! - y).toBeLessThanOrEqual(0.5 * 0.5 + 0.011)
      })
    }
    expect(coast).toMatchObject({ seabedM: -8, seabedReached: true, deepestM: 8, edgeStepM: 0 })
    expect(coast.notes).toEqual([])
    expect(coastalOpen(nodes)).toEqual([])
    const read = facts(nodes).coastal!
    expect(read.shore.meanPercent).toBeCloseTo(6, 0)
    expect(read.shore.lengthM / (2 * HALF_M)).toBeCloseTo(1, 1)
    expect(read.seabed).toMatchObject({ lowestM: -8, withoutSeabedM2: 0 })
  })

  test.each([
    ['north', (d: number) => [0, -d]],
    ['east', (d: number) => [d, 0]],
    ['south', (d: number) => [0, d]],
    ['west', (d: number) => [-d, 0]],
  ] as const)('the declared open water lies %s: that side is the sea', (shoreDirection, at) => {
    const water = { ...SOUTH_SEA, shoreDirection, shoreOffsetM: 20 }
    const ground = seabedAt(shore(coastalLot({ water })).nodes)
    const height = (d: number) => ground(at(d)[0]!, at(d)[1]!)
    expect(height(75)).toBeCloseTo(-6, 1)
    expect(height(20)).toBeCloseTo(0, 1)
    expect(height(-75)).toBeCloseTo(1, 1)
  })

  test.each([[20], [60], [100]])('the seabed goes %d m under the datum, not held at 0', (depth) => {
    // The deepest a sample is stored at is far past this: nothing clamps on the way.
    const { nodes, coast } = shape(shore(coastalLot(), { shoreline: straightShore(-40) }).nodes, {
      verb: 'seabed',
      area: rect(-20, 40, 20, 70),
      coast: { seabedDepthM: depth, run: 1 },
    })
    expect(seabedAt(nodes)(0, 55)).toBeCloseTo(-depth, 2)
    expect(coast.deepestM).toBe(depth)
  })

  test('a water level off the datum moves the whole profile', () => {
    const { nodes } = shore(coastalLot({ water: { ...SOUTH_SEA, levelM: 2.5 } }), {
      seabedDepthM: 7,
    })
    const ground = seabedAt(nodes)
    expect([ground(0, -75), ground(0, 0), ground(0, 75)].map((y) => Math.round(y * 100))).toEqual([
      350, 250, -450,
    ])
  })

  test('a hill behind the beach stays, and the ground under it banks up to it', () => {
    const { nodes } = shore(coastalLot({ ground: (_x, z) => Math.max(0, -z - 30) * 0.2 }))
    const ground = seabedAt(nodes)
    expect(ground(0, -75)).toBeCloseTo(9, 1)
    expect(ground(0, -34)).toBeCloseTo(1, 1)
  })

  test('sand bars shape the bed, dry out nowhere, and vary with the seed', () => {
    const bars = (seed: number) =>
      seabedAt(shore(coastalLot(), { seabedDepthM: 6 }, { noiseM: 0.5, seed }).nodes)
    const [one, two] = [bars(1), bars(2)]
    const bed = along(1, 75, 1).map((z) => one(10, z))
    expect(Math.max(...bed)).toBeLessThanOrEqual(0)
    const flat = along(50, 75, 1).map((z) => one(10, z))
    expect(Math.max(...flat) - Math.min(...flat)).toBeGreaterThan(0.4)
    expect(along(50, 75, 1).some((z) => Math.abs(one(10, z) - two(10, z)) > 0.1)).toBe(true)
  })

  test('ground the write does not cover keeps its height, right up to the edge of the tiles', () => {
    const hills = (x: number, z: number) => 3 + Math.sin(x / 9) + Math.cos(z / 7)
    const before = coastalLot({ ground: hills })
    const { nodes } = shape(before, {
      verb: 'shoreline',
      area: rect(-20, -20, 20, 20),
      coast: { seabedDepthM: 2 },
    })
    const [was, is] = [seabedAt(before), seabedAt(nodes)]
    for (const x of along(-79, 79, 3.5))
      for (const z of [-75, -60, 70, 79]) expect(is(x, z)).toBeCloseTo(was(x, z), 1)
  })

  test('a bank that ends at the edge of its terrain tile does not tilt the ground beyond', () => {
    // Banks of 1 in 4 from -4 m: back at the datum at 32 m, where the tile ends.
    const { nodes } = shape(coastalLot(), {
      verb: 'seabed',
      area: rect(-16, -16, 16, 16),
      coast: { seabedDepthM: 4 },
    })
    const ground = seabedAt(nodes)
    expect(ground(20, 0)).toBeCloseTo(-3, 2)
    for (const d of along(32, 79, 1))
      for (const [x, z] of [
        [d, 0],
        [-d, 0],
        [0, d],
        [0, -d],
      ] as const)
        expect(Math.abs(ground(x, z))).toBeLessThanOrEqual(0.02)
  })
})

describe('shape_site_terrain island and seabed', () => {
  const offshore = () =>
    shore(coastalLot(), { shoreline: straightShore(-40), seabedDepthM: 8 }).nodes

  test('an island is a level plateau clear of the water on a skirt down to the seabed', () => {
    const { nodes, coast } = shape(offshore(), {
      verb: 'island',
      area: rect(-15, 25, 15, 50),
      heightM: 3,
      coast: { seabedDepthM: 8 },
    })
    const ground = seabedAt(nodes)
    for (const x of along(-15, 15, 2.5))
      for (const z of along(25, 50, 2.5)) expect(ground(x, z)).toBeCloseTo(3, 2)
    const skirt = along(15, 40).map((x) => ground(x, 38))
    skirt.forEach((y, i) => {
      if (i) expect(skirt[i - 1]! - y).toBeCloseTo(y <= -8 + 0.26 ? skirt[i - 1]! - y : 0.25, 1)
    })
    expect(ground(37.5, 38)).toBeCloseTo(-8, 1)
    expect(coast).toMatchObject({ plateauM: 3, seabedM: -8, seabedReached: true, run: 2 })
    expect(coast.dryM2).toBeGreaterThan(30 * 25)
    expect(coastalOpen(nodes)).toEqual([])
  })

  test('an island whose skirt the lot line cuts says so', () => {
    const { coast } = shape(offshore(), {
      verb: 'island',
      area: rect(55, 25, 79, 50),
      coast: { seabedDepthM: 8 },
    })
    expect(coast.seabedReached).toBe(false)
    expect(coast.notes.join()).toContain('property line')
  })

  test('the channel from the mainland to the island is deep enough all along its floor', () => {
    const nodes = causeway(coastalLot())
    const ground = seabedAt(nodes)
    // Clear of the island's skirt, which stands on it.
    for (const x of along(-10, 10, 2.5))
      for (const z of along(-5, 6, 1)) expect(ground(x, z)).toBeLessThanOrEqual(-9 + 0.005)
    const crossing = along(-79, 45).map((z) => ground(0, z))
    crossing.forEach((y, i) => {
      if (i) expect(Math.abs(y - crossing[i - 1]!)).toBeLessThanOrEqual(0.27)
    })
    expect(crossing[0]).toBeCloseTo(1, 1)
    expect(crossing.at(-1)).toBeCloseTo(2.5, 2)
    expect(coastalOpen(nodes)).toEqual([])
  })

  test('a seabed only deepens: a deeper bed is left, a second one is no change', () => {
    const once = shape(offshore(), {
      verb: 'seabed',
      area: rect(-20, 0, 20, 40),
      coast: { seabedDepthM: 12 },
      noiseM: 0.3,
    })
    const ground = seabedAt(once.nodes)
    for (const x of along(-20, 20, 4))
      for (const z of along(0, 40, 4)) {
        expect(ground(x, z)).toBeLessThanOrEqual(-12 + 0.005)
        expect(ground(x, z)).toBeGreaterThanOrEqual(-12.31)
      }
    expect(
      refusal(once.nodes, {
        verb: 'seabed',
        area: rect(-10, 10, 10, 30),
        coast: { seabedDepthM: 5 },
      }),
    ).toStartWith('no_change')
  })

  test('a channel dug too near the shore says how much of the beach its banks took', () => {
    const beach = shore(coastalLot(), { shoreline: straightShore(-20), seabedDepthM: 8 }).nodes
    const dig = (z: number) =>
      shape(beach, {
        verb: 'seabed',
        area: rect(-10, z, 10, 60),
        coast: { seabedDepthM: 9 },
      }).coast.notes.join()
    expect(dig(-10)).toContain('dry land under water')
    expect(dig(20)).toBe('')
  })

  test('the answer names what sank with the ground and what now hangs, with its footing', () => {
    const deckless = coastalLot({
      stands: [pier('mid', [0, 20]), slab('seawall', 'Seawall', rect(-20, 30, 20, 32), 2, 1.5)],
    })
    const { coast } = shape(deckless, {
      verb: 'shoreline',
      area: COAST_LOT,
      coast: { seabedDepthM: 8, shoreline: straightShore(-40) },
    })
    expect(coast.structures.moved).toEqual([
      { id: 'column_mid', type: 'column', name: 'Bridge pier', byM: expect.any(Number) },
    ])
    expect(coast.structures.moved[0]!.byM).toBeLessThan(-5)
    expect(coast.structures.hanging).toEqual([
      {
        id: 'slab_seawall',
        type: 'slab',
        name: 'Seawall',
        baseYM: 0.5,
        seabedYM: expect.any(Number),
        gapM: expect.any(Number),
        footingMinYM: expect.any(Number),
      },
    ])
    const [hung] = coast.structures.hanging
    expect(hung!.footingMinYM).toBeCloseTo(hung!.seabedYM - COAST_LIMITS.footingEmbedM, 2)
  })
})

describe('coast verbs refuse what they would otherwise ignore', () => {
  const sea = () => coastalLot()
  const area = COAST_LOT
  const circle = { x: 0, z: 30, radiusM: 10 }
  test.each([
    ['no water level', coastalLot({ water: null }), { verb: 'seabed', area }, 'water level'],
    [
      'no seaward direction',
      coastalLot({ water: { levelM: 0 } }),
      { verb: 'shoreline', area },
      'coast.seaward',
    ],
    [
      'a waterline off the area',
      sea(),
      { verb: 'shoreline', area, coast: { shoreline: straightShore(90) } },
      'does not cross the area',
    ],
    [
      'a waterline that runs out to sea',
      sea(),
      {
        verb: 'shoreline',
        area,
        coast: {
          shoreline: [
            [0, -20],
            [0, 20],
          ],
        },
      },
      'runs along seaward',
    ],
    [
      'a waterline that crosses itself',
      sea(),
      {
        verb: 'shoreline',
        area,
        coast: {
          shoreline: [
            [-40, 0],
            [20, 0],
            [0, 20],
            [0, -20],
          ],
        },
      },
      'crosses itself',
    ],
    [
      'dry land under the water',
      sea(),
      { verb: 'shoreline', area, heightM: -1 },
      'at or over the water',
    ],
    ['an island awash', sea(), { verb: 'island', area: circle, heightM: 0.2 }, 'at least 0.5 m'],
    [
      'an island on a shallow bed',
      sea(),
      { verb: 'island', area: circle, coast: { seabedDepthM: 3 } },
      'at least 5 m under',
    ],
    [
      'a beach slope on an island',
      sea(),
      { verb: 'island', area: circle, coast: { beachSlopePercent: 5 } },
      'coast.beachSlopePercent',
    ],
    ['a run on a shoreline', sea(), { verb: 'shoreline', area, coast: { run: 3 } }, 'coast.run'],
    ['softness on an island', sea(), { verb: 'island', area: circle, softness: 2 }, 'softness'],
    [
      'a height for a seabed',
      sea(),
      { verb: 'seabed', area: circle, heightM: -6 },
      'coast.seabedDepthM',
    ],
    ['noise on a level plateau', sea(), { verb: 'island', area: circle, noiseM: 1 }, 'noiseM'],
    [
      'coast settings on raise',
      sea(),
      { verb: 'raise', area: circle, coast: { run: 2 } },
      'not of raise',
    ],
  ])('%s', (_name, nodes, input, says) => {
    const said = refusal(nodes, input)
    expect(said).toStartWith('invalid_input')
    expect(said).toContain(says)
  })

  test('an area past the lot is refused in the property and written as context', () => {
    const past = { verb: 'island', area: { x: 0, z: 90, radiusM: 10 } }
    expect(refusal(coastalLot(), past)).toStartWith('outside_property')
    const { nodes } = shape(coastalLot(), { ...past, scope: 'context' })
    expect(seabedAt(nodes)(0, 90)).toBeCloseTo(2.5, 2)
  })
})
