import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { fixture, registerFixtureNodes, splitFloor } from './fixtures'
import {
  buildLevelRows,
  filterLevelRows,
  levelEligibleIds,
  similarIds,
  wallWindowIds,
} from './query'

let restore: () => void
beforeAll(() => {
  restore = registerFixtureNodes()
})
afterAll(() => restore())

describe('opening search and selection', () => {
  test('one wall and any of its windows identify the same nine ungrouped rows', () => {
    const { ids, rear, rows, door, nodes, level } = fixture()
    const list = rows()
    const eligible = levelEligibleIds(nodes, level.id, 'building', [])
    for (const source of [rear.id, ...ids])
      expect(wallWindowIds(nodes, eligible, source)).toEqual(ids)
    expect(wallWindowIds(nodes, eligible, door.id)).toBeNull()
    expect(filterLevelRows(list, 'rear windows').map((row) => row.schedule?.id)).toEqual(ids)
  })

  test('explicit, generated and duplicate marks resolve without mutating scenes or renumbering after filtering', () => {
    const { windows, rows, extra, level, nodes, door } = fixture()
    windows[0]!.mark = undefined
    windows[1]!.mark = 'W-201'
    windows[2]!.mark = 'w-201'
    const before = structuredClone(nodes)
    const list = rows()
    expect(filterLevelRows(list, 'w-101').map((row) => row.id)).toEqual(['window_1'])
    expect(filterLevelRows(list, 'D101').map((row) => row.id)).toEqual([door.id])
    expect(
      filterLevelRows(list, 'w201')
        .map((row) => row.id)
        .sort(),
    ).toEqual(['window_2', 'window_3'])
    const restricted = rows(new Set([extra.id]))
    expect(restricted.map((row) => row.mark)).toEqual(['W102'])
    expect(
      buildLevelRows(nodes, level.id, new Set([extra.id]), 'imperial')[0]?.schedule?.widthText,
    ).toBe('3\'-11 1/4"')
    expect(nodes).toEqual(before)
  })

  test('active scope excludes hidden descendants, session groups and proxies', () => {
    const { windows, rows, rear, other, ids, nodes, level } = fixture()
    windows[0]!.visible = false
    windows[1]!.metadata = { nodeSelectionProxyId: rear.id }
    other.visible = false
    const groups = [{ id: 'group', memberIds: ids.slice(2, 4), label: 'Pair' }]
    const list = rows(levelEligibleIds(nodes, level.id, 'building', groups))
    expect(filterLevelRows(list, 'windows').map((row) => row.id)).toEqual(ids.slice(4))
    expect(levelEligibleIds(nodes, level.id, 'site', groups).size).toBe(0)
    expect(levelEligibleIds(nodes, null, 'building', groups).size).toBe(0)
    level.visible = false
    expect(rows()).toEqual([])
  })

  test('deletion cannot retarget a query to the next row, and no matches stays empty', () => {
    const { ids, rows, nodes, rear, level } = fixture()
    const select = (id: string) =>
      wallWindowIds(nodes, levelEligibleIds(nodes, level.id, 'building', []), id)
    const [source] = filterLevelRows(rows(), 'W1')
    delete nodes[source!.id]
    expect(select(source!.id)).toBeNull()
    expect(select(rear.id)).toEqual(ids.slice(1))
    for (const id of ids) delete nodes[id]
    expect(select(rear.id)).toEqual([])
    expect(filterLevelRows(rows(), 'W1')).toEqual([])
  })

  test('ambiguous owners, orphaned hosts and corner assemblies never broaden a selection', () => {
    const { windows, rear, other, nodes, level } = fixture()
    const select = (id: string) =>
      wallWindowIds(nodes, levelEligibleIds(nodes, level.id, 'building', []), id)
    const window = windows[0]!
    window.wallId = undefined
    expect(select(window.id)).toHaveLength(9)
    window.wallId = 'wall_missing'
    expect(select(window.id)).toBeNull()
    window.wallId = rear.id
    window.corner = { partnerId: 'window_other', end: 'end', post: 'none' }
    expect(select(rear.id)).toBeNull()
    window.corner = undefined
    other.children.push(window.id)
    expect(select(window.id)).toBeNull()
    expect(select(rear.id)).toBeNull()
    expect(select(other.id)).toBeNull()
  })

  test('search uses known sides and raw dimensions, similarity ignores rounded look-alikes', () => {
    const { rows, ids, rear, room, door, extra, nodes, windows, level } = fixture()
    const list = rows()
    const select = (id: string) =>
      wallWindowIds(nodes, levelEligibleIds(nodes, level.id, 'building', []), id)
    const search = (text: string) => filterLevelRows(list, text).map((row) => row.id)
    expect(search('200 mm walls')).toEqual([rear.id])
    expect(search('exterior doors')).toEqual([door.id])
    expect(search('rooms kitchen')).toEqual([room.id])
    expect(search('a12')).toEqual([room.id])
    expect(search('window_other')).toEqual([extra.id])
    expect(search('1200mm windows')).toEqual(ids)
    expect(similarIds(list, ids[0]!)).toEqual(ids)
    windows[1]!.windowType = 'casement'
    expect(similarIds(rows(), ids[0]!)).toEqual(ids.filter((id) => id !== ids[1]))
    rear.frontSide = 'unknown'
    expect(filterLevelRows(rows(), 'exterior doors')).toEqual([])
    delete nodes[rear.id]
    expect(select(ids[0]!)).toBeNull()
  })
})

test('eligibility cannot conceal conflicting host relationships', () => {
  const { nodes, windows, rear, level } = fixture()
  const select = () =>
    wallWindowIds(nodes, levelEligibleIds(nodes, level.id, 'building', []), rear.id)
  const first = windows[0]!
  first.visible = false
  expect(select()).toHaveLength(8)
  first.corner = { partnerId: 'window_other', end: 'end', post: 'none' }
  expect(select()).toBeNull()
  first.corner = undefined
  first.parentId = 'wall_other'
  expect(select()).toBeNull()
  level.parentId = 'building_missing'
  expect(levelEligibleIds(nodes, level.id, 'building', []).size).toBe(0)
})

test('search includes the signed sill and head measured from the wall support', () => {
  const { nodes, window } = splitFloor('slab_house', 2)
  const rows = buildLevelRows(nodes, 'level_sill', new Set([window.id]), 'metric')
  for (const term of ['-600 mm', '−60cm', '400mm', '0.4m']) {
    expect(filterLevelRows(rows, term).map((row) => row.id)).toEqual([window.id])
  }
  expect(filterLevelRows(rows, '600mm')).toEqual([])
})
