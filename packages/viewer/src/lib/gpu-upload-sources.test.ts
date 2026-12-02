import { afterEach, expect, test } from 'bun:test'
import { sceneRegistry } from '@pascal-app/core'
import {
  BatchedMesh,
  BoxGeometry,
  type BufferAttribute,
  BufferGeometry,
  Group,
  InstancedInterleavedBuffer,
  InstancedMesh,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  RenderTarget,
  Scene,
} from 'three'
import BufferNode from 'three/src/nodes/accessors/BufferNode.js'
import Attributes from 'three/src/renderers/common/Attributes.js'
import Backend from 'three/src/renderers/common/Backend.js'
import { AttributeType } from 'three/src/renderers/common/Constants.js'
import Geometries from 'three/src/renderers/common/Geometries.js'
import IndirectStorageBufferAttribute from 'three/src/renderers/common/IndirectStorageBufferAttribute.js'
import Info from 'three/src/renderers/common/Info.js'
import NodeUniformBuffer from 'three/src/renderers/common/nodes/NodeUniformBuffer.js'
import StorageBufferAttribute from 'three/src/renderers/common/StorageBufferAttribute.js'
import StorageInstancedBufferAttribute from 'three/src/renderers/common/StorageInstancedBufferAttribute.js'
import { installEngineEmptyDrawGuard } from '../engine/renderer-lifecycle'
import {
  enterGpuPass,
  installGpuWorkCounters,
  leaveGpuPass,
  readGpuWorkCounters,
  resetGpuWorkCounters,
} from './gpu-pass-timing'
import { beginGpuUploadWindow, readGpuUploads, snapshotGpuUploads } from './gpu-upload-sources'

afterEach(resetGpuWorkCounters)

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
  const device = {
    queue: { writeBuffer: (_buffer: unknown, _offset: number, _data: Uint8Array) => {} },
  }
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
    updateTexture(texture: { image: { data: Uint8Array; width: number; height: number } }) {
      device.queue.writeTexture({}, texture.image.data, {}, [
        texture.image.width,
        texture.image.height,
      ])
    },
  }
  const batch = new BatchedMesh(1024, 64, 64, new MeshBasicMaterial())
  batch.name = 'item-batch'
  const renderer = {
    backend,
    renderObject(object: Mesh, _scene: Scene, draw: () => void) {
      draw()
    },
  }
  installGpuWorkCounters(renderer)
  const before = snapshotGpuUploads()
  const slab = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  slab.userData.nodeId = 'slab_1'
  renderer.renderObject(slab, new Scene(), () =>
    backend.createAttribute(slab.geometry.attributes.position as BufferAttribute),
  )
  renderer.renderObject(batch, new Scene(), () =>
    backend.updateTexture((batch as any)._matricesTexture),
  )
  const pass = enterGpuPass('shadow')
  renderer.renderObject(slab, new Scene(), () =>
    backend.updateBinding({ name: 'object', buffer: new Float32Array(64) }),
  )
  leaveGpuPass(pass)
  expect(readGpuUploads(before)).toEqual({
    sources: [
      {
        source: 'scene / texture / item-batch / BatchedMesh.matricesTexture',
        bytes: 65536,
        calls: 1,
      },
      { source: 'scene / geometry attribute / slab_1 / position', bytes: 288, calls: 1 },
      { source: 'shadow / uniform buffer / object', bytes: 256, calls: 1 },
    ],
    otherBytes: 0,
    otherCalls: 0,
  })
  expect(readGpuWorkCounters().bytesUploaded).toBe(65536 + 288 + 256)
  batch.dispose()
})

