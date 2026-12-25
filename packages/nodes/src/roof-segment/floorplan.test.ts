import { describe, expect, test } from 'bun:test'
import {
  type FloorplanGeometry,
  type GeometryContext,
  getRoofSegmentVisibleTopBounds,
  RoofNode,
  type RoofSegmentNode,
} from '@pascal-app/core'
import { roofSegmentDefinition } from './definition'
import { buildRoofSegmentFloorplan, getRoofSegmentPlanLinework } from './floorplan'

function dutchSegment(overrides: Partial<RoofSegmentNode> = {}): RoofSegmentNode {
  return {
    object: 'node',
    id: 'rseg_test',
    type: 'roof-segment',
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
    rotation: 0,
    roofType: 'dutch',
    width: 8,
    depth: 6,
    wallHeight: 2.5,
    pitch: 40,
    wallThickness: 0.1,
    deckThickness: 0.1,
    overhang: 0.3,
    shingleThickness: 0.05,
    gambrelLowerWidthRatio: 0.5,
    gambrelLowerHeightRatio: 0.6,
    mansardSteepWidthRatio: 0.15,
    mansardSteepHeightRatio: 0.7,
    dutchHipWidthRatio: 0.25,
    dutchHipHeightRatio: 0.5,
    dutchWaistLengthRatio: 1,
    children: [],
    ...overrides,
  } as RoofSegmentNode
}

describe('getRoofSegmentPlanLinework', () => {
  test('renders conical selection and hit chrome as a circle', () => {
    const roof = RoofNode.parse({ id: 'roof_test', children: ['rseg_test'] })
    const node = dutchSegment({
      parentId: roof.id,
      roofType: 'conical',
      width: 6,
      depth: 6,
    })
    const geometry = buildRoofSegmentFloorplan(node, {
      parent: roof,
      viewState: { selected: true },
    } as GeometryContext) as Extract<FloorplanGeometry, { kind: 'group' }>

    expect(geometry.kind).toBe('group')
    expect(geometry.children.filter((child) => child.kind === 'circle')).toHaveLength(2)
    expect(geometry.children.some((child) => child.kind === 'polygon')).toBe(false)
    expect(getRoofSegmentPlanLinework(node)).toEqual({
      ridges: [],
      hips: [],
      breaks: [],
      slope: null,
    })
  })

  test('renders a conical sector as a clipped polygon', () => {
    const roof = RoofNode.parse({ id: 'roof_test', children: ['rseg_test'] })
    const node = dutchSegment({
      parentId: roof.id,
      roofType: 'conical',
      width: 6,
      depth: 6,
      conicalStartAngle: 0,
      conicalSweepAngle: Math.PI,
    })
    const geometry = buildRoofSegmentFloorplan(node, {
      parent: roof,
      viewState: { selected: true },
    } as GeometryContext) as Extract<FloorplanGeometry, { kind: 'group' }>
    const polygons = geometry.children.filter(
      (child): child is Extract<FloorplanGeometry, { kind: 'polygon' }> => child.kind === 'polygon',
    )

    expect(geometry.children.some((child) => child.kind === 'circle')).toBe(false)
    expect(polygons).toHaveLength(2)
    expect(polygons[0]?.points[0]).toEqual([0, 0])
    expect(polygons[0]?.points).toHaveLength(26)
    expect(geometry.children.some((child) => child.kind === 'rotate-arrow')).toBe(false)
  })

  test('renders a clipped conical sector as a circle when full coverage is enabled', () => {
    const roof = RoofNode.parse({ id: 'roof_test', children: ['rseg_test'] })
    const node = dutchSegment({
      parentId: roof.id,
      roofType: 'conical',
      width: 6,
      depth: 6,
      conicalFullCircle: true,
      conicalStartAngle: 0,
      conicalSweepAngle: Math.PI,
    })
    const geometry = buildRoofSegmentFloorplan(node, {
      parent: roof,
      viewState: { selected: true },
    } as GeometryContext) as Extract<FloorplanGeometry, { kind: 'group' }>

    expect(geometry.children.filter((child) => child.kind === 'circle')).toHaveLength(2)
    expect(geometry.children.some((child) => child.kind === 'polygon')).toBe(false)
  })

  test('draws a dutch width-axis upper ridge plus waist linework', () => {
    const linework = getRoofSegmentPlanLinework(dutchSegment())

    expect(linework.ridges).toEqual([
      [
        [-2.5, 0],
        [2.5, 0],
      ],
    ])
    expect(linework.breaks).toEqual([
      [
        [-2.5, 1.5],
        [2.5, 1.5],
      ],
      [
        [2.5, 1.5],
        [2.5, -1.5],
      ],
      [
        [2.5, -1.5],
        [-2.5, -1.5],
      ],
      [
        [-2.5, -1.5],
        [-2.5, 1.5],
      ],
    ])
    expect(linework.hips).toContainEqual([
      [-4, 3],
      [-2.5, 1.5],
    ])
    expect(linework.hips).toContainEqual([
      [4, 3],
      [2.5, 1.5],
    ])
  })

  test('draws a dutch depth-axis upper ridge when the depth exceeds the width', () => {
    const linework = getRoofSegmentPlanLinework(dutchSegment({ width: 6, depth: 8 }))

    expect(linework.ridges).toEqual([
      [
        [0, 2.5],
        [0, -2.5],
      ],
    ])
    expect(linework.breaks).toEqual([
      [
        [-1.5, 2.5],
        [1.5, 2.5],
      ],
      [
        [1.5, 2.5],
        [1.5, -2.5],
      ],
      [
        [1.5, -2.5],
        [-1.5, -2.5],
      ],
      [
        [-1.5, -2.5],
        [-1.5, 2.5],
      ],
    ])
    expect(linework.hips).toContainEqual([
      [-3, 4],
      [-1.5, 2.5],
    ])
    expect(linework.hips).toContainEqual([
      [3, -4],
      [1.5, -2.5],
    ])
  })

  test('shortens dutch waist length along the ridge axis', () => {
    const linework = getRoofSegmentPlanLinework(dutchSegment({ dutchWaistLengthRatio: 0.5 }))

    expect(linework.ridges).toEqual([
      [
        [-1.25, 0],
        [1.25, 0],
      ],
    ])
    expect(linework.breaks).toEqual([
      [
        [-1.25, 1.5],
        [1.25, 1.5],
      ],
      [
        [1.25, 1.5],
        [1.25, -1.5],
      ],
      [
        [1.25, -1.5],
        [-1.25, -1.5],
      ],
      [
        [-1.25, -1.5],
        [-1.25, 1.5],
      ],
    ])
  })
})

