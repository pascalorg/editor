import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  ElementNode,
  elementBaseKind,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Group } from 'three'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import { pendingFrameWork, pendingSceneBuildCount } from './index'

test('scene readiness scans a shared large child list once and follows replaced membership', () => {
  const original = useScene.getState()
  const children = Array.from({ length: 2000 }, (_, i) => `element_ready${i}` as const)
  const level = LevelNode.parse({ id: 'level_ready', children })
  const nodes = Object.fromEntries(
    children.map((id) => [
      id,
      ElementNode.parse({
        id,
        parentId: level.id,
        containedIn: level.id,
        bimClass: 'building-element-proxy',
      }),
    ]),
  )
  // Count reads rather than wall time: rescanning the array for every dirty node is quadratic.
  let reads = 0
  const list = new Proxy([...level.children], {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  const state = {
    ...original,
    nodes: { ...nodes, [level.id]: { ...level, children: list } },
    rootNodeIds: [level.id],
    dirtyNodes: new Set(children),
  }
  const read = spyOn(useScene, 'getState').mockImplementation(() => state)
  sceneRegistry.nodes.set(level.id, new Group())
  try {
    pendingSceneBuildCount()
    pendingSceneBuildCount()
    expect(reads).toBeGreaterThan(0)
    expect(reads).toBeLessThanOrEqual(4000)
    state.nodes[level.id] = { ...level, children: [] }
    expect(pendingSceneBuildCount()).toBe(0)
  } finally {
    read.mockRestore()
    sceneRegistry.nodes.delete(level.id)
  }
})

test('scene build counts follow each compiler publication without waiting for dirty marks to clear', () => {
  const original = useScene.getState()
  const read = spyOn(useScene, 'getState').mockReturnValue({
    ...original,
    nodes: {},
    rootNodeIds: [],
    dirtyNodes: new Set(),
  })
  let remaining = 12
  const stop = registerCompiledFrameSync({
    pending: () => remaining,
    sync() {},
    settle: async () => {},
  })
  try {
    expect(pendingSceneBuildCount()).toBe(12)
    remaining = 6
    expect(pendingSceneBuildCount()).toBe(6)
    remaining = 0
    expect(pendingSceneBuildCount()).toBe(0)
  } finally {
    stop()
    read.mockRestore()
  }
})

test('pool:pool (floorPlaced + system) does not stall readiness while column and geometry plugin nodes still block until settled', () => {
  const original = useScene.getState()
  const level = LevelNode.parse({
    id: 'level_mixed',
    children: ['pool_1', 'column_1', 'geom_plugin_1'],
  })
  const poolNode = {
    object: 'node',
    id: 'pool_1',
    type: 'pool:pool',
    parentId: level.id,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
  } as unknown as AnyNode
  const columnNode = {
    object: 'node',
    id: 'column_1',
    type: 'column',
    parentId: level.id,
    visible: true,
    metadata: {},
    position: [2, 0, 2],
  } as unknown as AnyNode
  const geomPluginNode = {
    object: 'node',
    id: 'geom_plugin_1',
    type: 'test:geom-plugin',
    parentId: level.id,
    visible: true,
    metadata: {},
    position: [4, 0, 2],
  } as unknown as AnyNode

  const restore = nodeRegistry._snapshot()
  const register = (definition: Partial<AnyNodeDefinition>) =>
    nodeRegistry._register({ schemaVersion: 1, ...definition } as AnyNodeDefinition)
  register({
    kind: 'pool:pool',
    capabilities: { floorPlaced: {} },
    system: { module: async () => ({ default: () => null }) },
  })
  register({
    kind: 'column',
    elementBase: true,
    schemaVersion: elementBaseKind('column')!.version,
    capabilities: { floorPlaced: {} },
  })
  register({ kind: 'test:geom-plugin', capabilities: {}, geometry: () => new Group() })

  const dirtyNodes = new Set<AnyNodeId>([
    'pool_1' as AnyNodeId,
    'column_1' as AnyNodeId,
    'geom_plugin_1' as AnyNodeId,
  ])
  const state = {
    ...original,
    nodes: {
      [level.id]: level,
      [poolNode.id]: poolNode,
      [columnNode.id]: columnNode,
      [geomPluginNode.id]: geomPluginNode,
    } as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [level.id],
    dirtyNodes,
    installedPlugins: ['pascal:pool', 'pascal:test'],
  }
  const read = spyOn(useScene, 'getState').mockImplementation(() => state)
  sceneRegistry.nodes.set(level.id, new Group())
  sceneRegistry.nodes.set(poolNode.id, new Group())
  sceneRegistry.nodes.set(columnNode.id, new Group())
  sceneRegistry.nodes.set(geomPluginNode.id, new Group())
  try {
    // pool:pool has floorPlaced + system (no geometry) and is NOT cleared by FloorElevationSystem,
    // so only column (floorPlaced without system) and test:geom-plugin (geometry) block readiness.
    expect(pendingSceneBuildCount()).toBe(2)

    // Settling the column leaves only the geometry plugin node blocking.
    dirtyNodes.delete('column_1' as AnyNodeId)
    expect(pendingSceneBuildCount()).toBe(1)

    // Settling the geometry plugin node reaches readiness even while pool:pool remains dirty.
    dirtyNodes.delete('geom_plugin_1' as AnyNodeId)
    expect(pendingSceneBuildCount()).toBe(0)
  } finally {
    read.mockRestore()
    restore()
    sceneRegistry.nodes.delete(level.id)
    sceneRegistry.nodes.delete(poolNode.id)
    sceneRegistry.nodes.delete(columnNode.id)
    sceneRegistry.nodes.delete(geomPluginNode.id)
  }
})

test('frame demand probes only to the first build and still ignores dangling marks', () => {
  const wall = 'wall_ready'
  const ids = Array.from({ length: 3000 }, (_, i) => `wall_orphan${i}` as const)
  let probes = 0
  const nodes = new Proxy(
    { [wall]: { id: wall, type: 'wall', parentId: null } },
    {
      get(target, key, receiver) {
        probes++
        return Reflect.get(target, key, receiver)
      },
    },
  )
  const dirtyNodes = new Set<`wall_${string}`>([wall, ...ids])
  const read = spyOn(useScene, 'getState').mockReturnValue({
    ...useScene.getState(),
    nodes: nodes as unknown as ReturnType<typeof useScene.getState>['nodes'],
    rootNodeIds: [wall],
    dirtyNodes,
  })
  sceneRegistry.nodes.set(wall, new Group())
  // Mounting tells the registry's listeners, which read the node themselves.
  probes = 0
  try {
    expect(pendingFrameWork()).toBeGreaterThan(0)
    expect(probes).toBe(1)
    expect(pendingSceneBuildCount()).toBe(1)
    dirtyNodes.delete(wall)
    expect(pendingFrameWork()).toBe(0)
  } finally {
    read.mockRestore()
    sceneRegistry.nodes.delete(wall)
  }
})

describe('deferred first draw', () => {
  const names = ['cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = new Map<string, PropertyDescriptor | undefined>()
  const level = LevelNode.parse({ id: 'level_deferred', children: [] })
  let previous: ReturnType<typeof useScene.getState>
  beforeEach(() => {
    // Start with a mounted root so only compiler publication gates readiness.
    previous = useScene.getState()
    useScene.setState({
      nodes: { [level.id]: level },
      rootNodeIds: [level.id],
      dirtyNodes: new Set(),
    })
    sceneRegistry.nodes.set(level.id, new Group())
    for (const key of names) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    globalThis.cancelAnimationFrame ??= () => {}
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  })
  afterEach(() => {
    sceneRegistry.nodes.delete(level.id)
    useScene.setState(previous, true)
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  test('an opaque loader defers intermediate draws and waits for publication past 180 frames', async () => {
    const { create } = await import('@react-three/test-renderer')
    const { createElement } = await import('react')
    const { SceneReadyTracker } = await import('./index')
    const { isLiveFrameHeld } = await import('../../lib/live-frame-hold')
    let remaining = 10
    const stop = registerCompiledFrameSync({
      pending: () => remaining,
      sync() {},
      settle: async () => {},
    })
    const events: boolean[] = []
    const renderer = await create(
      createElement(SceneReadyTracker, {
        deferInitialDraw: true,
        onSceneReadyChange: (ready: boolean) => events.push(ready),
      }),
    )
    try {
      await renderer.advanceFrames(185, 0.02)
      expect(events).toEqual([false])
      expect(isLiveFrameHeld()).toBe(true)
      remaining = 0
      await renderer.advanceFrames(1, 0.02)
      expect(isLiveFrameHeld()).toBe(false)
      expect(events).toEqual([false])
      await renderer.advanceFrames(1, 0.02)
      expect(events).toEqual([false, true])
    } finally {
      stop()
      await renderer.unmount()
    }
    expect(isLiveFrameHeld()).toBe(false)
  })

  test('a stalled compiler cannot hold the canvas beyond the deadline or after unmount', async () => {
    const { create } = await import('@react-three/test-renderer')
    const { createElement } = await import('react')
    const { SceneReadyTracker } = await import('./index')
    const { isLiveFrameHeld } = await import('../../lib/live-frame-hold')
    const stop = registerCompiledFrameSync({ pending: () => 1, sync() {}, settle: async () => {} })
    const clock = spyOn(performance, 'now').mockReturnValue(0)
    const mount = () =>
      create(
        createElement(SceneReadyTracker, {
          deferInitialDraw: true,
          onSceneReadyChange: () => {},
          sceneReadyMaxWaitMs: 100,
        }),
      )
    try {
      for (const expire of [false, true]) {
        const renderer = await mount()
        try {
          await renderer.advanceFrames(1, 0.02)
          expect(isLiveFrameHeld()).toBe(true)
          if (expire) {
            clock.mockReturnValue(101)
            await renderer.advanceFrames(1, 0.02)
            expect(isLiveFrameHeld()).toBe(false)
          }
        } finally {
          await renderer.unmount()
        }
        expect(isLiveFrameHeld()).toBe(false)
      }
    } finally {
      clock.mockRestore()
      stop()
    }
  })

  test('a scene is not ready while its picture lacks surfaces, up to the deadline', async () => {
    const { create } = await import('@react-three/test-renderer')
    const { createElement } = await import('react')
    const { SceneReadyTracker } = await import('./index')
    const { ViewerEngineContext } = await import('./viewer-island')
    const clock = spyOn(performance, 'now').mockReturnValue(0)
    // Nothing is missing from a picture that has not been drawn: the frame after it tells.
    const initialPresentation = { complete: true }
    const events: boolean[] = []
    const mount = () =>
      create(
        createElement(
          ViewerEngineContext.Provider,
          { value: { initialPresentation } as never },
          createElement(SceneReadyTracker, {
            onSceneReadyChange: (ready: boolean) => events.push(ready),
            sceneReadyMaxWaitMs: 100,
          }),
        ),
      )
    try {
      for (const end of [
        () => {
          initialPresentation.complete = true
        },
        () => clock.mockReturnValue(101),
      ]) {
        initialPresentation.complete = true
        events.length = 0
        const renderer = await mount()
        try {
          await renderer.advanceFrames(1, 0.02)
          initialPresentation.complete = false
          await renderer.advanceFrames(20, 0.02)
          expect(events).toEqual([false])
          end()
          await renderer.advanceFrames(2, 0.02)
          expect(events).toEqual([false, true])
        } finally {
          await renderer.unmount()
        }
      }
    } finally {
      clock.mockRestore()
    }
  })
})
