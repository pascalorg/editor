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
