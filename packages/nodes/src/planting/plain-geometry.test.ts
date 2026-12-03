import { describe, expect, test } from 'bun:test'
import { PlantingNode, SiteNode } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import {
  buildPlainPlantingGeometry,
  resolvePlantingGeometryDependenciesForNodes,
} from './plain-geometry'

const OUTLINE: [number, number][] = [
  [0, 0],
  [4, 0],
  [4, 3],
  [0, 3],
]

describe('buildPlainPlantingGeometry', () => {
  test('builds ground/edging and plant body volumes at low detail and full foliage at high detail', () => {
    const site = SiteNode.parse({})
    const planting = PlantingNode.parse({
      parentId: site.id,
      outline: OUTLINE,
      ground: 'mulch',
      edging: 'steel',
    })
    const nodes = { [site.id]: site, [planting.id]: planting }
    const deps = resolvePlantingGeometryDependenciesForNodes(planting, nodes)

    const low = buildPlainPlantingGeometry({
      node: planting,
      deps,
      detail: 'low',
      depsVersion: 'test',
    })
    const high = buildPlainPlantingGeometry({
      node: planting,
      deps,
      detail: 'high',
      depsVersion: 'test',
    })

    validateGeometryResult(low)
    validateGeometryResult(high)
    const slots = new Set(low.parts.map((part) => part.materialSlot))
    expect(slots.has('ground')).toBe(true)
    expect(slots.has('foliage')).toBe(true)
    const lowTris = low.parts.reduce((sum, p) => sum + (p.indices?.length ?? 0) / 3, 0)
    const highTris = high.parts.reduce((sum, p) => sum + (p.indices?.length ?? 0) / 3, 0)
    expect(lowTris).toBeGreaterThan(40)
    expect(highTris).toBeGreaterThan(lowTris)
    expect(low.bounds[4]).toBeGreaterThan(0.5)

    const clone = cloneGeometryResult(low)
    expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(low)
  })

  test('geometryHash excludes leaf/flower appearance colors, id, and depsVersion', () => {
    const aNode = PlantingNode.parse({
      outline: OUTLINE,
      plants: [{ habit: 'mound', height: 0.8, spread: 0.7, spacing: 0.5, leafColor: '#365b2c' }],
    })
    const bNode = PlantingNode.parse({
      outline: OUTLINE,
      plants: [{ habit: 'mound', height: 0.8, spread: 0.7, spacing: 0.5, leafColor: '#7a9e45' }],
    })
    const a = buildPlainPlantingGeometry({
      node: aNode,
      deps: {},
      detail: 'low',
      depsVersion: 'v1',
    })
    const b = buildPlainPlantingGeometry({
      node: bNode,
      deps: {},
      detail: 'low',
      depsVersion: 'v2',
    })
    expect(a.geometryHash).toBe(b.geometryHash)
  })
})
