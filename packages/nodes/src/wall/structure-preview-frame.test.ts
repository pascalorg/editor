import { expect, test } from 'bun:test'
import { createStructurePreviewFrame } from './structure-preview-frame'

const line = (x: number) => ({ start: [x, 0] as [number, number], end: [x, 4] as [number, number] })
// A step schedules the wall at x with plan value v (default x) and snap s; '|' runs a frame.
type Step = '|' | 'cancel' | [x: number, s: number, v?: number, invalidated?: boolean]

test.each<[string, Step[], number[]]>([
  [
    'moves within one frame plan only the latest wall',
    [[0.5, 0.5], [1, 0.5], [1.5, 0.5], '|', [2, 0.5], '|'],
    [1.5, 2],
  ],
  [
    'sub-snap displacement accumulates from the last plan',
    [[0.1, 0.5], '|', [0.2, 0.5], '|', [0.49, 0.5], '|', [0.5, 0.5], '|', [0.7, 0.5], '|'],
    [0.5],
  ],
  ['returning within a frame discards a snap crossing', [[1, 0.5], [0, 0.5], '|'], []],
  [
    'free moves and invalidated baselines are not quantized',
    [[0.01, 0], '|', [0.01, 0.5, 0.02, true], '|'],
    [0.01, 0.02],
  ],
  ['cancel discards queued work', [[1, 0.5], 'cancel', '|'], []],
])('%s', (_, steps, expected) => {
  const frames = new Map<number, FrameRequestCallback>()
  const plans: number[] = []
  let id = 0
  const preview = createStructurePreviewFrame(
    line(0),
    (v: number) => plans.push(v),
    (fn) => frames.set(++id, fn) && id,
    (frame) => frames.delete(frame),
  )
  for (const step of steps) {
    if (step === 'cancel') preview.cancel()
    else if (step === '|') {
      const batch = [...frames.values()]
      frames.clear()
      for (const fn of batch) fn(0)
    } else preview.schedule(line(step[0]), step[2] ?? step[0], step[1], step[3])
  }
  expect(plans).toEqual(expected)
})
