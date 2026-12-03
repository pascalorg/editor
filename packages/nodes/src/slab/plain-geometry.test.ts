import { afterEach, describe, expect, test } from 'bun:test'
import { LevelNode, SlabNode, ZoneNode } from '@pascal-app/core'
import { collectGeometryTransferables, validateGeometryResult } from '@pascal-app/core/geometry'
import {
  clearMaterialCache,
  disposeObject3DResources,
  materialForGeometrySlot,
  plainGeometryToObject3D,
} from '@pascal-app/viewer'
import { generateSlabGeometry } from '@pascal-app/viewer/geometry'
import { Box3, Mesh, type Object3D, Vector3 } from 'three'
import { createBuiltinGeometryBuilder } from '../geometry'
import { buildSlabGeometry } from './geometry'
import { slabPaint } from './paint'
import { buildPlainSlabGeometry, resolveSlabGeometryContext } from './plain-geometry'

const square = (x: number, z: number, size: number): [number, number][] => [
  [x, z],
  [x + size, z],
  [x + size, z + size],
  [x, z + size],
]

function measureTree(root: Object3D): { bounds: Box3; triangles: number } {
  root.updateMatrixWorld(true)
  const bounds = new Box3()
  const v = new Vector3()
  let triangles = 0
  root.traverse((child) => {
    if (!(child instanceof Mesh) || !child.visible) return
    const pos = child.geometry.getAttribute('position')
    if (!pos) return
    const idx = child.geometry.getIndex()
    triangles += (idx ? idx.count : pos.count) / 3
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(child.matrixWorld)
      bounds.expandByPoint(v)
    }
  })
  return { bounds, triangles }
}

afterEach(() => {
  clearMaterialCache()
})

