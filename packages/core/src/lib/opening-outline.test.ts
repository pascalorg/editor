import { expect, test } from 'bun:test'
import { canonicalOpeningRing } from './canonical-opening-ring'
import {
  MIN_OUTLINE_AREA,
  openingCorners,
  openingOutlineProblem,
  polygonProblem,
} from './opening-outline'
import type { Ring } from './polygon-boolean'

/** The same choice, by writing out every way round: what saved openings were put in order by. */
function writtenOut(ring: Ring): Ring {
  return [ring, [...ring].reverse()]
    .flatMap((points) => points.map((_, i) => [...points.slice(i), ...points.slice(0, i)]))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))[0]!
}

test('the corners of an opening are put in the order saved ones have', () => {
  let seed = 7
  const random = () => {
    seed = (seed * 16_807) % 2_147_483_647
    return seed / 2_147_483_647
  }
  for (let round = 0; round < 400; round++) {
    const step = [1, 10, 10_000][round % 3]!
    const ring = Array.from({ length: 3 + (round % 9) }, (): [number, number] => [
      Math.round((random() * 24 - 12) * step) / step,
      Math.round((random() * 4 - 2) * step) / step,
    ])
    const [first, last] = [ring[0]!, ring.at(-1)!]
    if (first[0] === last[0] && first[1] === last[1]) continue
    expect(canonicalOpeningRing(ring)).toEqual(writtenOut(ring))
  }
})

test('an outline makes an opening unless it crosses itself or leaves too little to cut', () => {
  const square: Ring = [
    [0, 0],
    [2, 0],
    [2, 2],
    [0, 2],
  ]
  expect(openingOutlineProblem(square)).toBeNull()
  // A corner in the middle of a side, and one put on its neighbour.
  expect(openingOutlineProblem([[0, 0], [1, 0], ...square.slice(1)] as Ring)).toBeNull()
  expect(openingOutlineProblem([[0, 0], [0, 0], ...square.slice(1)] as Ring)).toBeNull()
  expect(openingCorners([[0, 0], [0, 0], ...square.slice(1)] as Ring)).toEqual(square)
  expect(
    openingOutlineProblem([
      [0, 0],
      [2, 2],
      [2, 0],
      [0, 2],
    ]),
  ).toBe('crossing')
  // It goes out and comes back the same way, or touches the other side.
  expect(
    openingOutlineProblem([
      [0, 0],
      [2, 0],
      [3, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ]),
  ).toBe('crossing')
  expect(
    openingOutlineProblem([
      [0, 0],
      [1, 2],
      [2, 0],
      [2, 2],
      [0, 2],
    ]),
  ).toBe('crossing')
  expect(
    openingOutlineProblem([
      [0, 0],
      [2, 0],
      [0, 0],
    ]),
  ).toBe('small')
  expect(
    openingOutlineProblem([
      [0, 0],
      [0.1, 0],
      [0.1, 0.1],
      [0, 0.1],
    ]),
  ).toBe('small')
})

test("one too small already may be made larger, not smaller; a smaller least is another kind's", () => {
  const box = (w: number): [number, number][] => [
    [0, 0],
    [w, 0],
    [w, w],
    [0, w],
  ]
  expect(openingOutlineProblem(box(0.1))).toBe('small')
  expect(openingOutlineProblem(box(0.12), box(0.1))).toBeNull()
  expect(openingOutlineProblem(box(0.1), box(0.1))).toBeNull()
  expect(openingOutlineProblem(box(0.09), box(0.1))).toBe('small')
  expect(polygonProblem(box(0.1), MIN_OUTLINE_AREA)).toBeNull()
})
