import { afterEach, beforeEach, expect, test } from 'bun:test'
import { LevelNode, useScene, WallNode } from '@pascal-app/core'
import useEditor from '../store/use-editor'
import { holdMovePress, holdPlanDrag, onPlacementDragEnd } from './placement-drag-release'
import { applySceneGraphToEditor } from './scene'

const saved = Object.getOwnPropertyDescriptor(globalThis, 'window')
const level = LevelNode.parse({ id: 'level_a', children: ['wall_a'] })
const wall = WallNode.parse({ id: 'wall_a', parentId: level.id, start: [0, 0], end: [4, 0] })
let page: EventTarget
let log: string[]
beforeEach(() => {
  page = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: page })
  log = []
  useScene.getState().setScene({ [level.id]: level, [wall.id]: wall }, [level.id])
  useEditor.getState().setMovingNode(wall)
  useEditor.getState().setPlacementDragMode(true, { pointerId: 1, button: 0 })
})
afterEach(() => {
  useEditor.getState().setMovingNode(null)
  if (saved) Object.defineProperty(globalThis, 'window', saved)
  else Reflect.deleteProperty(globalThis, 'window')
})
/** The plan's own element, or what is in no page. */
const PLAN = { closest: (what: string) => (what.includes('floorplan') ? {} : null) }
const release = async (over?: object) => {
  const event = Object.assign(new Event('pointerup', { cancelable: true }), {
    pointerId: 1,
    button: 0,
  })
  if (over) Object.defineProperty(event, 'target', { value: over })
  page.dispatchEvent(event)
  await new Promise((resolve) => setTimeout(resolve, 5))
}
const mover = (name: string) =>
  onPlacementDragEnd(
    () => log.push(`${name} put down`),
    () => log.push(`${name} called off`),
  )
const pickUp = () => holdMovePress({ press: { pointerId: 1, button: 0 } as never })

test('the mover that came first puts it down, whether or not another came or went', async () => {
  pickUp()
  const first = mover('first')
  const second = mover('second')
  second()
  await release()
  expect(log).toEqual(['first put down'])
  first()
})

test('once the first has gone, the other holds it', async () => {
  pickUp()
  const first = mover('first')
  mover('second')
  first()
  await release()
  expect(log).toEqual(['second put down'])
})

test('a scene that is loaded calls off what is dragged, and is what stands afterwards', async () => {
  const held = pickUp()
  mover('first')
  const other = LevelNode.parse({ id: 'level_b' })
  applySceneGraphToEditor({ nodes: { [other.id]: other }, rootNodeIds: [other.id] } as never)
  expect(held.active).toBe(false)
  expect(log).toEqual(['first called off'])
  expect(Object.keys(useScene.getState().nodes)).toEqual([other.id])
  await release()
  expect(log).toEqual(['first called off'])
})

for (const first of ['3D mover', 'plan'] as const)
  test(`a press the movers hold goes back with the last of them, the ${first} leaving first`, async () => {
    const leave = { '3D mover': mover('3D mover'), plan: holdPlanDrag() }
    const last = first === 'plan' ? '3D mover' : 'plan'
    leave[first]()
    expect(useScene.hasPendingDrafts()).toBe(true)
    leave[first]()
    expect(useScene.hasPendingDrafts()).toBe(true)
    leave[last]()
    expect(useScene.hasPendingDrafts()).toBe(false)
  })

test('of two movers that hold a press, the one that is left hears its release', async () => {
  const first = mover('first')
  const second = mover('second')
  first()
  expect(useScene.hasPendingDrafts()).toBe(true)
  await release()
  expect(log).toEqual(['second put down'])
  expect(useEditor.getState().placementDragMode).toBe(false)
  expect(useScene.hasPendingDrafts()).toBe(false)
  second()
})

test('over the plan the plan puts it down, for as long as its mover is there', async () => {
  pickUp()
  const last = mover('3D mover')
  const plan = holdPlanDrag()
  const second = holdPlanDrag()
  second()
  await release(PLAN)
  expect(log).toEqual([])
  plan()
  last()

  useEditor.getState().setPlacementDragMode(true, { pointerId: 1, button: 0 })
  pickUp()
  mover('3D mover')
  holdPlanDrag()()
  await release(PLAN)
  expect(log).toEqual(['3D mover put down'])
})
