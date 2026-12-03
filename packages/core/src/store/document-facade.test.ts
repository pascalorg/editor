import { afterEach, expect, test } from 'bun:test'
import { isProxy } from 'node:util/types'
import { z } from 'zod'
import { SceneDocument } from '../document/scene-document'
import { createTerrainField } from '../lib/terrain-field'
import { nodeRegistry, registerNode } from '../registry/registry'
import { diffSceneDocuments } from '../runtime/patch'
import { ItemNode, LevelNode, SiteNode } from '../schema'
import { BaseNode } from '../schema/base'
import {
  isRestoringSceneHistory,
  readSceneSnapshot,
  type SceneCommit,
  sceneSnapshotBoundary,
  subscribeSceneCommits,
} from './history-control'
import { createSceneEnvironment } from './scene-environment'
import useLiveNodeOverrides from './use-live-node-overrides'
import useLiveTerrain from './use-live-terrain'
import useLiveTransforms from './use-live-transforms'
import useScene, {
  applySceneSnapshot,
  createSceneStore,
  nextSceneOperationState,
} from './use-scene'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}
const asset = {
  id: 'fixture',
  name: 'Fixture',
  category: 'test',
  src: '/fixture.glb',
  thumbnail: '',
}
function fixture() {
  const environment = createSceneEnvironment('facade-test')
  const store = createSceneStore(environment)
  const level = LevelNode.parse({})
  const item = ItemNode.parse({ parentId: level.id, asset })
  level.children.push(item.id)
  store.setState({ nodes: { [level.id]: level, [item.id]: item }, rootNodeIds: [] })
  store.temporal.getState().clear()
  return { environment, store, level, item }
}

test('legacy subscription writes settle into one exact patch and inverse', () => {
  const { environment, store, item, level } = fixture()
  const before = store.document.snapshot()
  const commits: SceneCommit[] = []
  const stopCommit = environment.run(() => subscribeSceneCommits((commit) => commits.push(commit)))
  const notifications: Array<
    [ReturnType<typeof store.getState>, ReturnType<typeof store.getState>]
  > = []
  const stop = store.subscribe((state, previous) => {
    notifications.push([state, previous])
    if (state.nodes[item.id]?.name !== 'Authored' || state.nodes[level.id]?.name === 'Derived')
      return
    store.temporal.getState().pause()
    try {
      state.updateNode(level.id, { name: 'Derived' })
    } finally {
      store.temporal.getState().resume()
    }
  })
  store.getState().updateNode(item.id, { name: 'Authored' })
  stop()
  expect(commits).toHaveLength(1)
  expect(store.temporal.getState().pastStates).toHaveLength(1)
  expect(notifications[0]![1].nodes[item.id]?.name).toBeUndefined()
  expect(notifications[0]![0].nodes[item.id]?.name).toBe('Authored')
  const mirror = new SceneDocument(before)
  mirror.apply(commits[0]!.patch, mirror.revision(), { origin: 'host', history: 'ignore' })
  expect(mirror.snapshot()).toEqual(store.document.snapshot())
  mirror.apply(commits[0]!.inverse, mirror.revision(), { origin: 'host', history: 'ignore' })
  expect(mirror.snapshot()).toEqual(before)
  const restoring: boolean[] = []
  const stopRestore = store.subscribe(() => restoring.push(isRestoringSceneHistory()))
  store.temporal.getState().undo()
  expect(restoring.every(Boolean)).toBe(true)
  expect(store.document.snapshot()).toEqual(before)
  stopRestore()
  stopCommit()
})

test('compatibility writes normalize roots, notify on a cloned no-op, and count full diffs', () => {
  const { store, item, level } = fixture()
  expect(store.getState().rootNodeIds).toEqual([level.id])
  const fullDiffs = store.diagnostics.fullDiffs
  let notifications = 0
  const stop = store.subscribe(() => notifications++)
  const before = store.getState().nodes
  store.setState({ nodes: { ...before } })
  expect(notifications).toBe(1)
  expect(store.getState().nodes).toBe(before)
  expect(store.getState().nodes[item.id]).toBe(before[item.id])
  expect(store.diagnostics.fullDiffs).toBe(fullDiffs + 1)
  expect(store.temporal.getState().pastStates).toHaveLength(0)
  store.getState().updateNode(item.id, { name: 'Changed' })
  expect(store.diagnostics.fullDiffs).toBe(fullDiffs + 1)
  stop()
})

