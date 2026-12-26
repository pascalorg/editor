import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  createSceneApi,
  getEffectiveNode,
  getWallBaseElevationForNodes,
  getWallEffectiveHeightForNodes,
  LevelNode,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  buildIntentTopHandleDescriptor,
  commitIntentTopDrag,
  resolveIntentTopDragStep,
  withIntentTopPreviewPatch,
} from './intent-top-handle'

let restore: () => void
beforeEach(() => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const overrides = useLiveNodeOverrides.getState()
  registerNode({
    kind: 'wall',
    elementBase: true,
    schemaVersion: 13,
    schema: WallNode,
    category: 'structure',
    defaults: () => WallNode.parse({ start: [0, 0], end: [4, 0] }),
    capabilities: {},
    intent: {
      top: {
        baseElevation: (wall, nodes) =>
          getWallBaseElevationForNodes(wall as WallNode, nodes as Record<string, AnyNode>),
        currentHeight: (wall, nodes) =>
          getWallEffectiveHeightForNodes(wall as WallNode, nodes as Record<string, AnyNode>, 0),
        patchHeight: (_wall, height) => ({ height }),
      },
    },
  })
  useLiveNodeOverrides.getState().clearAll()
  restore = () => {
    restoreRegistry()
    useLiveNodeOverrides.setState(overrides, true)
    useScene.setState(scene)
  }
})
afterEach(() => restore())

test('an upper-storey wall preview leaves a level snap with its height readout before release', () => {
  const building = BuildingNode.parse({
    id: 'building_drag',
    children: ['level_ground', 'level_upper'],
  })
  const ground = LevelNode.parse({ id: 'level_ground', parentId: building.id, level: 0, height: 3 })
  const upper = LevelNode.parse({
    id: 'level_upper',
    parentId: building.id,
    level: 1,
    height: 2.8,
    children: ['wall_drag'],
  })
  const wall = WallNode.parse({
    id: 'wall_drag',
    parentId: upper.id,
    start: [0, 0],
    end: [4, 0],
    height: 2,
  })
  useScene.setState({
    nodes: Object.fromEntries([building, ground, upper, wall].map((node) => [node.id, node])),
    rootNodeIds: [building.id],
    readOnly: false,
  } as never)
  const api = createSceneApi(useScene)
  const handle = buildIntentTopHandleDescriptor(wall, api)!
  let patch: Partial<AnyNode> = {}
  for (const [rawHeight, expectedHeight, snapped] of [
    [2.5, 2.5, false],
    [2.75, 2.8, true],
    [3.1, 3.1, false],
    [3.35, 3.35, false],
    [2.85, 2.8, true],
    [2.5, 2.5, false],
  ] as const) {
    const step = resolveIntentTopDragStep({
      initialNode: wall,
      nodes: api.nodes(),
      rawHeight,
      snapActive: true,
    })
    expect(Boolean(step.snap)).toBe(snapped)
    expect(step.height).toBeCloseTo(expectedHeight, 6)
    patch = withIntentTopPreviewPatch({
      patch: handle.apply(wall, step.height, api),
      snap: step.snap,
      initialNode: wall,
      nodes: api.nodes(),
    })
    useLiveNodeOverrides.getState().set(wall.id, patch as Record<string, unknown>)
    const live = getEffectiveNode(wall)
    expect(live.height).toBeCloseTo(expectedHeight, 6)
    expect(
      getWallEffectiveHeightForNodes(live, api.nodes() as Record<string, AnyNode>, 0),
    ).toBeCloseTo(expectedHeight, 6)
    expect(handle.currentValue(live)).toBeCloseTo(expectedHeight, 6)
    expect((api.nodes()[wall.id] as WallNode).height).toBe(2)
  }
  commitIntentTopDrag({ initialNode: wall, overrideId: wall.id, patch, snap: null, sceneApi: api })
  const committed = api.nodes()[wall.id] as WallNode
  expect(committed.top).toBeUndefined()
  expect(
    getWallEffectiveHeightForNodes(committed, api.nodes() as Record<string, AnyNode>, 0),
  ).toBeCloseTo(2.5, 6)
})

test('leaving the datum without a height patch keeps the declared free top', async () => {
  const { ZoneNode } = await import('@pascal-app/core')
  const level = LevelNode.parse({ id: 'level_1', height: 3 })
  const room = ZoneNode.parse({
    id: 'zone_1',
    parentId: level.id,
    name: 'Study',
    spaceRole: 'room',
    polygon: [
      [0, 0],
      [3, 0],
      [3, 3],
      [0, 3],
    ],
    top: { target: level.id, feature: 'top', offset: 0.2 },
  })
  const nodes = { [room.id]: room, [level.id]: level }
  expect(
    withIntentTopPreviewPatch({ initialNode: room, patch: {}, snap: null, nodes }),
  ).toMatchObject({ top: { value: 3.2 } })
})
