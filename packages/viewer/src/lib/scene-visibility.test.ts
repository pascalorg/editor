// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import * as THREE from 'three'
import {
  BATCHED_LAYER,
  OVERLAY_LAYER,
  SCENE_LAYER,
  SHADOW_ONLY_LAYER,
  setSurfaceRaycastLayers,
} from './layers'
import {
  hideFromScene,
  showInScene,
  temporarilySetGroundAside,
  temporarilyShowPresentation,
  temporarilyShowShadowOnly,
} from './scene-visibility'

function sceneObject(): THREE.Object3D {
  const obj = new THREE.Object3D()
  obj.layers.set(SCENE_LAYER)
  return obj
}

describe('scene visibility', () => {
  test('shot capture restores solo geometry without admitting overlays, isolation, or batched sources', () => {
    const root = new THREE.Group()
    const geometry = sceneObject()
    const overlay = new THREE.Object3D()
    overlay.layers.set(1)
    const isolated = sceneObject()
    const batched = sceneObject()
    root.add(geometry, overlay, isolated, batched)
    for (const obj of root.children) hideFromScene(obj, 'shadow-only')
    hideFromScene(isolated, 'isolated')
    hideFromScene(batched, 'batched')
    const original = root.children.map((obj) => obj.layers.mask)
    const captureLayers = new THREE.Layers()

    const restore = temporarilyShowShadowOnly(root)
    expect(geometry.layers.test(captureLayers)).toBe(true)
    expect(overlay.layers.test(captureLayers)).toBe(false)
    expect(overlay.layers.mask).toBe(1 << 1)
    expect(isolated.layers.test(captureLayers)).toBe(false)
    expect(batched.layers.test(captureLayers)).toBe(false)
    expect(batched.layers.isEnabled(BATCHED_LAYER)).toBe(true)
    restore()

    expect(root.children.map((obj) => obj.layers.mask)).toEqual(original)
    showInScene(geometry, 'shadow-only')
    expect(geometry.layers.isEnabled(SCENE_LAYER)).toBe(true)
    showInScene(isolated, 'shadow-only')
    expect(isolated.layers.isEnabled(SCENE_LAYER)).toBe(false)
  })

  test('an interior capture shows the isolated and soloed parts of its floor, never batched sources', () => {
    const root = new THREE.Group()
    const isolated = sceneObject()
    const soloed = sceneObject()
    const batched = sceneObject()
    const elsewhere = sceneObject()
    root.add(isolated, soloed, batched)
    hideFromScene(isolated, 'isolated')
    hideFromScene(soloed, 'shadow-only')
    hideFromScene(batched, 'isolated')
    hideFromScene(batched, 'wall-batched')
    hideFromScene(elsewhere, 'isolated')
    const original = [isolated, soloed, batched, elsewhere].map((obj) => obj.layers.mask)
    const captureLayers = new THREE.Layers()

    const restore = temporarilyShowPresentation(root)
    expect(isolated.layers.test(captureLayers)).toBe(true)
    expect(soloed.layers.test(captureLayers)).toBe(true)
    expect(batched.layers.test(captureLayers)).toBe(false)
    expect(batched.layers.isEnabled(BATCHED_LAYER)).toBe(true)
    expect(elsewhere.layers.test(captureLayers)).toBe(false)
    restore()

    expect([isolated, soloed, batched, elsewhere].map((obj) => obj.layers.mask)).toEqual(original)
  })

  // A level below grade sets the site's ground aside. A capture decides the ground for its own
  // picture, whatever the person's view holds, and gives the person's view back after.
  test('the ground set aside is out of every pass and every pick', () => {
    const ground = sceneObject()
    hideFromScene(ground, 'ground-aside')
    expect(ground.layers.mask).toBe(0)
    const picking = new THREE.Layers()
    setSurfaceRaycastLayers(picking)
    expect(ground.layers.test(picking)).toBe(false)
  })

  test("a capture below grade sets the ground aside for its picture, and keeps the person's own hold", () => {
    const shown = sceneObject()
    const heldByThePerson = sceneObject()
    hideFromScene(heldByThePerson, 'ground-aside')

    const restore = temporarilySetGroundAside([shown, heldByThePerson], true)
    expect(shown.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(heldByThePerson.layers.isEnabled(SCENE_LAYER)).toBe(false)
    restore()

    expect(shown.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(heldByThePerson.layers.isEnabled(SCENE_LAYER)).toBe(false)
  })

  test('a capture of the whole building stands it on the ground the person set aside, isolation kept', () => {
    const ground = sceneObject()
    const isolated = sceneObject()
    for (const obj of [ground, isolated]) hideFromScene(obj, 'ground-aside')
    hideFromScene(isolated, 'isolated')

    const restore = temporarilySetGroundAside([ground, isolated], false)
    expect(ground.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(isolated.layers.isEnabled(SCENE_LAYER)).toBe(false)
    restore()

    expect(ground.layers.isEnabled(SCENE_LAYER)).toBe(false)
    showInScene(ground, 'ground-aside')
    expect(ground.layers.isEnabled(SCENE_LAYER)).toBe(true)
  })

  test('one reason hides and gives the exact mask back', () => {
    const obj = sceneObject()
    obj.layers.enable(OVERLAY_LAYER)
    const original = obj.layers.mask

    hideFromScene(obj, 'isolated')
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(obj.layers.isEnabled(OVERLAY_LAYER)).toBe(true)

    showInScene(obj, 'isolated')
    expect(obj.layers.mask).toBe(original)
  })

  test('the reason still standing decides the mask, whatever the order', () => {
    const obj = sceneObject()

    hideFromScene(obj, 'shadow-only')
    hideFromScene(obj, 'isolated')

    // Leaving solo first must not hand the scene layer back while the
    // isolation filter is still up.
    showInScene(obj, 'shadow-only')
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(obj.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(false)

    showInScene(obj, 'isolated')
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(true)
  })

  test('dropping isolation under solo leaves the object casting shadows', () => {
    const obj = sceneObject()

    hideFromScene(obj, 'isolated')
    hideFromScene(obj, 'shadow-only')
    showInScene(obj, 'isolated')

    expect(obj.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(false)
  })

  test('the batch outranks solo, and leaving solo does not un-sew the wall', () => {
    const obj = sceneObject()

    hideFromScene(obj, 'batched')
    hideFromScene(obj, 'shadow-only')
    expect(obj.layers.isEnabled(BATCHED_LAYER)).toBe(true)
    expect(obj.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(false)

    showInScene(obj, 'shadow-only')
    expect(obj.layers.isEnabled(BATCHED_LAYER)).toBe(true)
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(false)

    showInScene(obj, 'batched')
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(true)
  })

  test('dropping the batch under solo leaves the wall casting shadows', () => {
    const obj = sceneObject()

    hideFromScene(obj, 'shadow-only')
    hideFromScene(obj, 'batched')
    showInScene(obj, 'batched')

    expect(obj.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(obj.layers.isEnabled(BATCHED_LAYER)).toBe(false)
  })

  test('re-hiding for a reason already held changes nothing', () => {
    const obj = sceneObject()

    hideFromScene(obj, 'shadow-only')
    const held = obj.layers.mask
    hideFromScene(obj, 'shadow-only')
    expect(obj.layers.mask).toBe(held)

    showInScene(obj, 'shadow-only')
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(true)
  })

  test('dropping a reason that was never held is a no-op', () => {
    const obj = sceneObject()
    const original = obj.layers.mask

    showInScene(obj, 'isolated')
    expect(obj.layers.mask).toBe(original)

    hideFromScene(obj, 'shadow-only')
    showInScene(obj, 'isolated')
    expect(obj.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(false)
  })

  test('an object hidden while already off the scene layer stays off it', () => {
    const obj = new THREE.Object3D()
    obj.layers.set(OVERLAY_LAYER)
    const original = obj.layers.mask

    hideFromScene(obj, 'isolated')
    showInScene(obj, 'isolated')
    expect(obj.layers.mask).toBe(original)
    expect(obj.layers.isEnabled(SCENE_LAYER)).toBe(false)
  })

  // A batched wall keeps its pointer handlers, so whatever raycaster drives
  // hover / paint / click has to reach it or the wall goes dead the moment its
  // level is sewn. `PointerRaycastLayers` enables the bit on R3F's shared
  // raycaster; `setSurfaceRaycastLayers` does it for private ones.
  test('a batched object answers only a raycaster that opted into the layer', () => {
    const obj = sceneObject()
    hideFromScene(obj, 'batched')

    const defaultLayers = new THREE.Layers()
    expect(obj.layers.test(defaultLayers)).toBe(false)

    const surfaceLayers = new THREE.Layers()
    setSurfaceRaycastLayers(surfaceLayers)
    expect(obj.layers.test(surfaceLayers)).toBe(true)

    const sharedLayers = new THREE.Layers()
    sharedLayers.enable(BATCHED_LAYER)
    expect(obj.layers.test(sharedLayers)).toBe(true)

    showInScene(obj, 'batched')
    expect(obj.layers.test(defaultLayers)).toBe(true)
  })
})

test('compiled storeys can ignore ancestor isolation while respecting temporary shadow-only capture masks', async () => {
  const { sceneMaskIgnoring } = await import('./scene-visibility')
  const level = sceneObject()
  hideFromScene(level, 'shadow-only')
  hideFromScene(level, 'isolated')
  expect(sceneMaskIgnoring(level, ['isolated'])).toBe(1 << SHADOW_ONLY_LAYER)
  const restore = temporarilyShowShadowOnly(level)
  expect(sceneMaskIgnoring(level, ['isolated'])).toBe(1 << SCENE_LAYER)
  restore()
  expect(sceneMaskIgnoring(level, ['isolated'])).toBe(1 << SHADOW_ONLY_LAYER)
  showInScene(level, 'shadow-only')
  expect(sceneMaskIgnoring(level, ['isolated'])).toBe(1 << SCENE_LAYER)
})
