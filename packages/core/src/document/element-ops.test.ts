import { describe, expect, test } from 'bun:test'
import { resolveElementTransform } from '../lib/element-transform'
import { BuildingNode, LevelNode, SlabNode } from '../schema'
import type {
  ElementAddress,
  ElementNode,
  PlacementGenerator,
  Pose6,
} from '../schema/nodes/element'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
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

type V3 = [number, number, number]
type Linear = Extract<PlacementGenerator, { kind: 'linear' }>
const local = { origin: 'local', history: 'record' } as const
const shape = { kind: 'none' } as const
const square = (h: number) => [-h, h, h, -h].map((x, i): [number, number] => [x, i < 2 ? -h : h])
const surface = (surfaceId: string, origin: V3, uAxis: V3, normal: V3) => ({
  surfaceId,
  frame: { origin, uAxis, normal },
  polygon: square(4),
  thickness: 0.2,
  cutMode: 'analytic-2d' as const,
})
const frontSurface = surface('front', [0, 0, 0.5], [1, 0, 0], [0, 0, 1])
const tiltedSurface = surface('sloped', [0.5, 1.2, 0.25], [0, 1, 0], [0.6, 0, 0.8])
const topSurface = surface('top', [0, 0.4, 0], [1, 0, 0], [0, 1, 0])
const lin = (count: number, o: Partial<Linear> = {}): PlacementGenerator => ({
  kind: 'linear',
  count,
  axis: [1, 0, 0],
  pitch: 2,
  align: 'start',
  namePattern: 'R-{n}',
  ...o,
})
/** Key-order-free deep equality (canonical JSON) plus the capability's semantic equality. */
function expectSame(actual: unknown, expected: unknown) {
  expect(actual).toEqual(expected)
  expect(areSemanticValuesEqual(actual, expected)).toBe(true)
}
/** Save -> JSON -> reload into a fresh document, asserting the round trip is exact. */
function reload(doc: SceneDocument) {
  const reloaded = new SceneDocument(JSON.parse(JSON.stringify(doc.snapshot())))
  expectSame(reloaded.snapshot(), doc.snapshot())
  return reloaded
}
const el = (doc: SceneDocument, id: string) => doc.get(id as ElementNode['id']) as ElementNode
const slot = (n: ElementNode, key: string) => n.placements!.rows.find((r) => r.slotKey === key)
const ids = (n: ElementNode) => n.placements!.rows.map((r) => r.placementId)
const world = (doc: SceneDocument, address: ElementAddress) => resolveElementTransform(doc, address)
function expectClose(actual: ArrayLike<number>, expected: ArrayLike<number>) {
  expect(actual.length).toBe(expected.length)
  expect(Math.max(...Array.from(expected, (e, i) => Math.abs(actual[i]! - e)))).toBeLessThan(1e-9)
}
/** Rotated building with a foundation-lifted ground level and an upper level. */
function baseScene() {
  const doc = new SceneDocument()
  const building = BuildingNode.parse({ id: 'building_main', position: [10, 0, -4] })
  const ground = LevelNode.parse({ id: 'level_ground', parentId: building.id, level: 0 })
  const upper = LevelNode.parse({ id: 'level_upper', parentId: building.id, level: 1 })
  const slab = SlabNode.parse({
    parentId: ground.id,
    plateRole: 'base',
    polygon: square(5),
    foundation: { type: 'solid', height: 0.5 },
  })
  building.rotation = [0, Math.PI / 3, 0]
  upper.baseElevation = 0.25
  doc.transact(local, (tx) =>
    tx.createNodes([building, ground, slab, upper].map((node) => ({ node }))),
  )
  doc.history.clear()
  return { doc, ground, upper }
}
function expectRollback(doc: SceneDocument, run: () => unknown, message?: RegExp) {
  const before = doc.snapshot()
  const revision = doc.revision()
  const { past, future } = doc.history.entries()
  expect(run).toThrow(message)
  expect(doc.snapshot()).toEqual(before)
  expect(doc.revision()).toEqual(revision)
  expect(doc.history.entries().past.length).toBe(past.length)
  expect(doc.history.entries().future.length).toBe(future.length)
}
function expectSingleUndoRedo<R extends { commit: unknown }>(doc: SceneDocument, run: () => R) {
  const before = doc.snapshot()
  const pastBefore = doc.history.entries().past.length
  const result = run()
  expect(result.commit).not.toBeNull()
  const after = doc.snapshot()
  expect(doc.history.entries().past.length).toBe(pastBefore + 1)
  doc.history.undo()
  expectSame(doc.snapshot(), before)
  doc.history.redo()
  expectSame(doc.snapshot(), after)
  return result
}
/**
 * Detaches `address` and asserts the standalone node keeps the world pose `from` had, every
 * `watched` address keeps its world pose, and a detached row/part address stops resolving.
 */
