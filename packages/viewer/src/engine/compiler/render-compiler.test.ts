import { expect, spyOn, test } from 'bun:test'
import { DoorNode, sceneRegistry, WindowNode } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  DirectionalLight,
  DoubleSide,
  Frustum,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  Raycaster,
  Scene,
  Vector3,
} from 'three'
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
import RenderObject from 'three/src/renderers/common/RenderObject.js'
import { LightsNode, MeshStandardNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { LayerPassIndex } from '../../lib/layer-pass'
import { materialForGeometrySlot } from '../../lib/plain-geometry'
import { renderWithSceneMatrices } from '../../lib/scene-matrices'
import { requestShadowUpdate, SHADOW_SETTLE_FRAMES } from '../../lib/shadow-cache'
import { worldBounds } from '../../lib/world-bounds'
import { buildPlainDoorGeometry } from '../../systems/door/door-recipe'
import { buildPlainWindowGeometry } from '../../systems/window/window-recipe'
import { COMPILER_CELL_SIZE } from './cell-grid'
import { buildPageWorkerResult, type PageWorkerOutput, type PageWorkerRequest } from './page-worker'
import { RenderCompiler } from './render-compiler'
import type { CompilerPrimitive } from './types'

const revision = { epoch: 'test', sequence: 1 }
const material = new MeshStandardMaterial()
const box = new BoxGeometry(1, 1, 1)
const part: PlainMeshPart = {
  partId: 'box',
  materialSlot: 'body',
  positions: box.attributes.position!.array as Float32Array,
  normals: box.attributes.normal!.array as Float32Array,
  indices: box.index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
  castShadow: true,
}
/** Layouts below were written for 32 m cells; positions scale with the cell size. */
const S = COMPILER_CELL_SIZE / 32

/**
 * Time budgets are set on the reference machine, where this loop takes about 3.5 ms. A slower host
 * (shared CI runners) scales every budget by how much slower it runs the same matrix work, measured
 * right after the timed work so contention from parallel suites is counted.
 */
const hostSlowdown = () => {
  const a = new Matrix4(),
    b = new Matrix4().makeRotationY(0.1),
    runs: number[] = []
  for (let r = 0; r < 7; r++) {
    const started = performance.now()
    for (let i = 0; i < 400_000; i++) a.multiply(b)
    runs.push(performance.now() - started)
  }
  return Math.max(1, runs.sort((x, y) => x - y)[3]! / 3.5)
}
const budget = (ms: number) => ms * hostSlowdown()
function entry(index: number, x = index * 2): CompilerPrimitive {
  const address = `element_table#row_${index}/body`
  return {
    key: address,
    address,
    nodeId: 'element_table',
    storeyId: 'level_a',
    part,
    geometryHash: 'box',
    material,
    matrix: new Matrix4().makeTranslation(x, 0, 0),
  }
}
function compiler() {
  const compiler = new RenderCompiler(new Group())
  compiler.onShadowsChanged = requestShadowUpdate
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  return compiler
}

test('cell pages share geometry and preserve bidirectional semantic and GPU identity', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1), entry(2, 40 * S)] })
  expect(c.cells.size).toBe(2)
  expect(c.pages.size).toBe(2)
  const slot = c.identity.slots.get(entry(1).key)!
  const page = c.pages.get(slot.pageId)!
  expect(page.mesh).toBeInstanceOf(InstancedMesh)
  expect(page.mesh.geometry.attributes.position!.count).toBe(part.positions.length / 3)
  expect(c.identity.fromGpu(slot.pageId, slot.instanceId)).toBe(slot)
  expect(page.mesh.userData.subIds[slot.instanceId]).toBe(entry(1).address)
  expect(c.root.children[0]!.children.length).toBe(2)
  c.clear()
  expect(c.identity.slots.size).toBe(0)
})

test('opaque buffers merge independently of glass and active parts', () => {
  const c = compiler()
  const transparent = material.clone()
  transparent.transparent = true
  c.apply({
    revision,
    upsert: [
      entry(0),
      { ...entry(1), geometryHash: 'unique' },
      { ...entry(2), material: transparent },
      { ...entry(3), animated: true },
    ],
  })
  expect(c.pages.size).toBe(3)
  const page = c.pages.get(c.identity.slots.get(entry(0).key)!.pageId)!
  expect(page.mesh.geometry.attributes.position!.count).toBe((part.positions.length / 3) * 2)
  for (const page of c.pages.values()) expect(page.mesh.frustumCulled).toBe(true)
  c.clear()
  transparent.dispose()
})

test('edits update only affected pages atomically, reject stale results and restore exact undo poses', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1, 40 * S)] })
  const original = c.pages.get(c.identity.slots.get(entry(0).key)!.pageId)!.mesh
  const sibling = c.pages.get(c.identity.slots.get(entry(1).key)!.pageId)!.mesh
  const next = { epoch: 'test', sequence: 2 }
  c.expectRevision(next)
  expect(c.apply({ revision, upsert: [entry(0, 90)] })).toBe(false)
  expect(c.apply({ revision: { ...next, sequence: 3 }, upsert: [entry(0, 90)] })).toBe(false)
  expect(c.identity.slots.get(entry(0).key)!.primitive.matrix.elements[12]).toBe(0)
  c.apply({ revision: next, upsert: [entry(0, 2)] })
  expect(c.stats.rebuiltPages).toBe(0)
  expect(c.pages.get(c.identity.slots.get(entry(0).key)!.pageId)!.mesh).toBe(original)
  expect(c.pages.get(c.identity.slots.get(entry(1).key)!.pageId)!.mesh).toBe(sibling)
  c.apply({ revision: next, upsert: [entry(0)] })
  expect(c.identity.slots.get(entry(0).key)!.primitive.matrix.elements).toEqual(
    entry(0).matrix.elements,
  )
  c.apply({ revision: next, upsert: [entry(0, 90 * S)] })
  expect(c.cells.size).toBe(2)
  expect(c.identity.fromGpu(c.identity.slots.get(entry(0).key)!.pageId, 0)?.primitive.address).toBe(
    entry(0).address,
  )
  c.clear()
})

test('move picking suppression preserves pages and restores after every drag owner releases', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1)] })
  const page = [...c.pages.values()][0]!.mesh
  const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
  const restore = c.suppressPicking('element_table')
  const restoreSecond = c.suppressPicking('element_table')
  expect(c.pick(ray)).toEqual([])
  restore()
  restore()
  expect(c.pick(ray)).toEqual([])
  restoreSecond()
  expect(c.pick(ray)[0]!.object.userData.subId).toBe(entry(0).address)
  expect([...c.pages.values()][0]!.mesh).toBe(page)
  c.clear()
})

test('BVH picking and outline proxies follow transient poses without releasing or rebuilding batches', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1)] })
  const page = [...c.pages.values()][0]!.mesh
  const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
  const hit = c.pick(ray)[0]!
  expect(hit.object.userData.subId).toBe(entry(0).address)
  expect(hit.object.userData.slotId).toBe('body')
  expect(hit.distance).toBeCloseTo(4.5)
  const outline: (typeof hit.object)[] = c.outline(entry(0).address)
  expect(outline).toEqual([hit.object])
  c.preview(entry(0).key, new Matrix4().makeTranslation(80, 0, 0))
  expect(c.pick(ray)).toHaveLength(0)
  ray.ray.origin.x = 80
  expect(c.pick(ray)[0]!.object.userData.subId).toBe(entry(0).address)
  expect([...c.pages.values()][0]!.mesh).toBe(page)
  expect(c.identity.slots.size).toBe(2)
  c.preview(entry(0).key, null)
  ray.ray.origin.x = 0
  expect(c.pick(ray)[0]!.distance).toBeCloseTo(4.5)
  c.storeys.get('level_a')!.visible = false
  expect(c.pick(ray)).toHaveLength(0)
  c.clear()
})

test('10k placements and 50k elements keep edits and drag work bounded', () => {
  for (const count of [10_000, 50_000]) {
    const c = compiler()
    const entries = Array.from({ length: count }, (_, i) => ({
      ...entry(i, (i % 100) / 4),
      nodeId: count === 50_000 ? `element_${i}` : 'element_table',
    }))
    c.apply({ revision, upsert: entries })
    expect(c.pages.size).toBe(Math.ceil(count / 4096))
    const edits: number[] = [],
      drags: number[] = []
    for (let i = 0; i < 25; i++) {
      let start = process.threadCpuUsage()
      c.apply({
        revision,
        upsert: [{ ...entries[0]!, matrix: new Matrix4().makeTranslation(i / 100, 0, 0) }],
      })
      const editCpu = process.threadCpuUsage(start)
      edits.push((editCpu.user + editCpu.system) / 1000)
      expect(c.stats.rebuiltPages).toBeLessThanOrEqual(1)
      start = process.threadCpuUsage()
      c.preview(entries[0]!.key, new Matrix4().makeTranslation(1, 0, 0))
      const dragCpu = process.threadCpuUsage(start)
      drags.push((dragCpu.user + dragCpu.system) / 1000)
    }
    edits.sort((a, b) => a - b)
    drags.sort((a, b) => a - b)
    console.log(
      JSON.stringify({
        count,
        pages: c.pages.size,
        editP95CpuMs: edits[23],
        dragP95CpuMs: drags[23],
      }),
    )
    expect(edits[23]!).toBeLessThan(budget(4))
    expect(drags[23]!).toBeLessThan(budget(1))
    c.clear()
  }
}, 120_000)

test('invalid replacement leaves live pixels and identity unchanged; valid swaps retain an outlined proxy', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0)] })
  const proxy = c.outline(entry(0).address)[0]!
  const page = [...c.pages.values()][0]!.mesh
  expect(() =>
    c.apply({
      revision,
      upsert: [{ ...entry(0), part: { ...part, normals: new Float32Array(1) } }],
    }),
  ).toThrow('Invalid compiler')
  expect([...c.pages.values()][0]!.mesh).toBe(page)
  expect(c.outline(entry(0).address)[0]).toBe(proxy)
  c.apply({ revision, upsert: [entry(0, 2)] })
  expect(c.outline(entry(0).address)[0]).toBe(proxy)
  expect(proxy.matrixWorld.elements[12]).toBe(2)
  c.clear()
})

