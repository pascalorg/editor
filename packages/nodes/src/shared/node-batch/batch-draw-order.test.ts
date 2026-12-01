import { expect, test } from 'bun:test'
import {
  type BatchedMesh,
  BoxGeometry,
  CylinderGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
} from 'three'
import { NodeBatchStore } from './store'
import type { BatchCandidate } from './types'

/** What the WebGPU backend draws for a batch this frame: one instanced draw per merged run. */
function drawCalls(batched: BatchedMesh, camera: PerspectiveCamera): number {
  const internals = batched as unknown as {
    _updateDrawParameters(
      camera: unknown,
      geometry: unknown,
      material: unknown,
      format: string,
    ): void
    _mergedDrawCount: number
  }
  internals._updateDrawParameters(camera, batched.geometry, batched.material, 'merged')
  return internals._mergedDrawCount
}

test('a row of repeated chairs and tables draws once per geometry, not once per instance', () => {
  const root = new Group()
  const store = new NodeBatchStore(() => root)
  const material = new MeshBasicMaterial()
  const chair = new BoxGeometry(0.5, 0.9, 0.5)
  const table = new CylinderGeometry(0.6, 0.6, 0.75, 16)
  // Alternating along the view direction, so depth order interleaves the two geometries.
  const candidates: BatchCandidate[] = Array.from({ length: 100 }, (_, index) => {
    const geometry = index % 2 === 0 ? chair : table
    const nodeId = `item_${index}`
    return {
      nodeId,
      levelId: 'level_0',
      entries: [
        {
          nodeId,
          levelId: 'level_0',
          mesh: new Mesh(geometry, material),
          geometry,
          material,
          castShadow: false,
          receiveShadow: false,
          matrixInLevel: new Matrix4().makeTranslation(0, 0, -2 - index),
        },
      ],
    }
  })
  store.join(candidates, 1)
  const batched = root.children.find((child) => child.name === 'item-batch') as BatchedMesh
  expect(batched.instanceCount).toBe(100)

  const camera = new PerspectiveCamera(60, 1, 0.1, 500)
  camera.updateMatrixWorld()
  batched.updateMatrixWorld()
  // With the depth-only sort this was 100: every instance its own draw.
  expect(drawCalls(batched, camera)).toBe(2)

  // From the other side the depth order flips; the draws stay grouped by geometry.
  camera.position.set(0, 0, -200)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  expect(drawCalls(batched, camera)).toBe(2)
  store.disposeAll()
})
