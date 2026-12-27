import { afterEach, expect, test } from 'bun:test'
import { isProxy } from 'node:util/types'
import { z } from 'zod'
import { SceneDocument } from '../document/scene-document'
import { createTerrainField } from '../lib/terrain-field'
import { nodeRegistry, registerNode } from '../registry/registry'
import { createSceneApi } from '../registry/scene-api'
import { diffSceneDocuments } from '../runtime/patch'
import { ItemNode, LevelNode, SiteNode } from '../schema'
import { BaseNode } from '../schema/base'
import { isRestoringSceneHistory, type SceneCommit, subscribeSceneCommits } from './history-control'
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
const asset = { id: 'fixture', name: 'Fixture', category: 'test', src: '/f.glb', thumbnail: '' }
const host = { origin: 'host', history: 'ignore' } as const
function fixture() {
  const environment = createSceneEnvironment('facade-test')
  const store = createSceneStore(environment)
  const level = LevelNode.parse({})
  const item = ItemNode.parse({ parentId: level.id, asset })
  level.children.push(item.id)
  store.setState({ nodes: { [level.id]: level, [item.id]: item }, rootNodeIds: [] })
  store.temporal.getState().clear()
  const state = () => store.getState()
  const temporal = () => store.temporal.getState()
  const name = (nodeId: string = item.id) => state().nodes[nodeId as typeof item.id]?.name
  const rename = (value: string, nodeId: string = item.id) =>
    state().updateNode(nodeId as typeof item.id, { name: value })
  const commits: SceneCommit[] = []
  environment.run(() => subscribeSceneCommits((commit) => commits.push(commit)))
  return { environment, store, level, item, state, temporal, name, rename, commits }
}

