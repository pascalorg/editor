import { expect, test } from 'bun:test'
import { LevelNode, RoofNode, RoofSegmentNode, SkylightNode, WallNode } from '@pascal-app/core'
import { acquirePlainGeometryBuffers } from '@pascal-app/viewer'
import { generateMergedRoofGeometry, plainToGroupedGeometry } from '@pascal-app/viewer/geometry'
import { computeBoundsTree } from 'three-mesh-bvh'
import { expectWaveTwoContract, measurePlain } from '../shared/__tests__/wave-two-contract'
import {
  buildPlainRoofGeometry,
  buildPlainRoofSegmentGeometry,
  resolveRoofGeometryDependencies,
} from './plain-geometry'

const baselines = [
  [
    'gable',
    696,
    323.8859229407167,
    [
      -4.309807777404785, 0, -3.3348076343536377, 4.309807777404785, 2.4052557945251465,
      3.3348076343536377,
    ],
  ],
  [
    'hip',
    480,
    303.37887432778786,
    [
      -4.334807395935059, 0, -3.3348076343536377, 4.334807395935059, 2.4052557945251465,
      3.3348076343536377,
    ],
  ],
  [
    'shed',
    618,
    330.89765375704536,
    [
      -4.309807777404785, 0, -3.309807538986206, 4.309807777404785, 4.316174030303955,
      3.3348076343536377,
    ],
  ],
  [
    'flat',
    537,
    149.2039943697815,
    [
      -4.349999904632568, 0, -3.3499999046325684, 4.349999904632568, 0.6499999761581421,
      3.3499999046325684,
    ],
  ],
  [
    'barrel',
    864,
    211.6418510801467,
    [-4.349999904632568, 0, -3.049999952316284, 4.349999904632568, 2, 3.049999952316284],
  ],
] as const

test('headless roof heel paint follows the same exterior wall face as the viewer', () => {
  const level = LevelNode.parse({})
  const roof = RoofNode.parse({ parentId: level.id })
  const segment = RoofSegmentNode.parse({ parentId: roof.id })
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    slots: { b: '#123456' },
  })
  roof.children = [segment.id]
  const nodes = Object.fromEntries([level, roof, segment, wall].map((node) => [node.id, node]))
  const deps = resolveRoofGeometryDependencies(roof, { sceneNodes: nodes })
  const result = buildPlainRoofGeometry({ node: roof, deps, detail: 'high', depsVersion: 'test' })
  expect(result.materialSlots.find((slot) => slot.slotId === 'heel')?.defaultRef).toBe('#123456')
})

for (const [roofType, vertices, area, bounds] of baselines)
  test(`${roofType} matches original triangle vertices, area and bounds`, () => {
    const node = RoofSegmentNode.parse({ roofType, width: 8, depth: 6, pitch: 30, wallHeight: 0.5 })
    const input = {
      node,
      deps: { nodes: {}, cuts: {} },
      detail: 'high' as const,
      depsVersion: 'test',
    }
    const result = buildPlainRoofSegmentGeometry(input),
      metrics = measurePlain(result)
    expect(metrics.drawVertices).toBe(vertices)
    expect(metrics.area).toBeCloseTo(area, 6)
    bounds.forEach((v, i) => {
      expect(metrics.bounds[i]).toBeCloseTo(v, 6)
    })
    expectWaveTwoContract(result)
    const painted = buildPlainRoofSegmentGeometry({
      ...input,
      node: { ...node, topMaterialPreset: '#ff0000' },
    })
    expect(painted.geometryHash).toBe(result.geometryHash)
    expect(painted.parts.map((p) => p.partId)).toEqual(result.parts.map((p) => p.partId))
  })
