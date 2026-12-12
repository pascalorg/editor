import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  nodeRegistry,
  registerNode,
  PipeFittingNode,
  PipeSegmentNode,
  corePorts,
  setPortLink,
  useScene,
} from '@pascal-app/core'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { PortLinkRows } from './port-link-controls'

const previousDocument = globalThis.document
const previousWindow = globalThis.window
afterEach(() => {
  globalThis.document = previousDocument
  globalThis.window = previousWindow
})
test('each run end has one inspector chip; toggling updates both sides and undoes once', async () => {
  const dom = new Window()
  globalThis.window = dom as unknown as typeof window
  globalThis.document = dom.document as unknown as Document
  const fitting = PipeFittingNode.parse({ id: 'pipe-fitting_chip', fittingType: 'coupling' })
  const pipe = PipeSegmentNode.parse({
    id: 'pipe-segment_chip',
    path: [corePorts(fitting)![1]!.position, [3, 0, 0]],
  })
  const nodes = { [fitting.id]: fitting, [pipe.id]: pipe }
  for (const update of setPortLink(
    (id) => nodes[id],
    fitting.id,
    'outlet',
    pipe.id,
    'start',
    'linked',
  ))
    Object.assign(nodes[update.id]!, update.data)
  useScene.getState().setScene(nodes, [fitting.id, pipe.id], familyVersionFields())
  useScene.temporal.getState().clear()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(() => root.render(<PortLinkRows nodeId={pipe.id} />))
    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]!.textContent).toBe('Linked')
    expect(buttons[1]!.disabled).toBe(true)
    await act(() => buttons[0]!.click())
    expect(buttons[0]!.textContent).toBe('Free')
    expect((useScene.getState().nodes[fitting.id] as PipeFittingNode).links[0]?.mode).toBe('free')
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    await act(() => useScene.temporal.getState().undo())
    expect(container.querySelector('button')!.textContent).toBe('Linked')
  } finally {
    await act(() => root.unmount())
    container.remove()
    dom.happyDOM.abort()
  }
})

test('v1 plugin mismatched halves show Free and one click repairs both sides', async () => {
  const restore = nodeRegistry._snapshot()
  const dom = new Window()
  globalThis.window = dom as unknown as typeof window
  globalThis.document = dom.document as unknown as Document
  registerNode({ kind: 'test:port-run', schemaVersion: 1, schema: {}, category: 'utility', capabilities: {}, defaults: () => ({}), distributionRole: 'run', ports: () => [{ id: 'start', position: [0,0,0], direction: [1,0,0], diameter: 2 }] } as never)
  const a = { id: 'test_a', type: 'test:port-run', object: 'node', parentId: null, links: [{ port: 'start', target: 'test_b', targetPort: 'start', mode: 'linked' }] } as unknown as AnyNode
  const b = { ...a, id: 'test_b', links: [{ port: 'start', target: a.id, targetPort: 'start', mode: 'free' }] } as AnyNode
  useScene.setState({ nodes: { [a.id]: a, [b.id]: b }, rootNodeIds: [a.id,b.id] } as never)
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(() => root.render(<PortLinkRows nodeId={a.id} />))
    expect(container.querySelectorAll('button')).toHaveLength(1)
    expect(container.querySelector('button')!.disabled).toBe(false)
    expect(container.querySelector('button')!.textContent).toBe('Free')
    await act(() => container.querySelector('button')!.click())
    expect((useScene.getState().nodes[b.id] as unknown as { links: { mode: string }[] }).links[0]?.mode).toBe('linked')
    expect(container.querySelector('button')!.textContent).toBe('Linked')
    await act(() => container.querySelector('button')!.click())
    expect(container.querySelector('button')!.textContent).toBe('Free')
  } finally {
    await act(() => root.unmount())
    dom.happyDOM.abort()
    restore()
  }
})
