import { afterEach, expect, spyOn, test } from 'bun:test'
import * as frames from '../../lib/frame-demand'
import * as presentation from '../../lib/initial-presentation'
import { holdLiveFrame } from '../../lib/live-frame-hold'
import * as stairs from '../../systems/stair/stair-system'
import { whenSceneDrawn } from './index'

const NAMES = ['document', 'requestAnimationFrame', 'cancelAnimationFrame'] as const
const before = NAMES.map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
afterEach(() =>
  NAMES.forEach((name, index) => {
    const saved = before[index]
    if (saved) Object.defineProperty(globalThis, name, saved)
    else Reflect.deleteProperty(globalThis, name)
  }),
)

/** A tab whose browser frames bring no picture. */
function tab(visibilityState: string) {
  const document = Object.assign(new EventTarget(), { visibilityState })
  Object.assign(globalThis, {
    document,
    requestAnimationFrame: (run: () => void) => +setTimeout(run, 0),
    cancelAnimationFrame: () => {},
  })
  return document
}

test('a hidden tab never says the scene is drawn, and holds nothing up', async () => {
  tab('hidden')
  expect(await whenSceneDrawn(60_000)).toBe(false)
  const document = tab('visible')
  const waiting = whenSceneDrawn(60_000)
  document.visibilityState = 'hidden'
  document.dispatchEvent(new Event('visibilitychange'))
  expect(await waiting).toBe(false)
  tab('visible')
  expect(await whenSceneDrawn(5)).toBe(false)
})

test('who has given up already does not wait, and asks for no frame', async () => {
  tab('visible')
  const spy = spyOn(frames, 'afterNextViewerFrame')
  try {
    const started = performance.now()
    expect(await whenSceneDrawn(1000, AbortSignal.abort())).toBe(false)
    expect(performance.now() - started).toBeLessThan(500)
    expect(spy).not.toHaveBeenCalled()
  } finally {
    spy.mockRestore()
  }
})

test('who stopped waiting for a scene is not called by a later frame', async () => {
  tab('hidden')
  let called = 0
  const register = frames.afterNextViewerFrame
  const spy = spyOn(frames, 'afterNextViewerFrame').mockImplementation((callback, reason) =>
    register(() => {
      called++
      callback()
    }, reason),
  )
  try {
    for (let i = 0; i < 10; i++) expect(await whenSceneDrawn(60_000)).toBe(false)
    expect(spy).toHaveBeenCalledTimes(10)
    frames.flushAfterViewerFrame()
    expect(called).toBe(0)
  } finally {
    spy.mockRestore()
  }
})

test('the scene is drawn once its stairs are built and frames have shown them', async () => {
  tab('visible')
  let queued = 2
  const merges = spyOn(stairs, 'getPendingStairMergeCount').mockImplementation(() => queued)
  const picture = spyOn(presentation, 'isPictureIncomplete').mockReturnValue(false)
  const abort = new AbortController()
  try {
    let drawn: boolean | undefined
    void whenSceneDrawn(60_000, abort.signal).then((answer) => {
      drawn = answer
    })
    const draw = async (count: number) => {
      for (let i = 0; i < count; i++) {
        frames.flushAfterViewerFrame()
        await Bun.sleep(1)
        if (drawn !== undefined) break
      }
      return drawn
    }
    expect(await draw(6)).toBeUndefined()
    queued = 0
    await Bun.sleep(20)
    expect(drawn).toBeUndefined()
    const release = holdLiveFrame()
    expect(await draw(6)).toBeUndefined()
    release()
    // A surface whose program still compiles is not in it.
    picture.mockReturnValue(true)
    expect(await draw(6)).toBeUndefined()
    picture.mockReturnValue(false)
    expect(await draw(20)).toBe(true)
  } finally {
    abort.abort()
    merges.mockRestore()
    picture.mockRestore()
  }
})
