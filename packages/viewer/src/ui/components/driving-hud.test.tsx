import { afterEach, beforeEach, expect, test } from 'bun:test'
import { ItemNode, sceneRegistry, useScene } from '@pascal-app/core'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  type DrivingRequest,
  useDrivingHudStore,
} from '../../components/viewer/first-person/driving-physics'
import useViewer from '../../store/use-viewer'
import { useDriveShortcut, ViewerControlsBar, WalkthroughHud } from '../../ui'
import { listenAsViewer } from '../__tests__/viewer-page.fixture'

const KEYS = ['window', 'document', 'HTMLElement', 'Node', 'IS_REACT_ACT_ENVIRONMENT']
const originals = KEYS.map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
)
let container: HTMLElement
let root: Root
let dom: Window
let stopListening = () => {}

beforeEach(() => {
  dom = new Window()
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Node: dom.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  stopListening = listenAsViewer()
})

afterEach(async () => {
  await act(async () => root.unmount())
  stopListening()
  useViewer.getState().setWalkthroughMode(false)
  useDrivingHudStore.setState(useDrivingHudStore.getInitialState(), true)
  useScene.setState({ nodes: {} })
  sceneRegistry.clear()
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

const car = ItemNode.parse({
  id: 'item_roadster',
  name: 'Tesla Roadster — Court',
  asset: {
    id: 'roadster',
    name: 'Roadster',
    category: 'vehicles',
    src: 'asset://roadster',
    thumbnail: '',
    dimensions: [2, 1.18, 4.42],
  },
} as never)
const buttons = () => [...container.querySelectorAll('button')]
const button = (text: string) => buttons().find((each) => each.textContent?.includes(text))
const requests = () => useDrivingHudStore.getState().requests

test('at the wheel the HUD shows the drive, and each pill asks the controller once', async () => {
  useViewer.getState().enterWalkthrough('drive')
  useDrivingHudStore.getState().setSnapshot({
    speedKmh: 47,
    gear: 'D',
    canExit: true,
    headlightsOn: true,
    wiperEnabled: false,
  })
  let left = 0
  await act(async () => root.render(<WalkthroughHud onExit={() => left++} />))
  expect(container.querySelector('[data-driving-hud]')?.textContent).toContain('47')
  expect(container.querySelector('[data-driving-gear]')?.getAttribute('data-driving-gear')).toBe(
    'D',
  )
  expect(container.querySelector('[data-walkthrough-crosshair]')).toBeNull()
  expect(button('Lights')?.getAttribute('aria-pressed')).toBe('true')
  expect(button('Wipers')?.getAttribute('aria-pressed')).toBe('false')
  const pills: [string, DrivingRequest][] = [
    ['Exit car', 'exit'],
    ['Cam', 'camera'],
    ['Auto-arrive', 'arrival'],
    ['Lights', 'lights'],
    ['Wipers', 'wipers'],
  ]
  for (const [label, request] of pills) {
    const before = requests()[request]
    await act(async () => button(label)!.click())
    expect(requests()[request]).toBe(before + 1)
  }
  await act(async () => button('Leave')!.click())
  expect(left).toBe(1)
})

test('fullscreen has its pill where the browser has it, lit while it lasts', async () => {
  useViewer.getState().enterWalkthrough('drive')
  await act(async () => root.render(<WalkthroughHud />))
  expect(button('Fullscreen')).toBeUndefined()

  const show = (fullscreenElement: Element | null) => {
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      value: fullscreenElement,
    })
    document.dispatchEvent(new dom.Event('fullscreenchange') as never)
  }
  Object.assign(document.documentElement, {
    requestFullscreen: async () => show(document.documentElement),
  })
  Object.defineProperty(document, 'fullscreenEnabled', { value: true })
  Object.assign(document, { exitFullscreen: async () => show(null) })
  await act(async () => root.render(<WalkthroughHud onExit={() => {}} />))
  const lit = () => button('Fullscreen')?.getAttribute('aria-pressed')
  expect(lit()).toBe('false')
  await act(async () => button('Fullscreen')!.click())
  expect(lit()).toBe('true')
  await act(async () => button('Fullscreen')!.click())
  expect(lit()).toBe('false')
})

