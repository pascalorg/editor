import { expect, spyOn, test } from 'bun:test'
import { nodeRegistry, useScene } from '@pascal-app/core'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  InstancedMesh,
  LineSegments,
  LOD,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  Texture,
  Vector3,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from 'three'
import { MeshPhysicalNodeMaterial, type WebGPURenderer } from 'three/webgpu'
import type { RenderCompiler } from '../engine/compiler/render-compiler'
import { BATCHED_LAYER, OVERLAY_LAYER } from './layers'
import { linkedVisualSources } from './linked-visual'
import {
  bundleTint,
  formatDebugCount,
  frustumPositions,
  lodTint,
  OptimizationDebugView,
  shadingTint,
} from './optimization-debug-view'
import { applyPomFinish, clearPomFinish } from './pbr-pom'
import { parseOptimizationView } from './perf-panel-store'
import { hideFromScene } from './scene-visibility'

test('only valid URL modes activate the inspector and only culling can freeze', () => {
  expect(parseOptimizationView('?perf&optFreeze=1')).toEqual({ mode: 'culling', freeze: true })
  expect(parseOptimizationView('?perf&optView=culling&optFreeze=1')).toEqual({
    mode: 'culling',
    freeze: true,
  })
  expect(parseOptimizationView('?optView=lod&optFreeze=1')).toEqual({ mode: 'lod', freeze: false })
  expect(parseOptimizationView('?optView=unknown&optFreeze=1')).toEqual({
    mode: 'off',
    freeze: false,
  })
})

test('bundle membership takes priority over instancing and merged batches are not single draws', () => {
  const mesh = new Mesh()
  expect(bundleTint(mesh, false)).toBe('single')
  mesh.userData.nodeBatch = true
  expect(bundleTint(mesh, false)).toBe('instance')
  const inst = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 1)
  expect(bundleTint(inst, false)).toBe('instance')
  expect(bundleTint(inst, true)).toBe('bundle')
  const batch = new BatchedMesh(1, 24, 36)
  batch.userData.nodeBatch = true
  expect(bundleTint(batch, false)).toBe('batch')
  batch.dispose()
})

test('LOD follows published compiler page, Three level, proxy ancestors and linked template', () => {
  const mesh = new Mesh()
  const lod = new LOD()
  lod.addLevel(new Mesh(), 0)
  lod.addLevel(mesh, 10)
  expect(lodTint(mesh)).toBe('lod1')
  mesh.userData = { compilerPage: true, pageId: 4 }
  const page = { mesh, entries: new Map([['a', { visualLevel: 2 }]]) }
  const compiler = { pages: new Map([[4, page]]) } as unknown as RenderCompiler
  expect(lodTint(mesh, compiler)).toBe('lod2')
  page.entries.get('a')!.visualLevel = 0
  expect(lodTint(mesh, compiler)).toBe('lod0')
  lod.userData.linkedLevelProxy = true
  expect(lodTint(mesh, compiler)).toBe('proxy')
  mesh.userData.linkedTemplate = true
  expect(lodTint(mesh, compiler)).toBe('linked')
})

test('POM requires a live height binding, positive march scale and distance strictly below 15 m', () => {
  const m = new MeshPhysicalNodeMaterial()
  const height = new Texture()
  m.normalMap = height
  expect(shadingTint(m, 1)).toBe('standard')
  applyPomFinish(m, height, 0, { keepGraphAtZero: true })
  expect(shadingTint(m, 1)).toBe('standard')
  applyPomFinish(m, height, 0.03)
  expect(shadingTint(m, 14.999)).toBe('pom')
  expect(shadingTint(m, 15)).toBe('standard')
  m.userData.__pomPlaceholder = true
  expect(shadingTint(m, 2)).toBe('standard')
  clearPomFinish(m)
  for (const key of ['clearcoat', 'iridescence', 'anisotropy', 'sheen']) {
    expect(shadingTint(new MeshPhysicalMaterial({ [key]: 0.4 }), 40)).toBe('physical')
  }
})

