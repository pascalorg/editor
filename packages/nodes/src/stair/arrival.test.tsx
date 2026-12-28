import { beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  BuildingNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  StairNode,
  StairSegmentNode,
  useScene,
} from '@pascal-app/core'
import {
  createPlacementFamilyGesture,
  usePlacementNotice,
  usePlacementPreview,
} from '@pascal-app/editor'
import { renderToStaticMarkup } from 'react-dom/server'
import { builtinPlugin } from '../index'

const ground = LevelNode.parse({ id: 'level_g', parentId: 'building_h', level: 0 })
const building = BuildingNode.parse({ id: 'building_h', children: [ground.id] })

function hold(fields: Partial<StairNode>) {
  const flight = StairSegmentNode.parse({ parentId: 'stair_copy', height: 2.5, length: 3 })
  const stair = StairNode.parse({
    id: 'stair_copy',
    parentId: ground.id,
    children: [flight.id],
    metadata: { isNew: true },
    ...fields,
  })
  useScene.setState({
    nodes: {
      [building.id]: building,
      [ground.id]: { ...ground, children: [stair.id] },
      [stair.id]: stair,
      [flight.id]: flight,
    },
    rootNodeIds: [building.id],
    readOnly: false,
  } as never)
  const gesture = createPlacementFamilyGesture({
    node: stair,
    definition: nodeRegistry.get('stair')!.placement!,
    moving: true,
    onPreview: (next, drafts) =>
      next &&
      usePlacementPreview.getState().set(
        next.node,
        null,
        undefined,
        drafts?.draftNodes.filter(({ id }) => id !== next.node.id),
      ),
  })
  const running = gesture.start()
  running.preview({ point: [1, 0, 1], parentId: ground.id, view: '2d', gridStep: 0 })
  return { gesture, running }
}
const Notice = ({ id }: { id: string }) => usePlacementNotice(id)?.line ?? 'nothing'
const all = (type: string): AnyNode[] =>
  Object.values(useScene.getState().nodes).filter((node) => node.type === type)

beforeEach(() => {
  for (const definition of (builtinPlugin.nodes ?? []) as AnyNodeDefinition[])
    if (!nodeRegistry.get(definition.kind)) registerNode(definition)
  usePlacementPreview.getState().clear()
})

test('a new stair put down from a copy brings the floor it climbs to, and says so in hand', () => {
  const { running } = hold({})
  expect(renderToStaticMarkup(<Notice id="stair_copy" />)).toMatch(/^Adds .+ above$/)
  expect(all('level')).toHaveLength(1)
  running.commit()
  expect(all('level')).toHaveLength(2)
  const added = all('level').find(({ id }) => id !== ground.id)!
  expect(all('stair')).toEqual([
    expect.objectContaining({ fromLevelId: ground.id, toLevelId: added.id }),
  ])
})

test('a copy of steps that climb to no storey brings none', () => {
  const { running } = hold({ fromLevelId: ground.id, totalRise: 0.45 })
  expect(renderToStaticMarkup(<Notice id="stair_copy" />)).toBe('nothing')
  running.commit()
  expect(all('level')).toHaveLength(1)
  expect(all('stair')).toEqual([expect.objectContaining({ totalRise: 0.45, toLevelId: null })])
})
