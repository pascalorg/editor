import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  canAttach,
  createSceneApi,
  getFloorPlacedElevation,
  ItemNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  resolveSupportSlabPatch,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  evaluateRecipe,
  ProceduralItemNode,
  queryProceduralItem,
  shelfRecipe,
} from '@pascal-app/core/procedural-items'
import { createPlacementFamilyGesture } from '@pascal-app/editor'
import { itemDefinition } from '../item/definition'
import { proceduralItemDefinition } from './definition'

const host = ItemNode.parse({
  id: 'item_procedural-host',
  parentId: 'level_procedural-host',
  position: [4, 0, 5],
  rotation: [0, Math.PI / 2, 0],
  asset: {
    id: 'table',
    name: 'Table',
    category: 'furniture',
    src: '/table.glb',
    thumbnail: '',
    dimensions: [4, 1, 4],
  },
})
const node = ProceduralItemNode.parse({
  id: 'procedural-item_hosted',
  recipe: shelfRecipe,
  parentId: host.id,
  position: [1, 1, 0],
  rotation: [0, 0.2, 0],
})
const level = LevelNode.parse({ id: host.parentId, children: [host.id] })
const nodes = {
  [level.id]: level,
  [host.id]: { ...host, children: [node.id] },
  [node.id]: node,
} as unknown as Record<AnyNodeId, AnyNode>
let restoreRegistry: () => void
let oldNodes: ReturnType<typeof useScene.getState>['nodes']

beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
  oldNodes = useScene.getState().nodes
  nodeRegistry._reset()
  registerNode(proceduralItemDefinition)
  useScene.setState({ nodes })
})
afterEach(() => {
  useLiveNodeOverrides.getState().clear(node.id)
  useScene.setState({ nodes: oldNodes })
  restoreRegistry()
})

test('procedural definition allows item parenting without floor lift or support-slab stamps', () => {
  expect(canAttach(node.id as AnyNodeId, host.id, createSceneApi(useScene))).toEqual({ ok: true })
  expect(
    getFloorPlacedElevation({ node: node as unknown as AnyNode, nodes, position: node.position }),
  ).toBe(0)
  expect(
    resolveSupportSlabPatch(node as unknown as AnyNode, nodes, {
      preferredSlabId: 'slab_above',
      pinSupport: true,
    }),
  ).toEqual({ supportSlabId: undefined })
})

test('floorplan geometry composes a translated and rotated item parent', () => {
  const equivalent = {
    ...node,
    parentId: level.id,
    position: [4, 1, 4],
    rotation: [0, Math.PI / 2 + 0.2, 0],
  } as ProceduralItemNode
  const actual = queryProceduralItem(node, nodes).levelBounds
  const expected = queryProceduralItem(equivalent, { ...nodes, [node.id]: equivalent }).levelBounds
  for (const key of ['min', 'max'] as const) {
    actual[key].forEach((value, index) => {
      expect(value).toBeCloseTo(expected[key][index]!)
    })
  }
  const geometry = proceduralItemDefinition.floorplan!(node, {
    resolve: (id: AnyNodeId) => nodes[id],
    children: [],
    siblings: [],
    parent: nodes[host.id],
  } as never)
  expect(geometry).toMatchObject({
    kind: 'rect',
    x: actual.min[0],
    y: actual.min[2],
    width: actual.dimensions[0],
    height: actual.dimensions[2],
  })
})

test('procedural and catalog moves detach through the same surface family', () => {
  const facade = {
    ...node,
    type: 'item',
    asset: { dimensions: evaluateRecipe(node.recipe, node.parameters).dimensions },
    scale: [1, 1, 1],
  } as unknown as ItemNode
  const targets = [
    [node, proceduralItemDefinition.placement!],
    [facade, itemDefinition.placement!],
  ] as const
  const positions = targets.map(([source, definition]) => {
    const controller = createPlacementFamilyGesture({
      node: source as AnyNode,
      definition,
      moving: true,
    })
    const gesture = controller.start()
    gesture.preview({ point: [6, 0, 7], parentId: level.id, gridStep: 0, view: '3d' })
    const next = controller.proposal()!.node
    expect(next.parentId).toBe(level.id)
    gesture.cancel()
    return 'position' in next ? next.position : null
  })
  expect(positions[0]).toEqual(positions[1])
})