function detachKeepsWorld(
  doc: SceneDocument,
  address: ElementAddress,
  { from = address, watched = [] }: { from?: ElementAddress; watched?: ElementAddress[] } = {},
) {
  const before = world(doc, from)
  const watchedBefore = watched.map((a) => world(doc, a))
  const result = detachPart(doc, address)
  expectClose(world(doc, { nodeId: result.node.id }), before)
  for (const [i, a] of watched.entries()) expectClose(world(doc, a), watchedBefore[i]!)
  if (address.placementId) expect(() => world(doc, address)).toThrow()
  return result
}
/** Assembly type with a `pier` part and a `half-column` part bound to the row's bayHeight. */
function compositeType(doc: SceneDocument) {
  const { node: part } = defineElementType(doc, {
    shape,
    bimClass: 'column',
    predefinedType: 'COLUMN',
    params: { height: 8, radius: 0.45 },
    slots: { shaft: 'material:travertine' },
    contracts: { hostsOpening: [frontSurface] },
  })
  const common = { bimClass: 'column' as const, typeId: part.id }
  const at = (localPosition: V3, localRotation: V3 = [0, 0, 0]) => ({
    localPosition,
    localRotation,
  })
  return defineElementType(doc, {
    shape,
    bimClass: 'assembly',
    params: { bayHeight: 10.5 },
    contracts: { hostsOpening: [frontSurface] },
    parts: [
      { ...common, ...at([-2, 0, 0]), partId: 'pier', namePattern: 'PR-{nn}' },
      {
        ...common,
        ...at([2.4, 0.3, 1.1], [0.1, 0.4, -0.2]),
        partId: 'half-column',
        namePattern: 'HC-{nn}',
        paramBindings: { height: 'bayHeight' },
      },
    ],
  }).node
}

