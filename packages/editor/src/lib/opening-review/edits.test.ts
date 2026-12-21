import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  beginSceneHistoryDraft,
  clearSceneHistory,
  DoorNode,
  LevelNode,
  SiteNode,
  SlabNode,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { beginGesture } from '../gesture-lifecycle'
import { applyOpeningEdits, openingSill, prepareOpeningEdits } from './edits'

import { registerFixtureNodes } from './fixtures'

let restore: () => void
beforeAll(() => {
  restore = registerFixtureNodes()
})
afterAll(() => restore())
const initial = useScene.getState()
afterEach(() => {
  useScene.setState(initial)
  clearSceneHistory()
})

const windowIds = Array.from({ length: 9 }, (_, i) => `window_${i + 1}` as const)
const eligible = new Set<string>(windowIds)
const edits = windowIds.map((id) => ({ id, height: 1.6 }))

function fixture() {
  const level = LevelNode.parse({ id: 'level_1', height: 3, children: ['wall_1'] })
  const wall = WallNode.parse({
    id: 'wall_1',
    parentId: level.id,
    start: [0, 0],
    end: [18, 0],
    height: 3,
    children: windowIds,
  })
  const windows = windowIds.map((id, i) =>
    WindowNode.parse({
      id,
      parentId: wall.id,
      wallId: wall.id,
      mark: `W${i + 1}`,
      width: 1.2,
      height: 0.8,
      position: [1 + 2 * i, 1.2, 0.01],
    }),
  )
  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [level, wall, ...windows].map((n) => [n.id, n]),
  )
  return { nodes, level, wall, windows }
}

function load(nodes: Record<string, AnyNode>) {
  useScene.getState().setScene(nodes, ['level_1'])
  clearSceneHistory()
  return useScene.getState().nodes
}

test('nine height changes preserve individual sills, marks and poses in one reversible edit', () => {
  const original = load(fixture().nodes)
  const review = prepareOpeningEdits(original, edits)
  expect(review.canApply).toBe(true)
  expect(review.updates).toHaveLength(9)
  expect(useScene.getState().nodes).toBe(original)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(applyOpeningEdits(review, eligible)).toBeNull()
  const applied = useScene.getState().nodes
  windowIds.forEach((id, i) => {
    const node = applied[id] as WindowNode
    expect(node).toEqual({
      ...(original[id] as WindowNode),
      height: 1.6,
      position: [1 + 2 * i, 1.6, 0.01],
    })
    expect(openingSill(node, applied)).toBeCloseTo(0.8)
  })
  expect(useScene.getState().dirtyNodes.has('wall_1')).toBe(true)
  expect(applyOpeningEdits(review, eligible)).toBe('stale')
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.getState().nodes).toEqual(original)
  useScene.temporal.getState().redo()
  expect(useScene.getState().nodes).toEqual(applied)
  const reopened = load(JSON.parse(JSON.stringify(applied)))
  for (const id of windowIds) expect(reopened[id]).toEqual(applied[id])
})

test('a low wall end blocks the entire batch, requiring a fresh review for the subset', () => {
  const { nodes, wall } = fixture()
  nodes[wall.id] = { ...wall, endHeightOffset: -0.65 }
  const original = load(nodes)
  const review = prepareOpeningEdits(original, edits)
  expect(review.rows.filter((row) => row.issue)).toMatchObject([
    { id: 'window_9', issue: 'bounds' },
  ])
  expect(review.canApply).toBe(false)
  expect(applyOpeningEdits(review, eligible)).toBe('bounds')
  expect(useScene.getState().nodes).toBe(original)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(applyOpeningEdits(prepareOpeningEdits(original, edits.slice(0, 8)), eligible)).toBeNull()
  expect(useScene.getState().nodes.window_9).toEqual(original.window_9)
})

