import { expect, test } from 'bun:test'
import { ClassElementNode, ElementNode, PipeSegmentNode, WallNode } from '../schema'
import { buildSceneIndex } from '../services/scene-index'
import { honestNodePatch } from './node-patch'
import { queryBim, queryEntries } from './query-bim'

const base = { parentId: null, containedIn: null }
const cable = ClassElementNode.parse({
  ...base,
  type: 'cable-segment',
  id: 'cable-segment_wire',
  distribution: { specification: 'NM-B', system: 'C1' },
  params: { height: 20 },
  shapeSource: { kind: 'recipe', recipeId: 'pascal:extruded-profile', version: 1 },
  placements: {
    generator: { kind: 'explicit' },
    rows: [2, 3, 99].map((height, i) => ({
      placementId: String(i),
      pose: [0, 0, 0, 0, 0, 0],
      paramOverrides: { height },
      suppressed: i === 2,
    })),
  },
})
const pipe = PipeSegmentNode.parse({
  path: [
    [0, 0, 0],
    [3, 4, 0],
    [3, 4, 2],
  ],
  pipeMaterial: 'abs',
  metadata: { bim: { lengthM: 27 } },
})
const carrier = ClassElementNode.parse({
  ...base,
  type: 'cable-carrier-segment',
  id: 'cable-carrier-segment_x',
})
const nodes = Object.fromEntries([pipe, carrier, cable].map((n) => [n.id, n]))
test('quantities include all legs once, exclude suppressed copies, separate conduit, and precede pagination', () => {
  const t = queryEntries(buildSceneIndex(nodes), { limit: 0 })
  expect(t.results).toHaveLength(0)
  expect(t.totals).toMatchObject([
    { run: 'pipe', lengthM: 7 },
    { run: 'carrier', lengthM: null, missingLength: 1 },
    { run: 'cable', lengthM: 5 },
  ])
  expect(
    queryEntries(buildSceneIndex(nodes), { system: 'c1', run: 'cable' }).results[0],
  ).toMatchObject({ id: cable.id, specification: 'NM-B' })
})
test('IFC authored extrusion takes precedence over the chord, with unknown length for branched ports alone', () => {
  const bim = { basis: 'IFC4', ports: [{ point: [0, 0, 0] }, { point: [0, 3, 4] }] }
  const n = ElementNode.parse({ ...base, bimClass: 'pipe-segment', metadata: { bim } })
  const read = () => buildSceneIndex({ [n.id]: n })[0]
  expect(read()?.lengthM).toBe(5)
  n.metadata.bim = { ...bim, ports: [...bim.ports, ...bim.ports] }
  expect(read()?.lengthM).toBeUndefined()
  n.metadata.bim = { ...bim, extrusionM: 9 }
  expect(read()).toMatchObject({ lengthM: 9, ifcClass: 'IfcPipeSegment' })
})
test('typed agent comment merges without erasing the system, class or evidence', () => {
  const patch = honestNodePatch(cable, { distribution: { comment: 'Check capacity' } })
  const next = ClassElementNode.parse({ ...cable, ...patch })
  expect(next.distribution).toEqual({ ...cable.distribution, comment: 'Check capacity' })
  expect(
    WallNode.safeParse({ start: [0, 0], end: [1, 0], distribution: { comment: 'x'.repeat(1501) } })
      .success,
  ).toBe(false)
  expect(() => queryBim(nodes, { ids: ['missing'] }, {})).toThrow()
})

test('cleanout caps retain their fitting identity and never add pipe length', () => {
  const cap = ClassElementNode.parse({
    ...base,
    type: 'flow-segment',
    id: 'flow-segment_cap',
    distribution: { run: 'pipe' },
    metadata: { bim: { role: 'cleanout-cap', category: 'pipe', group: 'Plumbing' } },
  })
  const entries = buildSceneIndex({ [cap.id]: cap })
  expect(entries[0]?.ifcClass).toBe('IfcPipeFitting')
  expect(queryEntries(entries, {}).totals).toHaveLength(0)
})

