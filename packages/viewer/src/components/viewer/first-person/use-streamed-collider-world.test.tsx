import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  BuildingNode,
  ColumnNode,
  DoorNode,
  elementBaseKind,
  emitter,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { createRef } from 'react'
import { Box3, BoxGeometry, Group, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { registerCompiledFrameSync } from '../../../lib/compiled-frame-sync'
import { flushAfterViewerFrame } from '../../../lib/frame-demand'
import { holdLiveFrame } from '../../../lib/live-frame-hold'
import { notifyNodeGeometryRebuilt } from '../../../systems/geometry/geometry-rebuild-notifications'
import { presentLevelsForCapture } from '../../../systems/level/level-utils'
import { notifyWallRebuilt } from '../../../systems/wall/wall-rebuild-notifications'
import { createNearbyMechanisms } from './nearby-mechanisms'
import { useMechanismColliders } from './use-mechanism-colliders'
import { useStreamedColliderWorld } from './use-streamed-collider-world'

const door = DoorNode.parse({ id: 'door_front', width: 1, height: 2.1 })
const column = ColumnNode.parse({ id: 'column_far' })
let restoreRegistry: () => void
/** What the compiler still has to publish. */
let building = 0
let stopBuilds: () => void

const register = (node: AnyNode, at: [number, number, number], solid?: Mesh) => {
  const group = new Group()
  group.position.set(...at)
  if (solid) group.add(solid)
  group.updateMatrixWorld(true)
  sceneRegistry.nodes.set(node.id, group)
  sceneRegistry.byType[node.type]!.add(node.id)
}
const show = (...nodes: AnyNode[]) =>
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: nodes.map(({ id }) => id),
  } as never)

beforeEach(() => {
  building = 0
  stopBuilds = registerCompiledFrameSync({
    sync() {},
    settle: async () => {},
    pending: () => building,
  })
  restoreRegistry = nodeRegistry._snapshot()
  for (const kind of ['door', 'column'] as const)
    nodeRegistry._register({
      kind,
      elementBase: Boolean(elementBaseKind(kind)),
      schemaVersion: elementBaseKind(kind)?.version ?? 1,
      category: 'structure',
      capabilities: {},
      extensions: { 'pascal:viewer': { opens: kind === 'door' || undefined } },
    } as unknown as AnyNodeDefinition)
  register(door, [0, 1.05, 0])
  register(column, [10, 1, 0], new Mesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial()))
  useScene.setState({ dirtyNodes: new Set() } as never)
  show(door, column)
})

afterEach(() => {
  stopBuilds()
  useInteractive.setState({ doors: {} })
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() } as never)
})

const FOCUS = new Vector3(0, 1.65, -3)
const focus = () => FOCUS
const onTimeout = () => {}

async function walk() {
  const body = createRef<null>()
  const nearby = createNearbyMechanisms()
  let now!: ReturnType<typeof useStreamedColliderWorld>
  let leaves: Mesh[] = []
  function Walk() {
    const { colliders, openingMeshes } = useMechanismColliders({
      active: true,
      engine: null,
      nearby,
      body,
      focus,
    })
    leaves = openingMeshes
    now = useStreamedColliderWorld({
      active: true,
      engine: null,
      body,
      focus,
      isUnplaced: () => false,
      mechanisms: colliders,
      onTimeout,
    })
    return null
  }
  let renderer!: Awaited<ReturnType<typeof create>>
  await act(async () => {
    renderer = await create(<Walk />)
  })
  const pass = (count: number) => act(async () => renderer.advanceFrames(count, 0.016))
  await pass(2)
  return {
    pass,
    unmount: () => act(async () => renderer.unmount()),
    ground: () => now.ground,
    /** Whether something stops a walk straight through the doorway, or into the column. */
    blocked: (x: number) =>
      new Raycaster(new Vector3(x, 1, -3), new Vector3(0, 0, 1)).intersectObjects(
        [...(now.ground.world()?.meshes ?? []), ...leaves.filter((mesh) => mesh.visible)],
        false,
      ).length > 0,
  }
}

