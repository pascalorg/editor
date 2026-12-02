import { describe, expect, test } from 'bun:test'
import { DoorNode, GeometryArtifactManifest, WindowNode } from '@pascal-app/core'
import * as THREE from 'three'
import { buildDoorPreviewMesh, updateDoorMesh } from '../systems/door/door-system'
import { buildWindowPreviewMesh, updateWindowMesh } from '../systems/window/window-system'
import { disposeObject3DResources } from './dispose-object3d'
import { SCRIPTED_MODEL_FLAG } from './scripted-opening'

const SCRIPTED_SOURCE = {
  kind: 'script' as const,
  script: 'b'.repeat(64),
  artifact: 'a'.repeat(64),
  manifest: GeometryArtifactManifest.parse({
    bounds: { min: [-0.5, 0, -0.1], max: [0.5, 2, 0.1] },
    triangles: 12,
  }),
}

function collectSharedGeometries(root: THREE.Object3D): Set<THREE.BufferGeometry> {
  const geometries = new Set<THREE.BufferGeometry>()
  root.traverse((object) => {
    if (object === root) return
    const geometry = (object as THREE.Mesh).geometry
    if (geometry?.userData?.shared) geometries.add(geometry)
  })
  return geometries
}

describe('scripted opening conversion lease management', () => {
  test('converting a parametric door to scripted releases its cache leases without disposing another door’s shared geometry', () => {
    const doorA = DoorNode.parse({ id: 'door_script_a', width: 0.9137, height: 2.137 })
    const doorB = DoorNode.parse({ id: 'door_script_b', width: 0.9137, height: 2.137 })
    const doorC = DoorNode.parse({ id: 'door_script_c', width: 0.9137, height: 2.137 })

    const meshA = buildDoorPreviewMesh(doorA)
    const meshB = buildDoorPreviewMesh(doorB)
    const sharedA = collectSharedGeometries(meshA)
    const sharedB = collectSharedGeometries(meshB)
    expect(sharedA.size).toBeGreaterThan(0)
    expect(sharedB.size).toBe(sharedA.size)
    for (const geometry of sharedB) expect(sharedA.has(geometry)).toBe(true)

    const disposed = new Map<THREE.BufferGeometry, number>()
    for (const geometry of sharedB) {
      disposed.set(geometry, 0)
      geometry.addEventListener('dispose', () => {
        disposed.set(geometry, (disposed.get(geometry) ?? 0) + 1)
      })
    }

    const scriptedChild = new THREE.Group()
    scriptedChild.userData[SCRIPTED_MODEL_FLAG] = true
    scriptedChild.userData.itemModelSettled = true
    meshA.add(scriptedChild)

    const settled = updateDoorMesh(DoorNode.parse({ ...doorA, source: SCRIPTED_SOURCE }), meshA)
    expect(settled).toBe(true)
    expect(meshA.children).toEqual([scriptedChild])

    // Door B still owns its lease, so converting door A must not dispose any shared buffer.
    for (const geometry of sharedB) {
      expect(disposed.get(geometry)).toBe(0)
    }

    // Disposing door B drops the final lease and evicts every shared buffer from the cache.
    disposeObject3DResources(meshB)
    for (const geometry of sharedB) {
      expect(disposed.get(geometry)).toBe(1)
    }

    // A third identical door receives freshly allocated geometry rather than a leaked cached entry.
    const meshC = buildDoorPreviewMesh(doorC)
    const sharedC = collectSharedGeometries(meshC)
    expect(sharedC.size).toBe(sharedB.size)
    for (const geometry of sharedC) {
      expect(sharedB.has(geometry)).toBe(false)
    }

    disposeObject3DResources(meshC)
    disposeObject3DResources(meshA)
  })

  test('converting a parametric window to scripted releases its cache leases without disposing another window’s shared geometry', () => {
    const windowA = WindowNode.parse({ id: 'window_script_a', width: 1.237, height: 1.437 })
    const windowB = WindowNode.parse({ id: 'window_script_b', width: 1.237, height: 1.437 })
    const windowC = WindowNode.parse({ id: 'window_script_c', width: 1.237, height: 1.437 })

    const meshA = buildWindowPreviewMesh(windowA)
    const meshB = buildWindowPreviewMesh(windowB)
    const sharedA = collectSharedGeometries(meshA)
    const sharedB = collectSharedGeometries(meshB)
    expect(sharedA.size).toBeGreaterThan(0)
    expect(sharedB.size).toBe(sharedA.size)
    for (const geometry of sharedB) expect(sharedA.has(geometry)).toBe(true)

    const disposed = new Map<THREE.BufferGeometry, number>()
    for (const geometry of sharedB) {
      disposed.set(geometry, 0)
      geometry.addEventListener('dispose', () => {
        disposed.set(geometry, (disposed.get(geometry) ?? 0) + 1)
      })
    }

    const scriptedChild = new THREE.Group()
    scriptedChild.userData[SCRIPTED_MODEL_FLAG] = true
    scriptedChild.userData.itemModelSettled = true
    meshA.add(scriptedChild)

    const settled = updateWindowMesh(
      WindowNode.parse({ ...windowA, source: SCRIPTED_SOURCE }),
      meshA,
    )
    expect(settled).toBe(true)
    expect(meshA.children).toEqual([scriptedChild])

    // Window B still owns its lease, so converting window A must not dispose any shared buffer.
    for (const geometry of sharedB) {
      expect(disposed.get(geometry)).toBe(0)
    }

    // Disposing window B drops the final lease and evicts every shared buffer from the cache.
    disposeObject3DResources(meshB)
    for (const geometry of sharedB) {
      expect(disposed.get(geometry)).toBe(1)
    }

    // A third identical window receives freshly allocated geometry rather than a leaked cached entry.
    const meshC = buildWindowPreviewMesh(windowC)
    const sharedC = collectSharedGeometries(meshC)
    expect(sharedC.size).toBe(sharedB.size)
    for (const geometry of sharedC) {
      expect(sharedB.has(geometry)).toBe(false)
    }

    disposeObject3DResources(meshC)
    disposeObject3DResources(meshA)
  })
})
