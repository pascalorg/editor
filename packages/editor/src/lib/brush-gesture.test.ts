import { afterEach, beforeEach, expect, test } from 'bun:test'
import { clearSceneHistory, useScene } from '@pascal-app/core'
import { Window } from 'happy-dom'
import { type BrushConsumer, createBrushGesture, installBrushInput } from './brush-gesture'
import { cancelGestures } from './gesture-lifecycle'

type Point = [number, number]
const GLOBALS = ['window', 'document'] as const
let saved: (PropertyDescriptor | undefined)[] = []
let dom: Window

beforeEach(() => {
  saved = GLOBALS.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  dom = new Window()
  Object.assign(globalThis, { window: dom, document: dom.document })
  useScene.getState().setScene({}, [])
  clearSceneHistory()
})
afterEach(async () => {
  cancelGestures('unmount')
  GLOBALS.forEach((key, index) => {
    const descriptor = saved[index]
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  })
  await dom.happyDOM.close()
})

/** A consumer that records its stroke's samples and commits nothing to the scene. */
function recorder() {
  const committed: Point[][] = []
  const consumer: BrushConsumer<{ points: Point[] }, Point> = {
    kind: 'test-brush',
    scope: 'painting',
    start: (point) => ({ points: [point] }),
    sample(state, point) {
      state.points.push(point)
      return 'apply'
    },
    preview: () => ({}),
    commit: (state) => void committed.push(state.points),
  }
  return { consumer, committed }
}

function pointer(target: EventTarget, type: string, x: number) {
  const event = new dom.PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX: x,
  })
  target.dispatchEvent(event as unknown as PointerEvent)
  return event
}

function mount(args: { hover?: boolean } = {}) {
  const element = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(element as never)
  const { consumer, committed } = recorder()
  const gesture = createBrushGesture(consumer, { isCameraDragging: () => false })
  let aimed = 0
  const uninstall = installBrushInput({
    element,
    gesture,
    point: (event) => {
      aimed++
      return [event.clientX, 0]
    },
    hover: args.hover ? () => {} : undefined,
  })
  return { element, gesture, committed, uninstall, aimed: () => aimed }
}

test('the click that follows a committed stroke is swallowed; the next click is not', () => {
  const { element, committed, uninstall } = mount()
  const clicks: Event[] = []
  element.addEventListener('click', (event) => clicks.push(event as unknown as Event))
  try {
    pointer(element, 'pointerdown', 1)
    pointer(element, 'pointermove', 2)
    pointer(dom as unknown as EventTarget, 'pointerup', 2)
    expect(committed).toHaveLength(1)
    // The release's own click would select or enter whatever lies under the stroke's end.
    element.dispatchEvent(new dom.MouseEvent('click', { bubbles: true }) as unknown as MouseEvent)
    expect(clicks).toHaveLength(0)
    element.dispatchEvent(new dom.MouseEvent('click', { bubbles: true }) as unknown as MouseEvent)
    expect(clicks).toHaveLength(1)
  } finally {
    uninstall()
  }
})

test('a release that ended no stroke leaves its click alone', () => {
  const { element, uninstall } = mount()
  const clicks: Event[] = []
  element.addEventListener('click', (event) => clicks.push(event as unknown as Event))
  try {
    pointer(dom as unknown as EventTarget, 'pointerup', 2)
    element.dispatchEvent(new dom.MouseEvent('click', { bubbles: true }) as unknown as MouseEvent)
    expect(clicks).toHaveLength(1)
  } finally {
    uninstall()
  }
})

test('moves between strokes aim nothing unless a cursor is drawn', () => {
  const quiet = mount()
  try {
    for (let x = 0; x < 10; x++) pointer(quiet.element, 'pointermove', x)
    expect(quiet.aimed()).toBe(0)
    // A live stroke still aims every sample.
    pointer(quiet.element, 'pointerdown', 1)
    pointer(quiet.element, 'pointermove', 2)
    expect(quiet.aimed()).toBe(2)
  } finally {
    quiet.uninstall()
  }
  const cursor = mount({ hover: true })
  try {
    for (let x = 0; x < 10; x++) pointer(cursor.element, 'pointermove', x)
    expect(cursor.aimed()).toBe(10)
  } finally {
    cursor.uninstall()
  }
})
