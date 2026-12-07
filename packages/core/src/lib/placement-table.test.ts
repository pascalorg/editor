import { expect, spyOn, test } from 'bun:test'
import { nodeFields, own, updateFields } from '../document/values'
import type { ElementLike } from '../schema/nodes/element'
import { ElementNode, type PlacementTable } from '../schema/nodes/element'
import {
  placementIndex,
  placementRowEdit,
  preparePlacementTable,
  replacePlacementRow,
  validatePlacementTable,
} from './placement-table'

const table = (count = 3): PlacementTable => ({
  generator: { kind: 'explicit' },
  rows: Array.from({ length: count }, (_, i) => ({
    placementId: `row_${i}`,
    pose: [0, 0, 0, 0, 0, 0],
  })),
})

test('mutable tables, row arrays and row identities cannot poison placement caches', () => {
  const mutable = table()
  const shallow = Object.freeze(mutable)
  validatePlacementTable(shallow)
  expect(placementIndex(shallow, 'row_0')).toBe(0)
  shallow.rows.reverse()
  expect(placementIndex(shallow, 'row_0')).toBe(2)
  shallow.rows[0]!.placementId = 'row_0'
  expect(() => validatePlacementTable(shallow)).toThrow('Duplicate')

  const frozenArray = table()
  Object.freeze(frozenArray.rows)
  Object.freeze(frozenArray)
  expect(placementIndex(frozenArray, 'row_0')).toBe(0)
  frozenArray.rows[0]!.placementId = 'changed'
  expect(placementIndex(frozenArray, 'changed')).toBe(0)
  expect(placementIndex(frozenArray, 'row_0')).toBe(-1)

  const before = own(table())
  validatePlacementTable(before)
  const next = replacePlacementRow(before, 0, { ...before.rows[0]!, name: 'First' })
  expect(placementRowEdit(before, next)).toBeUndefined()
  next.rows[1] = { ...next.rows[1]!, name: 'Sibling' }
  next.rows.reverse()
  expect(placementIndex(next, 'row_0')).toBe(2)
  const node = ElementNode.parse({
    bimClass: 'column',
    containedIn: 'level_test',
    parentId: 'level_test',
    placements: before,
  })
  expect(Object.keys(nodeFields(node, { ...node, placements: next }).data)).toContain(
    'placements.rows.1',
  )
})

test('frozen tables reuse validation and address indexes, including a replacement row', () => {
  let reads = 0
  const source = table(100)
  const rows = new Proxy(source.rows, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  for (const row of rows) Object.freeze(row)
  Object.freeze(rows)
  const frozen = Object.freeze({ ...source, rows })
  expect([...preparePlacementTable(frozen)]).toHaveLength(100)
  reads = 0
  for (let i = 0; i < 100; i++) expect(placementIndex(frozen, `row_${i}`)).toBe(i)
  expect([...preparePlacementTable(frozen)]).toHaveLength(0)
  expect(reads).toBe(0)
  const next = replacePlacementRow(
    frozen,
    10,
    Object.freeze({ ...frozen.rows[10]!, name: 'Updated' }),
  )
  expect(placementRowEdit(frozen, next)).toBe(10)
  expect([...preparePlacementTable(next)]).toHaveLength(0)
  expect(placementIndex(next, 'row_99')).toBe(99)
})

test('many row writes copy the array once and append in numeric order past row 9', () => {
  const node = own(
    ElementNode.parse({
      bimClass: 'column',
      containedIn: 'level_test',
      parentId: 'level_test',
      placements: table(2),
    }),
  )
  const rows = table(12).rows
  const fields = Object.fromEntries(
    rows
      .slice(2)
      .map((row, i) => [`placements.rows.${i + 2}`, row])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  )
  let copies = 0
  const slice = Array.prototype.slice
  const spy = spyOn(Array.prototype, 'slice').mockImplementation(function (
    this: unknown[],
    ...args: [number?, number?]
  ) {
    if ((this[0] as { placementId?: string } | undefined)?.placementId === 'row_0') copies++
    return slice.apply(this, args)
  })
  try {
    const next = updateFields(node, { ...fields, 'placements.rows.length': 12 }, []) as ElementLike
    expect(next.placements!.rows).toEqual(rows)
    expect(copies).toBe(1)
  } finally {
    spy.mockRestore()
  }
})
