import { afterEach, beforeEach, expect, test } from 'bun:test'
import { endWalkthroughEvents, passWalkthroughEvent } from '../../../lib/walkthrough-events'
import { carriedMovement, carryKeys } from './walk-keys'

const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
let listening = 0
let page: EventTarget

beforeEach(() => {
  listening = 0
  page = new EventTarget()
  const { addEventListener, removeEventListener } = page
  page.addEventListener = (...args: Parameters<typeof addEventListener>) => {
    listening++
    addEventListener.apply(page, args)
  }
  page.removeEventListener = (...args: Parameters<typeof removeEventListener>) => {
    listening--
    removeEventListener.apply(page, args)
  }
  Object.assign(globalThis, { window: page })
})
afterEach(() => {
  carryKeys([])
  if (original) Object.defineProperty(globalThis, 'window', original)
  else Reflect.deleteProperty(globalThis, 'window')
})

const release = (code: string) => passWalkthroughEvent('keyup')({ code } as KeyboardEvent)

test('the page is listened to until the last key that was carried over comes up', () => {
  carryKeys(['KeyW', 'KeyA', 'Space'])
  expect(listening).toBe(1)
  release('KeyA')
  // A key that was never carried says nothing of the others.
  release('KeyD')
  expect(carriedMovement()).toEqual({ forward: true })
  expect(listening).toBe(1)
  release('KeyW')
  expect(carriedMovement()).toEqual({})
  expect(listening).toBe(0)
})

for (const [when, happens] of [
  ['the window loses its focus', () => page.dispatchEvent(new Event('blur'))],
  ['the walkthrough ends', endWalkthroughEvents],
  ['nothing is carried the next time', () => carryKeys([])],
] as const)
  test(`no listener is left when ${when}`, () => {
    carryKeys(['KeyW'])
    carryKeys(['KeyW', 'ShiftLeft'])
    expect(listening).toBe(1)
    happens()
    expect(listening).toBe(0)
    expect(carriedMovement()).toEqual({})
  })
