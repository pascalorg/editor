import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ClassElementNode,
  defineElementType,
  ElementNode,
  ElementTypeNode,
  LevelNode,
  placeElement,
  placeElementSet,
  registerNode,
  resolveElementTransform,
  sceneRegistry,
  updateElementType,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { NodeRenderer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { type Group, type InstancedMesh, Matrix4 } from 'three'
import {
  GeometrySystem,
  installMountedScene,
  LevelSystem,
  systemViewer as useViewer,
} from '../__tests__/harness'
import { createBuiltinGeometryBuilder } from '../geometry'
import { addCompositeAncestors } from '../shared/node-batch/candidates'
import { elementRenderDefinition } from './definition.render'

installMountedScene()
let restoreViewer: () => void
beforeEach(() => {
  const state = useViewer.getState()
  restoreViewer = () => useViewer.setState(state, true)
  registerNode(elementRenderDefinition)
})
afterEach(() => restoreViewer())

const square = (r: number) =>
  [0, 1, 1, 0].map((u, i): [number, number] => [u ? r : -r, i > 1 ? r : -r])
const record = (fn: Parameters<typeof useScene.document.transact>[1]) =>
  useScene.document.transact({ origin: 'local', history: 'record' }, fn)

async function mountLevel(levelId: string) {
  const renderer = await create(
    <>
      <NodeRenderer nodeId={levelId} />
      <GeometrySystem />
      <LevelSystem />
    </>,
  )
  const frame = async () => {
    await act(async () => renderer.advanceFrames(1, 1 / 60))
    sceneRegistry.nodes.get(levelId)!.updateMatrixWorld(true)
  }
  return { renderer, frame }
}
const instanced = (id: string) =>
  (sceneRegistry.nodes.get(id) as Group).children.find(
    (c) => (c as InstancedMesh).isInstancedMesh,
  ) as InstancedMesh

test.each(['stacked', 'exploded'] as const)(
  'mounted %s geometry follows hosted frames and rebuilds every type user in the frame pipeline',
  async (mode) => {
    const building = BuildingNode.parse({ children: ['level_lower', 'level_element_render'] })
    const lower = LevelNode.parse({ id: 'level_lower', parentId: building.id, level: 0, height: 3 })
    const level = LevelNode.parse({ id: 'level_element_render', parentId: building.id, level: 1 })
    useScene.setState({
      nodes: { [building.id]: building, [lower.id]: lower, [level.id]: level },
      rootNodeIds: [building.id],
    })
    useViewer.setState({ levelMode: mode })
    const doc = useScene.document
    const { type, first, second, hosted } = useScene.transaction(() => {
      const frame = { origin: [0, 1, 0.5], uAxis: [1, 0, 0], normal: [0, 0, 1] } as const
      const surface = { surfaceId: 'front', frame, polygon: square(1), thickness: 0.2 }
      const type = defineElementType(doc, {
        bimClass: 'communications-appliance',
        shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
        params: { height: 2 },
        contracts: { hostsOpening: [{ ...surface, cutMode: 'none' }] },
      }).node
      const generator = { kind: 'linear', axis: [1, 0, 0], count: 12, pitch: 2 } as const
      const first = placeElementSet(doc, {
        typeId: type.id,
        containedIn: level.id,
        position: [2, 3, 4],
        rotation: [0, 0.5, 0],
        generator: { ...generator, align: 'start', namePattern: '{n}' },
      }).node
      const second = placeElement(doc, {
        typeId: type.id,
        containedIn: level.id,
        position: [-5, 0, 0],
      })
      const hostedBy = { hostId: first.id, hostPlacementId: 'pl_i_7', surfaceId: 'front' } as const
      const hosted = placeElement(doc, {
        typeId: type.id,
        containedIn: level.id,
        hostedBy: { ...hostedBy, cutMode: 'none' },
        position: [0.2, 0.3, 0.1],
      })
      return { type, first, second: second.node, hosted: hosted.node }
    })
    const { renderer, frame } = await mountLevel(level.id)
    const groups = sceneRegistry.nodes as Map<string, Group>
    // An exploded level lifts its world matrices by 5 m on Y.
    const expectWorld = (
      actual: ArrayLike<number>,
      expected: ArrayLike<number>,
      digits: number,
    ) => {
      for (let i = 0; i < 16; i++)
        expect(actual[i]!).toBeCloseTo(
          expected[i]! + (i === 13 && mode === 'exploded' ? 5 : 0),
          digits,
        )
    }
    // Deliberately build children first.
    useScene.getState().dirtyNodes.clear()
    for (const node of [hosted, second, first]) useScene.getState().markDirty(node.id)
    try {
      await frame()
      for (const node of [first, second, hosted]) {
        const expected = resolveElementTransform(doc, { nodeId: node.id })
        expectWorld(groups.get(node.id)!.matrixWorld.elements, expected, 8)
      }
      const firstMesh = instanced(first.id)
      expect(firstMesh.count).toBe(12)
      const local = new Matrix4()
      firstMesh.getMatrixAt(7, local)
      const expected = resolveElementTransform(doc, { nodeId: first.id, placementId: 'pl_i_7' })
      expectWorld(firstMesh.matrixWorld.clone().multiply(local).elements, expected, 6)

      const original = groups.get(hosted.id)!.matrix.clone()
      const pose = { position: [0.4, 0.5, 0.2] as [number, number, number], rotation: 0.3 }
      await act(async () => useLiveTransforms.getState().set(hosted.id, pose))
      await frame()
      await act(async () => useLiveTransforms.getState().clear(hosted.id))
      // Clearing a live transform must restore the semantic chart before the next frame.
      expect(groups.get(hosted.id)!.matrix.elements).toEqual(original.elements)
      const rows = first.placements!.rows.map((r) => ({
        ...r,
        pose: [r.pose[0] + 3, ...r.pose.slice(1)],
      }))
      await act(async () =>
        useLiveNodeOverrides
          .getState()
          .set(first.id, { placements: { ...first.placements!, rows } } as never),
      )
      await frame()
      expect(groups.get(hosted.id)!.position.x).toBeCloseTo(original.elements[12]! + 3, 6)
      await act(async () => useLiveNodeOverrides.getState().clear(first.id))
      await frame()

      const before = [first, second, hosted].map((n) => instanced(n.id))
      useScene.transaction(() => updateElementType(doc, type.id, { params: { height: 4 } }))
      await frame()
      for (const [i, node] of [first, second, hosted].entries()) {
        expect(instanced(node.id)).not.toBe(before[i])
        expect(instanced(node.id).geometry.boundingBox!.max.y).toBe(4)
      }
    } finally {
      await renderer.unmount()
    }
  },
)

test('hosted opening edits, type edits and live overrides rebuild the same cap as headless export', async () => {
  const level = LevelNode.parse({ id: 'level_opening_edits' })
  const frame = { origin: [0, 0.2, 0], uAxis: [1, 0, 0], normal: [0, 1, 0] } as const
  const surface = { surfaceId: 'top', frame, polygon: square(4), thickness: 0.2 }
  const host = ElementNode.parse({
    id: 'element_slab_edits',
    bimClass: 'slab',
    parentId: level.id,
    containedIn: level.id,
    shapeSource: { kind: 'recipe', recipeId: 'pascal:extruded-slab', version: 1 },
    contracts: { hostsOpening: [{ ...surface, cutMode: 'analytic-2d' }] },
  })
  const type = ElementTypeNode.parse({
    id: 'element-type_aperture',
    bimClass: 'opening-element',
    shapeSource: { kind: 'none' },
    params: { width: 1, height: 1 },
  })
  const child = ClassElementNode.parse({
    id: 'element_aperture',
    type: 'opening-element',
    typeId: type.id,
    parentId: host.id,
    containedIn: level.id,
    hostedBy: { hostId: host.id, surfaceId: 'top', cutMode: 'through' },
  })
  level.children = [host.id]
  host.children = [child.id]
  useScene.setState({
    nodes: { [level.id]: level, [host.id]: host, [child.id]: child, [type.id]: type },
    rootNodeIds: [level.id],
  })
  const { renderer, frame: advance } = await mountLevel(level.id)
  /** Top-cap area (y = 0.2) of a triangle soup. */
  const area = (positions: ArrayLike<number>, indices?: ArrayLike<number>) => {
    let sum = 0
    for (let i = 0; i < (indices?.length ?? positions.length / 3); i += 3) {
      const [a, b, c] = [0, 1, 2].map((j) => {
        const k = (indices?.[i + j] ?? i + j) * 3
        return [positions[k]!, positions[k + 1]!, positions[k + 2]!]
      }) as [number[], number[], number[]]
      if (![a, b, c].every((v) => Math.abs(v[1]! - 0.2) < 1e-6)) continue
      sum += Math.abs((b[0]! - a[0]!) * (c[2]! - a[2]!) - (b[2]! - a[2]!) * (c[0]! - a[0]!)) / 2
    }
    return sum
  }
  const edit = (id: string, params: object) => () =>
    useScene.transaction(() => record((tx) => tx.updateNode(id, { params })))
  const live = (id: string, params?: object) => () =>
    params
      ? useLiveNodeOverrides.getState().set(id, { params })
      : useLiveNodeOverrides.getState().clear(id)
  // Each step edits the opening, its type or a live override; the cap must match headless export.
  const steps: Array<[() => unknown, number]> = [
    [() => useScene.getState().markDirty(host.id), 63],
    [edit(child.id, { width: 2, height: 2 }), 60],
    [edit(child.id, {}), 63],
    [
      () =>
        useScene.transaction(() =>
          updateElementType(useScene.document, type.id, { params: { width: 3, height: 2 } }),
        ),
      58,
    ],
    [live(child.id, { width: 3, height: 3 }), 55],
    [live(child.id), 58],
    [live(type.id, { width: 4, height: 2 }), 56],
    [live(type.id), 58],
    [() => useScene.transaction(() => record((tx) => tx.deleteNode(child.id))), 64],
  ]
  try {
    for (const [change, expected] of steps) {
      await act(async () => void change())
      await advance()
      const mesh = instanced(host.id)
      const rendered = area(
        mesh.geometry.getAttribute('position').array,
        mesh.geometry.index?.array,
      )
      const nodes = { ...useScene.getState().nodes }
      for (const [id, patch] of useLiveNodeOverrides.getState().overrides)
        nodes[id as AnyNodeId] = { ...nodes[id as AnyNodeId]!, ...patch } as AnyNode
      const headless = createBuiltinGeometryBuilder(nodes)(nodes[host.id]!)!.parts[0]!
      expect(rendered).toBeCloseTo(expected, 5)
      expect(rendered).toBeCloseTo(area(headless.positions, headless.indices), 5)
    }
    // An opening edit releases its batched host.
    const release = new Set<string>()
    addCompositeAncestors(child.id, { ...useScene.getState().nodes, [child.id]: child }, release)
    expect(release.has(host.id)).toBe(true)
  } finally {
    await renderer.unmount()
  }
})
