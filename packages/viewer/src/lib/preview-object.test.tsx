// @ts-expect-error — bun:test is provided by the Bun runtime
import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  loadPlugin,
  nodeRegistry,
  ShelfNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { act, create } from '@react-three/test-renderer'
import { StrictMode } from 'react'
import { type Material, Mesh, MeshStandardMaterial, type Object3D } from 'three'
import { ParametricNodeRenderer } from '../components/renderers/parametric-node-renderer'
import { GeometrySystem } from '../systems/geometry/geometry-system'
import { disposeObject3DResources } from './dispose-object3d'
import { clearMaterialCache, resolveMaterialRef } from './materials'
import { plainGeometryToObject3D } from './plain-geometry'
import { prepareTranslucentPreview, usePreviewObject3D } from './preview-object'

function samplePlain(id: string, x = 1): PlainGeometryResult {
  const bounds = [0, 0, 0, x, 1, 0] as PlainGeometryResult['bounds']
  const positions = new Float32Array([0, 0, 0, x, 0, 0, 0, 1, 0])
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1])
  return {
    detail: 'high',
    depsVersion: '1',
    geometryHash: `hash-${id}`,
    bounds,
    materialSlots: [{ slotId: 'body', defaultRef: 'library:metal-steel' }],
    parts: [{ partId: id, materialSlot: 'body', positions, normals, bounds }],
  }
}

test('prepareTranslucentPreview clones cached materials without mutating them in place', () => {
  const cached = resolveMaterialRef('library:metal-steel', undefined)!
  const wasTransparent = cached.transparent
  const prevOpacity = cached.opacity

  const root = plainGeometryToObject3D(samplePlain('translucent-test', 1.2), 'translucent-test')
  prepareTranslucentPreview(root, { opacity: 0.55 })
  expect([cached.transparent, cached.opacity]).toEqual([wasTransparent, prevOpacity])
  const mat = (root.children[0] as Mesh).material as Material
  expect(mat).toMatchObject({ transparent: true, opacity: 0.55 })
  expect(mat.userData.__pascalCachedMaterial).toBeUndefined()
  let cachedDisposed = 0
  cached.addEventListener('dispose', () => cachedDisposed++)
  disposeObject3DResources(root)
  expect(cachedDisposed).toBe(0)
})

test('prepareTranslucentPreview fades the cut-off with the opacity, so leaves stay visible', () => {
  const leaves = new MeshStandardMaterial({ alphaTest: 0.29 })
  const mesh = new Mesh(undefined, leaves)
  prepareTranslucentPreview(mesh, { opacity: 0.5 })
  expect((mesh.material as MeshStandardMaterial).alphaTest).toBeCloseTo(0.145)
  expect(leaves.alphaTest).toBe(0.29)
  const solid = new Mesh(undefined, new MeshStandardMaterial())
  prepareTranslucentPreview(solid, { opacity: 0.5 })
  expect((solid.material as MeshStandardMaterial).alphaTest).toBe(0)
})

test('usePreviewObject3D builds in effect, rebuilds on cache clear, and releases leases on unmount', async () => {
  const plain = samplePlain('strict-preview', 1.3)
  const placed = plainGeometryToObject3D(plain, 'placed')
  const placedMesh = placed.children[0] as Mesh
  let placedDisposed = 0
  placedMesh.geometry.addEventListener('dispose', () => placedDisposed++)

  let mountedObject: Object3D | null = null
  let buildCount = 0
  let builtDuringRender = false
  function PreviewHost({ revision }: { revision: number }) {
    const before = buildCount
    const obj = usePreviewObject3D(() => {
      buildCount++
      const built = plainGeometryToObject3D(plain, `preview-${revision}`)
      prepareTranslucentPreview(built, { opacity: 0.5 })
      return built
    }, [revision])
    if (buildCount !== before) builtDuringRender = true
    mountedObject = obj
    return obj ? <primitive object={obj} /> : null
  }

  const host = (revision: number) => (
    <StrictMode>
      <PreviewHost revision={revision} />
    </StrictMode>
  )
  const renderer = await create(host(1))
  await act(async () => {})
  // Building happens in useLayoutEffect, never in render/useMemo (StrictMode-safe).
  expect(builtDuringRender).toBe(false)
  const previewMesh = (mountedObject as unknown as Object3D).children[0] as Mesh
  expect(previewMesh.geometry).toBe(placedMesh.geometry)
  // New deps, and a material cache clear, rebuild without disposing the placed sibling's buffer.
  const builds = buildCount
  await renderer.update(host(2))
  await act(async () => clearMaterialCache())
  expect(buildCount).toBe(builds + 2)
  await renderer.unmount()
  expect(placedDisposed).toBe(0)
  disposeObject3DResources(placed)
  expect(placedDisposed).toBe(1)
})

test('ParametricNodeRenderer releases geometry-cache leases on unmount', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const prevScene = useScene.getState()
  const plain = samplePlain('unmount-lease', 1.4)
  let disposals = 0

  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    await loadPlugin({
      id: 'fixture:unmount-lease',
      apiVersion: 1,
      nodes: [
        {
          kind: 'shelf',
          schemaVersion: 1,
          schema: ShelfNode,
          defaults: () => ({}),
          geometry: (node: AnyNode) => {
            const built = plainGeometryToObject3D(plain, node.id)
            ;(built.children[0] as Mesh).geometry.addEventListener('dispose', () => disposals++)
            return built
          },
        },
      ] as AnyNodeDefinition[],
    })
    const node = ShelfNode.parse({ id: 'shelf_unmount_test' })
    useScene.setState({
      nodes: { [node.id]: node },
      rootNodeIds: [node.id],
      dirtyNodes: new Set([node.id]),
      installedPlugins: ['fixture:unmount-lease'],
    })

    const Harness = ({ mounted }: { mounted: boolean }) => (
      <>
        <GeometrySystem />
        {mounted ? <ParametricNodeRenderer node={node} /> : null}
      </>
    )

    renderer = await create(<Harness mounted={true} />)
    await act(async () => renderer!.advanceFrames(2, 0.016))
    expect(sceneRegistry.nodes.get(node.id)?.children.length).toBeGreaterThan(0)
    expect(disposals).toBe(0)

    await renderer.update(<Harness mounted={false} />)
    await act(async () => {})
    expect(disposals).toBe(1)
  } finally {
    await renderer?.unmount()
    restoreRegistry()
    useScene.setState(prevScene)
  }
})
