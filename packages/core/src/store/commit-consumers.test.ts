import { afterEach, expect, test } from 'bun:test'
import { spatialGridManager } from '../hooks/spatial-grid/spatial-grid-manager'
import { initSpatialGridSync } from '../hooks/spatial-grid/spatial-grid-sync'
import { initSpaceDetectionSync, type Space } from '../lib/space-detection'
import { queryNodes } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ElevatorNode,
  ItemNode,
  LevelNode,
  RoofNode,
  SlabNode,
  StairNode,
  WallNode,
} from '../schema'
import { initializeElevatorOpeningSync } from '../systems/elevator/elevator-opening-system'
import { initializeRoofElevationSync } from '../systems/roof/roof-elevation-system'
import { initializeStairOpeningSync } from '../systems/stair/stair-opening-system'
import { wallAdjacencyCandidates } from '../systems/wall/wall-adjacency-index'
import { notifySceneCommit, type SceneCommit, subscribeSceneCommits } from './history-control'
import { getHistoryDirtyNodeIds } from './history-invalidation'
import { snapshotPatchDiagnostics } from './snapshot-patch'
import useScene, {
  beginSceneHistoryDraft,
  clearSceneHistory,
  getSceneDocument,
  runSceneHistoryDraftWrite,
} from './use-scene'

const saved = useScene.getState()
const cleanup: Array<() => void> = []
globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
  spatialGridManager.clear()
  useScene.setState(saved, true)
  clearSceneHistory()
})