test('collision detection uses the final batch, including neighbours who move out of the way', () => {
  const { nodes, windows } = fixture()
  const widen = { id: 'window_2', width: 2.3 }
  expect(prepareOpeningEdits(nodes, [widen]).canApply).toBe(true)
  expect(
    prepareOpeningEdits(nodes, [widen, { id: 'window_3', width: 2.3 }]).rows.map((r) => r.issue),
  ).toEqual(['overlap', 'overlap'])
  const lift = { id: 'window_3', sill: 1.6 }
  const second = { id: 'window_2', width: 2.9 }
  nodes.window_1 = { ...windows[0]!, width: 1 }
  expect(prepareOpeningEdits(nodes, [second]).canApply).toBe(false)
  const reviewed = prepareOpeningEdits(nodes, [second, lift])
  expect(reviewed.canApply).toBe(true)
  expect(reviewed.rows[1]?.after?.position[1]).toBeCloseTo(2)
})

test('rechecks edit rights, scene changes, selection and history tracking before writing', () => {
  const nodes = load(fixture().nodes)
  const review = prepareOpeningEdits(nodes, edits)
  expect(applyOpeningEdits(review, new Set(windowIds.slice(1)))).toBe('stale')
  useScene.getState().setReadOnly(true)
  expect(applyOpeningEdits(review, eligible)).toBe('readOnly')
  useScene.getState().setReadOnly(false)
  useScene.temporal.getState().pause()
  try {
    expect(applyOpeningEdits(review, eligible)).toBe('locked')
  } finally {
    useScene.temporal.getState().resume()
  }
  useScene.getState().updateNode('wall_1', { height: 2 })
  expect(applyOpeningEdits(review, eligible)).toBe('stale')
  const replacement = prepareOpeningEdits(useScene.getState().nodes, [
    { id: 'window_1', height: 0.9 },
  ])
  useScene.getState().deleteNode('window_1')
  expect(applyOpeningEdits(replacement, eligible)).toBe('stale')
  expect(useScene.getState().nodes.window_2).toEqual(nodes.window_2)
})

test('invalid data, unsupported geometry and locked hosts never silently clamp or redirect an edit', () => {
  const { nodes, wall, windows } = fixture()
  const [edit] = edits
  for (const width of [NaN, Infinity, 0, -1, 0.1, 3]) {
    expect(prepareOpeningEdits(nodes, [{ id: 'window_1', width }]).canApply).toBe(false)
  }
  expect(prepareOpeningEdits(nodes, [edit!, edit!]).canApply).toBe(false)
  const secondOwner = { ...wall, id: 'wall_2' as const, children: [windows[0]!.id] }
  expect(prepareOpeningEdits({ ...nodes, wall_2: secondOwner }, edits).rows[0]?.issue).toBe(
    'unsupported',
  )
  for (const patch of [
    { metadata: { locked: true } },
    { curveOffset: 0.5 },
    { wallType: 'curtain' as const },
    { children: [] },
  ]) {
    expect(prepareOpeningEdits({ ...nodes, wall_1: { ...wall, ...patch } }, edits).canApply).toBe(
      false,
    )
  }
  for (const patch of [
    { wallId: 'wall_missing' },
    { visible: false },
    { openingShape: 'arch' as const },
    { corner: { end: 'end' as const, partnerId: 'window_2', post: 'none' as const } },
  ]) {
    expect(
      prepareOpeningEdits({ ...nodes, window_1: { ...windows[0]!, ...patch } }, edits).canApply,
    ).toBe(false)
  }
})

test('mixed unchanged and edited rows write only changed objects and preserve unrounded sills', () => {
  const { nodes, windows } = fixture()
  nodes.window_1 = { ...windows[0]!, height: 1.6, position: [1, 1.6, 0] }
  nodes.window_2 = { ...windows[1]!, height: 0.83453, position: [3, 1.45678, 0] }
  const review = prepareOpeningEdits(nodes, edits)
  expect(review.canApply).toBe(true)
  expect(review.updates).toHaveLength(8)
  expect(review.rows[0]?.issue).toBe('unchanged')
  expect(openingSill(review.rows[1]!.after!, nodes)).toBeCloseTo(1.45678 - 0.83453 / 2, 9)
})

