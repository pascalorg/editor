import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  BuildingNode,
  defineElementType,
  LevelNode,
  overridePlacement,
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
import { elementRenderDefinition } from './definition.render'

installMountedScene()
let restoreViewer: () => void
beforeEach(() => {
  const state = useViewer.getState()
  restoreViewer = () => useViewer.setState(state, true)
})
afterEach(() => restoreViewer())

test.each(['stacked', 'exploded'] as const)(
  'mounted %s geometry follows hosted frames and rebuilds every type user in the frame pipeline',
  async (mode) => {
    registerNode(elementRenderDefinition)
    const building = BuildingNode.parse({
      id: 'building_element_render',
      children: ['level_lower', 'level_element_render'],
    })
    const lower = LevelNode.parse({ id: 'level_lower', parentId: building.id, level: 0, height: 3 })
    const level = LevelNode.parse({ id: 'level_element_render', parentId: building.id, level: 1 })
    useScene.setState({
      nodes: { [building.id]: building, [lower.id]: lower, [level.id]: level },
      rootNodeIds: [building.id],
    })
    useViewer.setState({ levelMode: mode })
    const doc = useScene.document
    const { type, first, second, hosted } = useScene.transaction(() => {
      const type = defineElementType(doc, {
        bimClass: 'communications-appliance',
        shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
        params: { height: 2 },
        contracts: {
          hostsOpening: [
            {
              surfaceId: 'front',
              frame: { origin: [0, 1, 0.5], uAxis: [1, 0, 0], normal: [0, 0, 1] },
              polygon: [
                [-1, -1],
                [1, -1],
                [1, 1],
                [-1, 1],
              ],
              thickness: 0.2,
              cutMode: 'none',
            },
          ],
        },
      }).node
      const generator = {
        kind: 'linear',
        axis: [1, 0, 0],
        count: 12,
        pitch: 2,
        align: 'start',
        namePattern: '{n}',
      } as const
      const first = placeElementSet(doc, {
        typeId: type.id,
        containedIn: level.id,
        position: [2, 3, 4],
        rotation: [0, 0.5, 0],
        generator: { ...generator, axis: [1, 0, 0] },
      }).node
      const second = placeElement(doc, {
        typeId: type.id,
        containedIn: level.id,
        position: [-5, 0, 0],
      }).node
      const hosted = placeElement(doc, {
        typeId: type.id,
        containedIn: level.id,
        hostedBy: {
          hostId: first.id,
          hostPlacementId: 'pl_i_7',
          surfaceId: 'front',
          cutMode: 'none',
        },
        position: [0.2, 0.3, 0.1],
      }).node
      return { type, first, second, hosted }
    })
    const renderer = await create(
      <>
        <NodeRenderer nodeId={level.id} />
        <GeometrySystem />
        <LevelSystem />
      </>,
    )
    const root = sceneRegistry.nodes.get(level.id)!
    const groups = sceneRegistry.nodes as Map<string, Group>
    // Deliberately build children first.
    useScene.getState().dirtyNodes.clear()
    for (const node of [hosted, second, first]) useScene.getState().markDirty(node.id)
    const frame = async () => {
      await act(async () => {
        await renderer.advanceFrames(1, 1 / 60)
      })
      root.updateMatrixWorld(true)
    }
    try {
      await frame()
      for (const node of [first, second, hosted]) {
        const expected = resolveElementTransform(doc, { nodeId: node.id })
        groups.get(node.id)!.matrixWorld.elements.forEach((value, i) => {
          expect(value).toBeCloseTo(expected[i]! + (i === 13 && mode === 'exploded' ? 5 : 0), 8)
        })
      }
      const firstMesh = groups
        .get(first.id)!
        .children.find((c) => (c as InstancedMesh).isInstancedMesh) as InstancedMesh
      expect(firstMesh.count).toBe(12)
      const local = new Matrix4()
      firstMesh.getMatrixAt(7, local)
      const world = firstMesh.matrixWorld.clone().multiply(local)
      const expected = resolveElementTransform(doc, { nodeId: first.id, placementId: 'pl_i_7' })
      world.elements.forEach((value, i) => {
        expect(value).toBeCloseTo(expected[i]! + (i === 13 && mode === 'exploded' ? 5 : 0), 6)
      })
      const original = groups.get(hosted.id)!.matrix.clone()
      await act(async () =>
        useLiveTransforms.getState().set(hosted.id, { position: [0.4, 0.5, 0.2], rotation: 0.3 }),
      )
      await frame()
      await act(async () => useLiveTransforms.getState().clear(hosted.id))
      // Clearing a live transform must restore the semantic chart before the next frame.
      expect(groups.get(hosted.id)!.matrix.elements).toEqual(original.elements)
      await frame()
      await act(async () =>
        useLiveNodeOverrides.getState().set(first.id, {
          placements: {
            ...first.placements!,
            rows: first.placements!.rows.map((row) => ({
              ...row,
              pose: [row.pose[0] + 3, ...row.pose.slice(1)],
            })),
          },
        } as never),
      )
      await frame()
      expect(groups.get(hosted.id)!.position.x).toBeCloseTo(original.elements[12]! + 3, 6)
      await act(async () => useLiveNodeOverrides.getState().clear(first.id))
      await frame()
      // A rebuild while the level is moving must not bake its interpolation residual locally.
      await act(async () =>
        useViewer.setState({ levelMode: mode === 'stacked' ? 'exploded' : 'stacked' }),
      )
      await frame()
      const localBefore = groups.get(first.id)!.matrix.clone()
      useScene.getState().markDirty(first.id)
      await frame()
      expect(groups.get(first.id)!.matrix.elements).toEqual(localBefore.elements)
      const before = [first, second, hosted].map(
        (n) => groups.get(n.id)!.children.find((c) => (c as InstancedMesh).isInstancedMesh)!,
      )
      useScene.transaction(() => updateElementType(doc, type.id, { params: { height: 4 } }))
      await frame()
      for (const [i, node] of [first, second, hosted].entries()) {
        const mesh = groups
          .get(node.id)!
          .children.find((c) => (c as InstancedMesh).isInstancedMesh) as InstancedMesh
        expect(mesh).not.toBe(before[i])
        expect(mesh.geometry.boundingBox!.max.y).toBe(4)
      }
      // Each source of scene material references must invalidate a previously built element.
      for (const source of ['type', 'row', 'part-type', 'part-row']) {
        await act(async () => {
          useScene.transaction(() => {
            updateElementType(doc, type.id, {
              slots: source === 'type' ? { body: 'scene:mat_paint' } : {},
              parts: [],
            })
            const rows = first.placements!.rows.map((row) => ({ ...row }))
            doc.transact({ origin: 'local', history: 'record' }, (tx) =>
              tx.updateNode(first.id, { placements: { ...first.placements!, rows } }),
            )
            if (source === 'row')
              overridePlacement(
                doc,
                { nodeId: first.id, placementId: 'pl_i_7' },
                { slotOverrides: { body: 'scene:mat_paint' } },
              )
            if (source.startsWith('part')) {
              const partType = defineElementType(doc, {
                bimClass: 'communications-appliance',
                shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
                slots: source === 'part-type' ? { body: 'scene:mat_paint' } : {},
              }).node
              updateElementType(doc, type.id, {
                parts: [
                  {
                    partId: 'box',
                    typeId: partType.id,
                    bimClass: 'communications-appliance',
                    namePattern: 'Box',
                    localPosition: [0, 0, 0],
                    localRotation: [0, 0, 0],
                  },
                ],
              })
              if (source === 'part-row')
                overridePlacement(
                  doc,
                  { nodeId: first.id, placementId: 'pl_i_7', partId: 'box' },
                  { slotOverrides: { body: 'scene:mat_paint' } },
                )
            }
          })
        })
        await frame()
        const previousMesh = groups
          .get(first.id)!
          .children.find((c) => (c as InstancedMesh).isInstancedMesh)
        await act(async () =>
          useScene.getState().addSceneMaterial({
            id: 'mat_paint',
            name: source,
            material: {
              preset: 'custom',
              properties: {
                color: '#ff0000',
                roughness: 0.5,
                metalness: 0,
                opacity: 1,
                transparent: false,
                side: 'front',
              },
            },
          }),
        )
        await frame()
        expect(
          groups.get(first.id)!.children.find((c) => (c as InstancedMesh).isInstancedMesh)?.uuid,
        ).not.toBe(previousMesh?.uuid)
        const painted = groups
          .get(first.id)!
          .children.find((c) =>
            (c as InstancedMesh).userData.instanceKeys?.includes(
              `${first.id}#pl_i_7${source.startsWith('part') ? '/box' : ''}`,
            ),
          ) as InstancedMesh
        expect(
          (painted.material as import('three').MeshStandardMaterial).color.getHexString(),
          source,
        ).toBe('ff0000')
      }
    } finally {
      await renderer.unmount()
    }
  },
)

