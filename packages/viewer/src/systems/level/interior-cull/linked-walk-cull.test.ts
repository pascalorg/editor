import { expect, test } from 'bun:test'
import { emitter, LevelNode, RoofNode, sceneRegistry, useScene } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import * as THREE from 'three'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { SCENE_LAYER } from '../../../lib/layers'
import { readShadowCacheStats } from '../../../lib/shadow-cache'
import { acquireLod0Lock } from '../../../lib/visual-lod'
import useViewer from '../../../store/use-viewer'
import { InteriorCullSystem } from '../interior-cull-system'
import { createLinkedLevelSyncState, syncLinkedLevels } from '../linked-level-system'
import { culled, isolateCullTests, loadBuilt, withNodes } from './__tests__/cull-scene.fixture'
import { coveredSuite, drawnCopies, packedPage, walkFixture } from './__tests__/walk-scene.fixture'
import { linkedCullGates, withDistanceCullSuspended } from './suspension'

isolateCullTests()

test('linked Walk gates isolate each physical storey, reopen through nested probes and leave structure intact', async () => {
  const f = walkFixture()
  const { upper, nodes, camera, chair, mount } = f
  const link = LevelNode.parse({
    id: 'level_copy',
    level: 2,
    height: 4,
    instanceOf: { prototypeLevelId: upper.id, rotationDeg: 90, mirrorAxis: 'x' },
  })
  const roof = RoofNode.parse({ id: 'roof_linked', parentId: link.id })
  useScene.setState({ nodes: withNodes(nodes, link, roof) })
  const group = mount(link, 30)
  const state = createLinkedLevelSyncState(true)
  const tick = () => syncLinkedLevels(state, camera, 800)
  try {
    tick()
    const furniture = group.getObjectByName('linked-level-furniture')!
    const structure = group.getObjectByName('linked-level-structure')!
    expect(furniture.visible).toBe(false)
    expect(structure.visible).toBe(true)
    const gate = linkedCullGates.get(group)
    expect(gate).toBeDefined()
    expect(() =>
      withDistanceCullSuspended(() =>
        withDistanceCullSuspended(() => {
          expect(furniture.visible).toBe(true)
          throw new Error('probe')
        }),
      ),
    ).toThrow('probe')
    expect(furniture.visible).toBe(false)
    expect(linkedCullGates.get(group)).toBe(gate)
    const renderer = await create(createElement(InteriorCullSystem))
    try {
      const release = await acquireLod0Lock(undefined, { camera, height: 800 })
      try {
        expect(furniture.visible).toBe(true)
        tick()
        expect(furniture.visible).toBe(true)
      } finally {
        release()
      }
      tick()
      expect(furniture.visible).toBe(false)
      emitter.emit('thumbnail:before-capture', undefined)
      expect(furniture.visible).toBe(true)
      tick()
      expect(furniture.visible).toBe(true)
      emitter.emit('thumbnail:after-capture', undefined)
      tick()
      expect(furniture.visible).toBe(false)
    } finally {
      await renderer.unmount()
    }
    for (const state of [
      { isolatedZoneId: 'zone_suite' as const },
      { levelMode: 'solo' as const },
      { hoveredId: chair.id },
      { selection: { ...useViewer.getState().selection, selectedIds: [chair.id] } },
    ]) {
      const previous = useViewer.getState()
      useViewer.setState(state)
      tick()
      expect(furniture.visible).toBe(true)
      useViewer.setState(previous, true)
      tick()
      expect(furniture.visible).toBe(false)
    }
    emitter.emit('camera-controls:capture-session', { owner: 'walk-linked', active: true })
    tick()
    expect(furniture.visible).toBe(true)
    emitter.emit('camera-controls:capture-session', { owner: 'walk-linked', active: false })
    tick()
    expect(furniture.visible).toBe(false)
    camera.position.y = 20
    tick()
    expect(furniture.visible).toBe(true)
    expect(linkedCullGates.has(group)).toBe(false)
    camera.position.y = 2
    tick()
    expect(furniture.visible).toBe(false)
    useScene.setState({
      nodes: { ...useScene.getState().nodes, [roof.id]: { ...roof, visible: false } },
    })
    tick()
    expect(furniture.visible).toBe(true)
  } finally {
    emitter.emit('camera-controls:capture-session', { owner: 'walk-linked', active: false })
    sceneRegistry.clear()
    tick()
    f.dispose()
  }
})

