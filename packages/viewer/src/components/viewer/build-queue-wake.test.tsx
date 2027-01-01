import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { type RootState, useFrame, useStore } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { Group } from 'three'
import type { ViewerEngine } from '../../engine'
import { BUILD_WAKE_STALL_FRAMES, BUILD_WAKE_STALL_MS } from '../../lib/build-queue-wake'
import { BuildQueueWake, drainableBuildCount } from './index'
import { ViewerEngineContext } from './viewer-island'

const node = (id: string, type: string) =>
  ({ object: 'node', id, type, parentId: null, visible: true, metadata: {} }) as unknown as AnyNode

/** A kind the geometry system builds, and one the compiler draws. */
let restore: () => void
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  const register = (definition: Partial<AnyNodeDefinition>) =>
    nodeRegistry._register({ schemaVersion: 1, ...definition } as AnyNodeDefinition)
  register({ kind: 'mounted-shape', geometry: () => new Group() })
  register({
    kind: 'compiled-shape',
    geometry: () => new Group(),
    compiledGeometry: { build: () => null } as never,
  })
  register({ kind: 'plain' })
})
afterEach(() => restore())

const compilerOf = (islands: string[] = [], owned: string[] = []) => ({
  islandNodes: new Set(islands),
  emptyNodes: new Set<string>(),
  identity: { nodes: new Map(owned.map((id) => [id, {}])) },
})

test('only dirty geometry a mounted system will rebuild counts as drainable', () => {
  const original = useScene.getState()
  const nodes = [
    node('geom_mounted', 'mounted-shape'),
    node('geom_unmounted', 'mounted-shape'),
    node('compiled_engine', 'compiled-shape'),
    node('compiled_island', 'compiled-shape'),
    // Still drawn by the compiler, which has not yet let go of what this shape was.
    node('geom_leaving_compiler', 'mounted-shape'),
    node('level_mounted', 'plain'),
    node('geom_clean', 'mounted-shape'),
  ]
  const mounted = nodes.map((entry) => entry.id).filter((id) => id !== 'geom_unmounted')
  const read = spyOn(useScene, 'getState').mockReturnValue({
    ...original,
    nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])),
    dirtyNodes: new Set(nodes.map((entry) => entry.id).filter((id) => id !== 'geom_clean')),
  } as never)
  for (const id of mounted) sceneRegistry.nodes.set(id, new Group())
  try {
    // Without an engine every geometry kind is built by GeometrySystem.
    expect(drainableBuildCount()).toBe(4)
    // With one, compiled kinds are the compiler's unless the node is an island.
    const engine = {
      compiler: compilerOf(['compiled_island'], ['geom_leaving_compiler']),
    } as never
    expect(drainableBuildCount(engine)).toBe(2)
  } finally {
    for (const id of mounted) sceneRegistry.nodes.delete(id)
    read.mockRestore()
  }
})

test('an idle scene has nothing drainable', () => {
  const original = useScene.getState()
  const read = spyOn(useScene, 'getState').mockReturnValue({
    ...original,
    nodes: {},
    dirtyNodes: new Set(),
  } as never)
  try {
    expect(drainableBuildCount()).toBe(0)
  } finally {
    read.mockRestore()
  }
})

test('the loop is held once while builds drain, and let go when they end or the viewer unmounts', async () => {
  const original = useScene.getState()
  const dirtyNodes = new Set<string>()
  const read = spyOn(useScene, 'getState').mockImplementation(
    () =>
      ({ ...original, nodes: { shape_a: node('shape_a', 'mounted-shape') }, dirtyNodes }) as never,
  )
  sceneRegistry.nodes.set('shape_a', new Group())
  const holds: string[] = []
  let released = 0
  const engine = {
    compiler: compilerOf(),
    holdFrames: (reason: string) => {
      holds.push(reason)
      return () => {
        released += 1
      }
    },
  } as unknown as ViewerEngine
  const renderer = await create(
    <ViewerEngineContext.Provider value={engine}>
      <BuildQueueWake />
    </ViewerEngineContext.Provider>,
  )
  try {
    await renderer.advanceFrames(3, 0.016)
    expect(holds).toEqual([])

    dirtyNodes.add('shape_a')
    await renderer.advanceFrames(5, 0.016)
    expect(holds).toEqual(['builds'])
    expect(released).toBe(0)

    dirtyNodes.clear()
    await renderer.advanceFrames(1, 0.016)
    expect(released).toBe(1)
    await renderer.advanceFrames(3, 0.016)
    expect([holds.length, released]).toEqual([1, 1])

    dirtyNodes.add('shape_a')
    await renderer.advanceFrames(1, 0.016)
    expect(holds).toHaveLength(2)
    await renderer.unmount()
    expect(released).toBe(2)
  } finally {
    sceneRegistry.nodes.delete('shape_a')
    read.mockRestore()
  }
})

