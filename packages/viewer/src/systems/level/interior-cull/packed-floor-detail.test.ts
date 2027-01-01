import { expect, test } from 'bun:test'
import * as core from '@pascal-app/core'
import { type AnyNode, LevelNode, sceneRegistry, useScene } from '@pascal-app/core'
import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../../lib/layers'
import useViewer from '../../../store/use-viewer'
import { createLinkedLevelSyncState, syncLinkedLevels } from '../linked-level-system'
import {
  isolateCullTests,
  loadBuilt,
  makeItem,
  makeRoom,
  rect,
  withNodes,
} from './__tests__/cull-scene.fixture'
import { coveredSuite, drawnCopies, packedPage } from './__tests__/walk-scene.fixture'
import { isBelowSlabFurnishing, isStaticFurnishing } from './furnishings'
import { packedFloorDetail } from './packed-floor-detail'
import { withDistanceCullSuspended } from './suspension'

isolateCullTests()

test('two suite wings can share an indexed or instanced page across an open atrium', () => {
  const f = coveredSuite()
  const { camera, controller, upper, chair, slab } = f
  const strip = (left: number, right: number) => rect(left, -3, right, 3)
  const west = makeRoom('zone_suite', upper.id, strip(-4, -1), { name: 'West suite' })
  const east = makeRoom('zone_east', upper.id, strip(1, 4), { name: 'East suite' })
  const voidZone = makeRoom('zone_void', upper.id, strip(-1, 1), {
    name: 'Atrium',
    enclosureStatus: 'open',
  })
  const tub = makeItem('item_tub', upper.id, [1, 1, 1], { position: [2, 0.6, 0] })
  tub.asset.category = 'bathtubs'
  const link = LevelNode.parse({
    id: 'level_mirror',
    level: 2,
    height: 4,
    instanceOf: { prototypeLevelId: upper.id, rotationDeg: 90, mirrorAxis: 'x' },
  })
  const linked = f.mount(link, 24)
  const cut = { ...slab, holes: [strip(-1, 1)] }
  const nodes = withNodes(f.nodes, west, east, voidZone, tub, link, cut)
  loadBuilt(nodes)
  const level = sceneRegistry.nodes.get(upper.id)!
  const base = new THREE.BoxGeometry(0.6, 0.6, 0.6)
  const parts = [-2, 2].map((x) => base.clone().translate(x, 0.7, 0))
  const merged = new THREE.Mesh(mergeGeometries(parts), new THREE.MeshStandardMaterial())
  merged.geometry.computeBoundingBox()
  const repeated = new THREE.InstancedMesh(base, new THREE.MeshStandardMaterial(), 3)
  repeated.count = 2
  repeated.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-2, 0.7, 0))
  repeated.setMatrixAt(1, new THREE.Matrix4().makeTranslation(2, 0.7, 0))
  repeated.computeBoundingBox()
  const owners = [chair.id, tub.id]
  const ranges = owners.map((nodeId, i) => ({
    nodeId,
    partId: 'body',
    address: nodeId,
    start: i * 36,
    count: 36,
  }))
  for (const mesh of [merged, repeated]) {
    packedPage(mesh, owners, {
      roomId: west.id,
      templateRanges: ranges,
      instanceOwners: ranges,
    })
    mesh.castShadow = true
    level.add(mesh)
  }
  const state = createLinkedLevelSyncState(true)
  const tick = () => {
    controller.update(camera, useScene.getState().nodes)
    syncLinkedLevels(state, camera, 720)
  }
  const visible = () => [merged, repeated].map((mesh) => mesh.layers.isEnabled(SCENE_LAYER))
  const linkedVisible = () => [merged, repeated].map((mesh) => drawnCopies(linked, mesh))
  try {
    tick()
    expect(visible()).toEqual([false, false])
    expect(linkedVisible()).toEqual([0, 0])
    expect(merged.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    withDistanceCullSuspended(() => {
      expect(visible()).toEqual([true, true])
      expect(linkedVisible()).toEqual([1, 2])
    })
    useViewer.setState({ hoveredId: tub.id })
    tick()
    expect(visible()).toEqual([true, true])
    expect(linkedVisible()).toEqual([1, 2])
    useViewer.setState({ hoveredId: null })
    camera.position.y = 16
    tick()
    expect(visible()).toEqual([true, true])
    expect(linkedVisible()).toEqual([1, 2])
    camera.position.y = 5
    camera.position.x = 9
    tick()
    expect(visible()).toEqual([true, true]) // west projects into the void
    camera.position.x = 0
    useViewer.setState({ walkthroughMode: false })
    daylightUniforms.cameraOutside.value = 1
    tick()
    expect(visible()).toEqual([false, false])
    expect(linkedVisible()).toEqual([0, 0])
    camera.position.set(0, 14, 230)
    camera.lookAt(0, 14, 0)
    tick()
    expect(visible()).toEqual([true, true]) // never use the new proof for distance alone
    camera.position.set(0, 5, 0)
    camera.lookAt(0, 14, 0)
    useViewer.setState({ walkthroughMode: true })
    repeated.setMatrixAt(1, new THREE.Matrix4().makeTranslation(0, 0.7, 0))
    repeated.instanceMatrix.needsUpdate = true
    tick()
    expect(visible()).toEqual([false, true])
    const gallery = makeRoom('zone_cut', upper.id, strip(2.1, 2.4), { name: 'Atrium gallery' })
    useScene.setState({ nodes: withNodes(nodes, gallery) })
    tick()
    expect(visible()).toEqual([true, true])
    expect(linkedVisible()).toEqual([1, 2])
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
    for (const mesh of [merged, repeated]) {
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
    for (const part of parts) part.dispose()
    repeated.dispose()
    f.dispose()
  }
})