test('a door that lands moves its own solid, and the house keeps the one it has', async () => {
  const { blocked, ground, pass, unmount } = await walk()
  try {
    const house = ground().world()
    expect(house).not.toBeNull()
    expect([blocked(0), blocked(10)]).toEqual([true, true])
    for (const [swingAngle, shut] of [
      [Math.PI / 2, false],
      [0, true],
    ] as const) {
      await act(async () => {
        useInteractive.getState().setDoorOpenState(door.id, { swingAngle })
        // As the landing does: the door's own node is to be built again when the event comes.
        useScene.setState({ dirtyNodes: new Set([door.id]) } as never)
        emitter.emit('door:animation-completed', { doorId: door.id })
      })
      expect([blocked(0), blocked(10)]).toEqual([shut, true])
      useScene.setState({ dirtyNodes: new Set() } as never)
      await pass(3)
      expect([blocked(0), blocked(10)]).toEqual([shut, true])
      // Taking the house again held the frame of the landing, and the one its node was built in.
      expect(ground().world()).toBe(house)
      expect(ground().isStale()).toBe(false)
    }
  } finally {
    await unmount()
  }
  expect(ground().world()).toBeNull()
})

test('a structure moved during a walk blocks where it stands now, whatever lands after it', async () => {
  const { blocked, ground, pass, unmount } = await walk()
  try {
    // The scene has the edit first. What draws it is built some frames later.
    building = 1
    show(door, { ...column, position: [5, 1, 0] } as AnyNode)
    await pass(3)
    expect(ground().isStale()).toBe(true)
    const object = sceneRegistry.nodes.get(column.id)!
    object.position.x = 5
    object.updateMatrixWorld(true)
    building = 0
    flushAfterViewerFrame()
    expect(ground().isStale()).toBe(true)
    flushAfterViewerFrame()
    await pass(3)
    emitter.emit('door:animation-completed', { doorId: door.id })
    await pass(3)
    expect(ground().isStale()).toBe(false)
    expect([blocked(5), blocked(10), blocked(0)]).toEqual([true, false, true])
  } finally {
    await unmount()
  }
})

test('a door is solid from the frame it is there to the one it is deleted in', async () => {
  const { blocked, pass, unmount } = await walk()
  const added = DoorNode.parse({ id: 'door_added', width: 1, height: 2.1 })
  try {
    // Builds that go on for long hold back the house, and not the doors.
    building = 1
    show(column)
    await pass(1)
    expect([blocked(0), blocked(10)]).toEqual([false, true])
    show(added, column)
    register(added, [4, 1.05, 0])
    await pass(1)
    expect([blocked(0), blocked(4), blocked(10)]).toEqual([false, true, true])
  } finally {
    await unmount()
  }
})

test('a walk without any ground still waits for an edit to settle before it gets some', async () => {
  sceneRegistry.clear()
  show()
  const { blocked, ground, pass, unmount } = await walk()
  try {
    expect(ground().world()).toBeNull()
    expect(ground().isStale()).toBe(false)
    building = 1
    show(door, column)
    register(door, [0, 1.05, 0])
    await pass(3)
    expect(ground().isStale()).toBe(true)
    register(column, [10, 1, 0], new Mesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial()))
    await pass(3)
    // The column is there, and the builds that the edit asked for are not.
    expect(ground().world()).toBeNull()
    building = 0
    flushAfterViewerFrame()
    expect(ground().world()).toBeNull()
    flushAfterViewerFrame()
    await pass(1)
    expect(ground().world()).not.toBeNull()
    expect(ground().isStale()).toBe(false)
    expect([blocked(0), blocked(10)]).toEqual([true, true])
  } finally {
    await unmount()
  }
})