function fixture(count = 1000) {
  const level = LevelNode.parse({ id: 'level_consumers' })
  const nodes: Record<AnyNodeId, AnyNode> = { [level.id]: level }
  for (let i = 0; i < count; i++) {
    const node = ItemNode.parse({
      id: `item_consumer_${i}`,
      parentId: level.id,
      asset: { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' },
    })
    nodes[node.id] = node
    level.children.push(node.id)
  }
  useScene.setState({
    nodes,
    rootNodeIds: [level.id],
    collections: {},
    materials: {},
    readOnly: false,
  })
  clearSceneHistory()
  return { level, id: 'item_consumer_0' as AnyNodeId }
}

for (const [name, initialize] of [
  ['spatial grid', initSpatialGridSync],
  ['stair openings', initializeStairOpeningSync],
  ['elevator openings', initializeElevatorOpeningSync],
  ['roof elevation', initializeRoofElevationSync],
  [
    'spaces',
    () => {
      let spaces: Record<string, Space> = {}
      return initSpaceDetectionSync(useScene, {
        getState: () => ({
          spaces,
          setSpaces: (next: typeof spaces) => {
            spaces = next
          },
        }),
      })
    },
  ],
] as const)
  test(`${name} does not enumerate the scene for an item edit and undo`, async () => {
    const { id } = fixture()
    cleanup.push(initialize())
    await Promise.resolve()
    await Promise.resolve()
    const count = useScene.document.diagnostics.nodeEnumerations
    useScene.getState().updateNode(id, { position: [2, 0, 3] })
    await Promise.resolve()
    useScene.temporal.getState().undo()
    await Promise.resolve()
    expect(useScene.document.get(id)).toMatchObject({ position: [0, 0, 0] })
    expect(useScene.document.diagnostics.nodeEnumerations - count).toBe(0)
  })

test('retained kind and parent queries keep their boundary after reparent, delete and undo', () => {
  const { id, level } = fixture()
  const before = useScene.document.view().nodes
  useScene.getState().updateNode(id, { parentId: null })
  const after = useScene.document.view().nodes
  const count = useScene.document.diagnostics.nodeEnumerations
  expect(queryNodes(before, { parentId: level.id }).some((node) => node.id === id)).toBe(true)
  expect(queryNodes(after, { parentId: level.id }).some((node) => node.id === id)).toBe(false)
  expect(queryNodes(after, { type: 'item', parentId: null }).map((node) => node.id)).toEqual([id])
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
})

test('draft projection and manual commit publication examine only touched nodes', () => {
  const { id } = fixture()
  cleanup.push(beginSceneHistoryDraft(id, useScene.document.get(id)!))
  runSceneHistoryDraftWrite(() => useScene.getState().updateNode(id, { position: [4, 0, 5] }))
  const count = useScene.document.diagnostics.nodeEnumerations
  const diffs = snapshotPatchDiagnostics.fullDiffs
  const before = useScene.document.retainedView()
  useScene.getState().updateNode('item_consumer_1' as AnyNodeId, { name: 'Changed' })
  const current = useScene.document.retainedView()
  const commits: unknown[] = []
  cleanup.push(subscribeSceneCommits((commit) => commits.push(commit.patch)))
  notifySceneCommit({
    origin: 'local',
    before,
    current,
    changedNodeIds: new Set(['item_consumer_1' as AnyNodeId]),
  })
  useScene.temporal.getState().undo()
  expect(useScene.document.get(id)).toMatchObject({ position: [4, 0, 5] })
  expect(useScene.document.get('item_consumer_1' as AnyNodeId)?.name).not.toBe('Changed')
  expect(commits).toHaveLength(2)
  expect(snapshotPatchDiagnostics.fullDiffs).toBe(diffs)
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
})

test('wall history invalidation queries old and new junctions without scanning a level', () => {
  const { level } = fixture(1)
  const walls = Array.from({ length: 1000 }, (_, i) =>
    WallNode.parse({
      id: `wall_consumer_${i}`,
      parentId: level.id,
      start: [i * 10, 0],
      end: [i * 10 + 4, 0],
    }),
  )
  const neighbor = WallNode.parse({
    id: 'wall_consumer_neighbor',
    parentId: level.id,
    start: [4, 0],
    end: [4, 4],
  })
  useScene
    .getState()
    .createNodes([...walls, neighbor].map((node) => ({ node, parentId: level.id })))
  const before = useScene.document.view().nodes
  useScene.getState().updateNode(walls[0]!.id, { end: [3, 0] })
  const after = useScene.document.view().nodes
  const count = useScene.document.diagnostics.nodeEnumerations
  expect(wallAdjacencyCandidates(before, walls[0]!).length).toBeLessThan(5)
  const dirty = getHistoryDirtyNodeIds(before, after, [walls[0]!.id])
  expect(dirty.has(neighbor.id)).toBe(true)
  expect(dirty.has(walls[500]!.id)).toBe(false)
  useScene.temporal.getState().undo()
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
})

test('created-node history inspection uses tokens without materializing snapshots', () => {
  const { id, level } = fixture()
  useScene.getState().updateNode(id, { name: 'First' })
  const entry = useScene.temporal.getState().pastStates.at(-1)!
  const node = ItemNode.parse({ ...useScene.document.get(id)!, id: 'item_introduced' })
  useScene.getState().createNode(node, level.id)
  const count = useScene.document.diagnostics.nodeEnumerations
  expect(useScene.temporal.getState().createdNodeIdsSince(entry)).toEqual([node.id])
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
})

test('closing a room updates spaces without enumerating unrelated scene nodes', () => {
  const { level } = fixture()
  const walls = [
    WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] }),
    WallNode.parse({ parentId: level.id, start: [4, 0], end: [4, 4] }),
    WallNode.parse({ parentId: level.id, start: [4, 4], end: [0, 4] }),
  ]
  useScene.getState().createNodes(walls.map((node) => ({ node, parentId: level.id })))
  let spaces: Record<string, Space> = {}
  cleanup.push(
    initSpaceDetectionSync(useScene, {
      getState: () => ({
        spaces,
        setSpaces: (next: typeof spaces) => {
          spaces = next
        },
      }),
    }),
  )
  const count = useScene.document.diagnostics.nodeEnumerations
  const wall = WallNode.parse({ parentId: level.id, start: [0, 4], end: [0, 0] })
  useScene.getState().createNode(wall, level.id)
  expect(Object.values(spaces)).toHaveLength(1)
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
})

for (const kind of ['elevator', 'stair'] as const)
  test(`${kind} opening edits use indexed scene inputs`, async () => {
    const { level } = fixture()
    const building = BuildingNode.parse({ id: 'building_consumer_openings' })
    const upper = LevelNode.parse({ id: 'level_consumer_upper', parentId: building.id, level: 1 })
    const slab = SlabNode.parse({
      parentId: upper.id,
      polygon: [
        [0, 0],
        [8, 0],
        [8, 8],
        [0, 8],
      ],
    })
    const owner =
      kind === 'elevator'
        ? ElevatorNode.parse({
            parentId: building.id,
            position: [3, 0, 3],
            fromLevelId: level.id,
            toLevelId: upper.id,
          })
        : StairNode.parse({
            parentId: level.id,
            position: [3, 0, 3],
            stairType: 'spiral',
            totalRise: 3,
            fromLevelId: level.id,
            toLevelId: upper.id,
            slabOpeningMode: 'destination',
          })
    useScene
      .getState()
      .createNodes([
        { node: building },
        { node: upper, parentId: building.id },
        { node: slab, parentId: upper.id },
        { node: owner, parentId: owner.parentId as AnyNodeId },
      ])
    useScene.getState().updateNode(level.id, { parentId: building.id })
    cleanup.push(
      kind === 'elevator' ? initializeElevatorOpeningSync() : initializeStairOpeningSync(),
    )
    await Promise.resolve()
    await Promise.resolve()
    const count = useScene.document.diagnostics.nodeEnumerations
    useScene.getState().updateNode(owner.id, { position: [4, 0, 3] })
    await Promise.resolve()
    await Promise.resolve()
    expect(
      useScene.document
        .byKind('floor-opening')
        .some((node) => node.type === 'floor-opening' && node.ownerId === owner.id),
    ).toBe(true)
    expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
  })