test('linked Walk requires a rendered opaque slab over the full box and keeps atrium edges and casters', () => {
  const f = coveredSuite()
  const link = LevelNode.parse({
    id: 'level_gallery',
    level: 2,
    height: 4,
    instanceOf: { prototypeLevelId: f.upper.id, rotationDeg: 0 },
  })
  const group = f.mount(link, 22)
  loadBuilt(withNodes(f.nodes, link))
  const state = createLinkedLevelSyncState(true)
  const geometry = new THREE.BoxGeometry(0.6, 0.6, 0.6)
  const add = (x: number, cast = false, transparent = false) => {
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ transparent }))
    mesh.position.set(x, 1, 1)
    mesh.userData.nodeId = transparent ? 'window_suite' : 'wall_suite'
    mesh.castShadow = cast
    sceneRegistry.nodes.get(f.upper.id)!.add(mesh)
    return mesh
  }
  const covered = add(2)
  const pane = add(2, false, true)
  const edge = add(4.2)
  const gallery = add(6)
  const caster = add(2, true)
  const drawn = (...meshes: THREE.Mesh[]) => meshes.map((mesh) => drawnCopies(group, mesh))
  const tick = () => syncLinkedLevels(state, f.camera, 600)
  const glass = new THREE.MeshPhysicalMaterial({ transmission: 1 })
  const original = f.floor.material
  try {
    f.camera.position.set(0, 2, 0)
    f.camera.lookAt(0, 22, 0)
    tick()
    tick()
    expect(drawn(covered, pane, edge, gallery, caster)).toEqual([0, 0, 1, 1, 1])
    withDistanceCullSuspended(() => expect(drawn(covered, pane)).toEqual([1, 1]))
    expect(drawn(covered, pane)).toEqual([0, 0])
    useViewer.setState({ walkthroughMovement: 'drone' })
    tick()
    expect(drawn(covered, pane)).toEqual([1, 1])
    useViewer.setState({ walkthroughMovement: 'walk' })
    f.floor.material = glass
    tick()
    tick()
    expect(drawn(covered, pane)).toEqual([1, 1])
    f.floor.material = original
    f.floor.position.x = 12
    tick()
    tick()
    expect(drawn(covered, pane)).toEqual([1, 1])
    f.floor.position.x = 0
    tick()
    tick()
    expect(drawn(covered)).toEqual([0])
    f.floor.geometry.setDrawRange(0, 0)
    tick()
    tick()
    expect(drawn(covered, pane)).toEqual([1, 1])
  } finally {
    f.floor.material = original
    sceneRegistry.clear()
    tick()
    for (const mesh of [covered, edge, gallery, caster, pane]) mesh.material.dispose()
    geometry.dispose()
    glass.dispose()
    f.dispose()
  }
})

