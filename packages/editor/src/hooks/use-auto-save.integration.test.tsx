import { afterEach, expect, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import {
  BuildingNode,
  beginScenePreview,
  ColumnNode,
  clearSceneHistory,
  endScenePreview,
  isScenePreviewing,
  LevelNode,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import { SceneSerializer } from '@pascal-app/core/document'
import { create } from '@react-three/test-renderer'
import { getSavedSceneDocument } from '../lib/scene'
import { type SaveStatus, useAutoSave } from './use-auto-save'

const originalWindow = globalThis.window
const originalRequestAnimationFrame = globalThis.requestAnimationFrame
const previousScene = useScene.getState()
let renderer: Awaited<ReturnType<typeof create>> | undefined

afterEach(async () => {
  endScenePreview()
  await renderer?.unmount()
  renderer = undefined
  globalThis.window = originalWindow
  globalThis.requestAnimationFrame = originalRequestAnimationFrame
  useScene.setState(previousScene, true)
  clearSceneHistory()
})

function graph(count: number) {
  if (count === 0) return { nodes: {}, rootNodeIds: [] }
  const columns = Array.from({ length: count - 3 }, (_, index) =>
    ColumnNode.parse({ id: `column_autosave_${index}`, parentId: 'level_autosave' }),
  )
  const level = LevelNode.parse({
    id: 'level_autosave',
    parentId: 'building_autosave',
    children: columns.map((node) => node.id),
  })
  const building = BuildingNode.parse({
    id: 'building_autosave',
    parentId: 'site_autosave',
    children: [level.id],
  })
  const site = SiteNode.parse({ id: 'site_autosave', children: [building.id] })
  const nodes = [site, building, level, ...columns]
  return { nodes: Object.fromEntries(nodes.map((node) => [node.id, node])), rootNodeIds: [site.id] }
}

/** Mounts the hook in its initial state: a scene load not yet completed. */
async function mountBeforeLoad(guardAgainstSceneWipe?: boolean, save?: () => Promise<void>) {
  globalThis.window = new EventTarget() as unknown as Window & typeof globalThis
  useScene.setState({ ...graph(0), readOnly: false })
  clearSceneHistory()
  const writes: number[] = []
  const statuses: SaveStatus[] = []
  let controls: ReturnType<typeof useAutoSave> | undefined
  function Host(props: { guardAgainstSceneWipe?: boolean; isVersionPreviewMode?: boolean }) {
    controls = useAutoSave({
      ...props,
      onSave: async (scene) => {
        writes.push(Object.keys(scene.nodes).length)
        await save?.()
      },
      onSaveStatusChange: (status) => statuses.push(status),
    })
    return null
  }
  renderer = await create(<Host guardAgainstSceneWipe={guardAgainstSceneWipe} />)
  return {
    writes,
    statuses,
    controls: controls!,
    update: (props: { guardAgainstSceneWipe?: boolean; isVersionPreviewMode?: boolean }) =>
      renderer!.update(<Host {...props} />),
  }
}

async function mount(
  loadedCount: number,
  guardAgainstSceneWipe?: boolean,
  save?: () => Promise<void>,
) {
  const mounted = await mountBeforeLoad(guardAgainstSceneWipe, save)
  useScene.setState(graph(loadedCount))
  clearSceneHistory()
  mounted.controls.completeSceneLoad()
  mounted.statuses.length = 0
  return mounted
}

/** The Editor's load sequence: begin, unload, hydrate the store, complete. */
function loadScene(controls: ReturnType<typeof useAutoSave>, count: number) {
  controls.beginSceneLoad()
  useScene.getState().unloadScene()
  hydrate(count)
  controls.completeSceneLoad()
}

function hydrate(count: number) {
  const { nodes, rootNodeIds } = graph(count)
  useScene.getState().setScene(nodes as never, rootNodeIds as never)
  clearSceneHistory()
}

function agentAddsColumn() {
  useScene
    .getState()
    .createNode(
      ColumnNode.parse({ id: 'column_agent', parentId: 'level_autosave' }),
      'level_autosave' as never,
    )
}

test('serialized autosave sends the committed worker payload to the host', async () => {
  const checkpoint = spyOn(SceneSerializer.prototype, 'checkpoint')
  globalThis.window = new EventTarget() as unknown as Window & typeof globalThis
  useScene.setState({ ...graph(0), readOnly: false })
  clearSceneHistory()
  let controls: ReturnType<typeof useAutoSave> | undefined
  let saved!: (value: { json: string; nodeCount: number }) => void
  const result = new Promise<{ json: string; nodeCount: number }>((resolve) => {
    saved = resolve
  })
  function Host() {
    controls = useAutoSave({ onSaveSerialized: async (scene) => saved(scene) })
    return null
  }
  renderer = await create(<Host />)
  hydrate(6)
  controls!.completeSceneLoad()
  agentAddsColumn()
  controls!.saveNow()
  const scene = await result
  expect(checkpoint).toHaveBeenCalled()
  checkpoint.mockRestore()
  expect(scene.json).toBe(JSON.stringify(getSavedSceneDocument()))
  expect(scene.nodeCount).toBe(7)
  expect(JSON.parse(scene.json).nodes.column_agent.parentId).toBe('level_autosave')
})

/** A hidden tab: requestAnimationFrame callbacks never run. */
function hideDocument() {
  const frames: FrameRequestCallback[] = []
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    frames.push(callback)
    return frames.length
  }) as typeof requestAnimationFrame
  return frames
}

