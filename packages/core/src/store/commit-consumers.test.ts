import { afterEach, expect, test } from 'bun:test'
import { spatialGridManager } from '../hooks/spatial-grid/spatial-grid-manager'
import { initSpatialGridSync } from '../hooks/spatial-grid/spatial-grid-sync'
import { initSpaceDetectionSync, type Space } from '../lib/space-detection'
import { registerEditRule } from '../registry/edit-rules'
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
import { roofElevationRule } from '../systems/roof/roof-elevation-rule'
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
const asset = { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' }
const square = (a: number, b: number) => [a, b, b, a].map((x, i) => [x, i < 2 ? a : b])
const state = () => useScene.getState()
const doc = useScene.document
const undo = () => useScene.temporal.getState().undo()
const ticks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}
/** Asserts that `run` resolves without enumerating every scene node. */
async function expectNoSceneScan(run: () => unknown) {
  const count = doc.diagnostics.nodeEnumerations
  await run()
  expect(doc.diagnostics.nodeEnumerations).toBe(count)
}
function spacesSync() {
  const holder = { spaces: {} as Record<string, Space> }
  const setSpaces = (next: Record<string, Space>) => Object.assign(holder, { spaces: next })
  const stop = initSpaceDetectionSync(useScene, {
    getState: () => ({ spaces: holder.spaces, setSpaces }),
  })
  return { holder, stop }
}
function fixture(count = 1000) {
  const level = LevelNode.parse({ id: 'level_consumers' })
  const nodes: Record<AnyNodeId, AnyNode> = { [level.id]: level }
  for (let i = 0; i < count; i++) {
    const node = ItemNode.parse({ id: `item_consumer_${i}`, parentId: level.id, asset })
    nodes[node.id] = node
    level.children.push(node.id)
  }
  const scene = { nodes, rootNodeIds: [level.id], collections: {}, materials: {} }
  useScene.setState({ ...scene, readOnly: false })
  clearSceneHistory()
  const add = (...children: AnyNode[]) =>
    state().createNodes(children.map((node) => ({ node, parentId: level.id })))
  return { level, add, id: 'item_consumer_0' as AnyNodeId, other: 'item_consumer_1' as AnyNodeId }
}