test('17 linked storeys gate whole enclosed packed draws independently and keep mixed gallery pages live', () => {
  const f = coveredSuite()
  const { nodes, upper, chair, keep, camera, mount, controller } = f
  const packed = (owners: string[], x: number) => {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.5, 0.5, 0.5).translate(x, 0.5, 0),
      new THREE.MeshStandardMaterial(),
    )
    mesh.geometry.computeBoundingBox()
    sceneRegistry.nodes.get(upper.id)!.add(mesh)
    return packedPage(mesh, owners, { roomId: 'zone_suite' })
  }
  const suite = packed([chair.id], 1)
  const mixed = packed([chair.id, keep[0]!.id], 2)
  const gallery = packed([chair.id], 10)
  const levels = Array.from({ length: 17 }, (_, i) =>
    LevelNode.parse({
      id: `level_link${i}`,
      height: 8,
      level: i + 2,
      instanceOf: { prototypeLevelId: upper.id, rotationDeg: i % 2 ? 90 : 0, mirrorAxis: 'x' },
    }),
  )
  const allNodes = withNodes(nodes, ...levels)
  loadBuilt(allNodes)
  const groups = levels.map((l, i) => mount(l, 22 + 8 * i))
  const state = createLinkedLevelSyncState(true)
  const tick = () => {
    syncLinkedLevels(state, camera, 800)
    controller.update(camera, allNodes)
  }
  const visible = (source: THREE.Mesh) => drawnCopies(groups[0]!, source)
  try {
    tick()
    expect(visible(suite)).toBe(0)
    expect(visible(mixed)).toBe(17)
    expect(visible(gallery)).toBe(17)
    expect(suite.layers.isEnabled(SCENE_LAYER)).toBe(false)
    const shadows = readShadowCacheStats().requests
    withDistanceCullSuspended(() => {
      expect(visible(suite)).toBe(17)
      expect(suite.layers.isEnabled(SCENE_LAYER)).toBe(true)
    })
    expect(visible(suite)).toBe(0)
    camera.position.y = 15
    tick()
    expect(visible(suite)).toBe(1)
    expect(suite.layers.isEnabled(SCENE_LAYER)).toBe(true)
    useViewer.setState({ hoveredId: chair.id })
    tick()
    expect(visible(suite)).toBe(17)
    useViewer.setState({ hoveredId: null, walkthroughMode: false })
    daylightUniforms.cameraOutside.value = 1
    camera.position.set(0, 65, 240)
    camera.lookAt(0, 65, 0)
    tick()
    expect(visible(suite)).toBe(0)
    expect(visible(mixed)).toBe(17)
    expect(visible(gallery)).toBe(17)
    expect(readShadowCacheStats().requests).toBe(shadows)
    useViewer.setState({ levelMode: 'solo' })
    tick()
    expect(suite.layers.isEnabled(SCENE_LAYER)).toBe(true)
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
    for (const mesh of [suite, mixed, gallery]) {
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
    f.dispose()
  }
})

test('a loose linked bathtub and an interior wall across a slab seam follow the physical storey', () => {
  const f = coveredSuite()
  const { chair, upper, camera, nodes, controller, floor } = f
  chair.asset.category = 'bathtubs'
  const link = LevelNode.parse({
    id: 'level_suite_copy',
    level: 2,
    height: 4,
    instanceOf: { prototypeLevelId: upper.id, rotationDeg: 90, mirrorAxis: 'z' },
  })
  const linked = f.mount(link, 28)
  const allNodes = withNodes(nodes, link)
  loadBuilt(allNodes)
  const obj = sceneRegistry.nodes.get(chair.id)! as THREE.Mesh
  obj.material = new THREE.MeshStandardMaterial()
  const trim = new THREE.Mesh(new THREE.BoxGeometry(2, 1.8, 0.1), new THREE.MeshStandardMaterial())
  trim.userData.nodeId = 'wall_suite'
  trim.position.y = 1
  floor.parent!.add(trim)
  const state = createLinkedLevelSyncState(true)
  const drawn = () => [obj, trim].map((mesh) => drawnCopies(linked, mesh))
  const tick = () => {
    controller.update(camera, allNodes)
    syncLinkedLevels(state, camera, 720)
  }
  try {
    tick()
    tick()
    expect(culled(chair)).toEqual([true])
    expect(drawn()).toEqual([0, 0])
    camera.position.y = 15
    tick()
    expect(culled(chair)).toEqual([false])
    expect(drawn()).toEqual([0, 0])
    floor.material.depthWrite = false
    tick()
    expect(drawn()).toEqual([1, 1])
    floor.material.depthWrite = true
    tick()
    expect(drawn()).toEqual([0, 0])
    camera.position.y = 27
    tick()
    expect(drawn()).toEqual([1, 1])
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
    trim.geometry.dispose()
    trim.material.dispose()
    obj.material.dispose()
    f.dispose()
  }
})
