import { describe, expect, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import { type AnyNode, LevelNode, SceneDocument, SlabNode, WallNode } from '@pascal-app/core'
import { createSlabDependencyTracker } from './dependency-tracker'

describe('createSlabDependencyTracker', () => {
  test('ignores an incomplete building transform instead of crashing', () => {
    const slab = SlabNode.parse({
      parentId: 'level',
      elevation: 0,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    const nodes = {
      building: { id: 'building', type: 'building', children: ['level'] },
      level: { id: 'level', type: 'level', parentId: 'building', children: [slab.id] },
      [slab.id]: slab,
    } as never

    expect(() => createSlabDependencyTracker(nodes)).not.toThrow()
  })
})

for (const [field, value] of [
  ['floorStepFinish', 'library:preset-white'],
  ['floorEdgeFinish', 'library:preset-white'],
  ['floorStepOverrides', [{ key: 'door_1', finish: 'library:preset-white' }]],
  ['decking', { direction: 'diagonal' }],
] as const)
  test(`${field} changes invalidate the room plate without changing floor intent`, async () => {
    const { LevelNode, ZoneNode } = await import('@pascal-app/core')
    const zone = ZoneNode.parse({
      id: 'zone_paint',
      name: 'Room',
      parentId: 'level_paint',
      spaceRole: 'room',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    const slab = SlabNode.parse({
      id: 'slab_paint',
      parentId: 'level_paint',
      boundary: 'auto',
      plateRole: 'platform',
      zoneIds: [zone.id],
      polygon: zone.polygon,
      elevation: 0.55,
      thickness: 0.5,
    })
    const level = LevelNode.parse({ id: 'level_paint', children: [zone.id, slab.id] })
    const nodes = Object.fromEntries([zone, slab, level].map((node) => [node.id, node]))
    const update = createSlabDependencyTracker(nodes)
    expect(update({ ...nodes, [zone.id]: { ...zone, [field]: value } })).toEqual([slab.id])
  })

test('unrelated edits skip slab dependencies and a wall edit visits only its storey without serialization', () => {
  const doc = new SceneDocument()
  const nodes: AnyNode[] = []
  for (let i = 0; i < 20; i++) {
    const level = LevelNode.parse({ id: `level_${i}`, level: i })
    const slab = SlabNode.parse({
      id: `slab_${i}`,
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      elevation: 0,
    })
    const wall = WallNode.parse({ id: `wall_${i}`, parentId: level.id, start: [0, 0], end: [4, 0] })
    nodes.push(level, slab, wall)
  }
  doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.createNodes(nodes.map((node) => ({ node }))),
  )
  const initialCuts = spyOn(core, 'wallThroughCuts')
  const update = createSlabDependencyTracker(doc.retainedView().nodes)
  try {
    expect(initialCuts).not.toHaveBeenCalled()
  } finally {
    initialCuts.mockRestore()
  }
  const scans = doc.diagnostics.nodeEnumerations
  const run = (data: Partial<AnyNode>, expected: string[]) => {
    const { commit } = doc.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('wall_0', data),
    )
    const stringify = spyOn(JSON, 'stringify')
    const cuts = spyOn(core, 'wallThroughCuts')
    let dirty: string[], serializations: number
    try {
      dirty = update(doc.retainedView().nodes, commit!.changedIds)
      serializations = stringify.mock.calls.length
      expect(cuts.mock.calls.map(([slab]) => slab.id)).toEqual(expected)
    } finally {
      stringify.mockRestore()
      cuts.mockRestore()
    }
    expect(serializations).toBe(0)
    expect(doc.diagnostics.nodeEnumerations).toBe(scans)
    return dirty
  }
  expect(run({ name: 'West' }, [])).toEqual([])
  expect(run({ thickness: 0.7 }, ['slab_0'])).toEqual(['slab_0'])
})

test('painting a floor asks nothing of the floors beside it, a base plate is asked again', () => {
  const square = (x: number): [number, number][] => [
    [x, 0],
    [x + 4, 0],
    [x + 4, 4],
    [x, 4],
  ]
  const floor = SlabNode.parse({ id: 'slab_floor', parentId: 'level_a', polygon: square(0) })
  const beside = SlabNode.parse({ id: 'slab_beside', parentId: 'level_a', polygon: square(4) })
  const base = SlabNode.parse({
    id: 'slab_base',
    parentId: 'level_a',
    boundary: 'auto',
    plateRole: 'base',
    polygon: square(8),
  })
  const platform = SlabNode.parse({ ...base, id: 'slab_platform', plateRole: 'platform' })
  const level = LevelNode.parse({
    id: 'level_a',
    children: [floor.id, beside.id, base.id, platform.id],
  })
  const nodes = Object.fromEntries(
    [level, floor, beside, base, platform].map((node) => [node.id, node]),
  )
  const outlines = spyOn(core, 'getRenderableSlabPolygon')
  try {
    const update = createSlabDependencyTracker(nodes)
    const slots = { surface: 'library:preset-white' }
    const painted = { ...nodes, [floor.id]: { ...floor, slots } }
    expect(update(painted)).toEqual([])
    expect(outlines).not.toHaveBeenCalled()
    const edged = { ...painted, [base.id]: { ...base, slots: { edge: 'library:preset-white' } } }
    expect(update(edged)).toContain(platform.id)
    const raised = { ...edged, [floor.id]: { ...edged[floor.id]!, elevation: 0.4 } }
    expect(update(raised)).toContain(floor.id)
  } finally {
    outlines.mockRestore()
  }
})
