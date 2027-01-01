import { expect, test } from 'bun:test'
import { type AnyNodeId, sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { getLayoutRevision, LayerPassIndex } from '../../../lib/layer-pass'
import { SCENE_LAYER } from '../../../lib/layers'
import {
  advanceShadowFrame,
  clearShadowPendingWork,
  markCachedShadows,
  readShadowCacheStats,
} from '../../../lib/shadow-cache'
import {
  culled,
  isolateCullTests,
  makeItem,
  mountItem,
  ROOM_LEVEL,
  roofedRoom,
} from './__tests__/cull-scene.fixture'
import { createInteriorCullController } from './frame-controller'
import {
  getDistanceCullRevision,
  hasDistanceCulledNodes,
  isDistanceCulledNode,
  isDistanceCullTransientToggle,
  linkedCullGates,
  subscribeDistanceCullChanges,
  withDistanceCullSuspended,
  withRoomCapture,
} from './suspension'

isolateCullTests()

test('a suspended pass draws the hidden props, nested or failing, and moves no layout or cached shadow', () => {
  const sofa = makeItem('item_sofa', ROOM_LEVEL, [2, 1, 1])
  const nodes = roofedRoom(10, sofa)
  const scene = new THREE.Scene()
  const { group, mesh } = mountItem(sofa, scene)
  mesh.castShadow = true
  const light = new THREE.DirectionalLight('#ffffff', 2)
  light.position.set(10, 20, 10)
  light.castShadow = true
  light.shadow.autoUpdate = false
  scene.add(light)
  scene.updateMatrixWorld(true)
  const passes = new LayerPassIndex(scene, [SCENE_LAYER])
  const roots: THREE.Object3D[] = []
  // What the node batcher does with its slices.
  const slices = new Map([[sofa.id, true]])
  const unsubscribe = subscribeDistanceCullChanges((changed) => {
    for (const id of changed) slices.set(id as typeof sofa.id, !isDistanceCulledNode(id))
  })
  const expectDrawn = (drawn: boolean) => {
    expect(culled(sofa)).toEqual([!drawn])
    expect(hasDistanceCulledNodes()).toBe(!drawn)
    expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(drawn)
    expect(slices.get(sofa.id)).toBe(drawn)
    expect(passes.prepare(SCENE_LAYER, roots).drawable).toBe(drawn)
    expect(isDistanceCullTransientToggle()).toBe(false)
  }
  const controller = createInteriorCullController()
  try {
    const idle = getDistanceCullRevision()
    expect(withDistanceCullSuspended(() => 42)).toBe(42)
    expect(getDistanceCullRevision()).toBe(idle)

    controller.update(new THREE.Vector3(0, 0, 120), nodes)
    expectDrawn(false)
    clearShadowPendingWork()
    light.shadow.needsUpdate = false
    expect(markCachedShadows([light], false)).toBe(true)
    light.shadow.needsUpdate = false
    advanceShadowFrame([light], true)
    expect(markCachedShadows([light], false)).toBe(false)

    const layout = getLayoutRevision()
    expect(() =>
      withDistanceCullSuspended(() => {
        expectDrawn(true)
        expect(roots).toContain(group)
        withDistanceCullSuspended(() => expectDrawn(true))
        expectDrawn(true)
        throw new Error('probe render abort')
      }),
    ).toThrow('probe render abort')
    expectDrawn(false)
    expect(getLayoutRevision()).toBe(layout)
    expect(markCachedShadows([light], false)).toBe(false)
    expect(light.shadow.needsUpdate).toBe(false)
  } finally {
    unsubscribe()
    passes.dispose()
    controller.restoreAll()
    clearShadowPendingWork()
  }
})

test('room capture does not open a shared storey gate and restores a zero-count pool on errors', () => {
  const scene = new THREE.Scene()
  const level = new THREE.Group()
  const pool = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 1)
  pool.computeBoundingBox()
  pool.count = 0
  pool.userData.linkedTemplate = true
  pool.userData.linkedFurnitureProxy = true
  pool.visible = false
  level.add(pool)
  scene.add(level)
  sceneRegistry.byType.level!.add('level_capture' as AnyNodeId)
  sceneRegistry.nodes.set('level_capture', level)
  let calls = 0
  linkedCullGates.set(level, () => {
    calls++
  })
  const bounds = new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1))
  expect(() =>
    withRoomCapture(scene, bounds, () => {
      expect(pool.visible).toBe(true)
      throw Error('failed capture')
    }),
  ).toThrow('failed capture')
  expect(pool.visible).toBe(false)
  expect(calls).toBe(0)
})

