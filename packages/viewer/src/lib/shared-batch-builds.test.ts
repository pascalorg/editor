import { expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  Color,
  type Material,
  Matrix4,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  type Texture,
} from 'three'
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
import RenderObject from 'three/src/renderers/common/RenderObject.js'
import {
  LightsNode,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  NodeFrame,
  WebGPURenderer,
} from 'three/webgpu'
import { acquireEngineRenderer } from '../engine/renderer-lifecycle'
import { OVERLAY_LAYER, SCENE_LAYER } from './layers'
import {
  installSharedBatchSetup,
  isBatchDrawParametersCurrent,
  shareBatchBuilds,
  sortBatchByGeometryThenDepth,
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
  const canvas = Object.assign(new EventTarget(), { width: 64, height: 64, style: {} })
  const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement })
  renderer.hasFeature = () => false
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536
  // Never initialised headless: three reads an undefined `_bindings` as 'no shared bind groups'.
  ;(renderer as unknown as { _bindings?: unknown })._bindings = undefined
  return renderer
}
function page(material: Material, offset: number, colored = false): Internals {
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
function boundTextures(
  built: Built,
  object: Internals,
  camera = new PerspectiveCamera(),
): Texture[] {
  const frame = new NodeFrame() as unknown as {
    object: unknown
    camera: unknown
    material: unknown
  }
  frame.object = object
  frame.camera = camera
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
  expect(build(renderer, b).vertexShader).toBe(built.vertexShader)
})

function cacheFixture() {
  const renderer = headlessRenderer()
  const nodes = new NodeManager(renderer, renderer.backend)
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const lights = new LightsNode()
  const renderObject = (mesh: Internals) =>
    new RenderObject(
      nodes,
      {} as never,
      renderer,
      mesh,
      mesh.material as Material,
      scene,
      camera,
      lights,
      { stateKey: 0 } as never,
      null,
    )
  Object.assign(renderer, { _nodes: nodes })
  return { renderer, nodes, renderObject }
}

test('real three cache keys share same-material pages and preserve disposal and custom setup', () => {
  const { renderer, nodes, renderObject } = cacheFixture()
  shareBatchBuilds(renderer)
  for (const material of [new MeshStandardNodeMaterial(), new MeshStandardMaterial()]) {
    const a = renderObject(page(material, 0))
    const b = renderObject(page(material, 10))
    const colored = renderObject(page(material, 20, true))
    const key = nodes.getForRenderCacheKey(a)
    expect(nodes.getForRenderCacheKey(renderObject(page(material.clone(), 0)))).not.toBe(key)
    expect(key).toBe(nodes.getForRenderCacheKey(b))
    expect(key).not.toBe(nodes.getForRenderCacheKey(colored))
    expect((a.object as Internals)._matricesTexture.uuid).not.toBe(
      (b.object as Internals)._matricesTexture.uuid,
    )
    a.onDispose = () => {}
    ;(a.object as Internals).dispose()
    expect(nodes.getForRenderCacheKey(a)).toBe(key)
  }
  class Custom extends MeshStandardNodeMaterial {
    override setupPosition(builder: never) {
      return super.setupPosition(builder)
    }
  }
  const custom = renderObject(page(new Custom(), 0))
  expect(nodes.getForRenderCacheKey(custom)).toBe(custom.initialCacheKey)
})

test.each([
  [
    'roughness',
    (m: MeshStandardNodeMaterial) => {
      m.roughness = 0.3
    },
  ],
  [
    'metalness',
    (m: MeshStandardNodeMaterial) => {
      m.metalness = 0.4
    },
  ],
  [
    'emission',
    (m: MeshStandardNodeMaterial) => {
      m.emissive.setHex(0xff0000)
    },
  ],
  [
    'emission intensity',
    (m: MeshStandardNodeMaterial) => {
      m.emissiveIntensity = 0
    },
  ],
  [
    'glass',
    (m: MeshStandardNodeMaterial) => {
      m.userData.isGlass = true
    },
  ],
  [
    'transparency',
    (m: MeshStandardNodeMaterial) => {
      m.transparent = false
    },
  ],
] as const)('real material %s changes cannot reuse a sibling build', (name, change) => {
  const { renderer, nodes, renderObject } = cacheFixture()
  shareBatchBuilds(renderer)
  const material = new MeshStandardNodeMaterial({
    roughness: 0.8,
    metalness: 0.1,
    transparent: name === 'glass' || name === 'transparency',
    emissive: name === 'emission intensity' ? 0xff0000 : 0,
  })
  const key = nodes.getForRenderCacheKey(renderObject(page(material, 0)))
  const other = material.clone()
  change(other)
  expect(nodes.getForRenderCacheKey(renderObject(page(other, 0)))).not.toBe(key)
  // Rebuilding the original instance also must not find its older sibling's program.
  change(material)
  expect(nodes.getForRenderCacheKey(renderObject(page(material, 0)))).not.toBe(key)
})

