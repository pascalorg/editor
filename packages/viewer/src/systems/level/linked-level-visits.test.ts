import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { Object3D, Vector3 } from 'three'
import { type VisitedLevel, visitDueLevels } from './linked-level-visits'

let clock = 0
let now: ReturnType<typeof spyOn>
beforeEach(() => {
  clock = 0
  now = spyOn(performance, 'now').mockImplementation(() => clock)
})
afterEach(() => now.mockRestore())

/** Storeys 4 m apart, each visit costing one millisecond, measured from view 0. */
function tower(count: number) {
  const levels = new Map<string, VisitedLevel>()
  for (let i = 0; i < count; i++) {
    const proxyRoot = new Object3D()
    proxyRoot.position.y = i * 4
    proxyRoot.updateMatrixWorld()
    levels.set(`l${i}`, { levelId: `l${i}`, proxyRoot, view: 0, hidesDetails: false })
  }
  const state = { levels, view: 1, queue: [] as string[] }
  const eye = new Vector3()
  const frame = (tiers?: Map<string, number>, sliced = true) => {
    const visited: string[] = []
    const current = visitDueLevels(state, eye, tiers, sliced, (entry) => {
      clock += 1
      entry.view = state.view
      entry.tier = tiers?.get(entry.levelId)
      visited.push(entry.levelId)
    })
    return { visited, current }
  }
  return { levels, state, eye, frame }
}

test('a moved eye visits the nearest storeys first, a few per frame, until all are current', () => {
  const { frame } = tower(5)
  expect(frame()).toEqual({ visited: ['l0', 'l1'], current: false })
  expect(frame()).toEqual({ visited: ['l2', 'l3'], current: false })
  expect(frame()).toEqual({ visited: ['l4'], current: true })
  expect(frame()).toEqual({ visited: [], current: true })
})

test('an eye that never stops still reaches the farthest storey', () => {
  const { state, frame } = tower(9)
  const seen = new Set<string>()
  for (let i = 0; i < 5; i++) {
    for (const id of frame().visited) seen.add(id)
    state.view++
  }
  expect(seen.size).toBe(9)
})

test('a storey the eye entered, a new one, and one a turn can reveal are visited in every frame', () => {
  const { levels, state, frame } = tower(40)
  const tiers = new Map([...levels.keys()].map((id) => [id, 1]))
  for (const entry of levels.values()) entry.tier = 1
  tiers.set('l30', 0)
  levels.get('l31')!.view = -1
  levels.get('l32')!.hidesDetails = true
  expect(frame(tiers).visited).toEqual(expect.arrayContaining(['l30', 'l31', 'l32']))
  state.view++
  const { visited } = frame(tiers)
  expect(visited).toContain('l32')
  expect(visited).not.toContain('l30')
  expect(visited).not.toContain('l31')
})

test('an unsliced frame leaves every storey current', () => {
  const { frame } = tower(9)
  frame()
  expect(frame(undefined, false)).toMatchObject({ current: true, visited: { length: 9 } })
})