test('a scene loaded in a hidden tab autosaves agent edits without waiting for a frame', async () => {
  hideDocument()
  const { writes, statuses, controls } = await mountBeforeLoad()
  statuses.length = 0
  // Pre-hydration document writes (the host-panel installedPlugins sync on
  // mount) still must not arm a save of the empty store.
  useScene.getState().setInstalledPlugins(['pre-hydration-default'], { explicit: false })
  loadScene(controls, 12)
  expect(statuses).toEqual([])

  agentAddsColumn()
  await Bun.sleep(1100)
  expect(writes).toEqual([13])
  expect(statuses.at(-1)).toBe('saved')
})

test('opening a scene and leaving it unchanged saves nothing', async () => {
  const { writes, statuses, controls } = await mountBeforeLoad()
  loadScene(controls, 12)
  statuses.length = 0
  // Mount-time writes after the load: systems re-marking nodes, and a plugin
  // that registers late syncing the default plugin set.
  useScene.getState().markDirty('level_autosave' as never)
  useScene.getState().setInstalledPlugins(['late-default'], { explicit: false })
  await Bun.sleep(1100)
  window.dispatchEvent(new Event('pagehide'))
  expect(writes).toEqual([])
  expect(statuses).toEqual([])
})

test('installing a plugin by hand after the load is saved', async () => {
  const { writes, controls } = await mountBeforeLoad()
  loadScene(controls, 12)
  useScene.getState().setInstalledPlugins(['chosen'], { explicit: true })
  await Bun.sleep(1100)
  expect(writes).toEqual([12])
})

test('the exit flush writes an agent edit made right after a hidden load', async () => {
  hideDocument()
  const { writes, statuses, controls } = await mountBeforeLoad()
  loadScene(controls, 12)
  agentAddsColumn()
  window.dispatchEvent(new Event('pagehide'))
  expect(writes).toEqual([13])
  expect(statuses).not.toContain('error')
})

test('the exit flush still skips while a load is in flight', async () => {
  const { writes, controls } = await mount(12)
  agentAddsColumn()
  controls.beginSceneLoad()
  useScene.getState().unloadScene()
  window.dispatchEvent(new Event('pagehide'))
  expect(writes).toEqual([])
})

test('a save that came due mid-load is written once the load completes', async () => {
  const { writes, statuses, controls } = await mount(12)
  agentAddsColumn()
  controls.beginSceneLoad()
  useScene.getState().unloadScene()
  await Bun.sleep(1100)
  expect(writes).toEqual([])
  expect(statuses.at(-1)).toBe('paused')

  hydrate(12)
  controls.completeSceneLoad()
  await Bun.sleep(0)
  expect(writes).toEqual([12])
  expect(statuses.at(-1)).toBe('saved')
})

test.each(['undo', 'redo', 'delete'] as const)(
  'autosave permits a 5 to 4 single-node %s',
  async (action) => {
    const { writes, statuses } = await mount(5)
    if (action === 'undo') {
      useScene.setState(graph(4))
      clearSceneHistory()
      useScene.setState(graph(5))
      useScene.temporal.getState().undo()
    } else if (action === 'redo') {
      useScene.getState().deleteNode('column_autosave_1')
      useScene.temporal.getState().undo()
      useScene.temporal.getState().redo()
    } else {
      useScene.getState().deleteNode('column_autosave_1')
    }
    expect(Object.keys(useScene.getState().nodes)).toHaveLength(4)
    await Bun.sleep(1100)
    expect(statuses).not.toContain('error')
    expect(writes).toEqual([4])
    expect(statuses.at(-1)).toBe('saved')
  },
)

