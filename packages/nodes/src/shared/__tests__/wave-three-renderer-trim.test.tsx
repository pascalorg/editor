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
import type { ReactElement } from 'react'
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
  let count = 0
  root?.traverse((obj) => {
    if (obj instanceof Mesh) count += obj.geometry.getAttribute('position')?.count ?? 0
  })
  return count
}

function seedSegmentScene(segment: RoofSegmentNode, accessory: AnyNode) {
  const level = LevelNode.parse({ id: 'level_trim_test', height: 3 })
  const roof = RoofNode.parse({ parentId: level.id, children: [segment.id] })
  const linkedSegment = { ...segment, parentId: roof.id, children: [accessory.id] }
  level.children = [roof.id]
  const nodes = Object.fromEntries(
    [level, roof, linkedSegment, accessory].map((n) => [n.id, n]),
  ) as Record<AnyNodeId, AnyNode>
  useScene.setState({ nodes, rootNodeIds: [level.id] })
  return { level, roof, segment: linkedSegment }
}

const gable = { roofType: 'gable', width: 8, depth: 6, wallHeight: 0.4, overhang: 0.4 } as const

test('cupola rebuilds clipped geometry when host roof segment pitch changes', async () => {
  // The front trim crosses the cupola's footprint, so the slope tilt changes the clip cut.
  const segment20 = RoofSegmentNode.parse({ ...gable, pitch: 20, trim: { front: 3.1 } })
  const cupola = CupolaNode.parse({
    parentId: segment20.id,
    roofSegmentId: segment20.id,
    position: [0, 1.5, 0.2],
    width: 1.4,
    depth: 1.4,
    height: 1.6,
  })
  const { segment } = seedSegmentScene(segment20, cupola)
  const segment60: RoofSegmentNode = { ...segment, pitch: 60 }
  const [expected20, expected60] = [segment, segment60].map((host) =>
    buildPlainCupolaGeometry({
      node: cupola,
      detail: 'high',
      deps: { segment: host as unknown as JsonValue },
      depsVersion: String(host.pitch),
    }).parts.reduce((sum, p) => sum + p.positions.length / 3, 0),
  )
  expect(expected60).not.toBe(expected20)

  const renderer = await create(<CupolaRenderer node={cupola} />)
  try {
    expect(totalVertices(sceneRegistry.nodes.get(cupola.id))).toBe(expected20)
    await act(async () =>
      useScene.setState((state) => ({ nodes: { ...state.nodes, [segment.id]: segment60 } })),
    )
    expect(totalVertices(sceneRegistry.nodes.get(cupola.id))).toBe(expected60)
  } finally {
    await renderer.unmount()
  }
})

const cube = (size: number) => ({ width: size, depth: size, height: size })
const liveTrimCases = [
  [CupolaRenderer, CupolaNode.parse({ position: [-2.5, 1.4, 1], ...cube(1), height: 1.2 }), 4],
  [ChimneyRenderer, ChimneyNode.parse({ position: [-2.5, 0, 1], width: 0.8, depth: 0.8 }), 4],
  [DormerRenderer, DormerNode.parse({ position: [-2.5, 0.8, 1.5], ...cube(1.4) }), 4.5],
] as const

test.each(liveTrimCases)(
  '%p clips away during a host trim drag and returns when it is cancelled',
  async (Renderer, draft, left) => {
    const host = RoofSegmentNode.parse({ ...gable, pitch: 30 })
    const node = { ...draft, parentId: host.id, roofSegmentId: host.id } as never as AnyNode
    const { segment } = seedSegmentScene(host, node)
    const Component = Renderer as (props: { node: AnyNode }) => ReactElement
    const renderer = await create(<Component node={node} />)
    const vertices = () => totalVertices(sceneRegistry.nodes.get(node.id))
    try {
      const initial = vertices()
      expect(initial).toBeGreaterThan(0)
      // The accessory sits at x = -2.5, inside the trim from the left edge (x ≈ -4.4).
      const trim = { trim: { left } } as Partial<RoofSegmentNode>
      await act(async () => useLiveNodeOverrides.getState().set(segment.id, trim))
      expect(vertices()).toBe(0)
      await act(async () => useLiveNodeOverrides.getState().clear(segment.id))
      expect(vertices()).toBe(initial)
    } finally {
      await renderer.unmount()
    }
  },
)
