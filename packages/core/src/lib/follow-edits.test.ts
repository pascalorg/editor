import { afterEach, expect, test } from 'bun:test'
import { WallNode } from '../schema'
import { pauseSceneHistory, resumeSceneHistory } from '../store/history-control'
import useScene, { applySceneSnapshot } from '../store/use-scene'
import { followEdits } from './follow-edits'

const wall = WallNode.parse({ id: 'wall_a', start: [0, 0], end: [4, 0] })
const old = useScene.getState()
let stop = () => {}
afterEach(() => {
  stop()
  useScene.setState(old, true)
})
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))
const name = (value: string) => useScene.getState().updateNode(wall.id, { name: value })
function start(delay = 0) {
  useScene.getState().setScene({ [wall.id]: wall }, [wall.id])
  const ran: object[] = []
  stop = followEdits({ delay, follows: () => true, run: (token) => ran.push(token) })
  return ran
}
/** Somebody else's change, brought in as a host brings it in. */
function peer(survives = true, again = false) {
  const token = useScene.editToken()
  const state = useScene.getState()
  applySceneSnapshot(
    {
      nodes: { ...state.nodes, [wall.id]: { ...state.nodes[wall.id]!, visible: false } },
      rootNodeIds: state.rootNodeIds,
      collections: state.collections,
      materials: state.materials,
      installedPlugins: state.installedPlugins,
    },
    { origin: 'host' },
  )
  if (survives) useScene.resumeEdit(token, again)
}

test('follows an edit once, and only the newest of two', async () => {
  const ran = start()
  name('A')
  name('B')
  await tick()
  expect(ran).toEqual([useScene.editToken()])
  useScene.amendHistory(() => name('C'), true)
  await tick()
  expect(ran.length).toBe(1)
})
test('another person’s change neither ends nor repeats the work', async () => {
  const ran = start(10)
  name('A')
  peer()
  await tick(20)
  expect(ran).toEqual([useScene.editToken()])
  peer()
  await tick(20)
  expect(ran.length).toBe(1)
})
test('the work runs again when its edit was done again, and ends with it', async () => {
  const ran = start()
  name('A')
  await tick()
  peer(true, true)
  await tick()
  expect(ran.length).toBe(2)
  peer(false)
  name('B')
  peer(false)
  await tick()
  expect(ran.length).toBe(2)
})
test('a scene that cannot be written yet delays the work', async () => {
  const ran = start()
  name('A')
  pauseSceneHistory(useScene)
  await tick(20)
  expect(ran.length).toBe(0)
  resumeSceneHistory(useScene)
  await tick(80)
  expect(ran.length).toBe(1)
})
