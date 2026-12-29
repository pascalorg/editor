import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  type InteractiveState,
  nodeRegistry,
  registerNode,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { BoxGeometry, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import useViewer from '../../../store/use-viewer'
import { notifyNodeGeometryRebuilt } from '../../../systems/geometry/geometry-rebuild-notifications'
import {
  colliderSourceRevision,
  subscribeFirstPersonColliderInvalidation,
  walkCellDependenciesReady,
} from './collider-invalidation'

const HERE = new Vector3(0, 1, 0)
let restore: () => void
let now = 0
let clock: { mockRestore(): void }

beforeEach(() => {
  restore = nodeRegistry._snapshot()
  now = 1000
  // Other files leave marks of nodes that are gone, which count as moved ground when next told.
  for (const id of useScene.getState().dirtyNodes) useScene.getState().clearDirty(id)
  useViewer.getState().bumpGeometryRevision()
  clock = spyOn(performance, 'now').mockImplementation(() => now)
})

afterEach(() => {
  for (const id of Object.keys(useInteractive.getState().mechanisms))
    useInteractive.getState().removeMechanism(id as AnyNodeId)
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
  for (const id of useScene.getState().dirtyNodes) useScene.getState().clearDirty(id)
  clock.mockRestore()
  restore()
})

/** Things with a geometry of their own; those of a gate's kind say when their parts have landed. */
function things(settles: boolean, ...names: string[]) {
  const kind = `test:thing-${crypto.randomUUID()}`
  registerNode({
    kind,
    schemaVersion: 1,
    category: 'structure',
    geometry: () => null,
    capabilities: {
      mechanism: {
        verb: 'open',
        settles: settles || undefined,
        has: () => settles,
        isOn: (node: AnyNode, state: InteractiveState) => !!state.mechanisms[node.id as AnyNodeId],
        set: () => {},
      },
    },
  } as never)
  const nodes = names.map((id) => ({ object: 'node', id, type: kind }) as unknown as AnyNode)
  useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) } as never)
  for (const { id } of nodes) {
    sceneRegistry.nodes.set(id, new Mesh(new BoxGeometry(), new MeshBasicMaterial()))
    useScene.getState().clearDirty(id as AnyNodeId)
  }
  return nodes.map((node) => node.id as AnyNodeId)
}

/** What a frame of a swing does: the mark, the rebuild and what is said of it. */
function rebuild(id: AnyNodeId) {
  useScene.getState().markDirty(id)
  useScene.getState().clearDirty(id)
  notifyNodeGeometryRebuilt(id)
  useViewer.getState().bumpGeometryRevision()
}

test('a gate that swings leaves the ground alone until it has come to rest', () => {
  const [gate] = things(true, 'gate_a')
  const told: (string | undefined)[] = []
  const stop = subscribeFirstPersonColliderInvalidation((id) => told.push(id))
  try {
    const before = colliderSourceRevision
    useInteractive.getState().setMechanism(gate!, true)
    for (let frame = 0; frame < 30; frame++) {
      now += 16
      rebuild(gate!)
      expect(walkCellDependenciesReady(HERE)).toBe(true)
    }
    useScene.getState().markDirty(gate!)
    expect(walkCellDependenciesReady(HERE)).toBe(true)
    expect(colliderSourceRevision).toBe(before)
    expect(told).toEqual([])
    emitter.emit('mechanism:settled', { nodeId: gate! })
    expect(colliderSourceRevision).toBe(before + 1)
    expect(told).toEqual([gate])
  } finally {
    stop()
  }
})

test('a gate that never says it landed collides again after a while', () => {
  const [gate] = things(true, 'gate_a')
  useInteractive.getState().setMechanism(gate!, true)
  now += 5000
  const before = colliderSourceRevision
  rebuild(gate!)
  expect(colliderSourceRevision).toBeGreaterThan(before)
})

test('any other rebuild has the ground taken again', () => {
  const [thing] = things(false, 'thing_a')
  const before = colliderSourceRevision
  rebuild(thing!)
  expect(colliderSourceRevision).toBeGreaterThan(before)
})

test('the ground waits for what is being built, and not for what nothing builds', () => {
  const [stuck, late] = things(false, 'thing_stuck', 'thing_late')
  const { markDirty, clearDirty } = useScene.getState()
  markDirty(stuck!)
  markDirty(late!)
  expect(walkCellDependenciesReady(HERE)).toBe(false)
  now += 2900
  expect(walkCellDependenciesReady(HERE)).toBe(false)
  // Builds still come out, so the other one can be next.
  clearDirty(late!)
  expect(walkCellDependenciesReady(HERE)).toBe(false)
  now += 2900
  expect(walkCellDependenciesReady(HERE)).toBe(false)
  now += 200
  expect(walkCellDependenciesReady(HERE)).toBe(true)
  // It is only given up while it stays as it is.
  clearDirty(stuck!)
  expect(walkCellDependenciesReady(HERE)).toBe(true)
  markDirty(stuck!)
  expect(walkCellDependenciesReady(HERE)).toBe(false)
})

test('the ground does not wait for a thing in another part of the site', () => {
  const [far] = things(false, 'thing_far')
  const mesh = sceneRegistry.nodes.get(far!)!
  mesh.position.set(200, 0, 0)
  mesh.updateMatrixWorld(true)
  useScene.getState().markDirty(far!)
  expect(walkCellDependenciesReady(HERE)).toBe(true)
})
