import { afterEach, describe, expect, test } from 'bun:test'
import { COLUMN_PRESETS, ColumnNode } from '@pascal-app/core'
import { collectGeometryTransferables, validateGeometryResult } from '@pascal-app/core/geometry'
import {
  clearMaterialCache,
  disposeObject3DResources,
  materialForGeometrySlot,
  plainGeometryToObject3D,
} from '@pascal-app/viewer'
import { Box3, Mesh, type Object3D, Vector3 } from 'three'
import { createBuiltinGeometryBuilder } from '../geometry'
import { buildColumnDraft, buildPlainColumnGeometry } from './plain-geometry'

function measureTree(root: Object3D): { bounds: Box3; triangles: number; meshes: number } {
  root.updateMatrixWorld(true)
  const bounds = new Box3()
  const v = new Vector3()
  let triangles = 0
  let meshes = 0
  root.traverse((child) => {
    if (!(child instanceof Mesh) || !child.visible) return
    meshes += 1
    const geom = child.geometry
    const pos = geom.getAttribute('position')
    if (!pos) return
    const idx = geom.getIndex()
    triangles += (idx ? idx.count : pos.count) / 3
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(child.matrixWorld)
      bounds.expandByPoint(v)
    }
  })
  return { bounds, triangles, meshes }
}

afterEach(() => {
  clearMaterialCache()
})