test.each([
  ['spatial grid', initSpatialGridSync],
  ['stair openings', initializeStairOpeningSync],
  ['elevator openings', initializeElevatorOpeningSync],
  ['roof elevation', () => registerEditRule(roofElevationRule)],
  ['spaces', () => spacesSync().stop],
] as const)('%s does not enumerate the scene for an item edit and undo', async (_name, init) => {
  const { id } = fixture()
  cleanup.push(init())
  await ticks()
  await expectNoSceneScan(async () => {
    state().updateNode(id, { position: [2, 0, 3] })
    await Promise.resolve()
    undo()
    await Promise.resolve()
  })
  expect(doc.get(id)).toMatchObject({ position: [0, 0, 0] })
})
test('retained queries keep their boundary; draft projection and publication touch only edits', async () => {
  const { id, other, level } = fixture()
  const before = doc.view().nodes
  state().updateNode(id, { parentId: null })
  const after = doc.view().nodes
  await expectNoSceneScan(() => {
    expect(queryNodes(before, { parentId: level.id }).some((n) => n.id === id)).toBe(true)
    expect(queryNodes(after, { parentId: level.id }).some((n) => n.id === id)).toBe(false)
    expect(queryNodes(after, { type: 'item', parentId: null }).map((n) => n.id)).toEqual([id])
  })
  undo()
  cleanup.push(beginSceneHistoryDraft(id, doc.get(id)!))
  runSceneHistoryDraftWrite(() => state().updateNode(id, { position: [4, 0, 5] }))
  const diffs = snapshotPatchDiagnostics.fullDiffs
  const commits: unknown[] = []
  await expectNoSceneScan(() => {
    const previous = doc.retainedView()
    state().updateNode(other, { name: 'Changed' })
    const current = doc.retainedView()
    cleanup.push(subscribeSceneCommits((commit) => commits.push(commit.patch)))
    const changedNodeIds = new Set([other])
    notifySceneCommit({ origin: 'local', before: previous, current, changedNodeIds })
    undo()
  })
  expect(doc.get(id)).toMatchObject({ position: [4, 0, 5] })
  expect(doc.get(other)?.name).not.toBe('Changed')
  expect(commits).toHaveLength(2)
  expect(snapshotPatchDiagnostics.fullDiffs).toBe(diffs)
})
test('wall history invalidation queries old and new junctions without scanning a level', async () => {
  const { level, add } = fixture(1)
  const wall = (i: number, start: [number, number], end: [number, number]) =>
    WallNode.parse({ id: `wall_consumer_${i}`, parentId: level.id, start, end })
  const walls = Array.from({ length: 1000 }, (_, i) => wall(i, [i * 10, 0], [i * 10 + 4, 0]))
  const neighbor = wall(-1, [4, 0], [4, 4])
  add(...walls, neighbor)
  const before = doc.view().nodes
  state().updateNode(walls[0]!.id, { end: [3, 0] })
  const after = doc.view().nodes
  await expectNoSceneScan(() => {
    expect(wallAdjacencyCandidates(before, walls[0]!).length).toBeLessThan(5)
    const dirty = getHistoryDirtyNodeIds(before, after, [walls[0]!.id])
    expect([dirty.has(neighbor.id), dirty.has(walls[500]!.id)]).toEqual([true, false])
    undo()
  })
})
test('created-node history inspection uses tokens; closing a room updates spaces', async () => {
  const { id, level, add } = fixture()
  state().updateNode(id, { name: 'First' })
  const entry = useScene.temporal.getState().pastStates.at(-1)!
  const node = ItemNode.parse({ ...doc.get(id)!, id: 'item_introduced' })
  add(node)
  await expectNoSceneScan(() =>
    expect(useScene.temporal.getState().createdNodeIdsSince(entry)).toEqual([node.id]),
  )
  const wall = (start: [number, number], end: [number, number]) =>
    WallNode.parse({ parentId: level.id, start, end })
  add(wall([0, 0], [4, 0]), wall([4, 0], [4, 4]), wall([4, 4], [0, 4]))
  const { holder, stop } = spacesSync()
  cleanup.push(stop)
  await expectNoSceneScan(() => add(wall([0, 4], [0, 0])))
  expect(Object.values(holder.spaces)).toHaveLength(1)
})
test.each(['elevator', 'stair'] as const)('%s openings use indexed scene inputs', async (kind) => {
  const { level } = fixture()
  const building = BuildingNode.parse({ id: 'building_consumer_openings' })
  const upper = LevelNode.parse({ id: 'level_consumer_upper', parentId: building.id, level: 1 })
  const slab = SlabNode.parse({ parentId: upper.id, polygon: square(0, 8) })
  const span = { position: [3, 0, 3], fromLevelId: level.id, toLevelId: upper.id }
  const stair = { stairType: 'spiral', totalRise: 3, slabOpeningMode: 'destination' } as const
  const owner =
    kind === 'elevator'
      ? ElevatorNode.parse({ ...span, parentId: building.id })
      : StairNode.parse({ ...span, ...stair, parentId: level.id })
  state().createNodes([
    { node: building },
    { node: upper, parentId: building.id },
    { node: slab, parentId: upper.id },
  ])
  state().updateNode(level.id, { parentId: building.id })
  state().createNodes([{ node: owner, parentId: owner.parentId as AnyNodeId }])
  cleanup.push((kind === 'elevator' ? initializeElevatorOpeningSync : initializeStairOpeningSync)())
  await ticks()
  await expectNoSceneScan(async () => {
    state().updateNode(owner.id, { position: [4, 0, 3] })
    await ticks()
  })
  const openings = doc.byKind('floor-opening')
  expect(openings.some((n) => n.type === 'floor-opening' && n.ownerId === owner.id)).toBe(true)
})
test('roof input edits query support kinds without enumerating the scene', async () => {
  const { level, add } = fixture()
  const corners = square(0, 4)
  const walls = corners.map((start, i) =>
    WallNode.parse({ parentId: level.id, start, end: corners[(i + 1) % 4], height: 3 }),
  )
  const roof = RoofNode.parse({
    parentId: level.id,
    position: [2, 3, 2],
    support: { kind: 'walls' },
  })
  const slab = SlabNode.parse({
    parentId: level.id,
    polygon: square(-1, 5),
    boundary: 'auto',
    plateRole: 'base',
    floorHeight: 0.2,
  })
  cleanup.push(initSpatialGridSync(), registerEditRule(roofElevationRule))
  add(...walls, roof, slab)
  const height = () => (doc.get(roof.id) as RoofNode).position[1]
  const before = height()
  await expectNoSceneScan(async () => {
    state().updateNode(walls[0]!.id, { height: 4 })
    await Promise.resolve()
  })
  expect(height()).toBeCloseTo(before + 1)
})
test('draft queries retain scene order when an existing node enters a selection', () => {
  const { id, other, level } = fixture(3)
  const base = doc.view().nodes
  const draft = editRecord(base)
  const last = 'item_consumer_2' as AnyNodeId
  for (const key of [id, last]) draft[key] = { ...base[key]!, parentId: null }
  expect(queryNodes(draft, { type: 'item', parentId: null }).map((n) => n.id)).toEqual([id, last])
  draft[id] = base[id]!
  const query = { type: ['item', 'item'], parentId: level.id }
  expect(queryNodes(draft, query).map((n) => n.id)).toEqual([id, other])
})
test('explicit draft and commit snapshot readers still receive cloneable records', () => {
  const { id, other } = fixture(2)
  cleanup.push(beginSceneHistoryDraft(id, doc.get(id)!))
  runSceneHistoryDraftWrite(() => state().updateNode(id, { position: [4, 0, 5] }))
  const commits: SceneCommit[] = []
  cleanup.push(subscribeSceneCommits((commit) => commits.push(commit)))
  state().updateNode(other, { name: 'Durable' })
  expect(structuredClone(getSceneDocument()).nodes[id]?.position).toEqual([0, 0, 0])
  expect(structuredClone(commits[0]!).current.nodes[other]?.name).toBe('Durable')
  expect(structuredClone(useScene.temporal.getState().pastStates.at(-1)!)).toHaveProperty('nodes')
})
