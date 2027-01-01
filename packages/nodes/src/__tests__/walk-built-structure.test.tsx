import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  DoorNode,
  emitter,
  FenceGateNode,
  FenceNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  ShelfNode,
  SiteNode,
  sceneRegistry,
  useInteractive,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import type { ReactNode } from 'react'
import { mountStructure } from '../../../viewer/src/components/viewer/__tests__/compiled-walls'
import {
  LEVEL,
  mountLiveWalk,
  registerObject,
  registerStructure,
  setStorey,
  walkLane,
} from '../../../viewer/src/components/viewer/__tests__/walk-storey.fixture'
import {
  afterUnmount,
  frames,
  installWalkthroughHarness,
  settle,
} from '../../../viewer/src/components/viewer/__tests__/walkthrough-controller.fixture'
import {
  createWalkthroughInput,
  DoorAnimationSystem,
  pendingSceneBuildCount,
} from '../../../viewer/src/index'
import { GeometrySystem } from '../../../viewer/src/systems/geometry/geometry-system'
import { renderPlugin } from '../render'

installWalkthroughHarness()

/** Registers kinds as this package has them. The harness takes them back. */
function registerBuiltIn(...kinds: string[]) {
  for (const definition of renderPlugin.nodes!)
    if (kinds.includes(definition.kind)) nodeRegistry._register(definition)
}

/** The test renderer steps frames without moving their clock. */
function FrameClock() {
  useFrame(({ clock }, delta) => {
    clock.elapsedTime += delta
  }, -10)
  return null
}

/** A walk on a storey whose walls, doors and windows the compiler draws. */
async function mountCompiledWalk(children: AnyNode[], systems?: ReactNode) {
  const place = setStorey(children)
  const view = await mountStructure([], renderPlugin.nodes!)
  afterUnmount(view.close)
  await view.settle()
  const camera = await mountLiveWalk(() => {}, systems)
  return {
    camera,
    view,
    place,
    /** Edits the scene and lets the compiler and the colliders follow. */
    async edit(...nodes: AnyNode[]) {
      place(nodes)
      await view.settle()
      await settle(16)
    },
  }
}

for (const variant of [
  'every build settles',
  'another node never settles',
  'the scene root mounts after the walk started',
  'the scene root mounts and the wall builds between two frames',
  'item models keep settling',
] as const) {
  test(`live: walls that build after the walk started block the player (${variant})`, async () => {
    const settling = variant === 'item models keep settling'
    const stalled = variant !== 'every build settles' && !settling
    const rootLater = variant.startsWith('the scene root mounts')
    const site = SiteNode.parse({ id: 'site_late', children: ['building_late'] })
    const building = BuildingNode.parse({
      id: 'building_late',
      parentId: site.id,
      children: ['level_late'],
    })
    const level = LevelNode.parse({ id: 'level_late', parentId: building.id, height: 3 })
    const wall = WallNode.parse({ parentId: level.id, start: [1, -2], end: [1, 2], height: 3 })
    // Nothing builds a ceiling in this test, so it stays pending for good.
    const ceiling = CeilingNode.parse({
      parentId: level.id,
      polygon: [
        [-3, -3],
        [-2, -3],
        [-2, -2],
      ],
    })
    // Items hold their dirty mark until their model loads; these load one after another.
    const items = Array.from({ length: settling ? 12 : 0 }, (_, index) =>
      ItemNode.parse({
        parentId: level.id,
        position: [-2, 0, index - 6],
        asset: { id: 'chair', name: 'Chair', category: 'seating', thumbnail: '', src: '/c.glb' },
      }),
    )
    level.children = [wall.id, ...(stalled ? [ceiling.id] : []), ...items.map((item) => item.id)]
    const mountGraph = () => {
      for (const node of [site, building, level]) registerObject(node)
    }
    let now = 0
    spyOn(performance, 'now').mockImplementation(() => now)
    registerStructure('wall')
    const camera = await mountLiveWalk(() => {
      const nodes = [site, building, level, wall, ...(stalled ? [ceiling] : []), ...items]
      useScene
        .getState()
        .setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), [site.id])
      if (!rootLater) mountGraph()
    })
    const buildWall = async () => {
      const view = await mountStructure([], renderPlugin.nodes!)
      afterUnmount(view.close)
      await view.settle()
      expect(view.compiler.standIns.get(wall.id)?.children).toHaveLength(0)
      expect(useScene.getState().dirtyNodes.has(wall.id)).toBe(false)
    }
    if (rootLater) {
      // Before the graph mounts the count reads 1, the same as the ceiling left pending later.
      expect(pendingSceneBuildCount()).toBe(1)
      mountGraph()
      if (variant === 'the scene root mounts after the walk started') {
        await settle(2)
      } else {
        // No frame sees the graph before the wall is built: the count goes from 1 to 1.
        await buildWall()
        expect(pendingSceneBuildCount()).toBe(1)
      }
    }
    if (useScene.getState().dirtyNodes.has(wall.id)) {
      expect(pendingSceneBuildCount()).toBe(1 + (stalled ? 1 : 0) + items.length)
      await buildWall()
    }
    await settle(2)
    if (stalled) {
      now += 1500
      await settle(2)
    }
    // A model loads every 400 ms, too soon for the count to stall, and two are still loading
    // as the player walks.
    for (const item of items.slice(0, -2)) {
      now += 400
      useScene.getState().clearDirty(item.id)
      await settle(1)
    }
    expect(pendingSceneBuildCount()).toBe((stalled ? 1 : 0) + (settling ? 2 : 0))
    createWalkthroughInput().setMove(1, 0)
    await frames(90)
    expect(camera.position.x).toBeGreaterThan(0.3)
    expect(camera.position.x).toBeLessThan(0.9)
  })
}

