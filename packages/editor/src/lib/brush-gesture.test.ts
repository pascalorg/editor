import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { ColumnNode, clearSceneHistory, useScene } from '@pascal-app/core'
import { Window } from 'happy-dom'
import useInteractionScope from '../store/use-interaction-scope'
import { type BrushConsumer, createBrushGesture, installBrushInput } from './brush-gesture'
import { cancelGestures, hasLiveGestures } from './gesture-lifecycle'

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

test('a stroke someone else edits under is shown again as it is by then', async () => {
  const ground = ColumnNode.parse({ id: 'column_ground' })
  useScene.getState().setScene({ [ground.id]: ground }, [ground.id])
  const { consumer } = recorder()
  const gesture = createBrushGesture<{ points: Point[] }, Point>({
    ...consumer,
    preview: ({ points }) => ({
      overrides: {
        [ground.id]: { height: points.length, name: useScene.document.get(ground.id)?.name },
      },
    }),
  })
  gesture.down({ pointerId: 1, button: 0 }, [0, 0])
  gesture.move(1, [1, 0])
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNode(ground.id, { name: 'Theirs' }),
  )
  await Promise.resolve()
  expect(useScene.document.transient.proposed().overrides?.[ground.id]).toEqual({
    height: 3,
    name: 'Theirs',
  })
  gesture.cancel()
})

test('a stroke that can no longer be shown ends at pointer-up, unwritten', () => {
  const ground = ColumnNode.parse({ id: 'column_ground' })
  useScene.getState().setScene({ [ground.id]: ground }, [ground.id])
  const warned = spyOn(console, 'warn').mockImplementation(() => {})
  const { committed, consumer } = recorder()
  let broken = false
  const gesture = createBrushGesture<{ points: Point[] }, Point>({
    ...consumer,
    preview: () => {
      if (broken) throw new Error('no such ground')
      return { overrides: { [ground.id]: { height: 1 } } }
    },
  })
  gesture.down({ pointerId: 1, button: 0 }, [0, 0])
  gesture.move(1, [1, 0])
  broken = true
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNode(ground.id, { name: 'Theirs' }),
  )
  gesture.up(1)
  expect(gesture.state).toBeNull()
  expect(hasLiveGestures()).toBe(false)
  expect(committed).toHaveLength(0)
  warned.mockRestore()
})

test('a consumer settles its release at the point it was let go, and Enter only when it says so', () => {
  const { consumer, committed } = recorder()
  const settled: unknown[] = []
  const ended: string[] = []
  let answer: 'commit' | 'drop' | 'ignore' = 'ignore'
  const element = dom.document.createElement('div') as unknown as HTMLElement
  const uninstall = installBrushInput({
    element,
    gesture: createBrushGesture(
      {
        ...consumer,
        settle: (_, how, point) => {
          settled.push([how, point])
          return answer
        },
        committed: () => void ended.push('committed'),
        end: () => void ended.push('end'),
      },
      { isCameraDragging: () => false },
    ),
    point: (event) => [event.clientX, 0],
  })
  const enter = () =>
    dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  try {
    enter()
    expect(settled).toEqual([])
    pointer(element, 'pointerdown', 1)
    enter()
    expect(ended).toEqual([])
    answer = 'drop'
    pointer(dom as unknown as EventTarget, 'pointerup', 4)
    expect(settled).toEqual([
      ['finish', null],
      ['release', [4, 0]],
    ])
    expect(committed).toEqual([])
    expect(ended).toEqual(['end'])
    answer = 'commit'
    pointer(element, 'pointerdown', 2)
    enter()
    // The release of the finished stroke is nobody's.
    pointer(dom as unknown as EventTarget, 'pointerup', 5)
    expect(settled).toHaveLength(3)
    expect(committed).toHaveLength(1)
    expect(ended).toEqual(['end', 'end', 'committed'])
  } finally {
    uninstall()
  }
})

test('a start that fails leaves nothing in the way of the next press', () => {
  const gesture = createBrushGesture(recorder().consumer, { isCameraDragging: () => false })
  const press = { pointerId: 1, button: 0, ctrlKey: false, metaKey: false, shiftKey: false }
  const stop = useInteractionScope.subscribe(() => {
    throw new Error('scope')
  })
  try {
    expect(() => gesture.down(press as never, [0, 0])).toThrow('scope')
  } finally {
    stop()
  }
  useInteractionScope.getState().end()
  expect(gesture.state).toBeNull()
  expect(() => useScene.getState().setScene({}, [])).not.toThrow()
  expect(gesture.down(press as never, [0, 0])).toBe('begin')
})
