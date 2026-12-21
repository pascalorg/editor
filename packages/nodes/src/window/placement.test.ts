import { expect, test } from 'bun:test'
import { WindowNode } from '@pascal-app/core'
import { windowDefinition } from './definition'

test('the family type choices restore the sill and opening direction across every type', () => {
  const choices = windowDefinition.placement!.choices!
  let draft = WindowNode.parse(windowDefinition.defaults())
  expect(draft.frameThickness).toBe(0.02)
  expect(draft.casingFaceA).toBe(true)
  expect(draft.casingFaceB).toBe(true)
  const seen: Record<string, boolean> = {}
  for (const patch of [...choices[0]!.patches, ...choices[0]!.patches]) {
    draft = WindowNode.parse({ ...draft, ...patch })
    seen[draft.windowType] = draft.sill
    if (draft.windowType === 'casement' || draft.windowType === 'awning')
      expect(draft.openingDirection).toBe('outward')
    else expect(draft.openingDirection).toBeUndefined()
  }
  expect(seen).toEqual({
    fixed: true,
    sliding: true,
    casement: true,
    awning: true,
    'tilt-turn': true,
    'single-hung': true,
    'double-hung': true,
    bay: false,
    bow: false,
    louvered: true,
  })
  expect(choices[1]!.when).toEqual({ windowType: 'fixed' })
  expect(choices[1]!.patches.some((p) => (p.columnRatios?.length ?? 0) > 1)).toBe(true)
})