test('moves operable casement window collider with the compiled window, there and back', async () => {
  const win = WindowNode.parse({
    id: 'window_casement_move',
    parentId: LEVEL,
    windowType: 'casement',
    width: 1.2,
    height: 2.0,
    position: [0, 1.0, -2],
  })
  const { camera, view, edit } = await mountCompiledWalk([win])
  expect(sceneRegistry.nodes.get(win.id)?.children).toHaveLength(0)
  expect(view.compiler.identity.nodes.get(win.id)?.size).toBeGreaterThan(0)
  await edit(WindowNode.parse({ ...win, position: [3, 1.0, -2] }))
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.9)
  await edit(win)
  expect(await walkLane(camera, 3)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.9)
})

test('moves, hides, and shows a standalone door collider, also when it is published late', async () => {
  const door = DoorNode.parse({
    id: 'door_standalone_move',
    parentId: LEVEL,
    doorType: 'hinged',
    width: 1.0,
    height: 2.1,
    position: [0, 1.05, -2],
  })
  const { camera, view, place, edit } = await mountCompiledWalk([door])
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)

  // Moved without a host wall that is built again.
  const moved = DoorNode.parse({ ...door, position: [3, 1.05, -2] })
  await edit(moved)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.8)

  await edit(DoorNode.parse({ ...moved, visible: false }))
  expect(await walkLane(camera, 3)).toBeLessThan(-2.3)

  // The scene shows it frames before the compiler does.
  place([moved])
  await settle(6)
  await view.settle()
  await settle(15)
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.8)
})

test('restores operable window collider when the compiler publishes it after the scene shows it', async () => {
  const win = WindowNode.parse({
    id: 'window_delayed_vis',
    parentId: LEVEL,
    windowType: 'casement',
    width: 1.2,
    height: 2.0,
    position: [0, 1.0, -2],
  })
  const { camera, view, place, edit } = await mountCompiledWalk([win])
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.85)
  await edit(WindowNode.parse({ ...win, visible: false }))
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)

  place([win])
  await settle(8)
  await view.settle()
  await settle(15)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.85)
})