for (const system of [WebGLCoordinateSystem, WebGPUCoordinateSystem]) {
  test(`frozen frustum has 12 world-space edges and the right clip depths for ${system}`, () => {
    for (const camera of [
      new PerspectiveCamera(55, 1.3, 1, 25),
      new OrthographicCamera(-3, 4, 4, -2, 1, 25),
    ]) {
      camera.coordinateSystem = system
      camera.updateProjectionMatrix()
      camera.position.set(1, 2, 3)
      camera.lookAt(-5, 5, -3)
      camera.updateMatrixWorld()
      const positions = frustumPositions(camera)
      expect(positions.length).toBe(72)
      const corners = new Set<string>()
      for (let i = 0; i < positions.length; i += 3) {
        const p = new Vector3().fromArray(positions, i).applyMatrix4(camera.matrixWorldInverse)
        expect(Math.min(Math.abs(p.z + 1), Math.abs(p.z + 25))).toBeLessThan(0.0001)
        p.applyMatrix4(camera.projectionMatrix)
        expect(Math.abs(p.x)).toBeCloseTo(1, 4)
        expect(Math.abs(p.y)).toBeCloseTo(1, 4)
        corners.add(p.toArray().map(Math.round).join('/'))
      }
      expect(corners.size).toBe(8)
    }
  })
}

function fixture() {
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const stats = { drawCalls: 15, triangles: 500, frameCalls: 1, lines: 0, points: 0 }
  const begin = () => {}
  const pipeline = Object.create({ beginRenderList: begin })
  let display: Scene
  const renderer = {
    drawingPipeline: pipeline,
    getMRT: () => null,
    getRenderTarget: () => null,
    opaque: true,
    transparent: true,
    sortObjects: true,
    toneMapping: 4,
    autoClear: false,
    info: { render: stats },
    render(next: Scene) {
      display = next
      stats.drawCalls++
      stats.triangles += 12
    },
  }
  const view = new OptimizationDebugView(renderer as unknown as WebGPURenderer, scene, () => camera)
  const project = (ordinary: Mesh[], bundled: Mesh[] = []) => {
    const opaque = ordinary.map((object) => ({ object }))
    const renderItems = [...ordinary, ...bundled].map((object) => ({ object }))
    const list = {
      scene,
      camera,
      opaque,
      transparent: [],
      renderItems,
      renderItemsIndex: renderItems.length,
      bundles: bundled.length ? [{ renderList: { opaque: [], transparent: [] } }] : [],
    }
    pipeline.beginRenderList(list)
    return list
  }
  return { scene, camera, stats, begin, pipeline, renderer, view, project, display: () => display }
}

test('replay keeps the admitted leaves even when the cached bundle list is empty; a later overlay cannot overwrite beauty', () => {
  const { scene, camera, view, project, pipeline, display } = fixture()
  const a = new Mesh(new BoxGeometry()),
    b = new Mesh(new BoxGeometry()),
    skipped = new Mesh(new BoxGeometry())
  scene.add(a, b, skipped)
  const list = project([a], [b])
  list.renderItems.push({ object: skipped })
  camera.layers.set(OVERLAY_LAYER)
  pipeline.beginRenderList(list)
  list.opaque.length = list.renderItems.length = 0
  camera.layers.set(0)
  expect(view.render(camera, 'bundles')).toMatchObject({
    visibleMeshes: 2,
    hiddenMeshes: 1,
    visibleTriangles: 24,
    hiddenTriangles: 12,
  })
  const [first, second] = display().children as Mesh[]
  expect(first!.material).not.toBe(second!.material)
  view.dispose()
})