test('Walk below a duplex or sky restaurant requires a complete projection, even without rooms', () => {
  const f = coveredSuite()
  const { controller, camera, chair, upper, slab, nodes } = f
  const level = sceneRegistry.nodes.get(upper.id)!
  const loose = sceneRegistry.nodes.get(chair.id)!
  loose.position.set(1, 7.95, 0)
  const part = new THREE.BoxGeometry(0.5, 0.5, 0.5)
  const merged = new THREE.Mesh(
    mergeGeometries([0.45, 7.95].map((y) => part.clone().translate(1, y, 0))),
    new THREE.MeshBasicMaterial(),
  )
  const repeated = new THREE.InstancedMesh(part, new THREE.MeshBasicMaterial(), 2)
  repeated.setMatrixAt(0, new THREE.Matrix4().makeTranslation(1, 0.45, 0))
  repeated.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1, 7.95, 0))
  repeated.computeBoundingBox()
  merged.geometry.computeBoundingBox()
  for (const mesh of [merged, repeated]) {
    packedPage(mesh, [chair.id], {
      templateRanges: [
        { start: 0, count: 36 },
        { start: 36, count: 36 },
      ],
    })
    level.add(mesh)
  }
  const visible = () => [loose, merged, repeated].map((mesh) => mesh.layers.isEnabled(SCENE_LAYER))
  const tick = (input: Record<string, AnyNode>) => {
    level.updateWorldMatrix(true, true)
    controller.update(camera, input)
    controller.update(camera, input)
  }
  try {
    for (const [height, name] of [
      [14, 'Duplex'],
      [193, 'Al Muntaha'],
    ] as const) {
      level.position.y = height
      const input = { ...nodes, [upper.id]: { ...upper, height: 7, name } }
      if (height === 193)
        for (const [id, node] of Object.entries(input))
          if (node.type === 'zone' && node.parentId === upper.id) delete input[id]
      camera.position.set(1, 1.6, 0)
      camera.lookAt(1, height, 0)
      useViewer.setState({ walkthroughMode: true, walkthroughMovement: 'walk' })
      tick(input)
      expect(visible()).toEqual([false, false, false])
      withDistanceCullSuspended(() => expect(visible()).toEqual([true, true, true]))
      // The void is wholly inside the projected hull. Corner-only tests miss it.
      tick({
        ...input,
        [slab.id]: {
          ...slab,
          holes: [rect(0.98, -0.02, 1.02, 0.02)],
        },
      })
      expect(visible()).toEqual([true, true, true])
      tick(input)
      expect(visible()).toEqual([false, false, false])
      useViewer.setState({ walkthroughMode: false })
      daylightUniforms.cameraOutside.value = 1
      tick(input)
      expect(visible()).toEqual([true, true, true])
      camera.position.set(1, height, 200)
      camera.lookAt(1, height, 0)
      tick(input)
      expect(visible()).toEqual([true, true, true])
    }
  } finally {
    merged.geometry.dispose()
    merged.material.dispose()
    repeated.dispose()
    repeated.material.dispose()
    part.dispose()
    f.dispose()
  }
})

