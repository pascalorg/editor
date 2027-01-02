import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { acquireSceneReadOnlyLease, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import useEditor, { DEFAULT_PERSISTED_EDITOR_UI_STATE } from '../store/use-editor'
import { editorHostPanelRegistry } from './plugin-panels'
import { applySceneGraphToEditorChunked, syncEditorSelectionFromCurrentScene } from './scene'

const building = {
  children: ['level_scene-root'],
  id: 'building_scene-root',
  object: 'node',
  parentId: null,
  position: [0, 0, 0],
  rotation: [0, 0, 0],
  type: 'building',
  visible: true,
}

const level = {
  children: ['wall_scene-root'],
  id: 'level_scene-root',
  level: 0,
  object: 'node',
  parentId: building.id,
  type: 'level',
  visible: true,
}

const wall = {
  children: [],
  end: [4, 0],
  id: 'wall_scene-root',
  object: 'node',
  parentId: level.id,
  start: [0, 0],
  type: 'wall',
  containedIn: level.id,
  shapeSource: { kind: 'native', recipeId: 'wall' },
  params: {},
  links: [],
  visible: true,
}

describe('scene selection synchronization', () => {
  beforeEach(() => {
    useViewer.getState().resetSelection()
    // A layout left by a mounted editor also counts as a custom start view.
    useEditor.setState(DEFAULT_PERSISTED_EDITOR_UI_STATE)
  })

  test('enters the first level when a scene graph is rooted at a building', () => {
    useScene.setState({
      nodes: {
        [building.id]: building,
        [level.id]: level,
        [wall.id]: wall,
      },
      rootNodeIds: [building.id],
    } as never)

    syncEditorSelectionFromCurrentScene()

    expect(useViewer.getState().selection).toMatchObject({
      buildingId: building.id,
      levelId: level.id,
    })
    expect(useEditor.getState().phase).toBe('building')
  })

  test('opening an upper storey preserves interaction while other floors arrive', async () => {
    const previous = useScene.document.snapshot()
    const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const upper = { ...level, id: 'level_upper', level: 1, children: ['wall_upper'] }
    const selected = {
      buildingId: building.id,
      levelId: upper.id,
      selectedIds: ['wall_upper'],
      zoneId: null,
    }
    const graph = {
      rootNodeIds: [building.id],
      nodes: {
        [building.id]: { ...building, children: [level.id, upper.id] },
        [level.id]: level,
        [wall.id]: wall,
        [upper.id]: upper,
        wall_upper: { ...wall, id: 'wall_upper', parentId: upper.id, containedIn: upper.id },
      },
    }
    const published = new Map<string, object>()
    const seen: unknown[] = []
    const hydrations = new Set<object | null>()
    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { localStorage: { getItem: () => JSON.stringify(selected) } },
      })
      await applySceneGraphToEditorChunked(
        JSON.stringify(graph).padEnd(2 ** 21),
        undefined,
        () => {
          expect(published.get('wall_upper')).toBe(useScene.document.get('wall_upper')!)
          if (seen.length === 0) expect(published.has(wall.id)).toBe(false)
          hydrations.add(useScene.getState().hydrationId)
          seen.push([useViewer.getState().selection.levelId, useEditor.getState().tool])
          if (seen.length === 1) {
            useScene.getState().invalidateHydration()
            useViewer.getState().setSelection({ selectedIds: [] })
            useEditor.getState().armToolMode({ mode: 'build', tool: 'door' })
          }
        },
        { onNode: (node) => published.set(node.id, node) },
      )
      expect(published.size).toBe(Object.keys(graph.nodes).length)
      expect(published.get(wall.id)).toBe(useScene.document.get(wall.id as never)!)
      expect(seen).toEqual([
        [upper.id, null],
        [upper.id, 'door'],
      ])
      expect(useViewer.getState().selection.selectedIds).toEqual([])
      expect(hydrations.size).toBe(1)
      expect(useScene.getState().hydrationToken).toBeNull()
    } finally {
      if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      useScene.document.load(previous)
    }
  })

  test('opening another project disarms the tool the last one left armed', () => {
    // This runs on every scene load, so a mid-session project switch reads the
    // live state of the project the user just left. A project always opens in
    // select mode — the first click on the new scene selects, it does not build.
    useScene.setState({
      nodes: {
        [building.id]: building,
        [level.id]: level,
        [wall.id]: wall,
      },
      rootNodeIds: [building.id],
    } as never)
    useEditor.getState().setPhase('building')
    useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })

    syncEditorSelectionFromCurrentScene()

    expect(useEditor.getState().toolMode).toEqual({ mode: 'select' })
    expect(useEditor.getState().mode).toBe('select')
    expect(useEditor.getState().tool).toBeNull()
    // The phase is a preference and stays put.
    expect(useEditor.getState().phase).toBe('building')
  })
})

for (const serialized of [false, true]) {
  test(`an unusable graph creates the default scene while editing stays locked (serialized=${serialized})`, async () => {
    const previous = useScene.getState()
    const release = acquireSceneReadOnlyLease()
    try {
      const graph = { nodes: { [building.id]: building }, rootNodeIds: [] }
      await applySceneGraphToEditorChunked(serialized ? JSON.stringify(graph) : graph)
      expect(useScene.getState().readOnly).toBe(true)
      expect(useScene.document.query({ type: 'site' })).toHaveLength(1)
      expect(useScene.document.get(building.id as never)).toBeUndefined()
      expect(useScene.document.history.canUndo()).toBe(false)
    } finally {
      release()
      useScene.setState(previous)
    }
  })
}

