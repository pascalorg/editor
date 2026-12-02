import { expect, test } from 'bun:test'
import { LevelNode, RoofNode, RoofSegmentNode, SkylightNode, WallNode } from '@pascal-app/core'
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