test('ranks gesture deltas before truncating and preserves exact totals beyond ten sources', () => {
  const device = {
    queue: { writeBuffer: (_buffer: unknown, _offset: number, _data: Uint8Array) => {} },
  }
  installGpuWorkCounters(device)
  for (let i = 0; i < 12; i++)
    device.queue.writeBuffer({ label: `load_${i}` }, 0, new Uint8Array(10000))
  const before = snapshotGpuUploads()
  for (let i = 1; i <= 12; i++)
    device.queue.writeBuffer({ label: `gesture_${i}` }, 0, new Uint8Array(i * 4))
  const result = readGpuUploads(before)
  expect(result.sources).toHaveLength(10)
  expect(result.sources[0]).toEqual({ source: 'buffer / gesture_12', bytes: 48, calls: 1 })
  expect(result.otherBytes).toBe(12)
  expect(result.otherCalls).toBe(2)
  expect(result.sources.reduce((sum, entry) => sum + entry.bytes, result.otherBytes)).toBe(312)
  expect(readGpuUploads().sources).toHaveLength(10)
})

test('restores attribution after a throwing upload and installs each wrapper once', () => {
  const device = {
    queue: { writeBuffer: (_buffer: unknown, _offset: number, _data: Uint8Array) => {} },
  }
  const renderer = {
    backend: {
      device,
      updateTexture() {
        throw new Error('upload failed')
      },
    },
    renderObject(_object: Mesh, draw: () => void) {
      draw()
    },
  }
  installGpuWorkCounters(renderer)
  const render = renderer.renderObject
  installGpuWorkCounters(renderer)
  expect(renderer.renderObject).toBe(render)
  expect(() => renderer.renderObject(new Mesh(), () => renderer.backend.updateTexture())).toThrow(
    'upload failed',
  )
  device.queue.writeBuffer({ label: 'outside' }, 0, new Uint8Array(16))
  expect(readGpuUploads().sources).toEqual([{ source: 'buffer / outside', bytes: 16, calls: 1 }])
})

/** Real three attribute lifecycle with a recording queue, without a GPU or DOM. */
function uploadRenderer() {
  const device = {
    queue: { writeBuffer(_buffer: unknown, _offset: number, _data: ArrayBufferView) {} },
  }
  const upload = (attribute: { array: ArrayBufferView }) =>
    device.queue.writeBuffer({}, 0, attribute.array)
  const backend = Object.assign(new Backend(), {
    device,
    createAttribute: upload,
    createIndexAttribute: upload,
    createStorageAttribute: upload,
    createIndirectStorageAttribute: upload,
    updateAttribute: upload,
    updateBinding(binding: { buffer: ArrayBufferView }) {
      device.queue.writeBuffer({}, 0, binding.buffer)
    },
    updateTexture(texture: { image: { data: ArrayBufferView } }) {
      device.queue.writeBuffer({}, 0, texture.image.data)
    },
  })
  let target: RenderTarget | null = null
  const renderer = {
    backend,
    getRenderTarget: () => target,
    setRenderTarget(value: RenderTarget | null) {
      target = value
    },
    renderObject(_object: Mesh, _scene: Scene, _camera: unknown, draw: () => void) {
      draw()
    },
    compute(run: () => void) {
      run()
    },
    initTexture(run: () => void) {
      run()
    },
    copyTextureToTexture(run: () => void) {
      run()
    },
    copyFramebufferToTexture(run: () => void) {
      run()
    },
  }
  const info = new Info()
  const attributes = new Attributes(backend, info)
  const geometries = new Geometries(backend, attributes, info)
  expect(installGpuWorkCounters(renderer)).toBe(true)
  return { renderer, backend, geometries, attributes, info }
}

const quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
const sceneCamera = new PerspectiveCamera()

