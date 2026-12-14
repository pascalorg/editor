import { afterEach, expect, test } from 'bun:test'
import { useFollowPascal } from '@pascal-app/viewer/ui'
import { renderToStaticMarkup } from 'react-dom/server'
import { usePointAsk } from '../../../store/use-point-ask'
import { FollowPascalPill } from './follow-pascal-pill'

// A server render reads a store's initial state, so the state to draw is put there.
const followInitial = useFollowPascal.getInitialState() as {
  on: boolean
  paused: boolean
  building: boolean
}
const askInitial = usePointAsk.getInitialState() as { busy: boolean }
const was = { ...followInitial, busy: askInitial.busy }

afterEach(() => {
  Object.assign(followInitial, { on: was.on, paused: was.paused, building: was.building })
  askInitial.busy = was.busy
})

const offered = (state: { on?: boolean; paused: boolean; building: boolean; busy: boolean }) => {
  Object.assign(followInitial, { on: state.on ?? true, paused: state.paused, building: state.building })
  askInitial.busy = state.busy
  return renderToStaticMarkup(<FollowPascalPill />).includes('Resume following')
}

test('a held pause can be resumed in the gap between builds of a turn that is still running', () => {
  expect(offered({ paused: true, building: false, busy: true })).toBe(true)
})

test('a pause can be resumed while the build plays, during the turn or after it', () => {
  expect(offered({ paused: true, building: true, busy: true })).toBe(true)
  expect(offered({ paused: true, building: true, busy: false })).toBe(true)
})

test('nothing is offered once the turn and its reveal are over, when following, or with Follow off', () => {
  expect(offered({ paused: true, building: false, busy: false })).toBe(false)
  expect(offered({ paused: false, building: true, busy: true })).toBe(false)
  expect(offered({ on: false, paused: true, building: true, busy: true })).toBe(false)
})
