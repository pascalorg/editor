import { describe, expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, RockNode, SiteNode, SlabNode } from '../schema'
import { intersection } from './polygon-boolean'
import { rockHolesIn, rockSlabHoles } from './rock-cuts'
import { rockSections } from './rock-form-builder'
import { ROCK_EMBED, rockSpan } from './rock-ground'
import { FLAT_GROUND_Y } from './site-ground-height'
import { persistedTerrainFieldOf } from './terrain-source-persisted'

type Point = [number, number]

const lot = (): Point[] => [
  [-20, -20],
  [20, -20],
  [20, 20],
  [-20, 20],
]

/**
 * The plan-bounds check that spares a clear rock its mesh must never change an answer. The oracle
 * is the cut as it was before the check: the rock's section at the slab's top, clipped to the
 * slab, for every rock, with no early exit.
 */
describe('a rock clear of a slab is skipped without changing any hole', () => {
  /** Where a rock on flat ground ends below it. */
  const FOOT = FLAT_GROUND_Y - ROCK_EMBED
  const ROCK_TYPES = [
    'boulder',
    'fjord',
    'granite',
    'volcanic',
    'river',
    'stepping',
    'stacked',
  ] as const
  const FORMS = ['faceted', 'weathered'] as const

  // Deterministic: a failing case can be replayed from its index.
  const random = (seed: number) => {
    let state = seed >>> 0
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state / 0x1_0000_0000
    }
  }

  const unprunedHoles = (
    slab: SlabNode,
    rocks: RockNode[],
    building: BuildingNode,
    site: SiteNode,
    top: number,
  ): Point[][] => {
    const angle = building.rotation[1] ?? 0
    const toLevel = ([x, z]: Point): Point => {
      const [dx, dz] = [x - building.position[0], z - building.position[2]]
      return [
        Math.cos(angle) * dx - Math.sin(angle) * dz,
        Math.sin(angle) * dx + Math.cos(angle) * dz,
      ]
    }
    return rocks.flatMap((rock) => {
      const { footY, topY } = rockSpan(rock, persistedTerrainFieldOf(site), FLAT_GROUND_Y)
      if (top < footY || top > topY) return []
      return rockSections(rock, (top - footY) / (topY - footY), { footY, topY }).flatMap(
        (section) =>
          intersection(section.map(toLevel), slab.polygon).map(
            (polygon) => polygon.outer as Point[],
          ),
      )
    })
  }

  const build = ({
    slabPolygon,
    rockPolygons,
    building = {},
    slabTop = 0.1,
    rock = {},
  }: {
    slabPolygon: Point[]
    rockPolygons: Point[][]
    building?: Partial<BuildingNode>
    slabTop?: number
    rock?: (index: number) => Partial<RockNode>
  }) => {
    const site = SiteNode.parse({ polygon: { type: 'polygon', points: lot() } })
    const house = BuildingNode.parse({ parentId: site.id, ...building })
    const level = LevelNode.parse({ parentId: house.id, level: 0, height: 3 })
    const slab = SlabNode.parse({ parentId: level.id, polygon: slabPolygon, elevation: slabTop })
    const rocks = rockPolygons.map((polygon, index) =>
      RockNode.parse({
        parentId: site.id,
        polygon,
        height: 3,
        seed: index + 1,
        ...(typeof rock === 'function' ? rock(index) : {}),
      }),
    )
    const nodes: Record<string, AnyNode> = {
      [site.id]: { ...site, children: [house.id, ...rocks.map(({ id }) => id)] } as AnyNode,
      [house.id]: { ...house, children: [level.id] } as AnyNode,
      [level.id]: { ...level, children: [slab.id] } as AnyNode,
      [slab.id]: slab,
      ...Object.fromEntries(rocks.map((entry) => [entry.id, entry])),
    }
    return { nodes, slab, rocks, house, site, top: slabTop }
  }

  const expectParity = (fixture: ReturnType<typeof build>) => {
    const { nodes, slab, rocks, house, site, top } = fixture
    const expected = unprunedHoles(slab, rocks, house, site, top)
    expect(rockSlabHoles(slab, nodes)).toEqual(expected)
    expect(rocks.flatMap((rock) => rockHolesIn(slab, rock, nodes))).toEqual(expected)
    return expected
  }

  const square = (x: number, z: number, half: number): Point[] => [
    [x - half, z - half],
    [x + half, z - half],
    [x + half, z + half],
    [x - half, z + half],
  ]

  test('every rock type and form stays inside its footprint, so its bounds bound every section', () => {
    // The proof the check rests on, measured: no section point of any type, form, weathering or
    // height leaves the footprint's plan bounds by more than Float32 rounding.
    const next = random(7)
    let sections = 0
    for (const rockType of ROCK_TYPES)
      for (const form of FORMS)
        for (let sample = 0; sample < 12; sample++) {
          const cx = (next() - 0.5) * 800
          const cz = (next() - 0.5) * 800
          const corners = 3 + Math.floor(next() * 9)
          const concave = sample % 3 === 0
          const polygon = Array.from({ length: corners }, (_, i): Point => {
            const turn = (i / corners) * Math.PI * 2
            const reach = (concave && i % 2 ? 0.45 : 1) * (0.6 + next() * 3)
            return [cx + Math.cos(turn) * reach, cz + Math.sin(turn) * reach]
          })
          const rock = RockNode.parse({
            polygon,
            rockType,
            form,
            weathering: next(),
            height: 0.4 + next() * 9,
            seed: Math.floor(next() * 1e6),
            strata: sample % 2 === 0,
          })
          const xs = polygon.map(([x]) => x)
          const zs = polygon.map(([, z]) => z)
          const slack = 1e-6 * Math.max(Math.abs(cx), Math.abs(cz), 1) + 1e-6
          for (const fraction of [0, 0.03, 0.25, 0.5, 0.8, 0.97, 1])
            for (const section of rockSections(rock, fraction, { footY: -0.35, topY: 4 }))
              for (const [x, z] of section) {
                sections++
                expect(x).toBeGreaterThanOrEqual(Math.min(...xs) - slack)
                expect(x).toBeLessThanOrEqual(Math.max(...xs) + slack)
                expect(z).toBeGreaterThanOrEqual(Math.min(...zs) - slack)
                expect(z).toBeLessThanOrEqual(Math.max(...zs) + slack)
              }
        }
    expect(sections).toBeGreaterThan(10_000)
  })

  test('rocks grazing a slab edge from either side match the unpruned cut', () => {
    // The gap sweeps through the check's pad and the clipper's own 1e-4 m tolerance.
    const gaps = [
      -0.5, -1e-2, -2e-3, -1e-3, -1e-4, -1e-5, 0, 1e-5, 1e-4, 5e-4, 1e-3, 2e-3, 3e-3, 1e-2,
    ]
    let cut = 0
    // At its foot a rock's section is its whole footprint: the thinnest overlap still cuts.
    for (const slabTop of [0.1, FOOT + 1e-6])
      for (const gap of gaps)
        for (const side of ['east', 'west', 'north', 'south'] as const) {
          const offset = 4 + 1 + gap
          const centre: Point =
            side === 'east'
              ? [offset, 0]
              : side === 'west'
                ? [-offset, 0]
                : side === 'north'
                  ? [0, offset]
                  : [0, -offset]
          cut += expectParity(
            build({ slabPolygon: square(0, 0, 4), slabTop, rockPolygons: [square(...centre, 1)] }),
          ).length
        }
    // Every overlap of a millimetre or more cuts at the foot, on all four sides.
    expect(cut).toBeGreaterThanOrEqual(4 * 4)
  })

  test('a turned and shifted building matches the unpruned cut at every angle', () => {
    let cut = 0
    let clear = 0
    for (let step = 0; step < 48; step++) {
      const yaw = (step / 48) * Math.PI * 2 + 0.013
      const fixture = build({
        slabPolygon: [
          [-6, -2],
          [6, -2],
          [6, 2],
          [-6, 2],
        ],
        building: { position: [17.5, 0, -9.25], rotation: [0, yaw, 0] },
        // A ring of rocks around the building: the long slab sweeps over some at each angle.
        rockPolygons: Array.from({ length: 16 }, (_, i) => {
          const turn = (i / 16) * Math.PI * 2
          return square(17.5 + Math.cos(turn) * 6.4, -9.25 + Math.sin(turn) * 6.4, 0.7)
        }),
        rock: (index) => ({ rockType: ROCK_TYPES[index % ROCK_TYPES.length] }),
      })
      const holes = expectParity(fixture).length
      cut += holes
      if (holes < 16) clear++
    }
    expect(cut).toBeGreaterThan(0)
    expect(clear).toBeGreaterThan(0)
  })

  test('a rock in a courtyard notch, inside the slab bounds but off the slab, matches too', () => {
    // A U-shaped floor: the courtyard rock passes the bounds check and the clipper finds nothing.
    const fixture = build({
      slabPolygon: [
        [-8, -8],
        [8, -8],
        [8, 8],
        [4, 8],
        [4, -4],
        [-4, -4],
        [-4, 8],
        [-8, 8],
      ],
      rockPolygons: [
        square(0, 3, 1.5),
        square(0, -4, 1),
        square(-6, 0, 1),
        square(20, 20, 1),
        [
          [5, 5],
          [9.5, 5],
          [9.5, 9.5],
          [7, 7.2],
          [5, 9.5],
        ],
      ],
      rock: (index) => ({ rockType: ROCK_TYPES[(index + 2) % ROCK_TYPES.length] }),
    })
    const holes = expectParity(fixture)
    expect(rockHolesIn(fixture.slab, fixture.rocks[0]!, fixture.nodes)).toEqual([])
    expect(rockHolesIn(fixture.slab, fixture.rocks[3]!, fixture.nodes)).toEqual([])
    expect(holes.length).toBeGreaterThanOrEqual(3)
  })

  test('four hundred seeded scenes of mixed rocks, slabs, heights and frames match', () => {
    const next = random(20261210)
    let cut = 0
    let clear = 0
    for (let scene = 0; scene < 400; scene++) {
      const far = scene % 5 === 0 ? 400 : 0
      const slabCorners = 3 + Math.floor(next() * 8)
      const slabPolygon = Array.from({ length: slabCorners }, (_, i): Point => {
        const turn = (i / slabCorners) * Math.PI * 2
        const reach = (i % 2 && scene % 3 === 0 ? 0.4 : 1) * (2 + next() * 6)
        return [Math.cos(turn) * reach, Math.sin(turn) * reach]
      })
      const position: [number, number, number] = [
        far + (next() - 0.5) * 30,
        0,
        far + (next() - 0.5) * 30,
      ]
      const fixture = build({
        slabPolygon,
        slabTop:
          scene % 7 === 0
            ? 3.5
            : scene % 11 === 0
              ? -0.2
              : scene % 2
                ? FOOT + 1e-6
                : 0.05 + next() * 2.5,
        building: { position, rotation: [0, (next() - 0.5) * 8, 0] },
        rockPolygons: Array.from({ length: 6 }, () => {
          const corners = 3 + Math.floor(next() * 7)
          const cx = position[0] + (next() - 0.5) * 34
          const cz = position[2] + (next() - 0.5) * 34
          const size = 0.4 + next() * 3
          return Array.from({ length: corners }, (_, i): Point => {
            const turn = (i / corners) * Math.PI * 2
            return [cx + Math.cos(turn) * size * (0.7 + next() * 0.3), cz + Math.sin(turn) * size]
          })
        }),
        rock: (index) => ({
          rockType: ROCK_TYPES[(scene + index) % ROCK_TYPES.length],
          form: FORMS[(scene + index) % 2],
          weathering: next(),
          height: 0.3 + next() * 5,
          visible: index === 5 && scene % 4 === 0 ? false : undefined,
        }),
      })
      // The oracle skips what the cut skips by rule, not by distance: hidden rocks.
      const seen = { ...fixture, rocks: fixture.rocks.filter((rock) => rock.visible !== false) }
      const expected = unprunedHoles(seen.slab, seen.rocks, seen.house, seen.site, seen.top)
      expect(rockSlabHoles(seen.slab, seen.nodes)).toEqual(expected)
      if (expected.length) cut++
      else clear++
    }
    expect(cut).toBeGreaterThan(40)
    expect(clear).toBeGreaterThan(40)
  })
})
