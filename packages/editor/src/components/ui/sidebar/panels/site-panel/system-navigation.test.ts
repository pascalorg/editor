import { expect, test } from 'bun:test'
import type { SceneEntry } from '@pascal-app/core'
import type { SystemGroup } from '../../../../editor/bim-systems'
import {
  groupPath,
  searchGroups,
  searchMembers,
  summarizeGroup,
  systemPage,
  visitGroup,
} from './system-navigation'

function member(id: string, props: Partial<SceneEntry>): SceneEntry {
  return {
    id: id as SceneEntry['id'],
    name: id,
    search: id.toLowerCase(),
    kind: 'cable-segment',
    visible: true,
    ...props,
  }
}
const entries = [
  member('Circuit 10', { run: 'cable', lengthM: 2 }),
  member('Circuit 3', { run: 'carrier', lengthM: 4 }),
  member('Circuit 2', { run: 'cable' }),
  member('Hidden', { visible: false }),
  member('Floor', { kind: 'level' }),
]
const byId = new Map(entries.map((e) => [e.id, e]))
function group(key: string, parentKey?: string): SystemGroup {
  return { key, parentKey, name: key, category: 'mep', ids: entries.map((e) => e.id), children: [] }
}
test('a viewport-selected occurrence resolves all parent groups without looping on corrupt links', () => {
  const root = group('MEP'),
    trade = group('Elec', 'MEP'),
    circuit = group('C3', 'Elec')
  const byKey = new Map([root, trade, circuit].map((g) => [g.key, g]))
  expect(groupPath(circuit, byKey)).toEqual([root, trade, circuit])
  byKey.set(root.key, group('MEP', 'Elec'))
  expect(groupPath(circuit, byKey).map((g) => g.key)).toEqual(['MEP', 'Elec', 'C3'])
})
test('quantities keep known runs separate from carriers and missing measurements', () => {
  const summary = summarizeGroup(group('Elec'), byId)
  expect(summary.physical).toBe(3)
  expect(summary.runs.get('cable')).toEqual({ metres: 2, known: 1, missing: 1 })
  expect(summary.runs.get('carrier')).toEqual({ metres: 4, known: 1, missing: 0 })
  expect(
    summarizeGroup({ ...group('Records'), ids: ['Hidden', 'Floor'] as SceneEntry['id'][] }, byId)
      .physical,
  ).toBe(0)
})
test('search scopes results to the requested group and sorts numeric tags naturally', () => {
  const ids = group('Elec').ids
  expect(searchMembers(ids, byId, ' CIRCuit ').map((e) => e.id)).toEqual([
    'Circuit 2',
    'Circuit 3',
    'Circuit 10',
  ])
  expect(searchMembers(ids.slice(1), byId, 'circuit 10')).toEqual([])
  expect(searchMembers(ids, byId, '').length).toBe(5)
})

test('system names can be searched across levels and stay scoped to the current branch', () => {
  const root = group('MEP')
  const trade = { ...group('MEP/elec', 'MEP'), name: 'Electrical' }
  const circuit = { ...group('MEP/elec/c3', trade.key), name: 'Circuit 3' }
  const byKey = new Map([root, trade, circuit].map((g) => [g.key, g]))
  expect(searchGroups(byKey, root, 'electrical 3')).toEqual([circuit])
  expect(searchGroups(byKey, circuit, 'electrical')).toEqual([])
})

test('system Back restores the exact search, page and focus mode of each drill-in', () => {
  const root = { ...systemPage(), query: 'Electrical', page: 4 }
  const trade = { ...visitGroup(root, 'mep/electrical', false), page: 3, query: 'panel' }
  const panel = { ...visitGroup(trade, 'mep/electrical/panel', true), page: 2 }
  expect(panel.query).toBe('')
  expect(panel.previous).toEqual(trade)
  expect(panel.previous?.previous).toEqual(root)
  expect(visitGroup(panel, 'mep/electrical', true)).toEqual({ ...trade, focused: true })
  expect(visitGroup(panel, 'mep', true).previous).toEqual(root)
})
