import { expect, test } from 'bun:test'
import { createWorkBudget } from './visual-lod-intersections'
import { addSpan, mergeSpans } from './visual-lod-intervals'
import { evalScanlines } from './visual-lod-scanlines'

test('scanline union preserves narrow gaps, bridges, and disjoint spans in either order', () => {
  const spans: [number, number][] = [
    [4, 5],
    [0, 1],
    [1, 2],
    [2.001, 4],
    [0.2, 0.3],
    [5.002, 6],
  ]
  for (let i = 10; i < 80; i += 2) spans.push([i, i + 1])
  const expected: [number, number][] = [[0, 5], [5.002, 6], ...spans.slice(6)]
  for (const order of [spans, spans.slice().reverse(), [...spans.slice(8), ...spans.slice(0, 8)]]) {
    const row: [number, number][] = []
    for (const [lo, hi] of order) addSpan(row, lo, hi, 0.001)
    mergeSpans(row, 0.001)
    expect(row).toEqual(expected)
  }
})

test('coincident triangles still count against the scanline work budget', () => {
  const tris = Array(30).fill([0, 0, 2, 0, 0, 1]).flat()
  const lines = Float64Array.of(0.5)
  const budget = createWorkBudget(90)
  expect(evalScanlines(tris, 0, 2, 0, 1, lines, budget)).toBeNull()
  expect(budget.exhausted).toBe(true)
  expect(evalScanlines(tris, 0, 2, 0, 1, lines)).toEqual([[[0, 1]]])
})