test('diagnostic materials and wireframes never reach live objects, even on a failed render or replacement', () => {
  const { scene, camera, stats, begin, pipeline, renderer, view, project, display } = fixture()
  const original = [new MeshBasicMaterial(), new MeshBasicMaterial({ wireframe: true })]
  const mesh = new Mesh(new BoxGeometry(), original)
  scene.add(mesh)
  const version = original.map((m) => m.version)
  project([mesh])
  view.render(camera, 'lod')
  expect(scene.children).toEqual([mesh])
  expect(mesh.material).toBe(original)
  expect(original.map((m) => m.version)).toEqual(version)
  expect(original[1]!.wireframe).toBe(true)
  expect(stats.drawCalls).toBe(15)
  const copy = display().children[0] as Mesh
  expect(copy.geometry).toBe(mesh.geometry)
  expect(copy.material).not.toBe(original)
  let disposed = 0
  ;(copy.material as MeshBasicMaterial[])[0]!.addEventListener('dispose', () => disposed++)
  const replacement = [new MeshBasicMaterial()]
  mesh.material = replacement
  project([mesh])
  renderer.render = () => {
    throw new Error('test failure')
  }
  expect(() => view.render(camera, 'shading')).toThrow('test failure')
  expect(renderer).toMatchObject({ toneMapping: 4, sortObjects: true, autoClear: false })
  view.dispose()
  expect(disposed).toBe(1)
  expect(mesh.material).toBe(replacement)
  expect(mesh.parent).toBe(scene)
  expect(pipeline.beginRenderList).toBe(begin)
  expect(Object.hasOwn(pipeline, 'beginRenderList')).toBe(false)
})

test('freezing holds the actual cull set, bounds and camera while beauty keeps moving', () => {
  const { scene, camera, view, project, display } = fixture()
  const kept = new Mesh(new BoxGeometry()),
    culled = new Mesh(new BoxGeometry())
  const hidden = new Group()
  hidden.visible = false
  hidden.position.x = 5
  hidden.add(culled)
  const source = new Mesh(new BoxGeometry())
  source.layers.set(BATCHED_LAYER)
  scene.add(hidden, kept, source)
  scene.updateMatrixWorld()
  project([kept])
  const counts = view.render(camera, 'culling')
  expect(counts).toMatchObject({ visibleMeshes: 1, hiddenMeshes: 1 })
  const [box, frustum] = display().children.filter((child) => child instanceof LineSegments)
  expect(box!.geometry.drawRange.count).toBe(24)
  expect(box!.geometry.attributes.position!.getX(0)).toBe(4.5)
  const positions = frustum!.geometry.attributes.position!.array.slice()
  camera.position.x = 16
  camera.updateMatrixWorld()
  hidden.visible = true
  project([kept, culled])
  expect(view.render(camera, 'culling', true)).toEqual(counts)
  expect(frustum!.visible).toBe(true)
  expect(frustum!.geometry.attributes.position!.array).toEqual(positions)
  expect(frustumPositions(camera)).not.toEqual(positions)
  project([kept, culled])
  expect(view.render(camera, 'culling')).toMatchObject({ visibleMeshes: 2, hiddenMeshes: 0 })
  expect(frustum!.visible).toBe(false)
  view.dispose()
  expect(scene.children).toEqual([hidden, kept, source])
})

test('distance holds count even with no layer bits and batch sources stay out of the census', () => {
  const { scene, camera, view, project } = fixture()
  const item = new Mesh(new BoxGeometry())
  const batched = new Mesh(new BoxGeometry())
  hideFromScene(item, 'distance-cull')
  hideFromScene(batched, 'batched')
  expect(item.layers.mask).toBe(0)
  scene.add(item, batched)
  project([])
  expect(view.render(camera, 'culling')).toMatchObject({ hiddenMeshes: 1, hiddenTriangles: 12 })
  expect(item.layers.mask).toBe(0)
  view.dispose()
})

test('hidden instanced bounds include placements without populating source geometry caches', () => {
  const { scene, camera, view, project, display } = fixture()
  const item = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 2)
  item.setMatrixAt(0, new Matrix4().makeTranslation(10, 0, 0))
  item.setMatrixAt(1, new Matrix4().makeTranslation(30, 0, 0))
  scene.add(item)
  project([])
  expect(view.render(camera, 'culling')).toMatchObject({ hiddenMeshes: 1, hiddenTriangles: 24 })
  const line = display().children[0] as LineSegments
  const attr = line.geometry.attributes.position!
  expect(attr.getX(0)).toBe(9.5)
  expect(attr.getX(1)).toBe(30.5)
  expect(item.boundingBox).toBeNull()
  expect(item.geometry.boundingBox).toBeNull()
  view.dispose()
})