test('unique shapes use one merged draw per material page and matrix-only updates during drag', () => {
  const c = compiler()
  c.apply({
    revision,
    upsert: Array.from({ length: 1024 }, (_, i) => ({
      ...entry(i, (i % 64) / 3),
      geometryHash: `unique-${i}`,
    })),
  })
  expect(c.pages.size).toBe(1)
  const slot = c.identity.slots.get(entry(0).key)!
  const page = c.pages.get(slot.pageId)!
  expect(page.mesh.userData.compilerMerged).toBe(true)
  expect(page.mesh).not.toBeInstanceOf(BatchedMesh)
  expect(page.mesh.geometry.getAttribute('pascalEntity').getX(part.positions.length / 3)).toBe(1)
  const original = page.mesh.geometry.index!.array.slice()
  const before = c.identity.slots.size
  c.preview(entry(0).key, new Matrix4().makeTranslation(40, 0, 0))
  const indexVersion = page.mesh.geometry.index!.version
  c.preview(entry(0).key, new Matrix4().makeTranslation(41, 0, 0))
  expect(page.mesh.geometry.index!.version).toBe(indexVersion)
  expect(c.identity.slots.size).toBe(before)
  expect(c.pages.size).toBe(1)
  c.preview(entry(0).key, null)
  expect(page.mesh.geometry.index!.array).toEqual(original)
  c.clear()
})

test('registry stand-ins are lazy, movable handle frames and material overrides reach only their address', async () => {
  const { sceneRegistry } = await import('@pascal-app/core')
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), { ...entry(1), nodeId: 'element_other' }] })
  const frame = sceneRegistry.nodes.get('element_table')!
  expect(frame.userData.nodeId).toBe('element_table')
  expect(frame.children).toHaveLength(0)
  frame.traverse(() => {})
  expect(frame.children).toHaveLength(1)
  const proxy = c.outline(entry(0).address)[0]!
  const tint = new MeshStandardMaterial({ color: '#ff0000' })
  proxy.material = tint
  const slot = c.identity.slots.get(entry(0).key)!
  const page = c.pages.get(slot.pageId)!
  expect((page.mesh as BatchedMesh).getVisibleAt(slot.instanceId)).toBe(false)
  const preview = page.cell.group.children.find(
    (object) => (object as import('three').Mesh).material === tint,
  )!
  expect(preview).toBeDefined()
  const sibling = c.identity.slots.get(entry(1).key)!
  expect((page.mesh as BatchedMesh).getVisibleAt(sibling.instanceId)).toBe(true)
  c.preview(entry(0).key, new Matrix4().makeTranslation(3, 0, 0))
  expect(frame.getWorldPosition(new Vector3()).x).toBe(3)
  expect(proxy.matrixWorld.elements[12]).toBe(3)
  proxy.material = material
  expect(preview.parent).toBeNull()
  expect((page.mesh as BatchedMesh).getVisibleAt(slot.instanceId)).toBe(true)
  c.clear()
  expect(sceneRegistry.nodes.has('element_table')).toBe(false)
  expect(proxy.parent).toBeNull()
  expect(proxy.visible).toBe(false)
  tint.dispose()
})

test('per-node x-ray/isolation and storey shadow-only compose and restore existing draws', async () => {
  const { hideFromScene, showInScene } = await import('../../lib/scene-visibility')
  const { SCENE_LAYER, SHADOW_ONLY_LAYER } = await import('../../lib/layers')
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1)] })
  const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
  const frame = c.standIns.get('element_table')!
  hideFromScene(frame, 'xray')
  expect(c.pick(ray)).toHaveLength(0)
  c.setVisibility('storey', 'level_a', { mask: 1 << SHADOW_ONLY_LAYER })
  showInScene(frame, 'xray')
  expect(c.pick(ray)).toHaveLength(0)
  expect([...c.pages.values()][0]!.mesh.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
  hideFromScene(frame, 'isolated')
  for (const slot of c.identity.slots.values()) {
    const page = c.pages.get(slot.pageId)!
    expect((page.mesh as BatchedMesh).getVisibleAt(slot.instanceId)).toBe(false)
    for (const child of page.cell.group.children)
      if (child !== page.mesh) expect(child.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(false)
  }
  showInScene(frame, 'isolated')
  c.setVisibility('storey', 'level_a', { mask: 1 << SCENE_LAYER })
  expect(c.pick(ray)).toHaveLength(2)
  c.clear()
})

test('hidden merged parts stay hidden throughout pose and material previews', () => {
  const c = compiler()
  c.apply({ revision, upsert: [{ ...entry(0), part: { ...part, visible: false } }] })
  c.preview(entry(0).key, new Matrix4().makeTranslation(3, 0, 0))
  for (const page of c.pages.values()) {
    for (const object of page.cell.group.children) {
      if (object === page.mesh) continue
      expect(object.visible).toBe(false)
    }
  }
  c.preview(entry(0).key, null)
  expect(c.pick(new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1)))).toHaveLength(0)
  c.clear()
})

test('material shadow policy also governs separate glass pages', async () => {
  const { glassMaterial } = await import('../../lib/materials')
  const c = compiler()
  c.apply({ revision, upsert: [{ ...entry(0), material: glassMaterial }] })
  expect([...c.pages.values()][0]!.mesh.castShadow).toBe(false)
  c.clear()
})

test('a failed merge leaves no empty cells and removed outliner proxies cannot outlive buffers', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0)] })
  const proxy = c.outline(entry(0).address)[0]!
  const incompatible = [
    { ...entry(1, 80), geometryHash: 'new' },
    {
      ...entry(2, 80),
      geometryHash: 'bad',
      part: { ...part, normals: new Float64Array(part.normals) as unknown as Float32Array },
    },
  ]
  expect(() => c.apply({ revision, upsert: incompatible })).toThrow()
  expect(c.cells.size).toBe(1)
  c.apply({ revision, remove: [entry(0).key], upsert: [] })
  expect(c.cells.size).toBe(0)
  expect(c.storeys.size).toBe(0)
  expect(proxy.parent).toBeNull()
  expect(proxy.geometry.boundsTree).toBeUndefined()
  c.clear()
})

test('family filtering reaches a compiled plugin without an explicit family, then restores it', async () => {
  const { createFamilyVisibility } = await import('../../lib/xray')
  const c = compiler()
  c.apply({ revision, upsert: [entry(0)] })
  const visibility = createFamilyVisibility()
  const frame = c.standIns.get('element_table')!
  const owner = (object: import('three').Object3D) =>
    object === frame
      ? ({
          id: 'element_table',
          type: 'example:part',
        } as unknown as import('@pascal-app/core').AnyNode)
      : undefined
  const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
  visibility.update(c.root, owner, { xrayFamily: 'walls' })
  expect(c.pick(ray)).toHaveLength(0)
  visibility.update(c.root, owner, { xrayFamily: null })
  expect(c.pick(ray).length).toBeGreaterThan(0)
  visibility.clear()
  c.clear()
})

test('cell culling preserves off-camera shadow casters, storey visibility and semantic world proxies', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0, 7 * S), entry(1, 39 * S), entry(2, 1000 * S)] })
  const camera = new OrthographicCamera(-5, 5, 5, -5, 0.1, 100)
  camera.position.set(7 * S, 0, 20)
  camera.updateMatrixWorld(true)
  const light = new DirectionalLight()
  light.castShadow = true
  light.position.set(30 * S, 0, 20)
  light.target.position.set(30 * S, 0, 0)
  Object.assign(light.shadow.camera, {
    left: -35 * S,
    right: 35 * S,
    top: 10,
    bottom: -10,
    near: 0.1,
    far: 100,
  })
  light.shadow.camera.updateProjectionMatrix()
  light.updateMatrixWorld(true)
  light.target.updateMatrixWorld(true)
  c.root.updateMatrixWorld(true)
  const visible = () => [...c.cells.values()].filter((cell) => cell.group.visible).length
  c.renderCulled(camera, [light], () => expect(visible()).toBe(2))
  c.renderCulled(camera, [], () => expect(visible()).toBe(1))
  expect(visible()).toBe(3)
  expect(c.outline(entry(1).address)[0]!.matrixWorld.elements[12]).toBe(39 * S)
  expect(
    c.pick(new Raycaster(new Vector3(39 * S, 0, 10), new Vector3(0, 0, -1)))[0]?.object.userData
      .subId,
  ).toBe(entry(1).address)
  c.preview(entry(2).key, new Matrix4().makeTranslation(7 * S, 0, 0))
  c.root.updateMatrixWorld(true)
  c.renderCulled(camera, [], () => expect(visible()).toBe(2))
  c.setVisibility('storey', 'level_a', { visible: false })
  c.renderCulled(camera, [], () => {
    expect(c.storeys.get('level_a')!.visible).toBe(false)
    expect(visible()).toBe(3)
  })
  c.clear()
})

