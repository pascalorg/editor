import { expect, test } from 'bun:test'
import { area, intersection, liftedManualSlab, SlabNode, wallThroughCuts } from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { multiLevelWallFixture } from '../../../../../fixtures/multi-level-wall'
import { buildPlainWallGeometry, buildWallPlainInput } from '../../wall/plain-geometry'
import { buildDeckMeshParts } from '../deck-parts'
import { createSlabDependencyTracker } from '../dependency-tracker'
import { buildPlainSlabGeometry } from '../plain-geometry'

const local = { origin: 'local', history: 'record' } as const

test('slab through-cut appears only for a wall passing through the solid, and never changes stored holes', () => {
  const { doc, walls, slabs, levels } = multiLevelWallFixture()
  const slab = slabs[1]!
  const build = (throughCuts?: Array<Array<[number, number]>>) =>
    buildPlainSlabGeometry({
      node: slab,
      deps: { nodes: doc.snapshot().nodes, throughCuts } as unknown as JsonValue,
      detail: 'high',
      depsVersion: 'test',
    })
  const whole = build([])
  const passing = build()
  expect(passing.geometryHash).not.toBe(whole.geometryHash)
  // The four 0.2 m walls cut 0.1 m off each edge of this centreline slab.
  expect(passing.bounds[0]).toBeCloseTo(0.1)
  expect(passing.bounds[3]).toBeCloseTo(5.9)
  expect(doc.snapshot().nodes[slab.id]).toEqual(slab)
  for (const offset of [-0.1, 0]) {
    doc.transact(local, (tx) => {
      for (const wall of walls)
        tx.updateNode(wall.id, { top: { target: levels[1]!.id, feature: 'elevation', offset } })
    })
    expect(build().geometryHash).toBe(whole.geometryHash)
  }
  doc.transact(local, (tx) => {
    // A raised slab can contain the bound top even though its level is crossed.
    for (const wall of walls)
      tx.updateNode(wall.id, { top: { target: levels[1]!.id, feature: 'elevation', offset: 0.1 } })
  })
  const raised = { ...slab, elevation: 0.2, thickness: 0.2 }
  const input = { node: raised, detail: 'high' as const, depsVersion: 'test' }
  expect(
    buildPlainSlabGeometry({
      ...input,
      deps: { nodes: doc.snapshot().nodes } as unknown as JsonValue,
    }).geometryHash,
  ).toBe(buildPlainSlabGeometry({ ...input, deps: { throughCuts: [] } }).geometryHash)
})

test('slab dependency tracker follows crossed-wall movement, height, deletion and undo', () => {
  const { doc, levels, walls, slabs } = multiLevelWallFixture()
  const update = createSlabDependencyTracker(doc.snapshot().nodes)
  expect(update(doc.snapshot().nodes)).toEqual([])
  doc.transact(local, (tx) => tx.updateNode(walls[0]!.id, { thickness: 0.6 }))
  expect(update(doc.snapshot().nodes)).toEqual(
    expect.arrayContaining(slabs.slice(1).map((s) => s.id)),
  )
  doc.history.undo()
  expect(update(doc.snapshot().nodes)).toEqual(
    expect.arrayContaining(slabs.slice(1).map((s) => s.id)),
  )
  doc.transact(local, (tx) =>
    tx.updateNode(walls[0]!.id, { top: { target: levels[0]!.id, feature: 'top', offset: 0 } }),
  )
  expect(update(doc.snapshot().nodes)).toEqual(
    expect.arrayContaining(slabs.slice(1).map((s) => s.id)),
  )
  doc.transact(local, (tx) => tx.deleteNode(walls[1]!.id))
  expect(update(doc.snapshot().nodes)).toEqual(
    expect.arrayContaining(slabs.slice(1).map((s) => s.id)),
  )
})

test('actual wall builder stops at the distant slab underside while retaining its bound height', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const id = walls[1]!.id
  doc.transact(local, (tx) =>
    tx.updateNode(id, { top: { target: levels[2]!.id, feature: 'elevation', offset: -0.1 } }),
  )
  const wall = doc.snapshot().nodes[id] as (typeof walls)[number]
  const geometry = buildPlainWallGeometry(buildWallPlainInput(wall, doc.snapshot().nodes))
  expect(geometry.bounds[4]).toBeCloseTo(5.8)
  expect(wall.height).toBeCloseTo(5.9)
  expect(
    buildPlainWallGeometry({ node: wall, detail: 'high', depsVersion: 'test' }).bounds[4],
  ).toBeCloseTo(5.9)
  expect(
    buildPlainWallGeometry({
      node: { ...wall, top: { ...wall.top!, value: undefined } },
      detail: 'high',
      depsVersion: 'test',
    }).bounds[4],
  ).toBeCloseTo(5.9)
})

