import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  queryNodes,
  useChildIds,
  useNode,
  useNodesOfKind,
  useScene,
  useSceneNodeSelector,
  WallNode,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { Suspense } from 'react'
import { NodeRenderer } from '../../index'
import { ViewerEngineContext } from '../viewer/viewer-island'

const globals = ['cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
const previous = new Map<string, PropertyDescriptor | undefined>()
beforeEach(() => {
  for (const key of globals) previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  globalThis.cancelAnimationFrame ??= () => {}
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})
afterEach(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

test('editing and undoing one wall renders only that wall, including through its parent', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const renders = new Map<string, number>()
  const count = (id: string) => renders.set(id, (renders.get(id) ?? 0) + 1)
  function Wall({ node }: { node: AnyNode }) {
    count(node.id)
    return <group name={node.name} />
  }
  function Level({ node }: { node: AnyNode }) {
    count(node.id)
    return (
      <group>
        {useChildIds(node.id).map((id) => (
          <NodeRenderer key={id} nodeId={id} />
        ))}
      </group>
    )
  }
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    await loadPlugin({
      id: 'fixture:scoped-render',
      apiVersion: 1,
      nodes: [
        {
          kind: 'wall',
          elementBase: true,
          schemaVersion: 13,
          schema: WallNode,
          defaults: () => ({}),
          renderer: { kind: 'parametric', module: async () => ({ default: Wall }) },
        },
        {
          kind: 'level',
          schemaVersion: 1,
          schema: LevelNode,
          defaults: () => ({}),
          renderer: { kind: 'parametric', module: async () => ({ default: Level }) },
        },
      ] as AnyNodeDefinition[],
    })
    const walls = Array.from({ length: 20 }, (_, i) =>
      WallNode.parse({
        id: `wall_scoped_${i}`,
        parentId: 'level_scoped',
        start: [i, 0],
        end: [i, 1],
      }),
    )
    const level = LevelNode.parse({ id: 'level_scoped', children: walls.map((wall) => wall.id) })
    useScene.setState({
      nodes: Object.fromEntries([level, ...walls].map((node) => [node.id, node])),
      rootNodeIds: [level.id],
      installedPlugins: ['fixture:scoped-render'],
    })
    useScene.temporal.getState().clear()
    renderer = await create(<NodeRenderer nodeId={level.id} />)
    await act(async () => {})
    expect(renders.size).toBe(21)
    const edits: [() => void, string][] = [
      [() => useScene.getState().updateNode(walls[0]!.id, { end: [4, 1] }), walls[0]!.id],
      [() => useScene.temporal.getState().undo(), walls[0]!.id],
      [() => useScene.getState().updateNode(level.id, { name: 'Renamed level' }), level.id],
    ]
    for (const [edit, rendered] of edits) {
      renders.clear()
      await act(async () => edit())
      expect([...renders.keys()]).toEqual([rendered])
    }
  } finally {
    await renderer?.unmount()
    restoreRegistry()
    useScene.setState(scene)
  }
})

test('scoped reads follow missing ids, changed dependencies, kind membership and child order', async () => {
  const scene = useScene.getState()
  const wall = (id: string, parentId: string) =>
    WallNode.parse({ id, parentId, start: [0, 0], end: [3, 0] })
  const first = wall('wall_scoped_first', 'level_scoped_first')
  const second = wall('wall_scoped_second', 'level_scoped_second')
  const a = LevelNode.parse({ id: 'level_scoped_first', name: 'First', children: [first.id] })
  const b = LevelNode.parse({ id: 'level_scoped_second', name: 'Second', children: [second.id] })
  let seen: unknown[] = []
  let renders = 0
  function Probe() {
    renders++
    const node = useNode(first.id)
    const name = useSceneNodeSelector((nodes) => {
      const wall = nodes[first.id]
      return wall?.parentId ? nodes[wall.parentId]?.name : undefined
    })
    const walls = useNodesOfKind('wall')
    const children = useChildIds(b.id)
    seen = [node?.name, name, walls.length, [...children]]
    return null
  }
  const transact = (run: Parameters<typeof useScene.document.transact>[1]) =>
    act(async () => {
      useScene.document.transact({ origin: 'local', history: 'record' }, run)
    })
  useScene.setState({
    nodes: { [a.id]: a, [b.id]: b, [second.id]: second },
    rootNodeIds: [a.id, b.id],
  })
  const renderer = await create(<Probe />)
  try {
    expect(seen).toEqual([undefined, undefined, 1, [second.id]])
    await transact((tx) => tx.createNode(first))
    expect(seen.slice(1, 3)).toEqual(['First', 2])
    await transact((tx) => tx.updateNode(first.id, { parentId: b.id }))
    expect(seen[1]).toBe('Second')
    renders = 0
    await transact((tx) => tx.updateNode(a.id, { name: 'No longer read' }))
    expect(renders).toBe(0)
    await transact((tx) => tx.reorderChildren(b.id, [first.id, second.id]))
    expect(seen[3]).toEqual([first.id, second.id])
    await transact((tx) => tx.deleteNode(first.id))
    expect(seen).toEqual([undefined, undefined, 1, [second.id]])
  } finally {
    await renderer.unmount()
    useScene.setState(scene)
  }
})

