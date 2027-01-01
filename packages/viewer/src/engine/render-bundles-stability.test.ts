import { expect, test } from 'bun:test'
import { DataTexture, Mesh } from 'three'
import { fixture } from './__tests__/render-bundles-fixture'
import {
  movingRecordingBudget,
  selectMovingAdmissions,
  shouldKeepWarmOnMinorityEdit,
  syncInPlaceTextureBinding,
} from './render-bundles-stability'

test('a scene of 400 draws records more per moving frame than one of 399', () => {
  const [small, large] = [movingRecordingBudget(399), movingRecordingBudget(400)]
  expect(large.maxRecordings).toBeGreaterThan(small.maxRecordings)
  expect(large.maxRecordMs).toBeGreaterThan(small.maxRecordMs)
})

test('the largest unrecorded buckets are admitted first, and the input keeps its order', () => {
  const bucket = (id: string, count: number, recorded = false) => ({
    id,
    items: Array.from({ length: count }),
    recorded,
  })
  const input = [
    bucket('small-1', 4),
    bucket('already-recorded', 200, true),
    bucket('large', 80),
    bucket('medium', 25),
    bucket('small-2', 6),
  ]
  const order = input.slice()
  const picked = selectMovingAdmissions(input, ({ recorded }) => !recorded, 2)
  expect([...picked].map(({ id }) => id)).toEqual(['large', 'medium'])
  expect(input).toEqual(order)
})

test.each([
  ['a few edits in a large bucket', true, 2, 40, true],
  ['another pass version', false, 2, 40, false],
  ['a quarter of the bucket', true, 10, 40, false],
  ['a small bucket', true, 1, 12, false],
  ['no edit', true, 0, 40, false],
])(
  'a bucket stays warm for a minority edit: %s',
  (_case, samePassVersion, editedCount, count, warm) => {
    const edit = { samePassVersion, editedCount, itemCount: count, memberCount: count }
    expect(shouldKeepWarmOnMinorityEdit(edit)).toBe(warm)
  },
)

test('a texture uploaded in place keeps its binding, a recreated or swapped one does not', () => {
  const texture = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1)
  texture.version = 3
  const binding = { texture, textureNode: { value: texture }, version: 2, generation: 7 }
  const uploaded: unknown[] = []
  const uploads = (generation: number) => ({
    updateTexture(target: unknown) {
      uploaded.push(target)
      return generation
    },
  })
  expect(syncInPlaceTextureBinding(binding, uploads(7))).toBe(true)
  expect(uploaded).toEqual([texture])
  expect(binding.version).toBe(3)

  texture.version = 4
  expect(syncInPlaceTextureBinding(binding, uploads(8))).toBe(false)
  binding.textureNode.value = new DataTexture(new Uint8Array(4), 1, 1)
  expect(syncInPlaceTextureBinding(binding, uploads(7), true)).toBe(false)
})

test('a bucket of 16 keeps its bundle under a few edits per frame, while the camera moves', () => {
  const f = fixture()
  for (const mesh of [...f.meshes, f.instances]) mesh.visible = false
  const meshes = Array.from({ length: 16 }, () => new Mesh(f.geometry, f.material))
  f.floor.add(...meshes)
  f.settle()
  expect(f.bundles.stats.bundledDraws).toBe(16)

  /** Moves the camera and what is edited, and returns what the frame drew outside its bundle. */
  const edit = (edited: Mesh[]) => {
    f.camera.position.z++
    f.camera.updateMatrixWorld()
    for (const mesh of edited) mesh.position.y = 0.5
    return f.frame().native
  }
  expect(edit(meshes.slice(0, 1))).toEqual(meshes.slice(0, 1))
  // More edits are settling now than one frame may add.
  expect(edit(meshes.slice(1, 4))).toEqual(meshes.slice(0, 4))
  expect(f.bundles.stats.bundledDraws).toBe(12)
  expect(f.bundles.diagnostics.unstableDraws ?? 0).toBe(0)
})
