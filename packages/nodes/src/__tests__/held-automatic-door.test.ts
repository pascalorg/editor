import { expect, test } from 'bun:test'
import {
  type AnyNode,
  DoorNode,
  getDoorOpeningSize,
  LevelNode,
  nodeRegistry,
  openingHostFacing,
  registerNode,
  WallNode,
} from '@pascal-app/core'
import { placeHostedOpening } from '@pascal-app/editor'
import {
  followFace,
  heldPlace,
  type PlacePointer,
  readFace,
} from '../../../editor/src/lib/held-place'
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
  const placement = nodeRegistry.get('door')!.placement!
  const at = (x: number): PlacePointer => ({ at: [x, 0, 0] })
  const place = heldPlace(node, placement, nodes)!
  const grab = readFace(place, at(from), nodes)!
  const went = followFace(place, grab, at(to), node, placement, nodes)!
  const proposal = placeHostedOpening(
    node,
    placement,
    {
      host: wall,
      feature: place.feature,
      point: went.point,
      from: went.from,
      side: went.side,
      parentId: level.id,
      gridStep: 0,
      view: '2d',
      moving: true,
    } as never,
    nodes,
  )
  return { stays: went.stays, valid: proposal.valid, door: proposal.node as DoorNode }
}

for (const side of ['front', 'back'] as const)
  test(`an automatic door on the ${side} goes as far as the pointer, taken by its side panel`, () => {
    const node = door(side)
    const { stays, valid, door: moved } = drag(node, 3.2, 4.2)
    expect({ stays, valid }).toEqual({ stays: true, valid: true })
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