test('page and per-instance frusta use each pass camera without hiding semantic instances', () => {
  const c = compiler()
  const boxB = new BoxGeometry(0.8, 0.8, 0.8)
  const partB: PlainMeshPart = {
    partId: 'box_b',
    materialSlot: 'body',
    positions: boxB.attributes.position!.array as Float32Array,
    normals: boxB.attributes.normal!.array as Float32Array,
    indices: boxB.index!.array as Uint16Array,
    bounds: [-0.4, -0.4, -0.4, 0.4, 0.4, 0.4],
    castShadow: true,
  }
  c.apply({
    revision,
    upsert: Array.from({ length: 100 }, (_, i) =>
      i < 50 ? entry(i, i * 0.3) : { ...entry(i, i * 0.3), part: partB, geometryHash: 'box_b' },
    ),
  })
  c.root.updateMatrixWorld(true)
  const page = [...c.pages.values()][0]!.mesh as BatchedMesh
  expect(page.frustumCulled).toBe(true)
  const camera = new OrthographicCamera(-2, 2, 2, -2, 0.1, 100)
  camera.position.set(0, 0, 20)
  camera.updateMatrixWorld(true)
  // Three builds the actual multi-draw submission here; no renderer or GPU is needed.
  page.onBeforeRender({} as never, {} as never, camera, page.geometry, material, null as never)
  const draws = (page as unknown as { _multiDrawCount: number })._multiDrawCount
  expect(draws).toBeGreaterThan(0)
  expect(draws).toBeLessThanOrEqual(10)
  const shadow = new OrthographicCamera(-40, 40, 40, -40, 0.1, 100)
  shadow.position.z = 20
  shadow.updateMatrixWorld(true)
  page.onBeforeShadow(
    {} as never,
    new Scene(),
    camera,
    shadow,
    page.geometry,
    material,
    null as never,
  )
  expect((page as unknown as { _multiDrawCount: number })._multiDrawCount).toBe(100)
  expect(page.getVisibleAt(99)).toBe(true)
  c.preview(entry(99).key, new Matrix4().makeTranslation(1000, 0, 0))
  c.root.updateMatrixWorld(true)
  camera.position.x = 1000
  camera.updateMatrixWorld(true)
  const movedFrustum = new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  )
  expect(movedFrustum.intersectsObject(page)).toBe(true)
  page.onBeforeRender({} as never, {} as never, camera, page.geometry, material, null as never)
  expect((page as unknown as { _multiDrawCount: number })._multiDrawCount).toBe(1)
  c.clear()
})

test('culling updates an external moving camera and retains all point-light views', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0, 0), entry(1, 1000)] })
  c.root.updateMatrixWorld(true)
  const camera = new OrthographicCamera(-5, 5, 5, -5, 0.1, 100)
  camera.position.z = 20
  camera.updateMatrixWorld(true)
  camera.position.x = 1000
  const visible = () => [...c.cells.values()].filter((cell) => cell.group.visible)
  c.renderCulled(camera, [], () => {
    expect(visible()).toHaveLength(1)
    expect(visible()[0]!.bounds.min.x).toBeGreaterThan(900)
  })
  const point = new PointLight()
  point.castShadow = true
  c.renderCulled(camera, [point], () => expect(visible()).toHaveLength(2))
  expect(() =>
    c.renderCulled(camera, [], () => {
      throw new Error('render')
    }),
  ).toThrow('render')
  expect(visible()).toHaveLength(2)
  c.clear()
})

test('material preview meshes use frustum culling and retain the source receive-shadow flag', () => {
  const c = compiler()
  const source = { ...entry(0), part: { ...part, receiveShadow: true } }
  c.apply({ revision, upsert: [source] })
  const previewMaterial = material.clone()
  c.setOverride(source.address, previewMaterial)
  const preview = [...c.cells.values()][0]!.group.children.find(
    (o) => 'material' in o && o.material === previewMaterial,
  ) as import('three').Mesh
  expect(preview).toBeDefined()
  expect(preview.frustumCulled).toBe(true)
  expect(preview.receiveShadow).toBe(true)
  c.setOverride(source.address, null)
  expect(preview.parent).toBeNull()
  c.clear()
  previewMaterial.dispose()
})

test('repeated shapes share one draw across nodes within 128 metres', () => {
  const c = compiler()
  try {
    c.apply({
      revision,
      upsert: [0, 40, 80, 100, 129].map((x, i) => ({
        ...entry(i, x),
        nodeId: `element_${i}`,
        geometryHash: i % 2 ? 'other-box' : 'box',
      })),
    })
    expect(c.pages.size).toBe(2)
    const first = c.identity.slots.get(entry(0).key)!
    expect(c.identity.slots.get(entry(2).key)!.pageId).toBe(first.pageId)
    const page = c.pages.get(first.pageId)!
    expect(page.mesh).toBeInstanceOf(BatchedMesh)
    expect(page.mesh.geometry.attributes.position!.count).toBe((part.positions.length / 3) * 2)
  } finally {
    c.clear()
  }
})

test('opaque pages are drawn from the nearest to the farthest, also while a part moves', () => {
  const c = compiler()
  const camera = new PerspectiveCamera(50, 1, 0.1, 500)
  camera.position.set(0, 0, 100)
  camera.updateMatrixWorld()
  const at = (index: number, z: number, own: MeshStandardMaterial, x = 0): CompilerPrimitive => ({
    ...entry(index),
    nodeType: 'wall',
    material: own,
    alternateMaterial: film,
    repeated: true,
    matrix: new Matrix4().makeTranslation(x, 0, z),
  })
  const film = new MeshStandardMaterial()
  const [far, near, middle] = [0, 1, 2].map(() => new MeshStandardMaterial())
  // The depth three sorts a mesh by.
  const order = (alternate = false) => {
    c.root.updateMatrixWorld(true)
    return [...c.pages.values()]
      .map((page) => {
        const mesh = alternate ? page.alternate! : page.mesh
        if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere()
        const center = mesh.geometry.boundingSphere!.center.clone().applyMatrix4(mesh.matrixWorld)
        return { material: page.mesh.material, z: center.project(camera).z }
      })
      .sort((a, b) => a.z - b.z)
      .map((page) => page.material)
  }
  try {
    c.apply({
      revision,
      upsert: [at(0, 10, far!), at(1, 60, near!), at(2, 40, middle!), at(3, 40, middle!, 3)],
    })
    expect([...c.pages.values()].every((page) => page.mesh instanceof BatchedMesh)).toBe(true)
    expect(order()).toEqual([near, middle, far])
    c.preview(entry(0).key, new Matrix4().makeTranslation(0, 0, 90))
    c.preview(entry(0).key, null)
    expect(order()).toEqual([near, middle, far])
    for (const i of [0, 1, 2]) c.setOverride(entry(i).address, film)
    expect(order(true)).toEqual([near, middle, far])
  } finally {
    c.clear()
  }
})

test('shared-page replacement retains sibling paint and emitter overrides until released', () => {
  const c = compiler()
  const paint = material.clone(),
    emitter = material.clone()
  emitter.emissive.set('white')
  try {
    c.apply({ revision, upsert: [entry(0), entry(1), entry(2)] })
    c.setOverride(entry(1).address, paint)
    c.setOverride(entry(2).address, emitter)
    c.apply({ revision, upsert: [entry(0, 4)] })
    for (const [i, override] of [
      [1, paint],
      [2, emitter],
    ] as const) {
      const slot = c.identity.slots.get(entry(i).key)!
      const page = c.pages.get(slot.pageId)!
      expect(c.proxy(slot).material).toBe(override)
      expect((page.mesh as BatchedMesh).getVisibleAt(slot.instanceId)).toBe(false)
      expect(
        page.cell.group.children.some(
          (child) => 'material' in child && child.material === override,
        ),
      ).toBe(true)
      c.setOverride(entry(i).address, null)
      expect((page.mesh as BatchedMesh).getVisibleAt(slot.instanceId)).toBe(true)
    }
  } finally {
    c.clear()
    paint.dispose()
    emitter.dispose()
  }
})

test('source scans include root, elevated storey and preview transforms without making proxies', () => {
  const c = compiler()
  try {
    c.apply({ revision, upsert: [entry(0, 2)] })
    c.root.position.set(10, 20, 30)
    const storey = c.storeys.get('level_a')!
    storey.position.y = 12
    c.preview(entry(0).key, new Matrix4().makeTranslation(3, 4, 5))
    c.forEachSource('element_table', (source) => {
      expect(source.bounds.min.toArray()).toEqual([12.5, 35.5, 34.5])
      expect(source.bounds.max.toArray()).toEqual([13.5, 36.5, 35.5])
      expect(source.material).toBe(material)
    })
    const world = new Box3()
    c.expandWorldBounds(world)
    expect(world.max.toArray()).toEqual([13.5, 36.5, 35.5])
    expect(c.standIns.get('element_table')!.children).toHaveLength(0)
    expect(c.identity.slots.get(entry(0).key)!.proxy).toBeUndefined()
  } finally {
    c.clear()
  }
})

test('source and framing bounds follow a moved root above a frozen storey without making proxies', () => {
  const c = compiler()
  try {
    c.apply({ revision, upsert: [entry(0, 2), entry(1, 6)] })
    const storey = c.storeys.get('level_a')!
    storey.matrixAutoUpdate = false
    storey.matrix.makeTranslation(0, 12, 0)
    storey.updateWorldMatrix(true, false, true)
    c.root.position.set(10, 20, 30)
    // The parent may have consumed its dirty flag before a framing query.
    c.root.updateWorldMatrix(true, false)
    const sources: Box3[] = []
    c.forEachSource('element_table', (source) => sources.push(source.bounds.clone()))
    expect(sources.map((source) => source.min.toArray())).toEqual([
      [11.5, 31.5, 29.5],
      [15.5, 31.5, 29.5],
    ])
    c.root.position.x = 20
    const standIn = c.standIns.get('element_table')!
    const framed = worldBounds(standIn)
    expect(framed.min.toArray()).toEqual([21.5, 31.5, 29.5])
    expect(framed.max.toArray()).toEqual([26.5, 32.5, 30.5])
    expect(standIn.children).toHaveLength(0)
    expect([...c.identity.slots.values()].every((slot) => !slot.proxy)).toBe(true)
  } finally {
    c.clear()
  }
})

