import { expect, test } from 'bun:test'
import { StairNode, StairSegmentNode } from '@pascal-app/core'
import { expectWaveTwoContract, measurePlain } from '../shared/__tests__/wave-two-contract'
import { buildPlainStairGeometry, buildPlainStairSegmentGeometry } from './plain-geometry'

for (const segmentType of ['stair', 'landing'] as const)
  test(`${segmentType} retains original vertices, bounds and area`, () => {
    const node = StairSegmentNode.parse({
      segmentType,
      width: 1.2,
      length: 3,
      height: segmentType === 'landing' ? 0 : 2.7,
      stepCount: 15,
    })
    const result = buildPlainStairSegmentGeometry({
      node,
      deps: { nodes: {} },
      detail: 'high',
      depsVersion: 'test',
    })
    const metrics = measurePlain(result)
    expect(metrics.vertices).toBe(segmentType === 'landing' ? 12 : 372)
    expect(metrics.area).toBeCloseTo(
      segmentType === 'landing' ? 7.200000286102295 : 22.320000835061137,
      6,
    )
    const expected = [
      -0.6000000238418579,
      0,
      0,
      0.6000000238418579,
      segmentType === 'landing' ? 0 : 2.700000047683716,
      3,
    ]
    expected.forEach((value, i) => {
      expect(metrics.bounds[i]).toBeCloseTo(value, 6)
    })
    expectWaveTwoContract(result)
  })
for (const stairType of ['straight', 'curved', 'spiral'] as const)
  test(`${stairType} carries independently addressed body, landing and handrail parts`, () => {
    const stair = StairNode.parse({
      stairType,
      totalRise: 3,
      railingMode: 'both',
      railingPath: 'continuous',
      topLandingDepth: 1,
      topLandingMode: 'integrated',
      handrail: {},
    })
    const flight = StairSegmentNode.parse({ parentId: stair.id, height: 3 })
    const landing = StairSegmentNode.parse({
      parentId: stair.id,
      segmentType: 'landing',
      height: 0,
    })
    stair.children = stairType === 'straight' ? [flight.id, landing.id] : []
    const input = {
      node: stair,
      deps: {
        nodes: JSON.parse(
          JSON.stringify({ [stair.id]: stair, [flight.id]: flight, [landing.id]: landing }),
        ),
      },
      detail: 'high' as const,
      depsVersion: 'test',
    }
    const result = buildPlainStairGeometry(input)
    expect(new Set(result.parts.map((part) => part.ifcRole))).toEqual(
      new Set(
        stairType === 'curved'
          ? ['flight', 'railing', 'handrail']
          : ['flight', 'landing', 'railing', 'handrail'],
      ),
    )
    expectWaveTwoContract(result)
    const paint = buildPlainStairGeometry({
      ...input,
      node: { ...stair, slots: { treads: '#ff0000' } },
    })
    expect(paint.geometryHash).toBe(result.geometryHash)
    expect(paint.parts.map((part) => [part.partId, part.metadata?.surfaceNodeId])).toEqual(
      result.parts.map((part) => [part.partId, part.metadata?.surfaceNodeId]),
    )
  })
