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
import { create } from '@react-three/test-renderer'
import { type RefObject, useRef } from 'react'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { registerCompiledFrameSync } from '../../../lib/compiled-frame-sync'
import { flushAfterViewerFrame } from '../../../lib/frame-demand'
import type { FirstPersonColliderWorld } from './build-collider-world'
import { useColliderWorld } from './use-collider-world'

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

const turn = (swingAngle: number) =>
  useInteractive.getState().setDoorOpenState(door.id, { swingAngle })

/** Whether something stops a walk straight through the doorway, or into the column. */
const blocked = ({ mesh }: FirstPersonColliderWorld, x: number) =>
  new Raycaster(new Vector3(x, 1, -3), new Vector3(0, 0, 1)).intersectObject(mesh, false).length > 0

async function walk(onRebuild = () => {}) {
  let worldRef!: RefObject<FirstPersonColliderWorld | null>
  function Walk() {
    worldRef = useRef(null)
    useColliderWorld(worldRef, true, onRebuild)
    return null
  }
  const renderer = await create(<Walk />)
  await renderer.advanceFrames(2, 0.016)
  return { renderer, worldRef }
}

test('a door that lands moves its own solid, and the house keeps the one it has', async () => {
  let builds = 0
  const { renderer, worldRef } = await walk(() => builds++)
  try {
    const world = worldRef.current!
    const house = world.mesh.geometry
    const before = builds
    expect([blocked(world, 0), blocked(world, 10)]).toEqual([true, true])

    for (const [angle, shut] of [
      [Math.PI / 2, false],
      [0, true],
    ] as const) {
      turn(angle)
      // As the landing does: the door's own node is to be built again when the event comes.
      useScene.setState({ dirtyNodes: new Set([door.id]) } as never)
      emitter.emit('door:animation-completed', { doorId: door.id })
      expect([blocked(world, 0), blocked(world, 10)]).toEqual([shut, true])
      useScene.setState({ dirtyNodes: new Set() } as never)
      await renderer.advanceFrames(3, 0.016)
      expect([blocked(world, 0), blocked(world, 10)]).toEqual([shut, true])
      // Merging the house again held the frame of the landing, and the one its node was built in.
      expect(worldRef.current).toBe(world)
      expect(world.mesh.geometry).toBe(house)
      expect(builds).toBe(before)
    }
    // What the capsule is pushed out of, beside the rays.
    expect(world.openings.visible && !!world.openings.geometry.boundsTree).toBe(true)
  } finally {
    await renderer.unmount()
  }
  expect(worldRef.current).toBeNull()
})

test('a structure moved during a walk blocks where it stands now, whatever lands after it', async () => {
  const { renderer, worldRef } = await walk()
  try {
    // The scene has the edit first. What draws it is built some frames later.
    building = 1
    show(door, { ...column, position: [5, 1, 0] } as AnyNode)
    await renderer.advanceFrames(3, 0.016)
    const object = sceneRegistry.nodes.get(column.id)!
    object.position.x = 5
    object.updateMatrixWorld(true)
    building = 0
    flushAfterViewerFrame()
    flushAfterViewerFrame()
    await renderer.advanceFrames(3, 0.016)
    emitter.emit('door:animation-completed', { doorId: door.id })
    await renderer.advanceFrames(3, 0.016)
    const at = (x: number) => blocked(worldRef.current!, x)
    expect([at(5), at(10), at(0)]).toEqual([true, false, true])
  } finally {
    await renderer.unmount()
  }
})

test('a door is solid from the frame it is there to the one it is deleted in', async () => {
  const { renderer, worldRef } = await walk()
  const added = DoorNode.parse({ id: 'door_added', width: 1, height: 2.1 })
  const at = (x: number) => blocked(worldRef.current!, x)
  try {
    // Builds that go on for long hold back the house, and not the doors.
    building = 1
    show(column)
    await renderer.advanceFrames(1, 0.016)
    expect([at(0), at(10)]).toEqual([false, true])

    show(added, column)
    register(added, [4, 1.05, 0])
    await renderer.advanceFrames(1, 0.016)
    expect([at(0), at(4), at(10)]).toEqual([false, true, true])
  } finally {
    await renderer.unmount()
  }
})

test('a null collider world still waits for pending document edits to settle before publishing', async () => {
  sceneRegistry.clear()
  show()
  const { renderer, worldRef } = await walk()
  try {
    expect(worldRef.current).toBeNull()
    building = 1
    show(door, column)
    register(door, [0, 1.05, 0])
    await renderer.advanceFrames(3, 0.016)
    // Door mounted while house builds are still pending: must NOT publish a door-only world.
    expect(worldRef.current).toBeNull()
    register(column, [10, 1, 0], new Mesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial()))
    building = 0
    flushAfterViewerFrame()
    expect(worldRef.current).toBeNull()
    flushAfterViewerFrame()
    await renderer.advanceFrames(1, 0.016)
    expect(worldRef.current).not.toBeNull()
    expect([blocked(worldRef.current!, 0), blocked(worldRef.current!, 10)]).toEqual([true, true])
  } finally {
    await renderer.unmount()
  }
})