test('sky, emitter layers and glass slots remain distinct even with the same material instance', () => {
  const { renderer, nodes, renderObject } = cacheFixture()
  shareBatchBuilds(renderer)
  const material = new MeshBasicNodeMaterial()
  const a = page(material, 0)
  a.layers.set(SCENE_LAYER)
  const key = nodes.getForRenderCacheKey(renderObject(a))
  const overlay = page(material, 0)
  overlay.layers.set(OVERLAY_LAYER)
  expect(nodes.getForRenderCacheKey(renderObject(overlay))).not.toBe(key)
  material.userData.daylightSky = true
  expect(nodes.getForRenderCacheKey(renderObject(page(material, 0)))).not.toBe(key)
  const glass = new MeshStandardNodeMaterial({ transparent: true })
  const plain = nodes.getForRenderCacheKey(renderObject(page(glass, 0)))
  const pane = page(glass, 0)
  pane.userData.slotId = 'glass'
  expect(nodes.getForRenderCacheKey(renderObject(pane))).not.toBe(plain)
  const old = nodes.getForRenderCacheKey(renderObject(page(glass, 0)))
  glass.needsUpdate = true
  expect(nodes.getForRenderCacheKey(renderObject(page(glass, 0)))).not.toBe(old)
})

test('renderer acquisition installs sharing after initialization', async () => {
  const { renderer, nodes, renderObject } = cacheFixture()
  const material = new MeshStandardNodeMaterial()
  // Only device initialization is replaced; real material/cache logic runs through lifecycle.
  const candidate = {
    init: async () => {
      Object.assign(candidate, { _nodes: nodes })
    },
    dispose() {},
    backend: { isWebGLBackend: true },
    shadowMap: {},
    setPixelRatio() {},
    setSize() {},
  }
  const managed = await acquireEngineRenderer({
    canvas: renderer.domElement,
    gpu: null,
    probeCanvas: { getContext: () => ({}) },
    createRenderer: () => candidate as unknown as WebGPURenderer,
  })
  try {
    expect(nodes.getForRenderCacheKey(renderObject(page(material, 0)))).toBe(
      nodes.getForRenderCacheKey(renderObject(page(material, 10))),
    )
  } finally {
    await managed.dispose()
  }
})