test('house shell and independent glazed segments preserve resolved skylight cuts without a registry', () => {
  const roof = RoofNode.parse({ id: 'roof_plain' })
  for (const roofSystem of ['standard', 'glazed'] as const) {
    const segment = RoofSegmentNode.parse({
      id: 'rseg_plain',
      parentId: roof.id,
      roofSystem,
      width: 8,
      depth: 6,
      pitch: 30,
    })
    const skylight = SkylightNode.parse({
      parentId: segment.id,
      roofSegmentId: segment.id,
      position: [0, 0, 1],
      width: 1,
      height: 1,
    })
    segment.children = [skylight.id]
    roof.children = [segment.id]
    const nodes = { [roof.id]: roof, [segment.id]: segment, [skylight.id]: skylight }
    const deps = resolveRoofGeometryDependencies(segment, {
      parent: roof,
      sceneNodes: nodes,
      children: [skylight],
    })
    expect(deps.cuts[segment.id]!.length).toBe(1)
    const input = { node: segment, deps, detail: 'high' as const, depsVersion: 'test' }
    const cut = buildPlainRoofSegmentGeometry(input)
    const uncut = buildPlainRoofSegmentGeometry({ ...input, deps: { ...deps, cuts: {} } })
    expect(cut.geometryHash).not.toBe(uncut.geometryHash)
    expectWaveTwoContract(cut)
    if (roofSystem === 'standard') {
      const merged = buildPlainRoofGeometry({ ...input, node: roof })
      expect(merged.parts.length).toBeGreaterThan(0)
      expectWaveTwoContract(merged)
    }
  }
})

test('defect 7: headless roof builds include parent level so sibling clipping matches viewer', () => {
  const level = LevelNode.parse({ id: 'level_clip' })
  const main = RoofNode.parse({ id: 'roof_main', parentId: level.id, position: [0, 3, 0] })
  const mainSeg = RoofSegmentNode.parse({
    id: 'rseg_main',
    parentId: main.id,
    width: 10,
    depth: 8,
    pitch: 35,
  })
  main.children = [mainSeg.id]

  const wing = RoofNode.parse({ id: 'roof_wing', parentId: level.id, position: [4, 3, 0] })
  const wingSeg = RoofSegmentNode.parse({
    id: 'rseg_wing',
    parentId: wing.id,
    width: 6,
    depth: 5,
    pitch: 30,
  })
  wing.children = [wingSeg.id]
  level.children = [main.id, wing.id]

  const nodes = Object.fromEntries([level, main, mainSeg, wing, wingSeg].map((n) => [n.id, n]))
  const deps = resolveRoofGeometryDependencies(wing, { sceneNodes: nodes })
  expect(deps.nodes[level.id]).toBeDefined()

  const plain = buildPlainRoofGeometry({ node: wing, deps, detail: 'high', depsVersion: 'test' })
  const direct = generateMergedRoofGeometry(wing, nodes)
  try {
    // Unclipped wing (without parent level) would have strictly larger surface area.
    const unclippedDeps = { ...deps, nodes: { ...deps.nodes } }
    delete unclippedDeps.nodes[level.id]
    const unclipped = buildPlainRoofGeometry({
      node: wing,
      deps: unclippedDeps,
      detail: 'high',
      depsVersion: 'test',
    })
    expect(measurePlain(plain).area).toBeLessThan(measurePlain(unclipped).area - 1)
    expect(measurePlain(plain).drawVertices).toBe(
      direct.groups.reduce((sum, g) => sum + g.count, 0),
    )
  } finally {
    direct.dispose()
  }
})