test('autosave permits a single-node deletion on exit', async () => {
  const { writes, statuses } = await mount(5)
  useScene.getState().deleteNode('column_autosave_1')
  window.dispatchEvent(new Event('pagehide'))
  expect(statuses).not.toContain('error')
  expect(writes).toEqual([4])
})

test('autosave blocks a full wipe and resumes after an allowed edit', async () => {
  const { writes, statuses, controls } = await mount(78)
  useScene.setState(graph(4))
  controls.saveNow()
  window.dispatchEvent(new Event('pagehide'))
  expect(statuses).toContain('error')
  expect(writes).toEqual([])
  useScene.setState(graph(5))
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([5])
  expect(statuses.at(-1)).toBe('saved')
})

test('collaboration scaffold deletion waits for persistence and reports saved', async () => {
  const idle = Promise.withResolvers<void>()
  const { writes, statuses } = await mount(78, false, () => idle.promise)
  useScene.setState(graph(4))
  await Bun.sleep(1100)
  expect(statuses).not.toContain('error')
  expect(writes).toEqual([4])
  expect(statuses).toEqual(['pending', 'saving'])
  idle.resolve()
  await Bun.sleep(0)
  expect(statuses).toEqual(['pending', 'saving', 'saved'])
})

test.each(['pagehide', 'unmount'])(
  'collaboration scaffold deletion still flushes on %s',
  async (event) => {
    const { writes, statuses } = await mount(78, false)
    useScene.setState(graph(4))
    if (event === 'pagehide') window.dispatchEvent(new Event(event))
    else {
      await renderer!.unmount()
      renderer = undefined
    }
    expect(statuses).not.toContain('error')
    expect(writes).toEqual([4])
  },
)

test('collaboration guard exemption preserves preview pause and resume', async () => {
  const { writes, statuses, update } = await mount(78, false)
  useScene.setState(graph(4))
  await update({ guardAgainstSceneWipe: false, isVersionPreviewMode: true })
  expect(statuses.at(-1)).toBe('paused')
  await Bun.sleep(1100)
  expect(writes).toEqual([])
  await update({ guardAgainstSceneWipe: false, isVersionPreviewMode: false })
  await Bun.sleep(1100)
  expect(writes).toEqual([4])
  expect(statuses.at(-1)).toBe('saved')
  expect(statuses).not.toContain('error')
})

test('changing guard ownership recovers an error and keeps the new stored baseline', async () => {
  const { writes, statuses, controls, update } = await mount(78)
  useScene.setState(graph(4))
  controls.saveNow()
  expect(statuses.at(-1)).toBe('error')
  await update({ guardAgainstSceneWipe: false })
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([4])
  expect(statuses.at(-1)).toBe('saved')
  await update({ guardAgainstSceneWipe: true })
  useScene.setState(graph(3))
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([4, 3])
  expect(statuses.at(-1)).toBe('saved')
})

test('collaboration callback failures still report error', async () => {
  const { writes, statuses, controls } = await mount(78, false, async () => {
    throw new Error('Collaboration failed')
  })
  useScene.setState(graph(4))
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([4])
  expect(statuses).toEqual(['pending', 'saving', 'error'])
})

// A scene preview (the scene as it was before an agent's turn, shown while a control is held) is not
// an edit: it must reach neither the server nor the exit flush, and must not leave a save armed.
const beforeLastEdit = () => useScene.temporal.getState().pastStates.at(-1) as never

test('a held preview saves nothing and leaves nothing to save', async () => {
  const { writes } = await mount(12)
  agentAddsColumn()
  await Bun.sleep(1100)
  expect(writes).toEqual([13])

  const preview = beginScenePreview(beforeLastEdit())
  expect(Object.keys(useScene.getState().nodes)).toHaveLength(12)
  await Bun.sleep(1100)
  preview?.end()
  await Bun.sleep(1100)

  expect(writes).toEqual([13])
})

test('an edit that came due under a held preview is written after it, from the live scene', async () => {
  const { writes } = await mount(12)
  agentAddsColumn()
  const preview = beginScenePreview(beforeLastEdit())
  await Bun.sleep(1100)
  expect(writes).toEqual([])

  preview?.end()
  await Bun.sleep(10)

  expect(writes).toEqual([13])
})

