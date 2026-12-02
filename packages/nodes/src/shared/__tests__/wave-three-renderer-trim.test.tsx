import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ChimneyNode,
  CupolaNode,
  DormerNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { clearMaterialCache } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { Mesh, type Object3D } from 'three'
import ChimneyRenderer from '../../chimney/renderer'
import { buildPlainCupolaGeometry } from '../../cupola/plain-geometry'
import CupolaRenderer from '../../cupola/renderer'
import DormerRenderer from '../../dormer/renderer'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}

let previousNodes: ReturnType<typeof useScene.getState>['nodes']

beforeEach(() => {
  previousNodes = useScene.getState().nodes
  useLiveNodeOverrides.getState().clearAll()
})

afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  useScene.setState({ nodes: previousNodes })
  clearMaterialCache()
})

function totalVertices(root: Object3D | undefined): number {
  if (!root) return 0
  let count = 0
  root.traverse((obj) => {
    if (obj instanceof Mesh) {
      const pos = obj.geometry.getAttribute('position')
      if (pos) count += pos.count
    }
  })
  return count
}

function seedSegmentScene(segment: RoofSegmentNode, accessory: AnyNode) {
  const level = LevelNode.parse({ id: 'level_trim_test', height: 3 })
  const roof = RoofNode.parse({
    id: 'roof_trim_test',
    parentId: level.id,
    children: [segment.id],
  })
  const linkedSegment: RoofSegmentNode = {
    ...segment,
    parentId: roof.id,
    children: [accessory.id],
  }
  level.children = [roof.id]
  const nodes = Object.fromEntries(
    [level, roof, linkedSegment, accessory].map((n) => [n.id, n]),
  ) as Record<AnyNodeId, AnyNode>
  useScene.setState({ nodes, rootNodeIds: [level.id] })
  return { level, roof, segment: linkedSegment }
}

test('cupola rebuilds clipped geometry when host roof segment pitch changes', async () => {
  const segment20 = RoofSegmentNode.parse({
    id: 'rseg_cupola_pitch',
    roofType: 'gable',
    width: 8,
    depth: 6,
    pitch: 20,
    wallHeight: 0.4,
    overhang: 0.4,
    // Trim right across the cupola's Z footprint so changing slope tilt changes the clip cut.
    trim: { front: 3.1 },
  })
  const cupola = CupolaNode.parse({
    id: 'cupola_pitch',
    parentId: segment20.id,
    roofSegmentId: segment20.id,
    position: [0, 1.5, 0.2],
    width: 1.4,
    depth: 1.4,
    height: 1.6,
  })
  const { segment } = seedSegmentScene(segment20, cupola)

  const expected20 = buildPlainCupolaGeometry({
    node: cupola,
    detail: 'high',
    deps: { segment: segment as unknown as JsonValue },
    depsVersion: '20',
  }).parts.reduce((sum, p) => sum + p.positions.length / 3, 0)
  const segment60: RoofSegmentNode = { ...segment, pitch: 60 }
  const expected60 = buildPlainCupolaGeometry({
    node: cupola,
    detail: 'high',
    deps: { segment: segment60 as unknown as JsonValue },
    depsVersion: '60',
  }).parts.reduce((sum, p) => sum + p.positions.length / 3, 0)
  expect(expected60).not.toBe(expected20)

  const renderer = await create(<CupolaRenderer node={cupola} />)
  try {
    const group = sceneRegistry.nodes.get(cupola.id)
    expect(totalVertices(group)).toBe(expected20)

    await act(async () => {
      useScene.setState((state) => ({
        nodes: { ...state.nodes, [segment.id]: segment60 },
      }))
    })
    expect(totalVertices(sceneRegistry.nodes.get(cupola.id))).toBe(expected60)
  } finally {
    await renderer.unmount()
  }
})