describe('type and placement operations', () => {
  test('updateElementType merges, null deletes keys, and placements inherit the type class', () => {
    const { doc, ground } = baseScene()
    const { node: type } = defineElementType(doc, {
      shape,
      bimClass: 'communications-appliance',
      params: { width: 0.6, height: 2.2 },
      slots: { frame: 'material:steel', door: 'material:mesh' },
    })
    expect(type.parentId).toBeNull()
    const { node: updated } = updateElementType(doc, type.id, {
      params: { height: 2.3, temp: true },
      slots: { door: null, trim: 'material:silver' },
      predefinedType: 'RACK',
    })
    expect(updated.params).toEqual({ width: 0.6, height: 2.3, temp: true })
    expect(updated.slots).toEqual({ frame: 'material:steel', trim: 'material:silver' })
    const cleared = updateElementType(doc, type.id, {
      params: { temp: null },
      predefinedType: null,
    })
    expect(Object.hasOwn(cleared.node, 'predefinedType')).toBe(false)
    expect(cleared.node.params).toEqual({ width: 0.6, height: 2.3 })
    const { node: placed } = placeElement(doc, { typeId: type.id, containedIn: ground.id })
    expect(placed.bimClass).toBe('communications-appliance')
  })
  test('generators mint deterministic slots, names and poses; poseDelta replaces and resets', () => {
    const { doc } = baseScene()
    const place = (generator: PlacementGenerator) =>
      placeElementSet(doc, { bimClass: 'column', generator }).node.placements!.rows
    const gridSpec = { kind: 'grid', countX: 3, countZ: 2, pitchX: 4, pitchZ: 6 } as const
    const grid = place({ ...gridSpec, align: 'center', namePattern: 'C-R{rr}-C{cc}' })
    expect(grid).toHaveLength(6)
    expect([grid[0]!, grid[5]!].map((r) => [r.slotKey, r.name, r.pose])).toEqual([
      ['r:0:c:0', 'C-R01-C01', [-4, 0, -3, 0, 0, 0]],
      ['r:1:c:2', 'C-R02-C03', [4, 0, 3, 0, 0, 0]],
    ])
    // Outward ellipse rows face along the normal; inward rows face the center.
    const ellipse = { kind: 'ellipse', count: 4, rx: 20, rz: 10, startAngle: 0 } as const
    for (const [faceOutward, ry0, ry1] of [
      [true, Math.PI / 2, 0],
      [false, -Math.PI / 2, Math.PI],
    ] as const) {
      const rows = place({ ...ellipse, sweep: 2 * Math.PI, faceOutward, namePattern: 'BAY-{nn}' })
      expect([rows[0]!.slotKey, rows[3]!.name]).toEqual(['bay:0', 'BAY-04'])
      expectClose(rows[0]!.pose, [20, 0, 0, 0, ry0, 0])
      expectClose(rows[1]!.pose, [0, 0, 10, 0, ry1, 0])
    }
    const { node: set } = placeElementSet(doc, {
      bimClass: 'column',
      generator: { kind: 'explicit' },
      rows: [{ pose: [1, 0, 2, 0, 0, 0] }, { placementId: 'custom_2', pose: [3, 0, 4, 0, 0, 0] }],
    })
    expect(ids(set)).toEqual(['pl_0', 'custom_2'])
    const at = { nodeId: set.id, placementId: 'pl_0' }
    overridePlacement(doc, at, { poseDelta: [1, 0, 0, 0, 0, 0] })
    const moved = overridePlacement(doc, at, { poseDelta: [2, 0, 0, 0, 0, 0] }).row
    expectClose(moved.pose, [3, 0, 2, 0, 0, 0])
    const { row: reset } = overridePlacement(doc, at, { poseDelta: null })
    expectClose(reset.pose, [1, 0, 2, 0, 0, 0])
    expect(reset.poseDelta).toBeUndefined()
  })
})

