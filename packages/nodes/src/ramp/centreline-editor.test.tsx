import { afterEach, beforeEach, expect, test } from 'bun:test'
import { RampNode, useLiveNodeOverrides } from '@pascal-app/core'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { RampCentrelineEditor } from './centreline-editor'

const NAMES = [
  'window',
  'document',
  'HTMLElement',
  'SVGElement',
  'SVGSVGElement',
  'Element',
  'Node',
] as const
const ramp = RampNode.parse({
  id: 'ramp_edit',
  start: [0, 0],
  segments: [{ type: 'line', end: [10, 0] }],
  startHeight: 0,
  endHeight: 0.5,
  width: 2,
})

let dom: Window
let root: ReturnType<typeof createRoot>
let saved: (readonly [string, PropertyDescriptor | undefined])[]
let committed: Partial<RampNode>[]

beforeEach(async () => {
  dom = new Window({ url: 'http://localhost' })
  saved = [...NAMES, 'DOMPoint', 'IS_REACT_ACT_ENVIRONMENT'].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ])
  for (const name of NAMES)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === 'window' ? dom : (dom as never as Record<string, unknown>)[name],
    })
  // One plan metre is ten pixels; happy-dom measures nothing.
  Object.assign(dom.SVGSVGElement.prototype, { getScreenCTM: () => ({ inverse: () => 0.1 }) })
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    DOMPoint: class {
      constructor(
        readonly x: number,
        readonly y: number,
      ) {}
      matrixTransform(scale: number) {
        return { x: this.x * scale, y: this.y * scale }
      }
    },
  })
  committed = []
  root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as never)
  await act(async () =>
    root.render(
      <RampCentrelineEditor
        commit={(patch) => committed.push(patch)}
        node={ramp}
        report={() => {}}
      />,
    ),
  )
})
afterEach(async () => {
  await act(async () => root.unmount())
  for (const [name, value] of saved)
    if (value) Object.defineProperty(globalThis, name, value)
    else Reflect.deleteProperty(globalThis, name)
})

const send = (type: string, [x, z]: [number, number], on: unknown = dom.document.body) =>
  act(
    async () =>
      void (on as Window['document']['body']).dispatchEvent(
        new dom.PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          pointerType: 'mouse',
          clientX: x * 10,
          clientY: z * 10,
          buttons: type === 'pointerup' ? 0 : 1,
        }),
      ),
  )
const grip = (label: string) => dom.document.querySelector(`circle[aria-label="${label}"]`)!
const shown = () => useLiveNodeOverrides.getState().overrides.get(ramp.id)

test('an endpoint dragged by the pointer is shown on the way and written once', async () => {
  await send('pointerdown', [10, 0], grip('Endpoint 2'))
  await send('pointermove', [10, 5])
  expect(shown()).toEqual({ segments: [{ type: 'line', end: [10, 5] }] })
  expect(committed).toEqual([])
  await send('pointerup', [10, 5])
  expect(shown()).toBeUndefined()
  expect(committed).toEqual([{ segments: [{ type: 'line', end: [10, 5] }] }])
})

test('Escape puts a bend back and writes nothing', async () => {
  await send('pointerdown', [5, 0], grip('Bend segment 1'))
  await send('pointermove', [5, 2])
  expect(shown()?.segments).toMatchObject([{ type: 'arc' }])
  await act(async () =>
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })),
  )
  await send('pointerup', [5, 2])
  expect(shown()).toBeUndefined()
  expect(committed).toEqual([])
})