test('cupola updates live during host roof segment trim override drags', async () => {
  const baseSegment = RoofSegmentNode.parse({
    id: 'rseg_cupola_live_trim',
    roofType: 'gable',
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 0.4,
    overhang: 0.4,
  })
  const cupola = CupolaNode.parse({
    id: 'cupola_live_trim',
    parentId: baseSegment.id,
    roofSegmentId: baseSegment.id,
    position: [-2.5, 1.4, 1.0],
    width: 1.0,
    depth: 1.0,
    height: 1.2,
  })
  const { segment } = seedSegmentScene(baseSegment, cupola)

  const renderer = await create(<CupolaRenderer node={cupola} />)
  try {
    const initialVerts = totalVertices(sceneRegistry.nodes.get(cupola.id))
    expect(initialVerts).toBeGreaterThan(0)

    // Live trim drag from the left past the cupola at x = -2.5 (left edge is at x ≈ -4.4).
    await act(async () => {
      useLiveNodeOverrides.getState().set(segment.id, {
        trim: { left: 4.0 },
      } as Partial<RoofSegmentNode>)
    })
    expect(totalVertices(sceneRegistry.nodes.get(cupola.id))).toBe(0)

    // Cancelling the drag restores the full cupola.
    await act(async () => {
      useLiveNodeOverrides.getState().clear(segment.id)
    })
    expect(totalVertices(sceneRegistry.nodes.get(cupola.id))).toBe(initialVerts)
  } finally {
    await renderer.unmount()
  }
})

test('chimney updates live during host roof segment trim override drags', async () => {
  const baseSegment = RoofSegmentNode.parse({
    id: 'rseg_chimney_live_trim',
    roofType: 'gable',
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 0.4,
    overhang: 0.4,
  })
  const chimney = ChimneyNode.parse({
    id: 'chimney_live_trim',
    parentId: baseSegment.id,
    roofSegmentId: baseSegment.id,
    position: [-2.5, 0, 1.0],
    width: 0.8,
    depth: 0.8,
  })
  const { segment } = seedSegmentScene(baseSegment, chimney)

  const renderer = await create(<ChimneyRenderer node={chimney} />)
  try {
    const initialVerts = totalVertices(sceneRegistry.nodes.get(chimney.id))
    expect(initialVerts).toBeGreaterThan(0)

    await act(async () => {
      useLiveNodeOverrides.getState().set(segment.id, {
        trim: { left: 4.0 },
      } as Partial<RoofSegmentNode>)
    })
    expect(totalVertices(sceneRegistry.nodes.get(chimney.id))).toBe(0)

    await act(async () => {
      useLiveNodeOverrides.getState().clear(segment.id)
    })
    expect(totalVertices(sceneRegistry.nodes.get(chimney.id))).toBe(initialVerts)
  } finally {
    await renderer.unmount()
  }
})

test('dormer updates live during host roof segment trim override drags', async () => {
  const baseSegment = RoofSegmentNode.parse({
    id: 'rseg_dormer_live_trim',
    roofType: 'gable',
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 0.4,
    overhang: 0.4,
  })
  const dormer = DormerNode.parse({
    id: 'dormer_live_trim',
    parentId: baseSegment.id,
    roofSegmentId: baseSegment.id,
    position: [-2.5, 0.8, 1.5],
    width: 1.4,
    depth: 1.4,
    height: 1.4,
  })
  const { segment } = seedSegmentScene(baseSegment, dormer)

  const renderer = await create(<DormerRenderer node={dormer} />)
  try {
    const initialVerts = totalVertices(sceneRegistry.nodes.get(dormer.id))
    expect(initialVerts).toBeGreaterThan(0)

    await act(async () => {
      useLiveNodeOverrides.getState().set(segment.id, {
        trim: { left: 4.5 },
      } as Partial<RoofSegmentNode>)
    })
    expect(totalVertices(sceneRegistry.nodes.get(dormer.id))).toBe(0)

    await act(async () => {
      useLiveNodeOverrides.getState().clear(segment.id)
    })
    expect(totalVertices(sceneRegistry.nodes.get(dormer.id))).toBe(initialVerts)
  } finally {
    await renderer.unmount()
  }
})
