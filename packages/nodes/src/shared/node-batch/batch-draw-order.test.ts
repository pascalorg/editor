import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  CylinderGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
} from 'three'
import { projectedBatchDraws } from './__tests__/projected-draws'
import { NodeBatchStore } from './store'
import type { BatchCandidate } from './types'

test('a row of repeated chairs and tables draws all 100 source geometries in a single indexed draw from either side', () => {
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
  const batched = root.children.find((child) => child.name === 'item-batch') as Mesh & {
    instanceCount: number
  }
  expect(batched.instanceCount).toBe(100)

  const camera = new PerspectiveCamera(60, 1, 0.1, 500)
  const sourceIndices = 50 * (chair.index!.count + table.index!.count)
  expect(batched.geometry.drawRange.count).toBe(sourceIndices)
  expect(
    batched.geometry
      .index!.array.subarray(0, batched.geometry.drawRange.count)
      .every((index) => index > 0),
  ).toBe(true)
  // With the depth-only sort this was 100: every instance its own draw.
  expect(projectedBatchDraws(root.children, camera)).toEqual([batched])

  // From the other side the depth order flips; the draws stay grouped by geometry.
  camera.position.set(0, 0, -200)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  expect(projectedBatchDraws(root.children, camera)).toEqual([batched])
  store.disposeAll()
})
