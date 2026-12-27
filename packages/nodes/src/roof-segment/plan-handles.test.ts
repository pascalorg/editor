import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { useEditor, useInteractionScope } from '@pascal-app/editor'
import { startPlanHandleDrag } from '../../../editor/src/lib/floorplan/plan-handle-drag'
import { roofSegmentDefinition } from './definition'

globalThis.requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
globalThis.cancelAnimationFrame ??= () => {}

afterEach(() => {
  useInteractionScope.getState().end()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})

/** Drags the arrow that points along `axis` on `side` of the segment, as the plan does. */
function dragArrow(
  segment: RoofSegmentNode,
  [axis, side]: readonly ['x' | 'z', 1 | -1],
  from: [number, number],
  to: [number, number],
  altKey = false,
) {
  if (!nodeRegistry.has(roofSegmentDefinition.kind)) registerNode(roofSegmentDefinition)
  const handles = roofSegmentDefinition.handles as (node: RoofSegmentNode) => {
    kind: string
    axis?: string
    latchGroup?: string
    placement: { position: (node: RoofSegmentNode) => readonly [number, number, number] }
  }[]
  const descriptor = handles(segment).find(
    (handle) =>
      handle.kind === 'extent' &&
      handle.axis === axis &&
      !handle.latchGroup &&
      Math.sign(handle.placement.position(segment)[axis === 'x' ? 0 : 2]) === side,
  )!
  const gesture = startPlanHandleDrag({
    descriptor: descriptor as never,
    nodeId: segment.id as AnyNodeId,
    levelId: null,
    planPoint: from,
    modifiers: { altKey, shiftKey: false },
  })!
  gesture.preview({ planPoint: to, modifiers: { altKey, shiftKey: false } })
  return gesture
}
/** Drags the segment's move grip from its middle, at (6, 4) on the plan. */
function dragGrip(segment: RoofSegmentNode, altKey = false) {
  const descriptor = (
    roofSegmentDefinition.handles as (node: RoofSegmentNode) => { kind: string }[]
  )(segment).find(({ kind }) => kind === 'point')!
  const gesture = startPlanHandleDrag({
    descriptor: descriptor as never,
    nodeId: segment.id as AnyNodeId,
    levelId: null,
    planPoint: [6, 4],
    modifiers: { altKey, shiftKey: false },
  })!
  return {
    to: (planPoint: [number, number]) =>
      gesture.preview({ planPoint, modifiers: { altKey, shiftKey: false } }),
    commit: () => gesture.commit(),
  }
}
/** What a drag shows: a plain move travels as a transform, a reshape as an override. */
const shown = (id: string) =>
  (useLiveNodeOverrides.getState().get(id as AnyNodeId) ??
    useLiveTransforms.getState().get(id as AnyNodeId)) as
    | { width: number; depth: number; position: number[]; wallThickness?: number }
    | undefined

describe('roof-segment floor-plan resize', () => {
  test('resizes a conical segment by radius without moving its center', () => {
    const roof = RoofNode.parse({ id: 'roof_conical_resize', children: ['rseg_conical_resize'] })
    const segment = RoofSegmentNode.parse({
      id: 'rseg_conical_resize',
      parentId: roof.id,
      position: [10, 0, 20],
      roofType: 'conical',
      width: 6,
      depth: 6,
    })
    const nodes = { [roof.id]: roof, [segment.id]: segment }
    useScene.setState({ nodes } as never)
    const session = dragArrow(segment, ['x', 1], [13, 20], [14, 20])

    expect(useScene.getState().nodes[segment.id]).toEqual(segment)
    expect(useLiveNodeOverrides.getState().get(segment.id as AnyNodeId)).toMatchObject({
      width: 8,
      depth: 8,
    })
    session.commit()
    expect(useScene.getState().nodes[segment.id]).toMatchObject({
      width: 8,
      depth: 8,
      position: [10, 0, 20],
    })
  })
})

for (const depth of [6, 1])
  test(`barrel plan span resize to ${depth}m preserves or physically clamps its default rise`, () => {
    const node = RoofSegmentNode.parse({ roofType: 'barrel', depth: 4, position: [10, 0, 20] })
    useScene.setState({ nodes: { [node.id]: node } } as never)
    const session = dragArrow(node, ['z', 1], [10, 22], [10, 22 + depth - 4], true)
    expect(useLiveNodeOverrides.getState().get(node.id)).toMatchObject({
      depth,
      barrelRise: Math.min(1, depth / 2),
      position: [10, 0, 20 + (depth - 4) / 2],
    })
    expect(useScene.getState().nodes[node.id]).toEqual(node)
    session.commit()
    expect(useScene.getState().nodes[node.id]).toMatchObject({
      depth,
      barrelRise: Math.min(1, depth / 2),
    })
  })

