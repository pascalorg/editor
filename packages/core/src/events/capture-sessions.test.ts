import { describe, expect, test } from 'bun:test'
import { emitter } from './bus'
import {
  isCaptureSessionOn,
  isFullDetailCaptureSessionOn,
  subscribeCaptureSessions,
} from './capture-sessions'

const session = (owner: string, active: boolean, preserveLod?: boolean) =>
  emitter.emit('camera-controls:capture-session', {
    owner,
    active,
    ...(preserveLod !== undefined && { preserveLod }),
  })
const state = () => [isCaptureSessionOn(), isFullDetailCaptureSessionOn()]

describe('the capture sessions', () => {
  // A sheet's pictures and an agent's view overlap: one session from the first start to the last
  // end, heard by a listener only when that changes.
  test('are on from the first start to the last end, whatever the order', () => {
    const heard: boolean[] = []
    const stop = subscribeCaptureSessions(() => heard.push(isCaptureSessionOn()))
    const seen: boolean[] = []
    for (const [owner, active] of [
      ['sheets-a', true],
      ['view-b', true],
      ['sheets-a', false],
      ['nobody', false],
      ['', true],
      ['view-b', false],
    ] as const) {
      session(owner, active)
      seen.push(isCaptureSessionOn())
    }
    stop()
    expect(seen).toEqual([true, true, true, true, true, false])
    expect(heard).toEqual([true, false])
  })

  // Bones turned on, or a renderer mounted, while a view is being taken: it reads the session the
  // moment it asks, because the sessions are counted from the moment core loads.
  test('a session that began before anyone listened is known to the first who asks', () => {
    session('view-early', true)
    const heard: boolean[] = []
    const stop = subscribeCaptureSessions(() => heard.push(isCaptureSessionOn()))
    expect(isCaptureSessionOn()).toBe(true)
    session('view-early', false)
    stop()
    expect(heard).toEqual([false])
    expect(isCaptureSessionOn()).toBe(false)
  })

  // Batched and instanced draws stand down for a session unless it asks to keep the scene as
  // drawn: a session that says nothing is a full-detail one, as every session was before the flag.
  test.each([
    ['omitted', undefined, true],
    ['false', false, true],
    ['true', true, false],
  ] as const)('a session with preserveLod %s is on, full detail %p', (_name, preserveLod, full) => {
    expect(state()).toEqual([false, false])
    session('look', true, preserveLod)
    expect(state()).toEqual([true, full])
    session('look', false)
    expect(state()).toEqual([false, false])
  })

  // An agent's routine look and a sheet's pictures overlap: full detail holds while any session
  // on wants it, and the finished-house listeners hear only the first start and the last end.
  test('overlapping sessions are full detail until the last full-detail one ends', () => {
    const heard: boolean[] = []
    const stop = subscribeCaptureSessions(() => heard.push(isCaptureSessionOn()))
    const seen: boolean[][] = []
    for (const [owner, active, preserveLod] of [
      ['look', true, true],
      ['sheets', true, false],
      ['sheets', false, undefined],
      ['look', false, undefined],
      ['sheets', true, undefined],
      ['look', true, true],
      ['look', false, undefined],
      ['sheets', false, undefined],
    ] as const) {
      session(owner, active, preserveLod)
      seen.push(state())
    }
    stop()
    expect(seen).toEqual([
      [true, false],
      [true, true],
      [true, false],
      [false, false],
      [true, true],
      [true, true],
      [true, true],
      [false, false],
    ])
    expect(heard).toEqual([true, false, true, false])
  })

  // An owner that starts again while on states its choice anew; it is still one session, so no
  // listener hears it and one end closes it.
  test('an owner that starts again while on takes its latest choice', () => {
    const heard: boolean[] = []
    const stop = subscribeCaptureSessions(() => heard.push(isCaptureSessionOn()))
    const seen: boolean[][] = []
    for (const preserveLod of [true, false, true, undefined]) {
      session('look', true, preserveLod)
      seen.push(state())
    }
    session('look', false, true)
    seen.push(state())
    stop()
    expect(seen).toEqual([
      [true, false],
      [true, true],
      [true, false],
      [true, true],
      [false, false],
    ])
    expect(heard).toEqual([true, false])
  })
})
