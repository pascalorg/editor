import { afterEach, expect, test } from 'bun:test'
import {
  BoxGeometry,
  type Camera,
  DirectionalLight,
  Group,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  Plane,
  Scene,
  Vector3,
} from 'three'
import { ClippingGroup } from 'three/webgpu'
import { BATCHED_LAYER } from '../lib/layers'
import { guardOf, staticSceneOf, storey } from './__tests__/static-scene'
import { box, closeWorlds } from './__tests__/transversal-world'
import { diffNodesForChangedLevels } from './static-render-edits'
import { resolveStaticRenderMode } from './static-render-scene'

afterEach(closeWorlds)

const BOX_INDICES = 36
const meshesOf = (children: Object3D[]) => children.filter((c): c is Mesh => 'isMesh' in c)

/** A furnished storey and a mirrored one above it, inside a cut that is off. */
function tower() {
  const plaster = new MeshStandardMaterial()
  const wood = new MeshStandardMaterial()
  const glass = new MeshStandardMaterial({ transparent: true, opacity: 0.4 })
  const pane = new BoxGeometry(1.5, 2, 0.1)
  pane.clearGroups()
  pane.addGroup(0, 18, 0)
  pane.addGroup(18, 18, 1)
  const furniture = new Group().add(box(wood, 1))
  furniture.userData.linkedFurnitureProxy = true
  const pickingProxy = box(plaster)
  pickingProxy.layers.set(BATCHED_LAYER)
  pickingProxy.userData.compilerProxy = true
  const walls = [box(plaster), box(plaster, 3)]
  const ground = storey('L0', 0, ...walls, new Mesh(pane, [wood, glass]), furniture, pickingProxy)
  const mirrored = storey('L1', 4, box(plaster))
  mirrored.scale.x = -1
  const building = new Group().add(ground, mirrored)
  building.userData.kind = 'building'
  const section = new ClippingGroup()
  section.enabled = false
  const scene = new Scene().add(section.add(building), new DirectionalLight())
  return { scene, section, ground, furniture, plaster }
}

test('the flag defaults to on, takes an explicit off, and can be set by the query', () => {
  expect(resolveStaticRenderMode(undefined, '')).toBe('on')
  expect(resolveStaticRenderMode(false, '')).toBe('off')
  expect(resolveStaticRenderMode(undefined, '?staticScene=off')).toBe('off')
  expect(resolveStaticRenderMode(undefined, '?staticScene=0')).toBe('off')
  expect(resolveStaticRenderMode(undefined, '?staticScene=bundles')).toBe('with-bundles')
  expect(resolveStaticRenderMode(undefined, '?staticScene=1')).toBe('on')
})

test('it stays dormant until the view moves or walks, and then hydration never blocks it', () => {
  const walk = guardOf({ walkthroughMode: true })
  for (const start of [{ moving: true }, { walkActive: true }, { guard: walk }]) {
    const t = staticSceneOf(tower().scene)
    expect(t.prepare({ moving: false })).toBe(false)
    expect(t.stats().bakes).toBe(0)
    expect(t.prepare({ moving: false, ...start })).toBe(true)
    expect(t.prepare({ ...start, hasDirtyHydration: true })).toBe(true)
    expect(t.stats().bakes).toBe(1)
  }
})

test('it merges each storey through a cut that is off and leaves the scene as authored', () => {
  const { scene, plaster } = tower()
  const authored = scene.children
  const t = staticSceneOf(scene)
  t.prepare()
  expect(t.stats()).toMatchObject({ ready: true, sourceMultiMatSplit: 1, outputGatedMeshes: 1 })
  // Two walls below and one above. The picking proxy is not among them.
  const walls = meshesOf(t.submitted()).filter(({ material }) => material === plaster)
  expect(walls.map(({ geometry }) => geometry.index!.count)).toEqual([2 * BOX_INDICES, BOX_INDICES])
  expect(scene.children).toBe(authored)
  t.baked.dispose()
  expect(t.baked.isReady).toBe(false)
})

