import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { type AnyNodeId, FenceGateNode, useInteractive, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import FenceGateActions from './actions'

// Saved partly open.
const gate = FenceGateNode.parse({ id: 'fence-gate_button', center: 2, width: 1, openAngle: 40 })

let dom: Window
let root: Root
let container: HTMLElement
let globals: Record<string, unknown>

beforeEach(() => {
  dom = new Window({ width: 1280, height: 800 })
  const replaced = {
    window: dom,
    document: dom.document,
    Node: dom.Node,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    requestAnimationFrame: mock(() => 0),
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  useScene.setState({ nodes: { [gate.id]: gate } } as never)
  useViewer.getState().setSelection({ selectedIds: [gate.id] })
})

afterEach(async () => {
  await act(async () => root.unmount())
  Object.assign(globalThis, globals)
  await dom.happyDOM.close()
  useInteractive.getState().removeMechanism(gate.id as AnyNodeId)
  useViewer.getState().setSelection({ selectedIds: [] })
  useScene.setState({ nodes: {} } as never)
})

const label = () => container.querySelector('button')?.getAttribute('aria-label')

test("the gate's button reads the gate as it stands: saved, or as the walkthrough left it", async () => {
  await act(async () => root.render(<FenceGateActions />))
  expect(label()).toBe('Close')

  // Closed in the walkthrough: a click opens it, so the button says Open.
  await act(async () => useInteractive.getState().setMechanism(gate.id as AnyNodeId, false))
  expect(label()).toBe('Open')

  // Saved closed and opened in the walkthrough reads Close.
  await act(async () => {
    useScene.setState({ nodes: { [gate.id]: { ...gate, openAngle: 0 } } } as never)
    useInteractive.getState().setMechanism(gate.id as AnyNodeId, true)
  })
  expect(label()).toBe('Close')
})
