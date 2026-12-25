import { afterEach, expect, test } from 'bun:test'
import { loadPlugin, nodeRegistry, useScene, WallNode } from '@pascal-app/core'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { useInspectorExpanded } from '../../../lib/inspector-expanded'
import { openExtension } from '../../../lib/inspector-card-mode'
import { PanelWrapper } from './panel-wrapper'

const previous = [globalThis.document, globalThis.window, globalThis.ResizeObserver] as const
afterEach(() => {
  ;[globalThis.document, globalThis.window, globalThis.ResizeObserver] = previous
  useViewer.getState().setSelection({ selectedIds: [] })
})

test("an extension's notice shows with the kind's own controls, on a collapsed card too, and only when it has something to say", async () => {
  const restore = nodeRegistry._snapshot()
  const dom = new Window()
  globalThis.window = dom as never
  globalThis.document = dom.document as never
  globalThis.ResizeObserver = dom.ResizeObserver as never
  await loadPlugin({
    id: 'test:notice',
    apiVersion: 1,
    inspectorExtensions: [
      {
        id: 'test:notice:walls',
        kinds: ['wall'],
        title: 'Test',
        icon: { kind: 'iconify', name: 'lucide:info' },
        component: async () => ({ default: () => <p>Its own section</p> }),
        notice: async () => ({
          default: (({ node }: { node: WallNode }) =>
            node.name ? <p>{`Mind ${node.name}`}</p> : null) as never,
        }),
      },
    ],
  } as never)
  const wall = WallNode.parse({ id: 'wall_notice', start: [0, 0], end: [3, 0], name: 'the step' })
  useScene.getState().setScene({ [wall.id]: wall }, [wall.id], familyVersionFields())
  useViewer.getState().setSelection({ selectedIds: [wall.id] })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const click = (name: RegExp) =>
    act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => name.test(button.getAttribute('aria-label') ?? ''))!
        .click(),
    )
  try {
    await act(async () => root.render(<PanelWrapper title="Wall">Controls</PanelWrapper>))
    await act(async () => {})
    if (!container.textContent!.includes('Controls')) await click(/^Expand/)
    expect(container.textContent).toContain('Mind the step')
    expect(container.textContent).toContain('Controls')
    expect(container.textContent).not.toContain('Its own section')
    await act(async () => useInspectorExpanded.getState().applyMode(openExtension('test:notice:walls')))
    expect(container.textContent).toContain('Its own section')
    expect(container.textContent).not.toContain('Mind the step')
    await act(async () => useInspectorExpanded.getState().applyMode({ collapsed: false, activeExtensionId: null }))
    await click(/^Collapse/)
    expect(container.textContent).not.toContain('Controls')
    expect(container.textContent).toContain('Mind the step')
    await act(async () => useScene.getState().updateNode(wall.id, { name: '' }))
    expect(container.textContent).not.toContain('Mind')
  } finally {
    await act(async () => root.unmount())
    dom.happyDOM.abort()
    restore()
  }
})