test('LOD0 requires a real lower tier, including nested groups and single-level Three LODs', () => {
  const mesh = new Mesh()
  expect(lodTint(mesh)).toBe('noLod')
  mesh.userData.visualLevel = 0
  expect(lodTint(mesh)).toBe('noLod')
  const near = new Group().add(mesh)
  const lod = new LOD().addLevel(near, 0)
  expect(lodTint(mesh)).toBe('noLod')
  const mid = new Mesh(),
    far = new Mesh(),
    proxy = new Mesh()
  lod.addLevel(new Group().add(mid), 10).addLevel(far, 20).addLevel(proxy, 40)
  expect([mesh, mid, far, proxy].map((leaf) => lodTint(leaf))).toEqual([
    'lod0',
    'lod1',
    'lod2',
    'proxy',
  ])
  const other = new Mesh()
  lod.add(other)
  expect(lodTint(other)).toBe('noLod')
  other.userData.hasProxy = true
  expect(lodTint(other)).toBe('lod0')
  other.userData.proxy = true
  expect(lodTint(other)).toBe('proxy')
})

test('reuse resolves to the actual mesh and culling alone does not qualify as a lower mesh', () => {
  const mesh = new Mesh()
  const reuseBase = { kind: 'reuse', level: 0 }
  const reuseMid = { kind: 'reuse', level: 1 }
  const lower = { kind: 'mesh', artifact: 'sidecar' }
  const parent = new Group().add(mesh)
  parent.userData.lods = { lod1: reuseBase, lod2: reuseMid }
  mesh.userData.lodLevel = 2
  expect(lodTint(mesh)).toBe('noLod')
  parent.userData.lods.lod1 = lower
  expect(lodTint(mesh)).toBe('lod1')
  parent.userData.lods = { lod1: reuseBase, lod2: lower }
  expect(lodTint(mesh)).toBe('lod2')
  mesh.userData.lodLevel = 1
  expect(lodTint(mesh)).toBe('lod0')
  parent.userData.lods.lod2 = { kind: 'cull' }
  expect(lodTint(mesh)).toBe('noLod')
})

test('rock pools and turf follow the currently active landscape detail', () => {
  const mesh = new Mesh()
  mesh.name = 'rock-batch-near'
  expect(lodTint(mesh)).toBe('lod0')
  mesh.name = 'rock-batch-far'
  expect(lodTint(mesh)).toBe('lod1')
  const near = new Mesh(),
    mid = new Mesh()
  const lawn = new Group().add(mesh, near, mid)
  lawn.name = 'lawn-detail'
  mesh.name = 'lawn-ground'
  near.name = 'lawn-blades-near-a'
  mid.name = 'lawn-blades-mid-b'
  expect(lodTint(near)).toBe('lod0')
  expect(lodTint(mid)).toBe('lod1')
  expect(lodTint(mesh)).toBe('lod0')
  near.visible = false
  expect(lodTint(mesh)).toBe('lod1')
  mid.visible = false
  expect(lodTint(mesh)).toBe('lod2')
})