test('an opening that moves leaves the rest of the ground to walk on until its wall is built', async () => {
  nodeRegistry._register({
    ...nodeRegistry.get('door'),
    walkCollisionStrip: () => ({ host: 'wall_front', x: 0, z: 0, nx: 0, nz: 1, depth: 1 }),
  } as unknown as AnyNodeDefinition)
  const { ground, pass, unmount } = await walk()
  const [far, near] = [new Vector3(0, 1, -3), new Vector3(0, 1, -1.2)]
  const towards = () => {
    const velocity = new Vector3(1, 0, 400)
    ground().constrain(far, velocity, 0.25, 0.016)
    return velocity.toArray()
  }
  try {
    const house = ground().world()
    building = 1
    useScene.getState().updateNode(door.id, { position: [1, 1.05, 0] })
    await pass(3)
    // Nothing can be used, and who is away from the wall walks on, as far as the wall.
    expect(ground().isStale()).toBe(true)
    expect([ground().isClear(far, 0.25), ground().isClear(near, 0.25)]).toEqual([true, false])
    expect(towards()).toEqual([1, 0, 0])
    const release = holdLiveFrame()
    expect(ground().isClear(far, 0.25)).toBe(false)
    release()
    expect(ground().world()).toBe(house)

    building = 0
    flushAfterViewerFrame()
    flushAfterViewerFrame()
    await pass(3)
    expect(ground().isStale()).toBe(false)
    expect(ground().isClear(far, 0.25)).toBe(false)
    expect(towards()).toEqual([1, 0, 400])
  } finally {
    await unmount()
  }
})

test('a capture that holds the picture keeps the ground that is there, and nobody steps on', async () => {
  const { blocked, ground, pass, unmount } = await walk()
  const release = holdLiveFrame()
  try {
    const house = ground().world()
    const object = sceneRegistry.nodes.get(column.id)!
    object.position.x = 5
    object.updateMatrixWorld(true)
    emitter.emit('mechanism:settled', { nodeId: column.id })
    await pass(3)
    expect(ground().world()).toBe(house)
    expect(ground().canStep(0.25)).toBe(false)
    release()
    await pass(3)
    expect([blocked(5), blocked(10)]).toEqual([true, false])
    expect(ground().canStep(0.25)).toBe(true)
  } finally {
    release()
    await unmount()
  }
})

test('B1: an unrelated empty support request while a replacement build is pending never releases the edit gate', async () => {
  let workerStarts = 0
  let rejectWorker: ((err: Error) => void) | undefined
  const fakeEngine = {
    compiler: {
      workers: undefined as { run: () => Promise<unknown>; dispose: () => void } | undefined,
    },
    frameBudget: { tryStart: () => true, hasTime: () => true, remaining: () => 16 },
    onFrame: undefined,
    residency: undefined,
  }
  const bodyGroup = new Group()
  bodyGroup.position.copy(FOCUS)
  const body = { current: { group: bodyGroup, wake: () => {} } } as unknown as ReturnType<
    typeof createRef<null>
  >
  const nearby = createNearbyMechanisms()
  let now!: ReturnType<typeof useStreamedColliderWorld>
  function WalkWithWorker() {
    const { colliders } = useMechanismColliders({
      active: true,
      engine: null,
      nearby,
      body,
      focus,
    })
    now = useStreamedColliderWorld({
      active: true,
      engine: fakeEngine as never,
      body,
      focus,
      isUnplaced: () => false,
      mechanisms: colliders,
      onTimeout,
    })
    return null
  }
  let renderer!: Awaited<ReturnType<typeof create>>
  await act(async () => {
    renderer = await create(<WalkWithWorker />)
  })
  const pass = (count: number) => act(async () => renderer.advanceFrames(count, 0.016))
  try {
    // Install initial ground synchronously before enabling the stalled worker.
    await pass(2)
    expect(now.ground.isStale()).toBe(false)
    // Switch to a stalled worker for the replacement ground after an edit.
    fakeEngine.compiler.workers = {
      run: () => {
        workerStarts++
        return new Promise((_resolve, reject) => {
          rejectWorker = reject
        })
      },
      dispose: () => {},
    }
    show(door, { ...column, position: [5, 1, 0] } as AnyNode)
    flushAfterViewerFrame()
    flushAfterViewerFrame()
    await pass(2)
    expect(workerStarts).toBeGreaterThan(0)
    expect(now.ground.isInstalled()).toBe(false)
    expect(now.ground.isStale()).toBe(true)
    // Issue an unrelated empty support request far away so `stream.building` drops to false.
    const farSupport = new Box3(new Vector3(500, 0, 500), new Vector3(505, 5, 505))
    now.ground.stream()?.acquireSupport(farSupport, 1)
    await pass(1)
    // Replacement ground is still not installed -> gate MUST remain stale.
    expect(now.ground.isInstalled()).toBe(false)
    expect(now.ground.isStale()).toBe(true)
  } finally {
    rejectWorker?.(new Error('teardown'))
    await act(async () => renderer.unmount())
  }
})

