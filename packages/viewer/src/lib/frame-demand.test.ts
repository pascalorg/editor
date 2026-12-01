import { describe, expect, test } from 'bun:test'
import {
  areViewerFramesHeld,
  createFrameDemand,
  holdViewerFrames,
  requestViewerFrame,
  subscribeViewerFrameRequests,
} from './frame-demand'

describe('createFrameDemand', () => {
  test('draws nothing until asked', () => {
    const demand = createFrameDemand(1000, 3000)
    expect(demand.wanted(0, 0, false)).toBe(false)
  })

  test('a request draws for the settle period, then rests', () => {
    const demand = createFrameDemand(1000, 3000)
    demand.request(100)
    expect(demand.wanted(500, 0, false)).toBe(true)
    expect(demand.wanted(1099, 0, false)).toBe(true)
    expect(demand.wanted(1100, 0, false)).toBe(false)
  })

  test('a later request extends the period, an earlier one does not shorten it', () => {
    const demand = createFrameDemand(1000, 3000)
    demand.request(800)
    demand.request(0)
    expect(demand.wanted(1500, 0, false)).toBe(true)
    expect(demand.wanted(1800, 0, false)).toBe(false)
  })

  test('a hold draws without requests', () => {
    const demand = createFrameDemand(1000, 3000)
    expect(demand.wanted(10_000, 0, true)).toBe(true)
  })

  test('pending builds draw while their count moves and rest once it stalls', () => {
    const demand = createFrameDemand(1000, 3000)
    expect(demand.wanted(0, 5, false)).toBe(true)
    expect(demand.wanted(2000, 4, false)).toBe(true)
    expect(demand.wanted(4999, 4, false)).toBe(true)
    // A mark no system clears must not keep the loop awake for the session.
    expect(demand.wanted(5000, 4, false)).toBe(false)
    expect(demand.wanted(6000, 3, false)).toBe(true)
    expect(demand.wanted(6100, 0, false)).toBe(false)
  })
})

describe('frame requests', () => {
  test('requests reach subscribers with their reason', () => {
    const reasons: string[] = []
    const stop = subscribeViewerFrameRequests((reason) => reasons.push(reason))
    requestViewerFrame('scene')
    stop()
    requestViewerFrame('after')
    expect(reasons).toEqual(['scene'])
  })

  test('holds nest and a release is idempotent', () => {
    const releaseA = holdViewerFrames('a')
    const releaseB = holdViewerFrames('b')
    releaseA()
    releaseA()
    expect(areViewerFramesHeld()).toBe(true)
    releaseB()
    expect(areViewerFramesHeld()).toBe(false)
  })
})
