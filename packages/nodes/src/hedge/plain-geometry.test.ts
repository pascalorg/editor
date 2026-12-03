import { describe, expect, test } from 'bun:test'
import { HedgeNode, SiteNode } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { buildPlainHedgeGeometry, resolveHedgeGeometryDependenciesForNodes } from './plain-geometry'

describe('buildPlainHedgeGeometry', () => {
  test('builds low-poly swept body shell at low/medium detail and full leaf mesh at high detail', () => {
    const site = SiteNode.parse({})
    const hedge = HedgeNode.parse({
      parentId: site.id,
      path: [
        [0, 0],
        [4, 0],
      ],
      height: 1.5,
      width: 0.8,
      clip: 0.9,
    })
    const nodes = { [site.id]: site, [hedge.id]: hedge }
    const deps = resolveHedgeGeometryDependenciesForNodes(hedge, nodes)

    const low = buildPlainHedgeGeometry({ node: hedge, deps, detail: 'low', depsVersion: 'test' })
    const high = buildPlainHedgeGeometry({ node: hedge, deps, detail: 'high', depsVersion: 'test' })

    validateGeometryResult(low)
    validateGeometryResult(high)
    expect(low.parts.length).toBeGreaterThan(0)
    const lowTris = low.parts.reduce((sum, p) => sum + (p.indices?.length ?? 0) / 3, 0)
    const highTris = high.parts.reduce((sum, p) => sum + (p.indices?.length ?? 0) / 3, 0)
    expect(lowTris).toBeGreaterThan(20)
    expect(lowTris).toBeLessThan(2000)
    expect(highTris).toBeGreaterThan(lowTris)
    expect(low.bounds[4]).toBeGreaterThan(1.3)

    const clone = cloneGeometryResult(low)
    expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(low)
  })

  test('geometryHash excludes leafColor appearance, id, and depsVersion', () => {
    const aNode = HedgeNode.parse({
      path: [
        [0, 0],
        [4, 0],
      ],
      leafColor: '#4c8a32',
    })
    const bNode = HedgeNode.parse({
      path: [
        [0, 0],
        [4, 0],
      ],
      leafColor: '#7a9e45',
    })
    const a = buildPlainHedgeGeometry({ node: aNode, deps: {}, detail: 'low', depsVersion: 'v1' })
    const b = buildPlainHedgeGeometry({ node: bNode, deps: {}, detail: 'low', depsVersion: 'v2' })
    expect(a.geometryHash).toBe(b.geometryHash)
  })
})