test('legacy subscription writes settle into one exact patch and inverse', () => {
  const { store, item, level, temporal, name, rename, commits } = fixture()
  const before = store.document.snapshot()
  const seen: (string | undefined)[][] = []
  const stop = store.subscribe((state, previous) => {
    seen.push([previous.nodes[item.id]?.name, state.nodes[item.id]?.name])
    if (name() !== 'Authored' || name(level.id) === 'Derived') return
    temporal().pause()
    try {
      rename('Derived', level.id)
    } finally {
      temporal().resume()
    }
  })
  rename('Authored')
  stop()
  expect(commits).toHaveLength(1)
  expect(temporal().pastStates).toHaveLength(1)
  expect(seen[0]).toEqual([undefined, 'Authored'])
  const mirror = new SceneDocument(before)
  mirror.apply(commits[0]!.patch, mirror.revision(), host)
  expect(mirror.snapshot()).toEqual(store.document.snapshot())
  mirror.apply(commits[0]!.inverse, mirror.revision(), host)
  expect(mirror.snapshot()).toEqual(before)
  const restoring: boolean[] = []
  const stopRestore = store.subscribe(() => restoring.push(isRestoringSceneHistory()))
  temporal().undo()
  stopRestore()
  expect(restoring.every(Boolean)).toBe(true)
  expect(store.document.snapshot()).toEqual(before)
})
test('plugin node subscribers can write without interrupting observers or autosave', () => {
  const { environment, store, item, level, state, temporal, rename, commits } = fixture()
  const api = createSceneApi(store)
  const saved: unknown[] = []
  const observed: unknown[] = []
  try {
    api.subscribeNodes!((nodes) => {
      if (nodes[item.id]?.name !== 'Authored' || nodes[level.id]?.name === 'Derived') return
      api.applyChanges!({ update: [{ id: level.id, data: { name: 'Derived' } }] })
    })
    store.subscribe((next) => observed.push(next.nodes[level.id]?.name))
    temporal().setOnSave((_before, after) => saved.push(after.nodes[level.id]?.name))
    rename('Authored')
    expect(observed.length).toBeGreaterThan(0)
    expect(observed.every((name) => name === 'Derived')).toBe(true)
    expect(saved).toEqual(['Derived'])
    expect(commits).toHaveLength(1)
    expect(state().nodes[level.id]?.name).toBe('Derived')
    temporal().undo()
    expect(state().nodes[level.id]?.name).toBeUndefined()
  } finally {
    environment.dispose()
  }
})
test('document and facade share one frozen plain nodes record through edit, undo and redo', () => {
  const { store, item, state, temporal, rename } = fixture()
  const check = (expected: string | undefined) => {
    const { nodes } = state()
    expect(nodes).toBe(store.document.view().nodes)
    expect(nodes).toBe(store.document.snapshot().nodes)
    expect([Object.isFrozen(nodes), isProxy(nodes)]).toEqual([true, false])
    expect(Object.getPrototypeOf(nodes)).toBe(Object.prototype)
    expect(nodes[item.id]?.name).toBe(expected)
    return nodes
  }
  const original = check(undefined)
  const position = original[item.id]!.position
  const stop = store.subscribe((next) => expect(next.nodes).toBe(store.document.view().nodes))
  rename('Edited')
  const edited = check('Edited')
  temporal().undo()
  expect(check(undefined)[item.id]!.position).toBe(position)
  temporal().redo()
  expect(check('Edited')[item.id]!.position).toBe(position)
  expect([original[item.id]?.name, edited[item.id]?.name]).toEqual([undefined, 'Edited'])
  stop()
})
test('a legacy listener can rejoin after other derivations within the same notification', () => {
  const { store, level, temporal, name, rename } = fixture()
  let turn: unknown
  let stop = () => {}
  const listen = (_state: unknown, before: unknown) => {
    if (turn !== before) {
      turn = before
      stop()
      stop = store.subscribe(listen)
    } else if (name(level.id) === 'Room') rename('Trim')
  }
  stop = store.subscribe(listen)
  const stopRoom = store.subscribe(() => name() === 'Wall' && rename('Room', level.id))
  rename('Wall')
  expect(name()).toBe('Trim')
  expect(temporal().pastStates).toHaveLength(1)
  stop()
  stopRoom()
  temporal().undo()
  expect([name(level.id), name()]).toEqual([undefined, undefined])
})
test('failed legacy writes and failed undos roll back the facade and history, then retry', () => {
  const { store, level, state, temporal, name, rename } = fixture()
  const before = state()
  const stop = store.subscribe(() => {
    if (name() !== 'Fail') return
    rename('Also rolled back', level.id)
    throw new Error('Rejected derivation')
  })
  expect(() => rename('Fail')).toThrow('Rejected derivation')
  expect(state()).toBe(before)
  expect(store.document.get(level.id)?.name).toBeUndefined()
  expect(temporal().pastStates).toHaveLength(0)
  stop()
  rename('Saved')
  const saved = state()
  const stopReplay = store.subscribe(() => {
    if (isRestoringSceneHistory()) throw new Error('Rejected replay')
  })
  expect(() => temporal().undo()).toThrow('Rejected replay')
  expect(state()).toBe(saved)
  expect([temporal().pastStates, temporal().futureStates].map((s) => s.length)).toEqual([1, 0])
  stopReplay()
  temporal().undo()
  expect(name()).toBeUndefined()
  expect([temporal().pastStates, temporal().futureStates].map((s) => s.length)).toEqual([0, 1])
})
test('history keeps 50 lazy entry tokens, groups transactions, and maps boolean pauses', () => {
  const { store, item, temporal, name, rename } = fixture()
  const snapshots = store.document.diagnostics.snapshots
  temporal().pause()
  temporal().pause()
  temporal().resume()
  expect(store.document.history.isPaused()).toBe(false)
  const tracked = temporal()
  temporal().pause()
  store.temporal.setState(tracked)
  expect(store.document.history.isPaused()).toBe(false)
  store.transaction(() => {
    rename('First')
    rename('Second')
  })
  expect(temporal().pastStates).toHaveLength(1)
  for (let index = 0; index < 55; index++) rename(`Edit ${index}`)
  expect(temporal().pastStates).toHaveLength(50)
  expect(store.document.diagnostics.snapshots).toBe(snapshots)
  const history = temporal()
  const token = history.pastStates.at(-1)!
  expect(token.nodes[item.id]?.name).toBe('Edit 53')
  expect(store.document.diagnostics.snapshots).toBe(snapshots + 1)
  temporal().undo(2)
  expect(name()).toBe('Edit 52')
  store.temporal.setState({ pastStates: history.pastStates, futureStates: history.futureStates })
  expect(temporal().pastStates.at(-1)).toBe(token)
})
test('temporal save callbacks run for recorded edits and can be removed', () => {
  const { item, temporal, rename } = fixture()
  const saves: unknown[][] = []
  temporal().setOnSave((a, b) => saves.push([a.nodes[item.id]?.name, b.nodes[item.id]?.name]))
  rename('Saved')
  temporal().undo()
  temporal().redo()
  temporal().pause()
  rename('Ignored')
  temporal().resume()
  temporal().setOnSave(undefined)
  rename('Unobserved')
  expect(saves).toEqual([[undefined, 'Saved']])
})
test('loads normalize, clear history, keep invalid stored children and reject uncloneable data', () => {
  const { store, item, level, state, temporal, name, rename } = fixture()
  const nodes = { [level.id]: { ...level, children: [item.id, 'item_missing'] }, [item.id]: item }
  state().setScene(nodes as never, [])
  rename('Temporary')
  state().setScene(nodes as never, [])
  state().setScene(nodes as never, [])
  expect(state().nodes[level.id]?.children).toEqual([item.id])
  expect(state().nodes).toEqual(store.document.snapshot().nodes)
  expect(temporal().pastStates).toHaveLength(0)
  rename('Keep me')
  const before = state().nodes
  const revision = store.document.revision()
  const uncloneable = SiteNode.parse({ metadata: { callback: () => {} } })
  expect(() => state().setScene({ [uncloneable.id]: uncloneable }, [uncloneable.id])).toThrow()
  expect(state().nodes).toBe(before)
  expect(store.document.revision()).toBe(revision)
  temporal().undo()
  expect(name()).toBeUndefined()
  const site = { ...SiteNode.parse({ id: 'site_invalid' }), children: null }
  state().setScene({ [site.id]: site } as never, [site.id])
  store.setState({ nodes: { [site.id]: { ...site, name: 'Inspect me' } } } as never)
  expect(state().nodes[site.id]).toMatchObject({ children: null, name: 'Inspect me' })
  temporal().undo()
  expect(state().nodes[site.id]).toMatchObject({ children: null })
  expect(SiteNode.safeParse(state().nodes[site.id]).success).toBe(false)
})
for (const load of ['setScene', 'loadScene', 'unloadScene', 'document.load'] as const)
  test(`${load} notifies plugin subscribers and replay settlers before the first edit`, () => {
    const { environment, store, state } = fixture()
    const snapshot = store.document.snapshot()
    const edited = ItemNode.parse({ asset, name: 'First edit' })
    if (load === 'loadScene') state().unloadScene()
    let hydration = state().hydrationId
    let subscriptions = 0
    let changes = 0
    let nodeChanges = 0
    let loads = 0
    let firstEdits = 0
    try {
      store.subscribe((next, previous) => {
        subscriptions++
        if (next.hydrationId !== hydration) {
          hydration = next.hydrationId
          return
        }
        if (next.nodes[edited.id] && !previous.nodes[edited.id]) firstEdits++
      })
      store.subscribeChanges(() => changes++)
      createSceneApi(store).subscribeNodes!(() => nodeChanges++)
      store.document.registerSettler(
        (commit) => {
          if (commit.kind === 'load') loads++
        },
        { replay: true },
      )
      if (load === 'document.load') store.document.load(snapshot)
      else if (load === 'setScene') state().setScene(snapshot.nodes, snapshot.rootNodeIds)
      else state()[load]()
      expect(subscriptions).toBeGreaterThan(0)
      expect(changes).toBeGreaterThan(0)
      expect(nodeChanges).toBeGreaterThan(0)
      expect(loads).toBeGreaterThan(0)
      expect(hydration).toBe(state().hydrationId)
      state().createNode(edited)
      expect(firstEdits).toBe(1)
    } finally {
      environment.dispose()
    }
  })
