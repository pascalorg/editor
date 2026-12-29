import { expect, test } from 'bun:test'
import {
  BuildingNode,
  LevelNode,
  SlabNode,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import {
  EXTERIOR_GLASS_CULL_HULL_ENTER_M,
  OPENING_GLASS_MIRROR_END_M,
} from '../../../lib/daylight/material-hooks'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../../lib/layers'
import { readShadowCacheStats } from '../../../lib/shadow-cache'
import useViewer from '../../../store/use-viewer'
import {
  cutAbove,
  graph,
  isolateCullTests,
  makeItem,
  makeRoom,
  rect,
  withNodes,
} from './__tests__/cull-scene.fixture'
import { coveredSuite, packedPage } from './__tests__/walk-scene.fixture'
import { createInteriorCullController } from './frame-controller'
import { isEnvelopeProp, planStoreyInteriors } from './storey-envelopes'
import { withDistanceCullSuspended } from './suspension'
import { INTERIOR_CULL_HULL_EXIT_M } from './thresholds'

isolateCullTests()

test('no storey, by either gate, is empty behind a pane that still transmits', () => {
  expect(EXTERIOR_GLASS_CULL_HULL_ENTER_M).toBe(INTERIOR_CULL_HULL_EXIT_M)
  expect(OPENING_GLASS_MIRROR_END_M).toBeLessThan(EXTERIOR_GLASS_CULL_HULL_ENTER_M)
})

test('mounted envelope gates through glass, restores on the same step, and preserves public and outdoor owners', () => {
  const building = BuildingNode.parse({ id: 'building_envelope' })
  const level = LevelNode.parse({ id: 'level_room', parentId: building.id, height: 4, level: 0 })
  const zone = (id: string, name: string, left: number, right: number, open = false) =>
    makeRoom(`zone_${id}`, level.id, rect(left, -4, right, 4), {
      name,
      enclosureStatus: open ? 'open' : 'enclosed',
    })
  const prop = (id: string, x: number, extra: object = {}) =>
    makeItem(`item_${id}`, level.id, [1, 1, 1], { position: [x, 1, 0], ...extra })
  const seat = prop('seat', 0)
  const remote = prop('remote', -32)
  const outside = prop('terrace', 10)
  const publicSeat = prop('atrium', 6)
  const structure = prop('frame', 0, { metadata: { role: 'curtain-wall' } })
  const props = [seat, remote, outside, publicSeat, structure]
  const nodes = graph(
    building,
    level,
    zone('suite', 'Bedroom', -40, 4),
    zone('atrium', 'Open atrium', 4, 8, true),
    zone('deck', 'Terrace', 8, 12, true),
    WallNode.parse({
      id: 'wall_glass',
      parentId: level.id,
      start: [-40, 4],
      end: [4, 4],
      wallType: 'curtain',
    }),
    ...props,
  )
  useScene.setState({ nodes })
  useViewer.setState({
    walkthroughMode: true,
    walkthroughMovement: 'drone',
    shading: 'solid',
  })
  const world = new THREE.Group()
  const root = new THREE.Group()
  world.position.set(13, 10, -8)
  world.rotation.y = Math.PI / 2
  world.add(root)
  sceneRegistry.nodes.set(building.id, world)
  sceneRegistry.nodes.set(level.id, root)
  sceneRegistry.byType.level!.add(level.id)
  const shape = new THREE.BoxGeometry()
  const material = new THREE.MeshBasicMaterial()
  const meshes = props.map((item) => {
    const mesh = new THREE.Mesh(shape, material)
    mesh.position.set(...item.position)
    mesh.castShadow = true
    root.add(mesh)
    sceneRegistry.nodes.set(item.id, mesh)
    sceneRegistry.byType.item!.add(item.id)
    return mesh
  })
  const packed = packedPage(new THREE.Mesh(shape, material), [seat.id, structure.id])
  root.add(packed)
  const camera = new THREE.PerspectiveCamera()
  const controller = createInteriorCullController()
  const step = (x: number, z: number, captureActive = false) => {
    camera.position.copy(root.localToWorld(new THREE.Vector3(x, 1, z)))
    controller.update(camera, nodes, useViewer.getState(), {
      captureActive,
      requireDaylightMirror: true,
    })
    expect(root.visible).toBe(true)
    return meshes.map((m) => m.layers.isEnabled(SCENE_LAYER))
  }
  const all = [true, true, true, true, true]
  const hidden = [false, false, true, true, true]
  const near = [true, false, true, true, true]
  const shadows = readShadowCacheStats().requests
  try {
    expect(step(0, 44)).toEqual(hidden)
    expect(packed.layers.isEnabled(SCENE_LAYER)).toBe(true)
    packed.userData.templateNodeIds = [seat.id]
    packed.userData.batchVersion++
    expect(step(0, 44)).toEqual(hidden)
    expect(packed.layers.isEnabled(SCENE_LAYER)).toBe(false)
    packed.userData.templateNodeIds = [seat.id, outside.id]
    packed.userData.batchVersion++
    expect(step(0, 44)).toEqual(hidden)
    expect(packed.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(meshes[0]!.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    withDistanceCullSuspended(() =>
      expect(meshes.every((m) => m.layers.isEnabled(SCENE_LAYER))).toBe(true),
    )
    // The rotated facade lies at local z=4. Crossing in either direction
    // must switch the loose and packed draws on that very frame.
    packed.userData.templateNodeIds = [seat.id]
    packed.userData.batchVersion++
    expect(step(0, 52)).toEqual(hidden)
    expect(packed.layers.isEnabled(SCENE_LAYER)).toBe(false)
    // The far prop's side is 35.5 m along and 43.5 m in: 56.1 m, past the 52 m of a full room.
    expect(step(4, 43.999)).toEqual(near)
    expect(packed.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(step(0, 44)).toEqual(hidden)
    expect(packed.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(step(0, 40)).toEqual(all)
    expect(step(0, 22)).toEqual(all)
    expect(step(0, 4.001)).toEqual(all)
    expect(step(0, 3.999)).toEqual(near)
    expect(step(6, 0)).toEqual(near)
    expect(step(10, 0)).toEqual(all)
    expect(step(0, 52, true)).toEqual(all)
    useViewer.setState({ walkthroughMovement: 'walk' })
    expect(step(-5.5, 0)).toEqual(all)
    expect(step(-5.499, 0)).toEqual(near)
    useViewer.setState({ walkthroughMode: false })
    expect(step(0, 52)).toEqual(hidden)
    expect(step(0, 6)).toEqual(all)
    expect(step(6, 0)).toEqual(all)
    useViewer.setState({ hideLevelsAboveSelection: true })
    expect(step(0, 52)).toEqual(all)
    useViewer.setState({ hideLevelsAboveSelection: false, levelMode: 'solo' })
    expect(step(0, 52)).toEqual(all)
    expect(readShadowCacheStats().requests).toBe(shadows)
  } finally {
    controller.restoreAll()
    shape.dispose()
    material.dispose()
  }
})

test('full-height viewer keeps the exterior gate until a floor is actually selected', () => {
  const f = coveredSuite()
  const { camera, controller, upper, chair } = f
  const building = BuildingNode.parse({ id: 'building_full' })
  const nodes = withNodes(f.nodes, building, { ...upper, parentId: building.id })
  sceneRegistry.nodes.set(building.id, sceneRegistry.nodes.get(upper.id)!.parent!)
  daylightUniforms.cameraOutside.value = 1
  const mesh = sceneRegistry.nodes.get(chair.id)!
  const step = (levelId: LevelNode['id'] | null) => {
    useViewer.setState({
      ...cutAbove(levelId),
      renderContext: 'viewer',
      walkthroughMode: false,
      hideLevelsAboveSelection: true,
    })
    controller.update(camera, nodes)
    return mesh.layers.isEnabled(SCENE_LAYER)
  }
  try {
    camera.position.set(0, 65, 240)
    camera.lookAt(0, 65, 0)
    expect(step(null)).toBe(false)
    expect(step(upper.id)).toBe(true)
    expect(step(null)).toBe(false)
  } finally {
    f.dispose()
  }
})

test('an atrium opening continues upstairs but stops at a setback curtain wall', () => {
  const building = BuildingNode.parse({ id: 'building_setback' })
  const lower = LevelNode.parse({ id: 'level_lobby', parentId: building.id, height: 4, level: 0 })
  const upper = LevelNode.parse({ id: 'level_upper', parentId: building.id, height: 4, level: 1 })
  const zone = (name: string, left: number, right: number, open = false) =>
    makeRoom(`zone_${name}`, open ? lower.id : upper.id, rect(left, -4, right, 4), {
      name,
      enclosureStatus: open ? 'open' : 'enclosed',
    })
  const nodes = graph(
    building,
    lower,
    upper,
    zone('Atrium', -10, 10, true),
    zone('West', -7, -3),
    zone('East', 3, 7),
  )
  const world = new THREE.Group()
  sceneRegistry.nodes.set(building.id, world)
  for (const level of [lower, upper]) {
    const root = new THREE.Group()
    root.position.y = level.level * 4
    world.add(root)
    sceneRegistry.nodes.set(level.id, root)
  }
  const sample = (x: number, y: number) => [
    ...planStoreyInteriors(new THREE.Vector3(x, y, 0), nodes, true).values(),
  ]
  expect(sample(9, 1)).toEqual([26, 26])
  expect(sample(0, 5)).toEqual([26, 26])
  expect(sample(6.999, 5)).toEqual([26, 26])
  expect(sample(7.001, 5)).toEqual([52, 52])
  expect(sample(0, 8.001)).toEqual([52, 52])
  // The setback and the four metre vertical offset each matter independently.
  expect(sample(47, 5)).toEqual([52, -1])
  expect(sample(0, 44)).toEqual([-1, 52])
  expect(sample(0, 48)).toEqual([-1, -1])
})

test('exterior tiers measure world metres to the plate edge beyond a recessed room label', () => {
  const building = BuildingNode.parse({ id: 'building_plate' })
  const level = LevelNode.parse({ id: 'level_plate', parentId: building.id, height: 4, level: 0 })
  const suite = makeRoom('zone_suite', level.id, rect(-5, -8, 5, -3))
  const slab = SlabNode.parse({
    id: 'slab_plate',
    parentId: level.id,
    polygon: rect(-6, -8, 6, 0),
  })
  const nodes = graph(building, level, suite, slab)
  const world = new THREE.Group()
  world.position.set(13, 9, 8)
  world.rotation.y = Math.PI / 4
  world.scale.setScalar(2)
  const root = new THREE.Group()
  world.add(root)
  sceneRegistry.nodes.set(building.id, world)
  sceneRegistry.nodes.set(level.id, root)
  const sample = (z: number) =>
    planStoreyInteriors(root.localToWorld(new THREE.Vector3(0, 1, z)), nodes, false).get(level.id)
  expect(sample(-4)).toBe(Infinity)
  expect(sample(19.999)).toBe(52)
  expect(sample(20.001)).toBe(-1)
})

test('enclosed decor categories retain the facade and opening vetoes', () => {
  const f = coveredSuite()
  const { chair, upper, nodes } = f
  const accepts = (category: string, role?: string) =>
    isEnvelopeProp(
      { ...chair, asset: { ...chair.asset, category }, metadata: role ? { role } : {} },
      upper.id,
      nodes,
    )
  try {
    for (const category of [
      'chandelier',
      'drapery',
      'bed canopy',
      'joinery',
      'wall art',
      'pendant',
    ]) {
      expect(accepts(category)).toBe(true)
      expect(accepts(category, 'curtain-wall')).toBe(false)
      expect(accepts(category, 'shell')).toBe(false)
    }
    for (const category of ['curtain-wall', 'door', 'window', 'shell'])
      expect(accepts(category)).toBe(false)
  } finally {
    f.dispose()
  }
})
