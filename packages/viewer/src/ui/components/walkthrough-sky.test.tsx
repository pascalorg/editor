import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { takeWalkthroughKey } from '../../lib/walkthrough-keys'
import useViewer from '../../store/use-viewer'
import { useSkyPanel } from './sky-control'
import { DroneHud, WalkthroughHud } from './walkthrough-hud'

const GLOBALS = [
  'window',
  'document',
  'Node',
  'Element',
  'HTMLElement',
  'NodeFilter',
  'MutationObserver',
  'ResizeObserver',
  'getComputedStyle',
  'IS_REACT_ACT_ENVIRONMENT',
] as const
const viewer = useViewer.getState()
let dom: Window
let root: Root
let own: (readonly [string, PropertyDescriptor | undefined])[]
/** Keys that reached the walkthrough's own listener on the document. */
let walked: string[]

beforeEach(() => {
  dom = new Window()
  own = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of GLOBALS)
    Object.assign(globalThis, { [name]: (dom as unknown as Record<string, unknown>)[name] })
  Object.assign(globalThis, { window: dom, IS_REACT_ACT_ENVIRONMENT: true })
  walked = []
  // As each controller does.
  document.addEventListener(
    'keydown',
    (event) => {
      if (!takeWalkthroughKey(event)) walked.push(event.code)
    },
    true,
  )
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  useViewer.setState({ textures: true, weather: 'clear', dayNightCycle: false })
  useViewer.getState().setWalkthroughInputMode('desktop')
})
afterEach(async () => {
  await act(async () => root.unmount())
  useViewer.setState(viewer, true)
  for (const [name, descriptor] of own) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
  await dom.happyDOM.close()
})

const show = (hud: ReactNode) => act(async () => root.render(hud))
const strip = () => document.querySelector<HTMLElement>('[data-walkthrough-sky]')
const button = (name: string) =>
  strip()!.querySelector<HTMLElement>(`[aria-label="${name}"], [title="${name}"]`)!
const press = (code: string, init: object = {}, target: EventTarget = document.body) =>
  act(async () => {
    const event = new dom.KeyboardEvent('keydown', {
      code,
      bubbles: true,
      cancelable: true,
      ...init,
    })
    target.dispatchEvent(event as unknown as Event)
  })
const sky = () => {
  const { weather, dayNightCycle } = useViewer.getState()
  return { weather, dayNightCycle }
}

describe.each([
  ['the walkthrough', WalkthroughHud],
  ['the drone', DroneHud],
])('in %s', (_, Hud) => {
  test('the sky chip and the keycaps of its two keys are there', async () => {
    await show(<Hud />)
    expect([...strip()!.querySelectorAll('kbd')].map((key) => key.textContent)).toEqual(['N', 'B'])
    for (const label of ['Time and weather', 'Cycle weather', 'Play day and night'])
      expect(button(label)).not.toBeNull()
  })

  test('N plays and pauses the days, B changes the weather, and the walk sees neither', async () => {
    await show(<Hud />)
    await press('KeyN')
    expect(sky()).toEqual({ weather: 'clear', dayNightCycle: true })
    await press('KeyB')
    expect(sky()).toEqual({ weather: 'fair', dayNightCycle: true })
    await press('KeyN')
    expect(sky()).toEqual({ weather: 'fair', dayNightCycle: false })
    expect(walked).toEqual([])
    // The doors' keys, and those of the flight.
    for (const code of ['KeyR', 'KeyT', 'KeyE', 'Escape']) await press(code)
    expect(walked).toEqual(['KeyR', 'KeyT', 'KeyE', 'Escape'])
    expect(sky()).toEqual({ weather: 'fair', dayNightCycle: false })
  })

  test('the keys stay out of text, shortcuts and a held key', async () => {
    await show(
      <>
        <Hud />
        <textarea />
      </>,
    )
    await press('KeyB', {}, document.querySelector('textarea')!)
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }])
      await press('KeyB', init)
    await press('KeyN', { repeat: true })
    expect(sky()).toEqual({ weather: 'clear', dayNightCycle: false })
    expect(walked).toHaveLength(6)
  })

  test('both leave with the hints, and in the monochrome view, which has no sky', async () => {
    await show(<Hud hideBottomHints />)
    expect(strip()).toBeNull()
    await press('KeyB')
    await show(<Hud />)
    await act(async () => useViewer.setState({ textures: false }))
    expect(strip()).toBeNull()
    await press('KeyB')
    expect(sky().weather).toBe('clear')
  })

  test('touch has the chip without keycaps', async () => {
    useViewer.getState().setWalkthroughInputMode('touch')
    await show(<Hud />)
    expect(strip()!.querySelector('kbd')).toBeNull()
    await act(async () => button('Cycle weather').click())
    await act(async () => button('Play day and night').click())
    expect(sky()).toEqual({ weather: 'fair', dayNightCycle: true })
  })

  test('Escape closes the panel before it ends the walk, and so does going back to it', async () => {
    await show(<Hud suspended />)
    await act(async () => button('Time and weather').click())
    expect(useSkyPanel.getState().open).toBe(true)
    await press('Escape')
    expect(useSkyPanel.getState().open).toBe(false)
    expect(walked).toEqual([])

    await act(async () => {
      button('Time and weather').focus()
      button('Time and weather').click()
    })
    await show(<Hud suspended={false} />)
    expect(useSkyPanel.getState().open).toBe(false)
    expect(strip()!.contains(document.activeElement)).toBe(false)
  })
})