test('LOD HUD counts only submitted meshes, includes instances and resets on the next projection', () => {
  const { scene, camera, view, project } = fixture()
  const box = new BoxGeometry()
  const material = new MeshBasicMaterial()
  const near = new Mesh(box, material)
  const mid = new InstancedMesh(box, material, 3)
  const far = new Mesh(box, material)
  const proxy = new Mesh(box, material)
  const linked = new Mesh(box, material)
  const single = new Mesh(box, material)
  const hidden = new Mesh(box, material)
  const lod = new LOD().addLevel(near, 0).addLevel(hidden, 20)
  mid.userData.lod = 1
  far.userData.visualLevel = 2
  proxy.userData.hlod = true
  linked.userData.linkedTemplate = true
  scene.add(lod, mid, far, proxy, linked, single)
  project([near, mid, far, proxy, linked], [single])
  const counts = view.render(camera, 'lod')!
  expect(counts.visibleMeshes).toBe(6)
  expect(counts.visibleTriangles).toBe(96)
  expect(counts.lod).toEqual({
    lod0: { meshes: 1, triangles: 12 },
    lod1: { meshes: 1, triangles: 36 },
    lod2: { meshes: 1, triangles: 12 },
    proxy: { meshes: 1, triangles: 12 },
    linked: { meshes: 1, triangles: 12 },
    noLod: { meshes: 1, triangles: 12 },
  })
  project([hidden])
  const next = view.render(camera, 'lod')!
  expect(next.lod?.lod1).toEqual({ meshes: 1, triangles: 12 })
  expect(next.lod?.noLod).toEqual({ meshes: 0, triangles: 0 })
  expect(counts.lod?.lod1.triangles).toBe(36)
  project([single])
  expect(view.render(camera, 'bundles')?.lod).toBeUndefined()
  view.dispose()
})

test('compiler and mounted item tiers resolve the scene manifest and the loaded geometry', () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const mesh = new Mesh(new BoxGeometry())
  const id = 'item_tiers'
  const lods = {
    lod0: { drawnTriangles: 256 },
    lod1: { kind: 'reuse', level: 0 },
    lod2: { kind: 'mesh', artifact: 'far', cost: { drawnTriangles: 12 } },
  }
  const state = useScene.getState()
  const read = spyOn(useScene, 'getState').mockReturnValue({
    ...state,
    nodes: {
      [id]: { type: 'item', source: { manifest: { lods } } },
    } as unknown as typeof state.nodes,
  })
  const holder = new Group().add(mesh)
  try {
    nodeRegistry._register({
      kind: 'item',
      schemaVersion: 1,
      compiledAsset: {
        eligible: () => true,
        load: async () => null,
        tiers: (node: unknown) => {
          const manifestLods = (node as { source?: { manifest?: { lods?: typeof lods } } }).source
            ?.manifest?.lods
          return manifestLods
            ? {
                bounds: () => ({ min: [0, 0, 0], max: [1, 1, 1] }),
                lods: manifestLods,
                standIns: () => ({ direct: false, mid: false, far: 'clear' }),
                mesh: () => null,
              }
            : null
        },
      },
    } as never)
    mesh.userData = { compilerPage: true, pageId: 3 }
    const entry = { nodeId: id, visualLevel: 0 }
    const entries = new Map<string, { nodeId: string; visualLevel?: number }>([['a', entry]])
    const compiler = { pages: new Map([[3, { mesh, entries }]]) } as unknown as RenderCompiler
    expect(lodTint(mesh, compiler)).toBe('lod0')
    entries.set('b', { nodeId: 'wall_static' })
    expect(lodTint(mesh, compiler)).toBe('noLod')
    entries.delete('b')
    entry.visualLevel = 1
    expect(lodTint(mesh, compiler)).toBe('lod0')
    entry.visualLevel = 2
    expect(lodTint(mesh, compiler)).toBe('lod2')
    const stale = new Mesh()
    stale.userData = mesh.userData
    expect(lodTint(stale, compiler)).toBe('noLod')
    mesh.userData = {}
    linkedVisualSources.set(holder, {
      templateNodeId: id,
      bounds: new Box3(),
      hash: (level) => (level === 2 && lods.lod2.kind === 'mesh' ? 'far' : 'base'),
      load: async () => null,
    })
    expect(lodTint(mesh)).toBe('lod2')
    Object.assign(lods.lod2, { kind: 'reuse', level: 1 })
    expect(lodTint(mesh, compiler)).toBe('noLod')
    mesh.userData = { compilerPage: true, pageId: 3 }
    expect(lodTint(mesh, compiler)).toBe('noLod')
  } finally {
    restoreRegistry()
    linkedVisualSources.delete(holder)
    read.mockRestore()
  }
})