describe('column plain geometry builder', () => {
  const supportStyles = [
    'a-frame',
    'y-frame',
    'v-frame',
    'x-brace',
    'k-brace',
    'single-strut',
    'tripod',
    'trestle',
    'portal-frame',
    'box-frame',
  ] as const

  const cases: Array<[string, ColumnNode]> = [
    ...Object.entries(COLUMN_PRESETS).map(
      ([name, preset]) => [name, ColumnNode.parse(preset)] as [string, ColumnNode],
    ),
    [
      'decorated fluted ionic + carvings',
      ColumnNode.parse({
        crossSection: 'round',
        baseStyle: 'ribbed-lotus',
        capitalStyle: 'ionic-volute',
        shaftDetail: 'fluted',
        fluteCount: 16,
        carvingPlacement: 'all',
        baseCarvingLevel: 2,
        capitalCarvingLevel: 2,
        capitalBandCount: 2,
        lowerBandEnabled: true,
        ringCount: 4,
      }),
    ],
    [
      'square dentil capital',
      ColumnNode.parse({
        crossSection: 'square',
        baseStyle: 'simple-square',
        capitalStyle: 'simple-slab',
        capitalBandCount: 2,
      }),
    ],
    ...supportStyles.map(
      (supportStyle) =>
        [
          `support:${supportStyle}`,
          ColumnNode.parse({
            supportStyle,
            braceBottomSpread: 1.5,
            braceTopSpread: 1.0,
            braceWidth: 0.14,
            braceDepth: 0.14,
          }),
        ] as [string, ColumnNode],
    ),
  ]

  for (const [label, node] of cases) {
    test(`matches draft geometry bounds and merges to at most 1 part per slot (${label})`, () => {
      const draft = buildColumnDraft(node)
      const draftStats = measureTree(draft)

      const plain = buildPlainColumnGeometry({
        node,
        deps: {},
        detail: 'high',
        depsVersion: 'test',
      })
      validateGeometryResult(plain)
      expect(plain.parts.length).toBeGreaterThan(0)
      expect(plain.parts.length).toBeLessThanOrEqual(node.supportStyle === 'vertical' ? 3 : 1)

      const transfers = collectGeometryTransferables(plain)
      expect(transfers.length).toBeGreaterThan(0)
      const cloned = structuredClone(plain)
      validateGeometryResult(cloned)

      const rebuilt = plainGeometryToObject3D(cloned, node.id)
      const rebuiltStats = measureTree(rebuilt)

      expect(rebuiltStats.triangles).toBe(draftStats.triangles)
      expect(rebuiltStats.bounds.min.distanceTo(draftStats.bounds.min)).toBeLessThan(1e-4)
      expect(rebuiltStats.bounds.max.distanceTo(draftStats.bounds.max)).toBeLessThan(1e-4)
      expect(rebuiltStats.meshes).toBeLessThanOrEqual(draftStats.meshes)

      disposeObject3DResources(draft)
      disposeObject3DResources(rebuilt)
    })
  }

  test('geometryHash excludes placement and appearance and responds to every shape input', () => {
    const base = ColumnNode.parse({
      crossSection: 'square',
      width: 0.35,
      depth: 0.35,
      height: 3.0,
      baseStyle: 'simple-square',
      capitalStyle: 'simple-slab',
      position: [1, 0, 2],
      rotation: 0,
    })
    const hashOf = (node: ColumnNode) =>
      buildPlainColumnGeometry({
        node,
        deps: {},
        detail: 'high',
        depsVersion: 'v1',
      }).geometryHash

    const baseHash = hashOf(base)
    expect(baseHash.length).toBeGreaterThan(0)

    // Placement, name, visibility, and appearance MUST NOT change geometryHash.
    expect(
      hashOf({
        ...base,
        position: [10, 3, -4],
        rotation: Math.PI / 3,
        name: 'Porch column',
        visible: false,
        slots: { base: '#112233', shaft: '#445566', capital: '#778899' },
        materialPreset: 'library:metal-steel',
      }),
    ).toBe(baseHash)

    // Shape inputs MUST change geometryHash.
    const mutations: Array<[string, Partial<ColumnNode>]> = [
      ['height', { height: 3.5 }],
      ['width', { width: 0.45 }],
      ['depth', { depth: 0.5 }],
      ['crossSection', { crossSection: 'round' }],
      ['baseStyle', { baseStyle: 'stepped-square' }],
      ['baseHeight', { baseHeight: 0.5 }],
      ['capitalStyle', { capitalStyle: 'doric' }],
      ['capitalHeight', { capitalHeight: 0.45 }],
      ['capitalBandCount', { capitalBandCount: 4 }],
      ['shaftProfile', { shaftProfile: 'tapered', shaftTaper: 0.25 }],
      ['shaftDetail', { shaftDetail: 'panelled', panelCount: 3 }],
      ['ringCount', { ringCount: 3 }],
      ['edgeSoftness', { edgeSoftness: 0 }],
      ['supportStyle', { supportStyle: 'a-frame' }],
    ]

    for (const [label, patch] of mutations) {
      const next = ColumnNode.parse({ ...base, ...patch })
      expect(hashOf(next), `expected ${label} to change geometryHash`).not.toBe(baseHash)
    }
  })

  test('builtin geometry builder builds column plain geometry headlessly', () => {
    const col = ColumnNode.parse({
      supportStyle: 'a-frame',
      height: 3.0,
      braceBottomSpread: 1.6,
    })
    const builder = createBuiltinGeometryBuilder({ [col.id]: col })
    const built = builder(col)
    expect(built).toBeDefined()
    expect(built!.parts).toHaveLength(1)
    expect(built!.parts[0]!.materialSlot).toBe('frame')
    validateGeometryResult(built!)
  })

  test('falls back to legacy inline material and preset when slot references are unresolved', () => {
    const legacyRed = {
      preset: 'custom' as const,
      properties: { color: '#cc0000', roughness: 0.5, metalness: 0 },
    }
    const unresolved = ColumnNode.parse({
      crossSection: 'round',
      radius: 0.2,
      height: 3.0,
      material: legacyRed,
      materialPreset: 'library:unavailable-preset',
      slots: { shaft: 'scene:missing' },
    })
    const unresolvedPlain = buildPlainColumnGeometry({
      node: unresolved,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const shaftSlot = unresolvedPlain.materialSlots.find((s) => s.slotId === 'shaft')!
    const shaftMat = materialForGeometrySlot(shaftSlot, 'front', { textures: true }) as {
      color: { getHexString(): string }
    }
    expect(shaftMat.color.getHexString()).toBe('cc0000')

    // A resolved slot reference still takes precedence over legacy finishes.
    const resolved = ColumnNode.parse({
      ...unresolved,
      slots: { shaft: '#228844' },
    })
    const resolvedPlain = buildPlainColumnGeometry({
      node: resolved,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const resolvedShaft = materialForGeometrySlot(
      resolvedPlain.materialSlots.find((s) => s.slotId === 'shaft')!,
      'front',
      { textures: true },
    ) as { color: { getHexString(): string } }
    expect(resolvedShaft.color.getHexString()).toBe('228844')
  })
})
