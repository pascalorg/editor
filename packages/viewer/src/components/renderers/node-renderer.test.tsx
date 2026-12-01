import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  useChildIds,
  useNode,
  useNodesOfKind,
  useScene,
  useSceneNodeSelector,
  WallNode,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { NodeRenderer } from '../../index'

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
          schemaVersion: 1,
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
    const walls = Array.from({ length: 200 }, (_, i) =>
      WallNode.parse({
        id: `wall_scoped_${i}`,
        parentId: 'level_scoped',
        start: [i * 5, 0],
        end: [i * 5 + 3, 0],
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
    expect(renders.size).toBe(201)
    renders.clear()
    await act(async () => {
      useScene.getState().updateNode(walls[0]!.id, { end: [4, 1] })
    })
    expect([...renders.keys()]).toEqual([walls[0]!.id])
    renders.clear()
    await act(async () => {
      useScene.temporal.getState().undo()
    })
    expect([...renders.keys()]).toEqual([walls[0]!.id])
    renders.clear()
    await act(async () => {
      useScene.getState().updateNode(level.id, { name: 'Renamed level' })
    })
    expect([...renders.keys()]).toEqual([level.id])
  } finally {
    await renderer?.unmount()
    restoreRegistry()
    useScene.setState(scene)
  }
})

test('scoped reads follow missing ids, changed dependencies, kind membership and child order', async () => {
  const scene = useScene.getState()
  const first = WallNode.parse({
    id: 'wall_scoped_first',
    start: [0, 0],
    end: [3, 0],
    parentId: 'level_scoped_first',
  })
  const second = WallNode.parse({
    id: 'wall_scoped_second',
    start: [5, 0],
    end: [8, 0],
    parentId: 'level_scoped_second',
  })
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
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    useScene.setState({
      nodes: { [a.id]: a, [b.id]: b, [second.id]: second },
      rootNodeIds: [a.id, b.id],
    })
    renderer = await create(<Probe />)
    expect(seen).toEqual([undefined, undefined, 1, [second.id]])
    await act(async () => {
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.createNode(first),
      )
    })
    expect(seen.slice(1, 3)).toEqual(['First', 2])
    await act(async () => {
      useScene.getState().updateNode(first.id, { parentId: b.id })
    })
    expect(seen[1]).toBe('Second')
    renders = 0
    await act(async () => {
      useScene.getState().updateNode(a.id, { name: 'No longer read' })
    })
    expect(renders).toBe(0)
    await act(async () => {
      useScene.getState().updateNode(b.id, { name: 'New parent' })
    })
    expect(seen[1]).toBe('New parent')
    await act(async () => {
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) => {
        tx.reorderChildren(b.id, [first.id, second.id])
      })
    })
    expect(seen[3]).toEqual([first.id, second.id])
    await act(async () => {
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.deleteNode(first.id),
      )
    })
    expect(seen).toEqual([undefined, undefined, 1, [second.id]])
  } finally {
    await renderer?.unmount()
    useScene.setState(scene)
  }
})

test('enumerating selectors and frame readers share one plain record through undo and redo', async () => {
  const scene = useScene.getState()
  const wall = WallNode.parse({ id: 'wall_shared_snapshot', start: [0, 0], end: [3, 0] })
  const cache = new WeakMap<object, string>()
  let scans = 0
  let seen = ''
  const sum = (nodes: Record<string, AnyNode>) => {
    const hit = cache.get(nodes)
    if (hit !== undefined) return hit
    const names = Object.values(nodes)
      .map((node) => node.name)
      .join(',')
    scans++
    cache.set(nodes, names)
    return names
  }
  function Probe() {
    seen = useSceneNodeSelector((nodes) => sum(nodes))
    return null
  }
  const checkSharedCache = (fills: number) => {
    expect(sum(useScene.getState().nodes)).toBe(seen)
    expect(sum(useScene.document.view().nodes)).toBe(seen)
    expect(scans).toBe(fills)
  }
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    useScene.setState({ nodes: { [wall.id]: wall }, rootNodeIds: [wall.id] })
    useScene.temporal.getState().clear()
    const enumerations = useScene.document.diagnostics.nodeEnumerations
    const snapshots = useScene.document.diagnostics.snapshots
    renderer = await create(
      <group>
        {Array.from({ length: 40 }, (_, i) => (
          <Probe key={i} />
        ))}
      </group>,
    )
    checkSharedCache(1)
    const original = seen
    await act(async () => {
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.updateNode(wall.id, { name: 'Changed' }),
      )
    })
    expect(seen).toBe('Changed')
    checkSharedCache(2)
    await act(async () => {
      useScene.temporal.getState().undo()
    })
    expect(seen).toBe(original)
    checkSharedCache(3)
    await act(async () => {
      useScene.temporal.getState().redo()
    })
    expect(seen).toBe('Changed')
    checkSharedCache(4)
    expect(useScene.document.diagnostics.snapshots).toBe(snapshots)
    expect(useScene.document.diagnostics.nodeEnumerations - enumerations).toBe(4)
  } finally {
    await renderer?.unmount()
    useScene.setState(scene)
  }
})

test('inline selectors retain subscriptions and follow changed render inputs at the same revision', async () => {
  const scene = useScene.getState()
  const first = WallNode.parse({
    id: 'wall_first_input',
    name: 'First',
    start: [0, 0],
    end: [3, 0],
  })
  const second = WallNode.parse({
    id: 'wall_second_input',
    name: 'Second',
    start: [0, 0],
    end: [3, 0],
  })
  let seen = ''
  let renders = 0
  function Probe({ id, prefix }: { id: string; prefix: string }) {
    renders++
    seen = useSceneNodeSelector((nodes) => prefix + nodes[id]?.name)
    return null
  }
  const subscribe = spyOn(useScene.document, 'subscribeNode')
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    useScene.setState({
      nodes: { [first.id]: first, [second.id]: second },
      rootNodeIds: [first.id, second.id],
    })
    renderer = await create(<Probe id={first.id} prefix="" />)
    const subscriptions = subscribe.mock.calls.length
    await renderer.update(<Probe id={first.id} prefix="Selected: " />)
    expect(seen).toBe('Selected: First')
    expect(subscribe.mock.calls.length).toBe(subscriptions)
    await renderer.update(<Probe id={second.id} prefix="Selected: " />)
    expect(seen).toBe('Selected: Second')
    renders = 0
    await act(async () => {
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.updateNode(first.id, { name: 'No longer selected' }),
      )
    })
    expect(renders).toBe(0)
    await act(async () => {
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.updateNode(second.id, { name: 'Updated' }),
      )
    })
    expect(seen).toBe('Selected: Updated')
  } finally {
    await renderer?.unmount()
    subscribe.mockRestore()
    useScene.setState(scene)
  }
})
