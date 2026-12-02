import { expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  DataTexture,
  FloatType,
  Matrix4,
  MeshBasicMaterial,
  PerspectiveCamera,
  RGBAFormat,
} from 'three'
import WebGPUTextureUtils from 'three/src/renderers/webgpu/utils/WebGPUTextureUtils.js'
import { guardBatchUpload } from './batch-upload'

/** Real three.js texture uploader with a recording GPU queue; no DOM or GPU is needed. */
function uploader() {
  const writes: number[] = []
  const resources = new WeakMap<
    DataTexture,
    { texture: object; textureDescriptorGPU: { format: string } }
  >()
  const uploaded = new WeakMap<object, Uint32Array>()
  const backend = {
    isWebGPUBackend: true,
    device: {
      queue: {
        writeTexture(
          destination: { texture: object },
          data: ArrayBufferView,
          layout: { bytesPerRow: number },
          size: { height: number },
        ) {
          writes.push(Math.min(data.byteLength, layout.bytesPerRow * size.height))
          uploaded.set(destination.texture, (data as Uint32Array).slice())
        },
      },
    },
    get(texture: DataTexture) {
      let resource = resources.get(texture)
      if (!resource) {
        resource = {
          texture: {},
          textureDescriptorGPU: {
            format: texture.format === RGBAFormat ? 'rgba32float' : 'r32uint',
          },
        }
        resources.set(texture, resource)
      }
      return resource
    },
    updateTexture(texture: DataTexture, options: unknown) {
      utils.updateTexture(texture, options)
    },
  }
  const utils = new WebGPUTextureUtils(backend as any)
  const versions = new WeakMap<DataTexture, number>()
  return {
    backend,
    writes,
    data: (texture: DataTexture) => uploaded.get(backend.get(texture).texture)!,
    recreate(texture: DataTexture) {
      resources.delete(texture)
      versions.delete(texture)
    },
    upload(texture: DataTexture) {
      if (versions.get(texture) === texture.version) return
      backend.updateTexture(texture, { image: texture.image })
      versions.set(texture, texture.version)
    },
  }
}

function fixture(guard: boolean) {
  const batch = new BatchedMesh(1024, 100, 100, new MeshBasicMaterial())
  const geometry = batch.addGeometry(new BoxGeometry())
  for (let i = 0; i < 1000; i++) {
    const id = batch.addInstance(geometry)
    batch.setMatrixAt(id, new Matrix4().makeTranslation((i % 10) * 0.1, 0, -2 - i * 0.1))
  }
  if (guard) guardBatchUpload(batch)
  const camera = new PerspectiveCamera(60, 1, 0.1, 500)
  camera.updateMatrixWorld()
  const gpu = uploader()
  const internals = batch as any
  const draw = (view = camera) => {
    const previousVersion = internals._indirectTexture.version
    batch.onBeforeRender(
      { backend: gpu.backend, isWebGPURenderer: true } as any,
      null as any,
      view,
      batch.geometry,
      batch.material,
      null as any,
    )
    // This is what makes three's node-material observer refresh object bindings before
    // the TSL update. Culling can change even when no instance transform changed.
    expect(internals._indirectTexture.version).toBeGreaterThan(previousVersion)
    internals._updateDrawParameters(view, batch.geometry, batch.material, 'merged')
    gpu.upload(internals._indirectTexture)
    return Array.from(gpu.data(internals._indirectTexture).slice(0, internals._multiDrawCount))
  }
  return { batch, camera, gpu, draw }
}

test('unchanged batch draws stop uploading the whole indirect texture', () => {
  const baseline = fixture(false)
  const guarded = fixture(true)
  expect(guarded.draw()).toEqual(baseline.draw())
  baseline.gpu.writes.length = 0
  guarded.gpu.writes.length = 0
  for (let frame = 0; frame < 120; frame++) {
    expect(guarded.draw()).toEqual(baseline.draw())
    expect((guarded.batch as any)._indirectTexture.version).toBe(
      (baseline.batch as any)._indirectTexture.version,
    )
  }
  expect(baseline.gpu.writes.reduce((sum, bytes) => sum + bytes, 0)).toBe(491520)
  expect(guarded.gpu.writes).toEqual([])
  baseline.batch.dispose()
  guarded.batch.dispose()
})

test('a recreated GPU resource is initialized and unrelated textures keep their upload semantics', () => {
  const guarded = fixture(true)
  const expected = guarded.draw()
  const indirect = (guarded.batch as any)._indirectTexture as DataTexture
  guarded.gpu.recreate(indirect)
  guarded.gpu.writes.length = 0
  expect(guarded.draw()).toEqual(expected)
  expect(guarded.gpu.writes).toEqual([4096])
  guarded.draw()
  expect(guarded.gpu.writes).toEqual([4096])
  const unrelated = new DataTexture(new Uint32Array(16), 4, 4)
  unrelated.needsUpdate = true
  guarded.gpu.upload(unrelated)
  unrelated.needsUpdate = true
  guarded.gpu.upload(unrelated)
  expect(guarded.gpu.writes).toEqual([4096, 64, 64])
  guarded.batch.dispose()
  unrelated.dispose()
})

test('camera, visibility, transform, instance reuse and resize preserve the actual draw indices', () => {
  const baseline = fixture(false)
  const guarded = fixture(true)
  const compare = () => expect(guarded.draw()).toEqual(baseline.draw())
  compare()
  const mutate = (fn: (batch: BatchedMesh, camera: PerspectiveCamera) => void) => {
    fn(baseline.batch, baseline.camera)
    fn(guarded.batch, guarded.camera)
    compare()
  }
  mutate((batch) => batch.setVisibleAt(0, false))
  mutate((batch) => batch.setVisibleAt(0, true))
  mutate((batch) => batch.setMatrixAt(5, new Matrix4().makeTranslation(0, 0, -400)))
  mutate((_batch, camera) => {
    camera.position.set(0, 0, -200)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
  })
  // A second pass/camera can reorder the prefix; returning to the first must upload again.
  const otherCamera = new PerspectiveCamera(60, 1, 0.1, 500)
  otherCamera.updateMatrixWorld()
  expect(guarded.draw(otherCamera)).toEqual(baseline.draw(otherCamera))
  compare()
  mutate((batch) => {
    batch.deleteInstance(10)
    batch.addInstance(0)
  })
  mutate((batch) => batch.setInstanceCount(2048))
  expect(guarded.gpu.writes.length).toBeGreaterThan(1)
  baseline.batch.dispose()
  guarded.batch.dispose()
})

test('three WebGPU currently uploads a whole DataTexture even with a one-instance update range', () => {
  const texture = new DataTexture(new Float32Array(64 * 64 * 4), 64, 64, RGBAFormat, FloatType)
  texture.addUpdateRange(16, 16)
  texture.needsUpdate = true
  const gpu = uploader()
  gpu.upload(texture)
  expect(gpu.writes).toEqual([65536])
  texture.dispose()
})