test('same-id type replacement roundtrips through the legacy operation interpreter', () => {
  const restore = nodeRegistry._snapshot()
  try {
    const definition = { schemaVersion: 1, category: 'furnish', defaults: () => ({}) } as const
    for (const kind of ['facade-first', 'facade-second']) {
      const schema = BaseNode.extend({ type: z.literal(kind) })
      registerNode({ ...definition, kind, schema, capabilities: {} })
    }
    const { store, item, state, temporal } = fixture()
    const first = { ...item, type: 'facade-first' } as never
    store.setState({ nodes: { ...state().nodes, [item.id]: first } })
    temporal().clear()
    const before = store.document.snapshot()
    state().createNode({ ...item, type: 'facade-second' } as never)
    const patch = diffSceneDocuments(before, store.document.snapshot())
    expect([patch.nodeCreates.length, patch.nodeDeletes.length]).toEqual([1, 1])
    expect(nextSceneOperationState(before, patch)?.nodes[item.id]?.type).toBe('facade-second')
    temporal().undo()
    expect(state().nodes[item.id]?.type).toBe('facade-first')
  } finally {
    restore()
  }
})

test('load notification writes apply in order after loading, publish exactly and leave history empty', () => {
  const { store, item, level, state, temporal, commits } = fixture()
  let requested = false
  const stop = store.subscribe(() => {
    if (requested) return
    requested = true
    state().setInstalledPlugins(['test:legacy'], { explicit: true })
    store.setState((current) => ({
      installedPlugins: [...current.installedPlugins, 'test:second'],
    }))
    store.setState((current) => ({ installedPlugins: [...current.installedPlugins, 'test:third'] }))
    state().updateNode(item.id, { name: 'Initialized' })
  })
  const loaded = {
    nodes: { [level.id]: level, [item.id]: item },
    rootNodeIds: [level.id],
    collections: {},
    materials: {},
    installedPlugins: [],
    hasExplicitPluginInstallState: false,
  }
  temporal().pause()
  state().setScene(loaded.nodes, loaded.rootNodeIds)
  stop()
  expect(state().installedPlugins).toEqual(['test:legacy', 'test:second', 'test:third'])
  expect(state().hasExplicitPluginInstallState).toBe(true)
  expect(state().nodes[item.id]?.name).toBe('Initialized')
  expect(state().nodes).toEqual(store.document.snapshot().nodes)
  expect(temporal().pastStates).toHaveLength(0)
  expect(temporal().futureStates).toHaveLength(0)
  expect(temporal().isTracking).toBe(true)
  expect(store.document.history.isPaused()).toBe(false)
  expect(commits).toHaveLength(1)
  const mirror = new SceneDocument(commits[0]!.before)
  expect(mirror.get(item.id)?.name).toBeUndefined()
  expect(mirror.installedPlugins()).toEqual([])
  mirror.apply(commits[0]!.patch, mirror.revision(), host)
  expect(mirror.snapshot()).toEqual(store.document.snapshot())
  mirror.apply(commits[0]!.inverse, mirror.revision(), host)
  expect(mirror.snapshot()).toEqual(commits[0]!.before)
  state().updateNode(item.id, { name: 'Authored' })
  expect(temporal().pastStates).toHaveLength(1)
  temporal().undo()
  expect(state().nodes[item.id]?.name).toBe('Initialized')
})