test('leaving the page under a held preview writes the live scene, not the preview', async () => {
  const { writes } = await mount(12)
  agentAddsColumn()
  beginScenePreview(beforeLastEdit())

  window.dispatchEvent(new Event('pagehide'))

  expect(isScenePreviewing()).toBe(false)
  expect(writes).toEqual([13])
})

test('the save shortcut under a held preview writes the live scene', async () => {
  const { writes, controls } = await mount(12)
  agentAddsColumn()
  beginScenePreview(beforeLastEdit())

  controls.saveNow()
  await Bun.sleep(0)

  expect(isScenePreviewing()).toBe(false)
  expect(writes).toEqual([13])
})

test('dirty detection reads patches without enumerating the scene', async () => {
  const { statuses, writes } = await mount(1003)
  const count = useScene.document.diagnostics.nodeEnumerations
  useScene.getState().markDirty('column_autosave_0' as never)
  expect(statuses).toEqual([])
  useScene.getState().updateNode('column_autosave_0' as never, { name: 'Edited' })
  useScene.temporal.getState().undo()
  useScene.temporal.getState().redo()
  expect(statuses).toEqual(['pending', 'pending', 'pending'])
  expect(writes).toEqual([])
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
})

test('a completed save keeps a newer edit dirty for the exit flush', async () => {
  let finish = () => {}
  let calls = 0
  const firstSaveHangs = () =>
    ++calls === 1 ? new Promise<void>((resolve) => (finish = resolve)) : Promise.resolve()
  const { controls, writes } = await mount(8, true, firstSaveHangs)
  useScene.getState().updateNode('column_autosave_0' as never, { name: 'First' })
  controls.saveNow()
  agentAddsColumn()
  finish()
  await Bun.sleep(0)
  window.dispatchEvent(new Event('pagehide'))
  expect(writes).toEqual([8, 9])
})

test('a failed save does not lower the stored baseline and permit a wipe on retry', async () => {
  const { controls, writes, statuses } = await mount(12, true, async () => {
    throw new Error('Offline')
  })
  useScene.setState(graph(5))
  controls.saveNow()
  await Bun.sleep(0)
  useScene.setState(graph(4))
  controls.saveNow()
  expect(writes).toEqual([5])
  expect(statuses.at(-1)).toBe('error')
})

test('exiting during version preview defers the dirty scene until the preview ends', async () => {
  const { writes, update } = await mount(8)
  agentAddsColumn()
  await update({ isVersionPreviewMode: true })
  window.dispatchEvent(new Event('pagehide'))
  expect(writes).toEqual([])
  await update({ isVersionPreviewMode: false })
  window.dispatchEvent(new Event('pagehide'))
  expect(writes).toEqual([9])
})

test('save acknowledgements track authored revisions while default plugin revisions stay clean', async () => {
  const idle = Promise.withResolvers<void>()
  const { writes, statuses, controls } = await mount(12, true, () => idle.promise)
  agentAddsColumn()
  controls.saveNow()
  useScene.getState().setInstalledPlugins(['late-default'], { explicit: false })
  idle.resolve()
  await Bun.sleep(0)
  expect(statuses.at(-1)).toBe('saved')
  window.dispatchEvent(new Event('pagehide'))
  expect(writes).toEqual([13])
})

test('an older save acknowledgement cannot clear a newer authored revision', async () => {
  const idle = Promise.withResolvers<void>()
  const { writes, statuses, controls } = await mount(12, true, () => idle.promise)
  agentAddsColumn()
  controls.saveNow()
  useScene.getState().updateNode('column_agent' as never, { name: 'New revision' })
  idle.resolve()
  await Bun.sleep(0)
  expect(statuses.at(-1)).toBe('pending')
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([13, 13])
  expect(statuses.at(-1)).toBe('saved')
})

test('duplicate commit delivery for an acknowledged revision does not arm another save', async () => {
  let observer: core.SceneCommitListener | undefined
  let delivered: core.SceneCommit | undefined
  const subscribe = core.subscribeSceneCommits
  const spy = spyOn(core, 'subscribeSceneCommits').mockImplementation((listener) => {
    observer = listener
    return subscribe((commit) => {
      delivered = commit
      listener(commit)
    })
  })
  let mounted: Awaited<ReturnType<typeof mount>>
  try {
    mounted = await mount(12)
  } finally {
    spy.mockRestore()
  }
  agentAddsColumn()
  mounted!.controls.saveNow()
  await Bun.sleep(0)
  expect(mounted!.writes).toEqual([13])
  expect(delivered).toBeDefined()
  observer!(delivered!)
  window.dispatchEvent(new Event('pagehide'))
  expect(mounted!.writes).toEqual([13])
  expect(mounted!.statuses.at(-1)).toBe('saved')
})

