import { beforeEach, describe, expect, test } from 'bun:test'
import { heightAt, persistedTerrainFieldOf } from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  RampNode,
  SiteNode,
} from '@pascal-app/core/schema'
import { createSceneOperations } from '../operations'
import { SceneBridge } from './scene-bridge'

const SITE = 'site_r' as AnyNodeId
const RAMP = 'ramp_r' as AnyNodeId
const points: [number, number][] = [
  [0, 0],
  [30, 0],
  [30, 30],
  [0, 30],
]
/** A 10 m ramp falling 1 m: the cut under its 15 cm deck is −0.65 m midway. */
const ramp = (fields: Record<string, unknown> = {}) =>
  ({
    ...RampNode.parse({
      id: RAMP,
      start: [10, 10],
      segments: [{ type: 'line', end: [20, 10] }],
      endHeight: -1,
    }),
    ...fields,
  }) as AnyNode

let bridge: SceneBridge
const nodes = () => bridge.getNodes() as Record<string, AnyNode>
const stored = () => nodes()[RAMP] as RampNode
const groundAt = (x: number, z: number) => {
  const field = persistedTerrainFieldOf(nodes()[SITE] as SiteNode, nodes())
  return field ? heightAt(field, x, z) : 0
}
const state = () => JSON.stringify(bridge.exportJSON())
const write = (data: Record<string, unknown>) => bridge.updateNode(RAMP, data as Partial<AnyNode>)

/** The ramp and the cut under it, as a patch makes them. */
function standing() {
  bridge.applyPatch([{ op: 'create', node: ramp(), parentId: SITE }])
  expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
  bridge.clearHistory()
  return stored().terrainEffect!
}

/** `run` throws `code` and leaves the scene, its history and its dirty marks as they were. */
function refused(code: string, run: () => unknown) {
  bridge.clearHistory()
  bridge.flushDirty()
  const before = state()
  let error: unknown
  try {
    run()
  } catch (thrown) {
    error = thrown
  }
  expect(error).toMatchObject({ code })
  expect(state()).toBe(before)
  expect(bridge.getHistory()).toEqual({ pastCount: 0, futureCount: 0 })
  expect(bridge.flushDirty()).toEqual([])
  return error as Error
}

function setSite(terrainVersion?: 2) {
  bridge = new SceneBridge()
  const site = SiteNode.parse({
    id: SITE,
    ...(terrainVersion ? { terrainVersion } : {}),
    polygon: { type: 'polygon', points },
  })
  bridge.setScene({ [SITE]: site }, [SITE])
  bridge.clearHistory()
}

beforeEach(() => setSite(2))