test('an edit or a new cut bakes again once settled, and a bypass keeps the bake', () => {
  const { scene, section } = tower()
  const t = staticSceneOf(scene, guardOf({ nodesRef: { a: 1 }, geometryRevision: 5 }))
  expect(t.prepare()).toBe(true)

  t.guard.interactiveBypass = true
  expect(t.prepare({ moving: false })).toBe(false)
  expect(t.stats().lastFallbackReason).toBe('interactive-bypass')
  t.guard.interactiveBypass = false
  expect(t.prepare()).toBe(true)
  expect(t.stats()).toMatchObject({ bakes: 1, editInvalidations: 0 })

  Object.assign(t.guard, { nodesRef: { a: 2 }, geometryRevision: 6, hasDirtyNodes: true })
  expect(t.prepare({ moving: false })).toBe(false)
  expect(t.baked.isReady).toBe(false)
  expect(t.stats().editInvalidations).toBe(1)
  t.guard.hasDirtyNodes = false
  expect(t.prepare()).toBe(true)
  expect(t.stats().bakes).toBe(2)

  section.enabled = true
  section.clippingPlanes = [new Plane(new Vector3(0, -1, 0), 2)]
  expect(t.prepare()).toBe(true)
  expect(t.stats()).toMatchObject({ bakes: 3, editInvalidations: 2 })
})

test('an edit disposes every mesh the bake generated', () => {
  const t = staticSceneOf(tower().scene)
  t.prepare()
  const generated = t.submitted().filter(({ name }) => /^(phase6-baked|static-scene)-/.test(name))
  expect(generated.length).toBeGreaterThan(0)
  const disposed = new Set<Object3D>()
  for (const mesh of generated)
    (mesh as Mesh).addEventListener('dispose' as never, () => disposed.add(mesh))
  t.guard.geometryRevision++
  expect(t.prepare()).toBe(true)
  expect(t.stats().bakes).toBe(2)
  expect(disposed).toEqual(new Set(generated))
})

test('hiding furniture or a storey drops its draws without baking again', () => {
  const { scene, ground, furniture } = tower()
  const t = staticSceneOf(scene)
  t.prepare()
  const furnished = () => t.submitted().some(({ name }) => name === 'phase6-baked-furniture')
  expect(furnished()).toBe(true)
  furniture.visible = false
  expect(furnished()).toBe(false)

  const shown = meshesOf(t.submitted()).length
  ground.visible = false
  expect(t.prepare()).toBe(true)
  expect(meshesOf(t.submitted())).toHaveLength(1)
  ground.visible = true
  expect(meshesOf(t.submitted())).toHaveLength(shown)
  expect(shown).toBeGreaterThan(1)
  expect(t.stats()).toMatchObject({ bakes: 1, editInvalidations: 0 })
})

test('each nested camera culls for itself, and a pass that throws hides nothing for good', () => {
  const { scene } = tower()
  const authored = scene.children
  const t = staticSceneOf(scene)
  t.prepare()
  const looking = (from: number, to: number) => {
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 200)
    camera.position.set(0, 2, from)
    camera.lookAt(0, 2, to)
    camera.updateMatrixWorld(true)
    return camera
  }
  const hookOf = (camera: Camera) =>
    [null, scene, camera, null, null, null] as unknown as Parameters<Scene['onBeforeRender']>
  const visible: number[] = []
  let meshes: Mesh[] = []
  const pass = () =>
    t.during((children) => {
      meshes = meshesOf(children)
      const count = () => visible.push(meshes.filter((mesh) => mesh.visible).length)
      const [away, toward] = [hookOf(looking(50, 100)), hookOf(looking(15, 0))]
      scene.onBeforeRender(...away)
      count()
      // A reflection drawn in the middle of the pass.
      scene.onBeforeRender(...toward)
      count()
      scene.onAfterRender(...toward)
      count()
      throw new Error('lost device')
    })
  expect(pass).toThrow('lost device')
  expect(visible).toEqual([0, meshes.length, 0])
  expect(meshes.length).toBeGreaterThan(0)
  expect(meshes.every((mesh) => mesh.visible)).toBe(true)
  expect(scene.children).toBe(authored)
})