test('bounds of a group holding stand-ins (a building) materialise none of them', () => {
  const c = compiler()
  try {
    c.apply({ revision, upsert: [entry(0, 2), entry(1, 6)] })
    const standIn = c.standIns.get('element_table')!
    const building = new Group()
    const wing = new Mesh(new BoxGeometry(2, 2, 2))
    wing.position.set(-10, 0, 0)
    building.add(wing)
    building.add(standIn)
    const framed = worldBounds(building)
    expect(framed.min.x).toBeCloseTo(-11)
    expect(framed.max.x).toBeGreaterThan(6)
    expect(standIn.children).toHaveLength(0)
    expect([...c.identity.slots.values()].every((slot) => !slot.proxy)).toBe(true)
  } finally {
    c.clear()
  }
})

for (const interruption of ['load', 'pause', 'throw'] as const) {
  test(`async page upload stops at the first yield after ${interruption}`, async () => {
    const c = compiler()
    c.workers = { run: async () => ({}) }
    let running = true,
      yields = 0,
      now = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => (now += 10))
    try {
      const applied = await c.applyAsync(
        {
          revision,
          upsert: Array.from({ length: 8 }, (_, i) => ({ ...entry(i, i * 200), repeated: true })),
        },
        async () => {
          yields++
          if (interruption === 'load') {
            c.expectRevision({ epoch: 'new', sequence: 0 })
            c.clear()
          } else {
            running = false
            if (interruption === 'throw') throw new Error('upload failed')
          }
        },
        () => running,
      )
      expect(applied).toBe(false)
      expect(yields).toBe(1)
      expect(c.pages.size).toBe(0)
      expect(c.cells.size).toBe(0)
    } finally {
      clock.mockRestore()
      c.clear()
    }
  })
}

test('picking and hover outlines work immediately while deferred BVHs are still pending', async () => {
  const c = compiler()
  let requested = 0
  c.workers = {
    run: async () => {
      requested++
      return await new Promise(() => {})
    },
  }
  try {
    await c.applyAsync({ revision, upsert: [entry(0), entry(1)] })
    expect(requested).toBe(1)
    const proxy = c.outline(entry(0).address)[0]!
    expect(proxy.geometry.boundsTree).toBeUndefined()
    const hit = c.pick(new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1)))[0]!
    expect(hit.distance).toBeCloseTo(4.5)
    expect(hit.object).toBe(proxy)
    expect(hit.object.userData.subId).toBe(entry(0).address)
  } finally {
    c.clear()
  }
})

test('daylight glass scans flag compiled materials without materializing stand-ins', async () => {
  const { flagRoomGlass } = await import('../../lib/daylight/material-events')
  const c = compiler(),
    glass = material.clone()
  try {
    c.apply({
      revision,
      upsert: [{ ...entry(0), material: glass, part: { ...part, materialSlot: 'glass' } }],
    })
    const standIn = c.standIns.get('element_table')!
    flagRoomGlass(standIn)
    expect(glass.userData.isGlass).toBe(true)
    expect(standIn.children).toHaveLength(0)
    expect(c.identity.slots.get(entry(0).key)!.proxy).toBeUndefined()
  } finally {
    c.clear()
    glass.dispose()
  }
})

test('a daylight glass scan over 50k compiled parts fits in a frame', async () => {
  const { flagRoomGlass } = await import('../../lib/daylight/material-events')
  const c = compiler(),
    glass = material.clone()
  try {
    const upsert: CompilerPrimitive[] = []
    for (let i = 0; i < 50_000; i++) {
      const nodeId = `element_${i % 5000}`
      upsert.push({
        ...entry(i),
        key: `${nodeId}#row_${i}/body`,
        address: `${nodeId}#row_${i}/body`,
        nodeId,
        ...(i === 49_999 ? { material: glass, part: { ...part, materialSlot: 'glass' } } : {}),
        matrix: new Matrix4().makeTranslation((i % 200) * 2, 0, Math.floor(i / 200) * 2),
      })
    }
    c.apply({ revision, upsert })
    // The scan reruns on every registry change while a scene loads.
    const times: number[] = []
    for (let i = 0; i < 7; i++) {
      const started = performance.now()
      flagRoomGlass(c.root)
      times.push(performance.now() - started)
    }
    expect(glass.userData.isGlass).toBe(true)
    expect(times.sort((a, b) => a - b)[3]).toBeLessThan(budget(8))
  } finally {
    c.clear()
    glass.dispose()
  }
})

test('budgeted page uploads let other task work run before publication', async () => {
  const { postTask } = await import('@pascal-app/core/yield-task')
  const c = compiler()
  c.workers = { run: async () => ({}) }
  let now = 0,
    taskRan = false
  const clock = spyOn(performance, 'now').mockImplementation(() => (now += 10))
  try {
    postTask(() => {
      taskRan = true
    })
    await c.applyAsync({ revision, upsert: [entry(0), entry(1, 200)] })
    expect(taskRan).toBe(true)
    expect(c.pages.size).toBe(2)
  } finally {
    clock.mockRestore()
    c.clear()
  }
})

test('pages published while the worker pool starts still receive picking BVHs', async () => {
  const c = compiler()
  let ready = false
  const jobs: string[] = []
  c.workers = {
    available: true,
    get ready() {
      return ready
    },
    run: async (input) => {
      jobs.push(input.kind)
      return buildPageWorkerResult(input)
    },
  }
  await c.applyAsync({ revision, upsert: [entry(0), entry(1)] })
  ready = true
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(jobs).toContain('bvh')
  const shape = (c as unknown as { shapes: Map<string, { bvh: boolean }> }).shapes.get('box')
  expect(shape?.bvh).toBe(true)
  c.clear()
})

test('a pick materializes only what the ray reaches, never every stand-in', () => {
  const c = compiler()
  const other = {
    ...entry(1, 20),
    key: 'element_far#row/body',
    address: 'element_far#row/body',
    nodeId: 'element_far',
  }
  c.apply({ revision, upsert: [entry(0), other] })
  const hit = c.pick(new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1)))[0]
  expect(hit?.object.userData.subId).toBe(entry(0).address)
  // The stand-in the ray never reached keeps no proxies.
  expect(c.standIns.get('element_far')!.children).toHaveLength(0)
  c.clear()
})

for (const moved of ['root', 'ancestor', 'storey'] as const) {
  test(`picking follows a moved ${moved} with frozen local frames and leaves unhit stand-ins lazy`, () => {
    const c = compiler()
    const ancestor = new Group()
    ancestor.add(c.root)
    const far = {
      ...entry(1, 100),
      key: 'element_far#body',
      address: 'element_far#body',
      nodeId: 'element_far',
    }
    try {
      c.apply({ revision, upsert: [entry(0), far] })
      const storey = c.storeys.get('level_a')!
      storey.matrixAutoUpdate = false
      storey.matrix.makeTranslation(0, 3, 0)
      storey.matrixWorldNeedsUpdate = true
      c.syncFrames(['level_a'])
      c.root.matrixAutoUpdate = false
      const ray = (x: number, y: number) =>
        new Raycaster(new Vector3(x, y, 5), new Vector3(0, 0, -1))
      expect(c.pick(ray(0, 3))[0]?.object.userData.subId).toBe(entry(0).address)
      if (moved === 'ancestor') ancestor.position.x = 10
      else {
        const frame = moved === 'root' ? c.root : storey
        frame.matrix.elements[12] = 10
        frame.matrixWorldNeedsUpdate = true
        if (moved === 'storey') c.syncFrames(['level_a'])
      }
      const hit = c.pick(ray(10, 3))[0]!
      expect(hit?.object.userData.subId).toBe(entry(0).address)
      expect(hit.distance).toBeCloseTo(4.5)
      expect(c.pick(ray(0, 3))).toHaveLength(0)
      const standIn = c.standIns.get('element_table')!
      expect(new Vector3().setFromMatrixPosition(standIn.matrixWorld).toArray()).toEqual([10, 3, 0])
      expect(hit.object.matrix.elements).toEqual(new Matrix4().elements)
      // A later renderer update must preserve the picked proxy's world pose.
      standIn.updateWorldMatrix(false, true, true)
      expect(new Vector3().setFromMatrixPosition(hit.object.matrixWorld).toArray()).toEqual([
        10, 3, 0,
      ])
      expect(c.standIns.get('element_far')!.children).toHaveLength(0)
    } finally {
      c.clear()
    }
  })
}

function deferredBvhs(c: RenderCompiler) {
  const jobs: Array<{
    input: PageWorkerRequest
    resolve: (output: PageWorkerOutput) => void
    reject: (error: Error) => void
  }> = []
  c.workers = {
    ready: false,
    run: (input) =>
      new Promise<PageWorkerOutput>((resolve, reject) => jobs.push({ input, resolve, reject })),
  }
  return jobs
}

function staleBvh(): Error {
  const error = new Error('document changed')
  error.name = 'StaleWorkerResultError'
  return error
}

for (const unavailable of ['initially', 'after merge'] as const) {
  test(`unavailable workers ${unavailable} leave published geometry pickable without queuing BVHs`, async () => {
    const c = compiler()
    let available = unavailable !== 'initially'
    const jobs: string[] = []
    c.workers = {
      get available() {
        return available
      },
      run: async (input) => {
        jobs.push(input.kind)
        available = false
        return buildPageWorkerResult(input)
      },
    }
    try {
      expect(await c.applyAsync({ revision, upsert: [entry(0)] })).toBe(true)
      expect(jobs).toEqual(unavailable === 'initially' ? [] : ['merge'])
      expect(c.outline(entry(0).address)[0]!.geometry.boundsTree).toBeUndefined()
      expect(
        c.pick(new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1)))[0]?.distance,
      ).toBeCloseTo(4.5)
    } finally {
      c.clear()
    }
  })
}

test('a stale deferred BVH retries against its live shape and lands before picking', async () => {
  const c = compiler()
  const jobs = deferredBvhs(c)
  try {
    await c.applyAsync({ revision, upsert: [entry(0)] })
    c.expectRevision({ ...revision, sequence: 2 })
    jobs[0]!.reject(staleBvh())
    await Promise.resolve()
    expect(jobs).toHaveLength(2)
    jobs[1]!.resolve(buildPageWorkerResult(jobs[1]!.input))
    await Promise.resolve()
    expect(c.outline(entry(0).address)[0]!.geometry.boundsTree).toBeDefined()
    expect(
      c.pick(new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1)))[0]?.distance,
    ).toBeCloseTo(4.5)
  } finally {
    c.clear()
  }
})