test('synchronous and chunked editor loads retain quarantine through the real store', async () => {
  const { applySceneGraphToEditor, getSavedSceneDocument } = await import('./scene')
  const quarantine = {
    nodes: { old: { type: 'unknown-old', opaque: [1, 2] } },
    versions: { old: 8 },
    links: { old: { parentId: 'missing', index: 0 } },
    rootNodeIds: [],
  }
  const source = {
    nodes: { [building.id]: building, [level.id]: level, [wall.id]: wall },
    rootNodeIds: [building.id],
    quarantine,
  }
  applySceneGraphToEditor(source)
  expect(getSavedSceneDocument().quarantine).toEqual(quarantine)
  await applySceneGraphToEditorChunked(JSON.stringify(source))
  expect(getSavedSceneDocument().quarantine).toEqual(quarantine)
  expect(getSavedSceneDocument().familyVersions).toEqual({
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
    window: 5,
    door: 3,
    dormer: 5,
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

test('plugin defaults on synchronous load never emit a local commit', async () => {
  const { nodeRegistry, subscribeSceneCommits, clearSceneHistory } = await import(
    '@pascal-app/core'
  )
  const { z } = await import('zod')
  const { applySceneGraphToEditor } = await import('./scene')
  const restoreRegistry = nodeRegistry._snapshot()
  const defaultPlugins = spyOn(
    editorHostPanelRegistry,
    'getDefaultInstalledPluginIds',
  ).mockReturnValue(['test-plugin'])
  const previous = useScene.getState()
  const origins: string[] = []
  const unsubscribe = subscribeSceneCommits((commit) => origins.push(commit.origin))
  try {
    nodeRegistry._register({
      kind: 'test-load-plugin',
      schemaVersion: 1,
      schema: z.object({
        id: z.string(),
        type: z.literal('test-load-plugin'),
        parentId: z.string().nullable(),
        label: z.string().default('Filled on load'),
      }),
      capabilities: {},
    } as never)
    applySceneGraphToEditor({
      nodes: { plugin: { id: 'plugin', type: 'test-load-plugin', parentId: null } },
      rootNodeIds: ['plugin'],
    })
    expect(((useScene.getState().nodes as Record<string, unknown>).plugin as any).label).toBe(
      'Filled on load',
    )
    expect(useScene.getState().installedPlugins).toEqual(['test-plugin'])
    expect(origins).not.toContain('local')
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  } finally {
    unsubscribe()
    restoreRegistry()
    defaultPlugins.mockRestore()
    useScene.setState(previous, true)
    clearSceneHistory()
  }
})

for (const serialized of [false, true]) {
  test(`a scene held entirely in quarantine is kept instead of replaced with the default scene (serialized=${serialized})`, async () => {
    const { BuildingNode, LevelNode, SiteNode } = await import('@pascal-app/core')
    const { applySceneGraphToEditor, getSavedSceneDocument } = await import('./scene')
    const previousEnv = process.env.NODE_ENV
    const previous = useScene.getState()
    Object.assign(process.env, { NODE_ENV: 'production' })
    try {
      const heldLevel = LevelNode.parse({ id: 'level_held', parentId: 'building_held' })
      const heldBuilding = BuildingNode.parse({
        id: 'building_held',
        parentId: 'site_held',
        children: [heldLevel.id],
      })
      const heldSite = SiteNode.parse({ id: 'site_held', children: [heldBuilding.id] })
      const graph = {
        nodes: {
          site_held: { ...heldSite, polygon: 'x' },
          building_held: heldBuilding,
          level_held: heldLevel,
        },
        rootNodeIds: ['site_held'],
      }
      const result = serialized
        ? await applySceneGraphToEditorChunked(JSON.stringify(graph))
        : applySceneGraphToEditor(graph as never)

      expect(result).toBe('held')
      const saved = getSavedSceneDocument()
      expect(saved.rootNodeIds).toEqual([])
      expect(Object.keys(saved.nodes)).toEqual([])
      expect(Object.keys(saved.quarantine?.nodes ?? {})).toContain('building_held')
    } finally {
      Object.assign(process.env, { NODE_ENV: previousEnv })
      useScene.setState(previous, true)
    }
  })
}

for (const serialized of [false, true]) {
  test(`an empty scene with quarantined nodes stays held (serialized=${serialized})`, async () => {
    const { applySceneGraphToEditor, getSavedSceneDocument } = await import('./scene')
    const previous = useScene.getState()
    try {
      const quarantine = {
        nodes: { old_node: { id: 'old_node', type: 'unknown-old', opaque: [1, 2] } },
        versions: { old_node: 8 },
        links: { old_node: { parentId: 'missing', index: 0 } },
        rootNodeIds: [],
      }
      const graph = { nodes: {}, rootNodeIds: [], quarantine }
      const result = serialized
        ? await applySceneGraphToEditorChunked(JSON.stringify(graph))
        : applySceneGraphToEditor(graph)

      expect(result).toBe('held')
      const saved = getSavedSceneDocument()
      expect(saved.rootNodeIds).toEqual([])
      expect(Object.keys(saved.nodes)).toEqual([])
      expect(saved.quarantine?.nodes).toEqual(quarantine.nodes)
    } finally {
      useScene.setState(previous, true)
    }
  })
}
