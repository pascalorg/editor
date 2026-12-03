import { describe, expect, test } from 'bun:test'
import { RockNode, SiteNode } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { buildPlainRockGeometry, resolveRockGeometryDependenciesForNodes } from './plain-geometry'

const POLYGON: [number, number][] = [
  [-1.5, 0],
  [-1, -1.2],
  [0.3, -1.5],
  [1.4, -0.7],
  [1.5, 0.5],
  [0.5, 1.3],
  [-0.8, 1.1],
]

describe('buildPlainRockGeometry', () => {
  test('builds bounded low-poly far and detailed near rock meshes', () => {
    const site = SiteNode.parse({})
    const rock = RockNode.parse({
      parentId: site.id,
      polygon: POLYGON,
      height: 2.2,
      rockType: 'granite',
      seed: 7,
    })
    const nodes = { [site.id]: site, [rock.id]: rock }
    const deps = resolveRockGeometryDependenciesForNodes(rock, nodes)

    const low = buildPlainRockGeometry({ node: rock, deps, detail: 'low', depsVersion: 'test' })
    const high = buildPlainRockGeometry({ node: rock, deps, detail: 'high', depsVersion: 'test' })

    validateGeometryResult(low)
    validateGeometryResult(high)
    expect(low.parts.length).toBe(1)
    expect(high.parts.length).toBe(1)
    expect(low.parts[0]!.indices!.length / 3).toBeLessThanOrEqual(600)
    expect(high.parts[0]!.indices!.length).toBeGreaterThan(low.parts[0]!.indices!.length)
    expect(low.bounds[4]).toBeGreaterThan(1.5)

    const clone = cloneGeometryResult(low)
    expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(low)
  })

  test('geometryHash excludes appearance-only fields (moss, lichen), id, and depsVersion', () => {
    const aNode = RockNode.parse({ polygon: POLYGON, height: 2.0, seed: 3, moss: 0, lichen: 0 })
    const bNode = RockNode.parse({ polygon: POLYGON, height: 2.0, seed: 3, moss: 0.9, lichen: 0.8 })
    const a = buildPlainRockGeometry({ node: aNode, deps: {}, detail: 'low', depsVersion: 'v1' })
    const b = buildPlainRockGeometry({ node: bNode, deps: {}, detail: 'low', depsVersion: 'v2' })
    expect(a.geometryHash).toBe(b.geometryHash)
  })
})
