import { expect, test } from 'bun:test'
import {
  type AnyNode,
  DoorNode,
  getDoorOpeningSize,
  LevelNode,
  nodeRegistry,
  openingHostFacing,
  type PlacedDefinition,
  registerNode,
  WallNode,
} from '@pascal-app/core'
import { gripOn } from '../../../editor/src/lib/placement-grip'
import { placeNode } from '../../../editor/src/lib/placement-land'
import { builtinPlugin } from '../index'

for (const definition of builtinPlugin.nodes ?? [])
  if (!nodeRegistry.has(definition.kind)) registerNode(definition)

const LENGTH = 8
const level = LevelNode.parse({ id: 'level_held', children: ['wall_held'] })
const wall = WallNode.parse({
  id: 'wall_held',
  parentId: level.id,
  start: [0, 0],
  end: [LENGTH, 0],
  height: 2.7,
  children: ['door_held'],
})
const door = (side: 'front' | 'back') =>
  DoorNode.parse({
    id: 'door_held',
    parentId: wall.id,
    wallId: wall.id,
    position: [4, 1.05, 0],
    rotation: [0, side === 'front' ? 0 : Math.PI, 0],
    side,
    doorType: 'sliding',
    slidingStyle: 'single',
    leafCount: 1,
    width: 1,
    height: 2.1,
    sidelightLeft: 1.06,
    transomHeight: 0.3,
    operator: 'exposed',
  })

/** The door taken at `from` along the wall in the plan and let go at `to`. */
function drag(node: DoorNode, from: number, to: number) {
  const nodes = Object.fromEntries([level, wall, node].map((n) => [n.id, n])) as Record<
    string,
    AnyNode
  >
  const { placement } = nodeRegistry.get('door')!
  const at = (x: number) => ({ world: [x, 0, 0] as [number, number, number], plan: true })
  const nothing = () => {
    throw new Error('The door left its wall')
  }
  const went = gripOn(node, placement as PlacedDefinition, at(from), nodes, nothing).move(
    at(to),
    nodes,
    level,
    () => null,
  )!
  const proposal = placeNode(
    node,
    placement as PlacedDefinition,
    { ...went, parentId: level.id, gridStep: 0, view: '2d', moving: true },
    nodes,
  )
  return { valid: proposal.valid, door: proposal.node as DoorNode }
}

for (const side of ['front', 'back'] as const)
  test(`an automatic door on the ${side} goes as far as the pointer, taken by its side panel`, () => {
    const node = door(side)
    const { valid, door: moved } = drag(node, 3.2, 4.2)
    expect(valid).toBe(true)
    expect(moved.position).toEqual([expect.closeTo(5), expect.closeTo(1.05), 0])
    expect(moved).toMatchObject({ side, width: 1, sidelightLeft: 1.06, transomHeight: 0.3 })

    // Past either end the whole door stays on the wall, its panel and its parked leaf too.
    for (const to of [-0.6, 7]) {
      const ended = drag(node, 3.2, to)
      const { width, leafOffsetX } = getDoorOpeningSize(ended.door)
      const centre = ended.door.position[0] - leafOffsetX * openingHostFacing(ended.door)
      expect(ended.valid).toBe(true)
      expect(centre - width / 2).toBeGreaterThanOrEqual(-1e-6)
      expect(centre + width / 2).toBeLessThanOrEqual(LENGTH + 1e-6)
    }
  })