test('room gates spare the site, building, window apron and lighting and unwind after errors', () => {
  const scene = new THREE.Scene()
  const register = (type: string, object: THREE.Object3D) => {
    const id = object.uuid
    sceneRegistry.nodes.set(id, object)
    sceneRegistry.byType[type]!.add(id)
    return object
  }
  const site = register('site', new THREE.Group())
  const building = register('building', new THREE.Group())
  const geometry = new THREE.BoxGeometry()
  const material = new THREE.MeshBasicMaterial()
  const mesh = (x: number) => {
    const o = new THREE.Mesh(geometry, material)
    o.position.x = x
    return o
  }
  scene.add(site)
  site.add(building)
  building.position.y = 35
  const floors = Array.from({ length: 29 }, (_, i) => {
    const floor = register('level', new THREE.Group())
    floor.position.y = i * 5
    floor.add(mesh(0))
    building.add(floor)
    return floor
  })
  const bounds = new THREE.Box3(new THREE.Vector3(-3, 54, -3), new THREE.Vector3(8, 58, 3))
  const exterior = [
    'lawn',
    'tree',
    'planting',
    'rock',
    'fence',
    'pool:deck',
    'streetscape:curb',
  ].map((type) => {
    const root = register(type, new THREE.Group())
    root.position.y = 55
    root.add(mesh(10.501))
    site.add(root)
    return root
  })
  const courtyard = register('tree', mesh(10.5))
  courtyard.position.y = 55
  const ocean = mesh(0)
  ocean.name = 'site-water'
  site.add(ocean, courtyard)
  const skyline = mesh(100)
  skyline.name = 'procedural-skyline'
  const sky = mesh(200)
  sky.name = 'sky-dome'
  const light = new THREE.DirectionalLight()
  scene.add(sky, skyline, light)
  const dark = mesh(200)
  dark.visible = false
  scene.add(dark)
  floors[0]!.visible = false
  const index = new LayerPassIndex(scene, [SCENE_LAYER])
  const revision = getLayoutRevision()
  const shadows = readShadowCacheStats().requests
  const visible = () => floors.flatMap((o, i) => (o.visible ? [i] : []))
  const original = visible()
  try {
    expect(() =>
      withRoomCapture(scene, bounds, () => {
        expect(visible()).toEqual([4])
        expect(exterior.every((o) => !o.visible)).toBe(true)
        expect([site, building, courtyard, sky, light].every((o) => o.visible)).toBe(true)
        expect([ocean, skyline, dark].every((o) => !o.visible)).toBe(true)
        expect(getLayoutRevision()).toBe(revision)
        throw Error('failed room draw')
      }),
    ).toThrow('failed room draw')
    expect(visible()).toEqual(original)
    expect(exterior.every((o) => o.visible)).toBe(true)
    expect([ocean, skyline, dark].map((o) => o.visible)).toEqual([true, true, false])
    expect(getLayoutRevision()).toBe(revision)
    expect(readShadowCacheStats().requests).toBe(shadows)
    building.position.y += 5
    courtyard.position.x += 1
    withRoomCapture(scene, bounds, () => {
      expect(visible()).toEqual([3])
      expect(courtyard.visible).toBe(false)
    })
    floors[2]!.add(light)
    withRoomCapture(scene, bounds, () => {
      expect(visible()).toEqual([2, 3])
      expect(light.visible).toBe(true)
    })
    expect(visible()).toEqual(original)
  } finally {
    index.dispose()
    geometry.dispose()
    material.dispose()
  }
})
