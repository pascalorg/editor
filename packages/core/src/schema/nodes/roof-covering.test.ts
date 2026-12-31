import { expect, test } from 'bun:test'
import { RoofNode } from './roof'
import { RoofCovering } from './roof-covering'

test('a stored tile, clay or slate covering reads back unchanged', () => {
  for (const profile of ['tile', 'clay', 'slate'] as const) {
    const stored = { profile, width: 0.05, course: 0.4, relief: 0, distance: 20, caps: true }
    expect(RoofCovering.parse(stored)).toEqual(stored)
    expect(RoofCovering.parse({ profile })).toEqual({
      profile,
      width: 0.3,
      course: 0.32,
      relief: 0.008,
      distance: 20,
    })
  }
})

test('standing seam has its own defaults, and no course', () => {
  const seam = { profile: 'standing-seam', width: 0.55, relief: 0.025, distance: 60 } as const
  expect(RoofCovering.parse({ profile: 'standing-seam', course: 0.32 })).toEqual(seam)
  expect(RoofNode.parse({ covering: { profile: 'standing-seam', caps: true } }).covering).toEqual({
    ...seam,
    caps: true,
  })
})

test.each([{ width: 0.19 }, { width: 2.01 }, { relief: 0.014 }, { relief: 0.051 }])(
  'standing seam refuses %o',
  (options) => {
    expect(RoofCovering.safeParse({ profile: 'standing-seam', ...options }).success).toBe(false)
  },
)
