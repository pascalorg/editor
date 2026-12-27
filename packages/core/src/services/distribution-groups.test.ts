import { expect, test } from 'bun:test'
import type { AnyNode } from '../schema'
import { resolveDistributionGroups } from './distribution-groups'
import type { SceneEntry } from './scene-index'

function pair(kind: string, detail: string, fields = {}, override = {}, host = {}) {
  const rows = [
    { id: 'child', kind: detail, discipline: 'Plumbing', levelId: 'a', ...override },
    { id: 'unit', kind, discipline: 'Plumbing', levelId: 'a', name: 'Unit', ...host },
  ] as unknown as SceneEntry[]
  const nodes = {
    a: { parentId: 'main' },
    b: { parentId: 'annex' },
    unit: {},
    child: fields,
  } as unknown as Record<string, AnyNode>
  resolveDistributionGroups(rows, nodes)
  return rows.map((r) => r.systemGroup)
}
const accessory = { metadata: { bim: { host: 'unit', category: 'equipment-detail' } } }
const insulation = { partOf: { assemblyId: 'unit' }, parentId: 'unit' }

test('a hosted detail identifies its equipment assembly without inventing a circuit', () => {
  const groups = pair('tank', 'discrete-accessory', accessory)
  expect(groups[0]).toContain('Equipment')
  expect(groups[1]).toEqual(groups[0])
  expect(pair('tank', 'discrete-accessory', accessory, { levelId: 'b' })).toEqual([
    undefined,
    undefined,
  ])
  expect(pair('tank', 'discrete-accessory', accessory, { discipline: 'Electrical' })).toEqual([
    undefined,
    undefined,
  ])
  expect(pair('tank', 'discrete-accessory', accessory, { system: 'Specific' })).toEqual([
    'Specific',
    undefined,
  ])
})
test('pipe coverings follow confirmed assembly membership only', () => {
  const run = { system: 'Water' }
  expect(pair('pipe-fitting', 'covering', insulation, {}, run)).toEqual(['Water', 'Water'])
  expect(
    pair('pipe-segment', 'covering', { ...insulation, parentId: 'other' }, {}, run)[0],
  ).toBeUndefined()
  expect(pair('pipe-segment', 'covering', { parentId: 'unit' }, {}, run)[0]).toBeUndefined()
  expect(pair('pipe-segment', 'covering', insulation, { system: 'Own' }, run)[0]).toBe('Own')
})

test('a blank distribution override preserves the source air handler', () => {
  const duct = { discipline: 'HVAC', system: 'supply' }
  const fields = {
    metadata: { bim: { sourceId: 'sys-hvac-ahu-2-supply-trunk/branch' } },
    distribution: { system: '  ' },
  }
  expect(pair('tank', 'duct-segment', fields, duct)[0]).toBe('AHU 2')
  expect(
    pair('tank', 'duct-segment', { ...fields, distribution: { system: 'supply' } }, duct)[0],
  ).toBe('Supply')
})
