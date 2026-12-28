import { expect, test } from 'bun:test'
import * as THREE from 'three'
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { geometryToManifoldMeshData } from './print-shell-compiler-mesh-data'

function box(nodeId: string, x: number) {
  const geometry = new THREE.BoxGeometry(2, 2, 2).translate(x, 0, 0)
  geometry.deleteAttribute('normal')
  geometry.deleteAttribute('uv')
  return geometryToManifoldMeshData(mergeVertices(geometry), nodeId)
}

test('compiles on a host runtime that still serves manifold-3d 3.x', async () => {
  // The module keeps the first runtime it loads, and test files share modules; the query makes a
  // copy for this test alone.
  const ownCopy = './print-shell-compiler-manifold-core?manifold-3'
  const { compileManifoldMeshData }: typeof import('./print-shell-compiler-manifold-core') =
    await import(ownCopy)
  const compiled = await compileManifoldMeshData([box('wall_a', 0), box('wall_b', 1)], {
    moduleUrl: new URL('./manifold-3-runtime.test-fixture.ts', import.meta.url).href,
  })

  expect(compiled.diagnostics).toEqual([])
  expect(compiled.status).toBe('compiled')
  const bounds = new THREE.Box3().setFromArray(compiled.positions!)
  expect(bounds.min.toArray()).toEqual([-1, -1, -1])
  expect(bounds.max.toArray()).toEqual([2, 1, 1])
})