test('document and facade share one frozen plain nodes record through edit, undo and redo', () => {
  const { store, item } = fixture()
  const cache = new WeakMap<object, string | undefined>()
  let fills = 0
  const read = (nodes: ReturnType<typeof store.getState>['nodes']) => {
    if (!cache.has(nodes)) {
      fills++
      cache.set(nodes, nodes[item.id]?.name)
    }
    return cache.get(nodes)
  }
  const check = (name: string | undefined, versions: number) => {
    const nodes = store.getState().nodes
    expect(nodes).toBe(store.document.view().nodes)
    expect(nodes).toBe(store.document.snapshot().nodes)
    expect(Object.isFrozen(nodes)).toBe(true)
    expect(isProxy(nodes)).toBe(false)
    expect(Object.getPrototypeOf(nodes)).toBe(Object.prototype)
    expect(read(nodes)).toBe(name)
    expect(read(store.document.view().nodes)).toBe(name)
    expect(fills).toBe(versions)
    return nodes
  }
  const original = check(undefined, 1)
  const position = original[item.id]!.position
  const stop = store.subscribe((state) => {
    expect(state.nodes).toBe(store.document.view().nodes)
    read(state.nodes)
  })
  store.getState().updateNode(item.id, { name: 'Edited' })
  const edited = check('Edited', 2)
  store.temporal.getState().undo()
  check(undefined, 3)
  expect(store.getState().nodes[item.id]!.position).toBe(position)
  store.temporal.getState().redo()
  check('Edited', 4)
  expect(store.getState().nodes[item.id]!.position).toBe(position)
  expect(original[item.id]?.name).toBeUndefined()
  expect(edited[item.id]?.name).toBe('Edited')
  stop()
})

test('a legacy listener can rejoin after other derivations within the same notification', () => {
  const { store, item, level } = fixture()
  let turn: unknown
  let stop = () => {}
  const listen = (_state: unknown, before: unknown) => {
    if (turn !== before) {
      turn = before
      stop()
      stop = store.subscribe(listen)
      return
    }
    if (store.getState().nodes[level.id]?.name === 'Room')
      store.getState().updateNode(item.id, { name: 'Trim' })
  }
  stop = store.subscribe(listen)
  const stopRoom = store.subscribe(() => {
    if (store.getState().nodes[item.id]?.name === 'Wall')
      store.getState().updateNode(level.id, { name: 'Room' })
  })
  store.getState().updateNode(item.id, { name: 'Wall' })
  expect(store.getState().nodes[item.id]?.name).toBe('Trim')
  expect(store.temporal.getState().pastStates).toHaveLength(1)
  stop()
  stopRoom()
  store.temporal.getState().undo()
  expect(store.getState().nodes[level.id]?.name).toBeUndefined()
  expect(store.getState().nodes[item.id]?.name).toBeUndefined()
})

test('failed legacy subscription writes roll back the document, facade and history', () => {
  const { store, item, level } = fixture()
  const before = store.getState()
  const stop = store.subscribe((state) => {
    if (state.nodes[item.id]?.name !== 'Fail') return
    state.updateNode(level.id, { name: 'Also rolled back' })
    throw new Error('Rejected derivation')
  })
  expect(() => store.getState().updateNode(item.id, { name: 'Fail' })).toThrow(
    'Rejected derivation',
  )
  expect(store.getState()).toBe(before)
  expect(store.document.get(level.id)?.name).toBeUndefined()
  expect(store.temporal.getState().pastStates).toHaveLength(0)
  stop()
  store.getState().updateNode(item.id, { name: 'Accepted' })
  expect(store.getState().nodes[item.id]?.name).toBe('Accepted')
})

test('a failed undo restores the facade and history and can be retried', () => {
  const { store, item } = fixture()
  store.getState().updateNode(item.id, { name: 'Saved' })
  const before = store.getState()
  const stop = store.subscribe(() => {
    if (isRestoringSceneHistory()) throw new Error('Rejected replay')
  })
  expect(() => store.temporal.getState().undo()).toThrow('Rejected replay')
  expect(store.getState()).toBe(before)
  expect(store.document.get(item.id)?.name).toBe('Saved')
  expect(store.temporal.getState().pastStates).toHaveLength(1)
  expect(store.temporal.getState().futureStates).toHaveLength(0)
  stop()
  store.temporal.getState().undo()
  expect(store.getState().nodes[item.id]?.name).toBeUndefined()
  expect(store.temporal.getState().pastStates).toHaveLength(0)
  expect(store.temporal.getState().futureStates).toHaveLength(1)
})

