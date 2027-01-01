import { afterEach, expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  Group,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  SpotLight,
} from 'three'
import { LayerPassIndex } from '../lib/layer-pass'
import { OVERLAY_LAYER, SCENE_LAYER } from '../lib/layers'
import { hideFromScene, showInScene } from '../lib/scene-visibility'
import { sectionOf, staticSceneOf, storey } from './__tests__/static-scene'
import { box, closeWorlds, transversal } from './__tests__/transversal-world'
import { STATIC_RENDER_LIVE_USER_DATA } from './static-render-types'

afterEach(closeWorlds)

const material = new MeshStandardMaterial()

test('tools beside the building stay live, whether they held anything at the bake or not', () => {
  const scene = new Scene()
  const tools = new Group()
  const handle = box(material)
  const handles = new Group().add(handle)
  scene.add(sectionOf(storey('L0', 0, box(material))), tools, handles)
  const t = staticSceneOf(scene)
  t.prepare()

  const gizmo = box(material, 2)
  tools.add(gizmo)
  handles.position.x = 5
  const drawn = t.submitted()
  expect(drawn).toContain(tools)
  expect(drawn).toContain(handles)
  expect(gizmo.matrixWorld.elements[12]).toBe(2)
  expect(handle.matrixWorld.elements[12]).toBe(5)
})

test('a door preview mounted beside the building under the island root is drawn', () => {
  const island = new Group()
  island.name = 'island-root'
  const tools = new Group()
  island.add(sectionOf(storey('L0', 0, box(material))), tools)
  const t = staticSceneOf(new Scene().add(island))
  t.prepare()

  const hitbox = box(new MeshStandardMaterial({ visible: false }))
  hitbox.layers.set(OVERLAY_LAYER)
  tools.add(hitbox.add(box(material)))
  expect(t.submitted()).toContain(tools)
})

test('batches shown, mounted or replaced after the bake are drawn without baking again', () => {
  const itemBatch = (visibleSlices: number) => {
    const batch = box(material)
    batch.name = 'item-batch'
    batch.userData = { nodeBatch: true, visibleSlices }
    return batch
  }
  const template = () => {
    const batch = new InstancedMesh(new BoxGeometry(5, 3, 0.2), material, 2)
    batch.userData.linkedTemplate = true
    return batch
  }
  const wall = box(material)
  const hidden = itemBatch(0)
  hidden.visible = false
  const level = storey('L0', 0, wall, hidden)
  const [walls, nextWalls] = [template(), template()]
  // The viewer gives a building no kind of its own.
  const building = new Group().add(walls, level)
  const rocks = new Group()
  rocks.name = 'rock-batch-root'
  const rockBatch = (detail: string) => {
    const batch = new InstancedMesh(new BoxGeometry(1, 3, 1), material, 4)
    batch.name = `rock-batch-${detail}`
    return batch
  }
  const [near, far] = [rockBatch('near'), rockBatch('far')]
  near.visible = false
  near.count = 0
  const t = staticSceneOf(new Scene().add(building, rocks.add(near, far)))
  t.prepare()

  hidden.visible = true
  hidden.userData.visibleSlices = 4
  const mounted = itemBatch(2)
  level.add(mounted)
  building.remove(walls)
  building.add(nextWalls)
  near.visible = true
  near.count = 2
  // A hovered storey holds what the bake draws already.
  t.guard.interactiveObjects = [level]
  expect(t.prepare()).toBe(true)
  expect(t.stats()).toMatchObject({ bakes: 1, levelRebakes: 0 })
  const drawn = t.submitted()
  for (const batch of [hidden, mounted, nextWalls, rocks])
    expect(drawn.filter((object) => object === batch)).toHaveLength(1)
  expect(drawn).not.toContain(walls)
  expect(drawn).not.toContain(wall)
})

test('a linked template hidden at the bake is drawn once it is shown', () => {
  const batched = () => new BatchedMesh(4, 64, 128, material)
  const [loose, nested] = [batched(), batched()]
  const furniture = new InstancedMesh(new BoxGeometry(), material, 4)
  furniture.userData.linkedFurnitureProxy = true
  furniture.count = 0
  const templates = [loose, nested, furniture]
  for (const template of templates) {
    template.userData.linkedTemplate = true
    template.visible = false
  }
  const level = storey('L0', 0, box(material), furniture, new Group().add(nested))
  const t = staticSceneOf(new Scene().add(loose, level))
  t.prepare()
  const drawn = () => {
    const children = t.submitted()
    return templates.map((template) => children.includes(template))
  }
  expect(drawn()).toEqual([false, false, false])
  for (const template of templates) template.visible = true
  furniture.count = 1
  expect(drawn()).toEqual([true, true, true])
  expect(t.stats().bakes).toBe(1)
})

