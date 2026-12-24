import { expect, test } from 'bun:test'
import type { SceneEntry } from '@pascal-app/core'
import { matchingObjects, noFilters, objectIndex, resultPage } from './object-filter'

function row(name: string, extra: Partial<SceneEntry>): SceneEntry {
  return { id: `item_${name}`, kind: 'item', name, search: name, visible: true, ...extra }
}
const rows = [
  row('building wall', { kind: 'element', ifcClass: 'IfcWall' }),
  row('chair', { kind: 'furniture' }),
  row('service outlet', {
    hostId: 'item_building wall',
    discipline: 'Electrical',
    comment: 'Owner to review',
  }),
  row('blue cable', { run: 'cable', discipline: 'Electrical', system: 'A', lengthM: 2 }),
  row('second cable', { run: 'cable', discipline: 'Electrical', system: 'A', visible: false }),
  row('conduit', { run: 'carrier', discipline: 'Electrical', system: 'A', lengthM: 3 }),
  row('waste', { run: 'pipe', discipline: 'Plumbing', lengthM: 4, issue: 'Unlinked' }),
  row('hidden reference', { visible: false }),
]
test('the index keeps every node, including hidden references and non-native IFC walls', () => {
  const index = objectIndex(rows)
  expect(index.counts).toEqual({
    all: 8,
    mep: 5,
    walls: 1,
    roof: 0,
    furniture: 1,
    mounted: 1,
    review: 3,
  })
  expect(index.hosted.get('item_building wall')).toEqual([rows[2]!])
  expect(matchingObjects(rows, noFilters).visible).toBe(6)
  expect(matchingObjects(rows, { ...noFilters, kind: 'IfcWall' }).list[0]).toBe(rows[0]!)
})
test('system quantities keep carriers separate and never replace missing cable lengths with zero', () => {
  const { list, runs, visible } = matchingObjects(rows, {
    ...noFilters,
    category: 'mep',
    system: 'A',
  })
  expect(list.length).toBe(3)
  expect(visible).toBe(2)
  expect(runs.get('cable')).toEqual({ known: 1, unknown: 1, length: 2 })
  expect(runs.get('carrier')).toEqual({ known: 1, unknown: 0, length: 3 })
  expect(runs.has('pipe')).toBe(false)
})
test('facets narrow each other and distinguish unsupported quantities and unassigned systems', () => {
  const search = (filter: Partial<typeof noFilters>) =>
    matchingObjects(rows, { ...noFilters, ...filter }).list
  expect(
    search({
      category: 'mounted',
      query: ' OUTlet  service ',
      discipline: 'Electrical',
      status: 'comment',
    }),
  ).toEqual([rows[2]!])
  expect(search({ category: 'review', status: 'unknown' })).toEqual([rows[4]!])
  expect(search({ category: 'review', status: 'unassigned', discipline: 'Plumbing' })).toEqual([
    rows[6]!,
  ])
  expect(search({ category: 'review', status: 'issue' })).toEqual([rows[6]!])
})

test('roof search uses group membership including authored flashing and structural members', () => {
  const roofRows = [
    row('ridge', { kind: 'roof' }),
    row('flashing', { kind: 'item' }),
    row('main member', { kind: 'member' }),
    row('yard', { kind: 'item' }),
  ]
  const ids = new Set(roofRows.slice(0, 3).map((e) => e.id))
  const filter = { ...noFilters, category: 'roof' } as const
  expect(objectIndex(roofRows, ids).counts.roof).toBe(3)
  expect(matchingObjects(roofRows, filter, ids).list).toEqual(roofRows.slice(0, 3))
  expect(matchingObjects(roofRows, { ...filter, query: 'flash' }, ids).list).toEqual([roofRows[1]!])
  expect(matchingObjects(roofRows, filter).list).toEqual([roofRows[0]!])
})

test('recorded networks and groups are separate filters for multi-system fixtures and linked parts', () => {
  const service = row('fixture', {
    discipline: 'Plumbing',
    system: 'Hot + Cold',
    systemNames: ['Hot', 'Cold'],
    systemGroup: 'Domestic',
  })
  const accessory = row('cover', { discipline: 'Plumbing', systemGroup: 'Domestic' })
  const entries = [service, accessory]
  expect(objectIndex(entries).systems).toEqual(['Cold', 'Hot'])
  expect(matchingObjects(entries, { ...noFilters, system: 'Cold' }).list).toEqual([service])
  expect(matchingObjects(entries, { ...noFilters, systemGroup: 'Domestic' }).list).toEqual(entries)
  expect(matchingObjects(entries, { ...noFilters, status: 'unassigned' }).list).toEqual([accessory])
})

test('closing details and external deselection leave the current page intact', () => {
  expect(resultPage(32, 5, -1, 132)).toBe(4)
  expect(resultPage(32, 3, -1, 132)).toBe(3)
  expect(resultPage(32, 3, 41, 132)).toBe(1)
  expect(resultPage(32, 3, -1, 0)).toBe(0)
})
