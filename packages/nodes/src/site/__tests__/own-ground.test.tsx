import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { type AnyNode, RampNode, WallNode } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  drawnGround,
  floorUnder,
  type GroundKind,
  house,
  live,
  lot,
  mountDrawnScene,
  mountScene,
  openGround,
  type Point,
  published,
  rect,
  resetGround,
  setScene,
} from './own-ground.fixture'

// Two Sites over the same place in plan. What is dug into one opens the ground of that one alone.

beforeEach(openGround)
afterEach(resetGround)

const RING = rect(2, 2, 7, 7)
const STAIRWELL = rect(2.3, 2.3, 6.7, 6.7)
const PLACES: Point[] = [
  [4.5, 4.5],
  [2.5, 2.5],
  [6.5, 6.5],
]
const LAWN: Point = [-8, -8]
const basement = () =>
  house(
    'a',
    {},
    { level: -1, y: -3, slabs: [{ polygon: RING, elevation: 0.05 }] },
    { level: 0, y: 0, slabs: [{ polygon: RING, elevation: 0.05, holes: [STAIRWELL] }] },
  )

/** What is built, on which ground, how high that is, and where a walker stands in what was built. */
const dug: [string, GroundKind, number, number, () => AnyNode[]][] = [
  ...(['flat', 'sculpted', 'tiled'] as GroundKind[]).flatMap(
    (kind): [string, GroundKind, number, number, () => AnyNode[]][] => [
      [
        'a pit',
        kind,
        0,
        -1.2,
        () => house('a', {}, { slabs: [{ polygon: RING, recessed: true, elevation: -1.2 }] }),
      ],
      ['a basement', kind, 0, -2.95, basement],
    ],
  ),
  // The ground stands 0.4 m over the floor: it is cut where it would show inside.
  ...(['sculpted', 'tiled'] as GroundKind[]).map(
    (kind): [string, GroundKind, number, number, () => AnyNode[]] => [
      'a floor under the ground',
      kind,
      0.4,
      0.05,
      () => house('a', {}, { slabs: [{ polygon: RING, elevation: 0.05 }] }),
    ],
  ),
]

const over = (build: () => AnyNode[], kind: GroundKind, height: number, first: string) => {
  const own = [...lot('a', kind, height), ...build()]
  const other = lot('b', kind, height)
  return setScene(...(first === 'a' ? [...own, ...other] : [...other, ...own]))
}

describe.each(dug)('%s on %s ground', (_, kind, height, floor, build) => {
  test.each(['a', 'b'])(
    'opens the drawn ground of its own Site, %s listed first',
    async (first) => {
      const nodes = over(build, kind, height, first)
      const places = [...PLACES, LAWN]
      expect(await drawnGround(nodes.site_a!, places)).toEqual([false, false, false, true])
      expect(await drawnGround(nodes.site_b!, places)).toEqual([true, true, true, true])
    },
  )

  test.each(['a', 'b'])('and the one walked on, %s listed first', async (first) => {
    // The Sites are laid 10 m apart in height, to walk on each of them.
    mountScene(over(build, kind, height, first), { site_b: -10 })
    const world = await live()
    for (const place of PLACES) {
      expect(floorUnder(world, place)).toBeCloseTo(floor, 4)
      expect(floorUnder(world, place, -5)).toBeCloseTo(height - 10, 1)
    }
    expect(floorUnder(world, LAWN)).toBeCloseTo(height, 1)
    expect(floorUnder(world, LAWN, -5)).toBeCloseTo(height - 10, 1)
    world.dispose()
  })
})

describe('a ramp', () => {
  const DECK: Point[] = [
    [3, 4],
    [5, 4],
  ]
  const ramped = (first: string) =>
    over(
      () => [
        RampNode.parse({
          id: 'ramp_a',
          parentId: 'site_a',
          start: [-6, 4],
          segments: [{ type: 'line', end: [6, 4] }],
          width: 3,
          endHeight: -2,
        }) as AnyNode,
      ],
      'tiled',
      0,
      first,
    )

  test.each(['a', 'b'])(
    'opens the drawn ground of its own Site, %s listed first',
    async (first) => {
      const nodes = ramped(first)
      expect(await drawnGround(nodes.site_a!, [...DECK, LAWN])).toEqual([false, false, true])
      expect(await drawnGround(nodes.site_b!, [...DECK, LAWN])).toEqual([true, true, true])
    },
  )

  test.each(['a', 'b'])('and the one walked on, %s listed first', async (first) => {
    mountScene(ramped(first), { site_b: -10 })
    const world = await live()
    for (const place of DECK) {
      expect(floorUnder(world, place)).toBeLessThan(-1)
      expect(floorUnder(world, place, -5)).toBeCloseTo(-10, 1)
    }
    world.dispose()
  })
})

test.each(['flat', 'tiled'] as GroundKind[])(
  'what the pool plugin keeps open is opened in the %s ground of its own Site',
  async (kind) => {
    const helper = {
      polygon: RING,
      holes: [rect(1.9, 1.9, 7.1, 7.1)],
      recessed: true,
      elevation: -0.02,
      metadata: { poolGroundOpeningFor: 'pool_a' },
    }
    const nodes = over(() => house('a', {}, { slabs: [helper] }), kind, 0, 'b')
    expect(await drawnGround(nodes.site_a!, PLACES)).toEqual([false, false, false])
    expect(await drawnGround(nodes.site_b!, PLACES)).toEqual([true, true, true])
  },
)

test('a level shown below grade opens the ground of no Site that has none', async () => {
  const nodes = setScene(...lot('a', 'flat'), ...basement(), ...lot('b', 'flat'))
  useViewer.setState((state) => ({
    hideLevelsAboveSelection: true,
    selection: { ...state.selection, levelId: 'level_a0' },
  }))
  expect(await drawnGround(nodes.site_b!, PLACES)).toEqual([true, true, true])
})

