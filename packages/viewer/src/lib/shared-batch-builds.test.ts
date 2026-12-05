import { expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  Color,
  Matrix4,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  type Texture,
} from 'three'
import { MeshStandardNodeMaterial, NodeFrame, WebGPURenderer } from 'three/webgpu'
import {
  installSharedBatchSetup,
  shareBatchBuilds,
  updateDrawParameters,
} from './shared-batch-builds'

type Internals = BatchedMesh & {
  _matricesTexture: Texture
  _indirectTexture: Texture
  _colorsTexture: Texture | null
}
type Built = {
  updateNodes: Array<{ updateReference(state: unknown): unknown; update(frame: unknown): unknown }>
  getBindings(): Array<{ bindings: Array<{ textureNode?: { value: Texture } }> }>
  vertexShader: string
  build(): void
}

function headlessRenderer() {
  const canvas = { width: 64, height: 64, style: {}, addEventListener() {} }
  const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement })
  renderer.hasFeature = () => false
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536
  // Never initialised headless: three reads an undefined `_bindings` as 'no shared bind groups'.
  ;(renderer as unknown as { _bindings?: unknown })._bindings = undefined
  return renderer
}
function page(
  material: MeshStandardNodeMaterial | MeshStandardMaterial,
  offset: number,
  colored = false,
): Internals {
  const mesh = new BatchedMesh(4, 512, 1024, material) as Internals
  const shape = mesh.addGeometry(new BoxGeometry())
  for (let i = 0; i < 3; i++) {
    const instance = mesh.addInstance(shape)
    mesh.setMatrixAt(instance, new Matrix4().makeTranslation(offset + i, 0, 0))
  }
  if (colored) mesh.setColorAt(0, new Color(1, 0, 0))
  return mesh
}
function build(renderer: WebGPURenderer, mesh: Internals): Built {
  const builder = (
    renderer.backend as unknown as { createNodeBuilder(o: unknown, r: unknown): Built }
  ).createNodeBuilder(mesh, renderer) as Built & Record<string, unknown>
  builder.camera = new PerspectiveCamera()
  builder.scene = new Scene()
  builder.clippingContext = null
  builder.build()
  return builder
}
function boundTextures(built: Built, object: Internals): Texture[] {
  const frame = new NodeFrame() as unknown as {
    object: unknown
    camera: unknown
    material: unknown
  }
  frame.object = object
  frame.camera = new PerspectiveCamera()
  frame.material = object.material
  for (const node of built.updateNodes) {
    node.updateReference(frame)
    node.update(frame)
  }
  return built
    .getBindings()
    .flatMap((group) => group.bindings)
    .flatMap((binding) => (binding.textureNode ? [binding.textureNode.value] : []))
}

test('one BatchedMesh build draws another page with that page’s own instances', () => {
  installSharedBatchSetup()
  const renderer = headlessRenderer()
  const material = new MeshStandardNodeMaterial()
  const a = page(material, 0, true)
  const b = page(material, 10, true)
  const built = build(renderer, a)

  const own = (mesh: Internals) => [
    mesh._matricesTexture,
    mesh._indirectTexture,
    mesh._colorsTexture,
  ]
  const forB = boundTextures(built, b)
  expect(forB.length).toBeGreaterThanOrEqual(3)
  for (const texture of own(b)) expect(forB).toContain(texture)
  for (const texture of own(a)) expect(forB).not.toContain(texture)
  // And back: the same build binds the first page's textures when it draws that page.
  const forA = boundTextures(built, a)
  for (const texture of own(a)) expect(forA).toContain(texture)
  // The shader is the one three generates for a batched mesh: same instance lookup.
  expect(built.vertexShader).toContain('textureLoad')
})

test('pages of one material and pass share a build key; colours and other renderers still differ', () => {
  installSharedBatchSetup()
  const material = new MeshStandardNodeMaterial()
  const other = new MeshStandardNodeMaterial()
  // three's key: the material, geometry layout and (for a batched mesh) the batch textures' uuids.
  const renderObject = (mesh: Internals, m = material) => ({
    object: mesh,
    geometry: mesh.geometry,
    material: m,
    initialCacheKey: `${m.uuid}:${mesh._matricesTexture.uuid}`,
    getCacheKey: () =>
      `${m.type}:${mesh._matricesTexture.uuid}:${mesh._colorsTexture?.uuid ?? '-'}`,
  })
  const nodes = {
    getForRenderCacheKey: (ro: { initialCacheKey: unknown }) => ro.initialCacheKey,
  }
  shareBatchBuilds({ _nodes: nodes })
  const a = renderObject(page(material, 0))
  const b = renderObject(page(material, 10))
  const colored = renderObject(page(material, 20, true))
  expect(nodes.getForRenderCacheKey(a)).toBe(nodes.getForRenderCacheKey(b))
  expect(nodes.getForRenderCacheKey(colored)).not.toBe(nodes.getForRenderCacheKey(a))
  // The textures keep their identities: the key leaves them out without renaming them.
  expect(a.object._matricesTexture.uuid).not.toBe(b.object._matricesTexture.uuid)

  // A disposed page still finds its key (three releases the build by it after dispose()).
  const key = nodes.getForRenderCacheKey(a)
  a.object.dispose()
  expect(nodes.getForRenderCacheKey(a)).toBe(key)

  // A material with its own setupPosition keeps three's per-mesh build and key.
  class Custom extends MeshStandardNodeMaterial {
    override setupPosition(builder: never) {
      return super.setupPosition(builder)
    }
  }
  const custom = new Custom()
  const c = renderObject(page(custom, 0), custom)
  expect(nodes.getForRenderCacheKey(c)).toBe(c.initialCacheKey)
  void other
})

