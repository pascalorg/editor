import { describe, expect, test } from 'bun:test'
import * as coreExports from '../index'
import { resolveElementTransform } from '../lib/element-transform'
import { BuildingNode, LevelNode, SlabNode } from '../schema'
import type {
  ElementNode,
  ElementTypeNode,
  PlacementGenerator,
  Pose6,
} from '../schema/nodes/element'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import * as documentExports from './index'
import {
  cutOpening,
  defineElementType,
  detachPart,
  overridePlacement,
  placeElement,
  placeElementSet,
  SceneDocument,
  setRepetition,
  updateElementType,
} from './index'

const local = { origin: 'local', history: 'record' } as const

const frontSurface = {
  surfaceId: 'front',
  frame: {
    origin: [0, 0, 0.5] as [number, number, number],
    uAxis: [1, 0, 0] as [number, number, number],
    normal: [0, 0, 1] as [number, number, number],
  },
  polygon: [
    [-4, -4],
    [4, -4],
    [4, 4],
    [-4, 4],
  ] as [number, number][],
  thickness: 0.2,
  cutMode: 'analytic-2d' as const,
}

const tiltedSurface = {
  surfaceId: 'sloped',
  frame: {
    origin: [0.5, 1.2, 0.25] as [number, number, number],
    uAxis: [0, 1, 0] as [number, number, number],
    normal: [Math.SQRT1_2, 0, Math.SQRT1_2] as [number, number, number],
  },
  polygon: [
    [-3, -3],
    [3, -3],
    [3, 3],
    [-3, 3],
  ] as [number, number][],
  thickness: 0.3,
  cutMode: 'analytic-2d' as const,
}

const topSlabSurface = {
  surfaceId: 'top',
  frame: {
    origin: [0, 0.4, 0] as [number, number, number],
    uAxis: [1, 0, 0] as [number, number, number],
    normal: [0, 1, 0] as [number, number, number],
  },
  polygon: [
    [-12, -10],
    [12, -10],
    [12, 10],
    [-12, 10],
  ] as [number, number][],
  thickness: 0.4,
  cutMode: 'analytic-2d' as const,
}

