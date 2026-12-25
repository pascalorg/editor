import { afterEach, expect, test } from 'bun:test'
import {
  getWallBodyLine,
  ItemNode,
  initializeWallLayout,
  LevelNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { declareRoomKinds } from '../../lib/__fixtures__/declared-room-kinds'
import { placeOnSurface } from '../../lib/placement-family'
import { wallPushHandles } from '../../lib/room-handle-drag'
import { duplicateNodesToLevel } from '../../lib/scene-clipboard'
import { groupPlanner } from './group-edit'

declareRoomKinds()

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}
const original = useScene.getState()
afterEach(() => useScene.setState(original))
const wall = () =>
  WallNode.parse({ start: [0, 0], end: [4, 0], thickness: 0.2, justification: 'a' })

test('3D side handles follow the actual faces of a justified wall', () => {
  const w = wall()
  const handles = wallPushHandles(w, {})
  expect(handles[0]!.position[1]).toBeCloseTo(0.47)
  expect(handles[1]!.position[1]).toBeCloseTo(-0.33)
  const opposite = wallPushHandles({ ...w, justification: 'b' }, {})
  expect(opposite[0]!.position[1]).toBeCloseTo(0.33)
  expect(opposite[1]!.position[1]).toBeCloseTo(-0.47)
})

const onLevel = () => {
  const level = LevelNode.parse({})
  return { level, w: { ...wall(), parentId: level.id } as WallNode }
}
/** Where a group with these ids takes a wall: turned about `pivot`, then carried. */
const taken =
  (ids: string[], level: LevelNode, own: WallNode[], pivot: [number, number] = [0, 0]) =>
  (target: WallNode, turn: number, by: [number, number]) => {
    const nodes = Object.fromEntries([level, ...own].map((node) => [node.id, node]))
    const { writes } = groupPlanner({ ids, levelId: level.id, pivot })(nodes, { turn, by })
    return { ...target, ...writes.find(([id]) => id === target.id)?.[1] } as WallNode
  }

test('group rotation and translation preserve wall orientation and carry the body rigidly', () => {
  const { level, w } = onLevel()
  const at = taken([w.id], level, [w])
  const rotated = at(w, Math.PI, [0, 0])
  expect(rotated.justification).toBe('a')
  expect(getWallBodyLine(rotated).start.y).toBeCloseTo(-0.1)
  expect(getWallBodyLine(rotated).end.x).toBeCloseTo(-4)
  const moved = at(w, 2 * Math.PI, [2, 3])
  const { start, end } = getWallBodyLine(moved)
  for (const [value, wanted] of [
    [start.x, 2],
    [start.y, 3.1],
    [end.x, 6],
    [end.y, 3.1],
  ] as const)
    expect(value).toBeCloseTo(wanted, 9)
})

test('clipboard duplicate preserves justification and endpoint order', () => {
  const level = LevelNode.parse({})
  const w = { ...wall(), parentId: level.id }
  useScene.setState({
    nodes: { [level.id]: { ...level, children: [w.id] }, [w.id]: w },
    rootNodeIds: [level.id],
  })
  const result = duplicateNodesToLevel([w.id], level.id)!
  const duplicate = useScene.getState().nodes[result.pastedIds[0]!] as WallNode
  expect(duplicate.justification).toBe('a')
  expect(getWallBodyLine(duplicate)).toEqual(getWallBodyLine(w))
})

for (const feature of ['a', 'b'] as const)
  test(`surface placement follows justified wall face ${feature}`, () => {
    const w = wall()
    const item = ItemNode.parse({
      parentId: w.id,
      asset: {
        id: 'test',
        name: 'test',
        category: 'test',
        thumbnail: '/test.png',
        src: '/test.glb',
        dimensions: [0.5, 0.5, 0.2],
      },
    })
    const result = placeOnSurface(
      item,
      {
        family: 'place-on-surface',
        options: { surfaces: ['wall'], pose: 'normal', parent: 'host' },
      },
      { host: w, feature, point: [1, 1, 0], parentId: null, gridStep: 0, view: '3d' },
      { [w.id]: w },
    )
    expect((result.node as ItemNode).position[2]).toBeCloseTo(feature === 'a' ? 0.2 : 0)
  })

test('group linked endpoint crossing and snapshot reseeding keep stored orientation', () => {
  const level = LevelNode.parse({})
  const selected = { ...wall(), parentId: level.id }
  const linked = WallNode.parse({
    parentId: level.id,
    start: [4, 0],
    end: [6, 0],
    thickness: 0.2,
    justification: 'a',
  })
  initializeWallLayout([selected, linked])
  // Turned about the end it shares, then carried past the other end of the wall joined there.
  const at = taken([selected.id], level, [selected, linked], [4, 0])
  const moved = at(linked, 0, [0, 1])
  expect(moved.justification).toBe('a')
  expect(getWallBodyLine(moved).start.y).toBeCloseTo(0.1)
  const reseeded = at(linked, Math.PI, [4, 0])
  expect(reseeded.justification).toBe('a')
  expect(getWallBodyLine(reseeded).start.y).toBeCloseTo(-0.1)
})