test('history keeps 50 lazy entry tokens, groups gestures, and maps boolean pauses', () => {
  const { store, item } = fixture()
  const snapshots = store.document.diagnostics.snapshots
  store.temporal.getState().pause()
  store.temporal.getState().pause()
  expect(store.document.history.isPaused()).toBe(true)
  store.temporal.getState().resume()
  expect(store.document.history.isPaused()).toBe(false)
  const tracked = store.temporal.getState()
  store.temporal.getState().pause()
  store.temporal.setState(tracked)
  expect(store.document.history.isPaused()).toBe(false)
  store.transaction(() => {
    store.getState().updateNode(item.id, { name: 'First' })
    store.getState().updateNode(item.id, { name: 'Second' })
  })
  expect(store.temporal.getState().pastStates).toHaveLength(1)
  for (let index = 0; index < 55; index++)
    store.getState().updateNode(item.id, { name: `Edit ${index}` })
  expect(store.temporal.getState().pastStates).toHaveLength(50)
  expect(store.document.diagnostics.snapshots).toBe(snapshots)
  const history = store.temporal.getState()
  const token = history.pastStates.at(-1)!
  expect(token.nodes[item.id]?.name).toBe('Edit 53')
  expect(store.document.diagnostics.snapshots).toBe(snapshots + 1)
  store.temporal.getState().undo(2)
  expect(store.getState().nodes[item.id]?.name).toBe('Edit 52')
  store.temporal.setState({ pastStates: history.pastStates, futureStates: history.futureStates })
  expect(store.temporal.getState().pastStates.at(-1)).toBe(token)
})

test('temporal save callbacks run for recorded edits and can be removed', () => {
  const { store, item } = fixture()
  const saves: Array<[unknown, unknown]> = []
  store.temporal.getState().setOnSave((before, after) => {
    saves.push([before.nodes[item.id]?.name, after.nodes[item.id]?.name])
  })
  store.getState().updateNode(item.id, { name: 'Saved' })
  store.temporal.getState().undo()
  store.temporal.getState().redo()
  store.temporal.getState().pause()
  store.getState().updateNode(item.id, { name: 'Ignored' })
  store.temporal.getState().resume()
  expect(saves).toEqual([[undefined, 'Saved']])
  store.temporal.getState().setOnSave(undefined)
  store.getState().updateNode(item.id, { name: 'Unobserved' })
  expect(saves).toHaveLength(1)
})

test('an identical load publishes the normalized document and clears history', () => {
  const { store, item, level } = fixture()
  const nodes = { [level.id]: { ...level, children: [item.id, 'item_missing'] }, [item.id]: item }
  store.getState().setScene(nodes as never, [])
  store.getState().updateNode(item.id, { name: 'Temporary' })
  store.getState().setScene(nodes as never, [])
  store.getState().setScene(nodes as never, [])
  expect(store.getState().nodes[level.id]?.children).toEqual([item.id])
  expect(store.getState().nodes).toEqual(store.document.snapshot().nodes)
  expect(store.temporal.getState().pastStates).toHaveLength(0)
})

test('loading and editing preserves schema-invalid stored children for validation', () => {
  const { store } = fixture()
  const site = { ...SiteNode.parse({ id: 'site_invalid' }), children: null }
  store.getState().setScene({ [site.id]: site } as never, [site.id])
  store.setState({ nodes: { [site.id]: { ...site, name: 'Inspect me' } } } as never)
  expect(store.getState().nodes[site.id]).toMatchObject({ children: null, name: 'Inspect me' })
  store.temporal.getState().undo()
  expect(store.getState().nodes[site.id]).toMatchObject({ children: null })
  expect(SiteNode.safeParse(store.getState().nodes[site.id]).success).toBe(false)
})

test('a snapshot that cannot be cloned leaves the facade and document at the previous scene', () => {
  const { store, item } = fixture()
  store.getState().updateNode(item.id, { name: 'Keep me' })
  const before = store.getState().nodes,
    revision = store.document.revision()
  const site = SiteNode.parse({ metadata: { callback: () => {} } })
  expect(() => store.getState().setScene({ [site.id]: site }, [site.id])).toThrow()
  expect(store.getState().nodes).toBe(before)
  expect(store.document.revision()).toBe(revision)
  store.temporal.getState().undo()
  expect(store.getState().nodes[item.id]?.name).toBeUndefined()
})

test('explicit undefined and a removed field remain distinct through facade edits and undo', () => {
  const { store, item } = fixture()
  store.getState().updateNode(item.id, { name: 'Named' })
  store.setState({
    nodes: {
      ...store.getState().nodes,
      [item.id]: { ...store.getState().nodes[item.id]!, name: undefined },
    },
  })
  expect(Object.hasOwn(store.getState().nodes[item.id]!, 'name')).toBe(true)
  expect(store.getState().nodes[item.id]!.name).toBeUndefined()
  store.temporal.getState().undo()
  expect(store.getState().nodes[item.id]!.name).toBe('Named')
  store.temporal.getState().redo()
  expect(Object.hasOwn(store.getState().nodes[item.id]!, 'name')).toBe(true)
  const { name: _, ...withoutName } = store.getState().nodes[item.id]!
  store.setState({ nodes: { ...store.getState().nodes, [item.id]: withoutName } })
  expect(Object.hasOwn(store.getState().nodes[item.id]!, 'name')).toBe(false)
})