test.each(['merged', 'multiDraw'])(
  'a batched mesh caches three’s %s lists for each camera',
  (format) => {
    const build = () => {
      const mesh = new BatchedMesh(64, 4096, 8192, new MeshStandardNodeMaterial()) as Internals & {
        _multiDrawCount: number
        _multiDrawStarts: Int32Array
        _multiDrawCounts: Int32Array
        _mergedDrawCount: number
        _mergedDrawStarts: Int32Array
        _mergedDrawCounts: Int32Array
        _mergedDrawInstanceCounts: Int32Array
        _updateDrawParameters: (...args: unknown[]) => void
      }
      const shapes = [
        mesh.addGeometry(new BoxGeometry()),
        mesh.addGeometry(new BoxGeometry(2, 1, 1)),
      ]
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
      multiDraws: mesh._multiDrawCount,
      multiStarts: [...mesh._multiDrawStarts.slice(0, mesh._multiDrawCount)],
      multiCounts: [...mesh._multiDrawCounts.slice(0, mesh._multiDrawCount)],
      draws: mesh._mergedDrawCount,
      starts: [...mesh._mergedDrawStarts.slice(0, mesh._mergedDrawCount)],
      counts: [...mesh._mergedDrawCounts.slice(0, mesh._mergedDrawCount)],
      instances: [...mesh._mergedDrawInstanceCounts.slice(0, mesh._mergedDrawCount)],
      order: [...(mesh._indirectTexture.image.data as Uint32Array).slice(0, 48)],
    })
    const material = cached.material as MeshStandardNodeMaterial
    const both = (cam: PerspectiveCamera) => {
      updateDrawParameters(cached as never, cam as never, material as never, format)
      reference._updateDrawParameters(cam, reference.geometry, material, format)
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
    // Each bypass consumes three's visibility flag before a cached camera returns.
    for (const bypass of ['array', 'custom', 'unsorted', 'non-shared']) {
      cached.setVisibleAt(4, !cached.getVisibleAt(4))
      reference.setVisibleAt(4, !reference.getVisibleAt(4))
      const other = shadow.clone()
      if (bypass === 'array') Object.assign(other, { isArrayCamera: true, cameras: [shadow] })
      for (const mesh of [cached, reference]) {
        if (bypass === 'custom') mesh.customSort = () => {}
        if (bypass === 'unsorted') {
          mesh.sortObjects = false
          mesh.perObjectFrustumCulled = false
        }
      }
      if (bypass === 'non-shared')
        cached._updateDrawParameters(other, cached.geometry, material, format)
      else updateDrawParameters(cached as never, other, material, format)
      reference._updateDrawParameters(other, reference.geometry, material, format)
      for (const mesh of [cached, reference]) {
        mesh.customSort = null
        mesh.sortObjects = true
        mesh.perObjectFrustumCulled = true
      }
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
  },
)

test('the installed shared shader update uses cached draw lists', () => {
  installSharedBatchSetup()
  const renderer = headlessRenderer()
  const mesh = page(new MeshStandardNodeMaterial(), 0)
  const built = build(renderer, mesh)
  const camera = new PerspectiveCamera()
  camera.position.z = 10
  camera.updateMatrixWorld()
  boundTextures(built, mesh, camera)
  let reads = 0
  const read = mesh.getMatrixAt.bind(mesh)
  mesh.getMatrixAt = (...args) => {
    reads++
    return read(...args)
  }
  boundTextures(built, mesh, camera)
  expect(reads).toBe(0)
  mesh.setVisibleAt(0, false)
  boundTextures(built, mesh, camera)
  expect(reads).toBeGreaterThan(0)
})

test('draw caches do not retain temporary capture cameras', () => {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      '--eval',
      `
      import { BatchedMesh, BoxGeometry, PerspectiveCamera, MeshStandardMaterial } from 'three'
      import { updateDrawParameters } from './shared-batch-builds.ts'
      const mesh = new BatchedMesh(1, 100, 100, new MeshStandardMaterial())
      mesh.addInstance(mesh.addGeometry(new BoxGeometry()))
      const weak = (() => {
        const camera = new PerspectiveCamera()
        updateDrawParameters(mesh, camera, mesh.material, 'merged')
        return new WeakRef(camera)
      })()
      for (let i = 0; i < 8; i++) {
        await Bun.sleep(0)
        Bun.gc(true)
      }
      if (weak.deref()) throw new Error('capture camera retained by live mesh')
      mesh.dispose()
    `,
    ],
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
})

test('the built-in geometry sort reuses its stationary draw list and matches Three after edits', () => {
  const material = new MeshStandardNodeMaterial()
  const mesh = page(material, 0)
  mesh.setCustomSort(sortBatchByGeometryThenDepth)
  const camera = new PerspectiveCamera()
  camera.position.z = 10
  camera.updateMatrixWorld()
  const update = () => updateDrawParameters(mesh as never, camera, material, 'merged')
  update()
  const read = mesh.getMatrixAt.bind(mesh)
  let reads = 0
  mesh.getMatrixAt = (...args) => {
    reads++
    return read(...args)
  }
  for (let i = 0; i < 8; i++) update()
  expect(reads).toBe(0)
  mesh.setVisibleAt(1, false)
  update()
  expect(reads).toBeGreaterThan(0)
  const internals = mesh as unknown as { _mergedDrawInstanceCounts: Int32Array }
  const cached = [...internals._mergedDrawInstanceCounts]
  ;(mesh as any)._updateDrawParameters(camera, mesh.geometry, material, 'merged')
  expect([...internals._mergedDrawInstanceCounts]).toEqual(cached)
})

