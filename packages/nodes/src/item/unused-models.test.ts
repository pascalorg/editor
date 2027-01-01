import { expect, test } from 'bun:test'
import { UnusedModels } from './unused-models'

test('unused buffers evict in least recently used order and live buffers survive', () => {
  const cache = new UnusedModels(9),
    evicted: string[] = []
  const put = (url: string) => cache.hold(url, 4, () => evicted.push(url))
  put('live')
  cache.take('live')
  put('a')
  put('b')
  cache.take('a')
  put('a')
  put('c')
  expect(evicted).toEqual(['b'])
  cache.hold('oversize', 10, () => evicted.push('oversize'))
  expect(evicted).toEqual(['b', 'a', 'c', 'oversize'])
})