describe('slab plain geometry builder', () => {
  test('builds a 5 mm slab in headless and live geometry without collapsing its thickness', () => {
    const level = LevelNode.parse({})
    const slab = SlabNode.parse({
      parentId: level.id,
      polygon: [
        [5.00567, -8.37743],
        [5.63429, -7.74882],
        [5.86777, -7.9823],
        [5.23915, -8.61092],
      ],
      elevation: 0.005,
      thickness: 0.005,
    })
    level.children = [slab.id]
    const nodes = { [level.id]: level, [slab.id]: slab }
    const result = createBuiltinGeometryBuilder(nodes)(slab)!
    validateGeometryResult(result)
    expect(result.parts).toHaveLength(2)

    const exported = plainGeometryToObject3D(result, slab.id)
    const live = buildSlabGeometry(slab, resolveSlabGeometryContext(slab, nodes), 'solid', false)
    try {
      const exportedStats = measureTree(exported)
      const liveStats = measureTree(live)
      expect(exportedStats.triangles).toBe(12)
      expect(exportedStats.bounds.min.y).toBeCloseTo(0, 6)
      expect(exportedStats.bounds.max.y).toBeCloseTo(0.005, 6)
      expect(liveStats.triangles).toBe(exportedStats.triangles)
      expect(liveStats.bounds.equals(exportedStats.bounds)).toBe(true)
    } finally {
      disposeObject3DResources(exported)
      disposeObject3DResources(live)
    }
  })

  test('matches generateSlabGeometry bounds and triangles for solid and recessed slabs', () => {
    const solid = SlabNode.parse({
      polygon: square(0, 0, 5),
      holes: [square(1.5, 1.5, 1.5)],
      elevation: 0.2,
      thickness: 0.15,
    })
    const legacySolid = generateSlabGeometry(solid, {})
    legacySolid.computeBoundingBox()
    const solidPlain = buildPlainSlabGeometry({
      node: solid,
      deps: {},
      detail: 'high',
      depsVersion: 't',
    })
    validateGeometryResult(solidPlain)
    expect(solidPlain.parts).toHaveLength(2)

    const transfers = collectGeometryTransferables(solidPlain)
    expect(transfers.length).toBeGreaterThan(0)
    const cloned = structuredClone(solidPlain)
    validateGeometryResult(cloned)

    const rebuilt = plainGeometryToObject3D(cloned, solid.id)
    const stats = measureTree(rebuilt)
    const legacyTris =
      (legacySolid.getIndex()?.count ?? legacySolid.getAttribute('position').count) / 3
    expect(stats.triangles).toBe(legacyTris)
    expect(stats.bounds.min.distanceTo(legacySolid.boundingBox!.min)).toBeLessThan(1e-4)
    expect(stats.bounds.max.distanceTo(legacySolid.boundingBox!.max)).toBeLessThan(1e-4)
    legacySolid.dispose()
    disposeObject3DResources(rebuilt)

    // Recessed pool preserves elevation via localMatrix so mesh.position.y === elevation.
    const pool = SlabNode.parse({
      polygon: square(0, 0, 4),
      elevation: -1.2,
      recessed: true,
      recessedRimElevation: 0.05,
    })
    const poolPlain = buildPlainSlabGeometry({
      node: pool,
      deps: {},
      detail: 'high',
      depsVersion: 't',
    })
    validateGeometryResult(poolPlain)
    const poolObj = plainGeometryToObject3D(poolPlain, pool.id)
    const poolMeshes: Mesh[] = []
    poolObj.traverse((child) => {
      if (child instanceof Mesh) poolMeshes.push(child)
    })
    expect(poolMeshes.length).toBeGreaterThan(0)
    for (const m of poolMeshes) {
      expect(m.position.y).toBeCloseTo(-1.2, 5)
    }
    disposeObject3DResources(poolObj)
  })

  test('geometryHash excludes appearance and responds to every shape input', () => {
    const base = SlabNode.parse({
      polygon: square(0, 0, 4),
      elevation: 0.1,
      thickness: 0.1,
    })
    const hashOf = (node: SlabNode) =>
      buildPlainSlabGeometry({ node, deps: {}, detail: 'high', depsVersion: 'v1' }).geometryHash

    const baseHash = hashOf(base)
    expect(baseHash.length).toBeGreaterThan(0)

    // Name, visibility, slots, materialPreset, and material MUST NOT change geometryHash.
    expect(
      hashOf({
        ...base,
        name: 'Kitchen floor',
        visible: false,
        slots: { surface: '#334455', side: '#667788' },
        materialPreset: 'library:concrete-raw',
      }),
    ).toBe(baseHash)

    // Shape inputs MUST change geometryHash.
    const mutations: Array<[string, Partial<SlabNode>]> = [
      ['polygon', { polygon: square(0, 0, 5) }],
      ['holes', { holes: [square(1, 1, 1)] }],
      ['elevation', { elevation: 0.25 }],
      ['thickness', { thickness: 0.25 }],
      ['recessed', { recessed: true, recessedRimElevation: 0.5 }],
      [
        'railing',
        {
          railing: [{ start: [0, 0], end: [4, 0] }],
        },
      ],
    ]
    for (const [label, patch] of mutations) {
      const next = SlabNode.parse({ ...base, ...patch })
      expect(hashOf(next), `expected ${label} to change geometryHash`).not.toBe(baseHash)
    }
  })

  test('builtin geometry builder builds floor plates and decks headlessly', () => {
    const level = LevelNode.parse({ height: 3.0 })
    const deckZone = ZoneNode.parse({
      name: 'Back Deck',
      parentId: level.id,
      roomType: 'deck',
      polygon: square(0, 0, 4),
    })
    const deck = SlabNode.parse({
      parentId: level.id,
      polygon: square(0, 0, 4),
      elevation: 0.6,
      thickness: 0.15,
      boundary: 'auto',
      zoneIds: [deckZone.id],
    })
    level.children = [deckZone.id, deck.id]
    const nodes = { [level.id]: level, [deckZone.id]: deckZone, [deck.id]: deck }
    const ctx = resolveSlabGeometryContext(deck, nodes)
    expect(ctx.parent?.id).toBe(level.id)

    const builder = createBuiltinGeometryBuilder(nodes)
    const built = builder(deck)
    expect(built).toBeDefined()
    expect(built!.parts.length).toBeGreaterThanOrEqual(2)
    validateGeometryResult(built!)
  })

  test('falls back to legacy inline material when surface slot reference is unresolved', () => {
    const legacyRed = {
      preset: 'custom' as const,
      properties: { color: '#cc0000', roughness: 0.5, metalness: 0 },
    }
    const unresolved = SlabNode.parse({
      polygon: square(0, 0, 4),
      material: legacyRed,
      slots: { surface: 'scene:missing' },
    })
    const unresolvedPlain = buildPlainSlabGeometry({
      node: unresolved,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const surfaceSlot = unresolvedPlain.materialSlots.find((s) => s.slotId === 'surface')!
    const surfaceMat = materialForGeometrySlot(surfaceSlot, 'front', { textures: true }) as {
      color: { getHexString(): string }
      transparent: boolean
      opacity: number
    }
    expect(surfaceMat.color.getHexString()).toBe('cc0000')
    expect(surfaceMat.transparent).toBe(false)
    expect(surfaceMat.opacity).toBe(1)

    // A resolved slot reference still takes precedence over legacy inline material.
    const resolved = SlabNode.parse({
      ...unresolved,
      slots: { surface: '#228844' },
    })
    const resolvedPlain = buildPlainSlabGeometry({
      node: resolved,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const resolvedSurface = materialForGeometrySlot(
      resolvedPlain.materialSlots.find((s) => s.slotId === 'surface')!,
      'front',
      { textures: true },
    ) as { color: { getHexString(): string } }
    expect(resolvedSurface.color.getHexString()).toBe('228844')
  })

  test('keeps legacy slab materialPreset opaque while explicitly painted slots stay translucent', () => {
    const legacyGlass = SlabNode.parse({
      polygon: square(0, 0, 4),
      materialPreset: 'library:preset-glass',
    })
    const legacyPlain = buildPlainSlabGeometry({
      node: legacyGlass,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const legacyMat = materialForGeometrySlot(
      legacyPlain.materialSlots.find((s) => s.slotId === 'surface')!,
      'front',
      { textures: true },
    ) as {
      transparent: boolean
      opacity: number
      depthWrite: boolean
      alphaMap?: unknown
      userData: Record<string, unknown>
    }
    expect(legacyMat.transparent).toBe(false)
    expect(legacyMat.opacity).toBe(1)
    expect(legacyMat.depthWrite).toBe(true)
    expect(legacyMat.alphaMap ?? null).toBeNull()
    expect(legacyMat.userData.isGlass).toBeFalsy()

    // An unresolved surface slot falls back to the same opaque legacy preset.
    const unresolvedSlotLegacyGlass = SlabNode.parse({
      polygon: square(0, 0, 4),
      materialPreset: 'library:preset-glass',
      slots: { surface: 'scene:missing' },
    })
    const unresolvedPlain = buildPlainSlabGeometry({
      node: unresolvedSlotLegacyGlass,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const unresolvedMat = materialForGeometrySlot(
      unresolvedPlain.materialSlots.find((s) => s.slotId === 'surface')!,
      'front',
      { textures: true },
    ) as { transparent: boolean; opacity: number; depthWrite: boolean }
    expect(unresolvedMat.transparent).toBe(false)
    expect(unresolvedMat.opacity).toBe(1)
    expect(unresolvedMat.depthWrite).toBe(true)

    // Explicitly painting the surface slot with a translucent preset preserves translucency.
    const paintedGlass = SlabNode.parse({
      polygon: square(0, 0, 4),
      materialPreset: 'library:preset-glass',
      slots: { surface: 'library:preset-glass' },
    })
    const paintedPlain = buildPlainSlabGeometry({
      node: paintedGlass,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const paintedMat = materialForGeometrySlot(
      paintedPlain.materialSlots.find((s) => s.slotId === 'surface')!,
      'front',
      { textures: true },
    ) as { transparent: boolean; opacity: number }
    expect(paintedMat.transparent).toBe(true)
    expect(paintedMat.opacity).toBeLessThan(1)
  })

  test('keeps deck framing and piers unpaintable while deck boards remain paintable', () => {
    const level = LevelNode.parse({ height: 3.0 })
    const deckZone = ZoneNode.parse({
      name: 'Back Deck',
      parentId: level.id,
      roomType: 'deck',
      polygon: square(0, 0, 4),
    })
    const deck = SlabNode.parse({
      parentId: level.id,
      polygon: square(0, 0, 4),
      elevation: 0.6,
      thickness: 0.15,
      boundary: 'auto',
      zoneIds: [deckZone.id],
    })
    level.children = [deckZone.id, deck.id]
    const nodes = { [level.id]: level, [deckZone.id]: deckZone, [deck.id]: deck }
    const ctx = resolveSlabGeometryContext(deck, nodes)

    const plain = buildPlainSlabGeometry({
      node: deck,
      deps: { context: ctx } as never,
      detail: 'high',
      depsVersion: 'v1',
    })
    const root = plainGeometryToObject3D(plain, deck.id)
    const meshes: Mesh[] = []
    root.traverse((child) => {
      if (child instanceof Mesh) meshes.push(child)
    })

    const frameMesh = meshes.find((m) => m.userData.materialSlot === 'deck-frame')
    const piersMesh = meshes.find((m) => m.userData.materialSlot === 'deck-piers')
    const boardMesh = meshes.find(
      (m) => m.userData.materialSlot !== 'deck-frame' && m.userData.materialSlot !== 'deck-piers',
    )
    expect(frameMesh).toBeDefined()
    expect(piersMesh).toBeDefined()
    expect(boardMesh).toBeDefined()

    expect(
      slabPaint.resolveRole({ node: deck, materialIndex: null, hitObject: frameMesh! }),
    ).toBeNull()
    expect(
      slabPaint.resolveRole({ node: deck, materialIndex: null, hitObject: piersMesh! }),
    ).toBeNull()
    expect(
      slabPaint.resolveRole({ node: deck, materialIndex: null, hitObject: boardMesh! }),
    ).toEqual(expect.any(String))

    disposeObject3DResources(root)
  })
})
