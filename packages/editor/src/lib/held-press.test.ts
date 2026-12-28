import { afterEach, beforeEach, expect, test } from 'bun:test'
import { emitter, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
import useInteractionScope from '../store/use-interaction-scope'
import { cancelGestures, hasLiveGestures } from './gesture-lifecycle'
import { holdKey } from './held-key'
import { holdPress, type PressSpec } from './held-press'

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
let target: EventTarget
let log: string[]
beforeEach(() => {
  target = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: target })
  log = []
})
afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

const send = (type: string, fields: object = {}) => {
  const event = Object.assign(new Event(type, { cancelable: true }), fields)
  target.dispatchEvent(event)
  return event
}
const scope = { kind: 'handle-drag', nodeId: 'site_1', handle: 'site-boundary' } as const
const press = () =>
  holdPress({
    kind: 'outline-drag',
    scope: scope as never,
    press: { pointerId: 7 },
    onRelease: () => log.push('released'),
    onCancel: (reason) => log.push(reason),
  })

test('the release of its own pointer ends it once', () => {
  const gesture = press()
  send('pointerup', { pointerId: 3 })
  expect(log).toEqual([])
  expect(gesture.active).toBe(true)
  send('pointerup', { pointerId: 7 })
  send('pointerup', { pointerId: 7 })
  expect(log).toEqual(['released'])
  expect(hasLiveGestures()).toBe(false)
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
})

test.each([
  ['Escape', { key: 'Escape' }],
  ['undo', { key: 'z', metaKey: true }],
])('%s calls it off, and the release that follows changes nothing', (_name, fields) => {
  press()
  expect(send('keydown', fields).defaultPrevented).toBe(true)
  expect(log).toEqual(['cancel'])
  send('pointerup', { pointerId: 7 })
  expect(log).toEqual(['cancel'])
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
  // Nothing of it is left to take the next Escape.
  expect(send('keydown', fields).defaultPrevented).toBe(false)
})

test('a press or key whose release throws gives the scene back', () => {
  const refuse = () => {
    throw new Error('refused')
  }
  holdPress({ press: { pointerId: 7 }, onRelease: refuse, onCancel: () => {} })
  expect(useScene.hasPendingDrafts()).toBe(true)
  expect(() => send('pointerup', { pointerId: 7 })).toThrow('refused')
  expect(useScene.hasPendingDrafts()).toBe(false)
  holdKey({ kind: 'nudge', key: 'a', onRelease: refuse, onCancel: () => {} })
  expect(useScene.hasPendingDrafts()).toBe(true)
  expect(() => send('keyup', { key: 'a' })).toThrow('refused')
  expect(useScene.hasPendingDrafts()).toBe(false)
})

test('a lost pointer, a lost window and another mode call it off', () => {
  press()
  send('pointercancel', { pointerId: 7 })
  press()
  send('blur')
  press()
  const { mode } = useEditor.getState()
  useEditor.setState({ mode: 'delete' })
  useEditor.setState({ mode })
  expect(log).toEqual(['cancel', 'blur', 'mode'])
})

test('a second pointer neither lets go of it nor calls it off; its own next press does', () => {
  press()
  send('pointerdown', { pointerId: 3, button: 0 })
  send('pointercancel', { pointerId: 3 })
  send('pointerup', { pointerId: 3 })
  // The other button of the same mouse is no new press of this one.
  send('pointerdown', { pointerId: 7, button: 2 })
  expect(log).toEqual([])
  // Its release was never heard: the next press starts something else.
  send('pointerdown', { pointerId: 7, button: 0 })
  send('pointerup', { pointerId: 7 })
  expect(log).toEqual(['cancel'])
})

test('it takes the click of its own release and no other', () => {
  press()
  send('pointerup', { pointerId: 7 })
  expect(send('click', { pointerId: 7, detail: 1 }).defaultPrevented).toBe(true)
  expect(send('click', { pointerId: 7, detail: 1 }).defaultPrevented).toBe(false)
  press()
  send('pointerup', { pointerId: 7 })
  send('pointerdown', { pointerId: 7, button: 0 })
  expect(send('click', { pointerId: 7, detail: 1 }).defaultPrevented).toBe(false)
})

