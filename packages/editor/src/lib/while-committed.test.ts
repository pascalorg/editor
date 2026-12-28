import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { whileCommitted } from './while-committed'

const level = LevelNode.parse({ id: 'level_w', parentId: 'building_w' })
const building = BuildingNode.parse({ id: 'building_w', children: [level.id] })
const wall = WallNode.parse({ id: 'wall_w', parentId: level.id, start: [0, 0], end: [2, 0] })
const open = () => {
  const nodes = { [building.id]: building, [level.id]: { ...level, children: [wall.id] } }
  useScene.getState().setScene({ ...nodes, [wall.id]: wall } as never, [building.id as AnyNodeId])
}
const store = () => useLiveNodeOverrides.getState()
const drawn = () => useLiveNodeOverrides.drawn.getState().overrides.has(wall.id)
const inHand = () => store().set(wall.id as AnyNodeId, { end: [3, 0] })
afterEach(() => store().clearAll())

test('what is picked up while a picture is stored is drawn', async () => {
  open()
  let stored = () => {}
  const shot = whileCommitted((taken) => {
    inHand()
    expect(drawn()).toBe(false)
    taken()
    return new Promise<void>((resolve) => {
      stored = resolve
    })
  })
  await Promise.resolve()
  expect(drawn()).toBe(true)
  stored()
  await shot
})

test('what is asked of one scene is not taken of the next', async () => {
  open()
  inHand()
  let ran = false
  const shot = whileCommitted(async () => {
    ran = true
  })
  open()
  await expect(shot).rejects.toThrow('The scene changed')
  expect(ran).toBe(false)
})

test('a scene opened before the copy is made refuses it', async () => {
  open()
  const shot = whileCommitted(async (taken) => {
    open()
    taken()
  })
  await expect(shot).rejects.toThrow('The scene changed')
  inHand()
  expect(drawn()).toBe(true)
})

test('while a picture is taken, the stores that undo and other edits read say what is in hand', async () => {
  open()
  inHand()
  const release = useScene.document.transient.hold()
  expect(drawn()).toBe(false)
  expect(store().overrides.has(wall.id)).toBe(true)
  release()
  expect(drawn()).toBe(true)
})