test('attributes fullscreen uploads to post and point/VSM shadow targets to shadow', () => {
  const { renderer, backend } = uploadRenderer()
  const mesh = new Mesh(new BoxGeometry())
  const draw = (camera: unknown) =>
    renderer.renderObject(mesh, new Scene(), camera, () =>
      backend.updateBinding({ name: 'object', buffer: new Float32Array(4) } as any),
    )
  draw(quadCamera)
  const target = new RenderTarget(8, 8)
  for (const name of ['ShadowMap', 'PointShadowMap', 'VSMVertical', 'VSMHorizontal']) {
    target.texture.name = name
    renderer.setRenderTarget(target)
    draw(sceneCamera)
  }
  renderer.setRenderTarget(null)
  const previous = enterGpuPass('outline')
  try {
    draw(quadCamera)
  } finally {
    leaveGpuPass(previous)
  }
  expect(readGpuUploads().sources).toEqual([
    { source: 'shadow / uniform buffer / object', bytes: 64, calls: 4 },
    { source: 'outline / uniform buffer / object', bytes: 16, calls: 1 },
    { source: 'post / uniform buffer / object', bytes: 16, calls: 1 },
  ])
})

test('names shared interleaved geometry and instanced buffers through three geometry uploads', () => {
  const { renderer, geometries, info } = uploadRenderer()
  const geometry = new BufferGeometry()
  const data = new InterleavedBuffer(new Float32Array(18), 6)
  const instances = new InstancedInterleavedBuffer(new Float32Array(8), 4)
  geometry.setAttribute('position', new InterleavedBufferAttribute(data, 3, 0))
  geometry.setAttribute('normal', new InterleavedBufferAttribute(data, 3, 3))
  geometry.setAttribute('offset', new InterleavedBufferAttribute(instances, 4, 0))
  const mesh = new Mesh(geometry)
  mesh.name = 'catalog mesh'
  const draw = () =>
    renderer.renderObject(mesh, new Scene(), sceneCamera, () => {
      for (const attribute of Object.values(geometry.attributes))
        geometries.updateAttribute(attribute, AttributeType.VERTEX)
    })
  draw()
  info.render.calls++
  data.needsUpdate = true
  instances.needsUpdate = true
  draw()
  expect(readGpuUploads().sources).toEqual([
    { source: 'scene / geometry attribute / catalog mesh / position+normal', bytes: 144, calls: 2 },
    { source: 'scene / instance attribute / catalog mesh / offset', bytes: 64, calls: 2 },
  ])
})

test('classifies storage and indirect buffer creation and updates as storage uploads', () => {
  const { renderer, attributes } = uploadRenderer()
  const buffers = [
    new StorageBufferAttribute(4, 1),
    new StorageInstancedBufferAttribute(4, 1),
    new IndirectStorageBufferAttribute(4, 1),
  ]
  const mesh = new Mesh()
  mesh.name = 'compute mesh'
  renderer.renderObject(mesh, new Scene(), sceneCamera, () => {
    for (const [i, buffer] of buffers.entries()) {
      buffer.name = `storage ${i}`
      const type = buffer.isIndirectStorageBufferAttribute
        ? AttributeType.INDIRECT
        : AttributeType.STORAGE
      attributes.update(buffer, type)
      buffer.needsUpdate = true
      attributes.update(buffer, type)
    }
  })
  expect(readGpuUploads().sources).toEqual(
    buffers.map((_, i) => ({
      source: `scene / storage buffer / compute mesh / storage ${i}`,
      bytes: 32,
      calls: 2,
    })),
  )
})