test('deck boards, framing and piers all leave the through-cut footprint empty', () => {
  const slab = SlabNode.parse({
    polygon: [
      [0, 0],
      [6, 0],
      [6, 6],
      [0, 6],
    ],
    elevation: 1,
    support: 'open',
  })
  const whole = buildDeckMeshParts(slab, undefined, { polygon: slab.polygon, partition: null })!
  const cuts: Array<Array<[number, number]>> = [
    [
      [2, -1],
      [7, -1],
      [7, 7],
      [2, 7],
    ],
  ]
  const cut = buildDeckMeshParts(slab, undefined, {
    polygon: slab.polygon,
    partition: null,
    throughCuts: cuts,
  })!
  const projectedAreaInCut = (geometry: typeof cut.frame) => {
    const positions = geometry.getAttribute('position')
    const indices = geometry.getIndex()!
    let overlap = 0
    for (let i = 0; i < indices.count; i += 3) {
      const triangle = [0, 1, 2].map((k) => {
        const id = indices.getX(i + k)
        return [positions.getX(id), positions.getZ(id)] as [number, number]
      })
      if (area([{ outer: triangle, holes: [] }]) > 1e-9)
        overlap += area(intersection(triangle, cuts[0]!))
    }
    return overlap
  }
  expect(projectedAreaInCut(whole.frame)).toBeGreaterThan(0)
  expect(projectedAreaInCut(whole.piers)).toBeGreaterThan(0)
  for (const geometry of [cut.frame, cut.piers, ...cut.boards.map((b) => b.geometry)])
    expect(projectedAreaInCut(geometry)).toBeLessThan(1e-6)
  for (const parts of [whole, cut])
    for (const geometry of [parts.frame, parts.piers, ...parts.boards.map((b) => b.geometry)])
      geometry.dispose()
})

test('through-cut decisions use the lifted manual slab once, in both geometry and dependency tracking', () => {
  const { doc, walls, levels, slabs } = multiLevelWallFixture()
  const manual = SlabNode.parse({
    parentId: levels[1]!.id,
    polygon: slabs[1]!.polygon,
    elevation: 0.1,
    thickness: 0.2,
  })
  doc.transact(local, (tx) => {
    tx.createNode(manual)
    tx.updateNode(slabs[1]!.id, {
      plateRole: 'base',
      boundary: 'auto',
      floorHeight: 0.55,
      elevation: 0.55,
      referenceFloorElevation: 0.05,
    })
    for (const wall of walls)
      tx.updateNode(wall.id, { top: { target: levels[1]!.id, feature: 'elevation', offset: 0.4 } })
  })
  const nodes = doc.snapshot().nodes
  expect(liftedManualSlab(nodes, manual).elevation).toBeGreaterThan(0.4)
  expect(wallThroughCuts(manual, nodes)).toEqual([])
  const build = (throughCuts?: Array<Array<[number, number]>>) =>
    buildPlainSlabGeometry({
      node: manual,
      deps: { nodes, throughCuts } as unknown as JsonValue,
      detail: 'high',
      depsVersion: 'test',
    })
  expect(build().geometryHash).toBe(build([]).geometryHash)
  const tracker = createSlabDependencyTracker(nodes)
  doc.transact(local, (tx) => {
    for (const wall of walls)
      tx.updateNode(wall.id, { top: { target: levels[1]!.id, feature: 'elevation', offset: 0.8 } })
  })
  expect(tracker(doc.snapshot().nodes)).toContain(manual.id)
  expect(wallThroughCuts(manual, doc.snapshot().nodes)).toHaveLength(4)
})

test('serialized wall geometry seats upper floor-anchored door cuts on the raised floor', () => {
  const { doc, walls, openings, slabs } = multiLevelWallFixture()
  doc.transact(local, (tx) => tx.updateNode(openings[0]!.id, { verticalAnchor: 'floor' }))
  const build = () => {
    const nodes = doc.snapshot().nodes
    return buildPlainWallGeometry(
      buildWallPlainInput(nodes[walls[0]!.id] as (typeof walls)[number], nodes),
    )
  }
  const before = build()
  doc.transact(local, (tx) => tx.updateNode(slabs[1]!.id, { elevation: 0.2 }))
  const after = build()
  expect(after.geometryHash).not.toBe(before.geometryHash)
  const heights = after.parts.flatMap((part) =>
    Array.from(part.positions).filter((_, i) => i % 3 === 1),
  )
  expect(heights.some((y) => Math.abs(y - 3.2) < 1e-5)).toBe(true)
  expect(heights.some((y) => Math.abs(y - 3) < 1e-5)).toBe(false)
})