test('a batch whose owner disposed of it is left out', () => {
  const batch = new BatchedMesh(4, 100, 200, material)
  batch.addInstance(batch.addGeometry(new BoxGeometry()))
  const t = staticSceneOf(new Scene().add(storey('L0', 0, box(material), batch)))
  t.prepare()
  expect(t.submitted()).toContain(batch)
  batch.dispose()
  Object.assign(batch, { _matricesTexture: null })
  expect(t.submitted()).not.toContain(batch)
})

test('glass under an invisible hitbox is drawn by the hitbox alone', () => {
  const hitbox = box(new MeshStandardMaterial({ visible: false }))
  const glass = box(new MeshStandardMaterial({ transparent: true, opacity: 0.4 }))
  hitbox.add(glass)
  const t = staticSceneOf(new Scene().add(storey('L0', 0, box(material), hitbox)))
  t.prepare()
  const drawn = t.submitted()
  expect(drawn.filter((object) => object === hitbox)).toHaveLength(1)
  expect(drawn).not.toContain(glass)
})

test('an elevator cab and an animated item follow their pose every frame', () => {
  const cab = new Group()
  cab.name = 'elevator-cab'
  const fan = new Group()
  fan.userData.itemHasAnimations = true
  const parts = [cab, fan].map((group) => group.add(box(material)).children[0]!)
  const t = staticSceneOf(new Scene().add(storey('L0', 0, box(material), cab, fan)))
  t.prepare()
  t.submitted()
  cab.position.y = fan.position.y = 12
  const drawn = t.submitted()
  expect(drawn).toContain(cab)
  expect(drawn).toContain(fan)
  expect(parts.map((part) => part.matrixWorld.elements[13])).toEqual([12, 12])
})

test('a page the compiler publishes again is posed and drawn without baking again', () => {
  const compiled = new Group()
  compiled.name = 'compiled-storey:level-1'
  const page = box(material)
  compiled.add(page)
  const t = staticSceneOf(new Scene().add(storey('L0', 0, box(material)), compiled))
  t.prepare({ compilerGeneration: 10 })
  t.submitted()

  const next = box(material, 5)
  compiled.remove(page)
  compiled.add(next)
  expect(t.prepare({ compilerGeneration: 11 })).toBe(true)
  expect(t.submitted()).toContain(compiled)
  expect(next.matrixWorld.elements[12]).toBe(5)
  expect(t.stats().bakes).toBe(1)
})

test('site water mounts again, a sail shows whole again, and a linked proxy bakes nothing', () => {
  const water = () => box(new MeshStandardMaterial({ transparent: true, opacity: 0.9 }))
  const [before, after] = [water(), water()]
  // Baked while the storey display drew one band of the sail in its place.
  const [sail, band] = [box(material), box(material)]
  sail.layers.mask = 0
  const { root } = transversal(sail.add(band))
  const level = storey('L0', 0, box(material))
  const site = new Group().add(before, root, level)
  site.userData.kind = 'site'
  const t = staticSceneOf(new Scene().add(site))
  t.prepare()

  sail.remove(band)
  sail.layers.set(SCENE_LAYER)
  expect(t.submitted()).toContain(root)

  const proxy = new Group()
  proxy.userData.linkedLevelProxy = true
  level.add(proxy)
  expect(t.prepare()).toBe(true)
  expect(t.stats()).toMatchObject({ bakes: 1, levelRebakes: 0 })

  site.remove(before)
  site.add(after)
  expect(t.prepare()).toBe(true)
  const drawn = t.submitted()
  expect(drawn).toContain(after)
  expect(drawn).not.toContain(before)
})

