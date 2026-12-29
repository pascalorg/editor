import { afterEach, expect, jest, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import {
  BuildingNode,
  beginScenePreview,
  ColumnNode,
  clearSceneHistory,
  endScenePreview,
  isScenePreviewing,
  LevelNode,
  runAsSceneCommitAuthor,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import { loadSceneProgressively, SceneSerializer } from '@pascal-app/core/document'
import { create } from '@react-three/test-renderer'
import { getSavedSceneDocument } from '../lib/scene'
import { type SaveStatus, useAutoSave } from './use-auto-save'

const originalWindow = globalThis.window
const originalRequestAnimationFrame = globalThis.requestAnimationFrame
const previousScene = useScene.getState()
let renderer: Awaited<ReturnType<typeof create>> | undefined

afterEach(async () => {
  jest.useRealTimers()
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

/** The bare project that takes the place of one when it goes missing under the editor. */
function bareProject() {
  const site = SiteNode.parse({ id: 'site_bare', children: ['building_bare'] })
  const building = BuildingNode.parse({
    id: 'building_bare',
    parentId: site.id,
    children: ['level_bare'],
  })
  const level = LevelNode.parse({
    id: 'level_bare',
    parentId: building.id,
    children: ['column_bare'],
  })
  const column = ColumnNode.parse({ id: 'column_bare', parentId: level.id })
  return {
    nodes: Object.fromEntries([site, building, level, column].map((node) => [node.id, node])),
    rootNodeIds: [site.id],
  } as ReturnType<typeof graph>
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

const columns = () =>
  Object.values(useScene.getState().nodes)
    .filter(({ type }) => type === 'column')
    .map(({ id }) => id)

test.each(['saved', 'left'] as const)(
  'a small project emptied by hand is %s, and so is what is drawn after it',
  async (how) => {
    const { writes, statuses } = await mount(13)
    useScene.getState().deleteNodes(columns())
    const emptied = useScene.document.nodeCount
    expect(emptied).toBeLessThanOrEqual(4)
    // An edit after it does not make the deletion any less one's own.
    useScene.getState().updateNode('level_autosave' as never, { name: 'Ground' } as never)
    if (how === 'left') window.dispatchEvent(new Event('pagehide'))
    else await Bun.sleep(1100)
    expect(writes).toEqual([emptied])
    expect(statuses).not.toContain('error')
    if (how === 'left') return
    agentAddsColumn()
    await Bun.sleep(1100)
    expect(writes).toEqual([emptied, emptied + 1])
  },
)

test('a project an agent empties is held until it is undone', async () => {
  const { writes, statuses, controls } = await mount(13)
  runAsSceneCommitAuthor('agent', () => useScene.getState().deleteNodes(columns()))
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([])
  expect(statuses.at(-1)).toBe('error')
  // One's own edit of what is left does not explain what went before it.
  useScene.getState().updateNode('level_autosave' as never, { name: 'Ground' } as never)
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([])
  useScene.temporal.getState().undo()
  useScene.temporal.getState().undo()
  controls.saveNow()
  await Bun.sleep(0)
  expect(writes).toEqual([13])
})

test('autosave blocks a full wipe and resumes after an allowed edit', async () => {
  const { writes, statuses, controls } = await mount(78)
  useScene.setState(bareProject())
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
  useScene.setState(bareProject())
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
  useScene.setState(bareProject())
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
      'duct-fitting': 5,
      'duct-segment': 4,
      'duct-terminal': 4,
      'hvac-equipment': 4,
      lineset: 3,
      'liquid-line': 3,
      'pipe-fitting': 4,
      'pipe-segment': 4,
      'pipe-trap': 4,
      site: 2,
      element: 7,
      shelf: 3,
      'roof-vent': 1,
      cupola: 6,
      'solar-panel': 3,
      chimney: 3,
      roof: 5,
      'roof-segment': 8,
      gutter: 6,
      downspout: 4,
      skylight: 3,
      'element-type': 4,
      wall: 13,
      door: 3,
      dormer: 5,
      window: 5,
      beam: 2,
      column: 4,
      slab: 2,
      'structural-grid': 2,
      block: 6,
      elevator: 3,
      stair: 3,
      'stair-segment': 3,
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
  // An agent deleting the level takes every column with it: a populated scene down to its scaffold.
  runAsSceneCommitAuthor('agent', () => useScene.getState().deleteNode('level_autosave' as never))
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

test('flushSave writes under the read-only hold its host takes, while autosave stays held', async () => {
  const { writes, statuses, controls } = await mount(12)
  agentAddsColumn()
  // The host (the assistant) holds the editor read-only, then flushes.
  const release = core.acquireSceneReadOnlyLease()
  try {
    controls.saveNow()
    await Bun.sleep(0)
    expect(writes).toEqual([])
    expect(statuses.at(-1)).toBe('paused')
    await controls.flushSave()
    expect(writes).toEqual([13])
    expect(statuses.at(-1)).toBe('saved')
    await controls.flushSave({ force: true })
    expect(writes).toEqual([13, 13])
  } finally {
    release()
  }
})

test('flushSave waits out a history pause and writes once, when it lifts', async () => {
  const { writes, controls } = await mount(12)
  agentAddsColumn()
  useScene.temporal.getState().pause()
  let flushed = false
  const flush = controls.flushSave().then(() => {
    flushed = true
  })
  try {
    await Bun.sleep(150)
    expect(writes).toEqual([])
    expect(flushed).toBe(false)
  } finally {
    useScene.temporal.getState().resume()
  }
  await flush
  expect(writes).toEqual([13])
})

test('manual and exit autosave ignore a partial publication even with an older dirty edit', async () => {
  const { controls, writes } = await mount(5)
  agentAddsColumn()
  const scene = graph(7)
  const upper = LevelNode.parse({
    id: 'level_upper',
    parentId: 'building_autosave',
    level: 1,
    children: ['column_upper'],
  })
  scene.nodes[upper.id] = upper
  scene.nodes.column_upper = ColumnNode.parse({ id: 'column_upper', parentId: upper.id })
  ;(scene.nodes.building_autosave as BuildingNode).children.push(upper.id)
  let partial = 0
  await loadSceneProgressively(useScene.document, scene, {
    createWorker: () => {
      throw new Error('force fallback')
    },
    yieldTask: async () => {},
    onStage: async (final) => {
      if (final) return
      partial++
      const endPreview = spyOn(core, 'endScenePreview')
      try {
        controls.saveNow()
        expect(endPreview).not.toHaveBeenCalled()
      } finally {
        endPreview.mockRestore()
      }
      window.dispatchEvent(new Event('pagehide'))
      expect(writes).toEqual([])
    },
  })
  expect(partial).toBe(1)
})

async function advanceSaveClock(ms: number) {
  jest.advanceTimersByTime(ms)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

test('a failed save retries the same dirty edit without input, including while hidden', async () => {
  hideDocument()
  let attempts = 0
  const { writes, statuses } = await mount(8, true, async () => {
    if (++attempts === 1) throw new Error('Offline')
  })
  jest.useFakeTimers()
  agentAddsColumn()
  await advanceSaveClock(1000)
  expect(statuses.at(-1)).toBe('error')
  await advanceSaveClock(2000)
  expect(writes).toEqual([9, 9])
  expect(statuses.at(-1)).toBe('saved')
  await advanceSaveClock(60000)
  expect(writes).toHaveLength(2)
})

test('an unfinished save from an earlier load cannot delay or acknowledge the next edit', async () => {
  const slow = Promise.withResolvers<void>()
  let calls = 0
  const { controls, writes, statuses } = await mount(8, true, async () => {
    if (++calls === 1) await slow.promise
  })
  jest.useFakeTimers()
  agentAddsColumn()
  controls.saveNow()
  loadScene(controls, 12)
  agentAddsColumn()
  await advanceSaveClock(1000)
  expect(writes).toEqual([9, 13])
  expect(statuses.at(-1)).toBe('saved')
  useScene.getState().updateNode('column_agent' as never, { name: 'Latest' })
  slow.resolve()
  await advanceSaveClock(0)
  expect(statuses.at(-1)).toBe('pending')
  await advanceSaveClock(1000)
  expect(writes).toEqual([9, 13, 13])
})

test('a retry due during a history pause waits for the final commit', async () => {
  let calls = 0
  const { writes, statuses } = await mount(8, true, async () => {
    if (++calls === 1) throw new Error('Offline')
  })
  jest.useFakeTimers()
  agentAddsColumn()
  await advanceSaveClock(1000)
  useScene.temporal.getState().pause()
  try {
    useScene.getState().deleteNode('column_agent')
    await advanceSaveClock(5000)
    expect(writes).toEqual([9])
    expect(statuses.at(-1)).toBe('paused')
  } finally {
    useScene.temporal.getState().resume()
  }
  await advanceSaveClock(1000)
  expect(writes).toEqual([9, 8])
  expect(statuses.at(-1)).toBe('saved')
})

test('a failed exit send stays pending on page restore and is retried once', async () => {
  let attempts = 0
  const { writes, statuses } = await mount(8, true, async () => {
    if (++attempts <= 2) throw new Error('Network unavailable')
  })
  jest.useFakeTimers()
  agentAddsColumn()
  await advanceSaveClock(1000)
  window.dispatchEvent(new Event('beforeunload'))
  window.dispatchEvent(new Event('pagehide'))
  await advanceSaveClock(0)
  expect(writes).toEqual([9, 9])
  expect(statuses.at(-1)).toBe('error')
  window.dispatchEvent(new Event('pageshow'))
  await advanceSaveClock(0)
  expect(writes).toEqual([9, 9, 9])
  expect(statuses.at(-1)).toBe('saved')
  await advanceSaveClock(60000)
  expect(writes).toHaveLength(3)
})

test('a retry due under a read-only lease resumes without a new edit', async () => {
  let calls = 0
  const { writes, statuses } = await mount(8, true, async () => {
    if (++calls === 1) throw new Error('Offline')
  })
  jest.useFakeTimers()
  agentAddsColumn()
  await advanceSaveClock(1000)
  const release = core.acquireSceneReadOnlyLease()
  try {
    await advanceSaveClock(30000)
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('pagehide'))
    expect(writes).toEqual([9])
    expect(statuses.at(-1)).toBe('paused')
  } finally {
    release()
  }
  await advanceSaveClock(1000)
  expect(writes).toEqual([9, 9])
  expect(statuses.at(-1)).toBe('saved')
})
