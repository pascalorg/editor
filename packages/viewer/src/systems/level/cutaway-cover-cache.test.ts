import { beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  LevelNode,
  RoofNode,
  SlabNode,
} from '@pascal-app/core'
import {
  type CutawayView,
  computeCoveredUnderCut,
  isCoveredUnderCut,
  MAX_COVER_POINTS_PER_LEVEL,
} from './cutaway-cover-cache'
import { isPositionCoveredUnderCut } from './interior-cull/level-cover'
import { getLevelCullMetadata, type LevelCullMetadata } from './interior-cull/level-metadata'

type Nodes = Record<string, AnyNode>
type Ring = [number, number][]

const square = (cx: number, cz: number, r: number): Ring => [
  [cx - r, cz - r],
  [cx + r, cz - r],
  [cx + r, cz + r],
  [cx - r, cz + r],
]

/** Storeys 0-3: a slab with a stair void over 0, a turned and mirrored link over 1, a cap in 1. */
function tower(voidRadius = 1): Nodes {
  const parentId = 'building_c'
  const level = (n: number, children: string[], instanceOf?: object) =>
    LevelNode.parse({ id: `level_${n}`, level: n, parentId, children, instanceOf })
  const nodes = [
    BuildingNode.parse({ id: parentId, children: [0, 1, 2, 3].map((n) => `level_${n}`) }),
    level(0, ['slab_0']),
    level(1, ['slab_1', 'ceiling_1']),
    level(2, [], { prototypeLevelId: 'level_1', rotationDeg: 30, mirrorAxis: 'x' }),
    level(3, []),
    SlabNode.parse({ id: 'slab_0', parentId: 'level_0', polygon: square(0, 0, 5) }),
    SlabNode.parse({
      id: 'slab_1',
      parentId: 'level_1',
      polygon: square(1, 0, 4),
      holes: [square(2, 1, voidRadius)],
    }),
    CeilingNode.parse({ id: 'ceiling_1', parentId: 'level_1', polygon: square(-3, -3, 1) }),
  ]
  return Object.fromEntries(nodes.map((node) => [node.id, node as AnyNode]))
}

const view = (levelId: string | null, hide = true, ceilings = false): CutawayView => ({
  hideLevelsAboveSelection: hide,
  showCeilingTops: ceilings,
  selection: { buildingId: 'building_c', levelId, zoneId: null, selectedIds: [] } as never,
})

let nodes: Nodes
beforeEach(() => {
  nodes = tower()
})

const cached = (levelId: string, x: number, z: number, viewer: CutawayView, scene = nodes) =>
  isPositionCoveredUnderCut(levelId, [x, z], scene, viewer)
const direct = (levelId: string, x: number, z: number, viewer: CutawayView, scene = nodes) =>
  computeCoveredUnderCut(levelId, x, z, scene, viewer, getLevelCullMetadata(scene))

/** Counts how often an answer had to read the storeys again. */
function counted(meta: LevelCullMetadata) {
  let reads = 0
  const siblings = meta.siblingsByScope
  const spied: LevelCullMetadata = {
    ...meta,
    get siblingsByScope() {
      reads++
      return siblings
    },
  }
  return { meta: spied, reads: () => reads }
}

test('every answer equals the uncached one, on first and repeated reads, in any view order', () => {
  const scenes = [
    nodes,
    { ...nodes, roof_c: RoofNode.parse({ id: 'roof_c', parentId: 'level_3' }) },
  ]
  const seen = new Set<boolean>()
  for (const scene of scenes as Nodes[])
    for (let round = 0; round < 2; round++)
      for (const selected of ['level_3', 'level_1', 'level_2', 'level_0', 'missing', null])
        for (const ceilings of [false, true])
          for (const hide of [true, false])
            for (const levelId of ['level_0', 'level_1', 'level_2', 'level_3', 'slab_0'])
              for (let x = -6; x <= 6; x += 1.5)
                for (let z = -6; z <= 6; z += 1.5) {
                  const viewer = view(selected, hide, ceilings)
                  const answer = cached(levelId, x, z, viewer, scene)
                  expect(answer).toBe(direct(levelId, x, z, viewer, scene))
                  seen.add(answer)
                }
  expect(seen).toEqual(new Set([true, false]))
})