// A reshape that puts a storey-held roof on its walls is a write the rule seats, as a drag is.
describe('roof-segment floor-plan resize onto the walls', () => {
  test('an edge drawn out onto the room’s wall takes the roof to a new Roof level', () => {
    const corners: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 8],
      [0, 8],
    ]
    const walls = corners.map((start, i) =>
      WallNode.parse({ parentId: 'level_g', start, end: corners[(i + 1) % 4], height: 2.7 }),
    )
    const zone = ZoneNode.parse({ parentId: 'level_g', name: 'Room', polygon: corners })
    const segment = RoofSegmentNode.parse({
      id: 'rseg_cover',
      parentId: 'roof_cover',
      width: 8,
      depth: 8,
      wallHeight: 0,
    })
    const roof = RoofNode.parse({
      id: 'roof_cover',
      parentId: 'level_g',
      position: [5, 2.7, 4],
      children: [segment.id],
    })
    const level = LevelNode.parse({
      id: 'level_g',
      parentId: 'building_h',
      level: 0,
      height: 3,
      children: [...walls.map((wall) => wall.id), zone.id, roof.id],
    })
    const building = BuildingNode.parse({ id: 'building_h', children: [level.id] })
    const nodes = Object.fromEntries(
      [building, level, ...walls, zone, roof, segment].map((node) => [node.id, node as AnyNode]),
    )
    useScene.setState({ nodes, rootNodeIds: [building.id] } as never)
    dragArrow(segment, ['x', 1], [9, 4], [10, 4]).commit()
    const after = useScene.getState().nodes
    const holder = after[after[roof.id]!.parentId as AnyNodeId] as LevelNode
    expect(holder).toMatchObject({ level: 1, metadata: { role: 'roof' } })
    expect(after[segment.id]).toMatchObject({ width: 9 })
  })
})

describe('roof-segment floor-plan move and resize onto the walls below', () => {
  // A room just off the grid, and its roof on the Roof level above, 1 m off to the +x.
  function scene(thickness?: number) {
    const corners: [number, number][] = [
      [0.2, 0],
      [10.2, 0],
      [10.2, 8],
      [0.2, 8],
    ]
    const walls = corners.map((start, i) =>
      WallNode.parse({
        parentId: 'level_g',
        start,
        end: corners[(i + 1) % 4],
        height: 2.7,
        thickness,
      }),
    )
    const segment = RoofSegmentNode.parse({
      id: 'rseg_move',
      parentId: 'roof_move',
      width: 10,
      depth: 8,
    })
    const roof = RoofNode.parse({
      id: 'roof_move',
      parentId: 'level_r',
      position: [6, 0, 4],
      children: [segment.id],
    })
    const ground = LevelNode.parse({
      id: 'level_g',
      parentId: 'building_m',
      level: 0,
      height: 3,
      children: walls.map((wall) => wall.id),
    })
    const roofLevel = LevelNode.parse({
      id: 'level_r',
      parentId: 'building_m',
      level: 1,
      metadata: { role: 'roof' },
      children: [roof.id],
    })
    const building = BuildingNode.parse({ id: 'building_m', children: [ground.id, roofLevel.id] })
    const nodes = Object.fromEntries(
      [building, ground, roofLevel, ...walls, roof, segment].map((node) => [
        node.id,
        node as AnyNode,
      ]),
    ) as Record<AnyNodeId, AnyNode>
    useScene.setState({ nodes, rootNodeIds: [building.id] } as never)
    if (!nodeRegistry.has(roofSegmentDefinition.kind)) registerNode(roofSegmentDefinition)
    useEditor.setState((state) => ({
      gridSnapStep: 0.5,
      snappingModeByContext: { ...state.snappingModeByContext, polygon: 'grid' },
    }))
    return { segment }
  }

  test('its wall line lands on the wall centres instead of the grid near them', () => {
    const { segment } = scene()
    const grip = dragGrip(segment)
    grip.to([5.15, 4.1])
    const position = shown(segment.id)?.position
    // Edges at x 0.2 / 10.2 and z 0 / 8: the room's walls, not the grid's 0 / 10.
    expect(position?.[0]).toBeCloseTo(-0.8)
    expect(position?.[2]).toBeCloseTo(0)
  })

  test('moved onto the walls, its gable and heel walls take their thickness', () => {
    const { segment } = scene(0.1826)
    const grip = dragGrip(segment)
    grip.to([5.15, 4.1])
    expect(useLiveNodeOverrides.getState().get(segment.id as AnyNodeId)?.wallThickness).toBeCloseTo(
      0.1826,
    )
    // Off the walls again, it goes back to its own.
    grip.to([8, 6])
    expect(shown(segment.id)?.wallThickness ?? segment.wallThickness).toBeCloseTo(0.1)
  })

  test('Alt holds the raw cursor, past the walls and the grid', () => {
    const { segment } = scene()
    dragGrip(segment, true).to([5.15, 4.1])
    const position = shown(segment.id)?.position
    expect(position?.[0]).toBeCloseTo(-0.85)
    expect(position?.[2]).toBeCloseTo(0.1)
  })

  // Its wall line runs x 1..11: the -x arrow pulled out to 0.3, near the wall at 0.2.
  function pullLeftSide(altKey: boolean, thickness?: number) {
    const { segment } = scene(thickness)
    useInteractionScope.getState().end()
    dragArrow(segment, ['x', -1], [1, 4], [0.3, 4], altKey)
    return shown(segment.id)
  }

  test('a side arrow pulled near a wall lands that side on the wall centre, not the grid', () => {
    const live = pullLeftSide(false)
    // Grid alone would give 10.5; the wall at x 0.2 gives 10.8, the +x side held at 11.
    expect(live?.width).toBeCloseTo(10.8)
    expect(live?.position[0]).toBeCloseTo(-0.4)
  })

  test('Alt pulls the side to the raw cursor', () => {
    expect(pullLeftSide(true)?.width).toBeCloseTo(10.7)
  })

  test('a side pulled onto the walls gives its gable and heel walls their thickness', () => {
    expect(pullLeftSide(false, 0.1826)?.wallThickness).toBeCloseTo(0.1826)
  })
})
