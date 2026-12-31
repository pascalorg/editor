import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  LevelNode,
  RoofGlazing,
  RoofNode,
  RoofSegmentNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { addRoofElement } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import { generateRoofSegmentGeometry, useViewer } from '@pascal-app/viewer'
import { DoubleSide, Group, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { installMountedScene } from '../__tests__/harness'

installMountedScene()

const forms = [
  'hip',
  'gable',
  'shed',
  'gambrel',
  'dutch',
  'mansard',
  'flat',
  'conical',
  'barrel',
] as const

function fixture(overrides: Partial<RoofSegmentNode> = {}) {
  const building = BuildingNode.parse({
    id: 'building_native',
    position: [31, 8, -19],
    rotation: [0, 0.35, 0],
    children: ['level_roof'],
  })
  const level = LevelNode.parse({
    id: 'level_roof',
    parentId: building.id,
    children: ['roof_native'],
  })
  const roof = RoofNode.parse({
    id: 'roof_native',
    parentId: level.id,
    position: [2, 1, -3],
    rotation: -0.4,
    children: ['rseg_native'],
  })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_native',
    parentId: roof.id,
    position: [-1, 0.7, 2],
    rotation: 0.6,
    roofType: 'gable',
    width: 12,
    depth: 8,
    pitch: 30,
    wallHeight: 2,
    children: [],
    ...overrides,
  })
  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [building, level, roof, segment].map((node) => [node.id, node]),
  )
  useScene.setState({ nodes, rootNodeIds: [building.id], readOnly: false, dirtyNodes: new Set() })
  const buildingObject = new Group()
  buildingObject.position.fromArray(building.position)
  buildingObject.rotation.set(...building.rotation)
  const levelObject = new Group()
  levelObject.position.y = 6
  const roofObject = new Group()
  roofObject.position.fromArray(roof.position)
  roofObject.rotation.y = roof.rotation
  const segmentObject = new Group()
  segmentObject.position.fromArray(segment.position)
  segmentObject.rotation.y = segment.rotation
  buildingObject.add(levelObject)
  levelObject.add(roofObject)
  roofObject.add(segmentObject)
  buildingObject.updateMatrixWorld(true)
  for (const [id, object] of [
    [building.id, buildingObject],
    [level.id, levelObject],
    [roof.id, roofObject],
    [segment.id, segmentObject],
  ] as const)
    sceneRegistry.nodes.set(id, object)
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  clearSceneHistory()
  return { building, level, roof, segment, segmentObject }
}

/**
 * The upward faces a vertical ray at `[x, z]` meets on the rendered segment, topmost first. The
 * threshold only leaves out vertical walls and frames. This is not browser or GPU evidence.
 */
function renderedTops(segment: RoofSegmentNode, x: number, z: number) {
  const geometry = generateRoofSegmentGeometry(segment)
  const materials = Array.from({ length: 8 }, () => new MeshBasicMaterial({ side: DoubleSide }))
  const mesh = new Mesh(geometry, materials)
  mesh.updateMatrixWorld(true)
  const hits = new Raycaster(new Vector3(x, 100, z), new Vector3(0, -1, 0))
    .intersectObject(mesh)
    .filter((entry) => (entry.face?.normal.y ?? 0) > 0.1)
  geometry.dispose()
  for (const material of materials) material.dispose()
  return hits
}

/** Places a chimney with the agent operation where `local` is on the plan of the level. */
function placeChimney(f: ReturnType<typeof fixture>, local: Vector3) {
  const point = sceneRegistry.nodes
    .get(f.level.id)!
    .worldToLocal(f.segmentObject.localToWorld(local.clone()))
  const outcome = addRoofElement(
    useScene.getState().nodes,
    { kind: 'chimney', id: f.segment.id, point: [point.x, point.z] },
    { activeLevelId: null },
  )
  expect(outcome.changes?.create).toHaveLength(1)
  const node = outcome.changes?.create?.[0]?.node
  if (node?.type !== 'chimney') throw new Error('Expected one native chimney construction')
  return node
}

function closeRenderedPosition(actual: readonly number[], expected: readonly number[]) {
  expect(actual).toHaveLength(3)
  expect(actual[0]).toBeCloseTo(expected[0]!, 8)
  expect(actual[2]).toBeCloseTo(expected[2]!, 8)
  // Native BufferGeometry stores Float32 vertices. For this bounded (<100 m)
  // fixture, 20 micrometres covers representation/intersection roundoff, not a
  // physical seating offset, trim allowance or configurable production epsilon.
  expect(Math.abs(actual[1]! - expected[1]!)).toBeLessThanOrEqual(0.00002)
}

describe('strict operation against actual native covering triangles', () => {
  for (const roofType of forms) {
    test(`${roofType} stores the physical covering seat through the strict operation`, () => {
      const f = fixture({ roofType, ...(roofType === 'barrel' ? { barrelSegments: 7 } : {}) })
      const covering = renderedTops(f.segment, 0.75, 1.5).find(
        (entry) => entry.face?.materialIndex === 3,
      )!
      const node = placeChimney(f, covering.point)
      expect(node).toMatchObject({ parentId: f.segment.id, roofSegmentId: f.segment.id })
      closeRenderedPosition(node.position, covering.point.toArray())
    })
  }

  test('a stored shed piece physically ends before the high eave of its rectangle', () => {
    const { segment } = fixture({
      roofType: 'shed',
      width: 8,
      depth: 6,
      managedByParent: false,
      wallThickness: 0,
      overhang: 0,
      gableOverhang: 0,
      shedFootprintPieces: [
        [
          [-4, -1],
          [4, -1],
          [4, 3],
          [-4, 3],
        ],
      ],
    })
    expect(renderedTops(segment, 0.5, 1)).not.toEqual([])
    expect(renderedTops(segment, 0.5, -3)).toEqual([])
  })

  test('empty glazed bay refusal and frame support agree with actual rendered geometry', () => {
    const f = fixture({
      roofType: 'gable',
      roofSystem: 'glazed',
      position: [0, 0, 0],
      rotation: 0,
      wallThickness: 0,
      overhang: 0,
      gableOverhang: 0,
      glazing: RoofGlazing.parse({
        across: { layout: 'count', count: 1 },
        along: { layout: 'count', count: 1 },
        panelType: 'empty',
        glazedEnds: false,
      }),
    })
    const [frame] = renderedTops(f.segment, -5.99, 1)
    closeRenderedPosition(placeChimney(f, frame!.point).position, frame!.point.toArray())

    expect(renderedTops(f.segment, 0, 1)).toEqual([])
    let refusal: unknown
    try {
      placeChimney(f, new Vector3(0, 0, 1))
    } catch (error) {
      refusal = error
    }
    expect(isAgentRefusal(refusal) && refusal.code).toBe('roof_point_outside_segment')
  })
})
