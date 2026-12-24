import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, ClassElementNode, LevelNode } from '@pascal-app/core'
import { buildBuildingSystems } from './building-systems'

const a = LevelNode.parse({ id: 'level_a', parentId: 'building_main' })
const b = LevelNode.parse({ id: 'level_b', parentId: 'building_annex' })
const make = (name: string, fields: object = {}) =>
  ClassElementNode.parse({
    type: 'cable-segment',
    id: `cable-segment_${name}`,
    parentId: a.id,
    containedIn: a.id,
    metadata: { bim: { circuit: 'M1' } },
    ...fields,
  })
const organize = (...nodes: AnyNode[]) =>
  buildBuildingSystems(Object.fromEntries([a, b, ...nodes].map((n) => [n.id, n])))
test('an occurrence edit supersedes the source circuit and does not move its HVAC load into the electrical network', () => {
  const unit = ClassElementNode.parse({
    type: 'fan',
    id: 'fan_test',
    parentId: a.id,
    containedIn: a.id,
  })
  const branch = make('branch', {
    distribution: { system: 'New feeder' },
    metadata: { bim: { circuit: 'M1', serves: unit.id } },
  })
  const index = organize(unit, branch)
  expect(index.membership.get(branch.id)?.name).toBe('New feeder')
  expect(index.membership.get(unit.id)?.bucket).toBe(true)
  expect(index.membership.get(unit.id)?.discipline).toBe('HVAC')
})
test('distinct circuits that have the same formatted label or span separate buildings retain separate identities', () => {
  const index = organize(
    make('one'),
    make('two', { parentId: b.id, containedIn: b.id }),
    make('three', { distribution: { system: 'air-supply' } }),
    make('four', { distribution: { system: 'air_supply' } }),
  )
  expect(
    [...index.byKey.values()].filter((g) => g.category === 'mep' && !g.children.length),
  ).toHaveLength(4)
})
test('an unambiguous served outlet belongs to its network and a shared outlet remains unassigned', () => {
  const outlet = ClassElementNode.parse({
    type: 'outlet',
    id: 'outlet_test',
    parentId: a.id,
    containedIn: a.id,
  })
  const wire = (id: string) => make(id, { metadata: { bim: { circuit: id, serves: outlet.id } } })
  expect(organize(outlet, wire('L1')).membership.get(outlet.id)?.ids).toHaveLength(2)
  expect(organize(outlet, wire('L1'), wire('L2')).membership.get(outlet.id)?.bucket).toBe(true)
})

test('network hosts inherit one same-trade assignment and keep their node identity', () => {
  const outlet = ClassElementNode.parse({
    type: 'outlet',
    id: 'outlet_test',
    parentId: a.id,
    containedIn: a.id,
  })
  const panel = ClassElementNode.parse({
    type: 'electric-distribution-board',
    id: 'electric-distribution-board_test',
    parentId: a.id,
    containedIn: a.id,
  })
  const building = BuildingNode.parse({
    id: 'building_main',
    metadata: {
      bim: {
        networks: [
          {
            id: 'lighting',
            system: 'electrical',
            nodes: [{ hostNodeId: outlet.id }, { hostNodeId: panel.id }],
          },
          { id: 'heating', system: 'hvac', nodes: [{ hostNodeId: outlet.id }] },
          { id: 'power', system: 'electrical', nodes: [{ hostNodeId: panel.id }] },
        ],
      },
    },
  })
  const wire = make('run', { metadata: { bim: { network: 'lighting', from: 'n001', to: 'n002' } } })
  const index = organize(building, outlet, panel, wire)
  expect(index.membership.get(outlet.id)).toBe(index.membership.get(wire.id)!)
  expect(index.membership.get(panel.id)?.bucket).toBe(true)
  expect(index.byId.get(wire.id)?.search).toContain('n002')
})

test('AHU source assemblies separate identical supply roles while a named override stays authoritative', () => {
  const branch = (id: string, ahu: string) =>
    ClassElementNode.parse({
      type: 'flow-segment',
      id: `flow-segment_${id}`,
      parentId: a.id,
      containedIn: a.id,
      metadata: {
        bim: {
          category: 'duct',
          sourceId: `sys-hvac-ahu-${ahu}-supply-flex/${id}`,
          serves: `air-terminal_${id}`,
        },
      },
    })
  const one = branch('one', '01'),
    two = branch('two', '02')
  const terminal = ClassElementNode.parse({
    type: 'air-terminal',
    id: 'air-terminal_one',
    parentId: a.id,
    containedIn: a.id,
  })
  const boot = ClassElementNode.parse({
    type: 'air-terminal-box',
    id: 'air-terminal-box_one',
    parentId: a.id,
    containedIn: a.id,
    metadata: { bim: { sourceId: 'sys-hvac-ahu-01-boots/one', serves: terminal.id } },
  })
  const index = organize(one, two, terminal, boot)
  expect(index.membership.get(one.id)?.name).toBe('AHU 01')
  expect(index.membership.get(one.id)?.ids).toEqual([one.id, terminal.id, boot.id])
  expect(index.membership.get(two.id)?.name).toBe('AHU 02')
  one.distribution = { system: 'East' }
  const next = organize(one, two, terminal, boot)
  expect(next.membership.get(one.id)?.name).toBe('East')
  expect(next.membership.get(terminal.id)?.bucket).toBe(true)
})

test('IFC conduit selection follows reciprocal close port references, ignoring one-way and stale links', () => {
  const part = (id: string, port: number, target: string, to: number, gapM: number) =>
    ClassElementNode.parse({
      type: 'cable-carrier-segment',
      id: `cable-carrier-segment_${id}`,
      parentId: a.id,
      containedIn: a.id,
      metadata: {
        bim: {
          basis: 'IFC4',
          ports: [
            {
              id: port,
              connections: [{ nodeId: `cable-carrier-segment_${target}`, port: to, gapM }],
            },
          ],
        },
      },
    })
  const left = part('left', 1, 'right', 2, 0)
  const right = part('right', 2, 'left', 1, 0)
  expect(organize(left, right).membership.get(left.id)?.ids).toHaveLength(2)
  expect(organize(right, left).byId.get(right.id)?.groupBasis).toBe('IFC ports')
  expect(organize(left, part('right', 2, 'left', 3, 0)).membership.get(left.id)?.bucket).toBe(true)
  expect(organize(left, part('right', 2, 'left', 1, 0.02)).membership.get(left.id)?.bucket).toBe(
    true,
  )
})

test('site work from an authored assembly stays with the parcel when sections open', () => {
  const nodes = [
    {
      type: 'item',
      id: 'item_sign',
      visible: true,
      name: 'Sign · Assembly landscape',
      asset: { category: 'sign' },
    },
    { type: 'slab', id: 'slab_drive', visible: true, name: 'Driveway 01 A' },
    { type: 'slab', id: 'slab_floor', visible: true, name: 'Floor plate' },
  ] as unknown as AnyNode[]
  const index = organize(...nodes)
  expect(nodes.map((n) => index.layerById.get(n.id))).toEqual(['Landscape', 'Landscape', 'Floors'])
})