test('a tree baked before its tile batch leaves the scene to that batch, and comes back when released', () => {
  const tree = new Mesh(new BoxGeometry(1, 3, 1), material)
  tree.name = 'tree-near'
  const site = new Group().add(box(material), new Group().add(tree))
  site.userData.kind = 'site'
  const batch = new BatchedMesh(1, 24, 36, material)
  batch.name = 'tree-batch'
  batch.addInstance(batch.addGeometry(tree.geometry))
  const scene = new Scene().add(site)
  const t = staticSceneOf(scene)
  const { layers } = new PerspectiveCamera()
  const drawn = () => {
    expect(t.prepare()).toBe(true)
    const seen = t.submitted().filter((child) => child.layers.test(layers))
    const vertices = seen
      .filter((child) => child !== tree && child !== batch)
      .map((child) => (child as Mesh).geometry.attributes.position!.count)
    return { tree: seen.includes(tree), batch: seen.includes(batch), vertices }
  }

  expect(drawn()).toEqual({ tree: true, batch: false, vertices: [24] })
  hideFromScene(tree, 'batched')
  scene.add(batch)
  expect(drawn()).toEqual({ tree: false, batch: true, vertices: [24] })
  showInScene(tree, 'batched')
  batch.removeFromParent()
  expect(drawn()).toEqual({ tree: true, batch: false, vertices: [24] })
  expect(t.stats().bakes).toBe(1)
  batch.dispose()
})

test('room lamps that were dark at the bake, or mounted since, are submitted while they shine', () => {
  const roomLamp = (visible: boolean) => {
    const lamp = new SpotLight()
    lamp.name = 'Daylight.RoomShadow'
    lamp.castShadow = lamp.visible = visible
    return lamp
  }
  const [dark, late] = [roomLamp(false), roomLamp(true)]
  dark.castShadow = true
  const scene = new Scene().add(storey('L0', 0, box(material)), dark, dark.target)
  const t = staticSceneOf(scene)
  expect(t.prepare({ shadowsEnabled: true })).toBe(true)
  expect(t.submitted(true)).not.toContain(dark)
  dark.visible = true
  expect(t.submitted(true)).toContain(dark)
  scene.add(late)
  expect(t.submitted(true)).toContain(late)
  dark.visible = false
  expect(t.submitted(true)).not.toContain(dark)
})

test('portaled 3D edit controls stay live inside baked storeys and nodes without rebaking', () => {
  const wall = new Group()
  wall.add(box(material))
  const preHandle = new Group()
  preHandle.userData = { ...STATIC_RENDER_LIVE_USER_DATA }
  const preArrow = box(material, 1)
  preHandle.add(preArrow)
  wall.add(preHandle)

  const level = storey('L0', 2, wall)
  const scene = new Scene().add(sectionOf(level))
  const index = new LayerPassIndex(scene, [OVERLAY_LAYER])
  const t = staticSceneOf(scene)
  try {
    expect(t.prepare()).toBe(true)
    expect(t.submitted()).toContain(preHandle)

    // Mount a handle rig with a nested HandleArrow into the baked level after the bake.
    const rig = new Group()
    rig.userData = { ...STATIC_RENDER_LIVE_USER_DATA }
    const arrow = new Group()
    arrow.userData = { ...STATIC_RENDER_LIVE_USER_DATA }
    const arrowMesh = box(material, 0.5)
    arrow.add(arrowMesh)
    rig.add(arrow)
    level.add(rig)

    // Two frames to enter steady reuse, then move the rig on a steady frame.
    expect(t.prepare()).toBe(true)
    const first = t.submitted()
    expect(first.filter((obj) => obj === rig)).toHaveLength(1)
    expect(first).not.toContain(arrow)

    rig.position.set(4, 1, 0)
    expect(t.prepare()).toBe(true)
    const steady = t.submitted()
    expect(steady.filter((obj) => obj === rig)).toHaveLength(1)
    expect(arrowMesh.matrixWorld.elements[12]).toBeCloseTo(4.5)
    expect(arrowMesh.matrixWorld.elements[13]).toBeCloseTo(3)
    expect(t.stats()).toMatchObject({ bakes: 1, levelRebakes: 0 })

    // Hiding for thumbnail capture or unmounting removes the handle immediately.
    rig.visible = false
    expect(t.submitted()).not.toContain(rig)
    rig.visible = true
    expect(t.submitted()).toContain(rig)
    rig.removeFromParent()
    expect(t.submitted()).not.toContain(rig)
  } finally {
    index.dispose()
  }
})
