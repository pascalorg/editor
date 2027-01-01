import { afterEach, expect, test } from 'bun:test'
import {
  BoxGeometry,
  Group,
  type InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Scene,
  SphereGeometry,
} from 'three'
import type { ClippingGroup } from 'three/webgpu'
import { SCENE_LAYER, SHADOW_ONLY_LAYER, ZONE_LAYER } from '../lib/layers'
import { setInteriorHold } from '../lib/shadow-only'
import { cachedSun, guardOf, sectionOf, staticSceneOf, storey } from './__tests__/static-scene'
import { box, closeWorlds } from './__tests__/transversal-world'

afterEach(closeWorlds)

const material = new MeshStandardMaterial()
const shadows = { shadowsEnabled: true }
const cutOf = (children: Object3D[]) =>
  children.find((child): child is ClippingGroup => 'isClippingGroup' in child)

/** A static scene whose viewer names the storeys that only cast, and the sun over it. */
function shaded(...roots: Object3D[]) {
  const shadowOnly = new Set<Object3D>()
  const sun = cachedSun()
  const scene = new Scene().add(sun, ...roots)
  const t = staticSceneOf(scene, guardOf({ shadowOnlyLevels: shadowOnly }))
  return { ...t, sun, shadowOnly }
}

test('furniture held at the bake costs no draw and appears as soon as it is released', () => {
  const [table, chair] = [box(material), box(material, 2)]
  chair.castShadow = false
  const level = storey('L0', 200, box(material, -4), table, chair)
  for (const item of [table, chair]) setInteriorHold(item, true)
  const t = staticSceneOf(new Scene().add(level))
  t.prepare()
  const triangles = () =>
    t.submitted().reduce((sum, child) => {
      const geometry = 'isMesh' in child ? (child as Mesh).geometry : undefined
      return sum + (geometry?.index?.count ?? 0) / 3
    }, 0)

  expect(triangles()).toBe(12)
  for (const item of [table, chair]) setInteriorHold(item, false)
  expect(triangles()).toBe(36)
  setInteriorHold(table, true)
  expect(triangles()).toBe(24)
  expect(t.stats().bakes).toBe(1)
})

test('held furniture casts on the shadow layer alone while a map is drawn, and is gone after', () => {
  const chair = box(material)
  setInteriorHold(chair, true)
  const t = shaded(storey('L0', 0, chair))
  t.prepare(shadows)
  const bakedChair = (children: Object3D[]) =>
    children.find(({ name }) => name === 'phase6-baked-static')
  let caster: Object3D | undefined
  const maskInPass = t.during((children) => {
    caster = bakedChair(children)
    return caster?.layers.mask
  }, true)
  expect(maskInPass).toBe(1 << SHADOW_ONLY_LAYER)
  expect(caster!.layers.mask).toBe(1 << SCENE_LAYER)
  expect(t.prepare(shadows)).toBe(true)
  expect(bakedChair(t.submitted(true))).toBeUndefined()
})

test('a linked storey that only casts draws itself, and its copies are not baked on return', () => {
  const caster = box(material)
  caster.layers.set(SHADOW_ONLY_LAYER)
  const copies = new Group().add(caster)
  const structure = new Group().add(copies)
  const proxy = new Group().add(structure)
  proxy.userData.linkedLevelProxy = true
  const level = storey('L0', 0, proxy)
  const t = shaded(level)
  t.shadowOnly.add(level)
  expect(t.prepare(shadows)).toBe(true)
  expect(t.submitted(true)).toContain(level)

  structure.remove(copies)
  t.shadowOnly.delete(level)
  expect(t.prepare(shadows)).toBe(true)
  expect(t.submitted(true).filter((child) => 'isMesh' in child)).toEqual([])
})

