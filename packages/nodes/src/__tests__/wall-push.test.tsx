import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  initializeWallLayout,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import {
  getActiveRoomHandleDrag,
  runFloorplanRoomPush,
  useRoomHandleDrag,
  type WallPushSpan,
} from '../../../editor/src/lib/room-handle-drag'
import { installImmediateAnimationFrames } from '../../../editor/src/test-utils/immediate-animation-frames'
import { storey } from './drawn-views'
import { checkReleaseNow, detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'

// The arrows beside a wall push it by the rules a wall carried by hand has.

type At = [number, number]
const wall = (id: string, start: At, end: At, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end, ...extra })
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const line = (id: string) => {
  const { start, end } = nodes()[`wall_${id}`] as WallNode
  return [start, end].map((point) => point.map((v) => Math.round(v * 1e4) / 1e4 + 0))
}
const steps = () => useScene.temporal.getState().pastStates.length
const update = (id: string, data: object) =>
  useScene.getState().updateNode(id as AnyNodeId, data as Partial<AnyNode>)

let stop = () => {}
let restoreFrames = () => {}
installEditorScene()
beforeEach(() => {
  restoreFrames = installImmediateAnimationFrames()
})
afterEach(() => {
  getActiveRoomHandleDrag()?.cancel()
  stop()
  stop = () => {}
  restoreFrames()
  useLiveNodeOverrides.getState().clearAll()
})

const seed = (own: WallNode[], extra: AnyNode[] = []) => {
  storey([], '2d')
  stop = detectRooms()
  initializeWallLayout(own)
  useScene.getState().applyNodeChanges({
    create: [...own, ...extra].map((node) => ({
      node,
      parentId: (node.parentId ?? level.id) as AnyNodeId,
    })),
  })
  useScene.temporal.getState().clear()
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.setState({ gridSnapStep: 0.5 })
}

const send = (type: string, x: number, z: number) =>
  window.dispatchEvent(
    Object.assign(new Event(type, { bubbles: true }), {
      pointerId: 1,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      clientX: x,
      clientY: z,
    }),
  )
/** Takes the arrow beside a stretch of a wall. */
const press = (id: string, outward: At, from: At, span: Partial<WallPushSpan> = {}) =>
  runFloorplanRoomPush({
    handle: {
      key: id,
      wallId: `wall_${id}`,
      t0: 0,
      t1: 1,
      ...span,
      position: from,
      outward,
      line: from[0] * outward[0] + from[1] * outward[1],
      height: 1,
    } as never,
    levelId: level.id,
    press: { clientX: from[0], clientY: from[1] },
    toPlan: (x, y) => [x, y],
  })
const release = (x: number, z: number) => checkReleaseNow(() => send('pointerup', x, z))
const message = () => {
  const { drag } = useRoomHandleDrag.getState()
  return drag?.kind === 'push' ? drag.message : undefined
}

/** Two halves of one side, an inner wall between them. */
const halves = () => [
  wall('left', [0, 8], [4, 8]),
  wall('right', [4, 8], [10, 8]),
  wall('east', [10, 8], [10, 0]),
  wall('south', [10, 0], [4, 0]),
  wall('southleft', [4, 0], [0, 0]),
  wall('west', [0, 0], [0, 8]),
  wall('inner', [4, 0], [4, 8]),
]

describe('an arrow beside a wall', () => {
  test('pushes half a side out and back in, and the jog it made is gone', () => {
    seed(halves())
    const before = Object.keys(nodes()).sort()
    press('left', [0, 1], [2, 8])
    send('pointermove', 2, 9)
    release(2, 9)
    expect(line('left')).toEqual([
      [0, 9],
      [4, 9],
    ])
    expect(steps()).toBe(1)
    press('left', [0, 1], [2, 9])
    send('pointermove', 2, 8)
    release(2, 8)
    expect(line('left')).toEqual([
      [0, 8],
      [4, 8],
    ])
    expect(Object.values(nodes()).filter(({ type }) => type === 'wall')).toHaveLength(7)
    expect(Object.keys(nodes())).toHaveLength(before.length)
  })

  test('says which wall is there, and writes nothing', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [1, 2], [3, 2], { name: 'Chimney wall' })])
    const before = nodes()
    press('a', [0, 1], [2, 0])
    send('pointermove', 2, 2)
    expect(message()).toBe('Chimney wall is already there.')
    release(2, 2)
    expect(nodes()).toBe(before)
  })

  test('shows what someone else changed before it writes it', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [6, -3], [6, 3], { name: 'Far wall' })])
    press('a', [0, 1], [2, 0])
    send('pointermove', 2, 2)
    update('wall_b', { start: [4, 2], end: [4, 5] })
    const before = nodes()
    release(2, 2)
    expect(nodes()).toBe(before)
    expect(getActiveRoomHandleDrag()).not.toBeNull()
    // It stays in hand: the next click puts it down.
    send('pointerdown', 2, 2)
    release(2, 2)
    expect((nodes().wall_a as WallNode).links).toMatchObject([{ port: 'end', target: 'wall_b' }])
  })

  test('a stretch of it goes alone, what the rest carries staying where it is', () => {
    const door = DoorNode.parse({
      id: 'door_a',
      parentId: 'wall_a',
      wallId: 'wall_a',
      position: [7, 1.05, 0],
    })
    seed([wall('a', [0, 0], [8, 0])], [door])
    press('a', [0, 1], [2, 0], { t0: 0, t1: 0.5 })
    send('pointermove', 2, 1)
    release(2, 1)
    const { parentId, position } = nodes().door_a as DoorNode
    const host = nodes()[parentId!] as WallNode
    expect(host.start[0] + position[0]).toBeCloseTo(7, 6)
    expect(host.start[1]).toBe(0)
    const walls = Object.values(nodes()).filter((n) => n.type === 'wall') as unknown as WallNode[]
    expect(walls.map(({ start, end }) => [...start, ...end].join()).sort()).toEqual([
      '0,1,4,1',
      '4,0,4,1',
      '4,0,8,0',
    ])
    expect(steps()).toBe(1)
  })
})
