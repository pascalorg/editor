import { expect, test } from 'bun:test'
import {
  area,
  containsPoint,
  RoofNode,
  RoofSegmentNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Object3D } from 'three'
import { buildRoofFloorplan } from '../roof/floorplan'
import { resolveRoofSegmentHit } from '../shared/roof-segment-hit'
import { fittedPlan } from './fitted-plan'
import { buildRoofSegmentFloorplan } from './floorplan'

test('fitted roof selection and its plan outline preserve a light well after resizing', () => {
  const roof = RoofNode.parse({ children: ['rseg_open'], position: [12, 0, 5] })
  const node = RoofSegmentNode.parse({
    parentId: roof.id,
    id: 'rseg_open',
    roofType: 'shed',
    pitch: 30,
    width: 8,
    depth: 4,
    fittedSurface: {
      width: 4,
      depth: 4,
      positions: [-2, 0, -2, 2, 0, -2, 2, 0, 2, -2, 0, 2, -1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1],
      indices: [0, 1, 5, 5, 4, 0, 1, 2, 6, 6, 5, 1, 2, 3, 7, 7, 6, 2, 3, 0, 4, 4, 7, 3],
    },
  })
  const projected = fittedPlan(node, (x, z) => [x, z])!
  expect(area(projected)).toBe(24)
  expect(containsPoint(projected, [0, 0])).toBe(false)
  expect(containsPoint(projected, [3, 0])).toBe(true)
  const previous = useScene.getState()
  try {
    const mesh = new Object3D()
    mesh.position.set(...roof.position)
    sceneRegistry.nodes.set(node.id, mesh)
    useScene.setState({ nodes: { [node.id]: node, [roof.id]: roof } })
    expect(resolveRoofSegmentHit(roof, 12, 3, 5)).toBeNull()
    expect(resolveRoofSegmentHit(roof, 15, 3, 5)?.segment.id).toBe(node.id)
  } finally {
    sceneRegistry.nodes.delete(node.id)
    useScene.setState(previous)
  }
  const ctx = { parent: roof, children: [], siblings: [], resolve: () => undefined }
  const part = buildRoofSegmentFloorplan(node, ctx)
  const hit = part?.kind === 'group' ? part.children[0] : undefined
  expect(hit?.kind).toBe('path')
  if (hit?.kind === 'path') {
    expect(hit.fillRule).toBe('evenodd')
    expect(hit.d.match(/M/g)).toHaveLength(2)
  }
  const plan = buildRoofFloorplan(roof, { ...ctx, parent: null, children: [node] })
  expect(plan?.kind === 'group' && plan.children.filter((g) => g.kind === 'polygon')).toHaveLength(
    2,
  )
})

test('trim follows a resized and rotated fitted sheet in parent outline and segment hit area', () => {
  const roof = RoofNode.parse({ children: ['rseg_sheet'], position: [8, 0, 4] })
  const node = RoofSegmentNode.parse({
    parentId: roof.id,
    id: 'rseg_sheet',
    roofType: 'shed',
    pitch: 26,
    width: 8,
    depth: 4,
    rotation: Math.PI / 2,
    fittedSurface: {
      width: 4,
      depth: 4,
      positions: [-2, 0, -2, 2, 0, -2, 2, 0, 2, -2, 0, 2],
      indices: [0, 1, 2, 0, 2, 3],
    },
    trim: { left: 1, right: 2, front: 0.5, back: 0.5, backLeftX: 1, backLeftZ: 0.5, frontRight: 1 },
  })
  const projected = fittedPlan(node, (x, z) => [x, z])!
  expect(area(projected)).toBeCloseTo(14.25)
  expect(containsPoint(projected, [1.95, 1.45])).toBe(false)
  expect(containsPoint(projected, [-2.95, -1.45])).toBe(false)
  expect(containsPoint(projected, [0, 0])).toBe(true)
  const ctx = { parent: roof, children: [], siblings: [], resolve: () => undefined }
  const plan = buildRoofFloorplan(roof, { ...ctx, parent: null, children: [node] })
  const ring = plan?.kind === 'group' ? plan.children.find((g) => g.kind === 'polygon') : undefined
  if (ring?.kind !== 'polygon') throw Error('no outline')
  const part = buildRoofSegmentFloorplan(node, ctx)
  const hit = part?.kind === 'group' ? part.children[0] : undefined
  if (hit?.kind !== 'path') throw Error('no hit')
  expect(hit.d).toBe(`M${ring.points.map(([x, z]) => `${x} ${z}`).join('L')}Z`)
  expect(Math.max(...ring.points.map((p) => p[0]))).toBeCloseTo(9.5)
  expect(Math.max(...ring.points.map((p) => p[1]))).toBeCloseTo(7)
})

test('removing the last corner of an irregular roof leaves no synthetic rectangular picking target', () => {
  const roof = RoofNode.parse({ children: ['rseg_corner'] })
  const node = RoofSegmentNode.parse({
    id: 'rseg_corner',
    parentId: roof.id,
    roofType: 'shed',
    width: 4,
    depth: 4,
    trim: { left: 3, back: 3 },
    fittedSurface: {
      width: 4,
      depth: 4,
      positions: [-2, 0, -2, 2, 0, -2, -2, 0, 2],
      indices: [0, 1, 2],
    },
  })
  const ctx = { parent: roof, children: [], siblings: [], resolve: () => undefined }
  expect(fittedPlan(node, (x, z) => [x, z])).toEqual([])
  expect(buildRoofSegmentFloorplan(node, ctx)).toBeNull()
  expect(buildRoofFloorplan(roof, { ...ctx, parent: null, children: [node] })).toBeNull()
})