test('TRAA subpixel view jitter reuses cached draw lists without dirtying the indirect texture', () => {
  const material = new MeshStandardNodeMaterial()
  const mesh = page(material, 0)
  const persp = new PerspectiveCamera(50, 16 / 9, 0.1, 100)
  persp.position.set(1, 2, 12)
  persp.lookAt(1, 0, 0)
  persp.updateMatrixWorld()

  const ortho = new OrthographicCamera(-8, 12, 6, -4, 0.1, 100)
  ortho.zoom = 1.5
  ortho.position.set(1, 2, 12)
  ortho.lookAt(1, 0, 0)
  ortho.updateMatrixWorld()
  ortho.updateProjectionMatrix()

  const halton: [number, number][] = [
    [0.0, 0.0],
    [0.25, -0.17],
    [-0.25, 0.17],
    [0.375, -0.39],
    [-0.4375, 0.44],
  ]

  for (const cam of [persp, ortho]) {
    cam.setViewOffset(1600, 900, halton[0]![0], halton[0]![1], 1600, 900)
    updateDrawParameters(mesh as never, cam as never, material, 'merged')
    const versionAfterFirst = mesh._indirectTexture.version
    let reads = 0
    const read = mesh.getMatrixAt.bind(mesh)
    mesh.getMatrixAt = (...args) => {
      reads++
      return read(...args)
    }
    try {
      for (const [dx, dy] of halton.slice(1)) {
        cam.setViewOffset(1600, 900, dx, dy, 1600, 900)
        expect(isBatchDrawParametersCurrent(mesh as never, cam as never, material, 'merged')).toBe(
          true,
        )
        updateDrawParameters(mesh as never, cam as never, material, 'merged')
      }
      expect(reads).toBe(0)
      expect(mesh._indirectTexture.version).toBe(versionAfterFirst)

      // A true sub-viewport tile offset is not TRAA jitter and must recompute.
      cam.setViewOffset(1600, 900, 0, 0, 800, 900)
      expect(isBatchDrawParametersCurrent(mesh as never, cam as never, material, 'merged')).toBe(
        false,
      )
      updateDrawParameters(mesh as never, cam as never, material, 'merged')
      expect(reads).toBeGreaterThan(0)
      expect(mesh._indirectTexture.version).toBeGreaterThan(versionAfterFirst)
    } finally {
      mesh.getMatrixAt = read
      cam.clearViewOffset()
    }
  }
})

test('same-camera hits keep _indirectTexture clean while camera switches re-upload it', () => {
  const material = new MeshStandardNodeMaterial()
  const mesh = page(material, 0)
  const eye = new PerspectiveCamera(50, 1, 0.1, 100)
  eye.position.set(0, 0, 10)
  eye.lookAt(0, 0, 0)
  eye.updateMatrixWorld()
  const shadow = new PerspectiveCamera(50, 1, 0.1, 100)
  shadow.position.set(10, 10, 10)
  shadow.lookAt(0, 0, 0)
  shadow.updateMatrixWorld()

  updateDrawParameters(mesh as never, eye as never, material, 'merged')
  const v1 = mesh._indirectTexture.version
  // Repeated same-camera draws skip copying and do not bump the indirect texture version.
  for (let i = 0; i < 4; i++) {
    updateDrawParameters(mesh as never, eye as never, material, 'merged')
  }
  expect(mesh._indirectTexture.version).toBe(v1)
  expect(isBatchDrawParametersCurrent(mesh as never, eye as never, material, 'merged')).toBe(true)

  // Switching to shadow camera updates the mesh, and switching back to eye must restore & dirty it.
  updateDrawParameters(mesh as never, shadow as never, material, 'merged')
  const v2 = mesh._indirectTexture.version
  expect(v2).toBeGreaterThan(v1)
  expect(isBatchDrawParametersCurrent(mesh as never, eye as never, material, 'merged')).toBe(false)
  updateDrawParameters(mesh as never, eye as never, material, 'merged')
  expect(mesh._indirectTexture.version).toBeGreaterThan(v2)
  expect(isBatchDrawParametersCurrent(mesh as never, eye as never, material, 'merged')).toBe(true)
})