test('a failed queued load write rolls back initialization, keeps the loaded scene and can retry', () => {
  const { store, item, state, temporal, commits } = fixture()
  const node = { ...item, parentId: null, name: 'Loaded' }
  let requested = false
  const stop = store.subscribe(() => {
    if (requested) return
    requested = true
    state().setInstalledPlugins(['test:rolled-back'])
    store.setState(() => {
      throw new Error('Initialization failed')
    })
  })
  expect(() => state().setScene({ [node.id]: node }, [node.id])).toThrow('Initialization failed')
  stop()
  expect(state().nodes).toEqual({ [node.id]: node })
  expect(state().nodes).toEqual(store.document.snapshot().nodes)
  expect(state().installedPlugins).toEqual([])
  expect(temporal().pastStates).toHaveLength(0)
  expect(commits).toHaveLength(0)
  state().setScene({ [node.id]: node }, [node.id])
  state().setInstalledPlugins(['test:retry'])
  expect(state().installedPlugins).toEqual(['test:retry'])
  expect(commits).toHaveLength(1)
})

afterEach(() => useScene.document.transient.clearAll())
test('preview owners merge, cancel independently, and all channels clear on snapshot load', () => {
  const transient = useScene.document.transient
  const revision = useScene.document.revision()
  const overrides = useLiveNodeOverrides.getState()
  transient.publish('remote', {
    overrides: { item_preview: { name: 'Remote', visible: false } },
    transforms: { item_preview: { position: [1, 0, 0], rotation: 0 } },
  })
  overrides.set('item_preview', { name: 'Local' })
  expect(overrides.get('item_preview')).toEqual({ name: 'Local', visible: false })
  overrides.clearAll()
  expect(overrides.get('item_preview')?.name).toBe('Remote')
  expect(useLiveTransforms.getState().get('item_preview')?.position).toEqual([1, 0, 0])
  const field = createTerrainField({ cols: 3, rows: 3, spacing: 1 })
  useLiveTerrain.getState().begin('site_preview', field)
  expect(useScene.document.revision()).toBe(revision)
  const snapshot = useScene.document.snapshot()
  useScene.temporal.getState().clear()
  applySceneSnapshot(snapshot, { origin: 'host' })
  expect([...transient.entries()]).toHaveLength(0)
  expect(useLiveTerrain.getState().strokes.size).toBe(0)
  expect(useLiveTransforms.getState().transforms.size).toBe(0)
})