describe('a ramp written straight on the bridge', () => {
  const creations = [
    ['createNode', () => void bridge.createNode(ramp(), SITE)],
    ['applyPatch', () => void bridge.applyPatch([{ op: 'create', node: ramp(), parentId: SITE }])],
    [
      'the operations facade',
      () => void createSceneOperations({ bridge }).createNode(ramp(), SITE),
    ],
  ] as const

  for (const [name, create] of creations)
    test(`${name} grades the ground under a new ramp, and deleteNode gives it back`, () => {
      create()
      expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
      expect(stored().terrainEffect!.samples.length).toBeGreaterThan(0)
      expect(bridge.getHistory().pastCount).toBe(1)
      expect(bridge.deleteNode(RAMP)).toEqual([RAMP])
      expect(groundAt(15, 10)).toBe(0)
      bridge.undo(2)
      expect(nodes()).toEqual({ [SITE]: nodes()[SITE]! })
    })

  test('createNode answers with the id of the ramp, not of its ground', () => {
    expect(bridge.createNode(ramp(), SITE)).toBe(RAMP)
    const { id: _, ...unnamed } = ramp({
      start: [10, 20],
      segments: [{ type: 'line', end: [20, 20] }],
    })
    const id = bridge.createNode(unnamed as AnyNode, SITE)
    expect(nodes()[id]?.type).toBe('ramp')
  })

  test('createNode believes no receipt that comes with it', () => {
    const forged = { site: { target: SITE }, origin: [0, 0], spacing: 0.5, cols: 2, rows: 2 }
    bridge.createNode(ramp({ terrainEffect: { ...forged, step: 0.01, samples: [] } }), SITE)
    expect(stored().terrainEffect!.samples.length).toBeGreaterThan(0)
    bridge.deleteNode(RAMP)
    expect(groundAt(15, 10)).toBe(0)
  })

  for (const cleared of [null, undefined])
    test(`updateNode cannot clear the receipt with ${cleared}`, () => {
      const receipt = standing()
      write({ terrainEffect: cleared })
      expect(stored().terrainEffect).toEqual(receipt)
      bridge.deleteNode(RAMP)
      expect(groundAt(15, 10)).toBe(0)
    })

  test('updateNode moves the ground with the end of the ramp, in one undo step', () => {
    standing()
    write({ segments: [{ type: 'line', end: [10, 20] }] })
    expect(groundAt(15, 10)).toBe(0)
    expect(groundAt(10, 15)).toBeCloseTo(-0.65, 2)
    expect(bridge.getHistory().pastCount).toBe(1)
    bridge.undo()
    expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
    bridge.redo()
    bridge.deleteNode(RAMP)
    expect(groundAt(10, 15)).toBe(0)
  })

  test('updateNode writes a field the ground does not follow alone', () => {
    const terrainEffect = standing()
    write({ name: 'Drive' })
    expect(stored()).toMatchObject({ name: 'Drive', terrainEffect })
  })

  test('applyPatch has no way to be told its receipts are planned', () => {
    const receipt = standing()
    const applyPatch = bridge.applyPatch.bind(bridge) as (...args: unknown[]) => unknown
    const strip = [{ op: 'update', id: RAMP, data: { terrainEffect: undefined } }]
    for (const origin of [{ planned: true }, true, 'planned', Symbol('planned')]) {
      applyPatch(strip, origin)
      applyPatch(Object.assign([...strip], { planned: true }))
      expect(stored().terrainEffect).toEqual(receipt)
    }
    bridge.deleteNode(RAMP)
    expect(groundAt(15, 10)).toBe(0)
  })

  test('a ramp written over another of its id gives back the ground of the first', () => {
    standing()
    bridge.applyPatch([
      {
        op: 'create',
        node: ramp({ start: [10, 20], segments: [{ type: 'line', end: [20, 20] }] }),
        parentId: SITE,
      },
    ])
    expect(groundAt(15, 10)).toBe(0)
    expect(groundAt(15, 20)).toBeCloseTo(-0.65, 2)
  })
})

describe('a ramp on a Terrain v1 site', () => {
  beforeEach(() => setSite())

  for (const [name, create] of [
    ['createNode', () => bridge.createNode(ramp(), SITE)],
    [
      'applyPatch',
      () =>
        bridge.applyPatch([
          { op: 'create', node: ramp(), parentId: SITE },
          { op: 'delete', id: RAMP },
        ]),
    ],
  ] as const)
    test(`is refused by ${name}, with nothing written`, () => {
      refused('requires_terrain_v2', create)
      // Still on v1: a tile left behind would have let this one in.
      refused('requires_terrain_v2', create)
    })

  test('leaves the other kinds to be written as they were', () => {
    const building = BuildingNode.parse({ id: 'building_r' })
    bridge.createNode(building, SITE)
    expect(nodes().building_r?.parentId).toBe(SITE)
  })
})

describe('grade: false is not a field of a ramp', () => {
  for (const [name, create] of [
    ['createNode', () => bridge.createNode(ramp({ grade: false }), SITE)],
    [
      'applyPatch',
      () => bridge.applyPatch([{ op: 'create', node: ramp({ grade: false }), parentId: SITE }]),
    ],
  ] as const)
    test(`${name} refuses it and names terrainMode`, () => {
      expect(refused('invalid_input', create).message).toContain('terrainMode: "none"')
    })

  test('terrainMode none leaves the ground alone', () => {
    bridge.createNode(ramp({ terrainMode: 'none' }), SITE)
    expect(stored().terrainEffect).toBeUndefined()
    expect(groundAt(15, 10)).toBe(0)
  })
})