describe("a selected roof plane's handles", () => {
  const roof = RoofNode.parse({ id: 'roof_test', children: ['rseg_test'] })
  const node = dutchSegment({ parentId: roof.id, roofType: 'gable' })
  const eave = getRoofSegmentVisibleTopBounds(node)
  const at = (kind: string) =>
    (
      roofSegmentDefinition.handles as (n: RoofSegmentNode) => {
        kind: string
        axis?: string
        latchGroup?: string
        placement: { position: (n: RoofSegmentNode) => readonly [number, number, number] }
      }[]
    )(node)
      .filter((handle) => handle.kind === kind && handle.axis !== 'y' && !handle.latchGroup)
      .map((handle) => handle.placement.position(node))

  test('the plan draws none of its own: they come from its descriptors in both views', () => {
    const geometry = buildRoofSegmentFloorplan(node, {
      parent: roof,
      viewState: { selected: true },
    } as GeometryContext) as Extract<FloorplanGeometry, { kind: 'group' }>
    expect(geometry.children.map((child) => child.kind)).toEqual(['polygon', 'polygon'])
    expect(roofSegmentDefinition.floorplanAffordances).toBeUndefined()
  })

  test('the rotate handle sits past the eave', () => {
    const [[, , z] = [0, 0, 0]] = at('angle')
    expect(z).toBeGreaterThan(eave.maxZ)
  })

  test('the resize arrows sit past the eaves and rakes', () => {
    const arrows = at('extent')
    expect(arrows).toHaveLength(4)
    for (const [x, , z] of arrows)
      expect(x > eave.maxX || x < eave.minX || z > eave.maxZ || z < eave.minZ).toBe(true)
  })
})
