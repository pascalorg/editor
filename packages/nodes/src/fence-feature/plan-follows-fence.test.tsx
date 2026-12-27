import { expect, test } from 'bun:test'
import {
  type AnyNodeId,
  FenceGateNode,
  FenceNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { sceneLayout, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { FloorplanRegistryLayer } from '../../../editor/src/components/editor-2d/renderers/floorplan-registry-layer'
import { builtinPlugin } from '../index'

test('a gate is drawn on its fence while the fence is being moved, and goes back when it is let go', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const editor = useEditor.getState()
  const dom = new Window()
  const replaced = {
    window: dom,
    document: dom.document,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    nodeRegistry._reset()
    for (const definition of builtinPlugin.nodes) registerNode(definition as never)
    const parentId = 'level_gate_plan'
    const gate = FenceGateNode.parse({
      id: 'fence-gate_plan',
      parentId: 'fence_plan',
      center: 2,
      width: 1,
    })
    const fence = FenceNode.parse({
      id: 'fence_plan',
      parentId,
      start: [0, 0],
      end: [4, 0],
      children: [gate.id],
    })
    const level = LevelNode.parse({ id: parentId, children: [fence.id] })
    useScene.setState({
      nodes: Object.fromEntries([level, fence, gate].map((node) => [node.id, node])),
      rootNodeIds: [level.id],
      installedPlugins: [],
    } as never)
    useViewer.setState({ selection: { ...viewer.selection, levelId: level.id, selectedIds: [] } })
    useEditor.setState({
      viewLayouts: { edit: sceneLayout('2d') },
      workspaceMode: 'edit',
      mode: 'select',
      room: null,
    } as never)
    await act(async () =>
      root.render(
        <svg>
          <FloorplanRegistryLayer />
        </svg>,
      ),
    )
    const posts = () =>
      [...container.querySelectorAll(`[data-node-id="${gate.id}"] circle`)].map((post) => [
        Number(post.getAttribute('cx')),
        Number(post.getAttribute('cy')),
      ])
    const stored = [
      [1.5, 0],
      [2.5, 0],
    ]
    expect(posts()).toEqual(stored)
    await act(async () =>
      useLiveNodeOverrides.getState().set(fence.id as AnyNodeId, { start: [0, 3], end: [4, 3] }),
    )
    expect(posts()).toEqual([
      [1.5, 3],
      [2.5, 3],
    ])
    await act(async () => useLiveNodeOverrides.getState().clear(fence.id as AnyNodeId))
    expect(posts()).toEqual(stored)
  } finally {
    await act(async () => root.unmount())
    useLiveNodeOverrides.getState().clearAll()
    restoreRegistry()
    useScene.setState(scene)
    useViewer.setState(viewer)
    useEditor.setState(editor)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})