test('a drag takes its own keys before Escape', () => {
  const { end: stop } = holdPress({
    press: { pointerId: 7 },
    onMove: () => log.push('move'),
    onRelease: () => log.push('released'),
    onCancel: () => log.push('cancel'),
    onKey: (event: KeyboardEvent) => event.key === 'r' && !!log.push('turn'),
  })
  send('pointermove', { pointerId: 3 })
  send('pointermove', { pointerId: 7 })
  expect(send('keydown', { key: 'r' }).defaultPrevented).toBe(true)
  send('keydown', { key: 'Escape' })
  stop()
  for (const type of ['pointermove', 'pointerup', 'blur']) send(type, { pointerId: 7 })
  expect(log).toEqual(['move', 'turn', 'cancel'])
})

test('ended by its host it says nothing more', () => {
  press().end()
  send('pointerup', { pointerId: 7 })
  send('keydown', { key: 'Escape' })
  expect(log).toEqual([])
})

test('moving with no button down, its release was never heard', () => {
  press()
  send('pointermove', { pointerId: 7, buttons: 1 })
  expect(log).toEqual([])
  send('pointermove', { pointerId: 7, buttons: 0 })
  send('pointerup', { pointerId: 7 })
  expect(log).toEqual(['cancel'])
})

test('a field that loses the focus to the press leaves the drag alone', () => {
  const body = new EventTarget()
  press()
  // The window hears a field only on the way down.
  const hear: unknown[] = []
  const { addEventListener } = target
  addEventListener.call(target, 'blur', () => hear.push(1), true)
  body.dispatchEvent(new Event('blur'))
  expect(log).toEqual([])
  expect(hasLiveGestures()).toBe(true)
  send('pointerup', { pointerId: 7 })
  expect(log).toEqual(['released'])
})

test('another pointer reaches nothing else while a drag is held, and does again after it', () => {
  press()
  const reached: string[] = []
  const types = ['pointerdown', 'pointermove', 'pointerup', 'click'] as const
  for (const type of types) target.addEventListener(type, () => reached.push(type))
  const second = () => {
    for (const type of types) send(type, { pointerId: 3, button: 0, buttons: 1, detail: 1 })
  }
  second()
  expect(reached).toEqual([])
  send('pointerup', { pointerId: 7 })
  reached.length = 0
  second()
  expect(reached).toEqual([...types])
  expect(log).toEqual(['released'])
})

test('the first finger down after the drag’s own is gone starts something new', () => {
  const { end: stop } = holdPress({
    press: { pointerId: 7, pointerType: 'touch' },
    onRelease: () => log.push('released'),
    onCancel: () => log.push('cancel'),
  })
  send('pointerdown', { pointerId: 8, pointerType: 'touch', isPrimary: false, button: 0 })
  expect(log).toEqual([])
  const reached: string[] = []
  target.addEventListener('pointerdown', () => reached.push('down'))
  send('pointerdown', { pointerId: 9, pointerType: 'touch', isPrimary: true, button: 0 })
  expect(log).toEqual(['cancel'])
  expect(reached).toEqual(['down'])
  stop()
})

test('the element pressed keeps the pointer; losing it without a release calls the drag off', () => {
  const held = new Set<number>()
  const handle = {
    setPointerCapture: (id: number) => held.add(id),
    hasPointerCapture: (id: number) => held.has(id),
    releasePointerCapture: (id: number) => held.delete(id),
  }
  const start = () =>
    holdPress({
      kind: 'outline-drag',
      scope: scope as never,
      press: { pointerId: 7, target: handle },
      onRelease: () => log.push('released'),
      onCancel: (reason) => log.push(reason),
    })
  const lose = () => {
    const event = new Event('lostpointercapture')
    Object.defineProperty(event, 'target', { value: handle })
    target.dispatchEvent(Object.assign(event, { pointerId: 7 }))
  }
  start()
  expect(held.has(7)).toBe(true)
  lose()
  expect(log).toEqual(['cancel'])
  expect(held.size).toBe(0)
  // After its release that is no loss.
  start()
  send('pointerup', { pointerId: 7 })
  expect(held.size).toBe(0)
  lose()
  expect(log).toEqual(['cancel', 'released'])
})

