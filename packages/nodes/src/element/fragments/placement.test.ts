import { expect, test } from 'bun:test'
import { buildColosseumArc } from './index'

test('existing plate references preserve authored corbel elevations', () => {
  const { doc, corbels } = buildColosseumArc()
  expect(corbels.map(({ id }) => (doc.get(id) as (typeof corbels)[number]).position[1])).toEqual(
    Array(8).fill(5),
  )
})