test('roof input edits query support kinds without enumerating the scene', async () => {
  const { level } = fixture()
  const walls = [
    WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0], height: 3 }),
    WallNode.parse({ parentId: level.id, start: [4, 0], end: [4, 4], height: 3 }),
    WallNode.parse({ parentId: level.id, start: [4, 4], end: [0, 4], height: 3 }),
    WallNode.parse({ parentId: level.id, start: [0, 4], end: [0, 0], height: 3 }),
  ]
  const roof = RoofNode.parse({
    parentId: level.id,
    position: [2, 3, 2],
    support: { kind: 'walls' },
  })
  const slab = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [-1, -1],
      [5, -1],
      [5, 5],
      [-1, 5],
    ],
    boundary: 'auto',
    plateRole: 'base',
    floorHeight: 0.2,
  })
  useScene
    .getState()
    .createNodes([...walls, roof, slab].map((node) => ({ node, parentId: level.id })))
  cleanup.push(initSpatialGridSync(), initializeRoofElevationSync())
  await Promise.resolve()
  const beforeHeight = (useScene.document.get(roof.id) as RoofNode).position[1]
  const count = useScene.document.diagnostics.nodeEnumerations
  useScene.getState().updateNode(walls[0]!.id, { height: 4 })
  await Promise.resolve()
  expect((useScene.document.get(roof.id) as RoofNode).position[1]).toBeCloseTo(beforeHeight + 1)
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
})

test('draft queries retain scene order when an existing node enters a selection', () => {
  const { id, level } = fixture(3)
  const base = useScene.document.view().nodes
  const draft = editRecord(base)
  draft[id] = { ...base[id]!, parentId: null }
  draft['item_consumer_2' as AnyNodeId] = {
    ...base['item_consumer_2' as AnyNodeId]!,
    parentId: null,
  }
  expect(queryNodes(draft, { type: 'item', parentId: null }).map((node) => node.id)).toEqual([
    id,
    'item_consumer_2',
  ])
  draft[id] = base[id]!
  expect(
    queryNodes(draft, { type: ['item', 'item'], parentId: level.id }).map((node) => node.id),
  ).toEqual([id, 'item_consumer_1'])
})

test('explicit draft and commit snapshot readers still receive cloneable records', () => {
  const { id } = fixture(2)
  cleanup.push(beginSceneHistoryDraft(id, useScene.document.get(id)!))
  runSceneHistoryDraftWrite(() => useScene.getState().updateNode(id, { position: [4, 0, 5] }))
  const commits: SceneCommit[] = []
  cleanup.push(subscribeSceneCommits((commit) => commits.push(commit)))
  useScene.getState().updateNode('item_consumer_1' as AnyNodeId, { name: 'Durable' })
  expect(structuredClone(getSceneDocument()).nodes[id]?.position).toEqual([0, 0, 0])
  expect(structuredClone(commits[0]!).current.nodes['item_consumer_1' as AnyNodeId]?.name).toBe(
    'Durable',
  )
  expect(structuredClone(useScene.temporal.getState().pastStates.at(-1)!)).toHaveProperty('nodes')
})

test('empty and rejected draft transactions preserve the retained view identity', () => {
  const { id } = fixture(3)
  const document = useScene.document
  const before = document.view()
  const nodes = before.nodes
  const count = document.diagnostics.nodeEnumerations
  document.transact({ origin: 'local', history: 'ignore' }, () => document.view())
  expect(document.view()).toBe(before)
  expect(() =>
    document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.updateNode(id, { name: 'Rejected' })
      document.view()
      throw new Error('Reject draft')
    }),
  ).toThrow('Reject draft')
  expect(document.view()).toBe(before)
  expect(document.get(id)?.name).not.toBe('Rejected')
  runSceneHistoryDraftWrite(() => {})
  expect(document.view().nodes).toBe(nodes)
  expect(document.diagnostics.nodeEnumerations).toBe(count)
})
