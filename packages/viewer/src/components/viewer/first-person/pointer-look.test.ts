import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { listenToWalkthroughPage } from '../live-walkthrough-controller'
import { listenToPointerLook } from './pointer-look'

const KEYS = ['window', 'document', 'HTMLElement'] as const
const originals = KEYS.map((key) => [key, Reflect.get(globalThis, key)] as const)
let dom: Window
let canvas: HTMLCanvasElement
let stop = () => {}
let turned: [number, number]
let asked: number
let locked: Element | null
let covered: boolean

beforeEach(() => {
  dom = new Window()
  const { document, HTMLElement } = dom
  Object.assign(globalThis, { window: dom, document, HTMLElement })
  canvas = globalThis.document.createElement('canvas')
  globalThis.document.body.append(canvas)
  ;[turned, asked, locked, covered] = [[0, 0], 0, null, false]
  Object.defineProperty(globalThis.document, 'pointerLockElement', { get: () => locked })
  canvas.requestPointerLock = async () => void asked++
  const stopPage = listenToWalkthroughPage()
  const stopLook = listenToPointerLook({
    canvas,
    still: () => false,
    covered: () => covered,
    turn: (x, y) => {
      turned = [turned[0] + x, turned[1] + y]
    },
    press: () => false,
  })
  stop = () => {
    stopLook()
    stopPage()
  }
})
afterEach(() => {
  stop()
  for (const [key, value] of originals) Object.assign(globalThis, { [key]: value })
})

const send = (type: string, x: number, y: number, init: object = {}) =>
  canvas.dispatchEvent(
    new dom.MouseEvent(type, { bubbles: true, clientX: x, clientY: y, ...init }) as never,
  )

test('a drag turns the view with the pointer free, and does not lock it at its end', () => {
  send('mousedown', 100, 100)
  for (const x of [103, 120, 160]) send('mousemove', x, 104, { buttons: 1 })
  send('mouseup', 160, 104)
  send('click', 160, 104)
  expect(turned).toEqual([60, 4])
  expect(asked).toBe(0)
  // Nothing is held any more.
  send('mousemove', 300, 300)
  expect(turned).toEqual([60, 4])
})

test('a click locks the pointer, even one that slipped by a few pixels', () => {
  send('mousedown', 100, 100)
  send('mousemove', 103, 102, { buttons: 1 })
  send('click', 103, 102)
  expect(turned).toEqual([0, 0])
  expect(asked).toBe(1)
  locked = canvas
  send('mousemove', 103, 102, { movementX: 7, movementY: -3 })
  expect(turned).toEqual([7, -3])
  send('click', 103, 102)
  expect(asked).toBe(1)
})

test('what lies over the scene keeps its clicks and its drags', () => {
  covered = true
  send('mousedown', 100, 100)
  send('mousemove', 160, 100, { buttons: 1 })
  send('click', 160, 100)
  expect(turned).toEqual([0, 0])
  expect(asked).toBe(0)
})