test('proportional viewport resize invalidates TRAA draw-list cache so edge geometry is not culled', () => {
  const material = new MeshStandardNodeMaterial()

  // Orthographic frustum [-1, 1] at z=0: edge box at x=1.005 is outside 1 px at 1600x900
  // (1 px = 0.00125) but enters the frustum at 160x90 with 0.5 px jitter (0.5 px = 0.00625).
  const orthoMesh = new BatchedMesh(4, 256, 512, material) as Internals & {
    _multiDrawCount: number
  }
  const smallBox = orthoMesh.addGeometry(new BoxGeometry(0.0001, 0.0001, 0.0001))
  const insideId = orthoMesh.addInstance(smallBox)
  const edgeId = orthoMesh.addInstance(smallBox)
  orthoMesh.setMatrixAt(insideId, new Matrix4().makeTranslation(0, 0, 0))
  orthoMesh.setMatrixAt(edgeId, new Matrix4().makeTranslation(1.005, 0, 0))
  orthoMesh.updateMatrixWorld()

  const ortho = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
  ortho.position.z = 5
  ortho.updateMatrixWorld()

  ortho.setViewOffset(1600, 900, 0, 0, 1600, 900)
  updateDrawParameters(orthoMesh as never, ortho as never, material, 'merged')
  expect(orthoMesh._multiDrawCount).toBe(1)

  // Downsizing proportionally keeps the unjittered projection identical, so the cache key MUST
  // include viewport dimensions and rebuild with the wider 1 px margin.
  ortho.setViewOffset(160, 90, 0.5, 0, 160, 90)
  expect(isBatchDrawParametersCurrent(orthoMesh as never, ortho as never, material, 'merged')).toBe(
    false,
  )
  updateDrawParameters(orthoMesh as never, ortho as never, material, 'merged')
  expect(orthoMesh._multiDrawCount).toBe(2)

  // Perspective camera: same proportional resize invalidation check.
  const persp = new PerspectiveCamera(50, 16 / 9, 0.1, 100)
  persp.position.z = 5
  persp.updateMatrixWorld()
  const halfW = Math.tan((50 * Math.PI) / 360) * 5 * (16 / 9)
  const perspMesh = new BatchedMesh(4, 256, 512, material) as Internals & {
    _multiDrawCount: number
  }
  const pg = perspMesh.addGeometry(new BoxGeometry(0.0001, 0.0001, 0.0001))
  perspMesh.setMatrixAt(perspMesh.addInstance(pg), new Matrix4())
  perspMesh.setMatrixAt(
    perspMesh.addInstance(pg),
    new Matrix4().makeTranslation(halfW * 1.005, 0, 0),
  )
  perspMesh.updateMatrixWorld()

  persp.setViewOffset(1600, 900, 0, 0, 1600, 900)
  updateDrawParameters(perspMesh as never, persp as never, material, 'merged')
  expect(perspMesh._multiDrawCount).toBe(1)

  persp.setViewOffset(160, 90, 0.5, 0, 160, 90)
  expect(isBatchDrawParametersCurrent(perspMesh as never, persp as never, material, 'merged')).toBe(
    false,
  )
  updateDrawParameters(perspMesh as never, persp as never, material, 'merged')
  expect(perspMesh._multiDrawCount).toBe(2)
})

