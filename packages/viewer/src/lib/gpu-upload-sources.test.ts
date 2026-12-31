import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  type BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
} from 'three'
import { installEngineEmptyDrawGuard } from '../engine/renderer-lifecycle'
import {
  enterGpuPass,
  installGpuWorkCounters,
  leaveGpuPass,
  readGpuWorkCounters,
  resetGpuWorkCounters,
} from './gpu-pass-timing'
import { beginGpuUploadWindow, readGpuUploads, snapshotGpuUploads } from './gpu-upload-sources'

beforeEach(resetGpuWorkCounters)
afterEach(resetGpuWorkCounters)

const bufferDevice = () => ({
  queue: { writeBuffer: (_buffer: unknown, _offset: number, _data: Uint8Array) => {} },
})

test('the engine guard retains upload owners when the probe installs after the guard', () => {
  const device = {
    queue: { writeBuffer(_buffer: unknown, _offset: number, _data: ArrayBufferView) {} },
  }
  const backend = {
    device,
    createAttribute(attribute: BufferAttribute) {
      device.queue.writeBuffer({}, 0, attribute.array)
    },
  }
  let guardedDraw: (...args: any[]) => void = () => {}
  const renderer = {
    backend,
    setRenderObjectFunction(draw: typeof guardedDraw) {
      guardedDraw = draw
    },
    renderObject(object: Mesh) {
      this.backend.createAttribute(object.geometry.getAttribute('position') as BufferAttribute)
    },
  }
  installEngineEmptyDrawGuard(renderer as any)
  installGpuWorkCounters(renderer)
  const root = new Group()
  root.userData.nodeId = 'site_lot'
  const mesh = new Mesh(new BoxGeometry())
  root.add(mesh)
  guardedDraw(mesh, new Scene(), new PerspectiveCamera(), mesh.geometry)
  expect(readGpuUploads().sources).toEqual([
    { source: 'scene / geometry attribute / site_lot / position', bytes: 288, calls: 1 },
  ])
  // Keeping the probe live must not weaken the empty-buffer guard.
  guardedDraw(
    new Mesh(new BufferGeometry()),
    new Scene(),
    new PerspectiveCamera(),
    new BufferGeometry(),
  )
  expect(readGpuWorkCounters().bytesUploaded).toBe(288)
  mesh.geometry.dispose()
})

test('a gesture still identifies new sources after load exhausts the cumulative source budget', () => {
  const device = bufferDevice()
  installGpuWorkCounters(device)
  for (let i = 0; i < 5000; i++)
    device.queue.writeBuffer({ label: `load_${i}` }, 0, new Uint8Array(4))
  const gesture = beginGpuUploadWindow()
  device.queue.writeBuffer({ label: 'moved wall' }, 0, new Uint8Array(64))
  expect(gesture.finish()).toEqual({
    sources: [{ source: 'buffer / moved wall', bytes: 64, calls: 1 }],
    otherBytes: 0,
    otherCalls: 0,
  })
  device.queue.writeBuffer({ label: 'after gesture' }, 0, new Uint8Array(64))
  expect(gesture.finish().sources).toHaveLength(1)
})

test('attributes real resource uploads to geometry, batch textures, uniforms and shadow draws', () => {
  const device = {
    createBuffer: (_descriptor: { size: number; mappedAtCreation: boolean }) => ({}),
    queue: {
      writeBuffer: (_buffer: unknown, _offset: number, _data: Float32Array) => {},
      writeTexture: (_dest: unknown, _data: Uint8Array, _layout: unknown, _size: unknown) => {},
    },
  }
  const backend = {
    device,
    createAttribute(attribute: BufferAttribute) {
      device.createBuffer({ size: attribute.array.byteLength, mappedAtCreation: true })
    },
    updateBinding(binding: { name: string; buffer: Float32Array }) {
      device.queue.writeBuffer({}, 0, binding.buffer)
    },
    updateTexture({ image }: { image: { data: Uint8Array; width: number; height: number } }) {
      device.queue.writeTexture({}, image.data, {}, [image.width, image.height])
    },
  }
  const batch = new BatchedMesh(1024, 64, 64, new MeshBasicMaterial())
  batch.name = 'item-batch'
  const renderer = {
    backend,
    renderObject: (_object: Mesh, _scene: Scene, draw: () => void) => draw(),
  }
  installGpuWorkCounters(renderer)
  const before = snapshotGpuUploads()
  const slab = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  slab.userData.nodeId = 'slab_1'
  const position = slab.geometry.attributes.position as BufferAttribute
  renderer.renderObject(slab, new Scene(), () => backend.createAttribute(position))
  renderer.renderObject(batch, new Scene(), () =>
    backend.updateTexture((batch as any)._matricesTexture),
  )
  const pass = enterGpuPass('shadow')
  const binding = { name: 'object', buffer: new Float32Array(64) }
  renderer.renderObject(slab, new Scene(), () => backend.updateBinding(binding))
  leaveGpuPass(pass)
  expect(readGpuUploads(before).sources.map(({ source, bytes }) => `${source}=${bytes}`)).toEqual([
    'scene / texture / item-batch / BatchedMesh.matricesTexture=65536',
    'scene / geometry attribute / slab_1 / position=288',
    'shadow / uniform buffer / object=256',
  ])
  expect(readGpuWorkCounters().bytesUploaded).toBe(65536 + 288 + 256)
  batch.dispose()
})

test('a hook that patches the prototype after the probe still runs', () => {
  const calls: string[] = []
  class Renderer {
    backend = { device: bufferDevice() }
    renderObject(_object: Mesh) {
      calls.push('draw')
    }
  }
  const renderer = new Renderer()
  installGpuWorkCounters(renderer)
  const draw = Renderer.prototype.renderObject
  Renderer.prototype.renderObject = function (object) {
    calls.push('hook')
    draw.call(this, object)
  }
  renderer.renderObject(new Mesh())
  expect(calls).toEqual(['hook', 'draw'])
})