test('mixed interactive pages require Walk below a live opaque slab and every placement', () => {
  const f = coveredSuite()
  const { chair, upper, floor, camera, controller } = f
  const lamp = makeItem('item_switch', upper.id)
  lamp.asset.category = 'table-lamps'
  lamp.asset.interactive = { controls: [{ kind: 'toggle' }], effects: [] }
  const sink = makeItem('item_basin', upper.id)
  sink.asset.category = 'sinks'
  sink.asset.interactive = { controls: [], effects: [{ kind: 'animation', clips: { on: 'tap' } }] }
  const nodes = withNodes(f.nodes, lamp, sink)
  const mesh = packedPage(
    new THREE.InstancedMesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshBasicMaterial(), 3),
    [chair.id, lamp.id, sink.id],
  )
  floor.parent!.add(mesh)
  const move = (x: number) => {
    for (let i = 0; i < 3; i++)
      mesh.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i === 2 ? x : i - 1, 1, 0))
    mesh.instanceMatrix.needsUpdate = true
    mesh.computeBoundingBox()
  }
  const visible = () => {
    controller.update(camera, nodes)
    return mesh.layers.isEnabled(SCENE_LAYER)
  }
  try {
    move(1)
    expect(isStaticFurnishing(lamp, upper.id, nodes)).toBe(false)
    expect(isBelowSlabFurnishing(sink, upper.id, nodes)).toBe(false)
    expect(packedFloorDetail(mesh, upper.id, nodes)).toMatchObject({
      floorOnly: true,
      belowOnly: true,
    })
    expect(visible()).toBe(false)
    core.setItemAnimationActive(sink.id, true)
    expect(visible()).toBe(true)
    core.setItemAnimationActive(sink.id, false)
    expect(visible()).toBe(false)
    floor.material.transparent = true
    expect(visible()).toBe(true)
    floor.material.transparent = false
    camera.position.y = 6
    expect(visible()).toBe(true)
    camera.position.y = 5
    useViewer.setState({ walkthroughMovement: 'drone' })
    expect(visible()).toBe(true)
    useViewer.setState({ walkthroughMode: false, walkthroughMovement: 'walk' })
    daylightUniforms.cameraOutside.value = 1
    expect(visible()).toBe(true)
    useViewer.setState({ walkthroughMode: true })
    expect(visible()).toBe(false)
    move(8)
    expect(visible()).toBe(true)
    move(1)
    mesh.userData.dynamicPart = true
    expect(visible()).toBe(true)
  } finally {
    core.setItemAnimationActive(sink.id, false)
    mesh.dispose()
    mesh.material.dispose()
    mesh.geometry.dispose()
    f.dispose()
  }
})

test('below-slab furnishing allowlist excludes architecture, large owners and moving leaves', () => {
  const f = coveredSuite()
  const { upper, chair, nodes } = f
  const accepts = (node: AnyNode) => isBelowSlabFurnishing(node, upper.id, nodes, true)
  try {
    for (const category of ['plant', 'showers', 'dining-tables', 'stools', 'counters', 'light'])
      expect(accepts({ ...chair, asset: { ...chair.asset, category } })).toBe(true)
    for (const category of ['railing', 'structure', 'door', 'window', 'curtain-wall', 'shell'])
      expect(accepts({ ...chair, asset: { ...chair.asset, category } })).toBe(false)
    for (const role of [
      'facade',
      'structural',
      'shell',
      'animated-leaf',
      'atrium',
      'curtain-wall',
      'exterior',
    ])
      expect(accepts({ ...chair, metadata: { role } })).toBe(false)
    expect(accepts({ ...chair, transversal: 'structure' })).toBe(false)
    expect(accepts({ ...chair, asset: { ...chair.asset, dimensions: [5.001, 1, 1] } })).toBe(false)
    expect(accepts(f.slab)).toBe(false)
  } finally {
    f.dispose()
  }
})