test('a mounted query follows membership, scene order and explicit sibling order across read modes', async () => {
  const saved = useScene.getState()
  const doc = useScene.document
  const a = LevelNode.parse({ id: 'level_query_a' })
  const b = LevelNode.parse({ id: 'level_query_b' })
  const mode = LevelNode.parse({ id: 'level_mode' })
  const wall = (id: string, parentId: string) =>
    WallNode.parse({ id, parentId, start: [0, 0], end: [3, 0] })
  const first = wall('wall_query_first', a.id)
  const second = wall('wall_query_second', b.id)
  const where = { type: 'wall', parentId: a.id }
  const select = (nodes: Record<string, AnyNode>) => {
    const read = nodes[mode.id]?.name
    if (read === 'all')
      return Object.values(nodes)
        .map((n) => n.name)
        .join()
    if (read === 'direct') return nodes[first.id]?.name ?? ''
    const matches = queryNodes(nodes, where)
    // Parent notifications must not mask a missed insertion or departure.
    const parent = read === 'ordered' ? nodes[a.id] : undefined
    return JSON.stringify([
      matches.map((n) => [n.id, n.name]),
      parent?.type === 'level' && parent.children,
    ])
  }
  let shown = ''
  function Probe() {
    shown = useSceneNodeSelector(select)
    return null
  }
  useScene.setState({
    nodes: { [a.id]: a, [b.id]: b, [mode.id]: mode },
    rootNodeIds: [a.id, b.id, mode.id],
  })
  const renderer = await create(<Probe />)
  const check = () => expect(shown).toBe(select({ ...doc.view().nodes }))
  const edit = async (run: Parameters<typeof doc.transact>[1]) => {
    await act(async () => {
      doc.transact({ origin: 'local', history: 'record' }, run)
    })
    check()
  }
  try {
    check()
    await edit((tx) => tx.createNode(first))
    await edit((tx) => tx.createNode(second))
    await edit((tx) => tx.updateNode(second.id, { parentId: a.id }))
    await edit((tx) => tx.updateNode(mode.id, { name: 'ordered' }))
    await edit((tx) => tx.reorderChildren(a.id, [second.id, first.id]))
    await edit((tx) => tx.updateNode(mode.id, { name: 'scoped' }))
    await edit((tx) => tx.updateNode(first.id, { name: 'Renamed' }))
    await edit((tx) => tx.deleteNode(first.id))
    await act(async () => {
      doc.history.undo()
    })
    check()
    // A load can reuse every node object but change record order.
    const snapshot = doc.snapshot()
    await act(async () => {
      doc.load({ ...snapshot, nodes: Object.fromEntries(Object.entries(snapshot.nodes).reverse()) })
    })
    check()
    await edit((tx) => tx.updateNode(mode.id, { name: 'all' }))
    await edit((tx) => tx.updateNode(b.id, { name: 'Visible only to a full read' }))
    await edit((tx) => tx.updateNode(mode.id, { name: 'direct' }))
    await edit((tx) => tx.updateNode(first.id, { name: 'Direct' }))
    const unrelated = async (name: string) => {
      const before = doc.diagnostics.nodeEnumerations
      await act(async () => {
        doc.transact({ origin: 'local', history: 'ignore' }, (tx) => tx.updateNode(b.id, { name }))
      })
      expect(doc.diagnostics.nodeEnumerations).toBe(before)
      check()
    }
    await unrelated('Outside direct read')
    await edit((tx) => tx.updateNode(mode.id, { name: 'scoped' }))
    await unrelated('Outside query')
    await edit((tx) => tx.updateNode(second.id, { parentId: b.id }))
    await edit((tx) => tx.deleteNode(first.id))
    await edit((tx) => tx.updateNode(second.id, { parentId: a.id }))
  } finally {
    await renderer.unmount()
    useScene.setState(saved)
  }
})