/** Sorted-key canonical JSON matching capability reload equality checks. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

const documentsEqual = (before: unknown, after: unknown) => canonical(before) === canonical(after)

function baseScene() {
  const doc = new SceneDocument()
  const building = BuildingNode.parse({
    id: 'building_main',
    position: [10, 0, -4],
    rotation: [0, Math.PI / 3, 0],
  })
  const ground = LevelNode.parse({
    id: 'level_ground',
    parentId: building.id,
    level: 0,
    baseElevation: 0,
    height: 3.5,
  })
  const baseSlab = SlabNode.parse({
    id: 'slab_foundation',
    parentId: ground.id,
    plateRole: 'base',
    polygon: [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ],
    foundation: { type: 'solid', height: 0.5 },
  })
  const upper = LevelNode.parse({
    id: 'level_upper',
    parentId: building.id,
    level: 1,
    baseElevation: 0.25,
    height: 3.2,
  })
  doc.transact(local, (tx) =>
    tx.createNodes([building, ground, baseSlab, upper].map((node) => ({ node }))),
  )
  doc.history.clear()
  return { doc, building, ground, upper }
}

function expectRollback(doc: SceneDocument, run: () => void, message?: string | RegExp) {
  const before = doc.snapshot()
  const revision = doc.revision()
  const pastLen = doc.history.entries().past.length
  const futureLen = doc.history.entries().future.length
  if (message) expect(run).toThrow(message)
  else expect(run).toThrow()
  expect(doc.snapshot()).toEqual(before)
  expect(doc.revision()).toEqual(revision)
  expect(doc.history.entries().past.length).toBe(pastLen)
  expect(doc.history.entries().future.length).toBe(futureLen)
}

function expectMatrixClose(actual: ArrayLike<number>, expected: ArrayLike<number>, digits = 10) {
  expect(actual.length).toBe(expected.length)
  for (let i = 0; i < expected.length; i++) {
    expect(actual[i]).toBeCloseTo(expected[i]!, digits)
  }
}

function expectSingleUndoRedo(doc: SceneDocument, run: () => { commit: unknown }) {
  const before = doc.snapshot()
  const pastBefore = doc.history.entries().past.length
  const result = run()
  expect(result.commit).not.toBeNull()
  const after = doc.snapshot()
  expect(doc.history.entries().past.length).toBe(pastBefore + 1)

  doc.history.undo()
  expect(areSemanticValuesEqual(doc.snapshot(), before)).toBe(true)
  expect(documentsEqual(doc.snapshot(), before)).toBe(true)

  doc.history.redo()
  expect(areSemanticValuesEqual(doc.snapshot(), after)).toBe(true)
  expect(documentsEqual(doc.snapshot(), after)).toBe(true)
  return { before, after, result }
}

describe('element-ops exports', () => {
  test('all 8 operations are exported from document/index.ts and core/src/index.ts', () => {
    const pairs = [
      [documentExports.defineElementType, coreExports.defineElementType],
      [documentExports.updateElementType, coreExports.updateElementType],
      [documentExports.placeElement, coreExports.placeElement],
      [documentExports.placeElementSet, coreExports.placeElementSet],
      [documentExports.setRepetition, coreExports.setRepetition],
      [documentExports.overridePlacement, coreExports.overridePlacement],
      [documentExports.detachPart, coreExports.detachPart],
      [documentExports.cutOpening, coreExports.cutOpening],
    ] as const
    for (const [fromDocument, fromCore] of pairs) {
      expect(typeof fromDocument).toBe('function')
      expect(typeof fromCore).toBe('function')
      expect(fromCore).toBe(fromDocument)
    }
  })
})

describe('defineElementType, updateElementType, placeElement, placeElementSet', () => {
  test('define and update types, place single elements and sets across all generator kinds', () => {
    const { doc, ground } = baseScene()

    const { node: rackType } = defineElementType(doc, {
      name: 'ServerRackType',
      bimClass: 'communications-appliance',
      shape: { kind: 'recipe', recipeId: 'pascal:equipment-rack', version: 1 },
      paramSchema: [
        { id: 'width', kind: 'number', default: 0.6, min: 0.4, max: 1.2 },
        { id: 'depth', kind: 'number', default: 1.2 },
        { id: 'height', kind: 'number', default: 2.2 },
        { id: 'finish', kind: 'enum', default: 'matte', options: ['matte', 'gloss'] },
      ],
      params: { width: 0.6, depth: 1.2, height: 2.2 },
      slots: { frame: 'material:steel_dark', door: 'material:mesh_black' },
    })
    expect(rackType.parentId).toBeNull()
    expect(rackType.bimClass).toBe('communications-appliance')

    // Merge update preserves untouched params/slots and deletes keys set to null.
    const { node: updatedType } = updateElementType(doc, rackType.id, {
      params: { height: 2.3, tempFlag: true },
      slots: { door: null, trim: 'material:silver' },
      predefinedType: 'RACK',
    })
    expect(updatedType.params).toEqual({ width: 0.6, depth: 1.2, height: 2.3, tempFlag: true })
    expect(updatedType.slots).toEqual({ frame: 'material:steel_dark', trim: 'material:silver' })
    expect(updatedType.predefinedType).toBe('RACK')

    // Clearing optional fields removes properties cleanly (no undefined own keys).
    const { node: clearedType } = updateElementType(doc, rackType.id, {
      params: { tempFlag: null, height: 2.2 },
      predefinedType: null,
    })
    expect(Object.hasOwn(clearedType, 'predefinedType')).toBe(false)
    expect(clearedType.params).toEqual({ width: 0.6, depth: 1.2, height: 2.2 })

    // Single element inherits bimClass from typeId and supports assembly nesting.
    const { node: assembly } = placeElement(doc, {
      name: 'RR-A-01',
      bimClass: 'assembly',
      containedIn: ground.id,
      shape: { kind: 'none' },
      position: [2, 0, -3],
      rotation: [0, 0.4, 0],
    })
    const { node: tray } = placeElement(doc, {
      name: 'CT-A-01',
      bimClass: 'cable-carrier-segment',
      partOf: { assemblyId: assembly.id, partId: 'cable-tray' },
      shape: { kind: 'recipe', recipeId: 'pascal:cable-tray', version: 1 },
      position: [0, 2.6, 0],
    })
    expect(tray.parentId).toBe(assembly.id)
    expect(tray.containedIn).toBe(ground.id)

    // Grid generator: 3x2 centered.
    const { node: gridSet } = placeElementSet(doc, {
      name: 'ColumnGrid',
      bimClass: 'column',
      containedIn: ground.id,
      generator: {
        kind: 'grid',
        countX: 3,
        countZ: 2,
        pitchX: 4,
        pitchZ: 6,
        align: 'center',
        namePattern: 'C-R{rr}-C{cc}',
      },
    })
    expect(gridSet.placements?.rows.map((r) => [r.slotKey, r.name, r.pose])).toEqual([
      ['r:0:c:0', 'C-R01-C01', [-4, 0, -3, 0, 0, 0]],
      ['r:0:c:1', 'C-R01-C02', [0, 0, -3, 0, 0, 0]],
      ['r:0:c:2', 'C-R01-C03', [4, 0, -3, 0, 0, 0]],
      ['r:1:c:0', 'C-R02-C01', [-4, 0, 3, 0, 0, 0]],
      ['r:1:c:1', 'C-R02-C02', [0, 0, 3, 0, 0, 0]],
      ['r:1:c:2', 'C-R02-C03', [4, 0, 3, 0, 0, 0]],
    ])

    // Ellipse generator: outward & inward orientation along ellipse normals.
    const { node: arcOut } = placeElementSet(doc, {
      name: 'ArcOut',
      bimClass: 'assembly',
      containedIn: ground.id,
      generator: {
        kind: 'ellipse',
        count: 4,
        rx: 20,
        rz: 10,
        startAngle: 0,
        sweep: Math.PI * 2,
        faceOutward: true,
        namePattern: 'BAY-L0-{nn}',
      },
    })
    expect(arcOut.placements?.rows.map((r) => [r.slotKey, r.name])).toEqual([
      ['bay:0', 'BAY-L0-01'],
      ['bay:1', 'BAY-L0-02'],
      ['bay:2', 'BAY-L0-03'],
      ['bay:3', 'BAY-L0-04'],
    ])
    // bay:0 at (20, 0, 0) faces +X (ry = +pi/2); bay:1 at (0, 0, 10) faces +Z (ry = 0).
    expectMatrixClose(arcOut.placements!.rows[0]!.pose, [20, 0, 0, 0, Math.PI / 2, 0])
    expectMatrixClose(arcOut.placements!.rows[1]!.pose, [0, 0, 10, 0, 0, 0])

    // Inward-facing ellipse flips local +Z toward the center.
    const { node: arcIn } = placeElementSet(doc, {
      name: 'ArcIn',
      bimClass: 'assembly',
      containedIn: ground.id,
      generator: {
        kind: 'ellipse',
        count: 4,
        rx: 20,
        rz: 10,
        startAngle: 0,
        sweep: Math.PI * 2,
        faceOutward: false,
        namePattern: 'IN-{nn}',
      },
    })
    expectMatrixClose(arcIn.placements!.rows[0]!.pose, [20, 0, 0, 0, -Math.PI / 2, 0])
    expectMatrixClose(arcIn.placements!.rows[1]!.pose, [0, 0, 10, 0, Math.PI, 0])

    // Explicit generator preserves provided rows and mints deterministic IDs when omitted.
    const { node: explicitSet } = placeElementSet(doc, {
      name: 'ExplicitSet',
      typeId: rackType.id,
      containedIn: ground.id,
      generator: { kind: 'explicit' },
      rows: [
        { pose: [1, 0, 2, 0, 0, 0], name: 'Manual-1' },
        { placementId: 'custom_2', pose: [3, 0, 4, 0, Math.PI / 2, 0], name: 'Manual-2' },
      ],
    })
    expect(explicitSet.placements?.rows).toHaveLength(2)
    expect(explicitSet.placements?.rows[0]?.placementId).toBe('pl_0')
    expect(explicitSet.placements?.rows[1]?.placementId).toBe('custom_2')

    // Explicit row poseDelta replaces previous delta against base pose and resets cleanly on null.
    const { row: moved1 } = overridePlacement(
      doc,
      { nodeId: explicitSet.id, placementId: 'pl_0' },
      { poseDelta: [1, 0, 0, 0, 0, 0] },
    )
    expectMatrixClose(moved1.pose, [2, 0, 2, 0, 0, 0])
    const { row: moved2 } = overridePlacement(
      doc,
      { nodeId: explicitSet.id, placementId: 'pl_0' },
      { poseDelta: [2, 0, 0, 0, 0, 0] },
    )
    expectMatrixClose(moved2.pose, [3, 0, 2, 0, 0, 0])
    const { row: resetRow } = overridePlacement(
      doc,
      { nodeId: explicitSet.id, placementId: 'pl_0' },
      { poseDelta: null },
    )
    expectMatrixClose(resetRow.pose, [1, 0, 2, 0, 0, 0])
    expect(resetRow.poseDelta).toBeUndefined()
  })
})

describe('setRepetition shrink/re-grow and retainedOverrides', () => {
  test('slot-11 shrink/re-grow 12 -> 14 -> 10 -> 12 keeps stable placementIds and edits with untouched siblings', () => {
    const { doc, ground } = baseScene()
    const { node: rackType } = defineElementType(doc, {
      name: 'ServerRackType',
      bimClass: 'communications-appliance',
      shape: { kind: 'recipe', recipeId: 'pascal:equipment-rack', version: 1 },
      params: { width: 0.6, depth: 1.2, height: 2.2 },
    })

    const linear = (count: number): PlacementGenerator => ({
      kind: 'linear',
      count,
      axis: [0, 0, 1],
      pitch: 0.6,
      align: 'center',
      namePattern: 'RK-A-03-{nn}',
    })

    const { node: racks } = placeElementSet(doc, {
      name: 'RR-A-03-Racks',
      typeId: rackType.id,
      containedIn: ground.id,
      generator: linear(12),
    })

    const slot6Init = racks.placements!.rows.find((r) => r.slotKey === 'i:6')!
    const slot11Init = racks.placements!.rows.find((r) => r.slotKey === 'i:11')!
    expect(slot6Init.name).toBe('RK-A-03-07')
    expect(slot11Init.name).toBe('RK-A-03-12')

    overridePlacement(
      doc,
      { nodeId: racks.id, placementId: slot6Init.placementId },
      {
        paramOverrides: { height: 2.6 },
      },
    )
    overridePlacement(
      doc,
      { nodeId: racks.id, placementId: slot11Init.placementId },
      {
        paramOverrides: { height: 2.6 },
        slotOverrides: { frame: 'material:accent_red' },
        poseDelta: [0.15, 0, 0, 0, 0.1, 0],
      },
    )

    const beforeGrow14 = doc.snapshot()
    const slot11Edited = (doc.get(racks.id) as ElementNode).placements!.rows.find(
      (r) => r.slotKey === 'i:11',
    )!
    expect(slot11Edited.poseMode).toBe('offset')
    expectMatrixClose(slot11Edited.pose, [0.15, 0, 5.5 * 0.6, 0, 0.1, 0])

    // 12 -> 14: both edited slots remain active; poses update to count=14 alignment.
    const { node: at14 } = setRepetition(doc, racks.id, linear(14))
    expect(at14.placements!.rows).toHaveLength(14)
    expect(at14.placements!.retainedOverrides).toBeUndefined()
    const slot6At14 = at14.placements!.rows.find((r) => r.slotKey === 'i:6')!
    const slot11At14 = at14.placements!.rows.find((r) => r.slotKey === 'i:11')!
    expect(slot6At14.placementId).toBe(slot6Init.placementId)
    expect(slot6At14.paramOverrides).toEqual({ height: 2.6 })
    expect(slot11At14.placementId).toBe(slot11Init.placementId)
    expect(slot11At14.paramOverrides).toEqual({ height: 2.6 })
    expectMatrixClose(slot11At14.pose, [0.15, 0, (11 - 6.5) * 0.6, 0, 0.1, 0])

    // 14 -> 10: slot 6 stays active; slot 11 moves whole into retainedOverrides; untouched slots 10,12,13 drop.
    const { node: at10, removedPlacementIds } = setRepetition(doc, racks.id, linear(10))
    expect(at10.placements!.rows).toHaveLength(10)
    expect(removedPlacementIds).toHaveLength(4)
    expect(at10.placements!.rows.find((r) => r.slotKey === 'i:11')).toBeUndefined()
    const slot6At10 = at10.placements!.rows.find((r) => r.slotKey === 'i:6')!
    expect(slot6At10.placementId).toBe(slot6Init.placementId)
    expect(slot6At10.paramOverrides).toEqual({ height: 2.6 })

    // Complete retained row includes pose, placementId, overrides and poseDelta.
    expect(Object.keys(at10.placements!.retainedOverrides ?? {})).toEqual(['i:11'])
    expect(at10.placements!.retainedOverrides!['i:11']).toEqual(slot11At14)

    // 10 -> 12: slot 11 rehydrates with identical placementId, overrides and recomputed pose; retainedOverrides clears.
    const { node: at12 } = setRepetition(doc, racks.id, linear(12))
    expect(at12.placements!.rows).toHaveLength(12)
    expect(at12.placements!.retainedOverrides).toBeUndefined()
    const slot6At12 = at12.placements!.rows.find((r) => r.slotKey === 'i:6')!
    const slot11At12 = at12.placements!.rows.find((r) => r.slotKey === 'i:11')!
    expect(slot6At12.placementId).toBe(slot6Init.placementId)
    expect(slot6At12.paramOverrides).toEqual({ height: 2.6 })
    expect(slot11At12.placementId).toBe(slot11Init.placementId)
    expect(slot11At12.paramOverrides).toEqual({ height: 2.6 })
    expect(slot11At12.slotOverrides).toEqual({ frame: 'material:accent_red' })
    expect(slot11At12.poseMode).toBe('offset')
    expect(slot11At12.poseDelta).toEqual([0.15, 0, 0, 0, 0.1, 0])
    expectMatrixClose(slot11At12.pose, [0.15, 0, 5.5 * 0.6, 0, 0.1, 0])

    // Every untouched sibling stays completely free of overrides.
    for (const row of at12.placements!.rows) {
      if (row.slotKey === 'i:6' || row.slotKey === 'i:11') continue
      expect(row.paramOverrides).toBeUndefined()
      expect(row.slotOverrides).toBeUndefined()
      expect(row.poseDelta).toBeUndefined()
    }
    // Table after 12 -> 14 -> 10 -> 12 matches the state at 12 identically.
    expect(areSemanticValuesEqual(doc.snapshot(), beforeGrow14)).toBe(true)
  })

  test('corbelsPerBay 3 -> 2 -> 3 and large retainedOverrides have no eviction cap', () => {
    const { doc, ground } = baseScene()
    const linear = (count: number): PlacementGenerator => ({
      kind: 'linear',
      count,
      axis: [1, 0, 0],
      span: 4,
      align: 'center',
      namePattern: 'Corbel-{nn}',
    })
    const { node: corbels } = placeElementSet(doc, {
      bimClass: 'discrete-accessory',
      containedIn: ground.id,
      generator: linear(3),
    })
    const third = corbels.placements!.rows[2]!
    overridePlacement(
      doc,
      { nodeId: corbels.id, placementId: third.placementId },
      {
        paramOverrides: { projection: 0.45 },
      },
    )
    setRepetition(doc, corbels.id, linear(2))
    expect((doc.get(corbels.id) as ElementNode).placements!.rows).toHaveLength(2)
    setRepetition(doc, corbels.id, linear(3))
    const restored = (doc.get(corbels.id) as ElementNode).placements!.rows[2]!
    expect(restored.placementId).toBe(third.placementId)
    expect(restored.paramOverrides).toEqual({ projection: 0.45 })

    // No eviction cap: 80 overridden rows survive shrink to 5 and full re-grow to 85.
    const bigGen = (count: number): PlacementGenerator => ({
      kind: 'linear',
      count,
      axis: [1, 0, 0],
      pitch: 1,
      align: 'start',
      namePattern: 'Item-{nn}',
    })
    const { node: big } = placeElementSet(doc, {
      bimClass: 'column',
      containedIn: ground.id,
      generator: bigGen(85),
    })
    doc.transact(local, () => {
      for (let i = 5; i < 85; i++) {
        overridePlacement(
          doc,
          { nodeId: big.id, placementId: big.placements!.rows[i]!.placementId },
          { paramOverrides: { tag: i } },
        )
      }
    })
    setRepetition(doc, big.id, bigGen(5))
    expect(
      Object.keys((doc.get(big.id) as ElementNode).placements!.retainedOverrides ?? {}),
    ).toHaveLength(80)
    setRepetition(doc, big.id, bigGen(85))
    const bigAfter = doc.get(big.id) as ElementNode
    expect(bigAfter.placements!.retainedOverrides).toBeUndefined()
    for (let i = 5; i < 85; i++) {
      expect(bigAfter.placements!.rows[i]!.paramOverrides).toEqual({ tag: i })
    }

    // Grid shrink/re-grow preserves custom name and overrides keyed by r:<r>:c:<c>.
    const gridGen = (countX: number, countZ: number): PlacementGenerator => ({
      kind: 'grid',
      countX,
      countZ,
      pitchX: 3,
      pitchZ: 4,
      align: 'start',
      namePattern: 'G-{rr}-{cc}',
    })
    const { node: grid } = placeElementSet(doc, {
      bimClass: 'column',
      containedIn: ground.id,
      generator: gridGen(3, 3),
    })
    const corner = grid.placements!.rows.find((r) => r.slotKey === 'r:2:c:2')!
    overridePlacement(
      doc,
      { nodeId: grid.id, placementId: corner.placementId },
      { name: 'Corner-Special' },
    )
    setRepetition(doc, grid.id, gridGen(2, 2))
    expect(
      Object.keys((doc.get(grid.id) as ElementNode).placements!.retainedOverrides ?? {}),
    ).toEqual(['r:2:c:2'])
    setRepetition(doc, grid.id, gridGen(3, 3))
    const restoredCorner = (doc.get(grid.id) as ElementNode).placements!.rows.find(
      (r) => r.slotKey === 'r:2:c:2',
    )!
    expect(restoredCorner.placementId).toBe(corner.placementId)
    expect(restoredCorner.name).toBe('Corner-Special')
  })

  test('detach -> shrink -> JSON reload -> grow never resurrects detached row or composite part', () => {
    const { doc, ground } = baseScene()
    const { node: rackType } = defineElementType(doc, {
      name: 'ServerRackType',
      bimClass: 'communications-appliance',
      shape: { kind: 'recipe', recipeId: 'pascal:equipment-rack', version: 1 },
      params: { height: 2.2 },
    })
    const rackGen = (count: number): PlacementGenerator => ({
      kind: 'linear',
      count,
      axis: [0, 0, 1],
      pitch: 0.6,
      align: 'center',
      namePattern: 'RK-A-03-{nn}',
    })
    const { node: racks } = placeElementSet(doc, {
      typeId: rackType.id,
      containedIn: ground.id,
      generator: rackGen(12),
    })
    const slot11Id = racks.placements!.rows[11]!.placementId

    // Detach slot 11 -> shrink 12 -> 10.
    const { node: detachedRack } = detachPart(doc, { nodeId: racks.id, placementId: slot11Id })
    expect(detachedRack.partOf).toBeUndefined()
    expect(detachedRack.name).toBe('RK-A-03-12')
    setRepetition(doc, racks.id, rackGen(10))

    // Also build a composite elliptical bay set, detach a part on bay:7, shrink 8 -> 6.
    const { node: colType } = defineElementType(doc, {
      name: 'HalfColumnType',
      bimClass: 'column',
      shape: { kind: 'recipe', recipeId: 'pascal:extruded-profile', version: 1 },
      params: { radius: 0.45 },
    })
    const { node: bayType } = defineElementType(doc, {
      name: 'ColosseumBayType',
      bimClass: 'assembly',
      shape: { kind: 'none' },
      parts: [
        {
          partId: 'half-column',
          bimClass: 'column',
          namePattern: 'HC-L0-{nn}',
          typeId: colType.id,
          localPosition: [1.5, 0, 0.8],
          localRotation: [0, 0, 0],
        },
      ],
    })
    const bayGen = (count: number): PlacementGenerator => ({
      kind: 'ellipse',
      count,
      rx: 94.5,
      rz: 78,
      startAngle: 0,
      sweep: (Math.PI * 2 * 8) / 80,
      faceOutward: true,
      namePattern: 'BAY-L0-{nn}',
    })
    const { node: bays } = placeElementSet(doc, {
      typeId: bayType.id,
      containedIn: ground.id,
      generator: bayGen(8),
    })
    const bay7Id = bays.placements!.rows[7]!.placementId
    const { node: detachedCol } = detachPart(doc, {
      nodeId: bays.id,
      placementId: bay7Id,
      partId: 'half-column',
    })
    expect(detachedCol.name).toBe('HC-L0-08')
    setRepetition(doc, bays.id, bayGen(6))

    // Save JSON -> reload into brand-new SceneDocument.
    const beforeReload = doc.snapshot()
    const reloaded = new SceneDocument(JSON.parse(JSON.stringify(beforeReload)))
    expect(documentsEqual(beforeReload, reloaded.snapshot())).toBe(true)
    expect(areSemanticValuesEqual(beforeReload, reloaded.snapshot())).toBe(true)

    // Re-grow 10 -> 12 on racks and 6 -> 8 on bays.
    const { node: racksGrown } = setRepetition(reloaded, racks.id, rackGen(12))
    const rehydratedRack11 = racksGrown.placements!.rows.find((r) => r.slotKey === 'i:11')!
    expect(rehydratedRack11.placementId).toBe(slot11Id)
    expect(rehydratedRack11.suppressed).toBe(true)
    expect(() =>
      resolveElementTransform(reloaded, { nodeId: racks.id, placementId: slot11Id }),
    ).toThrow()
    // Active unsuppressed count is 11 + 1 standalone = 12, never 13.
    expect(racksGrown.placements!.rows.filter((r) => !r.suppressed)).toHaveLength(11)
    expect(reloaded.get(detachedRack.id)).toBeDefined()

    const { node: baysGrown } = setRepetition(reloaded, bays.id, bayGen(8))
    const rehydratedBay7 = baysGrown.placements!.rows.find((r) => r.slotKey === 'bay:7')!
    expect(rehydratedBay7.placementId).toBe(bay7Id)
    expect(rehydratedBay7.detachedParts).toEqual(['half-column'])
    expect(() =>
      resolveElementTransform(reloaded, {
        nodeId: bays.id,
        placementId: bay7Id,
        partId: 'half-column',
      }),
    ).toThrow()
  })
})

describe('detachPart world-pose equivalence and opening re-anchoring', () => {
  test('detaches container assembly child under rotated parent + foundation lift with exact world pose', () => {
    const { doc, upper } = baseScene()
    const { node: assembly } = placeElement(doc, {
      name: 'RR-B-05',
      bimClass: 'assembly',
      containedIn: upper.id,
      shape: { kind: 'none' },
      position: [4, 0.2, -3],
      rotation: [0.15, 0.85, -0.25],
    })
    const { node: sibling } = placeElement(doc, {
      name: 'SiblingPart',
      bimClass: 'column',
      partOf: { assemblyId: assembly.id, partId: 'post' },
      position: [-2, 0, 1],
      rotation: [0, 0.2, 0],
    })
    const { node: tray } = placeElement(doc, {
      name: 'CT-B-05',
      bimClass: 'cable-carrier-segment',
      partOf: { assemblyId: assembly.id, partId: 'cable-tray' },
      position: [1.2, 2.6, -0.7],
      rotation: [0.3, -0.6, 0.45],
    })

    const beforeTrayWorld = resolveElementTransform(doc, { nodeId: tray.id })
    const beforeSiblingWorld = resolveElementTransform(doc, { nodeId: sibling.id })

    // Address via { nodeId: assembly.id, partId: 'cable-tray' } to verify both container address forms.
    const { node: detached, sourceId } = detachPart(doc, {
      nodeId: assembly.id,
      partId: 'cable-tray',
    })
    expect(detached.id).toBe(tray.id)
    expect(sourceId).toBe(assembly.id)
    expect(detached.partOf).toBeUndefined()
    expect(detached.parentId).toBe(upper.id)
    expect(detached.containedIn).toBe(upper.id)
    expect(detached.provenance?.lineage).toEqual({
      op: 'make-independent',
      fromIds: [assembly.id],
    })

    const afterTrayWorld = resolveElementTransform(doc, { nodeId: detached.id })
    const afterSiblingWorld = resolveElementTransform(doc, { nodeId: sibling.id })
    expectMatrixClose(afterTrayWorld, beforeTrayWorld, 10)
    expectMatrixClose(afterSiblingWorld, beforeSiblingWorld, 12)
  })

  test('detaches placement row from rotated rack-row assembly (including gimbal lock and re-anchored opening)', () => {
    const { doc, upper } = baseScene()
    const { node: rackType } = defineElementType(doc, {
      name: 'ServerRackType',
      bimClass: 'communications-appliance',
      shape: { kind: 'recipe', recipeId: 'pascal:equipment-rack', version: 1 },
      paramSchema: [
        { id: 'width', kind: 'number', default: 0.6 },
        { id: 'height', kind: 'number', default: 2.2 },
      ],
      params: { depth: 1.2 },
      slots: { frame: 'material:steel', door: 'material:mesh' },
      contracts: { hostsOpening: [tiltedSurface] },
    })
    const { node: assembly } = placeElement(doc, {
      name: 'RR-B-05',
      bimClass: 'assembly',
      containedIn: upper.id,
      shape: { kind: 'none' },
      position: [6, 0.5, -2],
      // Gimbal-lock pitch (ry = pi/2) combined with rx and rz.
      rotation: [0.35, Math.PI / 2, -0.4],
    })
    const { node: rackSet } = placeElementSet(doc, {
      name: 'RR-B-05-Racks',
      typeId: rackType.id,
      partOf: { assemblyId: assembly.id, partId: 'racks' },
      position: [0.5, 0, 1.25],
      rotation: [-0.2, 0.5, 0.1],
      params: { rowCode: 'B-05' },
      slots: { door: 'material:perforated' },
      generator: {
        kind: 'linear',
        count: 4,
        axis: [0, 0, 1],
        pitch: 0.6,
        align: 'center',
        namePattern: 'RK-B-05-{nn}',
      },
    })
    const row1Id = rackSet.placements!.rows[1]!.placementId
    const row2Id = rackSet.placements!.rows[2]!.placementId
    overridePlacement(
      doc,
      { nodeId: rackSet.id, placementId: row1Id },
      {
        paramOverrides: { height: 2.5 },
        slotOverrides: { frame: 'material:blue' },
        poseDelta: [0.2, 0.1, -0.05, 0.1, -0.3, 0.2],
      },
    )

    const { node: vent } = cutOpening(doc, {
      name: 'Vent-B-05-02',
      hostId: rackSet.id,
      hostPlacementId: row1Id,
      surfaceId: 'sloped',
      cutMode: 'through',
      position: [0.25, -0.3, 0.02],
      rotation: [0.05, 0.1, -0.2],
      params: { width: 0.4, height: 0.3 },
    })

    const beforeRowWorld = resolveElementTransform(doc, { nodeId: rackSet.id, placementId: row1Id })
    const beforeSiblingWorld = resolveElementTransform(doc, {
      nodeId: rackSet.id,
      placementId: row2Id,
    })
    const beforeVentWorld = resolveElementTransform(doc, { nodeId: vent.id })

    const { node: detached, reanchoredOpeningIds } = detachPart(doc, {
      nodeId: rackSet.id,
      placementId: row1Id,
    })

    expect(detached.name).toBe('RK-B-05-02')
    expect(detached.partOf).toBeUndefined()
    expect(detached.parentId).toBe(upper.id)
    expect(detached.containedIn).toBe(upper.id)
    expect(detached.typeId).toBe(rackType.id)
    expect(detached.params).toEqual({
      width: 0.6,
      height: 2.5,
      depth: 1.2,
      rowCode: 'B-05',
    })
    expect(detached.slots).toEqual({ frame: 'material:blue', door: 'material:perforated' })
    expect(detached.provenance?.lineage).toEqual({
      op: 'make-independent',
      fromIds: [rackSet.id, assembly.id],
    })
    expect(reanchoredOpeningIds).toEqual([vent.id])

    const ventAfter = doc.get(vent.id) as ElementNode
    expect(ventAfter.parentId).toBe(detached.id)
    expect(ventAfter.hostedBy).toEqual({
      hostId: detached.id,
      surfaceId: 'sloped',
      cutMode: 'through',
    })

    expectMatrixClose(resolveElementTransform(doc, { nodeId: detached.id }), beforeRowWorld, 10)
    expectMatrixClose(resolveElementTransform(doc, { nodeId: vent.id }), beforeVentWorld, 10)
    expectMatrixClose(
      resolveElementTransform(doc, { nodeId: rackSet.id, placementId: row2Id }),
      beforeSiblingWorld,
      12,
    )
    expect(() =>
      resolveElementTransform(doc, { nodeId: rackSet.id, placementId: row1Id }),
    ).toThrow()
  })

  test('detaches composite assembly part with paramBindings, partOverrides, rotated parent and part-key opening', () => {
    const { doc, upper } = baseScene()
    const { node: colType } = defineElementType(doc, {
      name: 'HalfColumnType',
      bimClass: 'column',
      predefinedType: 'COLUMN',
      shape: { kind: 'recipe', recipeId: 'pascal:extruded-profile', version: 1 },
      paramSchema: [
        { id: 'height', kind: 'number', default: 8.0 },
        { id: 'radius', kind: 'number', default: 0.45 },
      ],
      params: { radius: 0.45 },
      slots: { shaft: 'material:travertine' },
      contracts: { hostsOpening: [frontSurface] },
    })
    const { node: bayType } = defineElementType(doc, {
      name: 'ColosseumBayType',
      bimClass: 'assembly',
      shape: { kind: 'none' },
      paramSchema: [{ id: 'bayHeight', kind: 'number', default: 10.5 }],
      params: { bayHeight: 10.5 },
      contracts: { hostsOpening: [frontSurface] },
      parts: [
        {
          partId: 'pier',
          bimClass: 'column',
          namePattern: 'PR-L0-{nn}',
          typeId: colType.id,
          localPosition: [-2, 0, 0],
          localRotation: [0, 0, 0],
        },
        {
          partId: 'half-column',
          bimClass: 'column',
          namePattern: 'HC-L0-{nn}',
          typeId: colType.id,
          localPosition: [2.4, 0.3, 1.1],
          localRotation: [0.1, 0.4, -0.2],
          paramBindings: { height: 'bayHeight' },
        },
      ],
    })

    const { node: bays } = placeElementSet(doc, {
      name: 'ColosseumArc',
      typeId: bayType.id,
      containedIn: upper.id,
      position: [-3, 0, 8],
      rotation: [0.05, -0.7, 0.12],
      generator: {
        kind: 'ellipse',
        count: 12,
        rx: 94.5,
        rz: 78,
        startAngle: 0.2,
        sweep: Math.PI / 3,
        faceOutward: true,
        namePattern: 'BAY-L0-{nn}',
      },
    })

    const bay11Id = bays.placements!.rows[11]!.placementId
    overridePlacement(
      doc,
      { nodeId: bays.id, placementId: bay11Id },
      {
        paramOverrides: { bayHeight: 11.2 },
      },
    )
    overridePlacement(
      doc,
      { nodeId: bays.id, placementId: bay11Id, partId: 'half-column' },
      {
        paramOverrides: { radius: 0.52 },
        slotOverrides: { shaft: 'material:marble' },
        poseDelta: [0, 0.25, -0.1, 0.05, 0.15, -0.05],
      },
    )

    const { node: niche } = cutOpening(doc, {
      name: 'Niche-12',
      hostId: bays.id,
      hostPlacementId: bay11Id,
      surfaceId: 'front',
      cutMode: 'pocket',
      depth: 0.12,
      partKey: 'half-column/shaft/front',
      position: [0.1, 1.4, 0],
      rotation: [0, 0, 0.08],
    })

    const beforePartWorld = resolveElementTransform(doc, {
      nodeId: bays.id,
      placementId: bay11Id,
      partId: 'half-column',
    })
    const beforePierWorld = resolveElementTransform(doc, {
      nodeId: bays.id,
      placementId: bay11Id,
      partId: 'pier',
    })
    const beforeNicheWorld = resolveElementTransform(doc, { nodeId: niche.id })

    const { node: detached, reanchoredOpeningIds } = detachPart(doc, {
      nodeId: bays.id,
      placementId: bay11Id,
      partId: 'half-column',
    })

    expect(detached.name).toBe('HC-L0-12')
    expect(detached.bimClass).toBe('column')
    expect(detached.predefinedType).toBe('COLUMN')
    expect(detached.typeId).toBe(colType.id)
    expect(detached.partOf).toBeUndefined()
    expect(detached.parentId).toBe(upper.id)
    expect(detached.params).toEqual({ height: 11.2, radius: 0.52 })
    expect(detached.slots).toEqual({ shaft: 'material:marble' })
    expect(reanchoredOpeningIds).toEqual([niche.id])

    expectMatrixClose(resolveElementTransform(doc, { nodeId: detached.id }), beforePartWorld, 10)
    expectMatrixClose(resolveElementTransform(doc, { nodeId: niche.id }), beforeNicheWorld, 10)
    expectMatrixClose(
      resolveElementTransform(doc, { nodeId: bays.id, placementId: bay11Id, partId: 'pier' }),
      beforePierWorld,
      12,
    )
    expect(() =>
      resolveElementTransform(doc, {
        nodeId: bays.id,
        placementId: bay11Id,
        partId: 'half-column',
      }),
    ).toThrow()
  })
})

describe('setRepetition hostedPolicy (error, delete-hosted, detach-host)', () => {
  function setupHostedSet() {
    const { doc, upper } = baseScene()
    const { node: plateType } = defineElementType(doc, {
      name: 'AtticPlateType',
      bimClass: 'plate',
      shape: { kind: 'recipe', recipeId: 'pascal:extruded-plate', version: 1 },
      contracts: { hostsOpening: [tiltedSurface] },
    })
    const { node: winType } = defineElementType(doc, {
      name: 'AtticWindowType',
      bimClass: 'window',
      shape: { kind: 'recipe', recipeId: 'pascal:framed-opening', version: 1 },
      params: { width: 1.2, height: 1.8 },
    })
    const gen = (count: number): PlacementGenerator => ({
      kind: 'linear',
      count,
      axis: [1, 0, 0],
      pitch: 3,
      align: 'start',
      namePattern: 'AT-{nn}',
    })
    const { node: plates } = placeElementSet(doc, {
      name: 'AtticPlates',
      typeId: plateType.id,
      containedIn: upper.id,
      position: [2, 1, -1],
      rotation: [0.1, 0.6, -0.2],
      generator: gen(4),
    })
    const row3Id = plates.placements!.rows[3]!.placementId
    const { node: win } = cutOpening(doc, {
      name: 'WN-L3-04',
      typeId: winType.id,
      hostId: plates.id,
      hostPlacementId: row3Id,
      surfaceId: 'sloped',
      cutMode: 'through',
      position: [0.4, -0.2, 0.05],
      rotation: [0.1, -0.2, 0.15],
    })
    return { doc, upper, plates, win, gen }
  }

  test('hostedPolicy error (default and explicit) rejects and rolls back completely', () => {
    const { doc, plates, gen } = setupHostedSet()
    expectRollback(doc, () => setRepetition(doc, plates.id, gen(2)), /hosted children/i)
    expectRollback(
      doc,
      () => setRepetition(doc, plates.id, gen(2), { hostedPolicy: 'error' }),
      /hosted children/i,
    )
  })

  test('hostedPolicy delete-hosted deletes affected hosted openings atomically with 1-step undo/redo', () => {
    const { doc, plates, win, gen } = setupHostedSet()
    const { result } = expectSingleUndoRedo(doc, () =>
      setRepetition(doc, plates.id, gen(2), { hostedPolicy: 'delete-hosted' }),
    )
    expect((result as { deletedHostedIds: string[] }).deletedHostedIds).toEqual([win.id])
    expect(doc.get(win.id)).toBeUndefined()
    expect((doc.get(plates.id) as ElementNode).placements!.rows).toHaveLength(2)
  })

  test('hostedPolicy detach-host clears hostedBy, preserves world pose under rotated host, and undoes in 1 step', () => {
    const { doc, upper, plates, win, gen } = setupHostedSet()
    const beforeWinWorld = resolveElementTransform(doc, { nodeId: win.id })

    const { result } = expectSingleUndoRedo(doc, () =>
      setRepetition(doc, plates.id, gen(2), { hostedPolicy: 'detach-host' }),
    )
    expect((result as { detachedHostedIds: string[] }).detachedHostedIds).toEqual([win.id])

    const detachedWin = doc.get(win.id) as ElementNode
    expect(detachedWin.hostedBy).toBeUndefined()
    expect(detachedWin.parentId).toBe(upper.id)
    expect(detachedWin.containedIn).toBe(upper.id)
    expectMatrixClose(resolveElementTransform(doc, { nodeId: win.id }), beforeWinWorld, 10)
  })
})

describe('cutOpening data rules and rollback on invalid refs across all ops', () => {
  test('cutOpening creates valid openings and rejects invalid host, surface, cutMode, pocket depth, and forbidden fields', () => {
    const { doc, ground } = baseScene()
    const { node: slabType } = defineElementType(doc, {
      name: 'RaisedFloorSlabType',
      bimClass: 'slab',
      shape: { kind: 'recipe', recipeId: 'pascal:extruded-slab', version: 1 },
      contracts: {
        hostsOpening: [
          topSlabSurface,
          { ...frontSurface, surfaceId: 'passive-face', cutMode: 'none' },
        ],
      },
    })
    const { node: slab } = placeElement(doc, {
      name: 'SL-HALL-A',
      typeId: slabType.id,
      containedIn: ground.id,
    })

    const { node: plenum } = cutOpening(doc, {
      name: 'OP-PLENUM-01',
      hostId: slab.id,
      surfaceId: 'top',
      position: [1.5, -2.0, 0],
      params: { width: 1.2, depth: 0.8 },
    })
    expect(plenum.bimClass).toBe('opening-element')
    expect(plenum.parentId).toBe(slab.id)
    expect(plenum.containedIn).toBe(ground.id)
    expect(plenum.hostedBy).toEqual({
      hostId: slab.id,
      surfaceId: 'top',
      cutMode: 'through',
    })

    const { node: pocket } = cutOpening(doc, {
      name: 'OP-POCKET-01',
      hostId: slab.id,
      surfaceId: 'top',
      cutMode: 'pocket',
      depth: 0.15,
      taper: 0.05,
    })
    expect(pocket.hostedBy).toEqual({
      hostId: slab.id,
      surfaceId: 'top',
      cutMode: 'pocket',
      depth: 0.15,
      taper: 0.05,
    })

    // No silent degrade to 'none': requesting a cut on a surface with cutMode 'none' must fail.
    expectRollback(
      doc,
      () =>
        cutOpening(doc, {
          hostId: slab.id,
          surfaceId: 'passive-face',
          cutMode: 'through',
        }),
      /does not accept opening cuts/i,
    )
    expectRollback(
      doc,
      () => cutOpening(doc, { hostId: slab.id, surfaceId: 'top', cutMode: 'pocket' }),
      /positive depth/i,
    )
    expectRollback(
      doc,
      () => cutOpening(doc, { hostId: slab.id, surfaceId: 'missing' }),
      /Unknown element surface/i,
    )
    expectRollback(
      doc,
      () => cutOpening(doc, { hostId: 'element_missing' as ElementNode['id'], surfaceId: 'top' }),
      /Missing element/i,
    )
    expectRollback(
      doc,
      () =>
        cutOpening(doc, {
          hostId: slab.id,
          hostPlacementId: 'missing',
          surfaceId: 'top',
        }),
      /Missing host placement/i,
    )
    expectRollback(
      doc,
      () =>
        cutOpening(doc, {
          hostId: slab.id,
          surfaceId: 'top',
          typeId: 'element-type_missing' as ElementTypeNode['id'],
        }),
      /Missing element type/i,
    )
  })

  test('every operation rolls back atomically on invalid references, schema violations and forbidden fields', () => {
    const { doc, ground, upper } = baseScene()
    const { node: type } = defineElementType(doc, {
      name: 'BaseType',
      bimClass: 'plate',
      shape: { kind: 'recipe', recipeId: 'pascal:extruded-plate', version: 1 },
      contracts: { hostsOpening: [frontSurface] },
    })
    const { node: host } = placeElementSet(doc, {
      name: 'HostSet',
      typeId: type.id,
      containedIn: ground.id,
      generator: {
        kind: 'linear',
        count: 2,
        axis: [1, 0, 0],
        pitch: 2,
        align: 'start',
        namePattern: 'P-{nn}',
      },
    })
    const row0Id = host.placements!.rows[0]!.placementId
    cutOpening(doc, { hostId: host.id, hostPlacementId: row0Id, surfaceId: 'front' })

    // defineElementType failures
    expectRollback(doc, () =>
      defineElementType(doc, {
        bimClass: 'assembly',
        shape: { kind: 'none' },
        parts: [
          {
            partId: 'p1',
            bimClass: 'column',
            namePattern: 'P',
            typeId: 'element-type_missing',
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0],
          },
        ],
      }),
    )
    expectRollback(doc, () =>
      defineElementType(doc, {
        bimClass: 'column',
        shape: { kind: 'none' },
        paramSchema: [{ id: 'w', kind: 'number', default: 'not-a-number' }],
      }),
    )
    expectRollback(doc, () =>
      defineElementType(doc, {
        bimClass: 'column',
        shape: { kind: 'none' },
        scale: [1, 1, 1],
      } as Parameters<typeof defineElementType>[1]),
    )
    expectRollback(doc, () =>
      defineElementType(doc, {
        bimClass: 'column',
        shape: { kind: 'none' },
        children: [],
      } as Parameters<typeof defineElementType>[1]),
    )

    // updateElementType failures (removing in-use surface, missing type, self-cycle in parts, non-null parentId)
    expectRollback(doc, () => updateElementType(doc, type.id, { contracts: null }))
    expectRollback(doc, () =>
      updateElementType(doc, type.id, { parentId: ground.id } as Parameters<
        typeof updateElementType
      >[2]),
    )
    expectRollback(doc, () => updateElementType(doc, 'element-type_missing', { name: 'Nope' }))
    expectRollback(doc, () =>
      updateElementType(doc, type.id, {
        parts: [
          {
            partId: 'self',
            bimClass: 'plate',
            namePattern: 'S',
            typeId: type.id,
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0],
          },
        ],
      }),
    )

    // placeElement & placeElementSet failures
    expectRollback(doc, () =>
      placeElement(doc, {
        typeId: 'element-type_missing',
        containedIn: ground.id,
      }),
    )
    expectRollback(doc, () =>
      placeElement(doc, {
        bimClass: 'column',
        containedIn: 'level_missing' as ElementNode['containedIn'],
      }),
    )
    expectRollback(doc, () =>
      placeElement(doc, {
        bimClass: 'column',
        containedIn: upper.id,
        partOf: { assemblyId: host.id, partId: 'x' },
      }),
    )
    expectRollback(doc, () =>
      placeElement(doc, {
        bimClass: 'column',
        containedIn: ground.id,
        scale: [2, 2, 2],
      } as Parameters<typeof placeElement>[1]),
    )
    expectRollback(doc, () =>
      placeElementSet(doc, {
        bimClass: 'column',
        containedIn: ground.id,
        generator: {
          kind: 'linear',
          count: 3,
          axis: [0, 0, 0],
          pitch: 1,
          align: 'start',
          namePattern: 'X',
        },
      }),
    )
    expectRollback(doc, () =>
      placeElementSet(doc, {
        bimClass: 'column',
        containedIn: ground.id,
        generator: {
          kind: 'linear',
          count: 3,
          axis: [1, 0, 0],
          pitch: 1,
          span: 2,
          align: 'start',
          namePattern: 'X',
        },
      }),
    )

    // overridePlacement & detachPart failures
    expectRollback(doc, () => overridePlacement(doc, { nodeId: host.id }, { name: 'NoId' }))
    expectRollback(doc, () =>
      overridePlacement(doc, { nodeId: host.id, placementId: 'missing' }, { name: 'Bad' }),
    )
    expectRollback(doc, () =>
      overridePlacement(
        doc,
        { nodeId: host.id, placementId: row0Id, partId: 'missing' },
        { paramOverrides: { h: 1 } },
      ),
    )
    expectRollback(doc, () =>
      overridePlacement(
        doc,
        { nodeId: host.id, placementId: row0Id },
        { pose: [0, 0, 0, 0, 0, 0], poseDelta: [1, 0, 0, 0, 0, 0] },
      ),
    )
    expectRollback(doc, () => detachPart(doc, { nodeId: host.id }))
    expectRollback(doc, () => detachPart(doc, { nodeId: host.id, placementId: 'missing' }))
  })
})

describe('1-step undo/redo and exact canonical round-trip across all 8 operations', () => {
  test('every operation is 1 undo step, replays patch/inverse identically, and round-trips canonical JSON', () => {
    const { doc, ground } = baseScene()

    // 1. defineElementType
    const { result: r1 } = expectSingleUndoRedo(doc, () =>
      defineElementType(doc, {
        name: 'PlateType',
        bimClass: 'plate',
        shape: { kind: 'recipe', recipeId: 'pascal:extruded-plate', version: 1 },
        params: { width: 2, height: 3 },
        slots: { body: 'material:concrete' },
        contracts: { hostsOpening: [frontSurface] },
      }),
    )
    const plateType = (r1 as { node: ElementTypeNode }).node

    // 2. updateElementType
    expectSingleUndoRedo(doc, () =>
      updateElementType(doc, plateType.id, { params: { height: 3.2 } }),
    )

    // 3. placeElement
    const { result: r3 } = expectSingleUndoRedo(doc, () =>
      placeElement(doc, {
        name: 'AssemblyRoot',
        bimClass: 'assembly',
        containedIn: ground.id,
        shape: { kind: 'none' },
        position: [1, 0, 2],
        rotation: [0, 0.5, 0],
      }),
    )
    const assembly = (r3 as { node: ElementNode }).node

    // 4. placeElementSet
    const gen = (count: number): PlacementGenerator => ({
      kind: 'linear',
      count,
      axis: [1, 0, 0],
      pitch: 2.5,
      align: 'center',
      namePattern: 'PL-{nn}',
    })
    const { result: r4 } = expectSingleUndoRedo(doc, () =>
      placeElementSet(doc, {
        name: 'PlateArray',
        typeId: plateType.id,
        partOf: { assemblyId: assembly.id, partId: 'plates' },
        generator: gen(4),
      }),
    )
    const plateSet = (r4 as { node: ElementNode }).node
    const row0Id = plateSet.placements!.rows[0]!.placementId
    const row3Id = plateSet.placements!.rows[3]!.placementId

    // 5. overridePlacement
    expectSingleUndoRedo(doc, () =>
      overridePlacement(
        doc,
        { nodeId: plateSet.id, placementId: row3Id },
        { paramOverrides: { height: 3.8 }, poseDelta: [0, 0.2, 0, 0, 0, 0] as Pose6 },
      ),
    )

    // 6. cutOpening
    expectSingleUndoRedo(doc, () =>
      cutOpening(doc, {
        name: 'OP-01',
        hostId: plateSet.id,
        hostPlacementId: row0Id,
        surfaceId: 'front',
        position: [0.2, 0.3, 0],
        params: { width: 1.0, height: 1.5 },
      }),
    )

    // 7. setRepetition (shrinks edited row3 into retainedOverrides)
    const beforeRepetition = doc.snapshot()
    const { result: r7 } = expectSingleUndoRedo(doc, () => setRepetition(doc, plateSet.id, gen(2)))
    const repCommit = (r7 as { commit: NonNullable<ReturnType<typeof setRepetition>['commit']> })
      .commit

    // Verify exact patch & inverse replay on an independent SceneDocument.
    const replica = new SceneDocument(beforeRepetition)
    replica.apply(repCommit.patch, replica.revision(), local)
    expect(areSemanticValuesEqual(replica.snapshot(), doc.snapshot())).toBe(true)
    replica.apply(repCommit.inverse, replica.revision(), local)
    expect(areSemanticValuesEqual(replica.snapshot(), beforeRepetition)).toBe(true)

    // 8. detachPart (detaches row0 and atomically re-anchors OP-01)
    expectSingleUndoRedo(doc, () => detachPart(doc, { nodeId: plateSet.id, placementId: row0Id }))

    // Exact canonical JSON round-trip (documentsEqual === true AND strict semantic equality).
    const finalSnapshot = doc.snapshot()
    const serialized = JSON.parse(JSON.stringify(finalSnapshot))
    const reloaded = new SceneDocument(serialized)
    expect(documentsEqual(finalSnapshot, reloaded.snapshot())).toBe(true)
    expect(areSemanticValuesEqual(finalSnapshot, reloaded.snapshot())).toBe(true)

    // Mutating the reloaded document still succeeds cleanly.
    const { node: regrown } = setRepetition(reloaded, plateSet.id, gen(4))
    expect(regrown.placements!.rows[0]!.suppressed).toBe(true)
    expect(regrown.placements!.rows[3]!.placementId).toBe(row3Id)
    expect(regrown.placements!.rows[3]!.paramOverrides).toEqual({ height: 3.8 })
  })
})

describe('reconciliation, composite detach, partKey, custom names, near-gimbal, and assembly lookup', () => {
  test('explicit repetition reconciles active and retained rows (overrides, identity, tombstones)', () => {
    const { doc, ground } = baseScene()
    const rows = [0, 1].map((i) => ({
      slotKey: `i:${i}`,
      pose: [i * 2, 0, 0, 0, 0, 0] as Pose6,
    }))
    const { node: explicit } = placeElementSet(doc, {
      id: 'element_explicit_reconcile',
      bimClass: 'column',
      containedIn: ground.id,
      generator: { kind: 'explicit' },
      rows,
    })

    const slot0Id = explicit.placements!.rows[0]!.placementId
    const slot1Id = explicit.placements!.rows[1]!.placementId

    overridePlacement(
      doc,
      { nodeId: explicit.id, placementId: slot0Id },
      { paramOverrides: { height: 9 }, poseDelta: [0, 0.5, 0, 0, 0, 0] },
    )
    const { node: detached } = detachPart(
      doc,
      { nodeId: explicit.id, placementId: slot1Id },
      { id: 'element_explicit_detached' },
    )

    // Updating unchanged explicit slots keeps existing overrides and tombstones.
    const { node: updatedInPlace } = setRepetition(doc, explicit.id, { kind: 'explicit' }, { rows })
    expect(updatedInPlace.placements!.rows[0]!.placementId).toBe(slot0Id)
    expect(updatedInPlace.placements!.rows[0]!.paramOverrides).toEqual({ height: 9 })
    expect(updatedInPlace.placements!.rows[0]!.poseDelta).toEqual([0, 0.5, 0, 0, 0, 0])
    expect(updatedInPlace.placements!.rows[1]!.placementId).toBe(slot1Id)
    expect(updatedInPlace.placements!.rows[1]!.suppressed).toBe(true)

    // Shrink -> JSON reload -> grow must rehydrate overrides and never resurrect detached row.
    setRepetition(doc, explicit.id, { kind: 'explicit' }, { rows: [] })
    const shrunk = doc.get(explicit.id) as ElementNode
    expect(shrunk.placements!.rows).toHaveLength(0)
    expect(Object.keys(shrunk.placements!.retainedOverrides ?? {}).sort()).toEqual(['i:0', 'i:1'])

    const reloaded = new SceneDocument(JSON.parse(JSON.stringify(doc.snapshot())))
    const { node: regrown } = setRepetition(reloaded, explicit.id, { kind: 'explicit' }, { rows })
    expect(regrown.placements!.retainedOverrides).toBeUndefined()
    expect(regrown.placements!.rows[0]!.placementId).toBe(slot0Id)
    expect(regrown.placements!.rows[0]!.paramOverrides).toEqual({ height: 9 })
    expectMatrixClose(regrown.placements!.rows[0]!.pose, [0, 0.5, 0, 0, 0, 0])
    expect(regrown.placements!.rows[1]!.placementId).toBe(slot1Id)
    expect(regrown.placements!.rows[1]!.suppressed).toBe(true)
    expect(reloaded.get(detached.id)).toBeDefined()
    expect(() =>
      resolveElementTransform(reloaded, { nodeId: explicit.id, placementId: slot1Id }),
    ).toThrow()

    // Absolute pose override on an explicit row also survives shrink/re-grow.
    overridePlacement(
      reloaded,
      { nodeId: explicit.id, placementId: slot0Id },
      { pose: [5, 1, -2, 0, 0.3, 0] },
    )
    setRepetition(reloaded, explicit.id, { kind: 'explicit' }, { rows: [] })
    const { node: regrownPose } = setRepetition(
      reloaded,
      explicit.id,
      { kind: 'explicit' },
      { rows },
    )
    expectMatrixClose(regrownPose.placements!.rows[0]!.pose, [5, 1, -2, 0, 0.3, 0])
  })

  test('whole composite-row detach preserves per-part pose, param, slot overrides and detachedParts', () => {
    const { doc, upper } = baseScene()
    const { node: partType } = defineElementType(doc, {
      id: 'element-type_comp_part',
      bimClass: 'column',
      shape: { kind: 'none' },
      params: { height: 2 },
      contracts: { hostsOpening: [frontSurface] },
    })
    const { node: assemblyType } = defineElementType(doc, {
      id: 'element-type_comp_assembly',
      bimClass: 'assembly',
      shape: { kind: 'none' },
      params: { h: 3 },
      contracts: { hostsOpening: [frontSurface] },
      parts: [
        {
          partId: 'p',
          bimClass: 'column',
          typeId: partType.id,
          namePattern: 'P-{n}',
          localPosition: [1, 0, 0],
          localRotation: [0, 0, 0],
          paramBindings: { height: 'h' },
        },
        {
          partId: 'q',
          bimClass: 'column',
          typeId: partType.id,
          namePattern: 'Q-{n}',
          localPosition: [-1, 0, 0],
          localRotation: [0, 0, 0],
        },
      ],
    })
    const { node: set } = placeElementSet(doc, {
      id: 'element_comp_set',
      typeId: assemblyType.id,
      containedIn: upper.id,
      rotation: [0.3, 0.7, 0.2],
      generator: {
        kind: 'linear',
        count: 3,
        axis: [1, 0, 0],
        pitch: 2,
        align: 'start',
        namePattern: 'R-{n}',
      },
    })
    const rowId = set.placements!.rows[1]!.placementId
    overridePlacement(
      doc,
      { nodeId: set.id, placementId: rowId, partId: 'p' },
      {
        poseDelta: [0, 4, 0, 0, 0.2, 0],
        paramOverrides: { height: 9 },
        slotOverrides: { paint: 'red' },
      },
    )
    // Detach sibling part q first so the row carries both partOverrides and detachedParts.
    detachPart(doc, { nodeId: set.id, placementId: rowId, partId: 'q' })

    const beforeRowWorld = resolveElementTransform(doc, { nodeId: set.id, placementId: rowId })
    const beforePartWorld = resolveElementTransform(doc, {
      nodeId: set.id,
      placementId: rowId,
      partId: 'p',
    })

    const { node: detachedWhole } = detachPart(
      doc,
      { nodeId: set.id, placementId: rowId },
      { id: 'element_comp_whole' },
    )
    expect(detachedWhole.typeId).toBe(assemblyType.id)
    expect(detachedWhole.placements?.generator).toEqual({ kind: 'explicit' })
    expect(detachedWhole.placements?.rows).toHaveLength(1)
    const detachedRow = detachedWhole.placements!.rows[0]!
    expect(detachedRow.partOverrides).toEqual({
      p: {
        poseDelta: [0, 4, 0, 0, 0.2, 0],
        paramOverrides: { height: 9 },
        slotOverrides: { paint: 'red' },
      },
    })
    expect(detachedRow.detachedParts).toEqual(['q'])

    expectMatrixClose(
      resolveElementTransform(doc, { nodeId: detachedWhole.id }),
      beforeRowWorld,
      10,
    )
    expectMatrixClose(
      resolveElementTransform(doc, {
        nodeId: detachedWhole.id,
        placementId: detachedRow.placementId,
        partId: 'p',
      }),
      beforePartWorld,
      10,
    )
    expect(() =>
      resolveElementTransform(doc, {
        nodeId: detachedWhole.id,
        placementId: detachedRow.placementId,
        partId: 'q',
      }),
    ).toThrow()

    // Detaching part p from the standalone composite preserves its merged params, slots, and pose.
    const { node: detachedPartP } = detachPart(doc, {
      nodeId: detachedWhole.id,
      placementId: detachedRow.placementId,
      partId: 'p',
    })
    expect(detachedPartP.params).toEqual({ height: 9 })
    expect(detachedPartP.slots).toEqual({ paint: 'red' })
    expectMatrixClose(
      resolveElementTransform(doc, { nodeId: detachedPartP.id }),
      beforePartWorld,
      10,
    )

    // Whole composite-row detach with a hosted part opening re-anchors to the standalone composite
    // and subsequently follows the part if that part is detached from the standalone composite.
    const row2Id = set.placements!.rows[2]!.placementId
    overridePlacement(
      doc,
      { nodeId: set.id, placementId: row2Id, partId: 'p' },
      { poseDelta: [0, 1.5, 0, 0, -0.25, 0], paramOverrides: { height: 7 } },
    )
    const { node: opening } = cutOpening(doc, {
      hostId: set.id,
      hostPlacementId: row2Id,
      surfaceId: 'front',
      partKey: 'p/shaft/front',
      position: [0.2, 0.3, 0],
    })
    const beforeRow2PartWorld = resolveElementTransform(doc, {
      nodeId: set.id,
      placementId: row2Id,
      partId: 'p',
    })
    const beforeOpeningWorld = resolveElementTransform(doc, { nodeId: opening.id })
    const { node: detachedRow2, reanchoredOpeningIds } = detachPart(doc, {
      nodeId: set.id,
      placementId: row2Id,
    })
    expect(reanchoredOpeningIds).toEqual([opening.id])
    expectMatrixClose(
      resolveElementTransform(doc, {
        nodeId: detachedRow2.id,
        placementId: detachedRow2.placements!.rows[0]!.placementId,
        partId: 'p',
      }),
      beforeRow2PartWorld,
      10,
    )
    expectMatrixClose(resolveElementTransform(doc, { nodeId: opening.id }), beforeOpeningWorld, 10)
    const { node: detachedRow2Part, reanchoredOpeningIds: partReanchored } = detachPart(doc, {
      nodeId: detachedRow2.id,
      placementId: detachedRow2.placements!.rows[0]!.placementId,
      partId: 'p',
    })
    expect(partReanchored).toEqual([opening.id])
    expect((doc.get(opening.id) as ElementNode).hostedBy?.hostId).toBe(detachedRow2Part.id)
    expect((doc.get(opening.id) as ElementNode).hostedBy?.hostPlacementId).toBeUndefined()
    expectMatrixClose(resolveElementTransform(doc, { nodeId: opening.id }), beforeOpeningWorld, 10)
  })

  test('opening partKey matches only segment 0 assembly partId in both cutOpening and detachPart', () => {
    const { doc, ground } = baseScene()
    const { node: partType } = defineElementType(doc, {
      id: 'element-type_open_part',
      bimClass: 'column',
      shape: { kind: 'none' },
      contracts: { hostsOpening: [frontSurface] },
    })
    const { node: twoPartType } = defineElementType(doc, {
      id: 'element-type_two_parts',
      bimClass: 'assembly',
      shape: { kind: 'none' },
      contracts: { hostsOpening: [frontSurface] },
      parts: ['panel', 'shaft'].map((partId, i) => ({
        partId,
        bimClass: 'column' as const,
        typeId: partType.id,
        namePattern: partId,
        localPosition: [i * 10, 0, 0] as [number, number, number],
        localRotation: [0, 0, 0] as [number, number, number],
      })),
    })
    const { node: set } = placeElementSet(doc, {
      id: 'element_two_parts',
      typeId: twoPartType.id,
      containedIn: ground.id,
      generator: {
        kind: 'linear',
        count: 2,
        axis: [1, 0, 0],
        pitch: 2,
        align: 'start',
        namePattern: 'R-{n}',
      },
    })
    const row0Id = set.placements!.rows[0]!.placementId

    // cutOpening rejects unknown segment-0 assembly partId on composite hosts.
    expectRollback(
      doc,
      () =>
        cutOpening(doc, {
          hostId: set.id,
          hostPlacementId: row0Id,
          surfaceId: 'front',
          partKey: 'missing/shaft/front',
        }),
      /Unknown element part/i,
    )

    const { node: opening } = cutOpening(doc, {
      id: 'element_panel_opening',
      hostId: set.id,
      hostPlacementId: row0Id,
      surfaceId: 'front',
      partKey: 'panel/shaft/front',
    })

    // Detaching sibling `shaft` must not steal `panel`'s opening.
    const detachShaft = detachPart(
      doc,
      { nodeId: set.id, placementId: row0Id, partId: 'shaft' },
      { id: 'element_detached_shaft' },
    )
    expect(detachShaft.reanchoredOpeningIds).toEqual([])
    expect((doc.get(opening.id) as ElementNode).hostedBy).toEqual({
      hostId: set.id,
      hostPlacementId: row0Id,
      surfaceId: 'front',
      cutMode: 'through',
      partKey: 'panel/shaft/front',
    })
    expectRollback(
      doc,
      () =>
        cutOpening(doc, {
          hostId: set.id,
          hostPlacementId: row0Id,
          surfaceId: 'front',
          partKey: 'shaft/body/front',
        }),
      /Element part is detached/i,
    )

    // Detaching `panel` re-anchors `panel`'s opening cleanly.
    const beforeOpeningWorld = resolveElementTransform(doc, { nodeId: opening.id })
    const detachPanel = detachPart(
      doc,
      { nodeId: set.id, placementId: row0Id, partId: 'panel' },
      { id: 'element_detached_panel' },
    )
    expect(detachPanel.reanchoredOpeningIds).toEqual([opening.id])
    expect((doc.get(opening.id) as ElementNode).hostedBy?.hostId).toBe(detachPanel.node.id)
    expectMatrixClose(resolveElementTransform(doc, { nodeId: opening.id }), beforeOpeningWorld, 10)
  })

  test('explicit name overrides persist across intermediate matching patterns and reload', () => {
    const { doc, ground } = baseScene()
    const linear = (count: number, namePattern: string): PlacementGenerator => ({
      kind: 'linear',
      count,
      axis: [1, 0, 0],
      pitch: 2,
      align: 'start',
      namePattern,
    })
    const { node: set } = placeElementSet(doc, {
      id: 'element_custom_names',
      bimClass: 'column',
      containedIn: ground.id,
      generator: linear(3, 'R-{n}'),
    })
    const row1Id = set.placements!.rows[1]!.placementId
    overridePlacement(doc, { nodeId: set.id, placementId: row1Id }, { name: 'CUSTOM-2' })

    // Pattern temporarily coincides with the custom name, then changes again.
    setRepetition(doc, set.id, linear(3, 'CUSTOM-{n}'))
    setRepetition(doc, set.id, linear(3, 'NEW-{n}'))
    const afterPatternChange = doc.get(set.id) as ElementNode
    expect(afterPatternChange.placements!.rows[0]!.name).toBe('NEW-1')
    expect(afterPatternChange.placements!.rows[1]!.name).toBe('CUSTOM-2')
    expect(afterPatternChange.placements!.rows[2]!.name).toBe('NEW-3')

    // Survives shrink -> JSON reload -> grow under yet another pattern.
    setRepetition(doc, set.id, linear(1, 'SHRUNK-{n}'))
    const reloaded = new SceneDocument(JSON.parse(JSON.stringify(doc.snapshot())))
    setRepetition(reloaded, set.id, linear(3, 'GROWN-{n}'))
    const regrown = reloaded.get(set.id) as ElementNode
    expect(regrown.placements!.rows[1]!.name).toBe('CUSTOM-2')

    // Clearing the explicit name via null returns the row to following the pattern.
    overridePlacement(reloaded, { nodeId: set.id, placementId: row1Id }, { name: null })
    setRepetition(reloaded, set.id, linear(3, 'FINAL-{n}'))
    expect((reloaded.get(set.id) as ElementNode).placements!.rows[1]!.name).toBe('FINAL-2')
  })

  test('near-gimbal detach preserves world orientation to 1e-9', () => {
    const { doc, upper } = baseScene()
    const { node: set } = placeElementSet(doc, {
      id: 'element_near_gimbal',
      bimClass: 'column',
      containedIn: upper.id,
      rotation: [0.4, Math.PI / 2 - 3e-4, 0.7],
      generator: {
        kind: 'linear',
        count: 2,
        axis: [1, 0, 0],
        pitch: 2,
        align: 'start',
        namePattern: 'G-{n}',
      },
    })
    const row0Id = set.placements!.rows[0]!.placementId
    const before = resolveElementTransform(doc, { nodeId: set.id, placementId: row0Id })
    const { node: detached } = detachPart(doc, { nodeId: set.id, placementId: row0Id })
    const after = resolveElementTransform(doc, { nodeId: detached.id })
    const maxError = Math.max(...Array.from(before, (v, i) => Math.abs(v - after[i]!)))
    expect(maxError).toBeLessThan(1e-9)

    // Also test root-contained near-gimbal orientations directly (positive, negative, and tighter).
    for (const pitch of [Math.PI / 2 - 3e-4, -(Math.PI / 2 - 3e-4), Math.PI / 2 - 1e-7]) {
      const plain = new SceneDocument()
      const { node: plainSet } = placeElementSet(plain, {
        bimClass: 'column',
        rotation: [0.4, pitch, 0.7],
        generator: {
          kind: 'linear',
          count: 2,
          axis: [1, 0, 0],
          pitch: 2,
          align: 'start',
          namePattern: 'G-{n}',
        },
      })
      const plainRow0Id = plainSet.placements!.rows[0]!.placementId
      const beforePlain = resolveElementTransform(plain, {
        nodeId: plainSet.id,
        placementId: plainRow0Id,
      })
      const { node: detachedPlain } = detachPart(plain, {
        nodeId: plainSet.id,
        placementId: plainRow0Id,
      })
      const afterPlain = resolveElementTransform(plain, { nodeId: detachedPlain.id })
      const maxPlainError = Math.max(
        ...Array.from(beforePlain, (v, i) => Math.abs(v - afterPlain[i]!)),
      )
      expect(maxPlainError).toBeLessThan(1e-9)
    }
  })

  test('assembly-address detach finds members hosted elsewhere through byAssembly', () => {
    const { doc, ground } = baseScene()
    const { node: assembly } = placeElement(doc, {
      id: 'element_container_asm',
      bimClass: 'assembly',
      containedIn: ground.id,
    })
    const { node: host } = placeElement(doc, {
      id: 'element_other_host',
      bimClass: 'slab',
      containedIn: ground.id,
      contracts: { hostsOpening: [frontSurface] },
    })
    const { node: member } = cutOpening(doc, {
      id: 'element_hosted_member',
      hostId: host.id,
      surfaceId: 'front',
      partOf: { assemblyId: assembly.id, partId: 'window' },
      position: [0.5, 0.25, 0],
      rotation: [0, 0, 0.1],
    })
    expect(member.parentId).toBe(host.id)
    expect(member.partOf).toEqual({ assemblyId: assembly.id, partId: 'window' })

    const beforeWorld = resolveElementTransform(doc, { nodeId: member.id })
    const { result } = expectSingleUndoRedo(doc, () =>
      detachPart(doc, { nodeId: assembly.id, partId: 'window' }),
    )
    const detached = (result as ReturnType<typeof detachPart>).node
    expect(detached.id).toBe(member.id)
    expect(detached.partOf).toBeUndefined()
    expect(detached.hostedBy?.hostId).toBe(host.id)
    expect(detached.parentId).toBe(host.id)
    expect(detached.provenance?.lineage).toEqual({
      op: 'make-independent',
      fromIds: [assembly.id],
    })
    expectMatrixClose(resolveElementTransform(doc, { nodeId: detached.id }), beforeWorld, 12)
    expect(doc.byAssembly(assembly.id)).toEqual([])

    // Ambiguous partId across a hosted member and a direct child is detected via byAssembly.
    cutOpening(doc, {
      hostId: host.id,
      surfaceId: 'front',
      partOf: { assemblyId: assembly.id, partId: 'dup' },
    })
    placeElement(doc, {
      bimClass: 'column',
      partOf: { assemblyId: assembly.id, partId: 'dup' },
    })
    expectRollback(
      doc,
      () => detachPart(doc, { nodeId: assembly.id, partId: 'dup' }),
      /Ambiguous assembly partId/i,
    )
  })
})
