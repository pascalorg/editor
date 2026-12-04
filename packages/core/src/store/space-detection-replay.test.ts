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
const undo = () => useScene.temporal.getState().undo()
const redo = () => useScene.temporal.getState().redo()
const asset = { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' }
const corners = [0, 4, 4, 0].map((x, i) => [x, i < 2 ? 0 : 4])
/** Two closed rooms on separate levels, an item on the first, and spied space detection. */
function fixture() {
  const levels = [LevelNode.parse({ id: 'level_first' }), LevelNode.parse({ id: 'level_other' })]
  const nodes: Record<AnyNodeId, AnyNode> = {}
  for (const level of levels) {
    const walls = corners.map((start, i) =>
      WallNode.parse({
        id: `wall_${level.id}_${i}`,
        parentId: level.id,
        start,
        end: corners[(i + 1) % 4],
      }),
    )
    level.children = walls.map((wall) => wall.id)
    for (const node of [level, ...walls]) nodes[node.id] = node
  }
  const item = ItemNode.parse({ id: 'item_move', parentId: levels[0]!.id, asset })
  nodes[item.id] = item
  levels[0]!.children.push(item.id)
  const rootNodeIds = levels.map((level) => level.id)
  useScene.setState({ nodes, rootNodeIds, collections: {}, materials: {}, readOnly: false })
  clearSceneHistory()
  const detect = spyOn(roomGraph, 'extractRooms')
  const holder = { spaces: {} as Record<string, Space>, publishes: 0 }
  const setSpaces = (next: Record<string, Space>) =>
    Object.assign(holder, { spaces: next, publishes: holder.publishes + 1 })
  cleanup.push(
    () => detect.mockRestore(),
    initSpaceDetectionSync(useScene, { getState: () => ({ spaces: holder.spaces, setSpaces }) }),
  )
  const wallId = levels[0]!.children[0]!
  useScene.getState().updateNode(wallId, { thickness: 0.3 })
  clearSceneHistory()
  const rebuild = spyOn(RoomTopologyIndex.prototype, 'rebuildLevel')
  cleanup.push(() => rebuild.mockRestore())
  /** Runs `replay` and returns the rebuilt levels, extraction count and publication count. */
  const measure = (replay: () => void) => {
    rebuild.mockClear()
    detect.mockClear()
    const publishes = holder.publishes
    replay()
    const rebuilt = rebuild.mock.calls.map(([level]) => level)
    return [rebuilt, detect.mock.calls.length, holder.publishes - publishes]
  }
  return { levels, item, wallId, holder, measure }
}

test('single and multi-step replays rebuild the changed level once and keep other spaces', () => {
  const { levels, wallId, holder, measure } = fixture()
  useScene.getState().updateNode(wallId, { thickness: 0.4 })
  const other = Object.values(holder.spaces).filter((space) => space.levelId === levels[1]!.id)
  expect(other).toHaveLength(1)
  useScene.getState().updateNode(wallId, { thickness: 0.5 })
  for (const replay of [
    undo,
    redo,
    () => useScene.temporal.getState().undo(2),
    () => useScene.document.history.redo(2),
  ]) {
    expect(measure(replay)).toEqual([[levels[0]!.id], 1, 1])
    for (const space of other) expect(holder.spaces[space.id]).toBe(space)
  }
})
test('item moves and wall/slab names undo/redo do not rebuild or republish spaces', () => {
  const { item, wallId, holder, measure } = fixture()
  const slab = useScene.document.byKind('slab')[0]!
  expect(slab).toBeDefined()
  for (const [editedId, data] of [
    [item.id, { position: [3, 0, 2] }],
    [slab.id, { name: 'Renamed' }],
    [wallId, { name: 'Renamed' }],
  ] as const) {
    useScene.getState().updateNode(editedId, data)
    const spaces = holder.spaces
    const before = useScene.document.view().nodes
    for (const replay of [undo, redo]) {
      expect(measure(replay)).toEqual([[], 0, 0])
      expect(holder.spaces).toBe(spaces)
      for (const node of Object.values(before))
        if (node.id !== editedId) expect(useScene.document.get(node.id)).toBe(node)
    }
  }
})
