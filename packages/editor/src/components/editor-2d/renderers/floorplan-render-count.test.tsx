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
  const built = new Set<string>()
  const rendered = new Set<string>()
  const readEntry = entryReads.useFloorplanEntryNodes
  // Observe real entry renders without replacing their data or subscriptions.
  const renderProbe = spyOn(entryReads, 'useFloorplanEntryNodes').mockImplementation((...args) => {
    rendered.add(args[0])
    return readEntry(...args)
  })
  try {
    nodeRegistry._reset()
    const base = { kind: 'wall', schemaVersion: 1, schema: WallNode, category: 'structure' }
    registerNode({
      ...base,
      capabilities: {},
      defaults: () => ({}),
      floorplanDependsOnSiblings: true,
      floorplan: ({ id, start, end }: WallNode) => {
        built.add(id)
        return { kind: 'line', x1: start[0], y1: start[1], x2: end[0], y2: end[1], stroke: '#000' }
      },
    } as unknown as AnyNodeDefinition)
    const parentId = 'level_plan_scoped'
    const walls = Array.from({ length: 200 }, (_, i) =>
      WallNode.parse({ id: `wall_plan_${i}`, parentId, start: [i * 5, 0], end: [i * 5 + 5, 0] }),
    )
    const level = LevelNode.parse({ id: parentId, children: walls.map((wall) => wall.id) })
    const nodes = Object.fromEntries([level, ...walls].map((node) => [node.id, node]))
    useScene.setState({ nodes, rootNodeIds: [level.id], installedPlugins: [] })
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
    // The moved wall's old junction (walls 0 and 2) and new one (walls 9 and 10) rebuild, then undo.
    const neighbours = [0, 1, 2, 9, 10].map((i) => walls[i]!.id).sort()
    for (const [edit, x2] of [
      [() => useScene.getState().updateNode(walls[1]!.id, { end: [50, 0] }), '50'],
      [() => useScene.temporal.getState().undo(), '10'],
    ] as const) {
      rendered.clear()
      built.clear()
      await act(async () => edit())
      expect([...built].sort()).toEqual(neighbours)
      expect([...rendered].sort()).toEqual(neighbours)
      const line = container.querySelector(`[data-node-id="${walls[1]!.id}"] line`)
      expect(line?.getAttribute('x2')).toBe(x2)
    }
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