test('hosted opening edits, type edits and live overrides rebuild the same cap as headless export', async () => {
  const { ElementNode, ElementTypeNode } = await import('@pascal-app/core')
  const { createBuiltinGeometryBuilder } = await import('../geometry')
  const { addCompositeAncestors } = await import('../shared/node-batch/candidates')
  registerNode(elementRenderDefinition)
  const level = LevelNode.parse({ id: 'level_opening_edits' })
  const host = ElementNode.parse({
    id: 'element_slab_edits',
    bimClass: 'slab',
    parentId: level.id,
    containedIn: level.id,
    shape: { kind: 'recipe', recipeId: 'pascal:extruded-slab', version: 1 },
    contracts: {
      hostsOpening: [
        {
          surfaceId: 'top',
          frame: { origin: [0, 0.2, 0], uAxis: [1, 0, 0], normal: [0, 1, 0] },
          polygon: [
            [-4, -4],
            [4, -4],
            [4, 4],
            [-4, 4],
          ],
          thickness: 0.2,
          cutMode: 'analytic-2d',
        },
      ],
    },
  })
  const type = ElementTypeNode.parse({
    id: 'element-type_aperture',
    bimClass: 'opening-element',
    shape: { kind: 'none' },
    params: { width: 1, height: 1 },
  })
  const child = ElementNode.parse({
    id: 'element_aperture',
    bimClass: 'opening-element',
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
  const renderer = await create(
    <>
      <NodeRenderer nodeId={level.id} />
      <GeometrySystem />
      <LevelSystem />
    </>,
  )
  const frame = async () => {
    await act(async () => {
      await renderer.advanceFrames(1, 1 / 60)
    })
  }
  const area = (positions: ArrayLike<number>, indices?: ArrayLike<number>) => {
    let sum = 0
    for (let i = 0; i < (indices?.length ?? positions.length / 3); i += 3) {
      const p = [0, 1, 2].map((j) => {
        const k = (indices?.[i + j] ?? i + j) * 3
        return [positions[k]!, positions[k + 1]!, positions[k + 2]!]
      })
      if (!p.every((v) => Math.abs(v[1]! - 0.2) < 1e-6)) continue
      const [a, b, c] = p as [number[], number[], number[]]
      sum += Math.abs((b[0]! - a[0]!) * (c[2]! - a[2]!) - (b[2]! - a[2]!) * (c[0]! - a[0]!)) / 2
    }
    return sum
  }
  const check = (expected: number, effectiveNodes = useScene.getState().nodes) => {
    const group = sceneRegistry.nodes.get(host.id) as Group
    const mesh = group.children.find((c) => (c as InstancedMesh).isInstancedMesh) as InstancedMesh
    const live = area(mesh.geometry.getAttribute('position').array, mesh.geometry.index?.array)
    const result = createBuiltinGeometryBuilder(effectiveNodes)(effectiveNodes[host.id]!)!
    expect(live).toBeCloseTo(expected, 5)
    expect(live).toBeCloseTo(area(result.parts[0]!.positions, result.parts[0]!.indices), 5)
  }
  try {
    useScene.getState().markDirty(host.id)
    await frame()
    check(63)
    await act(async () =>
      useScene.transaction(() =>
        useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
          tx.updateNode(child.id, { params: { width: 2, height: 2 } }),
        ),
      ),
    )
    expect(useScene.getState().dirtyNodes.has(host.id)).toBe(true)
    const release = new Set<string>()
    addCompositeAncestors(child.id, useScene.getState().nodes, release)
    expect(release.has(host.id)).toBe(true)
    await frame()
    check(60)
    await act(async () =>
      useScene.transaction(() => {
        useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
          tx.updateNode(child.id, { params: {} }),
        )
        updateElementType(useScene.document, type.id, { params: { width: 3, height: 2 } })
      }),
    )
    expect(useScene.getState().dirtyNodes.has(host.id)).toBe(true)
    await frame()
    check(58)
    await act(async () =>
      useLiveNodeOverrides.getState().set(child.id, { params: { width: 3, height: 3 } }),
    )
    await frame()
    const nodes = useScene.getState().nodes
    check(55, {
      ...nodes,
      [child.id]: { ...nodes[child.id]!, params: { width: 3, height: 3 } },
    } as typeof nodes)
    await act(async () => useLiveNodeOverrides.getState().clear(child.id))
    await frame()
    check(58)
    await act(async () =>
      useLiveNodeOverrides.getState().set(type.id, { params: { width: 4, height: 2 } }),
    )
    await frame()
    check(56, {
      ...useScene.getState().nodes,
      [type.id]: { ...useScene.getState().nodes[type.id]!, params: { width: 4, height: 2 } },
    } as typeof nodes)
    await act(async () => useLiveNodeOverrides.getState().clear(type.id))
    await frame()
    check(58)
    await act(async () =>
      useScene.transaction(() =>
        useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
          tx.deleteNode(child.id),
        ),
      ),
    )
    expect(useScene.getState().dirtyNodes.has(host.id)).toBe(true)
    await frame()
    check(64)
  } finally {
    useLiveNodeOverrides.getState().clear(child.id)
    useLiveNodeOverrides.getState().clear(type.id)
    await renderer.unmount()
  }
})
