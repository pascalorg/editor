import { expect, test } from 'bun:test'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { Vector3 } from 'three'
import { compileGeometryScript } from './compile'

test('worker compilation exposes shared buffers and keeps script instances and part identity', async () => {
  const result = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build() { const root=new THREE.Group(); root.name='part_rack'; const mesh=new THREE.InstancedMesh(new THREE.BoxGeometry(1,2,3),new THREE.MeshStandardMaterial({color:'#ff0000'}),4); for(let i=0;i<4;i++) mesh.setMatrixAt(i,new THREE.Matrix4().makeTranslation(i*4,1,0)); root.add(mesh); return root }`,
  })
  const geometry = result.geometry!
  validateGeometryResult(geometry)
  expect(geometry.parts.length).toBe(1)
  const part = geometry.parts[0]!
  expect(part.instanceMatrices?.length).toBe(64)
  expect(part.positions.length / 3).toBe(24)
  expect(part.indices?.length).toBe(36)
  let area = 0
  for (let i = 0; i < part.indices!.length; i += 3) {
    const a = new Vector3().fromArray(part.positions, part.indices![i]! * 3)
    const b = new Vector3().fromArray(part.positions, part.indices![i + 1]! * 3)
    const c = new Vector3().fromArray(part.positions, part.indices![i + 2]! * 3)
    area += b.sub(a).cross(c.sub(a)).length() / 2
  }
  expect(area * 4).toBeCloseTo(88, 6)
  expect(geometry.groups?.some((group) => group.name === 'part_rack')).toBe(true)
  expect(geometry.bounds.map((n, i) => n - [-6.5, 0, -1.5, 6.5, 2, 1.5][i]!)).toEqual([
    0, 0, 0, 0, 0, 0,
  ])
  expect(result.glb.byteLength).toBeGreaterThan(0)
  const copy = cloneGeometryResult(geometry)
  expect(structuredClone(copy, { transfer: collectGeometryTransferables(copy) })).toEqual(geometry)
  expect(part.positions.byteLength).toBeGreaterThan(0)
})

test('cutters and colliders stay available in the artifact without becoming exported solids', async () => {
  const { geometry, manifest } = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build() {
      const root = new THREE.Group();
      root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 2, 3), new THREE.MeshStandardMaterial()));
      for (const name of ['cutout', 'cut:wall', 'cut:ceiling', 'cut:slab', 'collider']) {
        const helper = new THREE.Group(); helper.name = name;
        helper.add(new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), new THREE.MeshStandardMaterial()));
        root.add(helper);
      }
      return root;
    }`,
  })
  expect(manifest.cutout).toBe(true)
  expect(manifest.collider).toBe(true)
  expect(geometry!.parts).toHaveLength(1)
  expect(geometry!.bounds).toEqual([-0.5, 0, -1.5, 0.5, 2, 1.5])
})
