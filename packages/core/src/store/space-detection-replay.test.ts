import { afterEach, expect, spyOn, test } from 'bun:test'
import * as roomGraph from '../lib/room-graph'
import { RoomTopologyIndex } from '../lib/room-topology-index'
import { initSpaceDetectionSync, type Space } from '../lib/space-detection'
import { type AnyNode, type AnyNodeId, ItemNode, LevelNode, WallNode } from '../schema'
import useScene, { clearSceneHistory } from './use-scene'

const saved = useScene.getState()
const cleanup: Array<() => void> = []
globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
  useScene.setState(saved, true)
  clearSceneHistory()
})

function fixture() {
  const levels = [LevelNode.parse({ id: 'level_first' }), LevelNode.parse({ id: 'level_other' })]
  const nodes: Record<AnyNodeId, AnyNode> = {}
  for (const level of levels) {
    const points = [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ] as [number, number][]
    const walls = points.map((start, i) =>
      WallNode.parse({
        id: `wall_${level.id}_${i}`,
        parentId: level.id,
        start,
        end: points[(i + 1) % 4],
      }),
    )
    level.children = walls.map((wall) => wall.id)
    for (const node of [level, ...walls]) nodes[node.id] = node
  }
  const item = ItemNode.parse({
    id: 'item_move',
    parentId: levels[0]!.id,
    asset: { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' },
  })
  nodes[item.id] = item
  levels[0]!.children.push(item.id)
  useScene.setState({
    nodes,
    rootNodeIds: levels.map((level) => level.id),
    collections: {},
    materials: {},
    readOnly: false,
  })
  clearSceneHistory()
  const detect = spyOn(roomGraph, 'extractRooms')
  cleanup.push(() => detect.mockRestore())
  let spaces: Record<string, Space> = {}
  let publishes = 0
  cleanup.push(
    initSpaceDetectionSync(useScene, {
      getState: () => ({
        spaces,
        setSpaces: (next: typeof spaces) => {
          spaces = next
          publishes++
        },
      }),
    }),
  )
  useScene.getState().updateNode(levels[0]!.children[0]!, { thickness: 0.3 })
  clearSceneHistory()
  const rebuild = spyOn(RoomTopologyIndex.prototype, 'rebuildLevel')
  cleanup.push(() => rebuild.mockRestore())
  return { levels, item, rebuild, detect, spaces: () => spaces, publishes: () => publishes }
}

test('undo and redo rebuild a changed level once and retain spaces on untouched levels', () => {
  const f = fixture()
  const wallId = f.levels[0]!.children[0]!
  useScene.getState().updateNode(wallId, { thickness: 0.4 })
  const otherSpaces = Object.values(f.spaces()).filter((space) => space.levelId === f.levels[1]!.id)
  expect(otherSpaces).toHaveLength(1)
  for (const replay of [
    () => useScene.temporal.getState().undo(),
    () => useScene.temporal.getState().redo(),
  ]) {
    f.rebuild.mockClear()
    f.detect.mockClear()
    const publishes = f.publishes()
    replay()
    expect(f.rebuild.mock.calls.map(([level]) => level)).toEqual([f.levels[0]!.id])
    expect(f.publishes() - publishes).toBe(1)
    expect(f.detect).toHaveBeenCalledTimes(1)
    for (const space of otherSpaces) expect(f.spaces()[space.id]).toBe(space)
  }
})

test('item moves and wall/slab names undo/redo do not rebuild or republish spaces', () => {
  const f = fixture()
  const slab = useScene.document.byKind('slab')[0]!
  expect(slab).toBeDefined()
  for (const [editedId, edit] of [
    [f.item.id, () => useScene.getState().updateNode(f.item.id, { position: [3, 0, 2] })],
    [slab.id, () => useScene.getState().updateNode(slab.id, { name: 'Renamed' })],
    [
      f.levels[0]!.children[0]!,
      () => useScene.getState().updateNode(f.levels[0]!.children[0]!, { name: 'Renamed' }),
    ],
  ] as const) {
    edit()
    const spaces = f.spaces(),
      publishes = f.publishes()
    const before = useScene.document.view().nodes
    f.rebuild.mockClear()
    f.detect.mockClear()
    for (const replay of [
      () => useScene.temporal.getState().undo(),
      () => useScene.temporal.getState().redo(),
    ]) {
      replay()
      expect(f.rebuild).not.toHaveBeenCalled()
      expect(f.detect).not.toHaveBeenCalled()
      expect(f.publishes()).toBe(publishes)
      expect(f.spaces()).toBe(spaces)
      for (const node of Object.values(before)) {
        if (node.id === editedId) continue
        expect(useScene.document.get(node.id)).toBe(node)
      }
    }
  }
})

test('multi-step replay detects only the final committed topology once', () => {
  const f = fixture()
  const wallId = f.levels[0]!.children[0]!
  useScene.getState().updateNode(wallId, { thickness: 0.4 })
  useScene.getState().updateNode(wallId, { thickness: 0.5 })
  for (const replay of [
    () => useScene.temporal.getState().undo(2),
    () => useScene.document.history.redo(2),
  ]) {
    f.rebuild.mockClear()
    f.detect.mockClear()
    const publishes = f.publishes()
    replay()
    expect(f.rebuild.mock.calls.map(([level]) => level)).toEqual([f.levels[0]!.id])
    expect(f.detect).toHaveBeenCalledTimes(1)
    expect(f.publishes() - publishes).toBe(1)
  }
})