/** What a drag shows, and what its release writes. */
const drag = (extra: Partial<PressSpec> = {}) => {
  let shown: number | null = null
  return holdPress({
    press: { pointerId: 7, button: 0, clientX: 0, clientY: 0 },
    onMove: ({ clientX }) => {
      shown = clientX
    },
    onRelease: () => void log.push(`wrote ${shown}`),
    onCancel: (reason) => log.push(reason),
    ...extra,
  })
}

test('a release writes what was last shown, not where it was let go', () => {
  drag()
  send('pointermove', { pointerId: 7, buttons: 1, clientX: 5 })
  send('pointerup', { pointerId: 7, clientX: 9 })
  expect(log).toEqual(['wrote 5'])

  // A move no frame has shown yet is not on screen either.
  const frames: FrameRequestCallback[] = []
  Object.assign(target, {
    requestAnimationFrame: (frame: FrameRequestCallback) => frames.push(frame),
    cancelAnimationFrame: (id: number) => frames.splice(id - 1, 1),
  })
  drag({ everyFrame: true })
  send('pointermove', { pointerId: 7, buttons: 1, clientX: 5 })
  frames.shift()!(0)
  send('pointermove', { pointerId: 7, buttons: 1, clientX: 8 })
  send('pointerup', { pointerId: 7, clientX: 8 })
  for (const frame of frames) frame(0)
  expect(log).toEqual(['wrote 5', 'wrote 5'])
})

test('let go outside the page it is saved as shown, unless the views lead it or it never began', () => {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: { clientWidth: 100, clientHeight: 80 } },
  })
  try {
    const outside = { pointerId: 7, clientX: 101, clientY: 5 }
    drag()
    send('pointermove', { ...outside, buttons: 1 })
    send('pointerup', outside)
    expect(log.splice(0)).toEqual(['wrote 101'])
    drag({ overViews: true })
    send('pointermove', { ...outside, buttons: 1, clientX: 5 })
    send('pointerup', outside)
    send('pointerup', { pointerId: 7, clientX: 9 })
    expect(log.splice(0)).toEqual(['cancel'])
    drag({ onStart: () => true, onClick: () => log.push('click') })
    send('pointerup', outside)
    expect(log).toEqual(['cancel'])
  } finally {
    if (own) Object.defineProperty(globalThis, 'document', own)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})

test('under the threshold it is a click; past it, or by a key, a drag', () => {
  const spec = {
    onStart: () => !!log.push('start'),
    onClick: () => log.push('click'),
  }
  drag(spec)
  send('pointermove', { pointerId: 7, buttons: 1, clientX: 3, clientY: 0 })
  send('pointerup', { pointerId: 7, clientX: 3, clientY: 0 })
  expect(log.splice(0)).toEqual(['click'])
  drag(spec)
  send('pointermove', { pointerId: 7, buttons: 1, clientX: 4, clientY: 0 })
  send('pointerup', { pointerId: 7, clientX: 4, clientY: 0 })
  expect(log.splice(0)).toEqual(['start', 'wrote 4'])
  // Another tool before it has travelled: nothing starts under that one.
  drag(spec)
  const { mode } = useEditor.getState()
  useEditor.setState({ mode: 'delete' })
  send('pointermove', { pointerId: 7, buttons: 1, clientX: 40, clientY: 0 })
  send('pointerup', { pointerId: 7, clientX: 40, clientY: 0 })
  useEditor.setState({ mode })
  expect(log).toEqual(['mode'])
})

