import { expect, test } from 'bun:test'
import { Distribution } from '../schema/base'
import { WallNode } from '../schema/nodes/wall'
import { indexEntry } from './scene-index'

test('distribution preserves stored evidence while the index normalizes display and search', () => {
  const data = { system: '  Supply ', material: ' Steel ', specification: ' ', comment: ' Riser ' }
  expect(Distribution.parse(data)).toEqual(data)
  expect(Distribution.safeParse({ system: 'x'.repeat(129) }).success).toBe(false)
  expect(Distribution.safeParse({ comment: 'x'.repeat(1501) }).success).toBe(false)
  const n = WallNode.parse({ start: [0, 0], end: [1, 0], distribution: data })
  const e = indexEntry(n, { [n.id]: n })
  expect([e.system, e.material, e.specification, e.comment]).toEqual([
    'Supply',
    'Steel',
    undefined,
    'Riser',
  ])
})