test('a subscriber that throws every frame cannot pin the hold: the stall rule still lets go', async () => {
  const original = useScene.getState()
  // Counts the passes over the dirty set: one for each time the wake rule is asked.
  class CountedSet extends Set<string> {
    reads = 0
    override [Symbol.iterator]() {
      this.reads++
      return super[Symbol.iterator]()
    }
  }
  const dirtyNodes = new CountedSet(['shape_a'])
  const read = spyOn(useScene, 'getState').mockImplementation(
    () =>
      ({ ...original, nodes: { shape_a: node('shape_a', 'mounted-shape') }, dirtyNodes }) as never,
  )
  let now = 1_000
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  sceneRegistry.nodes.set('shape_a', new Group())
  const holds: string[] = []
  let released = 0
  const engine = {
    compiler: compilerOf(),
    holdFrames: (reason: string) => {
      holds.push(reason)
      return () => {
        released += 1
      }
    },
  } as unknown as ViewerEngine
  let throwing = false
  let getState: (() => RootState) | undefined
  // Stands in for a system between the two passes that never clears its mark.
  function BrokenSystem() {
    getState = useStore().getState
    useFrame(() => {
      if (throwing) throw new Error('system down')
    }, 4)
    return null
  }
  // fiber's `update` (events-*.js:17556): subscribers in priority order, a throw ends the frame.
  let thrown = 0
  const frame = () => {
    now += 16
    const state = getState!()
    try {
      for (const subscriber of state.internal.subscribers) subscriber.ref.current(state, 0.016)
    } catch {
      thrown++
    }
  }
  const renderer = await create(
    <ViewerEngineContext.Provider value={engine}>
      <BuildQueueWake />
      <BrokenSystem />
    </ViewerEngineContext.Provider>,
  )
  try {
    expect(getState!().internal.subscribers.map((subscriber) => subscriber.priority)).toEqual([
      -1, 4, 11,
    ])
    // Frames that run to their end ask the rule once each: the early pass does nothing.
    for (let index = 0; index < 10; index++) frame()
    expect(dirtyNodes.reads).toBe(10)
    expect([holds, released, thrown]).toEqual([['builds'], 0, 0])

    throwing = true
    for (let index = 0; index < BUILD_WAKE_STALL_FRAMES * 2; index++) frame()
    expect(thrown).toBe(BUILD_WAKE_STALL_FRAMES * 2)
    // Each missed frame is judged once, by the frame after it: no frame is counted twice.
    expect(dirtyNodes.reads).toBe(10 + BUILD_WAKE_STALL_FRAMES * 2 - 1)
    // Frames alone are not a stall: a worker result may take seconds.
    expect(released).toBe(0)

    now += BUILD_WAKE_STALL_MS
    frame()
    expect(released).toBe(1)
    const reads = dirtyNodes.reads
    for (let index = 0; index < 5; index++) frame()
    // Nothing is held any more, so nothing is asked and nothing is taken again.
    expect([holds.length, released, dirtyNodes.reads]).toEqual([1, 1, reads])
    await renderer.unmount()
    expect(released).toBe(1)
  } finally {
    sceneRegistry.nodes.delete('shape_a')
    clock.mockRestore()
    read.mockRestore()
  }
})
