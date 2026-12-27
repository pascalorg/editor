import { describe, expect, test } from 'bun:test'
import { DuctSegmentNode } from '../schema/nodes/duct-segment'
import type { AnyNode } from '../schema/types'
import { bestJoin, type JoinPlace, mayJoin } from './joins'

type Point = [number, number, number]
const PORT: Point = [4, 2.4, 0]
const down = (x: number) => ({ origin: [x, 6, 0], direction: [0, -1, 0] })
const joins = (at: Point, pointer?: JoinPlace['pointer'], more: Partial<JoinPlace> = {}) =>
  !!mayJoin(
    { end: { position: at } },
    { end: { id: 'end', position: PORT } },
    { nodes: {}, within: 0.05, pointer, ...more },
  )

describe('how near a join is', () => {
  test('one overhead is as near as the pointer is to it, in 3D and in plan', () => {
    expect(joins([4.03, 0, 0])).toBe(false)
    expect(joins([4.03, 0, 0], down(4.03))).toBe(true)
    expect(joins([4.03, 0, 0], { at: [4.03, 0, 0] })).toBe(true)
    expect(joins([4.2, 0, 0], down(4.2))).toBe(false)
  })

  test('the end itself counts where it stands, whatever the pointer is on', () => {
    expect(joins([4.04, 2.4, 0], down(4.3))).toBe(true)
  })

  test('what is behind the thing that is pointed at is out of reach', () => {
    expect(joins([4, 5, 0], down(4), { within: 9 })).toBe(false)
    const wide = DuctSegmentNode.parse({
      path: [
        [4, 2.6, -1],
        [4, 2.6, 1],
      ],
    }) as AnyNode
    const over = { nodes: { [wide.id]: wide }, over: wide.id }
    // A ceiling holds the end that is just behind it; a run hides it.
    expect(joins([4, 2.6, 0], down(4))).toBe(true)
    expect(joins([4, 2.6, 0], down(4), over)).toBe(false)
  })

  test('of several the first along the ray wins, then the nearest, never the first made', () => {
    const at = (x: number, y: number) => ({
      a: { end: { position: [4, 0, 0] } },
      b: { end: { position: [x, y, 0] } },
    })
    const [low, high, beside] = [at(4, 1), at(4.01, 2.4), at(4.04, 2.4)]
    for (const pointer of [down(4), { at: [4, 0, 0] }])
      for (const offers of [
        [low, beside, high],
        [high, beside, low],
      ])
        expect(bestJoin(offers, { nodes: {}, within: 0.05, pointer })).toBe(high)
  })
})
