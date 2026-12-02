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
import type { Material, Mesh, Object3D } from 'three'
import { ParametricNodeRenderer } from '../components/renderers/parametric-node-renderer'
import { GeometrySystem } from '../systems/geometry/geometry-system'
import { disposeObject3DResources } from './dispose-object3d'
import { clearMaterialCache, resolveMaterialRef } from './materials'
import { plainGeometryToObject3D } from './plain-geometry'
import { cloneOwnedMaterial, prepareTranslucentPreview, usePreviewObject3D } from './preview-object'

function samplePlain(id: string, x = 1): PlainGeometryResult {
  return {
    detail: 'high',
    depsVersion: '1',
    geometryHash: `hash-${id}`,
    bounds: [0, 0, 0, x, 1, 0],
    materialSlots: [{ slotId: 'body', defaultRef: 'library:metal-steel' }],
    parts: [
      {
        partId: id,
        materialSlot: 'body',
        positions: new Float32Array([0, 0, 0, x, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        bounds: [0, 0, 0, x, 1, 0],
      },
    ],
  }
}

test('cloneOwnedMaterial strips cache tag so cloned preview materials dispose cleanly', () => {
  const cached = resolveMaterialRef('library:metal-steel', undefined)!
  expect(cached.userData.__pascalCachedMaterial).toBe(true)

  const copy = cloneOwnedMaterial(cached)
  expect(copy).not.toBe(cached)
  expect(copy.userData.__pascalCachedMaterial).toBeUndefined()

  let cachedDisposed = 0
  let copyDisposed = 0
  cached.addEventListener('dispose', () => cachedDisposed++)
  copy.addEventListener('dispose', () => copyDisposed++)

  const root = plainGeometryToObject3D(samplePlain('clone-test', 1.1), 'clone-test')
  const mesh = root.children[0] as Mesh
  mesh.material = copy
  disposeObject3DResources(root)
  expect(copyDisposed).toBe(1)
  expect(cachedDisposed).toBe(0)
})

test('prepareTranslucentPreview clones cached materials without mutating them in place', () => {
  const cached = resolveMaterialRef('library:metal-steel', undefined)!
  const wasTransparent = cached.transparent
  const prevOpacity = cached.opacity

  const root = plainGeometryToObject3D(samplePlain('translucent-test', 1.2), 'translucent-test')
  try {
    prepareTranslucentPreview(root, { opacity: 0.55 })
    expect(cached.transparent).toBe(wasTransparent)
    expect(cached.opacity).toBe(prevOpacity)
    const mesh = root.children[0] as Mesh
    const mat = mesh.material as Material
    expect(mat).not.toBe(cached)
    expect(mat.transparent).toBe(true)
    expect(mat.opacity).toBeCloseTo(0.55)
    expect(mat.userData.__pascalCachedMaterial).toBeUndefined()
  } finally {
    disposeObject3DResources(root)
  }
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

  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    renderer = await create(
      <StrictMode>
        <PreviewHost revision={1} />
      </StrictMode>,
    )
    await act(async () => {})
    // Building happens in useLayoutEffect, never in render/useMemo (StrictMode-safe).
    expect(builtDuringRender).toBe(false)
    expect(buildCount).toBeGreaterThanOrEqual(1)
    expect(mountedObject).not.toBeNull()
    const previewMesh = (mountedObject as unknown as Object3D).children[0] as Mesh
    expect(placedDisposed).toBe(0)
    expect(previewMesh.geometry).toBe(placedMesh.geometry)

    // Updating deps disposes the old preview without disposing the placed sibling's buffer.
    const countAfterMount = buildCount
    await renderer.update(
      <StrictMode>
        <PreviewHost revision={2} />
      </StrictMode>,
    )
    await act(async () => {})
    expect(buildCount).toBe(countAfterMount + 1)
    expect(placedDisposed).toBe(0)

    // clearMaterialCache rebuilds the preview with fresh materials.
    const buildsBeforeClear = buildCount
    await act(async () => {
      clearMaterialCache()
    })
    expect(buildCount).toBeGreaterThan(buildsBeforeClear)

    await renderer.unmount()
    renderer = undefined
    // After preview unmounts, releasing the placed node must drop refcount to 0 and dispose.
    expect(placedDisposed).toBe(0)
    disposeObject3DResources(placed)
    expect(placedDisposed).toBe(1)
  } finally {
    await renderer?.unmount()
    disposeObject3DResources(placed)
  }
})

test('ParametricNodeRenderer releases geometry-cache leases on unmount', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const prevScene = useScene.getState()
  const plain = samplePlain('unmount-lease', 1.4)
  let builtGeometry: Mesh['geometry'] | null = null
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
            const mesh = built.children[0] as Mesh
            if (!builtGeometry) {
              builtGeometry = mesh.geometry
              builtGeometry.addEventListener('dispose', () => disposals++)
            }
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

    function Harness({ mounted }: { mounted: boolean }) {
      return (
        <>
          <GeometrySystem />
          {mounted ? <ParametricNodeRenderer node={node} /> : null}
        </>
      )
    }

    renderer = await create(<Harness mounted={true} />)
    await act(async () => {
      await renderer!.advanceFrames(2, 0.016)
    })
    expect(builtGeometry).not.toBeNull()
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