test('a nested default-plugin commit cannot hide a local edit or let an older save acknowledge it', async () => {
  let armed = false
  const unsubscribe = core.subscribeSceneCommits((commit) => {
    if (!armed || commit.origin !== 'local') return
    armed = false
    useScene.getState().setInstalledPlugins(['nested-default'], { explicit: false })
  })
  const idle = Promise.withResolvers<void>()
  try {
    const { writes, statuses, controls } = await mount(12, true, () => idle.promise)
    agentAddsColumn()
    controls.saveNow()
    armed = true
    // Temporal-only callers publish the batch after document notification has returned.
    core.runAsSingleSceneHistoryStep({ temporal: useScene.temporal }, () =>
      useScene.getState().updateNode('column_agent' as never, { name: 'Local after save began' }),
    )
    expect(useScene.getState().installedPlugins).toContain('nested-default')
    idle.resolve()
    await Bun.sleep(0)
    expect(statuses.at(-1)).toBe('pending')
    controls.saveNow()
    await Bun.sleep(0)
    expect(writes).toEqual([13, 13])
    expect(statuses.at(-1)).toBe('saved')
  } finally {
    idle.resolve()
    unsubscribe()
  }
})

test('a local edit with a nested default-plugin commit arms autosave from a clean state', async () => {
  let armed = false
  const unsubscribe = core.subscribeSceneCommits((commit) => {
    if (!armed || commit.origin !== 'local') return
    armed = false
    useScene.getState().setInstalledPlugins(['nested-clean-default'], { explicit: false })
  })
  try {
    const { writes, statuses } = await mount(12)
    armed = true
    core.runAsSingleSceneHistoryStep({ temporal: useScene.temporal }, agentAddsColumn)
    expect(useScene.getState().installedPlugins).toContain('nested-clean-default')
    expect(statuses.at(-1)).toBe('pending')
    window.dispatchEvent(new Event('pagehide'))
    expect(writes).toEqual([13])
  } finally {
    unsubscribe()
  }
})

test('plugin changes stay dirty even when carried alongside default install state', async () => {
  let observer: core.SceneCommitListener | undefined
  const subscribe = core.subscribeSceneCommits
  const spy = spyOn(core, 'subscribeSceneCommits').mockImplementation((listener) => {
    observer = listener
    return subscribe(listener)
  })
  let mounted: Awaited<ReturnType<typeof mount>>
  try {
    mounted = await mount(12)
  } finally {
    spy.mockRestore()
  }
  const snapshot = useScene.document.snapshot()
  const patch = {
    nodeCreates: [],
    nodeDeletes: [],
    nodeUpdates: [],
    materialChanges: [],
    pluginInstallState: { installedPlugins: ['default'], explicit: false },
    pluginChanges: [{ id: 'authored', installed: true }],
  }
  observer!({ patch, inverse: patch, origin: 'local', before: snapshot, current: snapshot })
  expect(mounted!.statuses.at(-1)).toBe('pending')
  window.dispatchEvent(new Event('pagehide'))
  expect(mounted!.writes).toEqual([12])
})