test('defect 8: degenerate roof placeholders emit no parts and produce BVH-safe empty geometry', () => {
  const level = LevelNode.parse({ id: 'level_empty_roof' })
  const emptyRoof = RoofNode.parse({ id: 'roof_empty', parentId: level.id })
  const paintedOnlyRoof = RoofNode.parse({ id: 'roof_all_painted', parentId: level.id })
  const paintedSeg = RoofSegmentNode.parse({
    id: 'rseg_painted_only',
    parentId: paintedOnlyRoof.id,
    topMaterialPreset: '#cc3333',
  })
  paintedOnlyRoof.children = [paintedSeg.id]
  level.children = [emptyRoof.id, paintedOnlyRoof.id]
  const nodes = Object.fromEntries(
    [level, emptyRoof, paintedOnlyRoof, paintedSeg].map((n) => [n.id, n]),
  )

  for (const roof of [emptyRoof, paintedOnlyRoof]) {
    const deps = resolveRoofGeometryDependencies(roof, { sceneNodes: nodes })
    const result = buildPlainRoofGeometry({ node: roof, deps, detail: 'high', depsVersion: 'test' })
    expect(result.parts).toEqual([])
    expect(result.bounds).toEqual([0, 0, 0, 0, 0, 0])
    expectWaveTwoContract(result)

    const grouped = plainToGroupedGeometry(result)
    try {
      expect(grouped.userData.placeholder).toBe(true)
      expect(grouped.userData.plainGroups).toBeUndefined()
      expect(grouped.groups).toEqual([])
      // Must not crash MeshBVH packed-tree build.
      expect(() => computeBoundsTree.call(grouped)).not.toThrow()
    } finally {
      grouped.dispose()
    }
  }
})

test('defect 9: world-aligned roof UVs share buffers only when truly identical and preserve alignment at distinct positions', () => {
  const makeRoof = (id: string, position: [number, number, number]) => {
    const roof = RoofNode.parse({ id, position })
    const seg = RoofSegmentNode.parse({
      id: `rseg_${id}`,
      parentId: roof.id,
      roofType: 'gable',
      width: 8,
      depth: 6,
      pitch: 30,
      wallHeight: 0.5,
    })
    roof.children = [seg.id]
    const nodes = { [roof.id]: roof, [seg.id]: seg }
    const deps = resolveRoofGeometryDependencies(roof, { sceneNodes: nodes })
    return buildPlainRoofGeometry({ node: roof, deps, detail: 'high', depsVersion: 'test' })
  }

  const atOriginA = makeRoof('roof_uv_a', [0, 3, 0])
  const atOriginB = makeRoof('roof_uv_b', [0, 3, 0])
  const offset = makeRoof('roof_uv_c', [12.5, 3, 4.5])

  // Identical placement => identical world-aligned buffers => shared hash & BufferGeometry.
  expect(atOriginA.geometryHash).toBe(atOriginB.geometryHash)
  const topA = atOriginA.parts.find((part) => part.materialSlot === 'top')!
  const topOffset = offset.parts.find((part) => part.materialSlot === 'top')!
  const heelA = atOriginA.parts.find((part) => part.materialSlot === 'heel')!
  const heelB = atOriginB.parts.find((part) => part.materialSlot === 'heel')!
  const heelOffset = offset.parts.find((part) => part.materialSlot === 'heel')!
  const leaseTopA = acquirePlainGeometryBuffers(topA)
  const leaseTopOffset = acquirePlainGeometryBuffers(topOffset)
  const leaseHeelA = acquirePlainGeometryBuffers(heelA)
  const leaseHeelB = acquirePlainGeometryBuffers(heelB)
  const leaseHeelOffset = acquirePlainGeometryBuffers(heelOffset)
  try {
    // Slope-aligned shingle faces have identical local UVs and share buffers across positions.
    expect(leaseTopA.geometry).toBe(leaseTopOffset.geometry)
    // World-aligned wall/heel faces share buffers only where world UVs are truly identical;
    // distinct world placement shifts UVs to match the walls below and must not alias.
    expect(leaseHeelA.geometry).toBe(leaseHeelB.geometry)
    expect(offset.geometryHash).not.toBe(atOriginA.geometryHash)
    expect(leaseHeelOffset.geometry).not.toBe(leaseHeelA.geometry)
  } finally {
    leaseTopA.release()
    leaseTopOffset.release()
    leaseHeelA.release()
    leaseHeelB.release()
    leaseHeelOffset.release()
  }
})
