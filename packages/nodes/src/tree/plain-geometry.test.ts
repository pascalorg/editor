import { describe, expect, test } from 'bun:test'
import { SiteNode, TreeNode } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { buildPlainTreeGeometry, resolveTreeGeometryDependenciesForNodes } from './plain-geometry'

describe('buildPlainTreeGeometry', () => {
  test('builds low-poly far and detailed near tree meshes split into bark and foliage slots', () => {
    const site = SiteNode.parse({})
    const tree = TreeNode.parse({
      parentId: site.id,
      position: [2, 0, -3],
      form: 'round',
      heightM: 7,
      foliage: '#4f8636',
      density: 0.85,
      seed: 12,
    })
    const nodes = { [site.id]: site, [tree.id]: tree }
    const deps = resolveTreeGeometryDependenciesForNodes(tree, nodes)

    const low = buildPlainTreeGeometry({ node: tree, deps, detail: 'low', depsVersion: 'test' })
    const high = buildPlainTreeGeometry({ node: tree, deps, detail: 'high', depsVersion: 'test' })

    validateGeometryResult(low)
    validateGeometryResult(high)
    expect(low.parts.map((part) => part.materialSlot)).toEqual(['bark', 'foliage'])
    const lowTris = low.parts.reduce((sum, p) => sum + (p.indices?.length ?? 0) / 3, 0)
    const highTris = high.parts.reduce((sum, p) => sum + (p.indices?.length ?? 0) / 3, 0)
    expect(lowTris).toBeGreaterThan(50)
    expect(lowTris).toBeLessThanOrEqual(650)
    expect(highTris).toBeGreaterThan(lowTris)
    expect(low.bounds[4] - low.bounds[1]).toBeCloseTo(7, 0)

    const clone = cloneGeometryResult(low)
    expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(low)
  })

  test('supports bare winter trees (density 0) and applies groundY elevation via localMatrix', () => {
    const winter = TreeNode.parse({ form: 'conifer', heightM: 6, density: 0, seed: 5 })
    const result = buildPlainTreeGeometry({
      node: winter,
      deps: { groundY: 1.5 },
      detail: 'low',
      depsVersion: 'test',
    })
    validateGeometryResult(result)
    expect(result.parts.map((part) => part.materialSlot)).toEqual(['bark'])
    expect(result.bounds[1]).toBeGreaterThanOrEqual(1.3)
    expect(result.bounds[4]).toBeGreaterThan(7.0)
  })

  test('geometryHash excludes placement, foliage color, groundY, id, and depsVersion', () => {
    const aNode = TreeNode.parse({ position: [0, 0, 0], heightM: 6, foliage: '#609343', seed: 4 })
    const bNode = TreeNode.parse({
      position: [12, 0, -8],
      heightM: 6,
      foliage: '#a84b2c',
      seed: 4,
    })
    const a = buildPlainTreeGeometry({
      node: aNode,
      deps: { groundY: 0 },
      detail: 'low',
      depsVersion: 'v1',
    })
    const b = buildPlainTreeGeometry({
      node: bNode,
      deps: { groundY: 2.5 },
      detail: 'low',
      depsVersion: 'v2',
    })
    expect(a.geometryHash).toBe(b.geometryHash)
  })
})
