import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { acquireSceneReadOnlyLease, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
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
  visible: true,
}

describe('scene selection synchronization', () => {
  beforeEach(() => {
    useViewer.getState().resetSelection()
    useEditor.setState({ mode: 'select', phase: 'site', tool: null })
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