test('B3 (two-worker): older door-edit worker publishing after an unrelated column rebuild keeps gate closed until fresh worker publishes', async () => {
  nodeRegistry._register({
    ...nodeRegistry.get('door'),
    walkCollisionStrip: () => ({ host: 'wall_front', x: 0, z: 0, nx: 0, nz: 1, depth: 1 }),
  } as unknown as AnyNodeDefinition)
  const pendingJobs: Array<() => void> = []
  const fakeEngine = {
    compiler: {
      workers: undefined as
        | { run: (req: unknown) => Promise<unknown>; dispose: () => void }
        | undefined,
    },
    frameBudget: { tryStart: () => true, hasTime: () => true, remaining: () => 16 },
    onFrame: undefined,
    residency: undefined,
  }
  const bodyGroup = new Group()
  bodyGroup.position.copy(FOCUS)
  const body = { current: { group: bodyGroup, wake: () => {} } } as unknown as ReturnType<
    typeof createRef<null>
  >
  const nearby = createNearbyMechanisms()
  let now!: ReturnType<typeof useStreamedColliderWorld>
  function WalkTwoWorkers() {
    const { colliders } = useMechanismColliders({
      active: true,
      engine: null,
      nearby,
      body,
      focus,
    })
    now = useStreamedColliderWorld({
      active: true,
      engine: fakeEngine as never,
      body,
      focus,
      isUnplaced: () => false,
      mechanisms: colliders,
      onTimeout,
    })
    return null
  }
  let renderer!: Awaited<ReturnType<typeof create>>
  await act(async () => {
    renderer = await create(<WalkTwoWorkers />)
  })
  const pass = (count: number) => act(async () => renderer.advanceFrames(count, 0.016))
  const hitAtColumn = () =>
    new Raycaster(new Vector3(0, 1, -3), new Vector3(0, 0, 1)).intersectObjects(
      now.ground.world()?.meshes ?? [],
      false,
    ).length
  try {
    // Initial ground: column is at x = 10, so forward ray at x = 0 sees 0 hits.
    await pass(2)
    expect(now.ground.isStale()).toBe(false)
    expect(hitAtColumn()).toBe(0)

    // Enable stalled worker that falls back to sync BVH once released.
    fakeEngine.compiler.workers = {
      run: () =>
        new Promise((_resolve, reject) => {
          pendingJobs.push(() => reject(new Error('fallback-sync')))
        }),
      dispose: () => {},
    }

    // Start a door edit and settle it so the older worker begins building without the new column.
    useScene.getState().updateNode(door.id, { position: [1, 1.05, 0] })
    flushAfterViewerFrame()
    flushAfterViewerFrame()
    await pass(2)
    expect(pendingJobs.length).toBe(1)

    // Now move the unrelated column into the forward lane (x = 0) and report its static rebuild!
    const colObj = sceneRegistry.nodes.get(column.id)!
    colObj.position.x = 0
    colObj.updateMatrixWorld(true)
    notifyNodeGeometryRebuilt(column.id)
    await pass(2)
    expect(now.ground.canStep(0.25)).toBe(false)

    // Complete the OLDER worker (built before the column moved to x = 0).
    await act(async () => {
      pendingJobs.shift()!()
      await Promise.resolve()
    })
    await pass(2)
    // Even after the older worker publishes, the column is NOT in the installed world yet,
    // so `canStep` MUST stay false and `isStale()` MUST stay true!
    expect(hitAtColumn()).toBe(0)
    expect(now.ground.isStale()).toBe(true)
    expect(now.ground.canStep(0.25)).toBe(false)

    // A fresh worker was queued for the updated static sources; complete it now.
    expect(pendingJobs.length).toBeGreaterThan(0)
    await act(async () => {
      while (pendingJobs.length) pendingJobs.shift()!()
      await Promise.resolve()
    })
    await pass(3)
    // Fresh worker published: now the column IS in the collider world and stepping resumes!
    expect(hitAtColumn()).toBeGreaterThan(0)
    expect(now.ground.isStale()).toBe(false)
    expect(now.ground.canStep(0.25)).toBe(true)
  } finally {
    while (pendingJobs.length) pendingJobs.shift()!()
    await act(async () => renderer.unmount())
  }
})