test('carried without a button, each click is a press of one pointer', () => {
  const held = drag({ press: null })
  send('pointermove', { pointerId: 3, buttons: 0, clientX: 1 })
  send('pointerdown', { pointerId: 7, button: 0, clientX: 2 })
  // A second pointer neither moves it nor lets it go.
  send('pointerdown', { pointerId: 3, button: 0, clientX: 30 })
  send('pointermove', { pointerId: 3, buttons: 1, clientX: 40 })
  send('pointerup', { pointerId: 3, clientX: 40 })
  expect(log).toEqual([])
  // A click that is lost is none, and leaves it in hand.
  send('blur')
  send('pointerup', { pointerId: 7, clientX: 2 })
  expect(log).toEqual([])
  expect(held.active).toBe(true)
  send('pointerdown', { pointerId: 7, button: 0, clientX: 6 })
  send('pointerup', { pointerId: 7, clientX: 6 })
  expect(log).toEqual(['wrote 6'])
  expect(held.active).toBe(false)
})

test('a right press or a key takes it out of hand; one it does not take leaves it', () => {
  drag({ press: null })
  send('pointerdown', { pointerId: 7, button: 2 })
  drag({ press: null })
  send('keydown', { key: 'Escape' })
  const held = drag({ press: null, takes: () => false })
  send('pointerdown', { pointerId: 7, button: 0 })
  send('pointerup', { pointerId: 7 })
  expect(log).toEqual(['cancel', 'cancel'])
  held.end()
})

test('what cannot be put down stays in hand, and the next click puts it down', () => {
  let ok = false
  const held = drag({ onRelease: () => (ok ? void log.push('placed') : 'carry') })
  send('pointerup', { pointerId: 7 })
  expect(held.active).toBe(true)
  ok = true
  send('pointermove', { pointerId: 3, buttons: 0 })
  send('pointerdown', { pointerId: 3, button: 0 })
  send('pointerup', { pointerId: 3 })
  expect(log).toEqual(['placed'])
})

test('a click where it was let go puts down what is shown, and asks for nothing new', () => {
  holdPress({
    press: { pointerId: 7 },
    onMove: () => log.push('move'),
    onRelease: () => log.push('released') === 2 && 'carry',
    onCancel: () => log.push('cancel'),
  })
  const at = { pointerId: 7, clientX: 5, clientY: 5 }
  send('pointermove', at)
  send('pointerup', at)
  expect(log).toEqual(['move', 'released'])
  send('pointerdown', { ...at, button: 0 })
  send('pointerup', at)
  expect(log).toEqual(['move', 'released', 'released'])
})

test('a right press on what is carried is its own to answer', () => {
  const held = holdPress({
    press: null,
    onRelease: () => log.push('released'),
    onCancel: () => log.push('cancel'),
    onRightPress: () => {
      log.push('right')
      held.end()
    },
  })
  expect(send('pointerdown', { pointerId: 7, button: 2 }).defaultPrevented).toBe(true)
  expect(log).toEqual(['right'])
  expect(hasLiveGestures()).toBe(false)
})

test('the scene is held from the press to its end, however it ends', () => {
  for (const ending of [
    () => send('pointerup', { pointerId: 7 }),
    () => send('pointercancel', { pointerId: 7 }),
    () => send('keydown', { key: 'Escape' }),
    () => cancelGestures('unmount'),
  ]) {
    press()
    expect(useScene.hasPendingDrafts()).toBe(true)
    ending()
    expect(useScene.hasPendingDrafts()).toBe(false)
  }
  holdPress({
    press: { pointerId: 7 },
    onRelease: () => {
      throw new Error('refused')
    },
    onCancel: () => {},
  })
  expect(() => send('pointerup', { pointerId: 7 })).toThrow('refused')
  expect(useScene.hasPendingDrafts()).toBe(false)
})

test('a tool that leaves tool:cancel unheard still lets the scene go; one that hears it is first', async () => {
  for (const heard of [false, true]) {
    log = []
    const gesture = holdPress({
      press: { pointerId: 7 },
      overViews: true,
      onRelease: () => log.push('released'),
      onCancel: (reason) => log.push(reason),
    })
    const tool = () => {
      log.push('tool')
      gesture.end()
    }
    if (heard) emitter.on('tool:cancel', tool)
    emitter.emit('tool:cancel')
    emitter.off('tool:cancel', tool)
    await Promise.resolve()
    expect(useScene.hasPendingDrafts()).toBe(false)
    send('pointerup', { pointerId: 7 })
    expect(log).toEqual([heard ? 'tool' : 'cancel'])
  }
})

