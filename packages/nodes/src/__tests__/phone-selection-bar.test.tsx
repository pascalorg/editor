import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { type AnyNode, loadPlugin, nodeRegistry, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { PanelManager } from '../../../editor/src/components/ui/panels/panel-manager'
import { builtinPlugin } from '../index'

// The bar a phone shows for the selection: the element's own name and picture, and a Move button
// only where a move can start. All three come from the definition.

const dom = new Window({ url: 'http://localhost:3002', width: 390, height: 800 })
const GLOBALS = ['window', 'document', 'Element', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT']
const before = GLOBALS.map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
const scene = useScene.getState()
let root: Root | null = null

const restoreRegistry = nodeRegistry._snapshot()
beforeAll(async () => {
  await loadPlugin(builtinPlugin)
  const values = [dom, dom.document, dom.Element, dom.HTMLElement, true]
  GLOBALS.forEach((name, i) => {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: values[i],
    })
  })
})
afterEach(async () => {
  await act(async () => root?.unmount())
  useViewer.getState().setSelection({ selectedIds: [] })
  useScene.setState(scene)
})
afterAll(() => {
  restoreRegistry()
  GLOBALS.forEach((name, i) => {
    if (before[i]) Object.defineProperty(globalThis, name, before[i])
    else Reflect.deleteProperty(globalThis, name)
  })
})

async function bar(type: string, data: Record<string, unknown>) {
  const node = nodeRegistry.get(type)!.schema.parse({ type, ...data }) as AnyNode
  useScene.setState({ nodes: { [node.id]: node } })
  useViewer.getState().setSelection({ selectedIds: [node.id] })
  const host = dom.document.createElement('div')
  root = createRoot(host as never)
  await act(async () => root!.render(<PanelManager />))
  const edit = host.querySelector('button[aria-label^="Edit"]')
  return {
    name: edit?.textContent,
    icon: decodeURIComponent(edit?.querySelector('img')?.getAttribute('src') ?? '').match(
      /\/icons\/[\w-]+\.\w+/,
    )?.[0],
    move: !!host.querySelector('button[aria-label="Move"]'),
  }
}

test.each([
  ['shelf', { id: 'shelf_1' }, { name: 'Shelf', icon: '/icons/shelf.webp', move: true }],
  [
    'lean-to-extension',
    { id: 'leanto_1' },
    { name: 'Canopy', icon: '/icons/lean-to-extension.webp', move: true },
  ],
  [
    'beam',
    { id: 'beam_1', start: [0, 0], end: [4, 0] },
    { name: 'Beam', icon: '/icons/beam.svg', move: true },
  ],
  [
    'column',
    { id: 'column_1', name: 'Post' },
    { name: 'Post', icon: '/icons/column.webp', move: true },
  ],
  [
    'stair-segment',
    { id: 'sseg_1' },
    { name: 'Stair segment', icon: '/icons/stairs.webp', move: false },
  ],
] as const)('%s', async (type, own, shown) => {
  expect(await bar(type, own)).toEqual(shown)
})
