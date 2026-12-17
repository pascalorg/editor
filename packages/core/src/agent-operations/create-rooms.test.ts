import { expect, mock, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { kitchen, living, splitRoomBatch } from '../../../../fixtures/split-room'
import { AGENT_TOOL_CONTRACTS } from '../agent-tools'
import * as structureReconcile from '../lib/structure-reconcile'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { type AnyNode, type AnyNodeId, BuildingNode, generateId, LevelNode } from '../schema'
import { withIdAllocator } from '../schema/base'
import useScene from '../store/use-scene'
import { mergeSceneChanges } from './apply-changes'
import { AGENT_OPERATIONS, applyAgentOutcome, applySceneChanges, type SceneChanges } from './index'

function room(name: string, x: number, z: number) {
  return {
    name,
    polygon: [
      [x, z],
      [x + 4, z],
      [x + 4, z + 4],
      [x, z + 4],
    ],
  }
}

test('create_rooms accepts 1–24 rooms on one level using single-room measurements', () => {
  const contract = AGENT_TOOL_CONTRACTS.find((tool) => tool.name === 'create_rooms')
  expect(contract).toBeDefined()
  const schema = z.object(contract!.input)
  const rooms = Array.from({ length: 24 }, (_, i) => room(`Office ${i + 1}`, i * 4, 0))
  expect(schema.safeParse({ rooms: [] }).success).toBe(false)
  expect(schema.safeParse({ rooms }).success).toBe(true)
  expect(schema.safeParse({ rooms: [...rooms, rooms[0]] }).success).toBe(false)
  expect(
    schema.parse({ rooms: [{ ...rooms[0], windows: [{ wallIndex: 0, sillHeight: '75 cm' }] }] }),
  ).toMatchObject({ rooms: [{ windows: [{ sillHeight: 0.75 }] }] })
})

const level = LevelNode.parse({ id: 'level_floor', parentId: 'building_home', level: 0 })
const building = BuildingNode.parse({ id: level.parentId, children: [level.id] })
const context = { activeLevelId: level.id }

function host(inPlace = false) {
  let nodes: Record<string, AnyNode> = { [level.id]: level, [building.id]: building }
  const writes: SceneChanges[] = []
  return {
    getNodes: () => nodes,
    applyChanges: (changes: SceneChanges) => {
      writes.push(changes)
      const next = applySceneChanges(nodes, changes)
      if (inPlace) Object.assign(nodes, next)
      else nodes = next
    },
    reconcile: mock(() => {
      nodes = reconcileSceneStructure({ nodes, mintId: generateId }).nodes as Record<
        string,
        AnyNode
      >
    }),
    writes,
  }
}

const floor = [
  {
    ...room('Hall', 0, 0),
    doors: [{ wallIndex: 0 }],
    windows: [{ wallIndex: 3, sillHeight: 0.8 }],
  },
  { ...room('Dining', 4, 0), doors: [{ wallIndex: 3 }], windows: [{ wallIndex: 0 }] },
  { ...room('Kitchen', 8, 0), doors: [{ wallIndex: 3 }], windows: [{ wallIndex: 1 }] },
  { ...room('Study', 0, 4), doors: [{ wallIndex: 0 }], windows: [{ wallIndex: 2 }] },
  {
    ...room('Living', 4, 4),
    doors: [{ wallIndex: 0 }, { wallIndex: 1 }],
    windows: [{ wallIndex: 2 }],
  },
  { ...room('Terrace', 8, 4), outdoor: true },
]

// Separate per-kind counters keep authored ids stable when the two hosts derive surfaces at different times.
function build(together: boolean, inPlace = false) {
  const counts = new Map<string, number>()
  return withIdAllocator(
    (kind) => {
      const n = (counts.get(kind) ?? 0) + 1
      counts.set(kind, n)
      return `${kind}_${n}`
    },
    () => {
      const runtime = host(inPlace)
      let rooms
      if (together) {
        const outcome = AGENT_OPERATIONS.create_rooms(runtime.getNodes(), { rooms: floor }, context)
        const result = applyAgentOutcome(outcome, runtime)
        expect(result).toMatchObject({ ok: true, levelId: level.id, count: 6 })
        expect(result.skipped).toBeUndefined()
        rooms = result.rooms
      } else {
        rooms = floor.map((input) =>
          applyAgentOutcome(
            AGENT_OPERATIONS.create_room(runtime.getNodes(), input, context),
            runtime,
          ),
        )
      }
      const followUps = runtime.writes.filter((write) => !write.create && write.update?.length)
      for (const write of followUps)
        expect(write.update?.every(({ id }) => runtime.getNodes()[id]?.type === 'door')).toBe(true)
      const plans = together ? 1 : floor.length
      expect(followUps.length).toBeLessThanOrEqual(plans)
      expect(runtime.reconcile).toHaveBeenCalledTimes(plans + followUps.length)
      const nodes = runtime.getNodes()
      const ids = new Map<string, string>()
      for (const node of Object.values(nodes)) {
        if (node.type === 'ceiling') ids.set(node.id, `ceiling_${node.zoneId}`)
        if (node.type === 'slab') ids.set(node.id, `slab_${node.zoneIds?.toSorted().join('_')}`)
      }
      const normalize = (value: unknown) =>
        JSON.parse(
          JSON.stringify(value, (key, field) => {
            if (typeof field === 'string') return ids.get(field) ?? field
            if (key === 'children') return field.map((id: string) => ids.get(id) ?? id).sort()
            return field
          }),
        )
      return {
        rooms: normalize(rooms),
        nodes: normalize(Object.values(nodes)).sort((a: AnyNode, b: AnyNode) =>
          a.id.localeCompare(b.id),
        ) as AnyNode[],
      }
    },
  )
}

test('one reconciliation plus any door updates yields the same floor and room receipts as six single calls', () => {
  const single = build(false)
  const batch = build(true)
  expect(batch.rooms).toEqual(single.rooms)
  expect(batch.nodes).toEqual(single.nodes)
  const all = batch.nodes
  expect(all.filter((n) => n.type === 'wall')).toHaveLength(15)
  expect(all.filter((n) => n.type === 'door')).toHaveLength(6)
  expect(all.filter((n) => n.type === 'window')).toHaveLength(5)
  expect(all.filter((n) => n.type === 'ceiling')).toHaveLength(5)
  expect(all.some((n) => n.type === 'slab')).toBe(true)
})

test('a host writing into the same node map preserves the original shared door facings', () => {
  expect(build(true, true)).toEqual(build(false))
})

for (const policy of ['stop', 'skip'] as const) {
  test(`a T-junction creates replacement walls before their openings (${policy})`, () => {
    const runtime = host()
    const outcome = AGENT_OPERATIONS.create_rooms(
      runtime.getNodes(),
      splitRoomBatch(policy),
      context,
    )
    const available = new Set(Object.keys(runtime.getNodes()))
    for (const { node, parentId } of outcome.changes!.create!) {
      expect(available.has(parentId ?? node.parentId!)).toBe(true)
      available.add(node.id)
    }
    const settled = applyAgentOutcome(outcome, runtime)
    for (const { rooms } of [outcome.result, settled]) {
      const [first, second] = rooms as { wallIds: string[] }[]
      expect(first!.wallIds).toHaveLength(4)
      expect(second!.wallIds).toHaveLength(4)
      for (const id of [...first!.wallIds, ...second!.wallIds])
        expect(runtime.getNodes()[id]?.type).toBe('wall')
      expect(runtime.getNodes()[first!.wallIds[2]!]).toMatchObject({ start: [6, 4], end: [3, 4] })
      expect(runtime.getNodes()[second!.wallIds[0]!]).toMatchObject({ start: [3, 4], end: [0, 4] })
    }
  })
}

test('a split foundation keeps both segments, and each rename keeps its own input edge order', () => {
  const runtime = host()
  runtime.getNodes()[level.id] = LevelNode.parse({ ...level, level: -1, baseElevation: -3 })
  const polygon = [...living.polygon.slice(2), ...living.polygon.slice(0, 2)]
  const rooms = [
    living,
    { name: 'Lounge', polygon, rename: true },
    kitchen,
    {
      ...room('Patio', 6, 0),
      outdoor: true,
    },
  ]
  const outcome = AGENT_OPERATIONS.create_rooms(runtime.getNodes(), { rooms }, context)
  const settled = applyAgentOutcome(outcome, runtime)
  for (const result of [outcome.result, settled]) {
    const [first, rename, neighbour, patio] = result.rooms as {
      zoneId: string
      wallIds: (string | null)[]
      construction?: { foundationWallIds: string[] }
    }[]
    const edges = first!.wallIds
    expect(rename!.zoneId).toBe(first!.zoneId)
    expect(rename!.wallIds).toEqual([...edges.slice(2), ...edges.slice(0, 2)])
    expect(patio!.wallIds).toEqual([null, null, null, edges[1]!])
    const ids = first!.construction!.foundationWallIds
    expect(ids).toHaveLength(5)
    expect(new Set<string | null>(ids)).toEqual(new Set([...edges, neighbour!.wallIds[0]!]))
    for (const id of ids)
      expect(runtime.getNodes()[id]).toMatchObject({ type: 'wall', assembly: expect.anything() })
  }
})

test('merged creates preserve sibling order and retain malformed cycles without looping', () => {
  const entry = (id: string, parentId?: string) => ({ node: LevelNode.parse({ id, parentId }) })
  const { create } = mergeSceneChanges([
    {
      create: [
        entry('level_first', 'level_parent'),
        entry('level_other'),
        entry('level_parent'),
        entry('level_last', 'level_parent'),
        entry('level_a', 'level_b'),
        entry('level_b', 'level_a'),
      ],
    },
  ])
  expect(create.map(({ node }) => node.id)).toEqual([
    'level_other',
    'level_parent',
    'level_first',
    'level_last',
    'level_a',
    'level_b',
  ])
})

test('explicit parentId: null update detaches a created node instead of keeping its prior parent', () => {
  const { create } = mergeSceneChanges([
    {
      create: [
        {
          node: LevelNode.parse({ id: 'level_child_1', parentId: 'old_parent' }),
          parentId: 'old_parent',
        },
      ],
    },
    { update: [{ id: 'level_child_1', data: { parentId: null } }] },
  ])
  expect(create).toHaveLength(1)
  expect(create[0]!.parentId).toBeUndefined()
  expect(create[0]!.node.parentId).toBeNull()
})

test('explicit parentId: null detach removes child from newly created parent children so parent deletion spares it', () => {
  const mkParent = (children: string[]) => ({
    node: LevelNode.parse({ id: 'level_p', children }),
  })
  const mkChild = () => ({
    node: LevelNode.parse({ id: 'level_c', parentId: 'level_p' }),
    parentId: 'level_p',
  })
  const set1: SceneChanges = { create: [mkParent(['level_c']), mkChild()] }
  const set2: SceneChanges = { update: [{ id: 'level_c', data: { parentId: null } }] }

  const sequentialAfter = applySceneChanges(applySceneChanges({}, set1), set2)
  const mergedChanges = mergeSceneChanges([set1, set2])
  const mergedAfter = applySceneChanges({}, mergedChanges)

  expect((mergedAfter.level_p as LevelNode).children).toEqual([])
  expect(mergedAfter.level_c!.parentId).toBeNull()
  expect((mergedAfter.level_p as LevelNode).children).toEqual(
    (sequentialAfter.level_p as LevelNode).children,
  )

  const afterMergedDelete = applySceneChanges(mergedAfter, { delete: ['level_p'] })
  const afterSequentialDelete = applySceneChanges(sequentialAfter, { delete: ['level_p'] })
  expect(Boolean(afterMergedDelete.level_c)).toBe(true)
  expect(Boolean(afterMergedDelete.level_c)).toBe(Boolean(afterSequentialDelete.level_c))
})

test('explicit parentId: null detach removes an existing child from a newly created parent children list', () => {
  const initial = {
    level_c: LevelNode.parse({ id: 'level_c', parentId: null }),
  }
  const set1: SceneChanges = {
    create: [{ node: BuildingNode.parse({ id: 'building_q', children: ['level_c'] }) }],
    update: [{ id: 'level_c', data: { parentId: 'building_q' } }],
  }
  const set2: SceneChanges = { update: [{ id: 'level_c', data: { parentId: null } }] }

  const sequentialAfter = applySceneChanges(applySceneChanges(initial, set1), set2)
  const mergedAfter = applySceneChanges(initial, mergeSceneChanges([set1, set2]))

  expect((mergedAfter.building_q as BuildingNode).children).toEqual([])
  expect((mergedAfter.building_q as BuildingNode).children).toEqual(
    (sequentialAfter.building_q as BuildingNode).children,
  )
  expect(mergedAfter.level_c!.parentId).toBeNull()

  const afterMergedDelete = applySceneChanges(mergedAfter, { delete: ['building_q'] })
  const afterSequentialDelete = applySceneChanges(sequentialAfter, { delete: ['building_q'] })
  expect(Boolean(afterMergedDelete.level_c)).toBe(true)
  expect(Boolean(afterMergedDelete.level_c)).toBe(Boolean(afterSequentialDelete.level_c))
})

test('reattaching an existing child to a newly created parent restores children link and deletion cascade', () => {
  const initial = {
    level_c: LevelNode.parse({ id: 'level_c', parentId: null }),
  }
  const set1: SceneChanges = {
    create: [{ node: BuildingNode.parse({ id: 'building_q', children: ['level_c'] }) }],
    update: [{ id: 'level_c', data: { parentId: 'building_q' } }],
  }
  const set2: SceneChanges = { update: [{ id: 'level_c', data: { parentId: null } }] }
  const set3: SceneChanges = { update: [{ id: 'level_c', data: { parentId: 'building_q' } }] }

  const sequentialAfter = applySceneChanges(
    applySceneChanges(applySceneChanges(initial, set1), set2),
    set3,
  )
  const mergedAfter = applySceneChanges(initial, mergeSceneChanges([set1, set2, set3]))

  expect((mergedAfter.building_q as BuildingNode).children).toEqual(['level_c'])
  expect((mergedAfter.building_q as BuildingNode).children).toEqual(
    (sequentialAfter.building_q as BuildingNode).children,
  )
  expect(mergedAfter.level_c!.parentId).toBe('building_q')

  const afterMergedDelete = applySceneChanges(mergedAfter, { delete: ['building_q'] })
  const afterSequentialDelete = applySceneChanges(sequentialAfter, { delete: ['building_q'] })
  expect(Boolean(afterMergedDelete.level_c)).toBe(false)
  expect(Boolean(afterMergedDelete.level_c)).toBe(Boolean(afterSequentialDelete.level_c))

  const seqSameBatchDelete = applySceneChanges(sequentialAfter, { delete: ['building_q'] })
  const mergedSameBatchDelete = applySceneChanges(
    initial,
    mergeSceneChanges([set1, set2, set3, { delete: ['building_q'] }]),
  )
  expect(mergedSameBatchDelete.building_q).toBeUndefined()
  expect(mergedSameBatchDelete.level_c).toBeUndefined()
  expect(Boolean(mergedSameBatchDelete.level_c)).toBe(Boolean(seqSameBatchDelete.level_c))
})

test('reattaching level_c after creating level_a under building_q preserves children order in headless and useScene', () => {
  const initial = {
    level_c: LevelNode.parse({ id: 'level_c', parentId: null }),
  }
  const set1: SceneChanges = {
    create: [{ node: BuildingNode.parse({ id: 'building_q', children: ['level_c'] }) }],
    update: [{ id: 'level_c', data: { parentId: 'building_q' } }],
  }
  const set2: SceneChanges = { update: [{ id: 'level_c', data: { parentId: null } }] }
  const set3: SceneChanges = {
    create: [
      { node: LevelNode.parse({ id: 'level_a', parentId: 'building_q' }), parentId: 'building_q' },
    ],
  }
  const set4: SceneChanges = { update: [{ id: 'level_c', data: { parentId: 'building_q' } }] }

  const sets = [set1, set2, set3, set4]
  let seq = applySceneChanges(initial, set1)
  for (const s of sets.slice(1)) seq = applySceneChanges(seq, s)
  const merged = applySceneChanges(initial, mergeSceneChanges(sets))

  expect((seq.building_q as BuildingNode).children).toEqual(['level_a', 'level_c'])
  expect((merged.building_q as BuildingNode).children).toEqual(['level_a', 'level_c'])
  expect(merged.level_c!.parentId).toBe('building_q')

  const prev = useScene.getState()
  try {
    useScene.getState().setScene(initial as Record<AnyNodeId, AnyNode>, ['level_c' as AnyNodeId])
    for (const s of sets) {
      useScene.getState().applyNodeChanges({
        ...(s.create
          ? {
              create: s.create.map((c) => ({
                node: c.node,
                parentId: c.parentId as AnyNodeId | undefined,
              })),
            }
          : {}),
        ...(s.update
          ? { update: s.update.map((u) => ({ id: u.id as AnyNodeId, data: u.data })) }
          : {}),
        ...(s.delete ? { delete: s.delete as AnyNodeId[] } : {}),
      })
    }
    const storeSeqChildren = (useScene.getState().nodes.building_q as BuildingNode).children

    const combined = mergeSceneChanges(sets)
    useScene.getState().setScene(initial as Record<AnyNodeId, AnyNode>, ['level_c' as AnyNodeId])
    useScene.getState().applyNodeChanges({
      create: combined.create.map((c) => ({
        node: c.node,
        parentId: c.parentId as AnyNodeId | undefined,
      })),
      update: combined.update.map((u) => ({ id: u.id as AnyNodeId, data: u.data })),
      delete: combined.delete as AnyNodeId[],
    })
    const storeMergedChildren = (useScene.getState().nodes.building_q as BuildingNode).children

    expect(storeSeqChildren).toEqual(['level_a', 'level_c'])
    expect(storeMergedChildren).toEqual(['level_a', 'level_c'])
  } finally {
    useScene.getState().setScene(prev.nodes, prev.rootNodeIds)
  }
})

test('intervening parallel room within 20 cm does not hijack split wallIds or foundationWallIds', () => {
  const runtime = host()
  runtime.getNodes()[level.id] = LevelNode.parse({ ...level, level: -1, baseElevation: -3 })
  const other = {
    name: 'Other',
    polygon: [
      [3.5, 4.19],
      [6, 4.19],
      [6, 8.19],
      [3.5, 8.19],
    ],
  }
  const outcome = AGENT_OPERATIONS.create_rooms(
    runtime.getNodes(),
    { rooms: [living, other, kitchen] },
    context,
  )
  const settled = applyAgentOutcome(outcome, runtime)
  for (const result of [outcome.result, settled]) {
    const [rLiving, , rKitchen] = result.rooms as {
      wallIds: (string | null)[]
      construction?: { foundationWallIds: string[] }
    }[]
    const wall2 = runtime.getNodes()[rLiving!.wallIds[2]!]
    expect(wall2).toMatchObject({ type: 'wall', start: [6, 4], end: [3, 4] })
    const fIds = rLiving!.construction!.foundationWallIds
    expect(fIds).toHaveLength(5)
    expect(new Set<string | null>(fIds)).toEqual(
      new Set([...rLiving!.wallIds, rKitchen!.wallIds[0]!]),
    )
    for (const id of fIds)
      expect(runtime.getNodes()[id]).toMatchObject({ type: 'wall', assembly: expect.anything() })
  }
})

test('consecutive in-place splits of a 9 m basement wall keep every segment in foundationWallIds', () => {
  for (const order of ['left-then-right', 'right-then-left'] as const) {
    const runtime = host()
    runtime.getNodes()[level.id] = LevelNode.parse({ ...level, level: -1, baseElevation: -3 })
    const hall = {
      name: 'Great Hall',
      polygon: [
        [0, 0],
        [9, 0],
        [9, 4],
        [0, 4],
      ],
    }
    const leftAlcove = {
      name: 'Left Alcove',
      polygon: [
        [0, 4],
        [3, 4],
        [3, 7],
        [0, 7],
      ],
    }
    const rightAlcove = {
      name: 'Right Alcove',
      polygon: [
        [6, 4],
        [9, 4],
        [9, 7],
        [6, 7],
      ],
    }
    const rooms =
      order === 'left-then-right'
        ? [hall, leftAlcove, rightAlcove]
        : [hall, rightAlcove, leftAlcove]
    const outcome = AGENT_OPERATIONS.create_rooms(runtime.getNodes(), { rooms }, context)
    const settled = applyAgentOutcome(outcome, runtime)
    const nodes = runtime.getNodes()
    const z4Walls = Object.values(nodes)
      .filter(
        (n): n is WallNode =>
          n.type === 'wall' && Math.abs(n.start[1] - 4) < 1e-6 && Math.abs(n.end[1] - 4) < 1e-6,
      )
      .map((w) => w.id)
    expect(z4Walls).toHaveLength(3)
    for (const result of [outcome.result, settled]) {
      const hallRes = (
        result.rooms as {
          wallIds: (string | null)[]
          construction?: { foundationWallIds: string[] }
        }[]
      )[0]!
      const fids = hallRes.construction!.foundationWallIds
      expect(fids).toHaveLength(6)
      for (const z4Id of z4Walls) expect(fids).toContain(z4Id)
      for (const wid of hallRes.wallIds) {
        expect(wid).toBeString()
        expect(nodes[wid!]).toMatchObject({ type: 'wall' })
      }
      expect(fids).toContain(hallRes.wallIds[2]!)
    }
  }
})

test('outdoor terrace edge selects later exact boundary wall over earlier parallel snap regardless of order', () => {
  const west = {
    name: 'West',
    polygon: [
      [0, 0],
      [2.8, 0],
      [2.8, 4],
      [0, 4],
    ],
  }
  for (const zGap of [4.19, 4.12]) {
    const terrace = {
      name: 'Terrace',
      outdoor: true,
      polygon: [
        [0, zGap],
        [6, zGap],
        [6, zGap + 3],
        [0, zGap + 3],
      ],
    }
    const east = {
      name: 'East',
      polygon: [
        [3.2, 0],
        [6, 0],
        [6, zGap],
        [3.2, zGap],
      ],
    }
    for (const onRefusal of ['stop', 'skip'] as const) {
      for (const order of ['WTE', 'WET'] as const) {
        const runtime = host()
        const rooms = order === 'WTE' ? [west, terrace, east] : [west, east, terrace]
        const outcome = AGENT_OPERATIONS.create_rooms(
          runtime.getNodes(),
          { rooms, onRefusal },
          context,
        )
        const settled = applyAgentOutcome(outcome, runtime)
        const nodes = runtime.getNodes()
        for (const result of [outcome.result, settled]) {
          const terraceRes = (result.rooms as { name?: string; wallIds: (string | null)[] }[]).find(
            (r, idx) => rooms[idx]?.name === 'Terrace',
          )!
          const edge0Wall = nodes[terraceRes.wallIds[0]!]
          expect(edge0Wall).toMatchObject({ type: 'wall', start: [6, zGap], end: [3.2, zGap] })
        }
      }
    }
  }
})

test('a named room stops the entire operation and preserves the refusal details', () => {
  const runtime = host()
  const existing = applyAgentOutcome(
    AGENT_OPERATIONS.create_room(runtime.getNodes(), room('Library', 4, 0), context),
    runtime,
  )
  const before = structuredClone(runtime.getNodes())
  for (const onRefusal of [undefined, 'stop'] as const) {
    expect(() =>
      AGENT_OPERATIONS.create_rooms(
        runtime.getNodes(),
        {
          rooms: [room('Study', 0, 0), room('Office', 4, 0)],
          onRefusal,
        },
        context,
      ),
    ).toThrow(
      expect.objectContaining({
        code: 'room_named_by_person',
        details: { zoneId: existing.zoneId, roomName: 'Library' },
      }),
    )
    expect(runtime.getNodes()).toEqual(before)
  }
})

test('skip reports refused rooms and continues from the last successful room', () => {
  const runtime = host()
  const rooms = [
    room('Library', 0, 0),
    room('Office', 0, 0),
    {
      name: 'Flat',
      polygon: [
        [4, 0],
        [6, 0],
        [8, 0],
      ],
    },
    room('Study', 4, 0),
  ]
  const result = applyAgentOutcome(
    AGENT_OPERATIONS.create_rooms(runtime.getNodes(), { rooms, onRefusal: 'skip' }, context),
    runtime,
  )
  expect(result).toMatchObject({
    ok: true,
    count: 2,
    rooms: [{ reusedWalls: 0 }, { reusedWalls: 1 }],
    skipped: [
      { index: 1, name: 'Office', code: 'room_named_by_person', message: expect.any(String) },
      { index: 2, name: 'Flat', code: 'invalid_polygon', message: expect.any(String) },
    ],
  })
  expect(
    Object.values(runtime.getNodes())
      .filter((n) => n.type === 'zone')
      .map((n) => n.name)
      .sort(),
  ).toEqual(['Library', 'Study'])
  expect(runtime.reconcile).toHaveBeenCalledTimes(1)
})

test('a roof is refused before applying the per-room skip policy', () => {
  const roof = LevelNode.parse({ id: 'level_roof', metadata: { role: 'roof' } })
  expect(() =>
    AGENT_OPERATIONS.create_rooms(
      { [roof.id]: roof },
      {
        levelId: roof.id,
        rooms: [room('Loft', 0, 0)],
        onRefusal: 'skip',
      },
      context,
    ),
  ).toThrow(expect.objectContaining({ code: 'roof_level', details: { levelId: roof.id } }))
})

test('24-room batch planning runs 0 internal structure reconciliations and 1 host reconcile', () => {
  const rooms24 = Array.from({ length: 24 }, (_, i) => room(`Suite ${i + 1}`, i * 4, 0))
  const runtime = host()
  const spy = spyOn(structureReconcile, 'reconcileSceneStructure')
  try {
    const outcome = AGENT_OPERATIONS.create_rooms(runtime.getNodes(), { rooms: rooms24 }, context)
    expect(spy).toHaveBeenCalledTimes(0)
    spy.mockRestore()
    const result = applyAgentOutcome(outcome, runtime)
    expect(result).toMatchObject({ ok: true, count: 24 })
    expect(runtime.reconcile).toHaveBeenCalledTimes(1)
  } finally {
    spy.mockRestore()
  }
})