test('B3: an unrelated static rebuild invalidates active door edit clearance immediately', async () => {
  nodeRegistry._register({
    ...nodeRegistry.get('door'),
    walkCollisionStrip: () => ({ host: 'wall_front', x: 0, z: 0, nx: 0, nz: 1, depth: 1 }),
  } as unknown as AnyNodeDefinition)
  const { ground, pass, unmount } = await walk()
  const far = new Vector3(0, 1, -3)
  try {
    building = 1
    useScene.getState().updateNode(door.id, { position: [1, 1.05, 0] })
    await pass(2)
    expect(ground().isClear(far, 0.25)).toBe(true)
    // An invalidation on the edited wall keeps clearance intact.
    notifyWallRebuilt('wall_front', true)
    expect(ground().isClear(far, 0.25)).toBe(true)
    // An unrelated static column rebuilding invalidates clearance immediately.
    notifyNodeGeometryRebuilt(column.id)
    expect(ground().isClear(far, 0.25)).toBe(false)
  } finally {
    await unmount()
  }
})

test('B1 (Sign-Off #13): starting a walk during a capture hold defers initial collider acquisition until capture restores', async () => {
  const colObj = sceneRegistry.nodes.get(column.id)!
  colObj.position.set(10, 3, 0)
  colObj.updateMatrixWorld(true)

  const hitAtY = (ground: ReturnType<typeof useStreamedColliderWorld>['ground'], y: number) =>
    new Raycaster(new Vector3(10, y, -3), new Vector3(0, 0, 1)).intersectObjects(
      ground.world()?.meshes ?? [],
      false,
    ).length > 0

  // Capture holds the live frame and temporarily presents the storey exploded at Y = 8.
  const releaseCapture = holdLiveFrame()
  colObj.position.set(10, 8, 0)
  colObj.updateMatrixWorld(true)

  const { ground, pass, unmount } = await walk()
  try {
    // While the capture holds the frame, nothing from the exploded Y = 8 presentation is installed.
    expect(ground().world()).toBeNull()
    expect(ground().isStale()).toBe(true)
    expect(ground().canStep(0.25)).toBe(false)

    // Restore normal presentation at Y = 3 and release the capture hold.
    colObj.position.set(10, 3, 0)
    colObj.updateMatrixWorld(true)
    releaseCapture()
    await pass(4)

    expect(ground().world()).not.toBeNull()
    expect(ground().isStale()).toBe(false)
    expect(ground().canStep(0.25)).toBe(true)
    expect(hitAtY(ground(), 3)).toBe(true)
    expect(hitAtY(ground(), 8)).toBe(false)
  } finally {
    releaseCapture()
    await unmount()
  }
})