test('undo subscriber writes keep their baseline before boundary across later settlement rounds', () => {
  const { environment, store, item, level, temporal, name, rename, commits } = fixture()
  try {
    rename('Authored')
    let beforeSubscriber: ReturnType<typeof store.document.snapshot> | undefined
    const stop = store.subscribe(() => {
      if (isRestoringSceneHistory() && name() === undefined && name(level.id) !== 'Derived') {
        // Baseline transact captures the state on entry to this nested subscriber write.
        beforeSubscriber = store.document.snapshot()
        rename('Derived', level.id)
      }
    })
    temporal().undo()
    stop()
    expect(beforeSubscriber).toBeDefined()
    expect(commits.at(-1)?.before.nodes[item.id]?.name).toBe(beforeSubscriber!.nodes[item.id]?.name)
    expect(commits.at(-1)?.before.nodes[level.id]?.name).toBe(
      beforeSubscriber!.nodes[level.id]?.name,
    )
    expect(name()).toBeUndefined()
    expect(name(level.id)).toBe('Derived')
  } finally {
    environment.dispose()
  }
})

test('a pause publishes one net edit, omits cancellation and does not manufacture an undo entry', () => {
  const { temporal, commits, rename, item } = fixture()
  temporal().pause()
  rename('first')
  rename('last')
  expect(commits).toHaveLength(0)
  temporal().resume()
  expect(commits).toHaveLength(1)
  expect(commits[0]!.before.nodes[item.id]?.name).toBe(item.name)
  expect(commits[0]!.current.nodes[item.id]?.name).toBe('last')
  expect(temporal().pastStates).toHaveLength(0)
  temporal().pause()
  rename('temporary')
  rename('last')
  temporal().resume()
  expect(commits).toHaveLength(1)
})

test('a remote quarantine survives later edits and the retained document round trip', () => {
  const { store, rename } = fixture()
  const quarantine = {
    nodes: { opaque: { type: 'future' } },
    links: { opaque: { parentId: null, index: 0 } },
    versions: { future: 2 },
    rootNodeIds: ['opaque'],
  }
  store.setState({ quarantine })
  rename('after recovery')
  expect(store.document.snapshot().quarantine).toEqual(quarantine)
  expect(store.document.retainedView().quarantine).toEqual(quarantine)
  store.setState({ quarantine: undefined })
  expect(store.document.snapshot().quarantine).toBeUndefined()
  expect(store.getState().quarantine).toBeUndefined()
})

test('undo observers can pause and resume tracking after the new cursor is visible', () => {
  const { store, temporal, rename } = fixture()
  rename('one')
  let completed = false
  const stop = store.temporal.subscribe((next, previous) => {
    if (next.futureStates === previous.futureStates) return
    temporal().pause()
    temporal().resume()
    completed = true
  })
  temporal().undo()
  stop()
  expect(completed).toBe(true)
  expect(temporal().isTracking).toBe(true)
  expect(temporal().futureStates).toHaveLength(1)
})
