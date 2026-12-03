import { describe, expect, test } from 'bun:test'
import { LawnNode, SiteNode } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { buildPlainLawnGeometry, resolveLawnGeometryDependenciesForNodes } from './plain-geometry'

const OUTLINE: [number, number][] = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]

describe('buildPlainLawnGeometry', () => {
  test('builds terrain-following low-poly turf surface matching outline bounds', () => {
    const site = SiteNode.parse({})
    const lawn = LawnNode.parse({
      parentId: site.id,
      outline: OUTLINE,
      color: '#5a7f34',
    })
    const nodes = { [site.id]: site, [lawn.id]: lawn }
    const deps = resolveLawnGeometryDependenciesForNodes(lawn, nodes)

    const result = buildPlainLawnGeometry({
      node: lawn,
      deps,
      detail: 'low',
      depsVersion: 'test',
    })

    validateGeometryResult(result)
    expect(result.parts.length).toBe(1)
    expect(result.bounds[0]).toBeCloseTo(0, 4)
    expect(result.bounds[2]).toBeCloseTo(0, 4)
    expect(result.bounds[3]).toBeCloseTo(4, 4)
    expect(result.bounds[5]).toBeCloseTo(4, 4)
    expect(result.materialSlots[0]?.default?.color).toBe('#5a7f34')

    const clone = cloneGeometryResult(result)
    expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(
      result,
    )
  })

  test('geometryHash excludes turf color appearance, id, and depsVersion', () => {
    const aNode = LawnNode.parse({ outline: OUTLINE, color: '#617c36' })
    const bNode = LawnNode.parse({ outline: OUTLINE, color: '#3a6220' })
    const a = buildPlainLawnGeometry({ node: aNode, deps: {}, detail: 'low', depsVersion: 'v1' })
    const b = buildPlainLawnGeometry({ node: bNode, deps: {}, detail: 'low', depsVersion: 'v2' })
    expect(a.geometryHash).toBe(b.geometryHash)
  })
})
