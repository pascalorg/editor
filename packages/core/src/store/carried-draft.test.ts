import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNodeId, LevelNode, WallNode } from '../schema'
import type { SceneMaterial } from '../schema/scene-material'
import { type SceneCommit, subscribeSceneCommits } from './history-control'
import { acquireSceneInteraction } from './history-drafts'
import useScene, {
  applySceneSnapshot,
  carrySceneDraft,
  clearSceneHistory,
  getSceneDocument,
} from './use-scene'

const level = LevelNode.parse({ id: 'level_carry', children: ['wall_here'] })
const wall = (id: string, z: number, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start: [0, z], end: [4, z], ...extra })
const marble = {
  id: 'mat_marble',
  name: 'Marble',
  material: { properties: { color: '#cccccc' } },
} as unknown as SceneMaterial
const scene = () => useScene.getState()
const steps = () => useScene.temporal.getState().pastStates.length
const copy = wall('copy', 2, { slots: { interior: 'scene:mat_marble' } })

let commits: SceneCommit[] = []
let stop = () => {}
beforeEach(() => {
  const here = wall('here', 0)
  scene().setScene({ [level.id]: level, [here.id]: here }, [level.id])
  clearSceneHistory()
  commits = []
  stop = subscribeSceneCommits((commit) => commits.push(commit))
})
afterEach(() => stop())

const carry = () =>
  carrySceneDraft(() => {
    scene().addSceneMaterial(marble)
    scene().applyNodeChanges({
      create: [{ node: copy, parentId: level.id }],
      update: [{ id: 'wall_here' as AnyNodeId, data: { name: 'Changed beside it' } }],
    })
  })

test('what is carried is on screen and nowhere else, with what it brought and changed', () => {
  const before = structuredClone(getSceneDocument())
  const carried = carry()
  expect(scene().nodes[copy.id]).toBeDefined()
  expect(scene().materials[marble.id]).toBeDefined()
  expect(structuredClone(getSceneDocument())).toEqual(before)
  expect(commits).toEqual([])
  // Work of others goes on, and is all that is told.
  scene().updateNode(level.id, { name: 'Ground' })
  expect(commits).toHaveLength(1)
  expect(commits[0]!.patch.materialChanges).toEqual([])
  expect(Object.keys(commits[0]!.current.nodes)).not.toContain(copy.id)
  carried.revert()
  expect(commits).toHaveLength(1)
  expect(scene().materials[marble.id]).toBeUndefined()
  expect(scene().nodes['wall_here' as AnyNodeId]!.name).toBeUndefined()
  expect(scene().nodes[copy.id]).toBeUndefined()
  expect(useScene.hasPendingDrafts()).toBe(false)
})

test('a tool that puts down a node of its own brings the material along, in the same step', () => {
  const carried = carry()
  const placed = { ...copy, id: 'wall_placed' as typeof copy.id }
  scene().applyNodeChanges({
    delete: [copy.id],
    create: [{ node: placed, parentId: level.id }],
  })
  carried.end()
  expect(steps()).toBe(1)
  expect(commits.flatMap(({ patch }) => patch.materialChanges.map(({ id }) => id))).toEqual([
    marble.id,
  ])
  expect(getSceneDocument().materials[marble.id]).toBeDefined()
  useScene.temporal.getState().undo()
  expect(getSceneDocument().materials[marble.id]).toBeUndefined()
  expect(getSceneDocument().nodes[placed.id]).toBeUndefined()
})

test('the scene is not replaced in the middle of an interaction', () => {
  const release = acquireSceneInteraction()
  const other = structuredClone(getSceneDocument())
  expect(() => applySceneSnapshot(other, { origin: 'host' })).toThrow('active interaction')
  expect(useScene.hasPendingDrafts()).toBe(true)
  scene().updateNode(level.id, { name: 'Ground' })
  expect(steps()).toBe(1)
  release()
  expect(useScene.hasPendingDrafts()).toBe(false)
  applySceneSnapshot(other, { origin: 'host' })
})

test('from the first anybody hears of it, what is carried is marked, with all it brought', () => {
  const before = structuredClone(getSceneDocument())
  const heard: unknown[] = []
  const stop = useScene.subscribe(() => {
    heard.push([useScene.hasPendingDrafts(), structuredClone(getSceneDocument())])
  })
  const carried = carry()
  // Two writes, the material and the nodes.
  expect(heard.length).toBeGreaterThanOrEqual(2)
  for (const at of heard) expect(at).toEqual([true, before])
  heard.length = 0
  carried.revert()
  stop()
  for (const at of heard) expect((at as [boolean, unknown])[1]).toEqual(before)
  expect(useScene.hasPendingDrafts()).toBe(false)
})