describe('setRepetition retained overrides and tombstones', () => {
  test('shrink retains whole edited rows (no cap) and re-grow restores identity and overrides', () => {
    const { doc } = baseScene()
    const gen = (n: number) => lin(n, { pitch: 0.6, align: 'center', namePattern: 'RK-{nn}' })
    const { node: racks } = placeElementSet(doc, { bimClass: 'column', generator: gen(12) })
    const id11 = slot(racks, 'i:11')!.placementId
    expect(slot(racks, 'i:11')!.name).toBe('RK-12')
    const edit = (key: string, extra = {}) =>
      overridePlacement(
        doc,
        { nodeId: racks.id, placementId: slot(racks, key)!.placementId },
        { paramOverrides: { h: 2.6 }, ...extra },
      )
    edit('i:6')
    edit('i:11', { slotOverrides: { frame: 'red' }, poseDelta: [0, 0, 0.15, 0, 0.1, 0] })
    const at12 = doc.snapshot()
    expectClose(slot(el(doc, racks.id), 'i:11')!.pose, [5.5 * 0.6, 0, 0.15, 0, 0.1, 0])
    const row11At14 = slot(setRepetition(doc, racks.id, gen(14)).node, 'i:11')!
    expect(row11At14.placementId).toBe(id11)
    expectClose(row11At14.pose, [4.5 * 0.6, 0, 0.15, 0, 0.1, 0])
    const { node: at10, removedPlacementIds } = setRepetition(doc, racks.id, gen(10))
    expect(removedPlacementIds).toHaveLength(4)
    expect(slot(at10, 'i:6')!.paramOverrides).toEqual({ h: 2.6 })
    expect(at10.placements!.retainedOverrides).toEqual({ 'i:11': row11At14 })
    const { node: back } = setRepetition(doc, racks.id, gen(12))
    expect(back.placements!.retainedOverrides).toBeUndefined()
    expect(areSemanticValuesEqual(doc.snapshot(), at12)).toBe(true)
    const { node: big } = placeElementSet(doc, { bimClass: 'column', generator: lin(85) })
    doc.transact(local, () => {
      for (let i = 5; i < 85; i++) {
        const placementId = big.placements!.rows[i]!.placementId
        overridePlacement(doc, { nodeId: big.id, placementId }, { paramOverrides: { tag: i } })
      }
    })
    setRepetition(doc, big.id, lin(5))
    expect(Object.keys(el(doc, big.id).placements!.retainedOverrides!)).toHaveLength(80)
    const regrown = setRepetition(doc, big.id, lin(85)).node.placements!.rows
    for (let i = 5; i < 85; i++) expect(regrown[i]!.paramOverrides).toEqual({ tag: i })
  })
  test('detach -> shrink -> JSON reload -> grow never resurrects a detached row or part', () => {
    const { doc, ground } = baseScene()
    const { node: racks } = placeElementSet(doc, { bimClass: 'column', generator: lin(12) })
    const rack11 = { nodeId: racks.id, placementId: ids(racks)[11]! }
    const { node: rack } = detachPart(doc, rack11)
    expect([rack.name, rack.partOf]).toEqual(['R-12', undefined])
    setRepetition(doc, racks.id, lin(10))
    const assembly = compositeType(doc)
    const bayInput = { typeId: assembly.id, containedIn: ground.id, generator: lin(8) }
    const { node: bays } = placeElementSet(doc, bayInput)
    const part = { nodeId: bays.id, placementId: ids(bays)[7]!, partId: 'half-column' }
    expect(detachPart(doc, part).node.name).toBe('HC-08')
    setRepetition(doc, bays.id, lin(6))
    const reloaded = reload(doc)
    const grown = setRepetition(reloaded, racks.id, lin(12)).node
    expect(slot(grown, 'i:11')).toMatchObject({ placementId: rack11.placementId, suppressed: true })
    expect(grown.placements!.rows.filter((r) => !r.suppressed)).toHaveLength(11)
    expect(() => world(reloaded, rack11)).toThrow()
    expect(reloaded.get(rack.id)).toBeDefined()
    const baysGrown = setRepetition(reloaded, bays.id, lin(8)).node
    expect(slot(baysGrown, 'i:7')!.detachedParts).toEqual(['half-column'])
    expect(() => world(reloaded, part)).toThrow()
  })
  test('hostedPolicy: error rolls back; delete-hosted and detach-host are one undo step', () => {
    function hostedSet() {
      const { doc, upper } = baseScene()
      const contracts = { hostsOpening: [tiltedSurface] }
      const { node: type } = defineElementType(doc, { bimClass: 'plate', shape, contracts })
      const rotation: V3 = [0.1, 0.6, -0.2]
      const input = { typeId: type.id, containedIn: upper.id, rotation, generator: lin(4) }
      const { node: plates } = placeElementSet(doc, input)
      const host = { hostId: plates.id, hostPlacementId: ids(plates)[3], surfaceId: 'sloped' }
      const { node: win } = cutOpening(doc, { ...host, position: [0.4, -0.2, 0.05] })
      const shrink = (hostedPolicy?: 'error' | 'delete-hosted' | 'detach-host') =>
        setRepetition(doc, plates.id, lin(2), { hostedPolicy })
      return { doc, upper, win, shrink }
    }
    const errored = hostedSet()
    expectRollback(errored.doc, () => errored.shrink(), /hosted children/i)
    expectRollback(errored.doc, () => errored.shrink('error'), /hosted children/i)
    const deleted = hostedSet()
    const deleteResult = expectSingleUndoRedo(deleted.doc, () => deleted.shrink('delete-hosted'))
    expect(deleteResult.deletedHostedIds).toEqual([deleted.win.id])
    expect(deleted.doc.get(deleted.win.id)).toBeUndefined()
    const { doc, upper, win, shrink } = hostedSet()
    const before = world(doc, { nodeId: win.id })
    const detached = expectSingleUndoRedo(doc, () => shrink('detach-host'))
    expect(detached.detachedHostedIds).toEqual([win.id])
    expect(el(doc, win.id)).toMatchObject({ parentId: upper.id, containedIn: upper.id })
    expect(el(doc, win.id).hostedBy).toBeUndefined()
    expectClose(world(doc, { nodeId: win.id }), before)
  })
})