for (const serialized of [false, true]) {
  test(`pagehide autosave retains quarantined data (serialized=${serialized})`, async () => {
    globalThis.window = new EventTarget() as unknown as Window & typeof globalThis
    let controls!: ReturnType<typeof useAutoSave>
    const writes: Array<{ scene: any; keepalive?: boolean }> = []
    function Host() {
      controls = useAutoSave(
        serialized
          ? {
              onSaveSerialized: async (scene, options) => {
                writes.push({ scene: JSON.parse(scene.json), ...options })
              },
            }
          : {
              onSave: async (scene, options) => {
                writes.push({ scene, ...options })
              },
            },
      )
      return null
    }
    renderer = await create(<Host />)
    const source = graph(6)
    const quarantine = {
      nodes: { old: { type: 'old', opaque: [1, 2] } },
      versions: { old: 4 },
      links: { old: { parentId: 'missing', index: 0 } },
      rootNodeIds: [],
    }
    useScene.getState().setScene(source.nodes as never, source.rootNodeIds as never, { quarantine })
    controls.completeSceneLoad()
    agentAddsColumn()
    window.dispatchEvent(new Event('pagehide'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(writes).toHaveLength(1)
    expect(writes[0]!.keepalive).toBe(true)
    expect(writes[0]!.scene.quarantine).toEqual(quarantine)
    expect(writes[0]!.scene.familyVersions).toEqual({
      'procedural-item': 2,
      'duct-fitting': 4,
      'duct-segment': 3,
      'duct-terminal': 3,
      'hvac-equipment': 3,
      lineset: 2,
      'liquid-line': 2,
      'pipe-fitting': 3,
      'pipe-segment': 3,
      'pipe-trap': 3,
      element: 6,
      shelf: 3,
      'box-vent': 4,
      'eyebrow-vent': 4,
      'turbine-vent': 4,
      'ridge-vent': 2,
      cupola: 5,
      'solar-panel': 2,
      chimney: 2,
      gutter: 5,
      skylight: 2,
      'element-type': 3,
      wall: 12,
      column: 3,
      'structural-grid': 2,
      block: 6,
      elevator: 2,
      item: 3,
      robot: 2,
      spawn: 2,
    })
  })
}

test('flushSave writes pending edits at once and resolves only once they are written', async () => {
  const written = Promise.withResolvers<void>()
  const { writes, statuses, controls } = await mount(12, undefined, () => written.promise)
  agentAddsColumn()
  let flushed = false
  const flush = controls.flushSave().then(() => {
    flushed = true
  })
  await Bun.sleep(0)
  // Written now, not after the autosave debounce, and not reported done before the host is.
  expect(writes).toEqual([13])
  expect(flushed).toBe(false)
  written.resolve()
  await flush
  expect(statuses.at(-1)).toBe('saved')
  // Nothing left: a second flush writes nothing, unless the host asks it to.
  await controls.flushSave()
  expect(writes).toEqual([13])
  await controls.flushSave({ force: true })
  expect(writes).toEqual([13, 13])
})

test('flushSave waits out the save in flight and writes the edits that arrived during it', async () => {
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  let call = 0
  const { writes, controls } = await mount(12, undefined, () => gates[call++]!.promise)
  agentAddsColumn()
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([13])
  // An edit while the first write is still on its way.
  useScene
    .getState()
    .createNode(
      ColumnNode.parse({ id: 'column_during_save', parentId: 'level_autosave' }),
      'level_autosave' as never,
    )
  let flushed = false
  const flush = controls.flushSave().then(() => {
    flushed = true
  })
  // Never two writes at once: the flush waits for the one on its way.
  await Bun.sleep(0)
  expect(writes).toEqual([13])
  gates[0]!.resolve()
  await Bun.sleep(0)
  expect(writes).toEqual([13, 14])
  expect(flushed).toBe(false)
  gates[1]!.resolve()
  await flush
  expect(flushed).toBe(true)
})

test('flushSave fails closed when the write fails, and the next flush writes again', async () => {
  let fail = true
  const { writes, statuses, controls } = await mount(12, undefined, async () => {
    if (fail) throw new Error('offline')
  })
  agentAddsColumn()
  await expect(controls.flushSave()).rejects.toMatchObject({ reason: 'failed' })
  expect(statuses.at(-1)).toBe('error')
  fail = false
  await controls.flushSave()
  expect(writes).toEqual([13, 13])
  expect(statuses.at(-1)).toBe('saved')
})

test('flushSave refuses a write the wipe guard blocks', async () => {
  const { writes, controls } = await mount(78)
  // Deleting the level takes every column with it: a populated scene down to its scaffold.
  useScene.getState().deleteNode('level_autosave' as never)
  await expect(controls.flushSave()).rejects.toMatchObject({ reason: 'blocked' })
  expect(writes).toEqual([])
})

test('flushSave refuses while a version preview is open or a scene is loading', async () => {
  const { writes, controls, update } = await mount(12)
  agentAddsColumn()
  await update({ isVersionPreviewMode: true })
  await expect(controls.flushSave()).rejects.toMatchObject({ reason: 'paused' })
  await update({ isVersionPreviewMode: false })
  controls.beginSceneLoad()
  await expect(controls.flushSave()).rejects.toMatchObject({ reason: 'loading' })
  expect(writes).toEqual([])
})
