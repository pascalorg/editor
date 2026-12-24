import { expect, test } from 'bun:test'
import { floorSupportCache } from './support-cache'

test('loading frames reuse floor heights but a slab edit, new node or live preview forces a new query', () => {
  const cached = floorSupportCache()
  const node = {},
    rev = {},
    next = {}
  let queries = 0
  const resolve = () => ++queries
  expect(cached(rev, node, resolve)).toBe(1)
  expect(cached(rev, node, resolve)).toBe(1)
  expect(cached(rev, {}, resolve)).toBe(2)
  expect(cached(next, node, resolve)).toBe(3)
  expect(cached(null, node, resolve)).toBe(4)
  expect(cached(null, node, resolve)).toBe(5)
  expect(cached(next, node, resolve)).toBe(6)
})