for (const completion of ['success', 'stale', 'retried success'] as const) {
  test(`a collected shape's deferred BVH ${completion} cannot touch a replacement with the same hash`, async () => {
    const c = compiler()
    const jobs = deferredBvhs(c)
    try {
      await c.applyAsync({ revision, upsert: [entry(0)] })
      const collectedGeometry = c.outline(entry(0).address)[0]!.geometry
      if (completion === 'retried success') {
        jobs[0]!.reject(staleBvh())
        await Promise.resolve()
        expect(jobs).toHaveLength(2)
      }
      c.apply({ revision, upsert: [], remove: [entry(0).key] })
      const replacement: PlainMeshPart = {
        ...part,
        positions: part.positions.map((value) => value * 2),
        indices: new Uint16Array([...part.indices!.slice(18), ...part.indices!.slice(0, 18)]),
        bounds: [-1, -1, -1, 1, 1, 1],
      }
      c.apply({ revision, upsert: [{ ...entry(0), part: replacement }] })
      const job = jobs.at(-1)!
      if (completion === 'stale') job.reject(staleBvh())
      else job.resolve(buildPageWorkerResult(job.input))
      await Promise.resolve()
      expect(jobs).toHaveLength(completion === 'retried success' ? 2 : 1)
      expect(collectedGeometry.boundsTree).toBeUndefined()
      const geometry = c.outline(entry(0).address)[0]!.geometry
      expect(geometry.boundsTree).toBeUndefined()
      expect([...geometry.index!.array]).toEqual([...replacement.indices!])
      expect(
        c.pick(new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1)))[0]?.distance,
      ).toBeCloseTo(4)
    } finally {
      c.clear()
    }
  })
}

test.each(['batched', 'merged', 'separate'])(
  'a tint on a compiled %s slot keeps cached shadow maps; a shadow-changing override redraws them',
  (mode) => {
    const c = compiler()
    const scene = new Scene()
    const sun = new DirectionalLight(0xffffff, 1)
    sun.castShadow = true
    sun.shadow.autoUpdate = false
    scene.add(sun, sun.target, c.root)
    const frame = () =>
      renderWithSceneMatrices(scene, () => {
        const drew = sun.shadow.needsUpdate
        sun.shadow.needsUpdate = false
        return drew
      })
    const tint = material.clone()
    tint.color.set(0xff0000)
    const twoSided = material.clone()
    twoSided.side = DoubleSide
    try {
      c.apply({
        revision,
        upsert: [
          { ...entry(0), animated: mode === 'separate' },
          { ...entry(1), geometryHash: mode === 'merged' ? 'unique' : 'box' },
        ],
      })
      for (let i = 0; i <= SHADOW_SETTLE_FRAMES; i++) frame()
      c.setOverride(entry(0).address, tint)
      expect(frame()).toBe(false)
      c.setOverride(entry(0).address, null)
      expect(frame()).toBe(false)
      c.setOverride(entry(0).address, twoSided)
      expect(frame()).toBe(true)
    } finally {
      c.clear()
      tint.dispose()
      twoSided.dispose()
    }
  },
)

test('a paint that moves a part to another page keeps cached shadow maps when its shadow is unchanged', () => {
  const c = compiler()
  const scene = new Scene()
  const layers = new LayerPassIndex(scene, [1])
  const sun = new DirectionalLight(0xffffff, 1)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  scene.add(sun, sun.target, c.root)
  const frame = () =>
    renderWithSceneMatrices(scene, () => {
      const drew = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return drew
    })
  const red = material.clone()
  red.color.set(0xff0000)
  const glass = material.clone()
  glass.transparent = true
  glass.opacity = 0.2
  try {
    c.apply({ revision, upsert: [entry(0), entry(1), entry(2)] })
    expect(c.takeShadowChange()).toBe(true)
    for (let i = 0; i <= SHADOW_SETTLE_FRAMES; i++) frame()
    // Painted red: a new page for the part, the same shadow.
    c.apply({ revision, upsert: [{ ...entry(1), material: red }] })
    expect(c.takeShadowChange()).toBe(false)
    expect(frame()).toBe(false)
    // Painted glass, it stops casting; moved, it casts elsewhere.
    c.apply({ revision, upsert: [{ ...entry(1), material: glass }] })
    expect(c.takeShadowChange()).toBe(true)
    c.apply({ revision, upsert: [{ ...entry(2), matrix: new Matrix4().makeTranslation(9, 0, 0) }] })
    expect(c.takeShadowChange()).toBe(true)
    // Hiding a node changes the maps too, reported through the hook.
    let reported = 0
    c.onShadowsChanged = () => reported++
    c.setVisibility('node', 'element_table', { visible: false })
    expect(reported).toBeGreaterThan(0)
  } finally {
    layers.dispose()
    c.clear()
    red.dispose()
    glass.dispose()
  }
})

for (const mode of ['merged', 'instanced', 'batched', 'separate'] as const) {
  test(`${mode} overrides, reverts and preview poses explicitly invalidate cached shadows`, () => {
    const c = compiler()
    const kind = mode === 'batched' ? { nodeType: 'door', repeated: true } : {}
    const first = { ...entry(0), ...kind, animated: mode === 'separate' }
    const second = { ...entry(1), ...kind, geometryHash: mode === 'merged' ? 'unique' : 'box' }
    c.apply({ revision, upsert: [first, second] })
    const changes = spyOn(c, 'onShadowsChanged')
    const tint = material.clone()
    const glass = material.clone()
    glass.transparent = true
    glass.opacity = 0.2
    const sided = material.clone()
    sided.side = DoubleSide
    const cutout = material.clone()
    cutout.alphaTest = 0.5
    try {
      for (const override of [tint, null]) {
        changes.mockClear()
        c.setOverride(first.address, override)
        expect(changes).not.toHaveBeenCalled()
      }
      for (const override of [glass, sided, cutout, null]) {
        changes.mockClear()
        c.setOverride(first.address, override)
        expect(changes).toHaveBeenCalled()
      }
      for (const pose of [new Matrix4().makeTranslation(4, 0, 0), null]) {
        changes.mockClear()
        c.preview(first.key, pose)
        expect(changes).toHaveBeenCalledTimes(1)
      }
      changes.mockClear()
      c.preview(first.key, null)
      expect(changes).not.toHaveBeenCalled()
    } finally {
      changes.mockRestore()
      c.clear()
      for (const m of [tint, glass, sided, cutout]) m.dispose()
    }
  })
}

for (const [property, value] of [
  ['transparent', true],
  ['opacity', 0.8],
  ['alphaTest', 0.3],
  ['alphaHash', true],
  ['alphaMap', {}],
  ['displacementMap', {}],
  ['displacementScale', 2],
  ['displacementBias', 0.1],
  ['clippingPlanes', [{}]],
  ['visible', false],
  ['opacityNode', {}],
  ['alphaTestNode', {}],
  ['colorNode', {}],
  ['maskNode', {}],
  ['depthNode', {}],
  ['positionNode', {}],
  ['castShadowNode', {}],
  ['maskShadowNode', {}],
  ['castShadowPositionNode', {}],
  ['shadowSide', DoubleSide],
  ['userData', { pendingTextures: 1 }],
] as const) {
  test(`publication and override cannot prove shadow neutrality with ${property}`, () => {
    const c = compiler()
    const unsafe = material.clone()
    Object.assign(unsafe, { [property]: value })
    const base = entry(0)
    c.apply({ revision, upsert: [base] })
    c.takeShadowChange()
    const changes = spyOn(c, 'onShadowsChanged')
    try {
      c.setOverride(base.address, unsafe)
      expect(changes).toHaveBeenCalled()
      changes.mockClear()
      c.setOverride(base.address, null)
      expect(changes).toHaveBeenCalled()
      c.apply({ revision, upsert: [{ ...base, material: unsafe }] })
      expect(c.takeShadowChange()).toBe(true)
      // Stable side/visibility alone are safe; complex depth inputs remain conservative.
      c.apply({ revision, upsert: [{ ...base, material: unsafe }] })
      expect(c.takeShadowChange()).toBe(property !== 'visible' && property !== 'shadowSide')
      c.apply({ revision, upsert: [base] })
      expect(c.takeShadowChange()).toBe(true)
    } finally {
      changes.mockRestore()
      c.clear()
      unsafe.dispose()
    }
  })
}

test('separate compiled pages invalidate shadows when their local matrix moves', () => {
  const c = compiler()
  const scene = new Scene()
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  scene.add(sun, sun.target, c.root)
  const frame = () =>
    renderWithSceneMatrices(scene, () => {
      const drew = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return drew
    })
  try {
    c.apply({ revision, upsert: [{ ...entry(0), animated: true }] })
    for (let i = 0; i <= SHADOW_SETTLE_FRAMES; i++) frame()
    const page = [...c.pages.values()][0]!.mesh
    page.matrix.makeTranslation(2, 0, 0)
    expect(frame()).toBe(true)
    expect(frame()).toBe(false)
    page.parent!.position.x++
    expect(frame()).toBe(true)
    // A paint can replace every page in the same frame that its storey moves.
    const painted = material.clone()
    painted.color.set('red')
    c.takeShadowChange()
    c.apply({ revision, upsert: [{ ...entry(0), animated: true, material: painted }] })
    expect(c.takeShadowChange()).toBe(false)
    c.storeys.get('level_a')!.position.y++
    expect(frame()).toBe(true)
    painted.dispose()
  } finally {
    c.clear()
  }
})