test('a pool of storeys that only cast has a shadow mesh of its own, and disposes of both', () => {
  // Enough vertices to be pooled across storeys instead of merged.
  const shape = new SphereGeometry(0.5, 64, 48)
  const pooled = [4, 8].map((y, i) => {
    const mesh = new Mesh(shape, material)
    mesh.castShadow = true
    return storey(`L${i + 1}`, y, mesh)
  })
  const t = shaded(storey('L0', 0, box(material)), ...pooled)
  expect(t.prepare(shadows)).toBe(true)
  expect(t.stats().outputInstancedMeshes).toBe(1)
  const pools = () => {
    const drawn = t
      .submitted(true)
      .filter((child): child is InstancedMesh => 'isInstancedMesh' in child)
    return new Map(drawn.map((pool) => [pool.name.replace('static-scene-instanced-', ''), pool]))
  }

  for (const level of pooled) t.shadowOnly.add(level)
  t.sun.shadow.needsUpdate = true
  expect(t.prepare(shadows)).toBe(true)
  const solo = pools()
  expect([...solo.keys()]).toEqual(['pool-shadow'])
  expect(solo.get('pool-shadow')!.count).toBe(2)
  expect(solo.get('pool-shadow')!.layers.mask).toBe(1 << SHADOW_ONLY_LAYER)

  t.shadowOnly.delete(pooled[0]!)
  const both = pools()
  expect(both.get('pool')!.count).toBe(1)
  const disposed = new Set<string>()
  for (const [name, pool] of both) pool.addEventListener('dispose', () => disposed.add(name))
  t.baked.dispose()
  expect(disposed).toEqual(new Set(['pool', 'pool-shadow']))
})

test('the glass half of a mesh moves to the shadow layer with its storey, and back', () => {
  const glass = new MeshStandardMaterial({ transparent: true, opacity: 0.4 })
  const geometry = new BoxGeometry()
  geometry.clearGroups()
  geometry.addGroup(0, 18, 0)
  geometry.addGroup(18, 18, 1)
  const pane = new Mesh(geometry, [material, glass])
  pane.castShadow = true
  const level = storey('L0', 0, pane)
  const t = shaded(level)
  t.prepare(shadows)
  t.submitted(true)

  t.shadowOnly.add(level)
  t.sun.shadow.needsUpdate = true
  expect(t.prepare(shadows)).toBe(true)
  let half: Object3D | undefined
  const maskInPass = t.during((children) => {
    half = children.find(({ name }) => name === 'static-scene-multimat-live')
    return half?.layers.mask
  }, true)
  expect(maskInPass).toBe(1 << SHADOW_ONLY_LAYER)
  expect(half!.layers.mask).toBe(1 << SCENE_LAYER)
})

test('the sun is drawn again for a drag, a hidden storey and a cut, but not for a cutaway', () => {
  const [ground, upper] = [storey('L0', 0, box(material)), storey('L1', 4, box(material))]
  const section = sectionOf(ground, upper)
  section.clipShadows = true
  const t = shaded(section)
  /** Whether one frame asks for the map of the sun. */
  const redraws = () => {
    expect(t.prepare(shadows)).toBe(true)
    const { needsUpdate } = t.sun.shadow
    t.submitted(true)
    return needsUpdate
  }
  expect([redraws(), redraws()]).toEqual([true, false])

  t.shadowOnly.add(upper)
  expect(redraws()).toBe(false)
  t.shadowOnly.delete(upper)
  t.guard.liveLevelIds = new Set(['L0'])
  expect(redraws()).toBe(true)
  t.guard.liveLevelIds = undefined
  redraws()
  expect(redraws()).toBe(false)
  upper.visible = false
  expect(redraws()).toBe(true)
  expect(redraws()).toBe(false)
  section.enabled = t.guard.sectionActive = true
  expect(redraws()).toBe(true)
})

test('a cut wraps the storeys it clips without baking again, and skips one that only casts', () => {
  const levels = [0, 4].map((y, i) => storey(`L${i}`, y, box(material)))
  const section = sectionOf(...levels)
  const t = shaded(section)
  t.prepare()
  section.enabled = t.guard.sectionActive = true
  expect(t.prepare({ moving: false })).toBe(true)
  const clipped = () => t.during((children) => cutOf(children)!.children.length)
  expect(clipped()).toBe(2)
  t.shadowOnly.add(levels[1]!)
  expect(clipped()).toBe(1)
  expect(t.stats().bakes).toBe(1)
})

test('a ceiling cap shows once toggled, and a cut leaves the zones in the group they render from', () => {
  const cap = box(material)
  cap.name = 'ceiling-cap'
  cap.visible = false
  const zone = box(material)
  zone.layers.set(ZONE_LAYER)
  const level = storey('L0', 0, box(material).add(cap))
  const section = sectionOf(level, zone)
  const t = staticSceneOf(new Scene().add(section))
  t.prepare()
  expect(t.submitted()).not.toContain(cap)
  cap.visible = true
  expect(t.submitted()).toContain(cap)
  expect(t.stats().bakes).toBe(1)

  section.enabled = t.guard.sectionActive = true
  section.layers.mask = -1
  expect(t.prepare()).toBe(true)
  t.during((children) => {
    expect(section.children).toEqual([level, zone])
    expect(cutOf(children)!.children).toContain(cap)
  })
})
