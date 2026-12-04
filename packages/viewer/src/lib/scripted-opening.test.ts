import { expect, test } from 'bun:test'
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

function sharedGeometries(root: THREE.Object3D) {
  const geometries = new Set<THREE.BufferGeometry>()
  root.traverse((object) => {
    const geometry = (object as THREE.Mesh).geometry
    if (object !== root && geometry?.userData?.shared) geometries.add(geometry)
  })
  return geometries
}

const kinds = {
  door: {
    parse: (id: string, extra = {}) =>
      DoorNode.parse({ id, width: 0.9137, height: 2.137, ...extra }),
    build: (node: unknown) => buildDoorPreviewMesh(node as DoorNode),
    update: (node: unknown, mesh: THREE.Object3D) =>
      updateDoorMesh(node as DoorNode, mesh as never),
  },
  window: {
    parse: (id: string, extra = {}) =>
      WindowNode.parse({ id, width: 1.237, height: 1.437, ...extra }),
    build: (node: unknown) => buildWindowPreviewMesh(node as WindowNode),
    update: (node: unknown, mesh: THREE.Object3D) =>
      updateWindowMesh(node as WindowNode, mesh as never),
  },
}

test.each(Object.entries(kinds))(
  'converting a parametric %s to scripted releases its leases without disposing a sibling’s shared geometry',
  (kind, { parse, build, update }) => {
    const meshA = build(parse(`${kind}_script_a`))
    const meshB = build(parse(`${kind}_script_b`))
    const shared = sharedGeometries(meshB)
    expect(shared.size).toBeGreaterThan(0)
    expect([...shared].every((geometry) => sharedGeometries(meshA).has(geometry))).toBe(true)
    const disposed = new Map<THREE.BufferGeometry, number>()
    for (const geometry of shared) {
      disposed.set(geometry, 0)
      geometry.addEventListener('dispose', () =>
        disposed.set(geometry, disposed.get(geometry)! + 1),
      )
    }
    const scriptedChild = new THREE.Group()
    scriptedChild.userData[SCRIPTED_MODEL_FLAG] = true
    scriptedChild.userData.itemModelSettled = true
    meshA.add(scriptedChild)
    expect(update(parse(`${kind}_script_a`, { source: SCRIPTED_SOURCE }), meshA)).toBe(true)
    expect(meshA.children).toEqual([scriptedChild])
    // The sibling still holds its lease; disposing it drops the last one.
    expect([...disposed.values()].every((count) => count === 0)).toBe(true)
    disposeObject3DResources(meshB)
    expect([...disposed.values()].every((count) => count === 1)).toBe(true)
    // A third identical opening gets fresh geometry, not a leaked cache entry.
    const meshC = build(parse(`${kind}_script_c`))
    expect([...sharedGeometries(meshC)].some((geometry) => shared.has(geometry))).toBe(false)
    disposeObject3DResources(meshC)
    disposeObject3DResources(meshA)
  },
)