test('an imported bent duct measures the source path and retains verification status', () => {
  const duct = ClassElementNode.parse({
    ...base,
    type: 'flow-segment',
    id: 'flow-segment_duct',
    metadata: {
      bim: {
        category: 'duct',
        fieldVerified: false,
        centerline: [
          [0, 0, 0],
          [0.1027, 0, 0],
          [0.1027, 1.577, 0],
        ],
      },
    },
  })
  const entries = buildSceneIndex({ [duct.id]: duct })
  expect(queryEntries(entries, {}).results[0]).toMatchObject({
    lengthM: 1.6797,
    fieldVerified: false,
    lengthBasis: 'Source centerline',
  })
})

test('selecting a linked system includes device and junction box but only counts the live wire once', () => {
  const outlet = ClassElementNode.parse({ ...base, type: 'outlet', id: 'outlet_a' })
  const box = ClassElementNode.parse({
    ...base,
    type: 'junction-box',
    id: 'junction-box_a',
    metadata: { bim: { sourceId: 'sys-electrical-boxes/top', serves: outlet.id } },
  })
  const wire = ClassElementNode.parse({
    ...cable,
    distribution: undefined,
    metadata: { bim: { serves: outlet.id, circuit: 'L1' } },
  })
  const input = Object.fromEntries([outlet, box, wire].map((n) => [n.id, n]))
  const read = () => buildSceneIndex(input)
  const g = queryEntries(read(), { systemGroup: 'Circuit L1' })
  expect(g.count).toBe(3)
  expect(g.results.filter((row) => row.groupBasis === 'Served device')).toHaveLength(2)
  expect(g.totals).toMatchObject([{ count: 1, lengthM: 5 }])
  expect(queryEntries(read(), { system: 'L1' }).count).toBe(1)
  wire.distribution = { system: 'L2' }
  expect(queryEntries(read(), { systemGroup: 'Circuit L1' }).count).toBe(0)
  expect(queryEntries(read(), { search: 'circuit L2' }).count).toBe(3)
  expect(wire.metadata.bim).toMatchObject({ circuit: 'L1' })
})

test('IFC multi-system fittings match individual recorded systems once until reassigned', () => {
  const fitting = ElementNode.parse({
    ...base,
    bimClass: 'duct-fitting',
    id: 'element_a',
    metadata: { bim: { systems: ['Air 7', 'Air 8', 'Air 7'] } },
  })
  const read = () => buildSceneIndex({ [fitting.id]: fitting })
  expect(queryEntries(read(), { system: 'Air 7' }).count).toBe(1)
  expect(queryEntries(read(), { system: 'Air 8' }).count).toBe(1)
  expect(queryEntries(read(), { system: 'Air' }).count).toBe(0)
  fitting.distribution = { system: 'Air 9' }
  expect(queryEntries(read(), { system: 'Air 7' }).count).toBe(0)
  expect(queryEntries(read(), { system: 'Air 9' }).count).toBe(1)
})

test('a generated placement table uses current rows and does not revive a suppressed source extrusion', () => {
  const line = ClassElementNode.parse({
    ...cable,
    metadata: { bim: { basis: 'IFC4', extrusionM: 999 } },
    placements: {
      ...cable.placements,
      generator: {
        kind: 'linear',
        count: 3,
        axis: [1, 0, 0],
        pitch: 1,
        align: 'start',
        namePattern: 'Run',
      },
    },
  })
  const read = () => buildSceneIndex({ [line.id]: line })[0]!
  expect(read().lengthM).toBe(5)
  line.placements!.rows[0]!.paramOverrides = { height: 6 }
  expect(read().lengthM).toBe(9)
  for (const row of line.placements!.rows) row.suppressed = true
  expect(read().lengthM).toBeUndefined()
})

test('hidden non-quantity reference geometry remains searchable but never doubles the trade inventory', () => {
  const ref = ClassElementNode.parse({
    ...base,
    type: 'outlet',
    id: 'outlet_old',
    visible: false,
    metadata: { bim: { group: 'Electrical', quantityOwner: false } },
  })
  const entries = buildSceneIndex({ [ref.id]: ref, [cable.id]: cable })
  expect(queryEntries(entries, { discipline: 'Electrical' }).count).toBe(1)
  expect(queryEntries(entries, { search: 'outlet_old' }).count).toBe(1)
})
