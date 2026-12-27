import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CabinetNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { useEditor, useInteractionScope } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { TooltipProvider } from '@pascal-app/viewer/ui'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { HelperManager } from '../../../editor/src/components/ui/helpers/helper-manager'
import { getActiveContinuationContext } from '../../../editor/src/store/use-editor'
import { cabinetDefinition } from '../cabinet/definition'
import { wallDefinition } from '../wall/definition'
import { windowDefinition } from '../window/definition'

const names = ['window', 'document', 'navigator', 'Node', 'IS_REACT_ACT_ENVIRONMENT'] as const
let previous: Map<string, PropertyDescriptor | undefined>
let restore: () => void
const dom = new Window()
beforeEach(() => {
  previous = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  for (const [name, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    Node: dom.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  }))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  restore = nodeRegistry._snapshot()
  for (const definition of [cabinetDefinition, wallDefinition, windowDefinition])
    if (!nodeRegistry.get(definition.kind)) registerNode(definition as never)
})
afterEach(() => {
  restore()
  for (const [name, descriptor] of previous)
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
})

test('the hint for a selected object names the gesture that moves it', async () => {
  const building = BuildingNode.parse({})
  const level = LevelNode.parse({ parentId: building.id })
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] })
  const window = WindowNode.parse({ parentId: wall.id, wallId: wall.id, position: [2, 1, 0] })
  const run = CabinetNode.parse({ parentId: level.id })
  const nodes = [building, level, wall, window, run] as AnyNode[]
  useScene.getState().setScene(Object.fromEntries(nodes.map((n) => [n.id, n])), [building.id])
  useInteractionScope.getState().end()
  useEditor.setState({ mode: 'select', tool: null, workspaceMode: 'edit' })
  const container = dom.document.createElement('div')
  dom.document.body.append(container)
  const root = createRoot(container as never)
  const shown = async (id: string) => {
    await act(async () => useViewer.getState().setSelection({ selectedIds: [id] }))
    return container.textContent ?? ''
  }
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <HelperManager />
        </TooltipProvider>,
      ),
    )
    for (const id of [window.id, wall.id]) {
      expect(await shown(id)).toContain('Click the selected object again to pick it up')
      expect(await shown(id)).not.toContain('Drag selected movable object')
    }
    expect(await shown(run.id)).toContain('Drag selected movable object')

    // Alt lets a dragged end go of its snaps and its corner; a side has neither.
    const drag = (directional: boolean) =>
      act(async () =>
        useInteractionScope
          .getState()
          .begin({ kind: 'handle-drag', nodeId: wall.id, handle: 'Resize', directional }),
      )
    await drag(true)
    const more = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('More shortcuts'),
    )!
    await act(async () => more.click())
    expect(container.textContent).toContain('Free move')
    await act(async () => useInteractionScope.getState().end())
    await drag(false)
    expect(container.textContent).toContain('Resize')
    expect(container.textContent).not.toContain('Free move')
    await act(async () => useInteractionScope.getState().end())

    // A saved cabinet in hand is placed once or repeated; it never draws the cabinet tool's run.
    useEditor.setState({
      continuationByContext: {
        ...useEditor.getState().continuationByContext,
        cabinet: 'continuous',
        point: 'once',
      },
    })
    const saved = CabinetNode.parse({ parentId: level.id, metadata: { isNew: true } })
    await act(async () => {
      useScene.getState().createNode(saved, level.id)
      useEditor.getState().setMovingNode(saved as never)
    })
    expect(container.textContent).toContain('Place once')
    expect(container.textContent).not.toContain('Continuous run')
    expect(getActiveContinuationContext()).toBe('point')
    await act(async () => useEditor.getState().setMovingNode(null))
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
