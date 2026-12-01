import { expect, test } from 'bun:test'
import { createStructurePreviewFrame } from './structure-preview-frame'

const line = (x: number) => ({ start: [x, 0] as [number, number], end: [x, 4] as [number, number] })
function fixture() {
  const frames = new Map<number, FrameRequestCallback>()
  const plans: number[] = []
  let id = 0
  const preview = createStructurePreviewFrame(
    line(0),
    (x: number) => plans.push(x),
    (fn) => {
      frames.set(++id, fn)
      return id
    },
    (id) => {
      frames.delete(id)
    },
  )
  return {
    preview,
    plans,
    tick() {
      const batch = [...frames.values()]
      frames.clear()
      for (const fn of batch) fn(0)
    },
  }
}

test('pointer moves in one frame plan only the latest wall position', () => {
  const f = fixture()
  for (const x of [0.5, 1, 1.5]) f.preview.schedule(line(x), x, 0.5)
  expect(f.plans).toEqual([])
  f.tick()
  expect(f.plans).toEqual([1.5])
  f.preview.schedule(line(2), 2, 0.5)
  f.tick()
  expect(f.plans).toEqual([1.5, 2])
})

test('sub-snap displacement accumulates from the last planned wall and produces no plan', () => {
  const f = fixture()
  for (const x of [0.1, 0.2, 0.49]) {
    f.preview.schedule(line(x), x, 0.5)
    f.tick()
  }
  expect(f.plans).toEqual([])
  f.preview.schedule(line(0.5), 0.5, 0.5)
  f.tick()
  f.preview.schedule(line(0.7), 0.7, 0.5)
  f.tick()
  expect(f.plans).toEqual([0.5])
})

test('returning within the same frame discards an intermediate snap crossing', () => {
  const f = fixture()
  f.preview.schedule(line(1), 1, 0.5)
  f.preview.schedule(line(0), 0, 0.5)
  f.tick()
  expect(f.plans).toEqual([])
})

test('free moves and invalidated scene baselines are not suppressed by grid quantization', () => {
  const f = fixture()
  f.preview.schedule(line(0.01), 0.01, 0)
  f.tick()
  f.preview.schedule(line(0.01), 0.02, 0.5, true)
  f.tick()
  expect(f.plans).toEqual([0.01, 0.02])
})

test('commit, cancel or unmount discards queued work', () => {
  const f = fixture()
  f.preview.schedule(line(1), 1, 0.5)
  f.preview.cancel()
  f.tick()
  expect(f.plans).toEqual([])
})
