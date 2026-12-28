import { describe, expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import { indexedNodeRecord } from '../runtime/node-queries'
import { BuildingNode } from '../schema/nodes/building'
import { ColumnNode } from '../schema/nodes/column'
import { ElementNode } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { StructuralGridNode } from '../schema/nodes/structural-grid'
import { WallNode } from '../schema/nodes/wall'
import {
  buildBindTopPatch,
  buildTopHeightEdit,
  buildUnbindTopPatch,
  collectAxisDatums,
  collectVerticalDatums,
  resolvePlanBindingSnap,
  resolveTopBindingSnap,
} from './snap'

const meta = { origin: 'local', history: 'record' } as const

function buildFixture() {
  const doc = new SceneDocument()
  const building = BuildingNode.parse({ id: 'building_a', children: [] })
  const level1 = LevelNode.parse({
    id: 'level_1',
    parentId: building.id,
    level: 0,
    height: 3,
    name: 'Level 1',
    children: [],
  })
  const level2 = LevelNode.parse({
    id: 'level_2',
    parentId: building.id,
    level: 1,
    height: 3.2,
    name: 'Level 2',
    children: [],
  })
  const axisA = StructuralGridNode.parse({
    id: 'structural-grid_a',
    parentId: building.id,
    label: 'A',
    start: [2, 0],
    end: [2, 10],
  })
  const axis1 = StructuralGridNode.parse({
    id: 'structural-grid_1',
    parentId: building.id,
    label: '1',
    start: [0, 4],
    end: [10, 4],
  })
  const axisParallel = StructuralGridNode.parse({
    id: 'structural-grid_p',
    parentId: building.id,
    label: 'B',
    start: [2.05, 0],
    end: [2.05, 10],
  })
  const col = ColumnNode.parse({
    id: 'column_1',
    parentId: level1.id,
    position: [0, 0, 0],
  })
  const wall = WallNode.parse({
    id: 'wall_1',
    parentId: level1.id,
    start: [0, 0],
    end: [4, 0],
  })
  const element = ElementNode.parse({
    id: 'element_1',
    parentId: level1.id,
    containedIn: level1.id,
    bimClass: 'building-element-proxy',
    position: [0, 0, 0],
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    params: { width: 1, depth: 1, height: 2 },
  })
  doc.transact(meta, (tx) => {
    tx.createNodes([
      { node: building },
      { node: level1, parentId: building.id },
      { node: level2, parentId: building.id },
      { node: axisA, parentId: building.id },
      { node: axis1, parentId: building.id },
      { node: axisParallel, parentId: building.id },
      { node: col, parentId: level1.id },
      { node: wall, parentId: level1.id },
      { node: element, parentId: level1.id },
    ])
  })
  return { doc, building, level1, level2, axisA, axis1, axisParallel, col, wall, element }
}

describe('intent snap and follower preview', () => {
  test('lists vertical and axis datums from DATUM_REGISTRY scoped to the same building', () => {
    const f = buildFixture()
    try {
      const nodes = f.doc.view().nodes
      const vertical = collectVerticalDatums(nodes, f.wall.id, { forField: 'top' })
      expect(vertical.map((d) => `${d.target}#${d.feature}`)).toEqual([
        'level_1#elevation',
        'level_1#top',
        'level_2#elevation',
        'level_2#top',
      ])
      const axes = collectAxisDatums(nodes, f.col.id, f.level1.id)
      expect(axes.map((d) => d.target).sort()).toEqual([
        'structural-grid_1',
        'structural-grid_a',
        'structural-grid_p',
      ])
    } finally {
      f.doc.dispose()
    }
  })

  test('resolves two-axis crossing, single-axis, offset-line slide, and off-axis unbind', () => {
    const f = buildFixture()
    try {
      const nodes = f.doc.view().nodes

      // Crossing of A (x=2) and 1 (z=4) -> binds primary + secondary with no along
      const crossing = resolvePlanBindingSnap({
        node: f.col,
        nodes,
        point: [1.98, 3.95],
        levelId: f.level1.id,
      })
      expect(crossing?.kind).toBe('crossing')
      expect(crossing?.point).toEqual([2, 4])
      expect(crossing?.datums).toHaveLength(2)
      expect(crossing?.planBinding?.primary.target).toBe(f.axisA.id)
      expect(crossing?.planBinding?.secondary?.target).toBe(f.axis1.id)
      expect(crossing?.planBinding?.along).toBeUndefined()

      // Parallel axes A (x=2) and B (x=2.05) never form a crossing -> single axis snap
      const parallelOnly = resolvePlanBindingSnap({
        node: f.col,
        nodes: Object.fromEntries(Object.entries(nodes).filter(([id]) => id !== f.axis1.id)),
        point: [2.01, 5],
        levelId: f.level1.id,
      })
      expect(parallelOnly?.kind).toBe('axis')
      expect(parallelOnly?.planBinding?.secondary).toBeUndefined()

      // Single axis A near z=8 -> primary + along
      const single = resolvePlanBindingSnap({
        node: f.col,
        nodes,
        point: [1.96, 8],
        levelId: f.level1.id,
      })
      expect(single?.kind).toBe('axis')
      expect(single?.planBinding?.primary.target).toBe(f.axisA.id)
      expect(single?.planBinding?.secondary).toBeUndefined()
      expect(single?.planBinding?.along).toBeCloseTo(8, 5)

      // Bound node dragged off-axis -> willUnbind
      const boundCol = {
        ...f.col,
        planBinding: crossing!.planBinding,
      }
      const unbind = resolvePlanBindingSnap({
        node: boundCol,
        nodes,
        point: [7, 7],
        levelId: f.level1.id,
      })
      expect(unbind?.kind).toBe('unbind')
      expect(unbind?.willUnbind).toBe(true)
      expect(unbind?.planBinding).toBeUndefined()
    } finally {
      f.doc.dispose()
    }
  })

  test('resolves top datum snaps, edits bound offset, clamps physical limits, and unbinds keeping height', () => {
    const f = buildFixture()
    try {
      const nodes = f.doc.view().nodes
      const snap = resolveTopBindingSnap({
        node: f.wall,
        nodes,
        proposedHeight: 2.95,
        baseElevation: 0,
      })
      expect(snap?.datum).toEqual({ target: f.level1.id, feature: 'top' })
      expect(snap?.height).toBeCloseTo(3, 5)
      expect(snap?.top).toEqual({ target: f.level1.id, feature: 'top', offset: 0 })

      const boundWall = {
        ...f.wall,
        height: 3.2,
        top: { target: f.level1.id, feature: 'top', offset: 0.2, value: 3.2 },
      }
      const edit = buildTopHeightEdit({
        node: boundWall,
        nodes,
        requestedHeight: 3.45,
        baseElevation: 0,
      })
      expect(edit.clamped).toBe(false)
      expect((edit.patch as { top?: { offset: number } }).top?.offset).toBeCloseTo(0.45, 5)

      // Inspector min is 0.1 m: a 0.20 m wall stays unclamped while 0.02 m clamps to 0.10 m.
      const shortEdit = buildTopHeightEdit({
        node: boundWall,
        nodes,
        requestedHeight: 0.2,
        baseElevation: 0,
      })
      expect(shortEdit.clamped).toBe(false)
      expect(shortEdit.value).toBeCloseTo(0.2, 5)
      expect((shortEdit.patch as { top?: { offset: number } }).top?.offset).toBeCloseTo(-2.8, 5)

      const clamped = buildTopHeightEdit({
        node: boundWall,
        nodes,
        requestedHeight: 0.02,
        baseElevation: 0,
      })
      expect(clamped.clamped).toBe(true)
      expect(clamped.clampedLimit).toBe('min')
      expect(clamped.value).toBeCloseTo(0.1, 5)

      const rebound = buildBindTopPatch({
        node: f.wall,
        nodes,
        datum: { target: f.level2.id, feature: 'top' },
        baseElevation: 0,
      })
      expect((rebound as { top?: { target: string; offset: number } })?.top?.target).toBe(
        f.level2.id,
      )
      expect((rebound as { height?: number })?.height).toBeCloseTo(6.2, 5)

      const unbound = buildUnbindTopPatch({
        node: boundWall,
        nodes,
        resolvedHeight: 3.2,
      })
      expect((unbound as { top?: unknown }).top).toBeUndefined()
      expect((unbound as { height?: number }).height).toBeCloseTo(3.2, 5)

      // Unbind freezes the resolved height exactly (never silently enlarges a 0.20 m or 0.05 m bound wall).
      const unboundShort = buildUnbindTopPatch({
        node: boundWall,
        nodes,
        resolvedHeight: 0.2,
      })
      expect((unboundShort as { top?: unknown }).top).toBeUndefined()
      expect((unboundShort as { height?: number }).height).toBeCloseTo(0.2, 5)
      const unboundTiny = buildUnbindTopPatch({
        node: boundWall,
        nodes,
        resolvedHeight: 0.05,
      })
      expect((unboundTiny as { height?: number }).height).toBeCloseTo(0.05, 5)
    } finally {
      f.doc.dispose()
    }
  })

  test('lists followers from the reverse index without writing and previews rigid deltas', () => {
    const f = buildFixture()
    try {
      f.doc.transact(meta, (tx) => {
        tx.updateNode(f.col.id, {
          planBinding: {
            primary: { target: f.axisA.id, feature: 'axis', offset: 0 },
            secondary: { target: f.axis1.id, feature: 'axis', offset: 0 },
          },
        })
        tx.updateNode(f.wall.id, {
          top: { target: f.level1.id, feature: 'top', offset: 0 },
        })
      })
      const writesBefore = f.doc.diagnostics.nodeWrites
      const axisPreview = f.doc.previewIntentFollowers(
        [f.axisA.id],
        new Map([[f.axisA.id, { start: [3.5, 0], end: [3.5, 10] }]]),
      )
      expect(f.doc.diagnostics.nodeWrites).toBe(writesBefore)
      expect(axisPreview.followers.has(f.col.id)).toBe(true)
      expect(axisPreview.followers.has(f.wall.id)).toBe(false)
      expect(axisPreview.rigid.get(f.col.id)).toEqual([1.5, 0, 0])

      const levelPreview = f.doc.previewIntentFollowers(
        [f.level1.id],
        new Map([[f.level1.id, { height: 3.6 }]]),
      )
      expect(f.doc.diagnostics.nodeWrites).toBe(writesBefore)
      expect(levelPreview.followers.has(f.wall.id)).toBe(true)
      expect(levelPreview.rigid.has(f.wall.id)).toBe(false)
    } finally {
      f.doc.dispose()
    }
  })
})

test('what hangs on a wall is shown to follow it only where it is carried along', () => {
  const { doc, wall } = buildFixture()
  try {
    const picture = ElementNode.parse({
      id: 'element_picture',
      parentId: wall.id,
      containedIn: wall.parentId,
      hostedBy: { hostId: wall.id, surfaceId: 'a', cutMode: 'none' },
      bimClass: 'building-element-proxy',
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      params: { width: 0.4, depth: 0.05, height: 0.4 },
      surfaceBinding: { target: wall.id, feature: 'a', u: 1, v: 1.5, pose: 'normal' },
    })
    doc.transact(meta, (tx) => tx.createNode(picture, wall.id))
    const follows = (patch: object) =>
      doc.previewIntentFollowers([wall.id], new Map([[wall.id, { ...patch }]])).followers
    expect([...follows({ end: [6, 0] })]).toEqual([])
    expect([...follows({ thickness: 0.5 })]).toEqual([picture.id])
  } finally {
    doc.dispose()
  }
})

test('snapping uses the datum indexes even when enumerating the scene is unavailable', () => {
  const { doc, col } = buildFixture()
  const view = doc.view().nodes
  const nodes = indexedNodeRecord(
    (id) => view[id],
    (kind) => Object.values(view).filter((n) => n.type === kind),
    () => {
      throw Error('enumerated scene')
    },
  )
  expect(resolveTopBindingSnap({ nodes, node: col, proposedHeight: 3 })?.height).toBe(3)
  expect(collectAxisDatums(nodes, col.id)).toHaveLength(3)
})
