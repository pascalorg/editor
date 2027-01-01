import { expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  CeilingNode,
  DoorNode,
  LevelNode,
  SlabNode,
  sceneRegistry,
  WallNode,
} from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import * as THREE from 'three'
import { setActiveDaylightAtmosphere } from '../../../lib/daylight/runtime'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../../lib/layers'
import { compiledParts } from '../__tests__/compiled-parts.fixture'
import { InteriorCullSystem } from '../interior-cull-system'
import {
  culled,
  graph,
  hiddenOf,
  isolateCullTests,
  loadBuilt,
  makeItem,
  makeRoom,
  square,
  withNodes,
} from './__tests__/cull-scene.fixture'
import { walkFixture } from './__tests__/walk-scene.fixture'
import { createInteriorCullController } from './frame-controller'

isolateCullTests()

test('open lobby Walk hides sealed suites across an opaque floor and reveals at the 10 m band or a visible opening', () => {
  const f = walkFixture()
  const { controller, camera, nodes, chair, upper, keep, roof } = f
  const tick = () => controller.update(camera, nodes)
  try {
    tick()
    expect(controller.revealsPending).toBe(true)
    tick()
    expect(culled(chair)).toEqual([true])
    expect(hiddenOf(keep)).toEqual([])
    expect(sceneRegistry.nodes.get(chair.id)!.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    camera.position.y = 4
    tick()
    expect(culled(chair)).toEqual([false])
    camera.position.y = 2
    tick()
    tick()
    expect(culled(chair)).toEqual([true])
    const wall = WallNode.parse({
      id: 'wall_suite',
      parentId: upper.id,
      start: [-4, 4],
      end: [4, 4],
    })
    const door = DoorNode.parse({
      id: 'door_suite',
      parentId: wall.id,
      openingKind: 'opening',
    })
    const open = withNodes(nodes, wall, door)
    for (let i = 0; i < 2; i++) {
      controller.update(camera, open)
      expect(culled(chair)).toEqual([false])
    }
    camera.lookAt(0, 2, -20)
    controller.update(camera, open)
    controller.update(camera, open)
    expect(culled(chair)).toEqual([true])
    camera.lookAt(0, 14.5, 0)
    controller.update(camera, open)
    expect(culled(chair)).toEqual([false])
    const roofless = { ...nodes, [roof.id]: { ...roof, visible: false } }
    for (let i = 0; i < 2; i++) controller.update(camera, roofless)
    expect(culled(chair)).toEqual([false])
  } finally {
    f.dispose()
  }
})

function mountedSemanticRoom() {
  const building = BuildingNode.parse({ id: 'building_semantic' })
  const parentId = 'level_semantic'
  const level = LevelNode.parse({ id: parentId, level: 0, parentId: building.id, height: 4 })
  const zone = makeRoom('zone_semantic', parentId, square(3.96), {
    hasFloor: false,
    hasCeiling: false,
  })
  const slab = SlabNode.parse({
    id: 'slab_semantic',
    parentId,
    polygon: square(5),
    thickness: 0.2,
    elevation: 0,
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_semantic',
    parentId,
    polygon: square(5),
    height: 3,
  })
  const door = DoorNode.parse({
    id: 'door_semantic',
    parentId: 'wall_semantic2',
    position: [1, 1, 0],
    width: 1,
    height: 2,
    openingKind: 'opening',
  })
  const walls = square(4).map((start, i) =>
    WallNode.parse({
      id: `wall_semantic${i}`,
      parentId,
      start,
      end: square(4)[(i + 1) % 4],
      height: 4,
      thickness: 0.2,
    }),
  )
  const chair = makeItem('item_semantic', parentId, [1, 1, 1], { position: [0, 1, 0] })
  const nodes = graph(building, level, zone, slab, ceiling, chair, ...walls, door)
  loadBuilt(nodes)
  const root = new THREE.Group()
  sceneRegistry.nodes.set(building.id, new THREE.Group().add(root))
  sceneRegistry.nodes.set(level.id, root)
  const box = (x: number, y: number, z: number) =>
    new THREE.Mesh(new THREE.BoxGeometry(x, y, z), new THREE.MeshBasicMaterial())
  const prop = box(1, 1, 1)
  prop.position.set(0, 1, 0)
  const floor = box(10, 0.2, 10)
  const cap = box(10, 0.1, 10)
  cap.name = 'ceiling-cap'
  const top = new THREE.Group().add(cap)
  top.position.y = 3
  root.add(prop, floor, top)
  sceneRegistry.nodes.set(chair.id, prop)
  sceneRegistry.byType.item!.add(chair.id)
  sceneRegistry.nodes.set(slab.id, floor)
  sceneRegistry.nodes.set(ceiling.id, top)
  const drawn = compiledParts(level.id)
  const sides = walls.map((wall, i) => {
    const pose = new THREE.Object3D()
    pose.position.set([0, 4, 0, -4][i]!, 2, [-4, 0, 4, 0][i]!)
    const geometry = new THREE.BoxGeometry(i % 2 ? 0.2 : 8, 4, i % 2 ? 8 : 0.2)
    const material = new THREE.MeshBasicMaterial()
    const draw = () => drawn.wall(wall.id, geometry, material, pose)
    draw()
    return { pose, material, draw }
  })
  const camera = new THREE.PerspectiveCamera(12, 1, 0.05, 100)
  camera.position.set(0, 1, 12)
  return { camera, nodes, prop, floor, sides, cap, compiler: drawn.compiler }
}

test('stationary distance culling skips unused room proofs and rechecks them on approach', async () => {
  const { camera, sides, prop, compiler } = mountedSemanticRoom()
  setActiveDaylightAtmosphere({ skyRadiance: () => null } as never)
  camera.position.z = 80
  const reads = spyOn(compiler, 'forEachGeometry')
  const renderer = await create(createElement(InteriorCullSystem), { camera })
  try {
    await renderer.advanceFrames(4, 1 / 60)
    expect(prop.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(reads.mock.calls.length).toBeGreaterThan(0)
    reads.mockClear()
    await renderer.advanceFrames(5, 1 / 60)
    expect(reads).not.toHaveBeenCalled()
    sides[1]!.material.transparent = true
    camera.position.z = 12
    await renderer.advanceFrames(3, 1 / 60)
    expect(reads.mock.calls.length).toBeGreaterThan(0)
    expect(prop.layers.isEnabled(SCENE_LAYER)).toBe(true)
  } finally {
    reads.mockRestore()
    await renderer.unmount()
  }
})

test('mounted room without boundary IDs requires actual coverage and clips the complete doorway', () => {
  const { camera, nodes, prop, floor, sides, cap } = mountedSemanticRoom()
  const controller = createInteriorCullController()
  const step = () => {
    controller.update(camera, nodes)
    return prop.layers.isEnabled(SCENE_LAYER)
  }
  try {
    expect(step()).toBe(true)
    expect(step()).toBe(false)
    camera.lookAt(3, 1, 4)
    expect(step()).toBe(true)
    camera.lookAt(0, 1, 0)
    step()
    expect(step()).toBe(false)
    prop.position.z = 5
    expect(step()).toBe(true)
    prop.position.z = 0
    step()
    expect(step()).toBe(false)
    floor.geometry.setDrawRange(0, 3)
    expect(step()).toBe(true)
    expect(step()).toBe(true)
    floor.geometry.setDrawRange(0, Infinity)
    controller.restoreAll()
    step()
    expect(step()).toBe(false)
    sides[1]!.pose.position.x += 1
    sides[1]!.draw()
    expect(step()).toBe(true)
    expect(step()).toBe(true)
    sides[1]!.pose.position.x -= 1
    sides[1]!.draw()
    sides[1]!.material.transparent = true
    expect(step()).toBe(true)
    expect(step()).toBe(true)
    sides[1]!.material.transparent = false
    cap.visible = false
    expect(step()).toBe(true)
    expect(step()).toBe(true)
  } finally {
    controller.restoreAll()
  }
})