test('in-place side and visibility edits compare against the last drawn material state', () => {
  const c = compiler()
  const mutable = material.clone()
  const e = { ...entry(0), material: mutable }
  try {
    c.apply({ revision, upsert: [e] })
    c.takeShadowChange()
    mutable.side = DoubleSide
    c.apply({ revision, upsert: [e] })
    expect(c.takeShadowChange()).toBe(true)
    const changes = spyOn(c, 'onShadowsChanged')
    mutable.visible = false
    c.setOverride(e.address, mutable)
    expect(changes).toHaveBeenCalled()
    changes.mockRestore()
  } finally {
    c.clear()
    mutable.dispose()
  }
})

test('solo slices retain hidden storey visibility and picking after stacked pruning', () => {
  const c = compiler()
  const lower = { ...entry(0), key: 'element_table#slice:level_a', storeyId: 'level_a' }
  const upper = {
    ...entry(0),
    key: 'element_table#slice:level_b',
    storeyId: 'level_b',
    matrix: new Matrix4().makeTranslation(0, 3, 0),
  }
  const ray = new Raycaster(new Vector3(0, 3, 5), new Vector3(0, 0, -1))
  c.apply({ revision, upsert: [lower, upper] })
  c.setVisibility('storey', 'level_b', { visible: false })
  expect(c.pick(ray)).toHaveLength(0)
  c.apply({ revision, remove: [lower.key, upper.key], upsert: [entry(0)] })
  expect(c.storeys.has('level_b')).toBe(false)
  c.apply({ revision, remove: [entry(0).key], upsert: [lower, upper] })
  c.setVisibility('storey', 'level_b', { visible: false })
  expect(c.storeys.get('level_b')!.visible).toBe(false)
  expect(c.pick(ray)).toHaveLength(0)
  c.setVisibility('storey', 'level_b', { visible: true })
  expect(c.pick(ray).length).toBeGreaterThan(0)
  c.clear()
})

test('resting leaves, sashes and glass share draws, depth sort in both passes and promote only the moving part', () => {
  const c = compiler()
  const blend = new MeshStandardMaterial({ transparent: true, opacity: 0.45 })
  const transmission = Object.assign(new MeshStandardMaterial(), { transmission: 0.8 })
  const entries = Array.from({ length: 96 }, (_, i) => ({
    ...entry(i, i),
    nodeType: 'door',
    nodeId: `opening_${Math.floor(i / 4)}`,
    material: [material, material, blend, transmission][i % 4]!,
    part: { ...part, partId: ['leaf', 'sash', 'pane', 'glass'][i % 4]!, mutable: i % 4 < 2 },
  }))
  const draws = () => {
    let count = 0
    c.root.traverseVisible((obj) => {
      if (obj instanceof Mesh) count++
    })
    return count
  }
  try {
    c.apply({ revision, upsert: entries })
    expect(c.pages.size).toBe(3)
    expect(draws()).toBe(3)
    for (const glass of [blend, transmission]) {
      const page = [...c.pages.values()].find((page) => page.mesh.material === glass)!
      expect(page.mesh).toBeInstanceOf(BatchedMesh)
      const mesh = page.mesh as BatchedMesh
      c.root.updateMatrixWorld(true)
      const camera = new OrthographicCamera(-2, 2, 2, -2, 0.1, 200)
      const drawOrder = (eye: number) => {
        camera.position.set(eye, 0, 0)
        camera.lookAt(48, 0, 0)
        camera.updateMatrixWorld(true)
        mesh.onBeforeRender({} as never, {} as never, camera, mesh.geometry, glass, null as never)
        const draws = mesh as unknown as {
          _multiDrawCount: number
          _indirectTexture: { image: { data: Uint32Array } }
        }
        return [...draws._indirectTexture.image.data.slice(0, draws._multiDrawCount)]
      }
      const ids = Array.from({ length: 24 }, (_, index) => index)
      expect(drawOrder(110)).toEqual(ids)
      expect(drawOrder(-10)).toEqual(ids.reverse())
    }
    expect(c.stats.sortedParts).toBe(96)
    const ray = (x: number) =>
      c.pick(new Raycaster(new Vector3(x, 0, 5), new Vector3(0, 0, -1)))[0]?.object.userData.partId
    expect(ray(2)).toBe('pane')
    expect(ray(3)).toBe('glass')
    c.preview(entries[0]!.key, new Matrix4().makeTranslation(100, 0, 0))
    expect(draws()).toBe(4)
    expect(ray(100)).toBe('leaf')
    expect(ray(0)).toBeUndefined()
    expect(ray(1)).toBe('sash')
    c.preview(entries[0]!.key, null)
    expect(draws()).toBe(3)
    expect(ray(0)).toBe('leaf')
  } finally {
    c.clear()
    blend.dispose()
    transmission.dispose()
  }
})

test('camera, idle and edit walks exclude semantic frames and reuse unchanged storey bounds', () => {
  const c = compiler()
  const entries = Array.from({ length: 2048 }, (_, i) => ({
    ...entry(i, i % 32),
    nodeId: `column_${i}`,
    storeyId: `level_${Math.floor(i / 256)}`,
  }))
  c.apply({ revision, upsert: entries })
  try {
    const target = new Box3()
    const camera = new OrthographicCamera(-5, 5, 5, -5, 0.01, 500)
    const walk = spyOn(c.standIns.get('column_1000')!, 'updateWorldMatrix')
    const frame = () => {
      c.root.updateMatrixWorld(true)
      c.renderCulled(camera, [], () => c.expandWorldBounds(target.makeEmpty()))
    }
    frame()
    expect(c.stats.boundsPages).toBe(8)
    camera.position.set(1, 0, 5)
    frame()
    frame()
    expect(c.stats.boundsPages).toBe(8)
    c.setVisibility('storey', 'level_0', { visible: false, mask: 4 })
    c.setVisibility('storey', 'level_0', { visible: false, mask: 4 })
    expect(c.stats.visibilityPages).toBe(1)
    c.apply({
      revision,
      upsert: [{ ...entries[1]!, matrix: new Matrix4().makeTranslation(42, 0, 0) }],
    })
    frame()
    expect(c.stats.boundsPages).toBe(9)
    // A part that only moves keeps its page.
    expect(c.stats.rebuiltPages).toBe(0)
    expect(walk).not.toHaveBeenCalled()
    expect(c.root.children.length).toBe(8)
    expect(
      [...c.standIns.values()].every((frame) => frame.parent === null && !frame.children.length),
    ).toBe(true)
    walk.mockRestore()
  } finally {
    c.clear()
  }
})

test('actual hinge and casement groups promote their moving meshes and return to the same resting pages', () => {
  const input = { deps: {}, depsVersion: '0', detail: 'high' } as const
  const door = buildPlainDoorGeometry({ ...input, node: DoorNode.parse({ id: 'door_open' }) })
  const window = buildPlainWindowGeometry({
    ...input,
    node: WindowNode.parse({ id: 'window_open', windowType: 'casement' }),
  })
  for (const result of [door, window]) {
    const c = compiler()
    try {
      const active = result.groups!.find((group) => group.parentId === 'root')!
      const upsert = Array.from({ length: 32 }, (_, i) =>
        result.parts.map((part, j) => {
          const key = `opening_${i}/${j}`
          const frame = new Matrix4().makeTranslation(i * 3 + 1, 0, 1)
          const matrix = frame.clone()
          if (part.localMatrix) matrix.multiply(new Matrix4().fromArray(part.localMatrix))
          const slot = result.materialSlots.find((slot) => slot.slotId === part.materialSlot)!
          return {
            nodeType: 'door',
            nodeId: `opening_${i}`,
            key,
            address: key,
            storeyId: 'level_openings',
            part,
            geometryHash: part.bufferHash!,
            frame,
            matrix,
            material: materialForGeometrySlot(slot, part.side),
          }
        }),
      ).flat()
      c.apply({ revision, upsert })
      const pages = [...c.pages.values()].map((page) => page.mesh)
      expect(pages.length).toBeLessThanOrEqual(result.parts.length)
      const moving = upsert.filter(
        (entry) => entry.nodeId === 'opening_0' && entry.part.parentId === active.id,
      )
      const stationary = upsert.find(
        (entry) => entry.nodeId === 'opening_0' && entry.part.parentId === 'root',
      )!
      const x = (key: string) => c.outline(key)[0]!.matrixWorld.elements[12]!
      const before = x(moving[0]!.key)
      const root = c.standIns.get('opening_0')!
      const original = root.matrix.clone()
      const draws = () =>
        [...c.cells.values()].reduce((total, cell) => total + cell.group.children.length, 0)
      const resting = draws()
      c.previewGroup('opening_0', active.id, new Matrix4().makeTranslation(0.5, 0, 0))
      expect(draws()).toBe(resting + moving.length)
      expect(x(moving[0]!.key)).toBeCloseTo(before + 0.5)
      expect(x(stationary.key)).toBeCloseTo(stationary.matrix.elements[12]!)
      expect(root.matrix.equals(original)).toBe(true)
      expect(c.stats.matrixWrites).toBe(moving.length)
      c.previewGroup('opening_0', active.id, null)
      expect(draws()).toBe(resting)
      expect(x(moving[0]!.key)).toBeCloseTo(before)
      expect([...c.pages.values()].every((page, i) => page.mesh === pages[i])).toBe(true)
    } finally {
      c.clear()
    }
  }
})