test('BatchedMesh draw-list cache invalidates on instance matrix, visibility, add/delete and resize changes', () => {
  const material = new MeshStandardNodeMaterial()
  const mesh = new BatchedMesh(4, 256, 512, material) as Internals & {
    _multiDrawCount: number
  }
  const g = mesh.addGeometry(new BoxGeometry(0.5, 0.5, 0.5))
  const id0 = mesh.addInstance(g)
  const id1 = mesh.addInstance(g)
  mesh.setMatrixAt(id0, new Matrix4().makeTranslation(0, 0, 0))
  mesh.setMatrixAt(id1, new Matrix4().makeTranslation(500, 0, 0)) // starts outside frustum
  mesh.updateMatrixWorld()

  const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 100)
  cam.position.z = 5
  cam.updateMatrixWorld()
  cam.setViewOffset(1600, 900, 0.25, -0.25, 1600, 900)

  updateDrawParameters(mesh as never, cam as never, material, 'merged')
  expect(mesh._multiDrawCount).toBe(1)
  expect(isBatchDrawParametersCurrent(mesh as never, cam as never, material, 'merged')).toBe(true)

  // Moving culled instance into view via setMatrixAt must invalidate and include it.
  mesh.setMatrixAt(id1, new Matrix4().makeTranslation(1, 0, 0))
  expect(isBatchDrawParametersCurrent(mesh as never, cam as never, material, 'merged')).toBe(false)
  updateDrawParameters(mesh as never, cam as never, material, 'merged')
  expect(mesh._multiDrawCount).toBe(2)

  // Hiding an instance must invalidate.
  mesh.setVisibleAt(id0, false)
  expect(isBatchDrawParametersCurrent(mesh as never, cam as never, material, 'merged')).toBe(false)
  updateDrawParameters(mesh as never, cam as never, material, 'merged')
  expect(mesh._multiDrawCount).toBe(1)

  // Adding an instance must invalidate.
  const id2 = mesh.addInstance(g)
  mesh.setMatrixAt(id2, new Matrix4().makeTranslation(-1, 0, 0))
  expect(isBatchDrawParametersCurrent(mesh as never, cam as never, material, 'merged')).toBe(false)
  updateDrawParameters(mesh as never, cam as never, material, 'merged')
  expect(mesh._multiDrawCount).toBe(2)

  // Deleting an instance must invalidate.
  mesh.deleteInstance(id2)
  expect(isBatchDrawParametersCurrent(mesh as never, cam as never, material, 'merged')).toBe(false)
  updateDrawParameters(mesh as never, cam as never, material, 'merged')
  expect(mesh._multiDrawCount).toBe(1)

  // Resizing instance buffer (replacing textures) must invalidate.
  mesh.setInstanceCount(8)
  expect(isBatchDrawParametersCurrent(mesh as never, cam as never, material, 'merged')).toBe(false)
  updateDrawParameters(mesh as never, cam as never, material, 'merged')
  expect(mesh._multiDrawCount).toBe(1)
})

test('a cached list restored for another camera uploads exactly when its order differs', () => {
  const material = new MeshStandardNodeMaterial()
  const mesh = page(material, 0)
  const camera = (x: number) => {
    const c = new PerspectiveCamera(50, 1, 0.1, 100)
    c.position.set(x, 0, 10)
    c.lookAt(1, 0, 0)
    c.updateMatrixWorld()
    return c
  }
  const order = () => [...(mesh._indirectTexture.image.data as Uint32Array).slice(0, 3)]
  // What the GPU holds: the renderer copies the texture when its version moved.
  const gpu = { version: -1, order: [] as number[] }
  const draw = (c: PerspectiveCamera) => {
    updateDrawParameters(mesh as never, c, material, 'merged')
    if (gpu.version === mesh._indirectTexture.version) return false
    gpu.version = mesh._indirectTexture.version
    gpu.order = order()
    return true
  }
  const left = camera(-8)
  const nearLeft = camera(-7)
  const right = camera(8)
  for (const c of [left, nearLeft, right]) draw(c)
  const fromRight = gpu.order

  // Every camera has its list by now: these are all restores.
  expect(draw(left)).toBe(true)
  const fromLeft = gpu.order
  expect(fromLeft).not.toEqual(fromRight)
  expect(draw(right)).toBe(true)
  expect(gpu.order).toEqual(fromRight)
  expect(draw(left)).toBe(true)
  expect(gpu.order).toEqual(fromLeft)
  // Same instances in the same order: the resident copy already serves this camera.
  expect(draw(nearLeft)).toBe(false)
  expect(order()).toEqual(gpu.order)
})

test('sharing batch builds preserves the renderer texture upload method', () => {
  const updateTexture = () => {}
  const backend = { isWebGPUBackend: true, updateTexture, get: () => ({}) }
  shareBatchBuilds({ backend, _nodes: { getForRenderCacheKey: () => 'key' } })
  expect(backend.updateTexture).toBe(updateTexture)
})
