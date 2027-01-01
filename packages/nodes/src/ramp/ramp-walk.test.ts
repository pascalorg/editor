import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  clearSceneHistory,
  LevelNode,
  nodeRegistry,
  planRampCreation,
  RampNode,
  SiteNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Group } from 'three'
import {
  CENTRE,
  floorUnder,
  releaseWorlds,
  streamed,
  walk,
} from '../../../viewer/src/components/viewer/first-person/__tests__/walk-world.fixture'
import { buildFirstPersonColliderWorldFromRegistry } from '../../../viewer/src/components/viewer/first-person/build-collider-world'
import { rampDefinition } from './definition'
import { buildRampGeometry } from './geometry'

const SITE = 'site_r'
const RAMP = 'ramp_r'
const LENGTH = 10
const restoreRegistry = nodeRegistry._snapshot()
const before = useScene.getState()
const raf = globalThis.requestAnimationFrame

beforeEach(() => {
  globalThis.requestAnimationFrame = ((run: FrameRequestCallback) => {
    run(0)
    return 0
  }) as typeof requestAnimationFrame
})
const releases: Array<() => void> = []
afterEach(() => {
  releaseWorlds()
  for (const release of releases.splice(0)) release()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState(before)
  clearSceneHistory()
  globalThis.requestAnimationFrame = raf
})

type Layout = { yawDeg: number; width: number; endHeight: number; level: boolean }

/** A ramp falling from grade over 10 m from the origin of a flat lot, and a place along and across it. */
function layRamp({ yawDeg, width, endHeight, level }: Layout) {
  const yaw = (yawDeg * Math.PI) / 180
  const [dx, dz] = [Math.cos(yaw), Math.sin(yaw)]
  const at = (along: number, across = 0): [number, number] => [
    dx * along - dz * across,
    dz * along + dx * across,
  ]
  nodeRegistry._register(rampDefinition as never)
  const storey = LevelNode.parse({ id: 'level_g', parentId: SITE, level: 0 })
  const site = SiteNode.parse({
    id: SITE,
    terrainVersion: 2,
    children: level ? [storey.id] : [],
    polygon: {
      type: 'polygon',
      points: [
        [-25, -25],
        [25, -25],
        [25, 25],
        [-25, 25],
      ],
    },
  })
  useScene.getState().setScene({ [SITE]: site, ...(level ? { [storey.id]: storey } : {}) }, [SITE])
  const ramp = RampNode.parse({
    id: RAMP,
    parentId: SITE,
    start: at(0),
    segments: [{ type: 'line', end: at(LENGTH) }],
    width,
    endHeight,
    startTransition: 0,
    endTransition: 0,
  })
  const { create = [], update = [] } = planRampCreation(ramp, useScene.getState().nodes)
  useScene.getState().applyNodeChanges({ create, update } as never)
  const { nodes } = useScene.getState()
  for (const node of Object.values(nodes) as AnyNode[]) {
    const root = new Group()
    if (node.id === RAMP) root.add(buildRampGeometry(node as RampNode))
    root.updateMatrixWorld(true)
    sceneRegistry.nodes.set(node.id, root)
    sceneRegistry.byType[node.type]?.add(node.id)
  }
  return { at, deckAt: (along: number) => (endHeight * along) / LENGTH }
}

const worlds = [
  ['streamed', (x: number, z: number) => streamed(x, 1, z)],
  [
    'merged',
    () => {
      const world = buildFirstPersonColliderWorldFromRegistry()!
      releases.push(world.dispose)
      return world
    },
  ],
] as const

const layouts: [string, Layout][] = [
  ['straight', { yawDeg: 0, width: 3, endHeight: -1, level: false }],
  ['narrow', { yawDeg: 0, width: 1.2, endHeight: -1, level: false }],
  ['rotated', { yawDeg: 33, width: 3, endHeight: -1, level: false }],
  ['narrow and rotated', { yawDeg: 33, width: 1.2, endHeight: -1, level: false }],
]
const cases = worlds.flatMap(([name, world]) =>
  layouts.flatMap(([shape, layout]) =>
    [false, true].map(
      (level) =>
        [
          `${shape}${level ? ', by an empty ground floor' : ''} (${name})`,
          { ...layout, level },
          world,
        ] as const,
    ),
  ),
)

describe('a ramp dug into the ground', () => {
  test.each(cases)('is walked on its deck: %s', (_, layout, build) => {
    const { at, deckAt } = layRamp(layout)
    const edge = layout.width / 2 - 0.15
    const world = build(...at(LENGTH / 2))
    for (const [along, across] of [
      [5, 0],
      [5, edge],
      [5, -edge],
      [2.3, edge],
      [LENGTH - 0.2, 0],
      [LENGTH - 0.2, edge],
      [LENGTH - 0.2, -edge],
    ] as const)
      expect(floorUnder(world, ...at(along, across)), `${along} m, ${across} m`).toBeCloseTo(
        deckAt(along),
        4,
      )
    // Ground that is a cell and more away is as it was.
    for (const [along, across] of [
      [5, layout.width / 2 + 1],
      [5, -layout.width / 2 - 1],
      [-1, 0],
      [LENGTH + 1, 0],
    ] as const)
      expect(floorUnder(world, ...at(along, across))).toBeCloseTo(0, 4)
  })

  test.each(cases)('carries a walker down to its end: %s', (_, layout, build) => {
    const { at, deckAt } = layRamp(layout)
    const end = walk(build(...at(LENGTH / 2)), at(1), at(LENGTH - 1))
    const along = Math.hypot(end.x, end.z)
    expect(along).toBeGreaterThan(LENGTH - 1.3)
    expect(end.y).toBeLessThan(CENTRE + 0.05)
    expect(end.y).toBeGreaterThan(deckAt(along) + CENTRE - 0.55)
  })

  // Deep enough that a walker would pass under the cut edge of the ground beside the deck.
  test.each(worlds)('its sides hold a walker in a deep cut (%s)', (_, build) => {
    const { at, deckAt } = layRamp({ yawDeg: 0, width: 3, endHeight: -3, level: true })
    const world = build(...at(8))
    for (const across of [4, -4]) {
      const end = walk(world, at(9), at(9, across), deckAt(9))
      expect(Math.abs(end.z)).toBeLessThan(1.5 - 0.2)
    }
  })

  // And on a fill: under the deck the ground is open, and its side is closed down to the ground.
  test.each(worlds)('nobody walks into a fill from beside it (%s)', (_, build) => {
    const { at } = layRamp({ yawDeg: 0, width: 3, endHeight: 3, level: false })
    const end = walk(build(...at(8)), at(9, 5), at(9, 0))
    expect(end.z).toBeGreaterThan(1.5)
  })
})