describe('detachPart', () => {
  test('assembly address detaches direct and hosted-elsewhere members; ambiguity rolls back', () => {
    const { doc, upper } = baseScene()
    const { node: assembly } = placeElement(doc, {
      bimClass: 'assembly',
      containedIn: upper.id,
      position: [4, 0.2, -3],
      rotation: [0.15, 0.85, -0.25],
    })
    const partOf = (partId: string) => ({ assemblyId: assembly.id, partId })
    const member = (partId: string, position: V3, rotation: V3) =>
      placeElement(doc, { bimClass: 'column', partOf: partOf(partId), position, rotation }).node
    const sibling = member('post', [-2, 0, 1], [0, 0.2, 0])
    const tray = member('tray', [1.2, 2.6, -0.7], [0.3, -0.6, 0.45])
    const contracts = { hostsOpening: [frontSurface] }
    const { node: host } = placeElement(doc, { bimClass: 'slab', containedIn: upper.id, contracts })
    const win = cutOpening(doc, {
      hostId: host.id,
      surfaceId: 'front',
      partOf: partOf('window'),
      rotation: [0, 0, 0.1],
    }).node
    expect(win.parentId).toBe(host.id)
    const watched = [{ nodeId: sibling.id }]
    const detached = (partId: string, from: string) =>
      detachKeepsWorld(doc, { nodeId: assembly.id, partId }, { from: { nodeId: from }, watched })
    const { node: trayOut, sourceId } = detached('tray', tray.id)
    expect([trayOut.id, sourceId, trayOut.partOf]).toEqual([tray.id, assembly.id, undefined])
    expect(trayOut).toMatchObject({ parentId: upper.id, containedIn: upper.id })
    const { node } = expectSingleUndoRedo(doc, () => detached('window', win.id))
    expect([node.id, node.partOf, node.parentId]).toEqual([win.id, undefined, host.id])
    expect(node.hostedBy?.hostId).toBe(host.id)
    expect(node.provenance?.lineage).toEqual({ op: 'make-independent', fromIds: [assembly.id] })
    expect(doc.byAssembly(assembly.id).map((n) => n.id)).toEqual([sibling.id])
    cutOpening(doc, { hostId: host.id, surfaceId: 'front', partOf: partOf('dup') })
    placeElement(doc, { bimClass: 'column', partOf: partOf('dup') })
    const ambiguous = () => detachPart(doc, { nodeId: assembly.id, partId: 'dup' })
    expectRollback(doc, ambiguous, /Ambiguous assembly partId/i)
  })
  test('placement row under a gimbal-locked assembly merges overrides and re-anchors openings', () => {
    const { doc, upper } = baseScene()
    const { node: type } = defineElementType(doc, {
      shape,
      bimClass: 'communications-appliance',
      paramSchema: [{ id: 'width', kind: 'number', default: 0.6 }],
      params: { depth: 1.2 },
      slots: { frame: 'material:steel', door: 'material:mesh' },
      contracts: { hostsOpening: [tiltedSurface] },
    })
    const { node: assembly } = placeElement(doc, {
      bimClass: 'assembly',
      containedIn: upper.id,
      position: [6, 0.5, -2],
      rotation: [0.35, Math.PI / 2, -0.4],
    })
    const { node: set } = placeElementSet(doc, {
      typeId: type.id,
      partOf: { assemblyId: assembly.id, partId: 'racks' },
      position: [0.5, 0, 1.25],
      rotation: [-0.2, 0.5, 0.1],
      params: { rowCode: 'B-05' },
      slots: { door: 'material:perforated' },
      generator: lin(4, { axis: [0, 0, 1], pitch: 0.6, align: 'center' }),
    })
    const [, row1, row2] = ids(set)
    const at = { nodeId: set.id, placementId: row1 }
    const edit = { paramOverrides: { height: 2.5 }, slotOverrides: { frame: 'material:blue' } }
    overridePlacement(doc, at, { ...edit, poseDelta: [0.2, 0.1, -0.05, 0.1, -0.3, 0.2] })
    const host = { hostId: set.id, hostPlacementId: row1, surfaceId: 'sloped' }
    const pose = { position: [0.25, -0.3, 0.02] as V3, rotation: [0.05, 0.1, -0.2] as V3 }
    const { node: vent } = cutOpening(doc, { ...host, ...pose })
    const watched = [{ nodeId: vent.id }, { nodeId: set.id, placementId: row2 }]
    const { node, reanchoredOpeningIds } = detachKeepsWorld(doc, at, { watched })
    expect(node).toMatchObject({ name: 'R-2', parentId: upper.id, typeId: type.id })
    expect(node.params).toEqual({ width: 0.6, height: 2.5, depth: 1.2, rowCode: 'B-05' })
    expect(node.slots).toEqual({ frame: 'material:blue', door: 'material:perforated' })
    expect(node.provenance?.lineage?.fromIds).toEqual([set.id, assembly.id])
    expect(reanchoredOpeningIds).toEqual([vent.id])
    const hostedBy = el(doc, vent.id).hostedBy
    expect(hostedBy).toEqual({ hostId: node.id, surfaceId: 'sloped', cutMode: 'through' })
  })
  test('composite rows and parts detach with merged overrides; part-key openings follow their part', () => {
    const { doc, upper } = baseScene()
    const rotation: V3 = [0.3, 0.7, 0.2]
    const input = { typeId: compositeType(doc).id, containedIn: upper.id, rotation }
    const { node: set } = placeElementSet(doc, { ...input, generator: lin(2) })
    const at = { nodeId: set.id, placementId: ids(set)[1]! }
    const poseDelta: Pose6 = [0, 4, 0, 0, 0.2, 0]
    const partOverride = {
      poseDelta,
      paramOverrides: { radius: 0.52 },
      slotOverrides: { shaft: 'red' },
    }
    overridePlacement(doc, at, { paramOverrides: { bayHeight: 11 } })
    overridePlacement(doc, { ...at, partId: 'half-column' }, partOverride)
    const host = { hostId: set.id, hostPlacementId: at.placementId, surfaceId: 'front' }
    const cut = (partKey: string) => cutOpening(doc, { ...host, partKey })
    expectRollback(doc, () => cut('missing/shaft/front'), /Unknown element part/i)
    const { node: opening } = cut('half-column/shaft/front')
    const watched = [{ nodeId: opening.id }]
    // Detaching sibling `pier` (segment 0 differs) must not steal the half-column opening.
    expect(detachKeepsWorld(doc, { ...at, partId: 'pier' }).reanchoredOpeningIds).toEqual([])
    expect(el(doc, opening.id).hostedBy).toEqual({
      ...host,
      cutMode: 'through',
      partKey: 'half-column/shaft/front',
    })
    expectRollback(doc, () => cut('pier/body/front'), /Element part is detached/i)
    const whole = detachKeepsWorld(doc, at, { watched })
    expect(whole.reanchoredOpeningIds).toEqual([opening.id])
    expect(whole.node.placements?.generator).toEqual({ kind: 'explicit' })
    const row = whole.node.placements!.rows[0]!
    expect(row.partOverrides).toEqual({ 'half-column': partOverride })
    expect(row.detachedParts).toEqual(['pier'])
    const standalone = { nodeId: whole.node.id, placementId: row.placementId }
    expect(() => world(doc, { ...standalone, partId: 'pier' })).toThrow()
    const part = detachKeepsWorld(doc, { ...standalone, partId: 'half-column' }, { watched })
    expect(part.node).toMatchObject({ name: 'HC-02', predefinedType: 'COLUMN' })
    expect(part.node.slots).toEqual({ shaft: 'red' })
    expect(part.node.params).toEqual({ height: 11, radius: 0.52 })
    expect(part.reanchoredOpeningIds).toEqual([opening.id])
    expect(el(doc, opening.id).hostedBy).toMatchObject({ hostId: part.node.id })
    expect(el(doc, opening.id).hostedBy?.hostPlacementId).toBeUndefined()
  })
  test('near-gimbal rows keep world orientation to 1e-9', () => {
    for (const pitch of [Math.PI / 2 - 3e-4, -(Math.PI / 2 - 3e-4), Math.PI / 2 - 1e-7]) {
      for (const doc of [baseScene().doc, new SceneDocument()]) {
        const containedIn = doc.get('level_upper') ? 'level_upper' : undefined
        const rotation: V3 = [0.4, pitch, 0.7]
        const input = { bimClass: 'column' as const, containedIn, rotation, generator: lin(2) }
        const { node: set } = placeElementSet(doc, input as Parameters<typeof placeElementSet>[1])
        detachKeepsWorld(doc, { nodeId: set.id, placementId: ids(set)[0] })
      }
    }
  })
})