const held = (pointerId: number, begins = false) =>
  holdPress({
    press: { pointerId, clientX: 0, clientY: 0 } as never,
    onStart: begins ? undefined : () => true,
    onClick: () => log.push(`${pointerId} clicked`),
    onMove: () => log.push(`${pointerId} moved`),
    onRelease: () => log.push(`${pointerId} released`),
    onCancel: (reason) => log.push(`${pointerId} ${reason}`),
  })
const goes = (pointerId: number) =>
  send('pointermove', { pointerId, buttons: 1, button: -1, clientX: 20, clientY: 0 })

test('a press has the scene from the start: a second pointer takes no part, moved or not', () => {
  for (const moved of [false, true]) {
    log = []
    const first = held(1)
    if (moved) goes(1)
    const second = held(2)
    expect([first.active, second.active]).toEqual([true, false])
    goes(2)
    goes(1)
    send('pointerup', { pointerId: 1, clientX: 20, clientY: 0 })
    send('pointerup', { pointerId: 2, clientX: 20, clientY: 0 })
    expect(log.filter((line) => !line.endsWith('moved'))).toEqual(['1 released'])
    expect(log.every((line) => line.startsWith('1'))).toBe(true)
    expect(hasLiveGestures()).toBe(false)
    expect(useScene.hasPendingDrafts()).toBe(false)
  }
})

test('a second press that had something begun is told that it is off', async () => {
  held(1)
  held(2, true)
  await Promise.resolve()
  expect(log).toEqual(['2 cancel'])
  send('pointerup', { pointerId: 1, clientX: 0, clientY: 0 })
  expect(log).toEqual(['2 cancel', '1 clicked'])
  // The scene is free again.
  const next = held(3)
  expect(next.active).toBe(true)
  next.cancel()
})

const quieted = () => useViewer.getState().inputDragging
const carriedBy = (pointerId: number) =>
  holdPress({
    press: { pointerId, clientX: 0, clientY: 0 } as never,
    overViews: true,
    onRelease: () => log.push('put down'),
    onCancel: (reason) => log.push(reason),
  })
const afterRelease = () => new Promise((resolve) => setTimeout(resolve, 5))

// A tap on the move grip is held by the grip and, from the same press, by the mover it hands over to.
test.each([
  ['put down', () => send('pointerup', { pointerId: 7, clientX: 20, clientY: 0 })],
  ['called off', () => send('keydown', { key: 'Escape' })],
  ['taken away', () => send('pointercancel', { pointerId: 7 })],
])('the views hear the pointer again once what a grip picked up is %s', async (_how, ends) => {
  for (const moverFirst of [false, true]) {
    if (moverFirst) carriedBy(7)
    press()
    if (!moverFirst) carriedBy(7)
    expect(quieted()).toBe(true)
    goes(7)
    ends()
    send('pointerup', { pointerId: 7 })
    await afterRelease()
    expect(quieted()).toBe(false)
    expect(hasLiveGestures()).toBe(false)
  }
})

test('the views stay quiet while a press that quiets them is down, whatever else ends', async () => {
  const mover = carriedBy(7)
  press()
  mover.end()
  await afterRelease()
  expect(quieted()).toBe(true)
  send('pointerup', { pointerId: 7 })
  await afterRelease()
  expect(quieted()).toBe(false)
})

test.each([
  ['before', false],
  ['after', true],
])(
  'two that quiet the views, called off %s the second has begun: they hear again',
  (_when, moved) => {
    for (const waitsFirst of [false, true]) {
      if (waitsFirst) held(7)
      press()
      if (!waitsFirst) held(7)
      if (moved) goes(7)
      send('pointercancel', { pointerId: 7 })
      expect(hasLiveGestures()).toBe(false)
      expect(quieted()).toBe(false)
    }
  },
)
