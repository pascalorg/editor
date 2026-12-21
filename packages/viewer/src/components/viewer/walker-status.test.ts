import { expect, test } from 'bun:test'
import { walkerRuns } from './walker-status'

test('a running jump lands running, a walking one lands walking', () => {
  const gait = (start: boolean, frames: Parameters<typeof walkerRuns>[1][]) =>
    frames.reduce((running, frame) => walkerRuns(running, frame), start)
  const jump = ['JUMP_START', 'JUMP_IDLE', 'JUMP_FALL', 'JUMP_LAND'] as const
  expect(gait(false, ['RUN', ...jump])).toBe(true)
  expect(gait(true, ['WALK', ...jump])).toBe(false)
  expect(gait(true, ['RUN', ...jump, 'IDLE'])).toBe(false)
})