describe('validation and history', () => {
  test('cutOpening records host data; every operation rolls back atomically on invalid input', () => {
    const { doc, ground, upper } = baseScene()
    const passive = { ...topSurface, surfaceId: 'passive', cutMode: 'none' as const }
    const contracts = { hostsOpening: [frontSurface, topSurface, passive] }
    const { node: type } = defineElementType(doc, { bimClass: 'plate', shape, contracts })
    const { node: host } = placeElementSet(doc, { typeId: type.id, generator: lin(2) })
    const { node: slab } = placeElement(doc, { typeId: type.id, containedIn: ground.id })
    const at = { nodeId: host.id, placementId: ids(host)[0]! }
    const cut = { hostId: slab.id, surfaceId: 'top' }
    const { node: through } = cutOpening(doc, cut)
    expect(through).toMatchObject({ bimClass: 'opening-element', containedIn: ground.id })
    expect(through.hostedBy).toEqual({ ...cut, cutMode: 'through' })
    const pocket = cutOpening(doc, { ...cut, cutMode: 'pocket', depth: 0.15, taper: 0.05 })
    expect(pocket.node.hostedBy).toMatchObject({ cutMode: 'pocket', depth: 0.15, taper: 0.05 })
    cutOpening(doc, { hostId: host.id, hostPlacementId: at.placementId, surfaceId: 'front' })
    const o = [0, 0, 0]
    const pPart = { partId: 'p', namePattern: 'P', localPosition: o, localRotation: o }
    const part = (typeId: string) => ({ ...pPart, bimClass: 'column', typeId })
    const zero: Pose6 = [0, 0, 0, 0, 0, 0]
    const runs: (() => unknown)[] = [
      ...[
        { parts: [part('element-type_missing')] },
        { paramSchema: [{ id: 'w', kind: 'number', default: 'x' }] },
        { scale: [1, 1, 1] },
        { children: [] },
      ].map((x) => () => defineElementType(doc, { bimClass: 'column', shape, ...x } as never)),
      ...[{ contracts: null }, { parentId: ground.id }, { parts: [part(type.id)] }].map(
        (x) => () => updateElementType(doc, type.id, x as never),
      ),
      () => updateElementType(doc, 'element-type_missing', { name: 'x' }),
      ...[
        { typeId: 'element-type_missing' },
        { bimClass: 'column', containedIn: 'level_missing' },
        { bimClass: 'column', containedIn: upper.id, partOf: { assemblyId: host.id, partId: 'x' } },
        { bimClass: 'column', scale: [2, 2, 2] },
      ].map((x) => () => placeElement(doc, x as never)),
      ...[lin(3, { axis: [0, 0, 0] }), lin(3, { span: 2 })].map(
        (generator) => () => placeElementSet(doc, { bimClass: 'column', generator }),
      ),
      ...[
        [{ nodeId: host.id }, { name: 'x' }],
        [{ ...at, placementId: 'missing' }, { name: 'x' }],
        [{ ...at, partId: 'missing' }, { paramOverrides: { h: 1 } }],
        [at, { pose: zero, poseDelta: zero }],
      ].map(
        ([address, edit]) =>
          () =>
            overridePlacement(doc, address as never, edit as never),
      ),
      () => detachPart(doc, { nodeId: host.id }),
      () => detachPart(doc, { ...at, placementId: 'missing' }),
    ]
    for (const run of runs) expectRollback(doc, run)
    for (const [input, message] of [
      [{ surfaceId: 'passive', cutMode: 'through' }, /does not accept opening cuts/i],
      [{ cutMode: 'pocket' }, /positive depth/i],
      [{ surfaceId: 'missing' }, /Unknown element surface/i],
      [{ hostId: 'element_missing' }, /Missing element/i],
      [{ hostPlacementId: 'missing' }, /Missing host placement/i],
      [{ typeId: 'element-type_missing' }, /Missing element type/i],
    ] as const) {
      expectRollback(doc, () => cutOpening(doc, { ...cut, ...input } as never), message)
    }
  })
  test('each of the 8 operations is one undo step, replays patch/inverse, and reloads exactly', () => {
    const { doc, ground } = baseScene()
    const once = <R extends { commit: unknown }>(run: () => R) => expectSingleUndoRedo(doc, run)
    const contracts = { hostsOpening: [frontSurface] }
    const params = { width: 2, height: 3 }
    const { node: type } = once(() =>
      defineElementType(doc, { bimClass: 'plate', shape, params, contracts }),
    )
    once(() => updateElementType(doc, type.id, { params: { height: 3.2 } }))
    const assemblyInput = {
      bimClass: 'assembly' as const,
      containedIn: ground.id,
      rotation: [0, 0.5, 0] as V3,
    }
    const { node: assembly } = once(() => placeElement(doc, assemblyInput))
    const gen = (count: number) => lin(count, { pitch: 2.5, align: 'center' })
    const partOf = { assemblyId: assembly.id, partId: 'plates' }
    const { node: set } = once(() =>
      placeElementSet(doc, { typeId: type.id, partOf, generator: gen(4) }),
    )
    const [row0, , , row3] = ids(set)
    const edit = { paramOverrides: { height: 3.8 }, poseDelta: [0, 0.2, 0, 0, 0, 0] as Pose6 }
    once(() => overridePlacement(doc, { nodeId: set.id, placementId: row3 }, edit))
    once(() => cutOpening(doc, { hostId: set.id, hostPlacementId: row0, surfaceId: 'front' }))
    const beforeRepetition = doc.snapshot()
    const { commit } = once(() => setRepetition(doc, set.id, gen(2)))
    const replica = new SceneDocument(beforeRepetition)
    replica.apply(commit!.patch, replica.revision(), local)
    expect(areSemanticValuesEqual(replica.snapshot(), doc.snapshot())).toBe(true)
    replica.apply(commit!.inverse, replica.revision(), local)
    expect(areSemanticValuesEqual(replica.snapshot(), beforeRepetition)).toBe(true)
    once(() => detachPart(doc, { nodeId: set.id, placementId: row0! }))
    const regrown = setRepetition(reload(doc), set.id, gen(4)).node.placements!.rows
    expect(regrown[0]!.suppressed).toBe(true)
    expect(regrown[3]).toMatchObject({ placementId: row3, paramOverrides: { height: 3.8 } })
  })
})