test('points a hair apart on either side of an edge keep their own answers', () => {
  const viewer = view('level_1')
  expect(cached('level_0', 5 - 1e-6, 0, viewer)).toBe(true)
  expect(cached('level_0', 5 + 1e-6, 0, viewer)).toBe(false)
  expect(cached('level_0', 5 - 1e-6, 0, viewer)).toBe(true)
})

test('a repeated point is not computed again; each viewer field and level has its own answer', () => {
  const { meta, reads } = counted(getLevelCullMetadata(nodes))
  const ask = (viewer: CutawayView, levelId = 'level_0') =>
    isCoveredUnderCut(levelId, -3, -3, nodes, viewer, meta)
  // The slab of level 1 starts at z = -4, so only the ceiling cap answers differently above it.
  ask(view('level_1'))
  expect(reads()).toBe(1)
  for (let i = 0; i < 100; i++) ask(view('level_1'))
  expect(reads()).toBe(1)
  ask(view('level_2'))
  expect(reads()).toBe(2)
  ask(view('level_2', true, true))
  expect(reads()).toBe(3)
  ask(view('level_2'), 'level_1')
  expect(reads()).toBe(4)
  // Without the cut nothing is covered, whatever was cached under it.
  expect(ask(view('level_1', false))).toBe(false)
  expect(ask(view(null))).toBe(false)
  ask(view('level_1'))
  expect(reads()).toBe(4)
})

test('a changed viewer field changes the answer at once', () => {
  // Level 1 is open at (-3.5, -3.5) but for its own ceiling cap; level 2 is not selected yet.
  const at = (viewer: CutawayView) => cached('level_1', -3.9, -3.9, viewer)
  expect(at(view('level_1', true, true))).toBe(false)
  expect(at(view('level_2', true, true))).toBe(true)
  expect(at(view('level_2', false, true))).toBe(false)
  expect(at(view('level_2', true, false))).toBe(direct('level_1', -3.9, -3.9, view('level_2')))
  expect(at(view('level_2', true, true))).toBe(true)
})

test('a document edit and rebuilt metadata of the same document drop every answer', () => {
  const viewer = view('level_1')
  expect(cached('level_0', 3.5, 1, viewer)).toBe(true)
  const edited = tower(2)
  expect(cached('level_0', 3.5, 1, viewer, edited)).toBe(false)
  expect(cached('level_0', 3.5, 1, viewer)).toBe(true)

  // An authored geometry revision rebuilds the metadata while `nodes` stays the same object.
  const before = getLevelCullMetadata(nodes)
  const after = { ...before, opaqueUpperSlabCoverByLevelId: new Map() }
  expect(isCoveredUnderCut('level_0', 0, 0, nodes, viewer, before)).toBe(true)
  expect(isCoveredUnderCut('level_0', 0, 0, nodes, viewer, after)).toBe(false)
})

test('a level in motion cannot grow its answers without bound', () => {
  const { meta, reads } = counted(getLevelCullMetadata(nodes))
  const viewer = view('level_1')
  const ask = (x: number) => isCoveredUnderCut('level_0', x, 0, nodes, viewer, meta)
  for (let i = 0; i < MAX_COVER_POINTS_PER_LEVEL; i++) ask(i * 1e-5)
  ask(0)
  expect(reads()).toBe(MAX_COVER_POINTS_PER_LEVEL)
  ask(4)
  ask(0)
  expect(reads()).toBe(MAX_COVER_POINTS_PER_LEVEL + 2)
})
