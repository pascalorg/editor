import { expect, test } from 'bun:test'
import { LawnNode } from '@pascal-app/core'
import { translateDrawing } from './drawing-translation'

test('moving a drawn area carries its Site-space brush strokes with the outline', () => {
  const lawn = LawnNode.parse({
    id: 'lawn_moved',
    outline: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
    strokes: [{ radiusM: 0.5, effect: 'bare', strength: 1, points: [[1, 1]] }],
  })
  const patch = translateDrawing(lawn, 1, 2) as Partial<LawnNode>
  expect(patch.outline?.[0]).toEqual([1, 2])
  expect(patch.strokes).toEqual([{ radiusM: 0.5, effect: 'bare', strength: 1, points: [[2, 3]] }])
})