test('plugin compiledAsset tiers resolve reuse chains in LOD diagnostics', () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const mesh = new Mesh(new BoxGeometry())
  const id = 'plugin_statue_1'
  const lods = {
    lod0: { drawnTriangles: 1000 },
    lod1: { kind: 'mesh' as const, artifact: 'mid', cost: { drawnTriangles: 200 } },
    lod2: { kind: 'reuse' as const, level: 1 as const },
  }
  const state = useScene.getState()
  const read = spyOn(useScene, 'getState').mockReturnValue({
    ...state,
    nodes: {
      [id]: { type: 'custom:statue', lods },
    } as unknown as typeof state.nodes,
  })
  try {
    nodeRegistry._register({
      kind: 'custom:statue',
      schemaVersion: 1,
      compiledAsset: {
        eligible: () => true,
        load: async () => null,
        tiers: (node: unknown) => ({
          bounds: () => ({ min: [0, 0, 0], max: [1, 1, 1] }),
          lods: (node as { lods?: typeof lods }).lods,
          standIns: () => ({ direct: false, mid: true, far: null }),
          mesh: () => null,
        }),
      },
    } as never)
    mesh.userData = { compilerPage: true, pageId: 7 }
    const entries = new Map([['a', { nodeId: id, visualLevel: 2 }]])
    const compiler = { pages: new Map([[7, { mesh, entries }]]) } as unknown as RenderCompiler
    // Level 2 reuses level 1's mesh, so diagnostics report lod1 rather than lod2.
    expect(lodTint(mesh, compiler)).toBe('lod1')
  } finally {
    restoreRegistry()
    read.mockRestore()
  }
})

test('LOD HUD clips visible material groups and counts instanced blade geometry', () => {
  const { scene, camera, view, project } = fixture()
  const box = new BoxGeometry()
  box.setDrawRange(3, 12)
  const hidden = new MeshBasicMaterial({ visible: false })
  const visible = new MeshBasicMaterial()
  const mesh = new Mesh(box, [visible, hidden, visible])
  const geometry = new InstancedBufferGeometry()
  geometry.setAttribute('position', box.attributes.position!)
  geometry.setIndex([0, 1, 2, 1, 2, 3])
  geometry.instanceCount = 37
  const blades = new Mesh(geometry, visible)
  blades.userData.lawnLod = 'mid'
  scene.add(mesh, blades)
  project([mesh, blades])
  const counts = view.render(camera, 'lod')!
  expect(counts.lod?.noLod).toEqual({ meshes: 1, triangles: 2 })
  expect(counts.lod?.lod1).toEqual({ meshes: 1, triangles: 74 })
  expect(counts.visibleTriangles).toBe(76)
  view.dispose()
})

test('LOD HUD resolves unbounded instance ranges on both sides and formats unavailable samples', () => {
  const { scene, camera, view, project } = fixture()
  const box = new BoxGeometry()
  const blades = (n: number) => {
    const geometry = new InstancedBufferGeometry()
    geometry.setAttribute('position', box.attributes.position!)
    geometry.setIndex([0, 1, 2, 1, 2, 3])
    geometry.setAttribute(
      'offset',
      new InstancedBufferAttribute(new Float32Array(n * 3), 3, false, 2),
    )
    expect(geometry.instanceCount).toBe(Infinity)
    return new Mesh(geometry)
  }
  const visible = blades(12)
  const hidden = blades(25)
  scene.add(visible, hidden, blades(0))
  project([visible])
  const counts = view.render(camera, 'lod')!
  expect(counts.visibleTriangles).toBe(48)
  expect(counts.hiddenTriangles).toBe(100)
  expect(counts.lod?.noLod.triangles).toBe(48)
  expect(formatDebugCount(7700123)).toBe((7700123).toLocaleString())
  for (const missing of [null, undefined, Infinity, NaN, -1])
    expect(formatDebugCount(missing)).toBe('—')
  view.dispose()
})