test('door height tracks its floor and handle above a raised slab', () => {
  const { nodes, wall, level } = fixture()
  const door = DoorNode.parse({
    id: 'door_1',
    wallId: wall.id,
    parentId: wall.id,
    position: [1, 1, 0],
    height: 2,
    handleHeight: 0.9,
  })
  const slab = SlabNode.parse({
    id: 'slab_1',
    parentId: level.id,
    elevation: 0.25,
    polygon: [
      [-1, -1],
      [19, -1],
      [19, 1],
      [-1, 1],
    ],
  })
  delete nodes.window_1
  nodes[door.id] = door
  nodes[slab.id] = slab
  nodes[level.id] = { ...level, children: [wall.id, slab.id] }
  nodes[wall.id] = { ...wall, children: [door.id, ...windowIds.slice(1)], supportSlabId: slab.id }
  const original = load(nodes)
  for (const patch of [{ width: 0.4 }, { height: 0.8 }]) {
    expect(prepareOpeningEdits(original, [{ id: door.id, ...patch }]).rows[0]?.issue).toBe(
      'invalid',
    )
  }
  const review = prepareOpeningEdits(original, [{ id: door.id, height: 2.4, width: 1.1 }])
  expect(review.canApply).toBe(true)
  expect(applyOpeningEdits(review, new Set([door.id]))).toBeNull()
  const changed = useScene.getState().nodes[door.id] as DoorNode
  expect(changed.handleHeight).toBeCloseTo(1.08)
  expect(changed.position).toEqual([1, 1.2, 0])
  expect(changed.width).toBe(1.1)
  expect(openingSill(changed, useScene.getState().nodes)).toBeCloseTo(0)
})

test('ground is a valid support, while unresolved siblings or supports cannot be checked', () => {
  const { nodes, wall } = fixture()
  const withWall = (patch: Partial<WallNode>) =>
    prepareOpeningEdits({ ...nodes, wall_1: { ...wall, ...patch } }, edits)
  expect(withWall({ supportSlabId: 'ground' }).canApply).toBe(true)
  expect(withWall({ supportSlabId: 'slab_removed' }).canApply).toBe(false)
  expect(withWall({ children: [...wall.children, 'door_missing'] }).canApply).toBe(false)
})

function splitFloor(supportSlabId: string, x: number) {
  const slab = (id: string, left: number, right: number, elevation: number) =>
    SlabNode.parse({
      id,
      parentId: 'level_sill',
      polygon: [
        [left, -4],
        [right, -4],
        [right, 4],
        [left, 4],
      ],
      elevation,
    })
  const wall = WallNode.parse({
    id: 'wall_sill',
    parentId: 'level_sill',
    start: [5, 4],
    end: [-5, 4],
    thickness: 0.2,
    height: 3,
    children: ['window_sill'],
    supportSlabId,
  })
  const window = WindowNode.parse({
    id: 'window_sill',
    parentId: wall.id,
    wallId: wall.id,
    position: [x, 0.5, 0],
    width: 2,
    height: 1,
  })
  const nodes: Record<string, AnyNode> = {
    level_sill: LevelNode.parse({
      id: 'level_sill',
      children: ['slab_house', 'slab_garage', wall.id],
    }),
    slab_house: slab('slab_house', -5, 0, 0.4),
    slab_garage: slab('slab_garage', 0, 5, -0.2),
    [wall.id]: wall,
    [window.id]: window,
  }
  return { nodes, window }
}

test('raising a window off a higher floor resolves its new sill from the wall support', () => {
  const { nodes, window } = splitFloor('slab_garage', 8)
  expect(openingSill(window, nodes)).toBeCloseTo(0.6)
  const review = prepareOpeningEdits(nodes, [{ id: window.id, sill: 1 }])
  expect(review.canApply).toBe(true)
  expect(openingSill(review.rows[0]!.after!, nodes)).toBeCloseTo(1)
  expect(review.rows[0]!.after!.position[1]).toBeCloseTo(1.5)
})

