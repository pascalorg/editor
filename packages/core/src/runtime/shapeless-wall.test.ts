import { afterEach, expect, test } from 'bun:test'
import { SpatialGridManager } from '../hooks/spatial-grid/spatial-grid-manager'
import { initSpatialGridSync } from '../hooks/spatial-grid/spatial-grid-sync'
import { openingExteriorFace } from '../lib/opening-exterior-face'
import { detectOpenWallEnds, wallEndJoinCandidates } from '../lib/room-graph'
import { changedStructureLevelIds, initSpaceDetectionSync } from '../lib/space-detection'
import { deriveZoneQuantityReport } from '../lib/zone-quantities'
import { type AnyNode, LevelNode, WallNode, WindowNode, ZoneNode } from '../schema'
import { deriveLegacyLevelHeight } from '../services/level-height'
import useScene from '../store/use-scene'
import { queryBoundaries, queryNodes, queryWalls } from './node-queries'

const corners: [number, number][] = [
  [0, 0],
  [4, 0],
  [4, 3],
  [0, 3],
]
const drawn = corners.map((start, i) =>
  WallNode.parse({
    id: `wall_${i}`,
    parentId: 'level_a',
    start,
    end: corners[(i + 1) % 4],
    height: 2.5,
  }),
)
/** A wall read from a file, before or without a shape: it has a class and a place, no line. */
const shapeless = {
  object: 'node',
  id: 'wall_file',
  type: 'wall',
  parentId: 'level_a',
  visible: true,
  metadata: {},
  containedIn: 'level_a',
  shapeSource: { kind: 'none' },
  position: [0, 0, 8],
  rotation: [0, 0, 0],
  params: {},
  slots: {},
  children: [],
} as unknown as AnyNode
const zone = ZoneNode.parse({ id: 'zone_a', parentId: 'level_a', name: 'Room', polygon: corners })
const level = LevelNode.parse({
  id: 'level_a',
  children: [...drawn.map(({ id }) => id), 'wall_file', zone.id],
})
const nodes = Object.fromEntries(
  [level, ...drawn, shapeless, zone].map((node) => [node.id, node]),
) as Record<string, AnyNode>

afterEach(() => useScene.getState().unloadScene())

test('the walls of a level are the ones with a line', () => {
  expect(queryNodes(nodes, { type: 'wall' })).toHaveLength(5)
  expect(queryWalls(nodes, 'level_a').map(({ id }) => id)).toEqual(drawn.map(({ id }) => id))
  expect(queryWalls(nodes)).toHaveLength(4)
  expect(queryWalls(nodes, 'level_b')).toEqual([])
  expect(queryBoundaries(nodes, 'level_a')).toHaveLength(4)
})

test('a level with a shapeless wall is still measured', () => {
  expect(deriveLegacyLevelHeight('level_a', nodes as never)).toBe(2.5)
  expect(() => deriveZoneQuantityReport(zone, nodes as never)).not.toThrow()
  expect(changedStructureLevelIds({}, nodes)).toEqual(['level_a'])
  expect(detectOpenWallEnds(nodes, 'level_a')).toEqual([])
  expect(() => wallEndJoinCandidates(nodes, 'level_a')).not.toThrow()
  const manager = new SpatialGridManager(0.5, undefined, { lazyItems: () => 'level_a' })
  expect(() => manager.bulkLoad(nodes)).not.toThrow()
})

test('an opening beside a shapeless wall finds the side its casing goes on', () => {
  const window = WindowNode.parse({
    id: 'window_a',
    parentId: 'wall_0',
    wallId: 'wall_0',
    position: [2, 1.4, 0],
  })
  const scene = { ...nodes, [window.id]: window, wall_0: { ...drawn[0]!, children: [window.id] } }
  const plain = Object.fromEntries(Object.entries(scene).filter(([id]) => id !== 'wall_file'))
  expect(openingExteriorFace(window, scene as never)).toBe(
    openingExteriorFace(window, plain as never),
  )
})

test('a scene with a shapeless wall opens and stays editable', () => {
  const errors: unknown[] = []
  const log = console.error
  console.error = (...args) => errors.push(args)
  const stop = [
    initSpatialGridSync(),
    initSpaceDetectionSync(useScene, { getState: () => ({ spaces: {}, setSpaces: () => {} }) }),
  ]
  try {
    useScene.getState().setScene(nodes as never, ['level_a'])
    useScene.getState().updateNode('wall_1', { end: [4, 3.5] })
    useScene.getState().updateNode('wall_2', { start: [4, 3.5] })
  } finally {
    for (const end of stop) end?.()
    console.error = log
  }
  expect(errors).toEqual([])
  expect(useScene.getState().nodes['wall_file' as never]).toMatchObject({ type: 'wall' })
})
