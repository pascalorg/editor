import { expect, test } from 'bun:test'
import {
  areViewerFramesHeld,
  createFrameDemand,
  holdViewerFrames,
  requestViewerFrame,
  subscribeViewerFrameRequests,
} from './frame-demand'

test('frame demand: requests settle, holds draw, pending builds draw only while their count moves', () => {
  const demand = createFrameDemand(1000, 3000)
  expect(demand.wanted(0, 0, false)).toBe(false)
  expect(demand.wanted(10_000, 0, true)).toBe(true)
  demand.request(10_800)
  // An earlier request does not shorten the period.
  demand.request(10_000)
  expect(demand.wanted(11_799, 0, false)).toBe(true)
  expect(demand.wanted(11_800, 0, false)).toBe(false)
  expect(demand.wanted(20_000, 5, false)).toBe(true)
  expect(demand.wanted(22_000, 4, false)).toBe(true)
  expect(demand.wanted(24_999, 4, false)).toBe(true)
  // A mark no system clears must not keep the loop awake for the session.
  expect(demand.wanted(25_000, 4, false)).toBe(false)
  expect(demand.wanted(26_000, 3, false)).toBe(true)
  expect(demand.wanted(26_100, 0, false)).toBe(false)
})

test('frame holds nest, a release is idempotent, and requests reach subscribers', () => {
  const releaseA = holdViewerFrames('a')
  const releaseB = holdViewerFrames('b')
  releaseA()
  releaseA()
  expect(areViewerFramesHeld()).toBe(true)
  releaseB()
  expect(areViewerFramesHeld()).toBe(false)
  const reasons: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => reasons.push(reason))
  requestViewerFrame('scene')
  stop()
  requestViewerFrame('after')
  expect(reasons).toEqual(['scene'])
})