test('registered raycasts use live poses, masks and suppression without populating a frame', () => {
  const c = compiler()
  const first = entry(0)
  c.apply({ revision, upsert: [first, { ...entry(1, 0), part: { ...part, pickable: false } }] })
  const frame = c.standIns.get(first.nodeId)!
  const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
  try {
    const hits = () => ray.intersectObject(frame, true)
    expect(hits()[0]?.object.userData.subId).toBe(first.address)
    expect(hits().every((hit) => hit.object.userData.subId === first.address)).toBe(true)
    const release = c.suppressPicking(first.nodeId)
    expect(hits()).toHaveLength(0)
    release()
    c.preview(first.key, new Matrix4().makeTranslation(0, 0, 1))
    expect(hits()[0]?.distance).toBeCloseTo(3.5)
    c.setVisibility('storey', first.storeyId, { visible: false })
    expect(hits()).toHaveLength(0)
    c.setVisibility('storey', first.storeyId, { visible: true, mask: 0 })
    expect(hits()).toHaveLength(0)
    c.setVisibility('storey', first.storeyId, { mask: 1 })
    expect(frame.children).toHaveLength(0)
    const count = hits().length
    frame.materialize()
    ray.layers.enableAll()
    expect(hits()).toHaveLength(count)
  } finally {
    c.clear()
  }
})

test('cancel restores both page bounds and the batched draw sphere', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1)] })
  const mesh = [...c.pages.values()][0]!.mesh as BatchedMesh
  const sphere = mesh.boundingSphere!.clone()
  try {
    c.preview(entry(1).key, new Matrix4().makeTranslation(1000, 0, 0))
    expect(mesh.boundingSphere!.radius).toBeGreaterThan(400)
    c.preview(entry(1).key, null)
    expect(mesh.boundingSphere!.equals(sphere)).toBe(true)
  } finally {
    c.clear()
  }
})

test('paint on one placement visits only its own parts and unwinds failed previews', () => {
  const c = compiler()
  const first = entry(0)
  const second = entry(1)
  const paint = material.clone()
  c.apply({ revision, upsert: [first, second] })
  try {
    const seen: string[] = []
    const end = c.previewMaterials(first.address, (_, address) => {
      seen.push(address)
      return paint
    })
    expect(seen).toEqual([first.address])
    const materials = () => {
      const result: unknown[] = []
      c.forEachSource(first.nodeId, (source) => result.push(source.material))
      return result
    }
    expect(materials()).toEqual([paint, material])
    end?.commit()
    expect(materials()).toEqual([material, material])
    expect(() =>
      c.previewMaterials(first.nodeId, (_, address) => {
        if (address === second.address) throw new Error('No finish')
        return paint
      }),
    ).toThrow('No finish')
    expect(materials()).toEqual([material, material])
    expect([...c.identity.slots.values()].some((slot) => slot.proxy)).toBe(false)
  } finally {
    c.clear()
    paint.dispose()
  }
})

test('repacking one shared page updates GPU slots without touching peer frames or proxies', () => {
  const c = compiler()
  const entries = Array.from({ length: 100 }, (_, i) => ({
    ...entry(i, i / 2),
    nodeId: `element_${i}`,
  }))
  c.apply({ revision, upsert: entries })
  const peer = entries[99]!
  const outline = c.outline(peer.nodeId)[0]!
  const update = spyOn(c.standIns.get(peer.nodeId)!, 'updateWorldMatrix')
  const notices: string[] = []
  const stop = entries.map(({ nodeId }) => c.onFrameChange(nodeId, () => notices.push(nodeId)))
  try {
    expect(c.pages.size).toBe(1)
    c.apply({
      revision,
      remove: [entries[0]!.key],
      upsert: [{ ...entries[1]!, matrix: new Matrix4().makeTranslation(4, 0, 0) }],
    })
    expect(notices).toEqual([entries[1]!.nodeId])
    expect(update).not.toHaveBeenCalled()
    const slot = c.identity.slots.get(peer.key)!
    expect(slot.instanceId).toBe(98)
    expect(c.identity.fromGpu(slot.pageId, 98)?.proxy).toBe(outline)
    expect(c.identity.fromGpu(slot.pageId, 99)).toBeUndefined()
    expect(outline.visible).toBe(true)
  } finally {
    update.mockRestore()
    for (const release of stop) release()
    c.clear()
  }
})

test('the end of a scene is told once its pages are gone', () => {
  const root = new Group()
  let left = -1
  const compiler = new RenderCompiler(root, () => {
    left = root.children.length
  })
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  compiler.apply({ revision, upsert: [entry(0)] })
  expect(root.children.length).toBeGreaterThan(0)
  expect(left).toBe(-1)
  compiler.clear()
  expect(left).toBe(0)
})

test('assembly lifts follow compiled picks, late publication, edits and restore without a rebuild', () => {
  const c = compiler()
  const ray = new Raycaster(new Vector3(0, 5, 5), new Vector3(0, 0, -1))
  c.setPresentationLifts(new Map([['element_table', 5]]))
  c.apply({ revision, upsert: [entry(0), entry(1)] })
  const page = [...c.pages.values()][0]!.mesh
  expect(c.pick(ray)[0]?.object.userData.subId).toBe(entry(0).address)
  c.preview(entry(0).key, new Matrix4().makeTranslation(0, 2, 0))
  expect(c.pick(ray)).toHaveLength(0)
  ray.ray.origin.y = 7
  expect(c.pick(ray)[0]?.object.userData.subId).toBe(entry(0).address)
  c.setPresentationLifts()
  ray.ray.origin.y = 2
  expect(c.pick(ray)[0]?.object.userData.subId).toBe(entry(0).address)
  c.preview(entry(0).key, null)
  ray.ray.origin.y = 0
  expect(c.pick(ray)[0]?.object.userData.subId).toBe(entry(0).address)
  expect([...c.pages.values()][0]!.mesh).toBe(page)
  c.clear()
})

test('isolation and X-ray leave compiled geometry lazy and preserve paint through repeated draws', async () => {
  const { applyIsolation, clearIsolation, refreshIsolation, isInspectionContext } = await import(
    '../../lib/isolation'
  )
  const c = compiler()
  const scene = new Scene()
  const paint = new MeshStandardMaterial()
  try {
    c.apply({ revision, upsert: [entry(0), entry(1)] })
    scene.add(c.root)
    const frame = c.standIns.get('element_table')!
    c.setOverride('element_table', paint)
    applyIsolation(['wall_other'], true, ['element_table'])
    refreshIsolation(scene)()
    expect(frame.children).toHaveLength(0)
    const slot = c.identity.slots.get(entry(0).key)!
    const proxy = c.proxy(slot)
    expect(isInspectionContext(proxy)).toBe(true)
    const setter = spyOn(c as any, 'setSlotOverride')
    for (let i = 0; i < 5; i++) refreshIsolation(scene)()
    expect(setter).not.toHaveBeenCalled()
    setter.mockRestore()
    const shown: unknown[] = []
    c.root.traverse((o) => {
      if (o instanceof Mesh && o.visible && o.userData.compilerPage) shown.push(o.material)
    })
    expect(shown.some((m) => m instanceof Object && 'opacity' in m && m.opacity === 0.115)).toBe(
      true,
    )
    clearIsolation()
    expect(isInspectionContext(proxy)).toBe(false)
    expect(proxy.material).toBe(paint)
  } finally {
    clearIsolation()
    c.clear()
    paint.dispose()
  }
})

test('the scene raycaster reaches the compiled selection under exact layer isolation', async () => {
  const { applyIsolation, clearIsolation, refreshIsolation } = await import('../../lib/isolation')
  const c = compiler(),
    scene = new Scene()
  try {
    c.apply({ revision, upsert: [entry(0), { ...entry(1), nodeId: 'element_other' }] })
    scene.add(c.root)
    const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
    expect(ray.intersectObject(scene)[0]?.object.userData.nodeId).toBe('element_table')
    applyIsolation(['element_table'], true)
    refreshIsolation(scene)()
    expect(ray.intersectObject(scene)[0]?.object.userData.nodeId).toBe('element_table')
    applyIsolation(['element_other'], true)
    refreshIsolation(scene)()
    expect(ray.intersectObject(scene)).toHaveLength(0)
  } finally {
    clearIsolation()
    c.clear()
  }
})

for (const mode of ['merged', 'instanced', 'batched', 'separate'] as const) {
  test(`${mode} isolation drops hidden draw objects and restores geometry and paint`, () => {
    const c = compiler()
    // Only walls and openings draw from a batch.
    const kind = mode === 'batched' ? { nodeType: 'door', repeated: true } : {}
    const first = { ...entry(0), ...kind, animated: mode === 'separate' }
    const second = {
      ...entry(1),
      ...kind,
      nodeId: 'element_peer',
      geometryHash: mode === 'merged' ? 'other' : 'box',
    }
    const paint = material.clone()
    try {
      c.apply({ revision, upsert: [first, second] })
      const page = c.pages.get(c.identity.slots.get(first.key)!.pageId)!
      const original = page.mesh.geometry.index?.array.slice()
      const extra = () => page.cell.group.children.filter((o) => o.userData.compilerPage && !o.name)
      expect(!!page.ranges).toBe(mode === 'merged')
      expect(page.mesh instanceof BatchedMesh).toBe(mode === 'batched')
      expect(page.mesh instanceof InstancedMesh).toBe(mode === 'instanced')
      c.setVisibility('node', first.nodeId, { mask: 0 })
      expect(extra()).toHaveLength(0)
      expect(page.mesh.visible).toBe(mode !== 'separate')
      c.setVisibility('node', second.nodeId, { visible: false })
      expect(page.mesh.visible).toBe(false)
      c.setOverride(first.key, paint)
      expect(extra()).toHaveLength(0)
      c.setVisibility('node', first.nodeId, { mask: 1 })
      expect(extra()).toHaveLength(1)
      expect((extra()[0] as Mesh).material).toBe(paint)
      c.setVisibility('node', first.nodeId, { mask: 0 })
      expect(extra()).toHaveLength(0)
      c.setOverride(first.key, null)
      c.setVisibility('node', second.nodeId, { visible: true })
      c.setVisibility('node', first.nodeId, { mask: 1 })
      expect(page.mesh.visible).toBe(true)
      expect(page.mesh.geometry.index?.array).toEqual(original)
      expect(extra()).toHaveLength(0)
    } finally {
      c.clear()
      paint.dispose()
    }
  })
}

