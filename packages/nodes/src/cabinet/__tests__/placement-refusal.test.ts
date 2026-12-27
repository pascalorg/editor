import { expect, test } from 'bun:test'
import { cabinetPlacementRefusal } from '../placement'

test('each refused cabinet placement names its own cause', () => {
  expect(cabinetPlacementRefusal({})).toBeNull()
  expect(cabinetPlacementRefusal({ full: { runId: 'cabinet_a' } })).toBe('No space in this run')
  expect(
    cabinetPlacementRefusal({
      refusal: 'floor',
      join: { run: { name: 'Kitchen run' }, end: { side: 'left' } },
    }),
  ).toBe('Blocked beside Kitchen run · left side')
  expect(cabinetPlacementRefusal({ refusal: 'corner' })).toBe(
    'This corner does not fit here. Shorten the run or turn the other way.',
  )
  expect(cabinetPlacementRefusal({ refusal: 'opening' })).toBe(
    'Placement blocked: overlaps a wall opening',
  )
  expect(cabinetPlacementRefusal({ refusal: 'floor' })).toBe('Placement blocked: overlaps an item')
})

test('every cabinet refusal goes through the translator', () => {
  const i18n = { _: (descriptor: { id: string }) => `[${descriptor.id}]` } as never
  const refusals = [
    { full: { runId: 'cabinet_a' } },
    { refusal: 'floor' as const, join: { run: { name: 'Run' }, end: { side: 'right' as const } } },
    { refusal: 'corner' as const },
    { refusal: 'opening' as const },
    { refusal: 'floor' as const },
  ].map((placement) => cabinetPlacementRefusal(placement, i18n))
  expect(refusals).toEqual([
    '[node.cabinet.placement.noSpace]',
    '[node.cabinet.placement.blockedBesideRight]',
    '[node.cabinet.placement.corner]',
    '[node.cabinet.placement.opening]',
    '[node.cabinet.placement.overlap]',
  ])
})