test('compiled walls block the walker, and their door as long as it is closed', async () => {
  const wall = WallNode.parse({
    id: 'wall_compiled',
    parentId: LEVEL,
    start: [-4, -2],
    end: [4, -2],
    height: 3,
    children: ['door_compiled'],
  })
  const door = DoorNode.parse({
    id: 'door_compiled',
    parentId: wall.id,
    wallId: wall.id,
    doorType: 'hinged',
    width: 1.0,
    height: 2.1,
    position: [4, 1.05, 0],
  })
  const { camera, view } = await mountCompiledWalk(
    [wall, door],
    <>
      <FrameClock />
      <DoorAnimationSystem />
    </>,
  )
  const swing = async (from: number, to: number) => {
    const swinging = {
      field: 'swingAngle',
      startedAt: null,
      durationMs: 100,
      persist: false,
    } as const
    useInteractive.getState().startDoorAnimation(door.id, { ...swinging, from, to })
    await frames(12)
    expect(useInteractive.getState().doorAnimations[door.id]).toBeUndefined()
    await view.settle()
    await frames(2)
  }
  for (const { id } of [wall, door]) {
    expect(sceneRegistry.nodes.get(id)?.children).toHaveLength(0)
    expect(view.compiler.identity.nodes.get(id)?.size).toBeGreaterThan(0)
  }
  expect(await walkLane(camera, 2.5)).toBeGreaterThan(-1.8)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)
  await swing(0, Math.PI / 2)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  // The opening is in the wall, and nowhere else.
  expect(await walkLane(camera, 2.5)).toBeGreaterThan(-1.8)
  await swing(Math.PI / 2, 0)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)
})

test('a fence gate is walked into until it is open, and the ground is taken again once', async () => {
  const site = SiteNode.parse({ id: 'site_gate', children: ['level_gate'] })
  const level = LevelNode.parse({ id: 'level_gate', parentId: site.id })
  const fence = FenceNode.parse({
    id: 'fence_walk',
    parentId: level.id,
    start: [-3, -2],
    end: [3, -2],
    children: ['fence-gate_walk'],
  })
  const gate = FenceGateNode.parse({
    id: 'fence-gate_walk',
    parentId: fence.id,
    center: 3,
    width: 1.4,
  })
  const shelf = ShelfNode.parse({ id: 'shelf_gate', parentId: level.id })
  level.children = [fence.id, shelf.id]
  const nodes = [site, level, fence, gate, shelf]
  registerBuiltIn('fence', 'fence-gate', 'shelf')
  const { default: GateSystem } = (await nodeRegistry
    .get('fence-gate')!
    .system!.module()) as unknown as { default: () => null }
  let now = 0
  spyOn(performance, 'now').mockImplementation(() => now)
  let settled = 0
  const onSettled = () => {
    settled += 1
  }
  emitter.on('mechanism:settled', onSettled)
  afterUnmount(() => emitter.off('mechanism:settled', onSettled))
  const camera = await mountLiveWalk(
    () => {
      useScene
        .getState()
        .setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), [site.id])
      for (const node of nodes) {
        const root = registerObject(node)
        if (node === shelf) {
          root.position.set(8, 0, 8)
          root.updateMatrixWorld(true)
        }
      }
    },
    <>
      <GateSystem />
      <GeometrySystem />
    </>,
  )
  const gateRoot = sceneRegistry.nodes.get(gate.id)!
  expect(gateRoot.children.length).toBeGreaterThan(0)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.9)

  const taken = spyOn(sceneRegistry.nodes.get(shelf.id)!, 'updateWorldMatrix')
  const swing = async (on: boolean) => {
    settled = 0
    taken.mockClear()
    const poses = new Set<unknown>()
    useInteractive.getState().setMechanism(gate.id, on)
    for (let frame = 0; frame < 60 && !settled; frame++) {
      expect(taken).toHaveBeenCalledTimes(0)
      poses.add(gateRoot.children[0])
      now += 1000 / 60
      await settle(1)
    }
    expect(settled).toBe(1)
    expect(poses.size).toBeGreaterThan(20)
    await settle(16)
    expect(taken.mock.calls.length).toBeGreaterThan(0)
  }
  await swing(true)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  await swing(false)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.9)
})