test('the box kept of a storey follows pages that land in the background', async () => {
  const c = compiler()
  c.workers = { run: async () => ({}) }
  const at = (x: number, index: number, storeyId = 'level_a') => ({
    ...entry(index, x),
    nodeId: `column_${index}`,
    storeyId,
    repeated: true,
  })
  const spans = () =>
    ['level_a', 'level_b'].map((id) => {
      const box = new Box3()
      c.expandStoreyBounds(id, box)
      return box.isEmpty() ? null : [box.min.x, box.max.x]
    })
  // The box is asked for at each step of an upload too, so that a half landed one would be kept.
  const land = async (patch: Partial<Parameters<typeof c.applyAsync>[0]>, on = revision) => {
    const before = spans()
    const started = performance.now()
    const clock = spyOn(performance, 'now').mockImplementation(() => started + 10 * ticks++)
    let ticks = 0
    try {
      expect(
        await c.applyAsync({ revision: on, upsert: [], ...patch }, async () => {
          expect(spans()).toEqual(before)
        }),
      ).toBe(true)
    } finally {
      clock.mockRestore()
    }
    return spans()
  }
  try {
    const parts = [at(0, 0), at(200, 1), at(400, 2)]
    expect(await land({ upsert: parts })).toEqual([[-0.5, 400.5], null])
    // Prepared before more of the scene was read, and landed after.
    c.expectRevision({ ...revision, sequence: 2 }, true)
    expect(await land({ upsert: [at(600, 3)] })).toEqual([[-0.5, 600.5], null])
    c.preview(parts[0]!.key, new Matrix4().makeTranslation(-50, 0, 0))
    expect(spans()).toEqual([[-50.5, 600.5], null])
    // The part on its way to another place still stands where the hand holds it.
    expect(await land({ upsert: [at(-20, 0)] })).toEqual([[-50.5, 600.5], null])
    c.preview(parts[0]!.key, null)
    expect(spans()).toEqual([[-20.5, 600.5], null])
    // To another storey, and gone.
    expect(await land({ upsert: [at(600, 3, 'level_b')] })).toEqual([
      [-20.5, 400.5],
      [599.5, 600.5],
    ])
    expect(await land({ upsert: [], remove: [parts[2]!.key] })).toEqual([
      [-20.5, 200.5],
      [599.5, 600.5],
    ])
  } finally {
    c.clear()
  }
})

test('what is split from a merged page to be dragged needs no shader program of its own', () => {
  const canvas = { width: 64, height: 64, style: {}, addEventListener() {} }
  const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement })
  renderer.hasFeature = () => false
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536
  const nodes = new NodeManager(renderer, renderer.backend)
  Object.assign(renderer, { _bindings: undefined, _nodes: nodes })
  const [scene, camera, lights] = [new Scene(), new PerspectiveCamera(), new LightsNode()]
  // three keeps one program per shader text.
  const programsOf = (mesh: Mesh) => {
    const drawn = new RenderObject(
      nodes,
      { deleteNodeAttributes() {}, deleteVertexState() {} } as never,
      renderer,
      mesh,
      mesh.material as Material,
      scene,
      camera,
      lights,
      { stateKey: 0 } as never,
      null,
    )
    drawn.onDispose = () => {}
    const state = nodes.getForRender(drawn) as { vertexShader: string; fragmentShader: string }
    return [state.vertexShader, state.fragmentShader]
  }

  const c = compiler()
  const material = new MeshStandardNodeMaterial()
  try {
    const part = { ...entry(0, 0), material }
    c.apply({ revision, upsert: [part] })
    const page = c.pages.get(c.identity.slots.get(part.key)!.pageId)!
    expect(!!page.ranges).toBe(true)
    const programs = programsOf(page.mesh as Mesh)
    expect(programs[0]).toBeTruthy()

    c.preview(part.key, new Matrix4().makeTranslation(0, 0, -0.5))
    const preview = page.cell.group.children.find(
      (child): child is Mesh => child instanceof Mesh && child !== page.mesh,
    )!
    expect(programsOf(preview)).toEqual(programs)
  } finally {
    c.clear()
    material.dispose()
  }
})

test('committed moves retain batch buffers, instance IDs and the new pick location', () => {
  const c = compiler()
  try {
    const one = entry(0, 1),
      peer = entry(1, 4)
    c.apply({ revision, upsert: [one, peer] })
    const slot = c.identity.slots.get(one.key)!
    const mesh = c.pages.get(slot.pageId)!.mesh as BatchedMesh
    const proxy = c.outline(one.address)[0]!
    const geometry = mesh.geometry
    const moved = entry(0, 7)
    c.apply({ revision, remove: [one.key], upsert: [moved] })
    expect(c.stats.rebuiltPages).toBe(0)
    expect(c.pages.get(slot.pageId)!.mesh.geometry).toBe(geometry)
    expect(
      c.identity.fromGpu(slot.pageId, slot.instanceId)?.primitive.matrix.equals(moved.matrix),
    ).toBe(true)
    const matrix = new Matrix4()
    mesh.getMatrixAt(slot.instanceId, matrix)
    expect(matrix.equals(moved.matrix)).toBe(true)
    const hit = (x: number) => c.pick(new Raycaster(new Vector3(x, 0, 5), new Vector3(0, 0, -1)))[0]
    expect(hit(1)).toBeUndefined()
    expect(hit(7)?.object).toBe(proxy)
    expect(hit(4)).toBeDefined()
    c.apply({ revision, upsert: [{ ...moved, geometryHash: 'new' }] })
    expect(c.pages.get(c.identity.slots.get(one.key)!.pageId)!.mesh.geometry).not.toBe(geometry)
  } finally {
    c.clear()
  }
})

test('a rejected mixed upload leaves retained instance transforms untouched', async () => {
  const c = compiler()
  try {
    const one = entry(0, 1)
    c.apply({ revision, upsert: [one, entry(1, 4)] })
    const slot = c.identity.slots.get(one.key)!
    const mesh = c.pages.get(slot.pageId)!.mesh as BatchedMesh
    let active = true
    c.workers = {
      run: async () => {
        active = false
        return {}
      },
    }
    const patch = { revision, upsert: [entry(0, 7), { ...entry(2, 10), geometryHash: 'another' }] }
    expect(
      await c.applyAsync(
        patch,
        async () => {},
        () => active,
      ),
    ).toBe(false)
    const matrix = new Matrix4()
    mesh.getMatrixAt(slot.instanceId, matrix)
    expect(matrix.equals(one.matrix)).toBe(true)
    expect(slot.primitive.matrix.equals(one.matrix)).toBe(true)
    expect(c.pages.size).toBe(1)
    expect(c.apply(patch)).toBe(true)
    mesh.getMatrixAt(slot.instanceId, matrix)
    expect(matrix.elements[12]).toBe(7)
    expect(c.pages.size).toBe(2)
  } finally {
    c.clear()
  }
})

test('a recut leaves static wall peers in place and releases each retired render object', () => {
  const c = compiler()
  const film = new MeshStandardMaterial()
  const face = (i: number, hash: string) => ({
    ...entry(i),
    geometryHash: hash,
    alternateMaterial: film,
  })
  const pageOf = (i: number) => c.pages.get(c.identity.slots.get(entry(i).key)!.pageId)!
  try {
    c.apply({ revision, upsert: [face(0, 'home'), face(1, 'peer')] })
    const original = pageOf(1)
    expect(original.ranges?.size).toBe(2)
    const mesh = spyOn(original.mesh, 'dispose')
    const geometry = spyOn(original.mesh.geometry, 'dispose')
    c.apply({ revision, upsert: [face(0, 'moved')] })
    expect(mesh).toHaveBeenCalledTimes(1)
    expect(geometry).toHaveBeenCalledTimes(1)
    const fixed = pageOf(1)
    expect(pageOf(0)).not.toBe(fixed)
    const release = spyOn(fixed.mesh, 'dispose')
    c.apply({ revision, upsert: [face(0, 'home')] })
    expect(pageOf(1)).toBe(fixed)
    expect(release).not.toHaveBeenCalled()
    c.clear()
    expect(release).toHaveBeenCalledTimes(1)
  } finally {
    c.clear()
    film.dispose()
  }
})

test('retained batches preserve shadow and layout neutrality for unchanged instances and tier swaps', () => {
  const c = compiler()
  try {
    const a = { ...entry(0, 1), part: { ...entry(0, 1).part, castShadow: false } }
    const b = { ...entry(1, 4), part: { ...entry(1, 4).part, castShadow: false } }
    const swap = {
      ...entry(2, 8),
      geometryHash: 'tier-a',
      part: { ...entry(2, 8).part, castShadow: false },
    }
    c.apply({ revision, upsert: [a, b, swap] })
    c.takeShadowChange()

    const swapNext = { ...swap, geometryHash: 'tier-b' }
    c.apply({
      revision,
      tierOnly: true,
      upsert: [{ ...a }, { ...b }, swapNext],
    })
    expect(c.takeShadowChange()).toBe(false)

    // Equivalent opaque update on retained instances keeps shadows clean.
    c.apply({ revision, upsert: [{ ...a }, { ...b }] })
    expect(c.takeShadowChange()).toBe(false)

    // Moving a retained shadow-casting instance dirties shadows.
    const casterA = {
      ...entry(3, 12),
      geometryHash: 'cast-shared',
      part: { ...entry(3, 12).part, castShadow: true },
    }
    const casterB = {
      ...entry(4, 16),
      geometryHash: 'cast-shared',
      part: { ...entry(4, 16).part, castShadow: true },
    }
    c.apply({ revision, upsert: [casterA, casterB] })
    c.takeShadowChange()
    c.apply({
      revision,
      upsert: [{ ...casterA, matrix: new Matrix4().makeTranslation(13, 0, 0) }, { ...casterB }],
    })
    expect(c.takeShadowChange()).toBe(true)
  } finally {
    c.clear()
  }
})
