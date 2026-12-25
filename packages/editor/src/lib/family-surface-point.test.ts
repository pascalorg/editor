import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  type GridEvent,
  LevelNode,
  SlabNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { storeySurfacePoint } from './family-surface-point'

type Point = [number, number, number]
const viewer = useViewer.getState()
afterEach(() => useViewer.setState(viewer))

const levels = [0, 1].map((level) =>
  LevelNode.parse({ id: `level_point_${level}`, parentId: 'building_point', level, height: 2.5 }),
)
const [ground, upper] = levels as [LevelNode, LevelNode]
const slab = (id: string, parentId: string) =>
  SlabNode.parse({
    id,
    parentId,
    polygon: [
      [0, 0],
      [8, 0],
      [8, 8],
    ],
  })
const nodes = Object.fromEntries(
  [
    BuildingNode.parse({ id: 'building_point', children: [ground.id, upper.id] }),
    ...levels,
    slab('slab_point_below', ground.id),
    slab('slab_point_own', upper.id),
  ].map((node) => [node.id, node]),
) as Record<string, AnyNode>

/** A pointer looking down, a metre along for each metre down. */
const localRay = ([x, y, z]: Point) => ({
  origin: [x - 10, y + 10, z] as Point,
  direction: [Math.SQRT1_2, -Math.SQRT1_2, 0] as Point,
})
const pointAt = (position: Point, hostId?: string, ray = true) =>
  storeySurfacePoint(
    {
      position,
      localPosition: position,
      ...(ray && { localRay: localRay(position) }),
      ...(hostId && { surfaceHit: { kind: 'surface', hostId: hostId as AnyNodeId, face: 'top' } }),
    } as unknown as GridEvent,
    upper.id,
    nodes,
  )

test('a surface of the storey keeps the point the pointer hit', () => {
  expect(pointAt([4, 3.6, 2], 'slab_point_own')).toEqual({
    point: [4, expect.closeTo(1.1, 6), 2] as never,
    onSurface: true,
  })
})

test('what lies on another storey only gives the direction to the storey’s own floor', () => {
  for (const host of ['slab_point_below', undefined]) {
    const { point, onSurface } = pointAt([6, 0.4, 2], host)
    expect(onSurface).toBe(false)
    expect(point[0]).toBeCloseTo(6 - 2.1, 6)
    expect(point[1]).toBe(0)
    expect(point[2]).toBeCloseTo(2, 6)
  }
})

test('the plan view gives no direction, so the point stays under the pointer', () => {
  expect(pointAt([6, 0, 2], undefined, false)).toEqual({ point: [6, 0, 2], onSurface: false })
})