test('deletion dirties the parent and keeps untouched siblings clean', () => {
  const { store, item, level } = fixture()
  const sibling = ItemNode.parse({ parentId: level.id, asset })
  store.getState().createNode(sibling, level.id)
  const previous = store.getState().nodes[sibling.id]
  store.getState().dirtyNodes.clear()
  store.getState().deleteNode(item.id)
  expect(store.getState().dirtyNodes.has(sibling.id)).toBe(false)
  expect(store.getState().nodes[sibling.id]).toBe(previous)
})

test('same-id type replacement roundtrips through the legacy operation interpreter', () => {
  const restore = nodeRegistry._snapshot()
  try {
    for (const kind of ['facade-first', 'facade-second'])
      registerNode({
        kind,
        schema: BaseNode.extend({ type: z.literal(kind) }),
        schemaVersion: 1,
        category: 'furnish',
        defaults: () => ({}),
        capabilities: {},
      })
    const { store, item } = fixture()
    const first = { ...item, type: 'facade-first' } as never
    store.setState({ nodes: { ...store.getState().nodes, [item.id]: first } })
    store.temporal.getState().clear()
    const before = store.document.snapshot()
    store.getState().createNode({ ...item, type: 'facade-second' } as never)
    const after = store.document.snapshot()
    const patch = diffSceneDocuments(before, after)
    expect(patch.nodeCreates).toHaveLength(1)
    expect(patch.nodeDeletes).toHaveLength(1)
    expect(nextSceneOperationState(before, patch)?.nodes[item.id]?.type).toBe('facade-second')
    store.temporal.getState().undo()
    expect(store.getState().nodes[item.id]?.type).toBe('facade-first')
  } finally {
    restore()
  }
})

afterEach(() => useScene.document.transient.clearAll())
test('preview owners merge, cancel independently, and all channels clear on snapshot load', () => {
  const transient = useScene.document.transient
  const revision = useScene.document.revision()
  transient.publish('remote', {
    overrides: { item_preview: { name: 'Remote', visible: false } },
    transforms: { item_preview: { position: [1, 0, 0], rotation: 0 } },
  })
  useLiveNodeOverrides.getState().set('item_preview', { name: 'Local' })
  expect(useLiveNodeOverrides.getState().get('item_preview')).toEqual({
    name: 'Local',
    visible: false,
  })
  useLiveNodeOverrides.getState().clearAll()
  expect(useLiveNodeOverrides.getState().get('item_preview')?.name).toBe('Remote')
  expect(useLiveTransforms.getState().get('item_preview')?.position).toEqual([1, 0, 0])
  useLiveTerrain
    .getState()
    .begin('site_preview', createTerrainField({ cols: 3, rows: 3, spacing: 1 }))
  expect(useScene.document.revision()).toBe(revision)
  const snapshot = useScene.document.snapshot()
  useScene.temporal.getState().clear()
  applySceneSnapshot(snapshot, { origin: 'host' })
  expect([...transient.entries()]).toHaveLength(0)
  expect(useLiveTerrain.getState().strokes.size).toBe(0)
  expect(useLiveTransforms.getState().transforms.size).toBe(0)
})

test('commit readers retain indexed boundaries without materializing cloneable snapshots', () => {
  const { environment, store, item } = fixture()
  const commits: SceneCommit[] = []
  const stop = environment.run(() => subscribeSceneCommits((commit) => commits.push(commit)))
  try {
    store.getState().updateNode(item.id, { name: 'Edited' })
    const commit = commits[0]!
    const enumerations = store.document.diagnostics.nodeEnumerations
    expect(readSceneSnapshot(commit.before).nodes[item.id]?.name).not.toBe('Edited')
    const retained = readSceneSnapshot(sceneSnapshotBoundary(commit.current))
    expect(retained.nodes[item.id]?.name).toBe('Edited')
    expect(store.document.diagnostics.nodeEnumerations).toBe(enumerations)
    store.getState().updateNode(item.id, { name: 'Later' })
    expect(retained.nodes[item.id]?.name).toBe('Edited')
    expect(structuredClone(commit.current).nodes[item.id]?.name).toBe('Edited')
  } finally {
    stop()
    environment.dispose()
  }
})