test('nested independent uploads drop the outer owner and pass, then restore them after errors', () => {
  const { renderer, backend } = uploadRenderer()
  const mesh = new Mesh(new BoxGeometry())
  mesh.name = 'outer quad'
  const texture = { name: 'nested texture', image: { data: new Uint8Array(4) } }
  renderer.renderObject(mesh, new Scene(), quadCamera, () => {
    for (const method of [
      'compute',
      'initTexture',
      'copyTextureToTexture',
      'copyFramebufferToTexture',
    ] as const) {
      const previous = enterGpuPass('outline')
      try {
        expect(() =>
          renderer[method](() => {
            backend.updateTexture(texture as any)
            throw new Error('nested failure')
          }),
        ).toThrow('nested failure')
      } finally {
        leaveGpuPass(previous)
      }
    }
    renderer.initTexture(() => backend.updateTexture(texture as any))
    const inner = new Mesh(new BoxGeometry())
    inner.name = 'inner mesh'
    renderer.renderObject(inner, new Scene(), sceneCamera, () =>
      backend.updateAttribute(inner.geometry.attributes.position as BufferAttribute),
    )
    backend.updateAttribute(mesh.geometry.attributes.position as BufferAttribute)
  })
  backend.updateTexture(texture as any)
  expect(readGpuUploads().sources).toEqual([
    { source: 'post / geometry attribute / outer quad / position', bytes: 288, calls: 1 },
    { source: 'scene / geometry attribute / inner mesh / position', bytes: 288, calls: 1 },
    { source: 'outline / texture / nested texture', bytes: 16, calls: 4 },
    { source: 'scene / texture / nested texture', bytes: 8, calls: 2 },
  ])
})

test('registered roots and descendants retain node identity across registry replacement and removal', () => {
  const { renderer, backend } = uploadRenderer()
  // The host supplies its registry after the engine has already installed the counters.
  const renderObject = renderer.renderObject
  expect(installGpuWorkCounters(renderer, sceneRegistry)).toBe(true)
  expect(renderer.renderObject).toBe(renderObject)
  const first = new Mesh(new BoxGeometry())
  const root = new Group()
  const child = new Mesh(new BoxGeometry())
  root.add(child)
  const draw = (mesh: Mesh) =>
    renderer.renderObject(mesh, new Scene(), sceneCamera, () =>
      backend.updateAttribute(mesh.geometry.attributes.position as BufferAttribute),
    )
  try {
    sceneRegistry.nodes.set('wall_upload_test', first)
    draw(first)
    sceneRegistry.nodes.set('wall_upload_test', root)
    draw(child)
    draw(first)
    sceneRegistry.nodes.delete('wall_upload_test')
    draw(child)
    expect(readGpuUploads().sources).toEqual([
      { source: 'scene / geometry attribute / Mesh / position', bytes: 576, calls: 2 },
      { source: 'scene / geometry attribute / wall_upload_test / position', bytes: 576, calls: 2 },
    ])
  } finally {
    sceneRegistry.nodes.delete('wall_upload_test')
  }
})

test('names instance matrix uniform buffers by owner while aggregating ordinary object uniforms', () => {
  const { renderer, backend } = uploadRenderer()
  for (const name of ['chairs', 'tables']) {
    const mesh = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 2)
    mesh.name = name
    renderer.renderObject(mesh, new Scene(), sceneCamera, () => {
      // The fallback path in Instance.js creates a BufferNode over this exact array.
      for (let i = 0; i < 2; i++) {
        const binding = new NodeUniformBuffer(new BufferNode(mesh.instanceMatrix.array, 'mat4', 2))
        backend.updateBinding(binding)
      }
      backend.updateBinding({ name: 'object', buffer: new Float32Array(4) } as any)
    })
  }
  expect(readGpuUploads().sources).toEqual([
    { source: 'scene / uniform buffer / chairs / instanceMatrix', bytes: 256, calls: 2 },
    { source: 'scene / uniform buffer / tables / instanceMatrix', bytes: 256, calls: 2 },
    { source: 'scene / uniform buffer / object', bytes: 32, calls: 2 },
  ])
})

test('an unwrappable device installs no renderer or backend attribution hooks', () => {
  const renderer = {
    backend: {
      device: Object.freeze({ queue: Object.freeze({ writeBuffer() {} }), createBuffer() {} }),
      updateAttribute() {},
    },
    renderObject() {},
    compute() {},
  }
  const { renderObject, compute } = renderer
  const { updateAttribute } = renderer.backend
  expect(installGpuWorkCounters(renderer)).toBe(false)
  expect(renderer.renderObject).toBe(renderObject)
  expect(renderer.compute).toBe(compute)
  expect(renderer.backend.updateAttribute).toBe(updateAttribute)
})
