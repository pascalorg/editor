import { expect, test } from 'bun:test'
import { shallow } from 'zustand/shallow'
import { itemSceneMaterialIds, pickSceneMaterials } from './scene-material-scope'

const paints = { mat_a: {}, mat_b: {}, mat_c: {} }
const slot = (slotId: string | null, curatedRef?: string) => ({ slotId, curatedRef })

test('an item reads the scene materials its slots resolve: the override, else the curated ref', () => {
  const sources = [
    slot('seat', 'scene:mat_a'),
    slot('legs', 'preset-oak'),
    slot('trim'),
    slot('back', 'scene:mat_c'),
    slot('seat', 'scene:mat_a'),
  ]
  // Nothing overridden: the curated refs stand.
  expect(itemSceneMaterialIds(undefined, sources, paints)).toEqual(['mat_a', 'mat_c'])
  // An override on a slot the model has is read; one on a slot it lacks is not.
  expect(
    itemSceneMaterialIds({ legs: 'scene:mat_b', arms: 'scene:mat_a' }, [slot('legs')], paints),
  ).toEqual(['mat_b'])
  expect(itemSceneMaterialIds(undefined, [], paints)).toEqual([])
})

test('an override that resolves masks the curated ref of its slot, and of no other', () => {
  const sources = [slot('seat', 'scene:mat_a'), slot('back', 'scene:mat_c')]
  for (const override of ['#cccccc', 'scene:mat_b', 'library:preset-glass']) {
    const ids = itemSceneMaterialIds({ seat: override }, sources, paints)
    expect(ids).not.toContain('mat_a')
    expect(ids).toContain('mat_c')
  }
  expect(itemSceneMaterialIds({ seat: 'scene:mat_b' }, sources, paints)).toEqual(['mat_b', 'mat_c'])
})

test('an override that does not resolve leaves the curated ref in force', () => {
  const sources = [slot('seat', 'scene:mat_a')]
  // A scene material not made yet, a library id nothing registers, a ref of no known form.
  expect(itemSceneMaterialIds({ seat: 'scene:mat_late' }, sources, paints)).toEqual([
    'mat_a',
    'mat_late',
  ])
  expect(itemSceneMaterialIds({ seat: 'library:no-such-material' }, sources, paints)).toEqual([
    'mat_a',
  ])
  expect(itemSceneMaterialIds({ seat: 'oak' }, sources, paints)).toEqual(['mat_a'])
  // Once the override's material exists it takes the slot.
  expect(
    itemSceneMaterialIds({ seat: 'scene:mat_late' }, sources, { ...paints, mat_late: {} }),
  ).toEqual(['mat_late'])
})

test('a material outside any slot keeps its authored look and reads no scene material', () => {
  expect(itemSceneMaterialIds(undefined, [slot(null, 'scene:mat_a')], paints)).toEqual([])
})

test('an edit to another scene material leaves the selection shallow-equal', () => {
  const before = { mat_a: { color: '#aa0000' }, mat_b: { color: '#0000aa' } }
  const editedA = { ...before, mat_a: { color: '#00aa00' } }
  const editedB = { ...before, mat_b: { color: '#00aaaa' } }
  const onB = itemSceneMaterialIds({ seat: 'scene:mat_b' }, [slot('seat')], before)
  expect(shallow(pickSceneMaterials(before, onB), pickSceneMaterials(editedA, onB))).toBe(true)
  expect(shallow(pickSceneMaterials(before, onB), pickSceneMaterials(editedB, onB))).toBe(false)

  const unpainted = itemSceneMaterialIds(
    { seat: 'library:preset-glass' },
    [slot('seat', 'preset-glass')],
    before,
  )
  expect(pickSceneMaterials(editedA, unpainted)).toEqual({})
  expect(
    shallow(pickSceneMaterials(before, unpainted), pickSceneMaterials(editedB, unpainted)),
  ).toBe(true)

  // A masked curated ref: the edit of the material it names changes nothing this item reads.
  const masked = itemSceneMaterialIds({ seat: '#336699' }, [slot('seat', 'scene:mat_a')], before)
  expect(shallow(pickSceneMaterials(before, masked), pickSceneMaterials(editedA, masked))).toBe(
    true,
  )
})

test('a dangling scene ref selects nothing until its material exists', () => {
  const ids = itemSceneMaterialIds({ seat: 'scene:mat_late' }, [slot('seat')], {})
  expect(pickSceneMaterials({}, ids)).toEqual({})
  const late = { mat_late: { color: '#123456' } }
  expect(shallow(pickSceneMaterials({}, ids), pickSceneMaterials(late, ids))).toBe(false)
})
