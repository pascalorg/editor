import { beforeEach, describe, expect, test } from 'bun:test'
import { acquireSceneReadOnlyLease, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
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
