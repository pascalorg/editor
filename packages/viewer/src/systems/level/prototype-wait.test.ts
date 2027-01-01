import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import { createLinkedLevelSyncState, syncLinkedLevels } from './linked-level-system'
import { PROTOTYPE_STALL_MS } from './prototype-wait'

let now = 0
let pending = 0
let clock: ReturnType<typeof spyOn>
let unregister = () => {}
let storey: THREE.Group

/** A floor of one wall, its linked copy, and the compiled pages of the floor. */
function tower() {
  const building = BuildingNode.parse({ id: 'building_a', children: ['level_a', 'level_b'] })
  const level = { parentId: building.id, height: 4 }
  const wall = WallNode.parse({ id: 'wall_a', parentId: 'level_a', start: [0, 0], end: [4, 0] })
  const proto = LevelNode.parse({ ...level, id: 'level_a', level: 0, children: [wall.id] })
  const link = LevelNode.parse({
    ...level,
    id: 'level_b',
    level: 1,
    children: [],
    instanceOf: { prototypeLevelId: proto.id, rotationDeg: 0, mirrorAxis: 'none' },
  })
  const nodes = Object.fromEntries([building, proto, link, wall].map((node) => [node.id, node]))
  useScene.setState({ nodes: nodes as Record<AnyNodeId, AnyNode>, dirtyNodes: new Set() })
  const root = new THREE.Group()
  const [protoRoot, linkRoot] = [proto, link].map(({ id, level }) => {
    const group = new THREE.Group()
    group.position.y = level * 4
    sceneRegistry.nodes.set(id, group)
    sceneRegistry.byType.level!.add(id)
    root.add(group)
    return group
  }) as [THREE.Group, THREE.Group]
  sceneRegistry.nodes.set(building.id, root)
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 0.2), new THREE.MeshStandardMaterial())
  protoRoot.add(mesh)
  const state = createLinkedLevelSyncState()
  let wakes = 0
  const tick = (capture = false) => {
    syncLinkedLevels(state, new THREE.PerspectiveCamera(), 900, () => wakes++, capture)
    let meshes = 0
    linkRoot.traverse((object) => {
      if ((object as THREE.Mesh).isMesh) meshes++
    })
    return meshes
  }
  return { tick, wall, woken: () => wakes }
}

beforeEach(() => {
  sceneRegistry.clear()
  now = 1000
  pending = 0
  storey = new THREE.Group()
  clock = spyOn(performance, 'now').mockImplementation(() => now)
  unregister = registerCompiledFrameSync({
    sync: () => {},
    settle: async () => {},
    pending: () => pending,
    storeyGroup: (id) => (id === 'level_a' ? storey : undefined),
  })
})

afterEach(() => {
  unregister()
  clock.mockRestore()
  sceneRegistry.clear()
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode>, dirtyNodes: new Set() })
})

test('a linked floor waits while its building loads, then shows all of it at once', () => {
  const { tick, woken } = tower()
  for (pending = 40; pending > 0; pending--) {
    expect(tick()).toBe(0)
    now += PROTOTYPE_STALL_MS * 0.9
  }
  expect(woken()).toBe(40)
  expect(tick()).toBe(1)
  expect(woken()).toBe(40)
})

test('compiler work that never ends, as under a moving camera, does not leave the floor empty', () => {
  const { tick } = tower()
  for (let elapsed = 0; elapsed < PROTOTYPE_STALL_MS; elapsed += 100, now += 100) {
    pending = 3 + ((elapsed / 100) % 4)
    expect(tick()).toBe(0)
  }
  expect(tick()).toBe(1)
  // Once shown, it stays, however much is queued.
  pending = 50
  expect(tick()).toBe(1)
})

test('a mark that no system clears does not leave the floor empty', () => {
  const { tick, wall } = tower()
  useScene.setState({ dirtyNodes: new Set([wall.id]) })
  expect(tick()).toBe(0)
  now += PROTOTYPE_STALL_MS
  expect(tick()).toBe(1)
  expect(useScene.getState().dirtyNodes.has(wall.id)).toBe(true)
})

test('what is built after the wait is shown too', () => {
  const { tick } = tower()
  pending = 1
  tick()
  now += PROTOTYPE_STALL_MS
  expect(tick()).toBe(1)
  storey.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()))
  expect(tick()).toBe(2)
})

test('a capture takes the floor as it is', () => {
  const { tick } = tower()
  pending = 1
  expect(tick(true)).toBe(1)
})
