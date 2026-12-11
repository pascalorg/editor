import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  CylinderGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
} from 'three'
import { projectedBatchDraws } from './__tests__/projected-draws'
import { NodeBatchStore } from './store'
import type { BatchCandidate } from './types'

test('a row of repeated chairs and tables draws once per shared geometry in either view direction', () => {
  const root = new Group()
  const store = new NodeBatchStore(() => root)
  const material = new MeshBasicMaterial()
  const chair = new BoxGeometry(0.5, 0.9, 0.5)
  const table = new CylinderGeometry(0.6, 0.6, 0.75, 16)
  // Alternating along the view direction, so depth order interleaves the two geometries.
  const candidates: BatchCandidate[] = Array.from({ length: 100 }, (_, index) => {
    const geometry = index % 2 === 0 ? chair : table
    const nodeId = `item_${index}`
    const mesh = new Mesh(geometry, material)
    const matrixInLevel = new Matrix4().makeTranslation(0, 0, -2 - index)
    const entry = { nodeId, levelId: 'level_0', mesh, geometry, material, matrixInLevel }
    return {
      nodeId,
      levelId: 'level_0',
      entries: [{ ...entry, castShadow: false, receiveShadow: false }],
    }
  })
  store.join(candidates, 1)
  const batches = root.children.filter((child) => child.name === 'item-batch') as Array<
    InstancedMesh & { instanceCount: number }
  >
  expect(batches).toHaveLength(2)
  expect(batches.every((batch) => batch instanceof InstancedMesh && batch.count === 50)).toBe(true)
  expect(batches.reduce((sum, batch) => sum + batch.instanceCount, 0)).toBe(100)
  expect(store.stats()).toMatchObject({
    instanced: 2,
    merged: 2,
    instances: 100,
    geometryBytesCopied: 0,
  })

  const camera = new PerspectiveCamera(60, 1, 0.1, 500)
  // With per-object sorting this was 100: instanced shared geometries draw once each.
  expect(projectedBatchDraws(root.children, camera)).toEqual(batches)

  // From the other side the depth order flips; the draws stay one per shared geometry.
  camera.position.set(0, 0, -200)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  expect(projectedBatchDraws(root.children, camera)).toEqual(batches)
  store.disposeAll()
})
