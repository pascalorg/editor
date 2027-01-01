import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  DataTexture,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
} from 'three'
import type { BundleGroup, WebGPURenderer } from 'three/webgpu'
import { setActiveBeautyRenderHook } from '../lib/beauty-pass-hook'
import { RenderBundles } from './render-bundles'

test('recorded opaque groups retain exact run boundaries without borrowing glass, cutouts, or children', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const geometry = new BoxGeometry()
  const frame = new MeshStandardMaterial()
  const glass = new MeshStandardMaterial({ transparent: true, opacity: 0.4 })
  const mask = new MeshStandardMaterial({ alphaTest: 0.4 })
  for (const [i, g] of geometry.groups.entries()) g.materialIndex = i < 4 ? 0 : i - 3
  const mesh = new Mesh(geometry, [frame, glass, mask])
  mesh.add(new Mesh(geometry, glass))
  scene.add(mesh)
  scene.updateMatrixWorld()
  const recorded = new Map<Mesh, number>()
  const push = (
    _list: unknown,
    leaf: Mesh,
    _geometry: unknown,
    material: unknown,
    _order: number,
    _z: number,
    group: { start: number } | null,
  ) => {
    expect(material).toBe(frame)
    expect(leaf.children).toHaveLength(0)
    expect(leaf.geometry).toBe(geometry)
    recorded.set(leaf, group!.start)
  }
  const pipeline = {
    pushRenderItem: push,
    finishRenderList(_list: unknown) {},
    project(group: BundleGroup) {
      for (const child of group.children as Mesh[])
        this.pushRenderItem({}, child, child.geometry, child.material, 0, 0, null)
    },
  }
  const renderer = {
    backend: {
      beginBundle() {},
      addBundle() {},
      get() {
        return {}
      },
    },
    drawingPipeline: pipeline,
    opaque: true,
    sortObjects: true,
    domElement: { width: 720, height: 480 },
    contextNode: { version: 0 },
    shadowMap: { enabled: true },
    getMRT: () => null,
    getRenderTarget: () => null,
    getRenderObjectFunction: () => null,
  } as unknown as WebGPURenderer
  const bundles = RenderBundles.create(renderer)!
  const project = () => {
    recorded.clear()
    const opaque = geometry.groups
      .filter((g) => g.materialIndex !== 1)
      .map((group) => ({
        group,
        object: mesh,
        material: mesh.material[group.materialIndex!],
        groupOrder: 0,
        z: 0,
        clippingContext: { cacheKey: '' },
      }))
    bundles.begin(renderer, scene, camera, false)
    try {
      pipeline.finishRenderList({ scene, camera, opaque, bundles: [], lightsArray: [] })
    } finally {
      bundles.end(true)
    }
    expect(pipeline.pushRenderItem).toBe(push)
    expect(mesh.parent).toBe(scene)
    return opaque.map((i) => i.group.start)
  }
  for (let i = 0; i < 4; i++) project()
  expect(project()).toEqual([30])
  expect([...recorded.values()]).toEqual([0, 6, 12, 18])
  expect(recorded.size).toBe(4)
  frame.displacementMap = new DataTexture(new Uint8Array(4), 1, 1)
  frame.displacementScale = 0.004
  expect(project()).toEqual([0, 6, 12, 18, 30])
  for (let i = 0; i < 4; i++) project()
  expect([...recorded.values()]).toEqual([0, 6, 12, 18])
  frame.displacementBias = 0.003
  expect(project()).toEqual([0, 6, 12, 18, 30])
  frame.displacementMap.dispose()
  frame.displacementMap = null
  mesh.userData.selected = true
  expect(project()).toEqual([0, 6, 12, 18, 30])
  expect(recorded.size).toBe(0)
  mesh.userData.selected = false
  geometry.groups[0]!.count = 0
  for (let i = 0; i < 4; i++) project()
  expect([...recorded.values()]).not.toContain(0)
})

