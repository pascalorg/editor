import { beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  LevelNode,
  nodeRegistry,
  type ParametricDescriptor,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { applyMultiHeightMode } from '@pascal-app/editor'
import { builtinPlugin } from '../index'

type RafFn = (cb: (time: number) => void) => number
;(globalThis as unknown as { requestAnimationFrame?: RafFn }).requestAnimationFrame ??= (cb) => {
  cb(0)
  return 0
}
;(globalThis as unknown as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame ??=
  () => {}

const WALLS = ['wall_multi_reset_a', 'wall_multi_reset_b'] as AnyNodeId[]

beforeEach(() => {
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes!) registerNode(definition as never)
  const building = BuildingNode.parse({
    id: 'building_multi_reset',
    children: ['level_multi_reset_0', 'level_multi_reset_1'],
  })
  const levels = [0, 1].map((index) =>
    LevelNode.parse({
      id: `level_multi_reset_${index}`,
      parentId: building.id,
      level: index,
      height: 3,
      children: index === 0 ? WALLS : [],
    }),
  )
  const walls = WALLS.map((id, index) =>
    WallNode.parse({
      id,
      parentId: levels[0]!.id,
      start: [index * 4, 0],
      end: [index * 4 + 4, 0],
      height: 6,
      topProfile: [
        { t: 0, height: 3 },
        { t: 0.5, height: 6 },
        { t: 1, height: 3 },
      ],
      top: { target: levels[1]!.id, feature: 'top', offset: 0, value: 6 },
    }),
  )
  useScene.setState({
    nodes: Object.fromEntries([building, ...levels, ...walls].map((node) => [node.id, node])),
    rootNodeIds: [building.id],
    dirtyNodes: new Set<AnyNodeId>(),
    collections: {},
    materials: {},
    readOnly: false,
  } as never)
  clearSceneHistory()
  useLiveNodeOverrides.getState().clearAll()
})

test('Follows level on several bound walls unbinds them in one undo step', () => {
  applyMultiHeightMode(WALLS, 'storey', {} as ParametricDescriptor<AnyNode>)
  for (const id of WALLS) {
    const wall = useScene.getState().nodes[id] as WallNode
    expect(wall.top).toBeUndefined()
    expect(wall.height).toBeUndefined()
    expect(wall.topProfile).toBeUndefined()
  }
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})
