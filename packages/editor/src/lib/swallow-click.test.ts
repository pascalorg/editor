import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { useViewer } from '@pascal-app/viewer'
import { swallowNextClick, swallowReleaseClick } from './swallow-click'

test('the release after a drag cancelled by key picks nothing; the next press does', async () => {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const target = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: target })
  const dragging = () => useViewer.getState().inputDragging
  const clicked = () => target.dispatchEvent(new Event('click', { cancelable: true }))
  try {
    swallowReleaseClick()
    target.dispatchEvent(new Event('pointerup'))
    // The canvas makes its click from this same release.
    expect(dragging()).toBe(true)
    expect(clicked()).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 1))
    expect(dragging()).toBe(false)
    expect(clicked()).toBe(true)

    // Let go outside the window: a new press is a new gesture.
    swallowReleaseClick()
    target.dispatchEvent(new Event('pointerdown'))
    target.dispatchEvent(new Event('pointerup'))
    expect(dragging()).toBe(false)
    expect(clicked()).toBe(true)
  } finally {
    useViewer.getState().setInputDragging(false)
    if (own) Object.defineProperty(globalThis, 'window', own)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

describe('the click of a release that ended a gesture', () => {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let target: EventTarget
  beforeEach(() => {
    target = new EventTarget()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: target })
  })
  afterEach(() => {
    if (own) Object.defineProperty(globalThis, 'window', own)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  /** Whether it gets through; `during` runs while it is handled, past the window's capture. */
  const send = (type: string, extra: object = {}, during?: (event: Event) => void) => {
    const event = Object.assign(new Event(type, { cancelable: true }), extra)
    if (during) target.addEventListener(type, during, { once: true })
    return target.dispatchEvent(event)
  }

  test('is swallowed once', () => {
    send('pointerup', { pointerId: 1 }, swallowNextClick)
    expect(send('click', { pointerId: 1, detail: 1 })).toBe(false)
    expect(send('click', { pointerId: 1, detail: 1 })).toBe(true)
  })

  test('is not the click of the next press, however soon it comes', () => {
    // A gesture ended by the canvas click itself: nothing of it is left to swallow.
    send('click', { pointerId: 1, detail: 1 }, swallowNextClick)
    send('pointerdown', { pointerId: 1 })
    send('pointerup', { pointerId: 1 })
    expect(send('click', { pointerId: 1, detail: 1 })).toBe(true)
  })

  test('is not one from the keyboard or from another pointer', () => {
    send('pointerup', { pointerId: 1 }, swallowNextClick)
    expect(send('click', { pointerId: -1, detail: 0 })).toBe(true)
    expect(send('click', { pointerId: 2, detail: 1 })).toBe(true)
    expect(send('click', { pointerId: 1, detail: 1 })).toBe(false)
  })

  test('comes however long the press that armed it is held', async () => {
    send('pointerdown', { pointerId: 1 }, swallowNextClick)
    await new Promise((resolve) => setTimeout(resolve, 350))
    send('pointerup', { pointerId: 1 })
    expect(send('click', { pointerId: 1, detail: 1 })).toBe(false)
  })
})