test('mixed material runs share a depth-sorted recording only within the same clipping context', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const frame = new MeshStandardMaterial()
  const panel = new MeshStandardMaterial()
  const sources: Mesh[] = []
  for (const x of [0, 0, 32, 32, 0, 0, 32, 32, 0]) {
    const shape = new BoxGeometry()
    shape.groups.length = 2
    const mesh = new Mesh(shape, [frame, panel])
    mesh.position.x = x
    scene.add(mesh)
    sources.push(mesh)
  }
  scene.updateMatrixWorld()
  const commands: number[][] = []
  const pipeline = {
    pushRenderItem(
      _list: unknown,
      leaf: Mesh,
      _geometry: unknown,
      material: unknown,
      _order: number,
      _z: number,
      group: { start: number } | null,
    ) {
      expect(material).toBe(group!.start ? panel : frame)
      const source = sources.findIndex((mesh) => mesh.geometry === leaf.geometry)
      commands.at(-1)!.push(source * 10 + group!.start)
    },
    finishRenderList(_list: unknown) {},
    project(
      group: BundleGroup,
      _camera: unknown,
      _order: number,
      _list: unknown,
      context: { id: number },
    ) {
      commands.push([context.id])
      for (const leaf of group.children as Mesh[])
        this.pushRenderItem({}, leaf, leaf.geometry, leaf.material, 0, 0, null)
    },
  }
  const renderer = {
    backend: { beginBundle() {}, addBundle() {}, get: () => ({}) },
    drawingPipeline: pipeline,
    opaque: true,
    sortObjects: true,
    domElement: { width: 720, height: 480 },
    contextNode: { version: 0 },
    shadowMap: { enabled: true },
    getMRT: () => null,
    getRenderTarget: () => null,
    getRenderObjectFunction: () => null,
  } as unknown as WebGPURenderer
  const bundles = RenderBundles.create(renderer)!
  // Interleave objects from two unclipped contexts in the same pair of cells.
  // The last object has active clipping planes and must remain native.
  const contexts = [
    { id: 10, cacheKey: '' },
    { id: 11, cacheKey: '' },
    { id: 12, cacheKey: '12:1:0' },
  ]
  const project = () => {
    commands.length = 0
    const opaque = sources.flatMap((object, i) =>
      object.geometry.groups.map((group) => ({
        group,
        object,
        material: group.materialIndex === 0 ? frame : panel,
        groupOrder: 0,
        z: -i,
        clippingContext: contexts[i === 8 ? 2 : i % 2],
      })),
    )
    bundles.begin(renderer, scene, camera, false)
    try {
      pipeline.finishRenderList({ scene, camera, opaque, bundles: [], lightsArray: [] })
    } finally {
      bundles.end(true)
    }
    return opaque.map((item) => item.object)
  }
  project()
  project()
  expect(project()).toEqual([sources[8]!, sources[8]!])
  expect(commands).toEqual([
    [11, 70, 76, 50, 56, 30, 36, 10, 16],
    [10, 60, 66, 40, 46, 20, 26, 0, 6],
  ])
  expect(bundles.diagnostics.geometryRejected).toBe(2)
})

test('beauty warmup and clipped replay account for each range once across metadata refreshes', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 30)
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const palette = geometry.groups.map(() => material)
  const near = new Mesh(geometry, palette)
  const far = new Mesh(geometry, palette)
  near.position.z = -3
  far.position.z = -10
  scene.add(near, far)
  scene.updateMatrixWorld()
  const hook = () => {}
  const target = {}
  let projected: BundleGroup | undefined
  const pipeline = {
    pushRenderItem() {},
    finishRenderList(_list: unknown) {},
    project(group: BundleGroup) {
      projected = group
    },
  }
  const renderer = {
    backend: { beginBundle() {}, addBundle() {}, get: () => ({}) },
    drawingPipeline: pipeline,
    opaque: true,
    sortObjects: true,
    contextNode: { version: 0 },
    shadowMap: { enabled: true },
    domElement: { width: 720, height: 480 },
    getMRT: () => null,
    getRenderTarget: () => target,
    getRenderObjectFunction: () => hook,
  } as unknown as WebGPURenderer
  const bundles = RenderBundles.create(renderer)!
  const clippingContext = { id: 1, cacheKey: '' }
  const render = (limit = 30) => {
    camera.far = limit
    camera.updateProjectionMatrix()
    const sources = limit < 10 ? [near] : [near, far]
    const opaque = sources.flatMap((object) =>
      geometry.groups.map((group) => ({
        object,
        material,
        group,
        groupOrder: 0,
        z: -object.position.z,
        clippingContext,
      })),
    )
    const tracked: object[] = []
    const outer = setActiveBeautyRenderHook({
      hook,
      scene,
      camera,
      target,
      previous: null,
      trackProjected: (leaf) => tracked.push(leaf),
    })
    projected = undefined
    bundles.begin(renderer, scene, camera, false)
    try {
      pipeline.finishRenderList({ scene, camera, opaque, bundles: [], lightsArray: [] })
    } finally {
      bundles.end(true)
      setActiveBeautyRenderHook(outer)
    }
    // AO hashes every untracked native draw again. Include anchors and budget fallbacks.
    expect(new Set(tracked).size).toBe(sources.length * geometry.groups.length)
    for (const item of opaque) expect(tracked).toContain(item.object)
    return tracked
  }
  const cold = render()
  for (let i = 0; i < 4; i++) expect(render().every((leaf, j) => leaf === cold[j])).toBe(true)
  const warm = projected
  expect(warm).toBeDefined()
  far.userData = { ...far.userData }
  render(6)
  expect(projected).toBe(warm)
  expect(bundles.diagnostics).toMatchObject({ warming: 0, ownerRejected: 0 })
  render()
  expect(projected).toBe(warm)
  expect(bundles.diagnostics.warming).toBe(0)
  far.visible = false
  render(6)
  expect(projected).toBeUndefined()
  expect(bundles.diagnostics.warming).toBe(6)
})