test('the HUD has no keys of its own, and waits while the driver gets in or out', async () => {
  useViewer.getState().enterWalkthrough('drive')
  await act(async () => root.render(<WalkthroughHud />))
  const before = { ...requests() }
  for (const code of ['KeyE', 'KeyC', 'KeyG', 'KeyL', 'KeyR']) {
    const event = new dom.KeyboardEvent('keydown', { code, bubbles: true })
    await act(async () => void dom.document.dispatchEvent(event))
  }
  expect(requests()).toEqual(before)
  expect(button('Exit car')?.disabled).toBe(true)
  expect(button('Lights')?.disabled).toBe(false)
})

test('beside the car, the prompt names it and a click gets in', async () => {
  useScene.setState({ nodes: { [car.id]: car } })
  useViewer.getState().enterWalkthrough('walk')
  await act(async () => root.render(<WalkthroughHud />))
  const prompt = () => container.querySelector('[data-near-car-prompt]')
  expect(prompt()).toBeNull()
  await act(async () => {
    const hud = useDrivingHudStore.getState()
    hud.setParkedCar({ nodeId: car.id, position: [0, 0, 0], yaw: 0, groundY: 0 })
    hud.setSnapshot({ nearCar: true })
  })
  expect(prompt()?.textContent).toBe('EEnterTesla Roadster')
  await act(async () => prompt()!.querySelector('button')!.click())
  expect(useViewer.getState().walkthroughMovement).toBe('drive')
  expect(prompt()).toBeNull()
})

test('the Drive button needs a car in the scene, and a scene that is not baked', async () => {
  const bar = (glbActive: boolean) => (
    <ViewerControlsBar
      glbActive={glbActive}
      onDriveToggle={() => {}}
      onWalkthroughToggle={() => {}}
    />
  )
  const drive = () => container.querySelector('.lucide-car-front')
  await act(async () => root.render(bar(false)))
  expect(drive()).toBeNull()
  await act(async () => useScene.setState({ nodes: { [car.id]: car } }))
  expect(drive()).not.toBeNull()
  await act(async () => root.render(bar(true)))
  expect(drive()).toBeNull()
})

test('V starts the drive, unless someone is typing, holds a modifier or drives already', async () => {
  let started = 0
  function Host() {
    useDriveShortcut(() => {
      started++
      return true
    })
    return <input />
  }
  await act(async () => root.render(<Host />))
  const press = (target: EventTarget, init = {}) =>
    target.dispatchEvent(
      new dom.KeyboardEvent('keydown', { code: 'KeyV', bubbles: true, ...init }) as never,
    )
  press(document.body)
  expect(started).toBe(1)
  press(container.querySelector('input')!)
  press(document.body, { metaKey: true })
  press(document.body, { repeat: true })
  useViewer.getState().enterWalkthrough('drive')
  press(document.body)
  expect(started).toBe(1)
  useViewer.getState().enterWalkthrough('walk')
  press(document.body)
  expect(started).toBe(2)
})

test('the HUD says what P does to the pointer, and nothing on a touch screen', async () => {
  useViewer.getState().enterWalkthrough('drive')
  await act(async () => root.render(<WalkthroughHud />))
  expect(container.textContent).toContain('or click to look around')
  Object.defineProperty(document, 'pointerLockElement', { value: container, configurable: true })
  await act(async () => void document.dispatchEvent(new dom.Event('pointerlockchange') as never))
  expect(container.textContent).toContain('Free cursor')
  await act(async () => useViewer.getState().setWalkthroughInputMode('touch'))
  expect(container.textContent).not.toContain('Free cursor')
  await act(async () => useViewer.getState().setWalkthroughInputMode('desktop'))
})
