import { expect, test } from 'bun:test'
import {
  BuildingNode,
  LevelNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  WallNode,
} from '../../schema'
import useLiveNodeOverrides from '../../store/use-live-node-overrides'
import useScene, { clearSceneHistory } from '../../store/use-scene'
import { initializeStairOpeningSync } from './stair-opening-system'

const settle = async () => {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

/** Two 3 m storeys, a 15 cm floor above, and a stair of a rise of its own through it. */
async function stairwell(run: (ids: { ground: string; plate: string; wall: string }) => unknown) {
  const frames = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0)
    return 1
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = () => {}
  const building = BuildingNode.parse({ id: 'building_well' })
  const ground = LevelNode.parse({ id: 'level_well_0', parentId: building.id, level: 0, height: 3 })
  const upper = LevelNode.parse({ id: 'level_well_1', parentId: building.id, level: 1, height: 3 })
  const plate = SlabNode.parse({
    id: 'slab_well',
    parentId: upper.id,
    elevation: 0,
    thickness: 0.15,
    polygon: [
      [-2, -2],
      [6, -2],
      [6, 8],
      [-2, 8],
    ],
  })
  const wall = WallNode.parse({ id: 'wall_well', parentId: ground.id, start: [4, 0], end: [4, 5] })
  const segment = StairSegmentNode.parse({
    id: 'sseg_well',
    parentId: 'stair_well',
    width: 1,
    length: 4,
    height: 3,
    stepCount: 18,
  })
  const stair = StairNode.parse({
    id: 'stair_well',
    parentId: ground.id,
    fromLevelId: ground.id,
    toLevelId: upper.id,
    slabOpeningMode: 'destination',
    stairType: 'straight',
    totalRise: 3,
    position: [1, 0, 0.2],
    children: [segment.id],
  })
  const all = [
    { ...building, children: [ground.id, upper.id] },
    { ...ground, children: [wall.id, stair.id] },
    { ...upper, children: [plate.id] },
    plate,
    wall,
    stair,
    segment,
  ]
  useScene.setState({
    nodes: Object.fromEntries(all.map((node) => [node.id, node])) as never,
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    materials: {},
    collections: {},
    readOnly: false,
  })
  clearSceneHistory()
  const stop = initializeStairOpeningSync()
  try {
    await settle()
    await run({ ground: ground.id, plate: plate.id, wall: wall.id })
  } finally {
    useLiveNodeOverrides.getState().clearAll()
    stop()
    ;[globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = frames
  }
}

/** Where the opening begins: its edge nearest the foot of the stair. */
const edge = (holes: readonly (readonly (readonly number[])[])[] | undefined) =>
  Math.min(...(holes ?? []).flat().map(([, z]) => z!))
const saved = (plate: string) =>
  (useScene.getState().nodes[plate as never] as SlabNode).holes as [number, number][][]
const shown = (plate: string) =>
  useLiveNodeOverrides.getState().get(plate as never)?.holes as [number, number][][] | undefined

test('a storey made lower shows where a stair of a fixed rise passes the floor above', () =>
  stairwell(async ({ ground, plate }) => {
    const before = edge(saved(plate))
    useLiveNodeOverrides.getState().set(ground as never, { height: 2.5 })
    await settle()
    const preview = edge(shown(plate))
    expect(before - preview).toBeGreaterThan(0.3)
    useLiveNodeOverrides.getState().clearAll()
    useScene.getState().updateNode(ground as never, { height: 2.5 })
    await settle()
    expect(edge(saved(plate))).toBeCloseTo(preview, 6)
  }))

test('a wall moved in the hall has no floor cut again', () =>
  stairwell(async ({ plate, wall }) => {
    useLiveNodeOverrides.getState().setMany([
      [wall as never, { start: [5, 0], end: [5, 5] }],
      [
        plate as never,
        {
          polygon: saved(plate)[0]
            ? [
                [-2, -2],
                [7, -2],
                [7, 8],
                [-2, 8],
              ]
            : [],
        },
      ],
    ])
    await settle()
    expect(shown(plate)).toBeUndefined()
  }))
