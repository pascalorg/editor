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
import type { FirstPersonColliderWorld } from './build-collider-world'
import { useColliderWorld } from './use-collider-world'

const door = DoorNode.parse({ id: 'door_front', width: 1, height: 2.1 })
const column = ColumnNode.parse({ id: 'column_far' })
let restoreRegistry: () => void

beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
  for (const kind of ['door', 'column'] as const)
    nodeRegistry._register({
      kind,
      elementBase: Boolean(elementBaseKind(kind)),
      schemaVersion: elementBaseKind(kind)?.version ?? 1,
      category: 'structure',
      capabilities: {},
    } as unknown as AnyNodeDefinition)
  const register = (node: AnyNode, at: [number, number, number], solid?: Mesh) => {
    const group = new Group()
    group.position.set(...at)
    if (solid) group.add(solid)
    group.updateMatrixWorld(true)
    sceneRegistry.nodes.set(node.id, group)
    sceneRegistry.byType[node.type]!.add(node.id)
  }
  register(door, [0, 1.05, 0])
  register(column, [10, 1, 0], new Mesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial()))
  useScene.setState({
    nodes: { [door.id]: door, [column.id]: column },
    rootNodeIds: [door.id, column.id],
    dirtyNodes: new Set(),
  } as never)
})

afterEach(() => {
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

test('a door that lands moves its own solid, and the house keeps the one it has', async () => {
  let worldRef!: RefObject<FirstPersonColliderWorld | null>
  let builds = 0
  const onRebuild = () => builds++
  function Walk() {
    worldRef = useRef(null)
    useColliderWorld(worldRef, true, onRebuild)
    return null
  }
  const renderer = await create(<Walk />)
  try {
    await renderer.advanceFrames(2, 0.016)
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