test('first-draw loading hold still permits initial collider acquisition while keeping stepping gated', async () => {
  const releaseFirstDraw = holdLiveFrame(60_000, { firstDraw: true })
  const { ground, pass, unmount } = await walk()
  try {
    expect(ground().world()).not.toBeNull()
    expect(ground().isStale()).toBe(true)
    expect(ground().canStep(0.25)).toBe(false)
    releaseFirstDraw()
    await pass(2)
    expect(ground().isStale()).toBe(false)
    expect(ground().canStep(0.25)).toBe(true)
  } finally {
    releaseFirstDraw()
    await unmount()
  }
})

test('B1 (Sign-Off #14): capture hold timeout before presentLevelsForCapture restoration still defers collider acquisition', async () => {
  for (const overlapFirstDraw of [false, true]) {
    sceneRegistry.clear()
    const buildingNode = BuildingNode.parse({
      id: 'building_cap',
      children: ['level_0', 'level_1'],
    })
    const level0 = LevelNode.parse({
      id: 'level_0',
      parentId: buildingNode.id,
      level: 0,
      height: 3,
      children: [],
    })
    const level1 = LevelNode.parse({
      id: 'level_1',
      parentId: buildingNode.id,
      level: 1,
      height: 3,
      children: [column.id],
    })
    const upperCol = ColumnNode.parse({ id: column.id, parentId: level1.id, position: [10, 1, 0] })
    show(buildingNode, level0, level1, upperCol)

    const bldgGroup = new Group()
    const lvl0Group = new Group()
    const lvl1Group = new Group()
    lvl1Group.position.set(0, 3, 0)
    const colGroup = new Group()
    colGroup.position.set(10, 1, 0)
    colGroup.add(new Mesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial()))
    lvl1Group.add(colGroup)
    bldgGroup.add(lvl0Group, lvl1Group)
    bldgGroup.updateMatrixWorld(true)

    sceneRegistry.nodes.set(buildingNode.id, bldgGroup)
    sceneRegistry.byType.building!.add(buildingNode.id)
    sceneRegistry.nodes.set(level0.id, lvl0Group)
    sceneRegistry.byType.level!.add(level0.id)
    sceneRegistry.nodes.set(level1.id, lvl1Group)
    sceneRegistry.byType.level!.add(level1.id)
    sceneRegistry.nodes.set(upperCol.id, colGroup)
    sceneRegistry.byType.column!.add(upperCol.id)

    const hitAtY = (ground: ReturnType<typeof useStreamedColliderWorld>['ground'], y: number) =>
      new Raycaster(new Vector3(10, y, -3), new Vector3(0, 0, 1)).intersectObjects(
        ground.world()?.meshes ?? [],
        false,
      ).length > 0

    const releaseFirstDraw = overlapFirstDraw
      ? holdLiveFrame(60_000, { firstDraw: true })
      : () => {}
    const releaseCapture = holdLiveFrame(30)
    const restorePresentation = presentLevelsForCapture({ mode: 'exploded' })
    bldgGroup.updateMatrixWorld(true)
    const explodedY = lvl1Group.position.y + 1
    expect(explodedY).toBeGreaterThan(5)

    const { ground, pass, unmount } = await walk()
    try {
      // Let the display hold expire BEFORE presentation restoration.
      await new Promise((resolve) => setTimeout(resolve, 60))
      await pass(2)
      expect(ground().world()).toBeNull()
      expect(ground().isStale()).toBe(true)
      expect(ground().canStep(0.25)).toBe(false)

      // Restore level presentation and release holds.
      restorePresentation()
      bldgGroup.updateMatrixWorld(true)
      releaseCapture()
      releaseFirstDraw()
      await pass(4)

      expect(ground().world()).not.toBeNull()
      expect(ground().isStale()).toBe(false)
      expect(ground().canStep(0.25)).toBe(true)
      expect(hitAtY(ground(), 4)).toBe(true)
      expect(hitAtY(ground(), explodedY)).toBe(false)
    } finally {
      restorePresentation()
      releaseCapture()
      releaseFirstDraw()
      await unmount()
    }
  }
})
