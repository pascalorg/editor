import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNodeDefinition,
  LevelNode,
  nodeRegistry,
  registerNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import useEditor from '../../../store/use-editor'
import { FloorplanRegistryLayer } from './floorplan-registry-layer'
import * as entryReads from './floorplan-scene'

test('a committed wall move rebuilds only its old and new junction neighbours in the mounted plan', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const editor = useEditor.getState()
  const dom = new Window()
  const globals = {
    window: globalThis.window,
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const built = new Set<string>()
  const rendered = new Map<string, number>()
  const readEntry = entryReads.useFloorplanEntryNodes
  // Observe real entry renders without replacing their data or subscriptions.
  const renderProbe = spyOn(entryReads, 'useFloorplanEntryNodes').mockImplementation((...args) => {
    rendered.set(args[0], (rendered.get(args[0]) ?? 0) + 1)
    return readEntry(...args)
  })
  try {
    nodeRegistry._reset()
    registerNode({
      kind: 'wall',
      schemaVersion: 1,
      schema: WallNode,
      category: 'structure',
      capabilities: {},
      defaults: () => ({}),
      floorplanDependsOnSiblings: true,
      floorplan: (node: WallNode) => {
        built.add(node.id)
        return {
          kind: 'line',
          x1: node.start[0],
          y1: node.start[1],
          x2: node.end[0],
          y2: node.end[1],
          stroke: '#000',
        }
      },
    } as unknown as AnyNodeDefinition)
    const walls = Array.from({ length: 200 }, (_, i) =>
      WallNode.parse({
        id: `wall_plan_scoped_${i}`,
        parentId: 'level_plan_scoped',
        start: [i * 5, 0],
        end: [i * 5 + 5, 0],
      }),
    )
    const level = LevelNode.parse({
      id: 'level_plan_scoped',
      children: walls.map((wall) => wall.id),
    })
    useScene.setState({
      nodes: Object.fromEntries([level, ...walls].map((node) => [node.id, node])),
      rootNodeIds: [level.id],
      installedPlugins: [],
    })
    useScene.temporal.getState().clear()
    useViewer.setState({ selection: { ...viewer.selection, levelId: level.id, selectedIds: [] } })
    useEditor.setState({ viewMode: '2d', mode: 'select', room: null })
    await act(async () => {
      root.render(
        <svg>
          <FloorplanRegistryLayer />
        </svg>,
      )
    })
    expect(built.size).toBe(walls.length)
    expect(rendered.size).toBe(walls.length)
    rendered.clear()
    built.clear()
    await act(async () => {
      useScene.getState().updateNode(walls[1]!.id, { end: [50, 0] })
    })
    expect([...built].sort()).toEqual(
      [walls[0]!, walls[1]!, walls[2]!, walls[9]!, walls[10]!].map((wall) => wall.id).sort(),
    )
    expect(
      container.querySelector(`[data-node-id="${walls[1]!.id}"] line`)?.getAttribute('x2'),
    ).toBe('50')
    expect([...rendered.keys()].sort()).toEqual([...built].sort())
    expect([...rendered.values()].reduce((sum, count) => sum + count, 0)).toBe(15)
    rendered.clear()
    built.clear()
    await act(async () => {
      useScene.temporal.getState().undo()
    })
    expect([...built].sort()).toEqual(
      [walls[0]!, walls[1]!, walls[2]!, walls[9]!, walls[10]!].map((wall) => wall.id).sort(),
    )
    expect(
      container.querySelector(`[data-node-id="${walls[1]!.id}"] line`)?.getAttribute('x2'),
    ).toBe('10')
    expect([...rendered.keys()].sort()).toEqual([...built].sort())
    expect([...rendered.values()].reduce((sum, count) => sum + count, 0)).toBe(15)
  } finally {
    await act(async () => root.unmount())
    renderProbe.mockRestore()
    restoreRegistry()
    useScene.setState(scene)
    useViewer.setState(viewer)
    useEditor.setState(editor)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})
