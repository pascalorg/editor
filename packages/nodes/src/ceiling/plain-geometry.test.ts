import { afterEach, describe, expect, test } from 'bun:test'
import { CeilingNode, LevelNode, ZoneNode } from '@pascal-app/core'
import { collectGeometryTransferables, validateGeometryResult } from '@pascal-app/core/geometry'
import { clearMaterialCache } from '@pascal-app/viewer'
import {
  buildPlainCeilingGeometry,
  generateCeilingGeometry,
  plainPartToOwnedGeometry,
} from '@pascal-app/viewer/geometry'
import type { BufferGeometry } from 'three'
import { createBuiltinGeometryBuilder } from '../geometry'
import { resolveCeilingGeometryDependenciesForNodes } from './plain-geometry'

const square = (x: number, z: number, size: number): [number, number][] => [
  [x, z],
  [x + size, z],
  [x + size, z + size],
  [x, z + size],
]

function planArea(geometry: BufferGeometry): number {
  const position = geometry.getAttribute('position')
  const index = geometry.getIndex()
  const count = index ? index.count : position.count
  const at = (i: number) => (index ? index.getX(i) : i)
  let total = 0
  for (let i = 0; i < count; i += 3) {
    const [a, b, c] = [at(i), at(i + 1), at(i + 2)]
    const ax = position.getX(a)
    const az = position.getZ(a)
    total += Math.abs(
      ((position.getX(b) - ax) * (position.getZ(c) - az) -
        (position.getX(c) - ax) * (position.getZ(b) - az)) /
        2,
    )
  }
  return total
}

afterEach(() => {
  clearMaterialCache()
})

describe('ceiling plain geometry builder', () => {
  test('matches generateCeilingGeometry area and bounds with holes and extra holes', () => {
    const node = CeilingNode.parse({
      polygon: square(0, 0, 6),
      holes: [square(1, 1, 1.5)],
      height: 2.8,
    })
    const extraHoles = [square(3.5, 3.5, 1)]
    const legacy = generateCeilingGeometry(node, extraHoles)
    const plain = buildPlainCeilingGeometry({
      node,
      deps: { extraHoles } as never,
      detail: 'high',
      depsVersion: 'test',
    })
    validateGeometryResult(plain)
    expect(plain.parts).toHaveLength(1)
    expect(plain.parts[0]!.side).toBe('back')
    expect(plain.parts[0]!.surfaceRole).toBe('ceiling')

    const transfers = collectGeometryTransferables(plain)
    expect(transfers.length).toBeGreaterThan(0)
    const cloned = structuredClone(plain)
    validateGeometryResult(cloned)

    const owned = plainPartToOwnedGeometry(cloned.parts[0]!)
    expect(planArea(owned)).toBeCloseTo(planArea(legacy), 5)
    expect(planArea(owned)).toBeCloseTo(36 - 2.25 - 1, 5)

    legacy.dispose()
    owned.dispose()
  })

  test('partitions painted regions with BackSide parts and excludes finish from geometryHash', () => {
    const level = LevelNode.parse({ height: 3.0 })
    const zone = ZoneNode.parse({
      name: 'Room',
      parentId: level.id,
      polygon: square(0, 0, 4),
      ceiling: {
        regions: [{ id: 'r1', polygon: square(0, 0, 2), finish: 'library:preset-white' }],
      },
    })
    const ceiling = CeilingNode.parse({
      parentId: level.id,
      polygon: square(0, 0, 4),
      boundary: 'auto',
      zoneId: zone.id,
      height: 2.7,
    })
    const nodes = { [level.id]: level, [zone.id]: zone, [ceiling.id]: ceiling }
    const deps = resolveCeilingGeometryDependenciesForNodes(ceiling, nodes)
    const plain = buildPlainCeilingGeometry({
      node: ceiling,
      deps: deps as never,
      detail: 'high',
      depsVersion: 'v1',
    })
    validateGeometryResult(plain)
    expect(plain.parts).toHaveLength(2)
    expect(plain.parts.every((p) => p.side === 'back')).toBe(true)

    const surfaceGeo = plainPartToOwnedGeometry(plain.parts.find((p) => p.partId === 'surface')!)
    const regionGeo = plainPartToOwnedGeometry(plain.parts.find((p) => p.partId === 'region:r1')!)
    expect(planArea(surfaceGeo)).toBeCloseTo(12, 5)
    expect(planArea(regionGeo)).toBeCloseTo(4, 5)
    surfaceGeo.dispose()
    regionGeo.dispose()

    // Changing finish, height (placement), name, visibility, or slots must NOT change geometryHash.
    const repaintedZone = ZoneNode.parse({
      ...zone,
      ceiling: {
        regions: [{ id: 'r1', polygon: square(0, 0, 2), finish: '#ff2244' }],
      },
    })
    const repaintedCeiling = CeilingNode.parse({
      ...ceiling,
      height: 3.2,
      name: 'Painted ceiling',
      visible: false,
      slots: { surface: '#112233' },
    })
    const deps2 = resolveCeilingGeometryDependenciesForNodes(repaintedCeiling, {
      [level.id]: level,
      [zone.id]: repaintedZone,
      [ceiling.id]: repaintedCeiling,
    })
    const plain2 = buildPlainCeilingGeometry({
      node: repaintedCeiling,
      deps: deps2 as never,
      detail: 'high',
      depsVersion: 'v1',
    })
    expect(plain2.geometryHash).toBe(plain.geometryHash)

    // Changing polygon, holes, extraHoles, or region polygon MUST change geometryHash.
    const resized = CeilingNode.parse({ ...ceiling, polygon: square(0, 0, 5) })
    const withHole = CeilingNode.parse({ ...ceiling, holes: [square(2.5, 2.5, 1)] })
    expect(
      buildPlainCeilingGeometry({
        node: resized,
        deps: deps as never,
        detail: 'high',
        depsVersion: 'v1',
      }).geometryHash,
    ).not.toBe(plain.geometryHash)
    expect(
      buildPlainCeilingGeometry({
        node: withHole,
        deps: deps as never,
        detail: 'high',
        depsVersion: 'v1',
      }).geometryHash,
    ).not.toBe(plain.geometryHash)
    expect(
      buildPlainCeilingGeometry({
        node: ceiling,
        deps: { ...deps, extraHoles: [square(2.5, 2.5, 0.5)] } as never,
        detail: 'high',
        depsVersion: 'v1',
      }).geometryHash,
    ).not.toBe(plain.geometryHash)
  })

  test('builtin geometry builder builds ceiling headlessly', () => {
    const level = LevelNode.parse({ height: 2.9 })
    const ceiling = CeilingNode.parse({
      parentId: level.id,
      polygon: square(0, 0, 5),
      holes: [square(2, 2, 1)],
    })
    const nodes = { [level.id]: level, [ceiling.id]: ceiling }
    const builder = createBuiltinGeometryBuilder(nodes)
    const built = builder(ceiling)
    expect(built).toBeDefined()
    expect(built!.parts).toHaveLength(1)
    validateGeometryResult(built!)
  })
})
