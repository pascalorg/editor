import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  ColumnNode,
  DoorNode,
  elementBaseKind,
  emitter,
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
  let resolveWorker: ((value: unknown) => void) | undefined
  const fakeEngine = {
    compiler: {
      workers: undefined as { run: () => Promise<unknown>; dispose: () => void } | undefined,
    },
    frameBudget: { tryStart: () => true, hasTime: () => true, remaining: () => 16 },
    onFrame: undefined,
    residency: undefined,
  }
  const body = createRef<null>()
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
      run: () =>
        new Promise((resolve) => {
          resolveWorker = resolve
        }),
      dispose: () => {},
    }
    show(door, { ...column, position: [5, 1, 0] } as AnyNode)
    flushAfterViewerFrame()
    flushAfterViewerFrame()
    await pass(2)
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
    resolveWorker?.(null)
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
