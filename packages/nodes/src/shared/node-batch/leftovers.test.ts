import { expect, test } from 'bun:test'
import { leftoversToReoffer } from './leftovers'

const loose = new Map([
  ['a', 'ground'],
  ['b', 'ground'],
  ['c', 'roof'],
])

test('loose nodes are offered again only beside mates that sat the wave out', () => {
  const reoffer = (levels: string[], offered: string[]) =>
    leftoversToReoffer(
      new Set(levels),
      offered.map((nodeId) => ({ nodeId })),
      loose,
    )
  expect(reoffer([], [])).toEqual([])
  // All of the level was in the wave: the same offer would be refused again.
  expect(reoffer(['ground', 'roof'], ['a', 'b', 'c'])).toEqual([])
  // Mates never come from another level.
  expect(reoffer(['ground'], ['a', 'b'])).toEqual([])
  expect(reoffer(['ground'], ['b'])).toEqual(['a', 'b'])
})