test('dragging in a prototype draws it and its copies live, and the edit bakes those two again', () => {
  const material = new MeshStandardMaterial()
  const levels = [0, 4, 8].map((y) => {
    const level = new Group().add(box(material))
    level.position.y = y
    return level
  })
  const nodes = {
    L0: { type: 'level', parentId: 'b0' },
    L1: { type: 'level', parentId: 'b0' },
    L2: { type: 'level', parentId: 'b0', instanceOf: { prototypeLevelId: 'L1' } },
    wall: { type: 'wall', parentId: 'L1', x: 0 },
  }
  const guard = guardOf({
    nodesRef: nodes,
    levelIdByObject: new Map(levels.map((level, i) => [level as Object3D, `L${i}`])),
    linkedDependentsByProto: new Map([['L1', ['L2']]]),
  })
  const t = staticSceneOf(new Scene().add(...levels), guard)
  expect(t.prepare()).toBe(true)
  expect(t.stats()).toMatchObject({ bakes: 1, levelCount: 3 })

  guard.liveLevelIds = new Set(['L1', 'L2'])
  expect(t.prepare({ moving: false })).toBe(true)
  const drawn = t.submitted()
  expect(levels.map((level) => drawn.includes(level))).toEqual([false, true, true])
  expect(drawn.some(({ name }) => name === 'phase6-baked-static')).toBe(true)
  expect(t.stats().liveLevelsLastFrame).toBe(2)

  guard.liveLevelIds = new Set()
  guard.nodesRef = { ...nodes, wall: { ...nodes.wall, x: 2 } }
  guard.geometryRevision = 2
  expect(t.prepare({ moving: false })).toBe(true)
  expect(t.stats()).toMatchObject({ bakes: 1, levelRebakes: 2 })
})

test('a node that changes storey marks both storeys and the copies of each', () => {
  const level = { type: 'level', parentId: 'b0' }
  const before = {
    L1: level,
    L1_copy: { ...level, instanceOf: { prototypeLevelId: 'L1' } },
    L2: level,
    L2_copy: { ...level, instanceOf: { prototypeLevelId: 'L2' } },
    item: { type: 'item', parentId: 'L1' },
  }
  const after = { ...before, item: { type: 'item', parentId: 'L2' } }
  const linked = new Map([
    ['L1', ['L1_copy']],
    ['L2', ['L2_copy']],
  ])
  const diff = diffNodesForChangedLevels(before, after, linked)
  expect(diff.rootChanged).toBe(false)
  expect([...diff.changedLevels].sort()).toEqual(['L1', 'L1_copy', 'L2', 'L2_copy'])
})

test('a storey that gains a node draws live for one frame, while its mesh mounts', () => {
  const material = new MeshStandardMaterial()
  const [first, second] = [storey('L1', 0, box(material)), storey('L2', 0, box(material))]
  const level = { type: 'level', parentId: 'b0' }
  const nodes = { L1: level, L2: level }
  const t = staticSceneOf(new Scene().add(first, second), guardOf({ nodesRef: nodes }))
  expect(t.prepare()).toBe(true)

  t.guard.nodesRef = { ...nodes, chair: { type: 'item', parentId: 'L1' } }
  expect(t.prepare()).toBe(true)
  expect(t.stats().levelRebakes).toBe(0)
  expect(t.submitted()).toContain(first)
  first.add(box(material))
  expect(t.prepare()).toBe(true)
  expect(t.stats()).toMatchObject({ bakes: 1, levelRebakes: 1 })
})