test.each([
  ['without a wall', false],
  ['with a wall', true],
])('a pit on Site A never cuts through Site B’s baked fallback floor (%s)', async (_, withWall) => {
  const wall = withWall
    ? [
        WallNode.parse({
          id: 'wall_b',
          parentId: 'level_b0',
          start: [0, 0],
          end: [9, 0],
        }) as AnyNode,
      ]
    : []
  const nodes = setScene(
    ...lot('a', 'tiled', 0),
    ...house('a', {}, { slabs: [{ polygon: RING, recessed: true, elevation: -1.2 }] }),
    ...lot('b', 'flat', 0),
    ...house('b', { position: [0, 2, 0] }, { slabs: [] }),
    ...wall,
  )
  const liveScene = await mountDrawnScene(nodes, 'site_a')
  const liveWorld = await live()
  const bakedWorld = await published(liveScene)
  try {
    expect(floorUnder(liveWorld, [4.5, 4.5], 5)).toBeCloseTo(2, 4)
    expect(floorUnder(bakedWorld, [4.5, 4.5], 5)).toBeCloseTo(2, 4)
  } finally {
    liveWorld.dispose()
    bakedWorld.dispose()
  }
})

test.each(['flat', 'tiled'] as GroundKind[])(
  'a hidden-only %s Site never regains synthetic ground over its pit in baked GLB',
  async (kind) => {
    const [site, ...rest] = lot('a', kind, 0)
    const hiddenSite = { ...site!, visible: false } as AnyNode
    const nodes = setScene(
      hiddenSite,
      ...rest,
      ...house('a', {}, { slabs: [{ polygon: RING, recessed: true, elevation: -1.2 }] }),
    )
    const liveScene = mountScene(nodes)
    const liveWorld = await live()
    const bakedWorld = await published(liveScene)
    try {
      expect(floorUnder(liveWorld, [4.5, 4.5], 5)).toBeCloseTo(-1.2, 4)
      expect(floorUnder(bakedWorld, [4.5, 4.5], 5)).toBeCloseTo(-1.2, 4)
    } finally {
      liveWorld.dispose()
      bakedWorld.dispose()
    }
  },
)

test.each([
  ['sole Site without wall', false, false],
  ['sole Site with wall', false, true],
  ['two Sites (a then b)', true, false],
  ['two Sites with wall (b then a)', true, true],
])(
  'a detached slabless building resolves identical ground ownership in live and baked walks (%s)',
  async (_, twoSites, withWall) => {
    const [buildingC, ...restC] = house('c', { position: [0, 2, 0] }, { slabs: [] })
    const detachedBuilding = { ...buildingC!, parentId: null } as AnyNode
    const wall = withWall
      ? [
          WallNode.parse({
            id: 'wall_c',
            parentId: 'level_c0',
            start: [0, 0],
            end: [9, 0],
          }) as AnyNode,
        ]
      : []
    const siteA = [
      ...lot('a', 'flat', 0),
      ...house('a', {}, { slabs: [{ polygon: RING, recessed: true, elevation: -1.2 }] }),
    ]
    const siteB = twoSites ? lot('b', 'flat', 0) : []
    const orderedSites = twoSites && withWall ? [...siteB, ...siteA] : [...siteA, ...siteB]
    const nodes = setScene(...orderedSites, detachedBuilding, ...restC, ...wall)
    const liveScene = mountScene(nodes)
    const liveWorld = await live()
    const bakedWorld = await published(liveScene)
    const expected = twoSites ? 2 : -1.2
    try {
      expect(floorUnder(liveWorld, [4.5, 4.5], 5)).toBeCloseTo(expected, 4)
      expect(floorUnder(bakedWorld, [4.5, 4.5], 5)).toBeCloseTo(expected, 4)
    } finally {
      liveWorld.dispose()
      bakedWorld.dispose()
    }
  },
)

test.each([
  ['detached pit alone', false, false],
  ['plus detached raised floor without wall', true, false],
  ['plus detached raised floor with wall', true, true],
])(
  'a detached pit opens its sole visible Site and detached fallback floor in both walks (%s)',
  async (_, withRaisedFloor, withWall) => {
    const [pitBuilding, ...pitRest] = house(
      'p',
      {},
      { slabs: [{ polygon: RING, recessed: true, elevation: -1.2 }] },
    )
    const detachedPitBuilding = { ...pitBuilding!, parentId: null } as AnyNode
    const raisedNodes = withRaisedFloor
      ? (() => {
          const [raisedBuilding, ...raisedRest] = house('r', { position: [0, 2, 0] }, { slabs: [] })
          const wall = withWall
            ? [
                WallNode.parse({
                  id: 'wall_r',
                  parentId: 'level_r0',
                  start: [0, 0],
                  end: [9, 0],
                }) as AnyNode,
              ]
            : []
          return [{ ...raisedBuilding!, parentId: null } as AnyNode, ...raisedRest, ...wall]
        })()
      : []
    const nodes = setScene(...lot('a', 'flat', 0), detachedPitBuilding, ...pitRest, ...raisedNodes)
    const liveScene = mountScene(nodes)
    const liveWorld = await live()
    const bakedWorld = await published(liveScene)
    try {
      expect(floorUnder(liveWorld, [4.5, 4.5], 5)).toBeCloseTo(-1.2, 4)
      expect(floorUnder(bakedWorld, [4.5, 4.5], 5)).toBeCloseTo(-1.2, 4)
    } finally {
      liveWorld.dispose()
      bakedWorld.dispose()
    }
  },
)