test('a compiled-geometry node mounts no React group before its publication, and falls back when it becomes an island', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  let drawn = 0
  try {
    await loadPlugin({
      id: 'fixture:compiled-pending',
      apiVersion: 1,
      nodes: [
        {
          kind: 'wall',
          elementBase: true,
          schemaVersion: 13,
          schema: WallNode,
          defaults: () => ({}),
          renderer: {
            kind: 'parametric',
            module: async () => ({
              default: () => {
                drawn++
                return <group />
              },
            }),
          },
          compiledGeometry: { build: () => ({ parts: [] }), dependencies: () => null },
        },
      ] as unknown as AnyNodeDefinition[],
    })
    const wall = WallNode.parse({ id: 'wall_pending', start: [0, 0], end: [1, 0] })
    useScene.setState({
      nodes: { [wall.id]: wall },
      rootNodeIds: [wall.id],
      installedPlugins: ['fixture:compiled-pending'],
    })
    const listeners = new Set<() => void>()
    let version = 0
    const compiler = {
      identity: { nodes: new Map<string, Set<string>>() },
      islandNodes: new Set<string>(),
      emptyNodes: new Set<string>(),
      subscribeOwnership: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      readOwnership: () => version,
    }
    const engine = { compiler } as never
    renderer = await create(
      <ViewerEngineContext.Provider value={engine}>
        <NodeRenderer nodeId={wall.id} />
      </ViewerEngineContext.Provider>,
    )
    await act(async () => {})
    // Pending publication: the compiler will draw it, so React mounts nothing for it.
    expect(renderer.scene.children).toHaveLength(0)
    // A failed build makes it an island: the React renderer takes over.
    await act(async () => {
      compiler.islandNodes.add(wall.id)
      version++
      for (const listener of listeners) listener()
    })
    expect(renderer.scene.children).toHaveLength(1)
    const before = drawn
    expect(before).toBeGreaterThan(0)
    // Another node changing hands is nothing to this one.
    await act(async () => {
      compiler.islandNodes.add('wall_other')
      version++
      for (const listener of listeners) listener()
    })
    expect(drawn).toBe(before)
  } finally {
    await renderer?.unmount()
    restoreRegistry()
    useScene.setState(scene)
  }
})

test('a renderer that suspends on its own model hides neither its sibling nor their host', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  env.IS_REACT_ACT_ENVIRONMENT = true
  let loaded = false
  let land = () => {}
  const model = new Promise<void>((resolve) => {
    land = () => {
      loaded = true
      resolve()
    }
  })
  function Wall({ node }: { node: AnyNode }) {
    if (node.id === 'wall_slow' && !loaded) throw model
    return <group name={node.id} />
  }
  function Level({ node }: { node: AnyNode }) {
    return (
      <group name={node.id}>
        {useChildIds(node.id).map((id) => (
          <NodeRenderer key={id} nodeId={id} />
        ))}
      </group>
    )
  }
  const parametric = (component: unknown) => ({
    kind: 'parametric',
    module: async () => ({ default: component }),
  })
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    await loadPlugin({
      id: 'fixture:suspends',
      apiVersion: 1,
      nodes: [
        {
          kind: 'wall',
          elementBase: true,
          schemaVersion: 13,
          schema: WallNode,
          defaults: () => ({}),
          renderer: parametric(Wall),
        },
        {
          kind: 'level',
          schemaVersion: 1,
          schema: LevelNode,
          defaults: () => ({}),
          renderer: parametric(Level),
        },
      ] as unknown as AnyNodeDefinition[],
    })
    const walls = ['wall_slow', 'wall_ready'].map((id, i) =>
      WallNode.parse({ id, parentId: 'level_suspends', start: [i, 0], end: [i, 1] }),
    )
    const level = LevelNode.parse({ id: 'level_suspends', children: walls.map(({ id }) => id) })
    useScene.setState({
      nodes: Object.fromEntries([level, ...walls].map((node) => [node.id, node])),
      rootNodeIds: [level.id],
      installedPlugins: ['fixture:suspends'],
    })
    // The viewer's own boundary, around the whole scene.
    renderer = await create(
      <Suspense fallback={<group name="whole-scene-fallback" />}>
        <NodeRenderer nodeId={level.id} />
      </Suspense>,
    )
    await act(async () => {})
    const shown = () => {
      const names: string[] = []
      renderer!.scene.instance.traverseVisible((object) => {
        if (object.name) names.push(object.name)
      })
      return names
    }
    expect(shown()).toEqual(['level_suspends', 'wall_ready'])
    await act(async () => land())
    expect(shown().sort()).toEqual(['level_suspends', 'wall_ready', 'wall_slow'])
  } finally {
    await renderer?.unmount()
    restoreRegistry()
    useScene.setState(scene)
    delete env.IS_REACT_ACT_ENVIRONMENT
  }
})
