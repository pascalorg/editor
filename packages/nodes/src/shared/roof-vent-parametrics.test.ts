import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BoxVentNode,
  BuildingNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  resolveNodeSurfacePose,
} from '@pascal-app/core'
import { deriveRoofVentPositionPatch } from './roof-vent-parametrics'

function buildScene(
  segmentOverrides: Partial<RoofSegmentNode>,
  ventOverrides: Partial<BoxVentNode>,
) {
  const building = BuildingNode.parse({ id: 'building_rvp', children: [] })
  const level = LevelNode.parse({
    id: 'level_rvp',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const roof = RoofNode.parse({ id: 'roof_rvp', parentId: level.id, children: [] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_rvp',
    parentId: roof.id,
    width: 6,
    depth: 4,
    wallHeight: 3,
    pitch: 45,
    children: [],
    ...segmentOverrides,
  })
  const vent = BoxVentNode.parse({
    id: 'bvent_rvp',
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [0, 4, 1],
    rotation: 0,
    ...ventOverrides,
  })
  const nodes: Record<string, AnyNode> = {
    [building.id]: building,
    [level.id]: level,
    [roof.id]: roof,
    [segment.id]: segment,
    [vent.id]: vent,
  }
  return { segment, vent, nodes }
}

describe('roof-vent-parametrics shared helper', () => {
  test('inverts nonzero-offset pose on a curved barrel roof to exact requested coordinates', () => {
    const { segment, vent, nodes } = buildScene(
      { roofType: 'barrel', width: 6, depth: 4, wallHeight: 3, pitch: 45 },
      {
        surfaceBinding: {
          target: 'rseg_rvp',
          feature: 'slope:barrel',
          u: 0,
          v: 1,
          offset: 0,
          pose: 'normal',
        },
        surfaceRotation: 0,
      },
    )
    const initialPose = resolveNodeSurfacePose(vent, vent.surfaceBinding!, segment.id, nodes, 0)
    const seated: BoxVentNode = {
      ...vent,
      position: initialPose.position,
      rotation: initialPose.rotation as number,
    }
    const targetPos: [number, number, number] = [0, seated.position[1] + 0.6, 1]
    const derived = deriveRoofVentPositionPatch(
      { ...seated, position: targetPos },
      { position: targetPos },
      seated,
      { ...nodes, [seated.id]: seated },
    )
    expect(derived.surfaceBinding).toBeDefined()
    const resolved = resolveNodeSurfacePose(
      { ...seated, ...derived },
      derived.surfaceBinding!,
      segment.id,
      { ...nodes, [seated.id]: { ...seated, ...derived } },
      0,
    )
    expect(resolved.position[0]).toBeCloseTo(targetPos[0], 5)
    expect(resolved.position[1]).toBeCloseTo(targetPos[1], 5)
    expect(resolved.position[2]).toBeCloseTo(targetPos[2], 5)
  })

  test('preserves nonzero surfaceRotation and nonzero offset when crossing a gable ridge', () => {
    const { segment, vent, nodes } = buildScene(
      { roofType: 'gable', width: 6, depth: 4, wallHeight: 3, pitch: 45 },
      {
        surfaceBinding: {
          target: 'rseg_rvp',
          feature: 'slope:front',
          u: 0,
          v: 0.5,
          offset: Math.SQRT1_2,
          pose: 'normal',
        },
        surfaceRotation: Math.PI / 6,
        position: [0, 5, 1],
        rotation: Math.PI / 6,
      },
    )
    const derived = deriveRoofVentPositionPatch(
      { ...vent, position: [0, 5, -1] },
      { position: [0, 5, -1] },
      vent,
      nodes,
    )
    expect(derived.surfaceBinding?.feature).toBe('slope:back')
    expect(derived.surfaceBinding?.offset).toBeCloseTo(Math.SQRT1_2, 5)
    expect(derived.position?.[0]).toBeCloseTo(0, 5)
    expect(derived.position?.[1]).toBeCloseTo(5, 5)
    expect(derived.position?.[2]).toBeCloseTo(-1, 5)

    const resolved = resolveNodeSurfacePose(
      { ...vent, ...derived },
      derived.surfaceBinding!,
      segment.id,
      nodes,
      vent.surfaceRotation ?? 0,
    )
    expect(derived.rotation).toBeCloseTo(resolved.rotation as number, 5)
  })

  test('handles deleted/missing binding host gracefully and is idempotent on repeated edits', () => {
    const { vent, nodes } = buildScene(
      { roofType: 'gable', width: 6, depth: 4, wallHeight: 3, pitch: 45 },
      {
        surfaceBinding: {
          target: 'rseg_rvp',
          feature: 'slope:front',
          u: 0,
          v: 1,
          offset: 0,
          pose: 'normal',
        },
        position: [0, 4, 1],
      },
    )

    // Repeated Y=5 edits stay identical
    const first = deriveRoofVentPositionPatch(
      { ...vent, position: [0, 5, 1] },
      { position: [0, 5, 1] },
      vent,
      nodes,
    )
    const afterFirst: BoxVentNode = { ...vent, ...first }
    const second = deriveRoofVentPositionPatch(
      { ...afterFirst, position: [0, 5, 1] },
      { position: [0, 5, 1] },
      afterFirst,
      { ...nodes, [vent.id]: afterFirst },
    )
    expect(second.position?.[0]).toBeCloseTo(0, 5)
    expect(second.position?.[1]).toBeCloseTo(5, 5)
    expect(second.position?.[2]).toBeCloseTo(1, 5)
    expect(second.surfaceBinding?.offset).toBeCloseTo(first.surfaceBinding!.offset, 5)

    // Missing host does not throw
    const withoutHost = { ...nodes }
    delete withoutHost.rseg_rvp
    expect(() =>
      deriveRoofVentPositionPatch(
        { ...vent, position: [1, 5, 1] },
        { position: [1, 5, 1] },
        vent,
        withoutHost,
      ),
    ).not.toThrow()
  })
})