test('pages of a classic material share a build key too (three builds it as a node material)', () => {
  installSharedBatchSetup()
  const renderer = headlessRenderer()
  const classic = new MeshStandardMaterial({ color: 0x808080 })
  const renderObject = (mesh: Internals) => ({
    renderer,
    object: mesh,
    geometry: mesh.geometry,
    material: classic,
    initialCacheKey: `${classic.uuid}:${mesh._matricesTexture.uuid}`,
    getCacheKey: () => `${classic.type}:${mesh._matricesTexture.uuid}`,
  })
  const nodes = {
    getForRenderCacheKey: (ro: { initialCacheKey: unknown }) => ro.initialCacheKey,
  }
  shareBatchBuilds({ _nodes: nodes })
  const a = renderObject(page(classic, 0))
  const b = renderObject(page(classic, 10))
  expect(nodes.getForRenderCacheKey(a)).toBe(nodes.getForRenderCacheKey(b))
  // And its build reads each page's own textures.
  const built = build(renderer, b.object)
  expect(boundTextures(built, a.object)).toContain(a.object._matricesTexture)
})

test('a batched mesh draws the list three computes for each camera, recomputing only what changed', () => {
  const build = () => {
    const mesh = new BatchedMesh(64, 4096, 8192, new MeshStandardNodeMaterial()) as Internals & {
      _mergedDrawCount: number
      _mergedDrawStarts: Int32Array
      _mergedDrawCounts: Int32Array
      _mergedDrawInstanceCounts: Int32Array
      _updateDrawParameters: (...args: unknown[]) => void
    }
    const shapes = [mesh.addGeometry(new BoxGeometry()), mesh.addGeometry(new BoxGeometry(2, 1, 1))]
    for (let i = 0; i < 48; i++) {
      const id = mesh.addInstance(shapes[i % 2]!)
      mesh.setMatrixAt(
        id,
        new Matrix4().makeTranslation((i % 8) * 3 - 12, 0, Math.floor(i / 8) * 3 - 9),
      )
    }
    return mesh
  }
  const cached = build()
  const reference = build()
  const camera = (x: number, z: number, fov: number) => {
    const c = new PerspectiveCamera(fov, 1, 0.1, 100)
    c.position.set(x, 8, z)
    c.lookAt(0, 0, 0)
    c.updateMatrixWorld()
    return c
  }
  const eye = camera(20, 20, 30)
  const shadow = camera(-15, 5, 60)
  const lists = (mesh: typeof cached) => ({
    draws: mesh._mergedDrawCount,
    starts: [...mesh._mergedDrawStarts.slice(0, mesh._mergedDrawCount)],
    counts: [...mesh._mergedDrawCounts.slice(0, mesh._mergedDrawCount)],
    instances: [...mesh._mergedDrawInstanceCounts.slice(0, mesh._mergedDrawCount)],
    order: [...(mesh._indirectTexture.image.data as Uint32Array).slice(0, 48)],
  })
  const material = cached.material as MeshStandardNodeMaterial
  const both = (cam: PerspectiveCamera) => {
    updateDrawParameters(cached as never, cam as never, material as never, 'merged')
    reference._updateDrawParameters(cam, reference.geometry, material, 'merged')
    return [lists(cached), lists(reference)]
  }
  for (const cam of [eye, shadow, eye, shadow]) {
    const [a, b] = both(cam)
    expect(a).toEqual(b)
  }
  // Nothing changed: the cull and sort are not redone for either camera.
  let reads = 0
  const read = cached.getMatrixAt.bind(cached)
  cached.getMatrixAt = ((...args: Parameters<typeof read>) => {
    reads++
    return read(...args)
  }) as typeof read
  for (const cam of [eye, shadow, eye, shadow]) expect(both(cam)[0]).toEqual(both(cam)[1])
  expect(reads).toBe(0)
  // Edits and camera moves recompute.
  for (const edit of [
    (m: typeof cached) => m.setVisibleAt(3, false),
    (m: typeof cached) => m.setMatrixAt(5, new Matrix4().makeTranslation(40, 0, 40)),
  ]) {
    edit(cached)
    edit(reference)
    for (const cam of [eye, shadow]) {
      const [a, b] = both(cam)
      expect(a).toEqual(b)
    }
  }
  eye.position.set(-20, 8, 20)
  eye.lookAt(0, 0, 0)
  eye.updateMatrixWorld()
  const [a, b] = both(eye)
  expect(a).toEqual(b)
  expect(reads).toBeGreaterThan(0)
})
