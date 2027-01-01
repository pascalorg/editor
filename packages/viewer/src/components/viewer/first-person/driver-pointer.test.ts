import { afterEach, beforeEach, expect, test } from 'bun:test'
import { enterWalkthroughFullscreen } from '../../../lib/fullscreen'
import useViewer from '../../../store/use-viewer'
import { listenToWalkthroughPage } from '../live-walkthrough-controller'
import { createDriverPointer } from './driver-pointer'

const KEYS = ['document', 'window'] as const
const originals = KEYS.map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
)
type Page = EventTarget & { pointerLockElement: unknown; exitPointerLock: () => void }
let page: Page
let canvas: HTMLCanvasElement
let stopPage = () => {}
let refused: boolean
let asked: number
let [covered, stays] = [false, false]
let log: string[]
let turned: number[][]

const set = (element: unknown) => {
  page.pointerLockElement = element
  page.dispatchEvent(new Event('pointerlockchange'))
}
const mouse = (type: string, init = {}) =>
  page.dispatchEvent(
    Object.assign(new Event(type, { cancelable: true }), { button: 0, buttons: 0 }, init),
  )
const move = (movementX: number, movementY: number, buttons = 0) =>
  mouse('mousemove', { movementX, movementY, clientX: movementX, clientY: movementY, buttons })
const suspended = () => useViewer.getState().walkthroughSuspended

function drive() {
  return createDriverPointer({
    canvas,
    covered: () => covered,
    still: () => covered,
    staysOnUnlock: () => stays,
    turn: (dx, dy) => turned.push([dx, dy]),
    onPause: () => log.push('pause'),
    onLeave: () => log.push('leave'),
  })
}

beforeEach(() => {
  page = Object.assign(new EventTarget(), {
    pointerLockElement: null,
    exitPointerLock: () => set(null),
    querySelector: () => canvas,
  })
  canvas = Object.assign(new EventTarget(), {
    contains: (target: unknown) => target === canvas,
    requestPointerLock: () => {
      asked++
      if (refused) return Promise.reject(new Error('no gesture'))
      set(canvas)
      return Promise.resolve()
    },
  }) as never
  Object.assign(globalThis, { document: page, window: new EventTarget() })
  stopPage = listenToWalkthroughPage()
  ;[refused, asked, covered, stays, log, turned] = [false, 0, false, false, [], []]
  useViewer.getState().setWalkthroughInputMode('desktop')
  useViewer.getState().enterWalkthrough('drive')
})

afterEach(() => {
  stopPage()
  useViewer.getState().setWalkthroughInputMode('desktop')
  useViewer.getState().setWalkthroughMode(false)
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

test('the drive takes the pointer when it starts, and the mouse then turns the head', () => {
  const pointer = drive()
  expect(page.pointerLockElement).toBe(canvas)
  move(12, -4)
  expect(turned).toEqual([[12, -4]])
  expect([pointer.paused, suspended()]).toEqual([false, false])
  pointer.dispose()
})

test('P frees the pointer and pauses the driver, and P takes it back', () => {
  const pointer = drive()
  pointer.toggle()
  expect(page.pointerLockElement).toBeNull()
  expect([pointer.paused, suspended()]).toEqual([true, true])
  move(30, 0)
  expect(turned).toEqual([])
  pointer.toggle()
  expect(page.pointerLockElement).toBe(canvas)
  expect([pointer.paused, suspended()]).toEqual([false, false])
  expect(log).toEqual(['pause'])
  pointer.dispose()
})

test('Esc, which a locked page only sees as a lost pointer, ends the drive or pauses it', () => {
  const pointer = drive()
  set(null)
  expect(log).toEqual(['leave'])
  pointer.dispose()
  stays = true
  const kept = drive()
  set(null)
  expect(log).toEqual(['leave', 'pause'])
  expect(kept.paused).toBe(true)
  kept.dispose()
})

test('a page that refuses the pointer still drives, and P asks again', async () => {
  refused = true
  const pointer = drive()
  await Promise.resolve()
  expect([asked, pointer.paused, log.length]).toEqual([1, false, 0])
  pointer.toggle()
  await Promise.resolve()
  expect([asked, pointer.paused, log.length]).toEqual([2, false, 0])
  pointer.dispose()
})

test('the click that starts a drive takes the pointer, before the page goes fullscreen', () => {
  const calls: string[] = []
  const root = { requestFullscreen: async () => void calls.push(`fullscreen after ${asked}`) }
  Object.assign(page, { fullscreenEnabled: true, documentElement: root })
  const viewer = useViewer.getState()
  viewer.enterWalkthrough('walk')
  enterWalkthroughFullscreen()
  viewer.enterWalkthrough('drive')
  enterWalkthroughFullscreen()
  expect(page.pointerLockElement).toBe(canvas)
  expect(calls).toEqual(['fullscreen after 0', 'fullscreen after 1'])
  // The drive that mounts later has it from the start, and can lose it.
  const pointer = drive()
  // F fills the screen again, and leaves the pointer to a driver who freed it.
  pointer.toggle()
  enterWalkthroughFullscreen()
  expect([asked, page.pointerLockElement]).toEqual([1, null])
  pointer.toggle()
  set(null)
  expect(log).toEqual(['pause', 'leave'])
  pointer.dispose()
})

test('the first key of the drive takes the pointer that its click did not get', async () => {
  refused = true
  const pointer = drive()
  await Promise.resolve()
  refused = false
  pointer.take()
  expect(page.pointerLockElement).toBe(canvas)
  pointer.take()
  expect(asked).toBe(2)
  // A driver who freed the pointer keeps it free, whatever they press.
  pointer.toggle()
  pointer.take()
  expect([asked, page.pointerLockElement]).toEqual([2, null])
  pointer.dispose()
})

test('an overlay gets the pointer, and P does not take it back from under it', () => {
  const pointer = drive()
  covered = true
  pointer.yield()
  expect(page.pointerLockElement).toBeNull()
  pointer.toggle()
  expect([asked, pointer.paused]).toEqual([1, true])
  // A lock that was asked for before the overlay opened comes too late.
  set(canvas)
  expect([page.pointerLockElement, pointer.paused]).toEqual([null, true])
  pointer.dispose()
})

test('the pointer goes from walk to drive and back without a click, and is freed with the orbit', () => {
  set(canvas)
  const pointer = drive()
  expect(asked).toBe(0)
  useViewer.getState().enterWalkthrough('walk')
  pointer.dispose()
  expect(page.pointerLockElement).toBe(canvas)

  useViewer.getState().enterWalkthrough('drive')
  const last = drive()
  useViewer.getState().setWalkthroughMode(false)
  last.dispose()
  expect(page.pointerLockElement).toBeNull()
  // Nothing listens any more.
  set(canvas)
  set(null)
  move(5, 5)
  expect([log, turned]).toEqual([[], []])
})

test('a touch screen has no pointer to take', () => {
  useViewer.getState().setWalkthroughInputMode('touch')
  useViewer.getState().enterWalkthrough('drive')
  const pointer = drive()
  pointer.toggle()
  pointer.yield()
  expect([asked, pointer.paused]).toEqual([0, false])
  pointer.dispose()
})
