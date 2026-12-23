import { afterEach, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { TextControl } from './text-control'

const GLOBALS = [
  'window',
  'document',
  'Element',
  'HTMLElement',
  'HTMLInputElement',
  'Event',
  'FocusEvent',
  'KeyboardEvent',
  'IS_REACT_ACT_ENVIRONMENT',
] as const
const saved = GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
let dom: Window | null = null
let root: Root | null = null

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  root = null
  await dom?.happyDOM.close()
  dom = null
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
})

async function field(value: string) {
  dom = new Window({ url: 'http://localhost/' })
  const values: Record<string, unknown> = {
    ...Object.fromEntries(GLOBALS.map((key) => [key, Reflect.get(dom!, key)])),
    window: dom,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const key of GLOBALS)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: values[key] })
  const host = dom.document.createElement('div')
  dom.document.body.append(host)
  const committed: string[] = []
  root = createRoot(host as unknown as Element)
  await act(async () =>
    root!.render(<TextControl label="Name" onCommit={(text) => committed.push(text)} value={value} />),
  )
  const input = host.querySelector('input')!
  const type = async (text: string) => {
    await act(async () => {
      input.dispatchEvent(new dom!.FocusEvent('focusin', { bubbles: true }))
      input.focus()
      const set = Object.getOwnPropertyDescriptor(dom!.HTMLInputElement.prototype, 'value')!.set!
      set.call(input, text)
      input.dispatchEvent(new dom!.Event('input', { bubbles: true }))
      input.dispatchEvent(new dom!.KeyboardEvent('keyup', { key: 'a', bubbles: true }))
    })
  }
  const press = async (key: string) => {
    await act(async () => {
      input.dispatchEvent(new dom!.KeyboardEvent('keydown', { key, bubbles: true }))
    })
  }
  return { input, type, press, committed }
}

test('Enter saves the typed text once', async () => {
  const { type, press, committed } = await field('Lavender')
  await type(' Salvia ')
  await press('Enter')
  expect(committed).toEqual(['Salvia'])
})

test('Escape drops the edit, and the next one still saves', async () => {
  const { input, type, press, committed } = await field('Lavender')
  await type('Oops')
  await press('Escape')
  expect(committed).toEqual([])
  expect(input.value).toBe('Lavender')
  await type('Salvia')
  await act(async () => input.blur())
  expect(committed).toEqual(['Salvia'])
})
