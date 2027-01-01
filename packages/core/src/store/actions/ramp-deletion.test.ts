import { afterEach, beforeEach, expect, test } from 'bun:test'
import { planRampCreation } from '../../lib/ramp-terrain'
import { heightAt } from '../../lib/terrain-field'
import { persistedTerrainFieldOf } from '../../lib/terrain-source-persisted'
import { RampNode, SiteNode, type TerrainTileNode } from '../../schema'
import useScene, { clearSceneHistory } from '../use-scene'
import { planSceneNodeChanges } from './node-actions'

const SITE = 'site_r'
const RAMP = 'ramp_r'
const original = useScene.getState()

const scene = () => useScene.getState()
const groundAt = (x: number, z: number) => {
  const { nodes } = scene()
  const field = persistedTerrainFieldOf(nodes[SITE] as SiteNode, nodes)
  return field ? heightAt(field, x, z) : 0
}
const tiles = () =>
  Object.values(scene().nodes).filter((node): node is TerrainTileNode => 'heights' in node)

/** A flat lot with a 10 m ramp falling 1 m: its deck is 15 cm thick, so the cut is −0.65 m midway. */
beforeEach(() => {
  globalThis.requestAnimationFrame ??= ((run: FrameRequestCallback) => {
    run(0)
    return 0
  }) as typeof requestAnimationFrame
  const site = SiteNode.parse({
    id: SITE,
    terrainVersion: 2,
    polygon: {
      type: 'polygon',
      points: [
        [-20, -20],
        [40, -20],
        [40, 20],
        [-20, 20],
      ],
    },
  })
  const ramp = RampNode.parse({
    id: RAMP,
    parentId: SITE,
    start: [4, 4],
    segments: [{ type: 'line', end: [14, 4] }],
    width: 3,
    endHeight: -1,
  })
  scene().setScene({ [SITE]: site }, [SITE])
  const { create = [], update = [] } = planRampCreation(ramp, scene().nodes)
  scene().applyNodeChanges({ create, update } as never)
  clearSceneHistory()
  scene().dirtyNodes.clear()
  expect(groundAt(9, 4)).toBeCloseTo(-0.65, 2)
})

afterEach(() => {
  useScene.setState(original)
  clearSceneHistory()
})

for (const [name, remove] of [
  ['deleteNodes', () => scene().deleteNodes([RAMP])],
  ['applyNodeChanges', () => scene().applyNodeChanges({ delete: [RAMP] })],
] as const)
  test(`${name} gives back the ground a ramp shaped, in its one undo step`, () => {
    remove()
    expect(scene().nodes[RAMP]).toBeUndefined()
    expect(groundAt(9, 4)).toBe(0)
    for (const tile of tiles()) expect(scene().dirtyNodes.has(tile.id)).toBe(true)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    useScene.temporal.getState().undo()
    expect(scene().nodes[RAMP]).toBeDefined()
    expect(groundAt(9, 4)).toBeCloseTo(-0.65, 2)
  })

test('a headless scene owner gets the same ground back', () => {
  const planned = planSceneNodeChanges(scene(), { delete: [RAMP] })
  const field = persistedTerrainFieldOf(planned.nodes[SITE] as SiteNode, planned.nodes)
  expect(heightAt(field!, 9, 4)).toBe(0)
})

test('terrain written in the same edit is kept to the sample', () => {
  // Written as it stands: cut and all.
  const kept = tiles().map(({ id, heights }) => ({ id, data: { heights } }))
  scene().applyNodeChanges({ update: kept, delete: [RAMP] } as never)
  expect(scene().nodes[RAMP]).toBeUndefined()
  expect(tiles().map(({ id, heights }) => ({ id, data: { heights } }))).toEqual(kept)
})

test('ground reshaped since the ramp was made is not put back', () => {
  scene().deleteNodes(tiles().map(({ id }) => id))
  scene().deleteNodes([RAMP])
  expect(tiles()).toEqual([])
  expect(groundAt(9, 4)).toBe(0)
})

test('a ramp that goes with its site writes no ground', () => {
  scene().applyNodeChanges({ delete: [SITE] })
  expect(Object.keys(scene().nodes)).toEqual([])
})