test('a window over a sunken floor preserves a negative sill, but cannot go below the wall', () => {
  const { nodes, window } = splitFloor('slab_house', 2)
  expect(openingSill(window, nodes)).toBeCloseTo(-0.6)
  const review = prepareOpeningEdits(nodes, [{ id: window.id, height: 1.3 }])
  expect(review.canApply).toBe(true)
  expect(openingSill(review.rows[0]!.after!, nodes)).toBeCloseTo(-0.6)
  expect(prepareOpeningEdits(nodes, [{ id: window.id, sill: -0.7 }]).rows[0]?.issue).toBe('bounds')
})

test('invalid wall coordinates never admit edits', () => {
  const { nodes, wall } = fixture()
  nodes[wall.id] = { ...wall, end: [Number.NaN, 0] }
  expect(prepareOpeningEdits(nodes, edits).canApply).toBe(false)
})

test('a locked building and broken ancestry block edits', () => {
  const { nodes, level } = fixture()
  const building = BuildingNode.parse({ id: 'building_1', children: [level.id] })
  nodes[level.id] = { ...level, parentId: building.id }
  const check = (patch: Partial<BuildingNode>) =>
    prepareOpeningEdits({ ...nodes, [building.id]: { ...building, ...patch } }, edits)
  expect(check({ metadata: { locked: true } }).rows[0]?.issue).toBe('locked')
  expect(check({ visible: false }).canApply).toBe(false)
  expect(check({ children: [] }).canApply).toBe(false)
  expect(check({ parentId: 'site_missing' }).canApply).toBe(false)
  expect(check({}).canApply).toBe(true)
})

test('an unrelated history draft or live gesture must finish before a batch can commit', () => {
  const original = load(fixture().nodes)
  const review = prepareOpeningEdits(original, edits)
  const end = beginSceneHistoryDraft('window_draft', null)
  try {
    expect(applyOpeningEdits(review, eligible)).toBe('locked')
  } finally {
    end()
  }
  const gesture = beginGesture({ kind: 'test', onCancel: () => {} })
  try {
    expect(applyOpeningEdits(review, eligible)).toBe('locked')
  } finally {
    gesture.end()
  }
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(applyOpeningEdits(review, eligible)).toBeNull()
})

test('a declined store write cannot be reported as an applied batch', () => {
  const original = load(fixture().nodes)
  const review = prepareOpeningEdits(original, edits)
  const ignore = spyOn(useScene.getState(), 'updateNodes').mockImplementation(() => {})
  try {
    expect(applyOpeningEdits(review, eligible)).toBe('stale')
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  } finally {
    ignore.mockRestore()
  }
})

test('hiding the site boundary does not lock visible buildings', () => {
  const { nodes, level } = fixture()
  const building = BuildingNode.parse({
    id: 'building_1',
    parentId: 'site_1',
    children: [level.id],
  })
  const site = SiteNode.parse({ id: 'site_1', visible: false, children: [building.id] })
  nodes[level.id] = { ...level, parentId: building.id }
  nodes[building.id] = building
  nodes[site.id] = site
  expect(prepareOpeningEdits(nodes, edits).canApply).toBe(true)
  nodes[site.id] = { ...site, metadata: { locked: true } }
  expect(prepareOpeningEdits(nodes, edits).canApply).toBe(false)
})

test('a raised slab cannot force the stored sill below the wall when floor anchoring switches on', () => {
  const { nodes, window } = splitFloor('slab_garage', 8)
  nodes[window.id] = { ...window, position: [8, 1.5, 0] }
  for (const sill of [0, 0.005]) {
    const review = prepareOpeningEdits(nodes, [{ id: window.id, sill }])
    expect(review.rows[0]?.issue).toBe('bounds')
    expect(review.updates).toHaveLength(0)
  }
  expect(prepareOpeningEdits(nodes, [{ id: window.id, sill: 0.8 }]).canApply).toBe(true)
})
