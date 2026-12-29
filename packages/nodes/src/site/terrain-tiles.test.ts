import { describe, expect, test } from 'bun:test'
import {
  containsPoint,
  createTerrainField,
  encodeTerrainField,
  persistedTerrainFieldOf,
  quantize,
  tileFieldOf,
  useScene,
} from '@pascal-app/core'
import { SiteNode, TerrainBreakNode, TerrainTileNode } from '@pascal-app/core/schema'
import { acquireLod0Lock, SITE_GROUND } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import type { BufferGeometry, Mesh } from 'three'
import { MeshBasicNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import TerrainBreakRenderer from '../terrain-break/renderer'
import {
  buildTerrainTileIndex,
  computeTerrainClusterSize,
  getTerrainTileIndex,
  indexedTileRimDependencies,
  MAX_TERRAIN_CLUSTERS,
  mergeTerrainClusterBuffers,
  terrainClusterKey,
  terrainTileCoordKey,
} from '../terrain-tile/clusters'
import { isFlatTileSubmergedByWater, shouldFlatTileSkipShadowCast } from '../terrain-tile/flat-tile'
import { buildTerrainTileMesh, buildTerrainTileRenderMeshes } from '../terrain-tile/geometry'
import { buildTerrainTileLod1Mesh } from '../terrain-tile/lod1'
import { breakGeometryKey, tileRimDependencies } from '../terrain-tile/mesh-inputs'
import TerrainTileRenderer from '../terrain-tile/renderer'
import { lotMaskedMaterial } from './lot-mask'
import { getTerrainBreakGround, setTerrainBreakGround } from './terrain-break-split'
import {
  buildTerrainGroundMesh as buildLocalTerrainGroundMesh,
  buildTerrainGroundMesh,
  terrainGroundPatches as localTerrainGroundPatches,
  terrainGridBoundary,
  terrainGroundPatches,
  updateTerrainGroundMesh,
} from './terrain-ground'
import { TerrainGroundContext } from './terrain-ground-mesh'
import { TerrainGroundRenderer } from './terrain-ground-renderer'
import { ClusteredTerrainTiles } from './terrain-ground-surface'
import { TerrainTileClusterController } from './terrain-tile-clusters'

function slopedTile(ix: number) {
  const field = createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })
  // y = x/5 has exact centimetre samples on the half-metre lattice.
  for (let row = 0; row < 65; row++)
    for (let col = 0; col < 65; col++) field.heights[row * 65 + col] = ix * 640 + col * 10
  return TerrainTileNode.parse({
    id: `terrain-tile_${ix}`,
    parentId: 'site_mesh',
    ix,
    iz: 0,
    level: 0,
    step: 0.01,
    heights: encodeTerrainField(field).heights,
  })
}

// CPU rendering contract: shared world positions/normals, plus disjoint base
// and tile coverage. Material/GPU lot clipping is a separate integration check.
describe('tiled terrain meshes', () => {
  test('a 10 km lot uses bounded continuation geometry without losing coverage or tile masking', () => {
    const base = createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })
    const tile = slopedTile(1)
    const site = SiteNode.parse({
      id: 'site_mesh',
      terrain: encodeTerrainField(base),
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [10_000, 0],
          [10_000, 10_000],
          [0, 10_000],
        ],
      },
    })
    const field = persistedTerrainFieldOf(site, { [site.id]: site, [tile.id]: tile })
    if (!field) throw new Error('Missing ground')
    const NativeInt16Array = globalThis.Int16Array
    let allocations = 0
    // Stop the unbounded old path safely rather than allocating 98,000 tile grids.
    globalThis.Int16Array = new Proxy(NativeInt16Array, {
      construct(target, args, newTarget) {
        allocations++
        if (allocations > 16) throw new Error('Unbounded continuation grid allocation')
        return Reflect.construct(target, args, newTarget)
      },
    })
    let patches: ReturnType<typeof terrainGroundPatches>
    try {
      patches = terrainGroundPatches(site, [tile])
    } finally {
      globalThis.Int16Array = NativeInt16Array
    }
    expect(patches.length).toBeLessThanOrEqual(2)
    let area = 0
    for (const patch of patches) {
      expect(patch.grid.cols * patch.grid.rows).toBeLessThanOrEqual(65 * 65)
      const mesh = buildTerrainGroundMesh(patch.grid, field, patch.holes)
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const a = (mesh.indices[i] ?? 0) * 3
        const b = (mesh.indices[i + 1] ?? 0) * 3
        const c = (mesh.indices[i + 2] ?? 0) * 3
        const ax = mesh.positions[a] ?? 0,
          az = mesh.positions[a + 2] ?? 0
        const bx = mesh.positions[b] ?? 0,
          bz = mesh.positions[b + 2] ?? 0
        const cx = mesh.positions[c] ?? 0,
          cz = mesh.positions[c + 2] ?? 0
        const x = (ax + bx + cx) / 3,
          z = (az + bz + cz) / 3
        expect(x > 32 && x < 64 && z > 0 && z < 32).toBe(false)
        area += Math.abs((bx - ax) * (cz - az) - (cx - ax) * (bz - az)) / 2
      }
    }
    // Whole lot less one independently rendered 32 m tile. Half a square metre
    // tolerance accommodates Float32 vertex storage over a 100,000,000 m² domain.
    expect(area).toBeCloseTo(100_000_000 - 32 * 32, 0)
  })

  test('adjacent meshes have identical heights and analytic normals along the shared edge', () => {
    const site = SiteNode.parse({ id: 'site_mesh' })
    const left = slopedTile(0)
    const right = slopedTile(1)
    const field = persistedTerrainFieldOf(site, {
      [site.id]: site,
      [left.id]: left,
      [right.id]: right,
    })
    if (!field) throw new Error('Missing virtual terrain')
    const a = buildTerrainTileMesh(left, field)
    const b = buildTerrainTileMesh(right, field)
    expect(a.positions).toHaveLength(65 * 65 * 3)
    expect(b.positions).toHaveLength(65 * 65 * 3)
    // Stay one sample inside the exterior Z borders: only the internal seam is at issue.
    for (let row = 1; row < 64; row++) {
      const ai = (row * 65 + 64) * 3
      const bi = row * 65 * 3
      for (let axis = 0; axis < 3; axis++) {
        expect(a.positions[ai + axis]).toBe(b.positions[bi + axis])
        expect(a.normals[ai + axis]).toBe(b.normals[bi + axis])
      }
      expect(a.positions[ai]).toBe(32)
      expect(a.positions[ai + 1]).toBeCloseTo(6.4, 5)
      expect(a.normals[ai]).toBeCloseTo(-1 / Math.sqrt(26), 6)
      expect(a.normals[ai + 1]).toBeCloseTo(5 / Math.sqrt(26), 6)
      expect(a.normals[ai + 2]).toBeCloseTo(0, 6)
    }
  })

  test('authored tiles remove covered legacy triangles without losing the uncovered legacy ground', () => {
    const legacy = createTerrainField({ cols: 129, rows: 65, spacing: 0.5 })
    legacy.heights.fill(100)
    const tile = slopedTile(0)
    const site = SiteNode.parse({
      id: 'site_mesh',
      terrain: encodeTerrainField(legacy),
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [64, 0],
          [64, 32],
          [0, 32],
        ],
      },
    })
    const frozen = JSON.stringify(site.terrain)
    const field = persistedTerrainFieldOf(site, { [site.id]: site, [tile.id]: tile })
    if (!field) throw new Error('Missing virtual terrain')
    let uncoveredArea = 0
    for (const patch of terrainGroundPatches(site, [tile])) {
      const mesh = buildTerrainGroundMesh(patch.grid, field, patch.holes)
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const a = (mesh.indices[i] ?? 0) * 3
        const b = (mesh.indices[i + 1] ?? 0) * 3
        const c = (mesh.indices[i + 2] ?? 0) * 3
        const ax = mesh.positions[a] ?? 0,
          az = mesh.positions[a + 2] ?? 0
        const bx = mesh.positions[b] ?? 0,
          bz = mesh.positions[b + 2] ?? 0
        const cx = mesh.positions[c] ?? 0,
          cz = mesh.positions[c + 2] ?? 0
        const x = (ax + bx + cx) / 3,
          z = (az + bz + cz) / 3
        expect(x > 0 && x < 32 && z > 0 && z < 32).toBe(false)
        if (x > 32 && x < 64 && z > 0 && z < 32)
          uncoveredArea += Math.abs((bx - ax) * (cz - az) - (cx - ax) * (bz - az)) / 2
      }
    }
    expect(uncoveredArea).toBeCloseTo(32 * 32, 6)
    expect(JSON.stringify(site.terrain)).toBe(frozen)
  })

  test('filters continuation patch holes to adjacent tiles and overlapping base without changing meshes', () => {
    const base = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    base.heights.fill(50)
    const leftTile = slopedTile(0)
    const rightTile = slopedTile(4)
    const site = SiteNode.parse({
      id: 'site_mesh',
      terrain: encodeTerrainField(base),
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [160, 0],
          [160, 32],
          [0, 32],
        ],
      },
    })
    const tiles = [leftTile, rightTile]
    const field = persistedTerrainFieldOf(site, {
      [site.id]: site,
      [leftTile.id]: leftTile,
      [rightTile.id]: rightTile,
    })
    if (!field) throw new Error('Missing virtual terrain')

    const patches = terrainGroundPatches(site, tiles)
    const p1 = patches.find((patch) => patch.key === 'continuation:1:0')
    const p2 = patches.find((patch) => patch.key === 'continuation:2:0')
    const p3 = patches.find((patch) => patch.key === 'continuation:3:0')
    expect(p1?.holes).toHaveLength(2)
    expect(p2?.holes).toHaveLength(0)
    expect(p3?.holes).toHaveLength(1)

    // Unfiltered holes include base and both authored tiles.
    const unfiltered = [
      terrainGridBoundary(base),
      ...patches.filter((patch) => patch.key === 'legacy').flatMap((patch) => patch.holes),
    ]
    for (const patch of [p1!, p2!, p3!]) {
      const filteredMesh = buildTerrainGroundMesh(patch.grid, field, patch.holes)
      const unfilteredMesh = buildTerrainGroundMesh(patch.grid, field, unfiltered)
      expect(filteredMesh).toEqual(unfilteredMesh)
    }

    const hugeSite = SiteNode.parse({
      id: 'site_mesh',
      terrain: encodeTerrainField(base),
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [10_000, 0],
          [10_000, 10_000],
          [0, 10_000],
        ],
      },
    })
    const coarse = terrainGroundPatches(hugeSite, tiles).find(
      (patch) => patch.key === 'continuation:coarse',
    )
    expect(coarse?.holes).toHaveLength(3)
  })

  test('breakGeometryKey ignores break slots, kind, batterDeg, and object identity while changing on geometry', () => {
    const base = createTerrainField({ origin: [0, 0], cols: 9, rows: 9, spacing: 0.5 })
    const line: [number, number][] = [
      [1, 0],
      [1, 4],
    ]
    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_key',
      parentId: 'site_mesh',
      kind: 'retaining',
      line,
      left: 'ground',
      right: 1,
    })
    const clonedCosmetic = TerrainBreakNode.parse({
      ...brk,
      kind: 'cliff',
      batterDeg: 20,
      slots: { face: 'material_rock' },
    })
    const raisedRight = TerrainBreakNode.parse({
      ...clonedCosmetic,
      right: 2.5,
    })
    const movedLine = TerrainBreakNode.parse({
      ...clonedCosmetic,
      line: [
        [2, 0],
        [2, 4],
      ],
    })
    const key = (b?: TerrainBreakNode) =>
      breakGeometryKey({ ...base, terrainBreaks: b ? [b] : undefined })

    expect(key(undefined)).toBe('')
    expect(key(clonedCosmetic)).toBe(key(brk))
    expect(key(raisedRight)).not.toBe(key(brk))
    expect(key(movedLine)).not.toBe(key(brk))
  })

  test('rebuilds continuation smooth-break normals when lot expansion changes field spacing', async () => {
    const base = createTerrainField({ origin: [0, 0], cols: 9, rows: 9, spacing: 1 })
    for (let r = 0; r < 9; r += 1) base.heights[r * 9 + 6] = quantize(base, 2)
    const terrain = encodeTerrainField(base)
    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_smooth_expand',
      parentId: 'site_smooth_expand',
      kind: 'retaining',
      line: [
        [4, -2],
        [4, 14],
      ],
      left: 0,
      right: 'ground',
    })
    const siteA = SiteNode.parse({
      id: 'site_smooth_expand',
      terrain,
      children: [brk.id],
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [8, 0],
          [8, 8],
          [0, 8],
        ],
      },
    })
    const siteB: SiteNode = {
      ...siteA,
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [12, 0],
          [12, 12],
          [0, 12],
        ],
      },
    }
    expect(siteB.terrain).toBe(siteA.terrain)
    const fieldA = persistedTerrainFieldOf(siteA, { [siteA.id]: siteA, [brk.id]: brk })
    const fieldB = persistedTerrainFieldOf(siteB, { [siteB.id]: siteB, [brk.id]: brk })
    expect(fieldA?.spacing).toBe(1)
    expect(fieldB?.spacing).toBe(0.5)
    expect(fieldB?.contextHeight).toBe(fieldA?.contextHeight)

    const prevMode = getTerrainBreakGround()
    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    setTerrainBreakGround('smooth')

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, siteA.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, siteA.polygon.points)
    const sharedHoles: [number, number][][] = []
    const sharedCuts: [] = []
    const sharedTiles: TerrainTileNode[] = []

    const makePresentation = (site: SiteNode, field: NonNullable<typeof fieldA>) => ({
      siteId: site.id,
      field,
      material: baseMat,
      veil: baseVeil,
      lotMaterial: sharedSurface,
      lotVeil: sharedVeil,
      holes: sharedHoles,
      cuts: sharedCuts,
      polygon: site.polygon.points,
      visible: true,
      showSkirt: false,
      tiles: sharedTiles,
    })

    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        { value: makePresentation(siteA, fieldA!) },
        createElement(TerrainGroundRenderer, { site: siteA, tiles: sharedTiles }),
      ),
    )

    try {
      const findContNormals = () => {
        const meshes: Mesh[] = []
        renderer.scene.instance.traverse((obj) => {
          const mesh = obj as Mesh
          if (mesh.isMesh && (mesh.geometry?.attributes?.position?.count ?? 0) >= 65 * 65) {
            meshes.push(mesh)
          }
        })
        return Float32Array.from(meshes[0]!.geometry.attributes.normal!.array as ArrayLike<number>)
      }
      const normalsBefore = findContNormals()

      await act(async () => {
        await renderer.update(
          createElement(
            TerrainGroundContext.Provider,
            { value: makePresentation(siteB, fieldB!) },
            createElement(TerrainGroundRenderer, { site: siteB, tiles: sharedTiles }),
          ),
        )
      })
      const normalsAfter = findContNormals()
      const contPatchB = localTerrainGroundPatches(siteB, []).find(
        (p) => p.key === 'continuation:0:0',
      )
      const freshB = buildLocalTerrainGroundMesh(contPatchB!.grid, fieldB!, contPatchB!.holes, [])

      expect(normalsAfter).toEqual(freshB.normals)
      expect(normalsAfter).not.toEqual(normalsBefore)
    } finally {
      await renderer.unmount()
      baseMat.dispose()
      baseVeil.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      setTerrainBreakGround(prevMode)
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  test('extreme finite coordinates fall back to continuation:coarse without stalling', () => {
    const x0 = 2 ** 60
    const extremeSite = SiteNode.parse({
      id: 'site_extreme_coords',
      polygon: {
        type: 'polygon',
        points: [
          [x0, 0],
          [x0 + 256, 0],
          [x0 + 256, 256],
          [x0, 256],
        ],
      },
    })
    const patches = terrainGroundPatches(extremeSite, [])
    expect(patches.map((patch) => patch.key)).toEqual(['continuation:coarse'])
  })

  test('rebuilds authored tile rim normals when a tile across a gap changes within 64 m', async () => {
    const f0 = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    const t0 = TerrainTileNode.parse({
      id: 'terrain-tile_gap_0',
      parentId: 'site_gap_rim',
      ix: 0,
      iz: 0,
      level: 0,
      step: f0.step,
      heights: encodeTerrainField(f0).heights,
    })
    const f2A = createTerrainField({ origin: [64, 0], cols: 65, rows: 65, spacing: 0.5 })
    const t2A = TerrainTileNode.parse({
      id: 'terrain-tile_gap_2',
      parentId: 'site_gap_rim',
      ix: 2,
      iz: 0,
      level: 0,
      step: f2A.step,
      heights: encodeTerrainField(f2A).heights,
    })
    const f2B = createTerrainField({ origin: [64, 0], cols: 65, rows: 65, spacing: 0.5 })
    f2B.heights.fill(quantize(f2B, 12))
    const t2B = TerrainTileNode.parse({
      ...t2A,
      heights: encodeTerrainField(f2B).heights,
    })
    const site = SiteNode.parse({
      id: 'site_gap_rim',
      children: [t0.id, t2A.id],
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [96, 0],
          [96, 32],
          [0, 32],
        ],
      },
    })
    const fieldA = persistedTerrainFieldOf(site, { [site.id]: site, [t0.id]: t0, [t2A.id]: t2A })!
    const fieldB = persistedTerrainFieldOf(site, { [site.id]: site, [t0.id]: t0, [t2B.id]: t2B })!

    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, site.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, site.polygon.points)
    const sharedHoles: [number, number][][] = []
    const sharedCuts: [] = []

    const makePresentation = (field: NonNullable<typeof fieldA>, tiles: TerrainTileNode[]) => ({
      siteId: site.id,
      field,
      material: baseMat,
      veil: baseVeil,
      lotMaterial: sharedSurface,
      lotVeil: sharedVeil,
      holes: sharedHoles,
      cuts: sharedCuts,
      polygon: site.polygon.points,
      visible: true,
      showSkirt: false,
      tiles,
    })

    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        { value: makePresentation(fieldA, [t0, t2A]) },
        createElement(TerrainTileRenderer, { node: t0 }),
      ),
    )

    try {
      const readNormals = () => {
        const meshes: Mesh[] = []
        renderer.scene.instance.traverse((obj) => {
          const mesh = obj as Mesh
          if (mesh.isMesh && mesh.userData?.[SITE_GROUND] === 'solid') {
            meshes.push(mesh)
          }
        })
        return Float32Array.from(meshes[0]!.geometry.attributes.normal!.array as ArrayLike<number>)
      }
      const normalsBefore = readNormals()

      await act(async () => {
        await renderer.update(
          createElement(
            TerrainGroundContext.Provider,
            { value: makePresentation(fieldB, [t0, t2B]) },
            createElement(TerrainTileRenderer, { node: t0 }),
          ),
        )
      })
      const normalsAfter = readNormals()
      const fresh = buildLocalTerrainGroundMesh(tileFieldOf(t0)!, fieldB, sharedHoles, sharedCuts)
      expect(normalsAfter).toEqual(fresh.normals)
      expect(normalsAfter).not.toEqual(normalsBefore)
    } finally {
      await renderer.unmount()
      baseMat.dispose()
      baseVeil.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  test('rebuilds exposed authored tile rim normals when legacy base changes', async () => {
    const f0 = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    const t0 = TerrainTileNode.parse({
      id: 'terrain-tile_base_dep_0',
      parentId: 'site_base_dep',
      ix: 0,
      iz: 0,
      level: 0,
      step: f0.step,
      heights: encodeTerrainField(f0).heights,
    })
    const baseA = createTerrainField({ origin: [0, 0], cols: 17, rows: 9, spacing: 4 })
    const baseB = createTerrainField({ origin: [0, 0], cols: 17, rows: 9, spacing: 4 })
    for (let r = 0; r < baseB.rows; r += 1) {
      baseB.heights[r * baseB.cols + 9] = quantize(baseB, 4)
    }
    const siteA = SiteNode.parse({
      id: 'site_base_dep',
      children: [t0.id],
      terrain: encodeTerrainField(baseA),
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [64, 0],
          [64, 32],
          [0, 32],
        ],
      },
    })
    const siteB = SiteNode.parse({ ...siteA, terrain: encodeTerrainField(baseB) })
    const fieldA = persistedTerrainFieldOf(siteA, { [siteA.id]: siteA, [t0.id]: t0 })!
    const fieldB = persistedTerrainFieldOf(siteB, { [siteB.id]: siteB, [t0.id]: t0 })!

    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, siteA.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, siteA.polygon.points)
    const sharedHoles: [number, number][][] = []
    const sharedCuts: [] = []

    const makePresentation = (field: NonNullable<typeof fieldA>) => ({
      siteId: siteA.id,
      field,
      material: baseMat,
      veil: baseVeil,
      lotMaterial: sharedSurface,
      lotVeil: sharedVeil,
      holes: sharedHoles,
      cuts: sharedCuts,
      polygon: siteA.polygon.points,
      visible: true,
      showSkirt: false,
      tiles: [t0],
    })

    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        { value: makePresentation(fieldA) },
        createElement(TerrainTileRenderer, { node: t0 }),
      ),
    )

    try {
      const readNormals = () => {
        const meshes: Mesh[] = []
        renderer.scene.instance.traverse((obj) => {
          const mesh = obj as Mesh
          if (mesh.isMesh && mesh.userData?.[SITE_GROUND] === 'solid') {
            meshes.push(mesh)
          }
        })
        return Float32Array.from(meshes[0]!.geometry.attributes.normal!.array as ArrayLike<number>)
      }
      const normalsBefore = readNormals()

      await act(async () => {
        await renderer.update(
          createElement(
            TerrainGroundContext.Provider,
            { value: makePresentation(fieldB) },
            createElement(TerrainTileRenderer, { node: t0 }),
          ),
        )
      })
      const normalsAfter = readNormals()
      const fresh = buildLocalTerrainGroundMesh(tileFieldOf(t0)!, fieldB, sharedHoles, sharedCuts)
      expect(normalsAfter).toEqual(fresh.normals)
      expect(normalsAfter).not.toEqual(normalsBefore)
    } finally {
      await renderer.unmount()
      baseMat.dispose()
      baseVeil.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  test('skips unrelated break targets and keeps existing geometries when a distant tile changes', async () => {
    const f0 = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    const t0 = TerrainTileNode.parse({
      id: 'terrain-tile_brk_0',
      parentId: 'site_brk_iso',
      ix: 0,
      iz: 0,
      level: 0,
      step: f0.step,
      heights: encodeTerrainField(f0).heights,
    })
    const fFarA = createTerrainField({ origin: [320, 0], cols: 65, rows: 65, spacing: 0.5 })
    const tFarA = TerrainTileNode.parse({
      id: 'terrain-tile_brk_far',
      parentId: 'site_brk_iso',
      ix: 10,
      iz: 0,
      level: 0,
      step: fFarA.step,
      heights: encodeTerrainField(fFarA).heights,
    })
    const fFarB = createTerrainField({ origin: [320, 0], cols: 65, rows: 65, spacing: 0.5 })
    fFarB.heights.fill(quantize(fFarB, 6))
    const tFarB = TerrainTileNode.parse({
      ...tFarA,
      heights: encodeTerrainField(fFarB).heights,
    })
    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_brk_iso',
      parentId: 'site_brk_iso',
      kind: 'retaining',
      left: 3,
      right: 'ground',
      line: [
        [8, 8],
        [24, 8],
        [24, 24],
        [8, 24],
        [8, 8],
      ],
    })
    const site = SiteNode.parse({
      id: 'site_brk_iso',
      children: [t0.id, tFarA.id, brk.id],
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [352, 0],
          [352, 32],
          [0, 32],
        ],
      },
    })
    const nodesA = { [site.id]: site, [t0.id]: t0, [tFarA.id]: tFarA, [brk.id]: brk }
    const nodesB = { [site.id]: site, [t0.id]: t0, [tFarB.id]: tFarB, [brk.id]: brk }
    const fieldA = persistedTerrainFieldOf(site, nodesA)!
    const fieldB = persistedTerrainFieldOf(site, nodesB)!

    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    const prevNodes = useScene.getState().nodes
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, site.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, site.polygon.points)
    const sharedHoles: [number, number][][] = []
    const sharedCuts: [] = []

    const makePresentation = (field: NonNullable<typeof fieldA>, tiles: TerrainTileNode[]) => ({
      siteId: site.id,
      field,
      material: baseMat,
      veil: baseVeil,
      lotMaterial: sharedSurface,
      lotVeil: sharedVeil,
      holes: sharedHoles,
      cuts: sharedCuts,
      polygon: site.polygon.points,
      visible: true,
      showSkirt: false,
      tiles,
    })

    useScene.setState({ nodes: nodesA })
    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        { value: makePresentation(fieldA, [t0, tFarA]) },
        createElement(TerrainBreakRenderer, { node: brk }),
      ),
    )

    try {
      const collectGeometries = () => {
        const geoms = new Set<BufferGeometry>()
        renderer.scene.instance.traverse((obj) => {
          const mesh = obj as Mesh
          if (mesh.isMesh && mesh.geometry) geoms.add(mesh.geometry)
        })
        return geoms
      }
      const before = collectGeometries()
      expect(before.size).toBe(1)

      await act(async () => {
        useScene.setState({ nodes: nodesB })
        await renderer.update(
          createElement(
            TerrainGroundContext.Provider,
            { value: makePresentation(fieldB, [t0, tFarB]) },
            createElement(TerrainBreakRenderer, { node: brk }),
          ),
        )
      })
      const after = collectGeometries()
      expect(after.size).toBe(1)
      expect([...after].filter((g) => !before.has(g))).toEqual([])
    } finally {
      await renderer.unmount()
      useScene.setState({ nodes: prevNodes })
      baseMat.dispose()
      baseVeil.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  test('render meshes collapse exact flat tiles, emit crack-free stitched-rim LOD1 for curved tiles, and respect breaks', () => {
    const makeFlatTile = (ix: number, iz: number, elevationM: number, prefix: string) => {
      const f = createTerrainField({ origin: [ix * 32, iz * 32], cols: 65, rows: 65, spacing: 0.5 })
      f.heights.fill(quantize(f, elevationM))
      return TerrainTileNode.parse({
        id: `terrain-tile_${prefix}_${ix}_${iz}`,
        parentId: 'site_render_lod',
        ix,
        iz,
        level: 0,
        step: f.step,
        heights: encodeTerrainField(f).heights,
      })
    }

    // Surround (-6) seabed center tile (0,0) with a 3×3 neighborhood of -6 tiles so its halo is flat.
    const seabedNeighbourhood: TerrainTileNode[] = []
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        seabedNeighbourhood.push(makeFlatTile(dx, dz, -6, 'seabed'))
      }
    }
    const tileFlatLo = seabedNeighbourhood.find((t) => t.ix === 0 && t.iz === 0)!

    // Surround (+4) plateau center tile (4,0) with a 3×3 neighborhood of +4 tiles.
    const plateauNeighbourhood: TerrainTileNode[] = []
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = 3; dx <= 5; dx++) {
        plateauNeighbourhood.push(makeFlatTile(dx, dz, 4, 'plateau'))
      }
    }
    const tilePlateau = plateauNeighbourhood.find((t) => t.ix === 4 && t.iz === 0)!

    // Isolated flat -6 tile far away (its empty continuation halo slopes toward 0) must NOT collapse.
    const tileIsolatedFlat = makeFlatTile(20, 0, -6, 'iso')

    const curved = createTerrainField({ origin: [256, 0], cols: 65, rows: 65, spacing: 0.5 })
    for (let r = 0; r < 65; r++) {
      for (let c = 0; c < 65; c++) {
        curved.heights[r * 65 + c] = Math.round(Math.sin(c * 0.2) * 150 + r * 5)
      }
    }
    const tileCurved = TerrainTileNode.parse({
      id: 'terrain-tile_curved',
      parentId: 'site_render_lod',
      ix: 8,
      iz: 0,
      level: 0,
      step: curved.step,
      heights: encodeTerrainField(curved).heights,
    })

    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_render_lod',
      parentId: 'site_render_lod',
      kind: 'retaining',
      left: 3,
      right: 'ground',
      line: [
        [390, 8],
        [406, 8],
        [406, 24],
        [390, 24],
        [390, 8],
      ],
    })
    const breakTileGrid = createTerrainField({ origin: [384, 0], cols: 65, rows: 65, spacing: 0.5 })
    const tileNearBreak = TerrainTileNode.parse({
      id: 'terrain-tile_near_break',
      parentId: 'site_render_lod',
      ix: 12,
      iz: 0,
      level: 0,
      step: breakTileGrid.step,
      heights: encodeTerrainField(breakTileGrid).heights,
    })

    const allTiles = [
      ...seabedNeighbourhood,
      ...plateauNeighbourhood,
      tileIsolatedFlat,
      tileCurved,
      tileNearBreak,
    ]
    const site = SiteNode.parse({
      id: 'site_render_lod',
      children: [...allTiles.map((t) => t.id), brk.id],
    })
    const siteNoBreak = SiteNode.parse({
      id: site.id,
      children: allTiles.map((t) => t.id),
    })
    const nodesNoBreak: Record<string, any> = { [siteNoBreak.id]: siteNoBreak }
    for (const t of allTiles) nodesNoBreak[t.id] = t
    const fieldNoBreak = persistedTerrainFieldOf(siteNoBreak, nodesNoBreak)!

    const nodes: Record<string, any> = { [site.id]: site, [brk.id]: brk }
    for (const t of allTiles) nodes[t.id] = t
    const field = persistedTerrainFieldOf(site, nodes)!

    // 1. Flat seabed tile at minTerrainY = -6 collapses to 4 verts / 2 tris with noShadowCast = true
    const seabed = buildTerrainTileRenderMeshes(tileFlatLo, field, [], [], { minTerrainY: -6 })
    expect(seabed.lod1).toBeNull()
    expect(seabed.lod0.positions.length / 3).toBe(4)
    expect(seabed.lod0.indices.length / 3).toBe(2)
    expect(seabed.lod0.flatGround).toBe(true)
    expect(seabed.lod0.simplified).toBe(true)
    expect(seabed.lod0.noShadowCast).toBe(true)

    // 2. Raised flat plateau above minTerrainY collapses cleanly too, but keeps castShadow enabled
    const plateau = buildTerrainTileRenderMeshes(tilePlateau, field, [], [], { minTerrainY: -6 })
    expect(plateau.lod1).toBeNull()
    expect(plateau.lod0.positions.length / 3).toBe(4)
    expect(plateau.lod0.noShadowCast).toBe(false)

    // 2a. Submerged -6 m seabed drops castShadow even when a coastal trench lowers minTerrainY to -6.48 m,
    // while a dry +4 m plateau stays shadow-casting, and a bounded +6 m polygon pond never suppresses dry land outside it.
    const submergedSeabed = buildTerrainTileRenderMeshes(tileFlatLo, field, [], [], {
      minTerrainY: -6.48,
      water: { levelM: -2.4, extent: 'coast', shoreDirection: 'north' } as never,
    })
    expect(submergedSeabed.lod0.flatGround).toBe(true)
    expect(submergedSeabed.lod0.noShadowCast).toBe(true)

    const dryPlateau = buildTerrainTileRenderMeshes(tilePlateau, field, [], [], {
      minTerrainY: -6.48,
      water: { levelM: -2.4, extent: 'coast', shoreDirection: 'north' } as never,
    })
    expect(dryPlateau.lod0.flatGround).toBe(true)
    expect(dryPlateau.lod0.noShadowCast).toBe(false)

    // Bounded polygon pond (centered around [-500, -500]) has levelM=+6, yet tilePlateau at [128..160, 0..32] (+4 m) is outside -> keeps shadows!
    const boundedPond = {
      levelM: 6,
      extent: 'polygon',
      polygon: [
        [-520, -520],
        [-480, -520],
        [-480, -480],
        [-520, -480],
      ],
    } as const
    const dryOutsidePond = buildTerrainTileRenderMeshes(tilePlateau, field, [], [], {
      minTerrainY: 0,
      water: boundedPond as never,
    })
    expect(dryOutsidePond.lod0.flatGround).toBe(true)
    expect(dryOutsidePond.lod0.noShadowCast).toBe(false)
    expect(
      isFlatTileSubmergedByWater(
        -515,
        -515,
        -485,
        -485,
        4,
        boundedPond as never,
        field,
        site.polygon?.points,
      ),
    ).toBe(true)
    expect(
      shouldFlatTileSkipShadowCast(dryPlateau.lod0, {
        minTerrainY: -6.48,
        water: { levelM: 6, extent: 'coast', shoreDirection: 'north' } as never,
        field,
      }),
    ).toBe(true)

    // 2b. Isolated flat tile bordering 0m continuation does NOT collapse (preserves rim transition)
    const isolated = buildTerrainTileRenderMeshes(tileIsolatedFlat, fieldNoBreak, [], [], {
      minTerrainY: -6,
    })
    expect(isolated.lod0.positions.length / 3).toBe(65 * 65)

    // 3. Curved tile on plain site builds pure 4,225-vert LOD0 + 481-vert / 704-tri stitched-rim LOD1
    const curvedMeshes = buildTerrainTileRenderMeshes(tileCurved, fieldNoBreak, [], [], {
      minTerrainY: -6,
    })
    expect(curvedMeshes.lod0.positions.length / 3).toBe(65 * 65)
    expect(curvedMeshes.lod0.indices.length / 3).toBe(8192)
    expect(curvedMeshes.lod0.fixedFrom).toBeUndefined()
    expect(curvedMeshes.lod1).not.toBeNull()
    const lod1 = curvedMeshes.lod1!
    expect(lod1.positions.length / 3).toBe(481)
    expect(lod1.indices.length / 3).toBe(704)
    expect(lod1.simplified).toBe(true)
    expect(lod1.fixedFrom).toBeUndefined()

    // Verify all 704 LOD1 triangles have strict +Y CCW winding and exact total planar area 32x32=1024
    let areaSum = 0
    for (let t = 0; t < lod1.indices.length; t += 3) {
      const ia = lod1.indices[t]! * 3
      const ib = lod1.indices[t + 1]! * 3
      const ic = lod1.indices[t + 2]! * 3
      const ax = lod1.positions[ia]!
      const az = lod1.positions[ia + 2]!
      const bx = lod1.positions[ib]!
      const bz = lod1.positions[ib + 2]!
      const cx = lod1.positions[ic]!
      const cz = lod1.positions[ic + 2]!
      const cross2 = (bz - az) * (cx - ax) - (bx - ax) * (cz - az)
      expect(cross2).toBeGreaterThan(0)
      areaSum += cross2 * 0.5
    }
    expect(areaSum).toBeCloseTo(32 * 32, 6)

    // All 65 dense boundary vertices on all 4 edges match LOD0 positions, normals, and UVs bit-for-bit
    const lod1EdgeIdx = (c: number, r: number) =>
      r === 0 ? c : r === 64 ? 65 + c : c === 0 ? 130 + (r - 1) : 193 + (r - 1)
    for (let k = 0; k <= 64; k++) {
      for (const [c, r] of [
        [k, 0],
        [k, 64],
        [0, k],
        [64, k],
      ] as const) {
        const i0 = r * 65 + c
        const i1 = lod1EdgeIdx(c, r)
        for (let a = 0; a < 3; a++) {
          expect(lod1.positions[i1 * 3 + a]).toBe(curvedMeshes.lod0.positions[i0 * 3 + a]!)
          expect(lod1.normals[i1 * 3 + a]).toBe(curvedMeshes.lod0.normals[i0 * 3 + a]!)
        }
        expect(lod1.uvs[i1 * 2]).toBe(curvedMeshes.lod0.uvs[i0 * 2]!)
        expect(lod1.uvs[i1 * 2 + 1]).toBe(curvedMeshes.lod0.uvs[i0 * 2 + 1]!)
      }
    }

    // 3b. World-space UVs and faceted LOD0 + flat-shaded LOD1 on faceted break sites.
    const facetedCurved = buildTerrainTileRenderMeshes(tileCurved, field, [], [], {
      minTerrainY: -6,
    })
    expect(facetedCurved.lod0.facetedGround).toBe(true)
    expect(facetedCurved.lod0.positions.length / 3).toBe(8192 * 3)
    expect(facetedCurved.lod1).not.toBeNull()
    expect(facetedCurved.lod1!.facetedGround).toBe(true)
    expect(facetedCurved.lod1!.simplified).toBe(true)
    expect(facetedCurved.lod1!.positions.length / 3).toBe(704 * 3)
    expect(facetedCurved.lod1!.indices.length / 3).toBe(704)
    for (let v = 0; v < facetedCurved.lod1!.positions.length / 3; v++) {
      expect(facetedCurved.lod1!.uvs[v * 2]).toBe(facetedCurved.lod1!.positions[v * 3]!)
      expect(facetedCurved.lod1!.uvs[v * 2 + 1]).toBe(facetedCurved.lod1!.positions[v * 3 + 2]!)
    }
    for (let v = 0; v < facetedCurved.lod0.positions.length / 3; v++) {
      expect(facetedCurved.lod0.uvs[v * 2]).toBe(facetedCurved.lod0.positions[v * 3]!)
      expect(facetedCurved.lod0.uvs[v * 2 + 1]).toBe(facetedCurved.lod0.positions[v * 3 + 2]!)
    }

    // 4. Tile overlapping a break falls back to exact buildTerrainTileMesh
    const nearBrk = buildTerrainTileRenderMeshes(tileNearBreak, field)
    expect(nearBrk.lod1).toBeNull()
    const exactBrk = buildTerrainTileMesh(tileNearBreak, field)
    expect(nearBrk.lod0.positions).toEqual(exactBrk.positions)
    expect(nearBrk.lod0.indices).toEqual(exactBrk.indices)
  })

  test('stitched-rim LOD1 preserves exact dense positions for -2 m dips and +2 m humps with zero gaps', () => {
    const fSeam = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    // Sub-stride -2 m dip at (c=2, r=0) and +2 m hump at (c=6, r=0) between stride-4 vertices
    fSeam.heights[2] = quantize(fSeam, -2)
    fSeam.heights[6] = quantize(fSeam, 2)
    const tSeam = TerrainTileNode.parse({
      id: 'terrain-tile_seam',
      parentId: 'site_seam',
      ix: 0,
      iz: 0,
      level: 0,
      step: fSeam.step,
      heights: encodeTerrainField(fSeam).heights,
    })
    const siteSeam = SiteNode.parse({ id: 'site_seam', children: [tSeam.id] })
    const fieldSeam = persistedTerrainFieldOf(siteSeam, {
      [siteSeam.id]: siteSeam,
      [tSeam.id]: tSeam,
    })!
    const { lod0, lod1 } = buildTerrainTileRenderMeshes(tSeam, fieldSeam)
    expect(lod1).not.toBeNull()
    // Top edge vertices 2 and 6 on stitched LOD1 match LOD0 exact height (-2 m and +2 m)
    expect(lod1!.positions[2 * 3 + 1]).toBe(-2)
    expect(lod1!.positions[2 * 3 + 1]).toBe(lod0.positions[2 * 3 + 1]!)
    expect(lod1!.positions[6 * 3 + 1]).toBe(2)
    expect(lod1!.positions[6 * 3 + 1]).toBe(lod0.positions[6 * 3 + 1]!)
  })

  test('live sculpt promotes only touched flat tiles on dab and demotes back on uncommitted end()', async () => {
    const { useLiveTerrain } = await import('@pascal-app/core')
    const makeFlat = (ix: number, id: string) => {
      const f = createTerrainField({ origin: [ix * 32, 0], cols: 65, rows: 65, spacing: 0.5 })
      return TerrainTileNode.parse({
        id,
        parentId: 'site_promote',
        ix,
        iz: 0,
        level: 0,
        step: f.step,
        heights: encodeTerrainField(f).heights,
      })
    }
    const t0 = makeFlat(0, 'terrain-tile_promote_0')
    const tFar = makeFlat(4, 'terrain-tile_promote_far')
    const site = SiteNode.parse({
      id: 'site_promote',
      children: [t0.id, tFar.id],
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [160, 0],
          [160, 32],
          [0, 32],
        ],
      },
    })
    const field = persistedTerrainFieldOf(site, {
      [site.id]: site,
      [t0.id]: t0,
      [tFar.id]: tFar,
    })!

    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, site.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, site.polygon.points)

    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        {
          value: {
            siteId: site.id,
            field,
            material: baseMat,
            veil: baseVeil,
            lotMaterial: sharedSurface,
            lotVeil: sharedVeil,
            holes: [],
            cuts: [],
            polygon: site.polygon.points,
            visible: true,
            showSkirt: false,
            tiles: [t0, tFar],
            minTerrainY: 0,
          },
        },
        createElement(
          'group',
          null,
          createElement(TerrainTileRenderer, { node: t0 }),
          createElement(TerrainTileRenderer, { node: tFar }),
        ),
      ),
    )

    try {
      const solidMeshes = () => {
        const out: Mesh[] = []
        renderer.scene.instance.traverse((obj) => {
          const mesh = obj as Mesh
          if (mesh.isMesh && mesh.userData?.[SITE_GROUND] === 'solid') out.push(mesh)
        })
        return out
      }
      expect(solidMeshes().map((m) => m.geometry.attributes.position.count)).toEqual([4, 4])

      const strokeField = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
      await act(async () => {
        // begin() alone (whole-lot field with no patch yet) promotes ZERO tiles
        useLiveTerrain.getState().begin(site.id, strokeField)
      })
      expect(solidMeshes().map((m) => m.geometry.attributes.position.count)).toEqual([4, 4])

      await act(async () => {
        const heights = new Int16Array(strokeField.heights)
        heights[10 * strokeField.cols + 10] = quantize(strokeField, 2)
        useLiveTerrain.getState().advance(
          site.id,
          { ...strokeField, heights },
          {
            col0: 10,
            row0: 10,
            cols: 1,
            rows: 1,
            heights: Int16Array.from([quantize(strokeField, 2)]),
          },
        )
      })

      // Only touched tile (t0) promoted; distant tile (tFar) remains collapsed at 4 verts
      const during = solidMeshes()
      expect(during[0]?.geometry.attributes.position.count).toBe(65 * 65)
      expect(during[0]?.geometry.attributes.position.array[(10 * 65 + 10) * 3 + 1]).toBeCloseTo(
        2,
        5,
      )
      expect(during[1]?.geometry.attributes.position.count).toBe(4)

      // Uncommitted stroke end() demotes t0 cleanly back to 4 verts
      await act(async () => {
        useLiveTerrain.getState().end(site.id)
      })
      expect(solidMeshes().map((m) => m.geometry.attributes.position.count)).toEqual([4, 4])
    } finally {
      useLiveTerrain.getState().end(site.id)
      await renderer.unmount()
      baseMat.dispose()
      baseVeil.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  test('TerrainGroundSurface swaps LOD0/LOD1 imperatively, keeps its tier through a routine look (preserveLod), locks LOD0 synchronously for export/ortho, and updates castShadow without geometry rebuilds', async () => {
    const { emitter, useLiveTerrain } = await import('@pascal-app/core')
    const { useThree } = await import('@react-three/fiber')
    const { OrthographicCamera } = await import('three')
    const curved = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    for (let r = 0; r < 65; r++) {
      for (let c = 0; c < 65; c++) {
        curved.heights[r * 65 + c] = Math.round(Math.sin(c * 0.2) * 150 + r * 5)
      }
    }
    const tile = TerrainTileNode.parse({
      id: 'terrain-tile_lod_swap',
      parentId: 'site_lod_swap',
      ix: 0,
      iz: 0,
      level: 0,
      step: curved.step,
      heights: encodeTerrainField(curved).heights,
    })
    const flatPlateau = TerrainTileNode.parse({
      id: 'terrain-tile_flat_shadow_swap',
      parentId: 'site_lod_swap',
      ix: 2,
      iz: 0,
      level: 0,
      step: curved.step,
      heights: encodeTerrainField(
        createTerrainField({ origin: [64, 0], cols: 65, rows: 65, spacing: 0.5 }),
      ).heights,
    })
    const flatHalo = [
      flatPlateau,
      ...[-1, 0, 1].flatMap((dz) =>
        [-1, 0, 1]
          .filter((dx) => dx !== 0 || dz !== 0)
          .map((dx) =>
            TerrainTileNode.parse({
              id: `terrain-tile_halo_${dx}_${dz}`,
              parentId: 'site_lod_swap',
              ix: 2 + dx,
              iz: dz,
              level: 0,
              step: curved.step,
              heights: flatPlateau.heights,
            }),
          ),
      ),
    ]
    const site = SiteNode.parse({
      id: 'site_lod_swap',
      children: [tile.id, ...flatHalo.map((t) => t.id)],
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [128, 0],
          [128, 32],
          [0, 32],
        ],
      },
    })
    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    const tileNodes = Object.fromEntries([
      [site.id, site],
      [tile.id, tile],
      ...flatHalo.map((t) => [t.id, t]),
    ])
    const field = persistedTerrainFieldOf(site, tileNodes)!
    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, site.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, site.polygon.points)
    let activeCamera: any = null
    let setThree: any = null
    function CaptureCamera() {
      activeCamera = useThree((s) => s.camera)
      setThree = useThree((s) => s.set)
      return createElement(
        'group',
        null,
        createElement(TerrainTileRenderer, { node: tile }),
        createElement(TerrainTileRenderer, { node: flatPlateau }),
      )
    }
    const sharedHoles: [number, number][][] = []
    const sharedCuts: [] = []
    const sharedTiles = [tile, ...flatHalo]
    const makeCtx = (waterLevelM?: number) => ({
      siteId: site.id,
      field,
      material: baseMat,
      veil: baseVeil,
      lotMaterial: sharedSurface,
      lotVeil: sharedVeil,
      holes: sharedHoles,
      cuts: sharedCuts,
      polygon: site.polygon.points,
      visible: true,
      showSkirt: false,
      tiles: sharedTiles,
      minTerrainY: -6,
      water:
        waterLevelM !== undefined
          ? ({ levelM: waterLevelM, extent: 'island' } as never)
          : undefined,
    })

    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        { value: makeCtx(undefined) },
        createElement(CaptureCamera),
      ),
    )

    try {
      const solidMeshes = () => {
        const out: Mesh[] = []
        renderer.scene.instance.traverse((obj) => {
          const mesh = obj as Mesh
          if (mesh.isMesh && mesh.userData?.[SITE_GROUND] === 'solid') out.push(mesh)
        })
        return out
      }
      const [mesh, flatMesh] = solidMeshes() as [Mesh, Mesh]
      const initialMaterial = mesh.material
      const initialFlatGeo = flatMesh.geometry
      expect(flatMesh.castShadow).toBe(true)

      const sphere = mesh.geometry.boundingSphere!
      const r = sphere.radius

      // Close -> LOD0 (4225 verts)
      activeCamera.position.set(sphere.center.x, sphere.center.y, sphere.center.z + r + 20)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)

      // Hysteresis band (88 m from sphere surface, < 95 m enter) stays at LOD0
      activeCamera.position.set(sphere.center.x, sphere.center.y, sphere.center.z + r + 88)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)

      // Past 95 m enter (105 m from surface) -> switches imperatively to LOD1 (481 verts), same material
      activeCamera.position.set(sphere.center.x, sphere.center.y, sphere.center.z + r + 105)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(481)
      expect(mesh.material).toBe(initialMaterial)

      // Synchronous acquireLod0Lock() restores LOD0 BEFORE any frame advances (GLB/USDZ export safety)
      const releaseLod0 = await acquireLod0Lock()
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
      releaseLod0()

      // Back on LOD1, every full-detail capture restores LOD0 in its own call too
      for (const event of [undefined, { preserveLod: false }, { wholeWalls: true }]) {
        await renderer.advanceFrames(1, 1 / 60)
        expect(mesh.geometry.attributes.position.count).toBe(481)
        emitter.emit('thumbnail:before-capture', event)
        expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
        emitter.emit('thumbnail:after-capture', undefined)
      }

      // A routine look (preserveLod) keeps the tier the tile shows: its own view held, a frame,
      // the capture pair, the view released
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(481)
      const releaseView = await acquireLod0Lock(undefined, {
        camera: new OrthographicCamera(-50, 50, 50, -50, 0.1, 2000),
        height: 512,
      })
      await renderer.advanceFrames(1, 1 / 60)
      emitter.emit('thumbnail:before-capture', { preserveLod: true })
      expect(mesh.geometry.attributes.position.count).toBe(481)
      emitter.emit('thumbnail:after-capture', undefined)
      releaseView()
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(481)

      // A capture session that keeps the scene as drawn (preserveLod) leaves the tier alone
      // through its frames and pictures; a default one, alone or overlapping it, holds LOD0
      const session = (owner: string, active: boolean, preserveLod?: boolean) =>
        emitter.emit('camera-controls:capture-session', {
          owner,
          active,
          ...(preserveLod !== undefined && { preserveLod }),
        })
      try {
        session('terrain-look', true, true)
        for (let look = 0; look < 2; look++) {
          const releaseLook = await acquireLod0Lock(undefined, {
            camera: new OrthographicCamera(-50, 50, 50, -50, 0.1, 2000),
            height: 512,
          })
          await renderer.advanceFrames(1, 1 / 60)
          emitter.emit('thumbnail:before-capture', { preserveLod: true })
          expect(mesh.geometry.attributes.position.count).toBe(481)
          emitter.emit('thumbnail:after-capture', undefined)
          releaseLook()
          await renderer.advanceFrames(1, 1 / 60)
          expect(mesh.geometry.attributes.position.count).toBe(481)
        }
        session('terrain-sheets', true)
        await renderer.advanceFrames(1, 1 / 60)
        expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
        session('terrain-sheets', false)
        await renderer.advanceFrames(1, 1 / 60)
        expect(mesh.geometry.attributes.position.count).toBe(481)
        session('terrain-look', false)

        session('terrain-sheets', true, false)
        await renderer.advanceFrames(1, 1 / 60)
        expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
        session('terrain-sheets', false)
        await renderer.advanceFrames(1, 1 / 60)
        expect(mesh.geometry.attributes.position.count).toBe(481)
      } finally {
        for (const owner of ['terrain-look', 'terrain-sheets']) session(owner, false)
      }

      // Overlapping captures, either one first: LOD0 holds until the last one ends
      for (const [first, second] of [
        [{ preserveLod: true }, undefined],
        [undefined, { preserveLod: true }],
      ] as const) {
        emitter.emit('thumbnail:before-capture', first)
        emitter.emit('thumbnail:before-capture', second)
        expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
        emitter.emit('thumbnail:after-capture', undefined)
        await renderer.advanceFrames(1, 1 / 60)
        expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
        emitter.emit('thumbnail:after-capture', undefined)
        await renderer.advanceFrames(1, 1 / 60)
        expect(mesh.geometry.attributes.position.count).toBe(481)
      }

      // An after-capture with no capture in flight ends nothing; the next capture still pairs
      emitter.emit('thumbnail:after-capture', undefined)
      emitter.emit('thumbnail:before-capture', undefined)
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
      emitter.emit('thumbnail:after-capture', undefined)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(481)

      // The lock an export takes restores LOD0 in the middle of a routine look as well
      emitter.emit('thumbnail:before-capture', { preserveLod: true })
      const releaseExport = await acquireLod0Lock()
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
      emitter.emit('thumbnail:after-capture', undefined)
      releaseExport()

      // Hysteresis band while returning to LOD1 -> then Orthographic camera forces LOD0 at 500 m
      activeCamera.position.set(sphere.center.x, sphere.center.y, sphere.center.z + r + 105)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(481)
      const prevCam = activeCamera
      const orthoCam = new OrthographicCamera(-50, 50, 50, -50, 0.1, 2000)
      orthoCam.position.set(0, 0, 500)
      setThree({ camera: orthoCam })
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
      setThree({ camera: prevCam })

      // Active sculpt stroke forces temporary LOD0 even at far distance
      activeCamera.position.set(sphere.center.x, sphere.center.y, sphere.center.z + r + 105)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(481)
      const strokeField = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
      useLiveTerrain.getState().begin(site.id, strokeField)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
      useLiveTerrain.getState().end(site.id)

      // Closer than 80 m exit (70 m from surface) -> returns to LOD0
      activeCamera.position.set(sphere.center.x, sphere.center.y, sphere.center.z + r + 105)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(481)
      activeCamera.position.set(sphere.center.x, sphere.center.y, sphere.center.z + r + 70)
      await renderer.advanceFrames(1, 1 / 60)
      expect(mesh.geometry.attributes.position.count).toBe(65 * 65)
      expect(mesh.material).toBe(initialMaterial)

      // Editing water.levelM updates castShadow without rebuilding flatMesh.geometry
      await act(async () => {
        await renderer.update(
          createElement(
            TerrainGroundContext.Provider,
            { value: makeCtx(2) },
            createElement(CaptureCamera),
          ),
        )
      })
      expect(flatMesh.castShadow).toBe(false)
      expect(flatMesh.geometry).toBe(initialFlatGeo)
    } finally {
      emitter.emit('thumbnail:after-capture', undefined)
      useLiveTerrain.getState().end(site.id)
      await renderer.unmount()
      baseMat.dispose()
      baseVeil.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  test('concave polygon pond rejects dry notch crossing a 32 m tile even when corners and center are wet', () => {
    const f = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    f.heights.fill(quantize(f, -2))
    const tile = TerrainTileNode.parse({
      id: 'terrain-tile_concave_pond',
      parentId: 'site_concave_pond',
      ix: 0,
      iz: 0,
      level: 0,
      step: f.step,
      heights: encodeTerrainField(f).heights,
    })
    const site = SiteNode.parse({ id: 'site_concave_pond', children: [tile.id] })
    const field = persistedTerrainFieldOf(site, { [site.id]: site, [tile.id]: tile })!

    // Dry notch x in [5, 7], z in [-20, 40] crosses tile [0..32, 0..32] with vertices outside the tile
    // while all 4 tile corners (0,0), (32,0), (0,32), (32,32) and center (16,16) remain wet.
    const edgeNotchedPond = {
      levelM: 2,
      extent: 'polygon',
      polygon: [
        [-20, -20],
        [5, -20],
        [5, 40],
        [7, 40],
        [7, -20],
        [50, -20],
        [50, 50],
        [-20, 50],
      ],
    } as const
    expect(isFlatTileSubmergedByWater(0, 0, 32, 32, -2, edgeNotchedPond as never, field)).toBe(
      false,
    )

    // Dry notch whose tip (16, 10) sits strictly inside tile [0..32, 0..32] while corners + center are wet.
    const vertexNotchedPond = {
      levelM: 2,
      extent: 'polygon',
      polygon: [
        [-20, -20],
        [15, -20],
        [16, 10],
        [17, -20],
        [50, -20],
        [50, 50],
        [-20, 50],
      ],
    } as const
    expect(isFlatTileSubmergedByWater(0, 0, 32, 32, -2, vertexNotchedPond as never, field)).toBe(
      false,
    )

    // Tile wholly inside the wet left wing [-20..5, -20..50] returns true (including exact boundary edges).
    expect(isFlatTileSubmergedByWater(-20, 0, 5, 32, -2, edgeNotchedPond as never, field)).toBe(
      true,
    )
  })

  test('island and horizon water containment matches daylight and non-daylight extents', () => {
    const f = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    f.heights.fill(quantize(f, -2))
    const tile = TerrainTileNode.parse({
      id: 'terrain-tile_water_extents',
      parentId: 'site_water_extents',
      ix: 0,
      iz: 0,
      level: 0,
      step: f.step,
      heights: encodeTerrainField(f).heights,
    })
    const lotPoly: [number, number][] = [
      [0, 0],
      [32, 0],
      [32, 32],
      [0, 32],
    ]
    const site = SiteNode.parse({
      id: 'site_water_extents',
      children: [tile.id],
      polygon: { type: 'polygon', points: lotPoly },
    })
    const field = persistedTerrainFieldOf(site, { [site.id]: site, [tile.id]: tile })!
    const fadeBounds = { cx: 16, cz: 16, radius: Math.hypot(16, 16) }
    const islandWater = { levelM: 2, extent: 'island' } as const

    // Inside daylight radius (6000 m) -> true; 7 km from site -> false.
    expect(
      isFlatTileSubmergedByWater(0, 0, 32, 32, -2, islandWater as never, field, lotPoly, {
        daylight: true,
        fadeBounds,
      }),
    ).toBe(true)
    expect(
      isFlatTileSubmergedByWater(7000, 0, 7032, 32, -2, islandWater as never, field, lotPoly, {
        daylight: true,
        fadeBounds,
      }),
    ).toBe(false)

    // 1 km from site: inside daylight (6000 m), outside non-daylight (max(radius * 8, 500) = 500 m).
    expect(
      isFlatTileSubmergedByWater(1000, 0, 1032, 32, -2, islandWater as never, field, lotPoly, {
        daylight: true,
        fadeBounds,
      }),
    ).toBe(true)
    expect(
      isFlatTileSubmergedByWater(1000, 0, 1032, 32, -2, islandWater as never, field, lotPoly, {
        daylight: false,
        fadeBounds,
      }),
    ).toBe(false)

    // Coast, peninsula, and river bounds respect daylight vs non-daylight spans.
    const coastWater = { levelM: 2, extent: 'coast', shoreDirection: 'south' } as const
    expect(
      isFlatTileSubmergedByWater(0, 1000, 32, 1032, -2, coastWater as never, field, lotPoly, {
        daylight: true,
        fadeBounds,
      }),
    ).toBe(true)
    expect(
      isFlatTileSubmergedByWater(0, 1000, 32, 1032, -2, coastWater as never, field, lotPoly, {
        daylight: false,
        fadeBounds,
      }),
    ).toBe(false)

    const peninsulaWater = { levelM: 2, extent: 'peninsula', shoreDirection: 'south' } as const
    expect(
      isFlatTileSubmergedByWater(0, 7000, 32, 7032, -2, peninsulaWater as never, field, lotPoly, {
        daylight: true,
        fadeBounds,
      }),
    ).toBe(false)

    const riverWater = { levelM: 2, extent: 'river', shoreDirection: 'south' } as const
    expect(
      isFlatTileSubmergedByWater(1200, 0, 1232, 32, -2, riverWater as never, field, lotPoly, {
        daylight: true,
        fadeBounds,
      }),
    ).toBe(true)
    expect(
      isFlatTileSubmergedByWater(1200, 0, 1232, 32, -2, riverWater as never, field, lotPoly, {
        daylight: false,
        fadeBounds,
      }),
    ).toBe(false)
  })

  test('mounted two-tile sculpt promotes only tile touched by 1-sample dab at (39, 16), promotes both at (32, 16), and demotes on uncommitted end()', async () => {
    const { useLiveTerrain } = await import('@pascal-app/core')
    const makeFlat = (ix: number, id: string) => {
      const f = createTerrainField({ origin: [ix * 32, 0], cols: 65, rows: 65, spacing: 0.5 })
      return TerrainTileNode.parse({
        id,
        parentId: 'site_two_tile_promote',
        ix,
        iz: 0,
        level: 0,
        step: f.step,
        heights: encodeTerrainField(f).heights,
      })
    }
    const t0 = makeFlat(0, 'terrain-tile_two_0')
    const t1 = makeFlat(1, 'terrain-tile_two_1')
    const site = SiteNode.parse({
      id: 'site_two_tile_promote',
      children: [t0.id, t1.id],
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [64, 0],
          [64, 32],
          [0, 32],
        ],
      },
    })
    const field = persistedTerrainFieldOf(site, {
      [site.id]: site,
      [t0.id]: t0,
      [t1.id]: t1,
    })!

    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, site.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, site.polygon.points)

    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        {
          value: {
            siteId: site.id,
            field,
            material: baseMat,
            veil: baseVeil,
            lotMaterial: sharedSurface,
            lotVeil: sharedVeil,
            holes: [],
            cuts: [],
            polygon: site.polygon.points,
            visible: true,
            showSkirt: false,
            tiles: [t0, t1],
            minTerrainY: 0,
          },
        },
        createElement(
          'group',
          null,
          createElement(TerrainTileRenderer, { node: t0 }),
          createElement(TerrainTileRenderer, { node: t1 }),
        ),
      ),
    )

    try {
      const solidMeshes = () => {
        const out: Mesh[] = []
        renderer.scene.instance.traverse((obj) => {
          const mesh = obj as Mesh
          if (mesh.isMesh && mesh.userData?.[SITE_GROUND] === 'solid') out.push(mesh)
        })
        return out
      }
      expect(solidMeshes().map((m) => m.geometry.attributes.position.count)).toEqual([4, 4])

      const strokeField = createTerrainField({ origin: [0, 0], cols: 129, rows: 65, spacing: 0.5 })
      await act(async () => {
        useLiveTerrain.getState().begin(site.id, strokeField)
      })
      expect(solidMeshes().map((m) => m.geometry.attributes.position.count)).toEqual([4, 4])

      // 1-sample dab at (39, 16) — 7 m outside t0 [0..32] — promotes ONLY t1.
      await act(async () => {
        const heights = new Int16Array(strokeField.heights)
        heights[32 * strokeField.cols + 78] = quantize(strokeField, 2)
        useLiveTerrain.getState().advance(
          site.id,
          { ...strokeField, heights },
          {
            col0: 78,
            row0: 32,
            cols: 1,
            rows: 1,
            heights: Int16Array.from([quantize(strokeField, 2)]),
          },
        )
      })
      expect(solidMeshes().map((m) => m.geometry.attributes.position.count)).toEqual([4, 65 * 65])
      expect(
        solidMeshes()[1]?.geometry.attributes.position.array[(32 * 65 + 14) * 3 + 1],
      ).toBeCloseTo(2, 5)

      // 1-sample dab on shared boundary (32, 16) promotes t0 as well.
      await act(async () => {
        const heights = new Int16Array(strokeField.heights)
        heights[32 * strokeField.cols + 78] = quantize(strokeField, 2)
        heights[32 * strokeField.cols + 64] = quantize(strokeField, 3)
        useLiveTerrain.getState().advance(
          site.id,
          { ...strokeField, heights },
          {
            col0: 64,
            row0: 32,
            cols: 1,
            rows: 1,
            heights: Int16Array.from([quantize(strokeField, 3)]),
          },
        )
      })
      expect(solidMeshes().map((m) => m.geometry.attributes.position.count)).toEqual([
        65 * 65,
        65 * 65,
      ])

      // Uncommitted end() demotes both tiles back to 4 verts.
      await act(async () => {
        useLiveTerrain.getState().end(site.id)
      })
      expect(solidMeshes().map((m) => m.geometry.attributes.position.count)).toEqual([4, 4])
    } finally {
      useLiveTerrain.getState().end(site.id)
      await renderer.unmount()
      baseMat.dispose()
      baseVeil.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  test('faceted break-site curved tile matches buildTerrainTileMesh positions, UVs, and flat normals, and smooth mode emits world-space UVs', () => {
    const curved = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    for (let r = 0; r < 65; r++) {
      for (let c = 0; c < 65; c++) {
        curved.heights[r * 65 + c] = Math.round(Math.sin(c * 0.25) * 140 + Math.cos(r * 0.2) * 90)
      }
    }
    const tCurved = TerrainTileNode.parse({
      id: 'terrain-tile_break_curved',
      parentId: 'site_break_curved',
      ix: 0,
      iz: 0,
      level: 0,
      step: curved.step,
      heights: encodeTerrainField(curved).heights,
    })
    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_far_curved',
      parentId: 'site_break_curved',
      kind: 'retaining',
      left: 3,
      right: 'ground',
      line: [
        [64, 4],
        [80, 4],
        [80, 28],
        [64, 28],
        [64, 4],
      ],
    })
    const site = SiteNode.parse({
      id: 'site_break_curved',
      children: [tCurved.id, brk.id],
    })
    const field = persistedTerrainFieldOf(site, {
      [site.id]: site,
      [tCurved.id]: tCurved,
      [brk.id]: brk,
    })!

    const prevMode = getTerrainBreakGround()
    try {
      setTerrainBreakGround('faceted')
      const facetedRender = buildTerrainTileRenderMeshes(tCurved, field)
      const facetedExact = buildTerrainTileMesh(tCurved, field)

      expect(facetedRender.lod0.facetedGround).toBe(true)
      expect(facetedRender.lod0.positions).toEqual(facetedExact.positions)
      expect(facetedRender.lod0.indices).toEqual(facetedExact.indices)

      let maxUvDelta = 0
      for (let i = 0; i < facetedRender.lod0.uvs.length; i++) {
        maxUvDelta = Math.max(
          maxUvDelta,
          Math.abs(facetedRender.lod0.uvs[i]! - facetedExact.uvs[i]!),
        )
      }
      expect(maxUvDelta).toBe(0)

      expect(facetedRender.lod0.normals).toEqual(facetedExact.normals)
      let maxNormalAngleDeg = 0
      for (let i = 0; i < facetedRender.lod0.normals.length; i += 3) {
        const ax = facetedRender.lod0.normals[i]!
        const ay = facetedRender.lod0.normals[i + 1]!
        const az = facetedRender.lod0.normals[i + 2]!
        const bx = facetedExact.normals[i]!
        const by = facetedExact.normals[i + 1]!
        const bz = facetedExact.normals[i + 2]!
        const cx = ay * bz - az * by
        const cy = az * bx - ax * bz
        const cz = ax * by - ay * bx
        const dot = ax * bx + ay * by + az * bz
        const angleDeg = (Math.atan2(Math.hypot(cx, cy, cz), dot) * 180) / Math.PI
        if (angleDeg > maxNormalAngleDeg) maxNormalAngleDeg = angleDeg
      }
      expect(maxNormalAngleDeg).toBeLessThan(1e-4)

      // Faceted LOD1 emits 2,112 unindexed verts / 704 tris with facetedGround, world-space UVs, and 0 rim gap.
      expect(facetedRender.lod1).not.toBeNull()
      expect(facetedRender.lod1!.facetedGround).toBe(true)
      expect(facetedRender.lod1!.simplified).toBe(true)
      expect(facetedRender.lod1!.positions.length / 3).toBe(2112)
      expect(facetedRender.lod1!.indices.length / 3).toBe(704)
      for (let v = 0; v < 2112; v++) {
        expect(facetedRender.lod1!.uvs[v * 2]).toBe(facetedRender.lod1!.positions[v * 3]!)
        expect(facetedRender.lod1!.uvs[v * 2 + 1]).toBe(facetedRender.lod1!.positions[v * 3 + 2]!)
      }

      // Live faceted sculpt update refreshes touched triangles and recomputes exact face normals.
      const raised = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
      raised.heights.set(curved.heights)
      raised.heights[32 * 65 + 32] = quantize(raised, 5)
      const tRaised = TerrainTileNode.parse({
        ...tCurved,
        heights: encodeTerrainField(raised).heights,
      })
      const raisedField = persistedTerrainFieldOf(site, {
        [site.id]: site,
        [tRaised.id]: tRaised,
        [brk.id]: brk,
      })!
      const range = updateTerrainGroundMesh(facetedRender.lod0, raisedField, {
        minX: 15.5,
        maxX: 16.5,
        minZ: 15.5,
        maxZ: 16.5,
      })
      expect(range).not.toBeNull()
      const raisedExact = buildTerrainTileMesh(tRaised, raisedField)
      expect(facetedRender.lod0.positions).toEqual(raisedExact.positions)
      expect(facetedRender.lod0.normals).toEqual(raisedExact.normals)

      // Smooth mode emits world-space UVs for LOD0 and LOD1 matching buildTerrainTileMesh.
      setTerrainBreakGround('smooth')
      const smoothRender = buildTerrainTileRenderMeshes(tCurved, field)
      const smoothExact = buildTerrainTileMesh(tCurved, field)
      expect(smoothRender.lod0.facetedGround).toBeUndefined()
      expect(smoothRender.lod0.positions.length / 3).toBe(65 * 65)
      let maxSmoothUvDelta = 0
      for (let i = 0; i < smoothRender.lod0.uvs.length; i++) {
        maxSmoothUvDelta = Math.max(
          maxSmoothUvDelta,
          Math.abs(smoothRender.lod0.uvs[i]! - smoothExact.uvs[i]!),
        )
      }
      expect(maxSmoothUvDelta).toBe(0)
      expect(smoothRender.lod1).not.toBeNull()
      for (let v = 0; v < 481; v++) {
        expect(smoothRender.lod1!.uvs[v * 2]).toBe(smoothRender.lod1!.positions[v * 3]!)
        expect(smoothRender.lod1!.uvs[v * 2 + 1]).toBe(smoothRender.lod1!.positions[v * 3 + 2]!)
      }
    } finally {
      setTerrainBreakGround(prevMode)
    }
  })

  test('daylight island water uses exact 64-gon containment so boundary tiles with 1/4 corners outside chord return false', () => {
    const f = createTerrainField({ origin: [-16, -16], cols: 65, rows: 65, spacing: 0.5 })
    f.heights.fill(quantize(f, -2))
    const lotPoly: [number, number][] = [
      [-16, -16],
      [16, -16],
      [16, 16],
      [-16, 16],
    ]
    const site = SiteNode.parse({
      id: 'site_island_64gon',
      terrain: encodeTerrainField(f),
      polygon: { type: 'polygon', points: lotPoly },
    })
    const field = persistedTerrainFieldOf(site, { [site.id]: site })!
    const fadeBounds = { cx: 0, cz: 0, radius: Math.hypot(16, 16) }
    const islandWater = { levelM: 2, extent: 'island' } as const

    // All 4 corners of [320, 352] × [5952, 5984] lie inside the radius-6000 mathematical circle,
    // yet 3 of 4 lie inside the 64-sided inscribed polygon chord built by SiteWater and (352, 5984) misses it.
    const poly64 = [
      {
        outer: Array.from({ length: 64 }, (_, i): [number, number] => {
          const a = (i / 64) * Math.PI * 2
          return [Math.cos(a) * 6000, Math.sin(a) * 6000]
        }),
        holes: [],
      },
    ]
    const edgeCorners: [number, number][] = [
      [320, 5952],
      [352, 5952],
      [320, 5984],
      [352, 5984],
    ]
    for (const [x, z] of edgeCorners) {
      expect(Math.hypot(x, z)).toBeLessThanOrEqual(6000)
    }
    expect(edgeCorners.filter((pt) => containsPoint(poly64, pt))).toHaveLength(3)
    expect(
      isFlatTileSubmergedByWater(320, 5952, 352, 5984, -2, islandWater as never, field, lotPoly, {
        daylight: true,
        fadeBounds,
      }),
    ).toBe(false)

    // Strictly inside the 64-gon chord returns true.
    expect(
      isFlatTileSubmergedByWater(0, 5900, 32, 5932, -2, islandWater as never, field, lotPoly, {
        daylight: true,
        fadeBounds,
      }),
    ).toBe(true)
  })

  test('LOD1 rim parity and normal parity hold across plain, smooth-break, and faceted-break curved tiles', () => {
    const curved = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    for (let r = 0; r < 65; r++) {
      for (let c = 0; c < 65; c++) {
        curved.heights[r * 65 + c] = Math.round(Math.sin(c * 0.25) * 140 + Math.cos(r * 0.2) * 90)
      }
    }
    const tCurved = TerrainTileNode.parse({
      id: 'terrain-tile_lod_parity',
      parentId: 'site_lod_parity',
      ix: 0,
      iz: 0,
      level: 0,
      step: curved.step,
      heights: encodeTerrainField(curved).heights,
    })
    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_lod_parity',
      parentId: 'site_lod_parity',
      kind: 'retaining',
      left: 3,
      right: 'ground',
      line: [
        [64, 4],
        [80, 4],
        [80, 28],
        [64, 28],
        [64, 4],
      ],
    })
    const sitePlain = SiteNode.parse({
      id: 'site_lod_parity',
      children: [tCurved.id],
    })
    const siteBreak = SiteNode.parse({
      id: 'site_lod_parity',
      children: [tCurved.id, brk.id],
    })
    const fieldPlain = persistedTerrainFieldOf(sitePlain, {
      [sitePlain.id]: sitePlain,
      [tCurved.id]: tCurved,
    })!
    const fieldBreak = persistedTerrainFieldOf(siteBreak, {
      [siteBreak.id]: siteBreak,
      [tCurved.id]: tCurved,
      [brk.id]: brk,
    })!

    const normalAngleDeg = (
      ax: number,
      ay: number,
      az: number,
      bx: number,
      by: number,
      bz: number,
    ) => {
      const cx = ay * bz - az * by
      const cy = az * bx - ax * bz
      const cz = ax * by - ay * bx
      const dot = ax * bx + ay * by + az * bz
      return (Math.atan2(Math.hypot(cx, cy, cz), dot) * 180) / Math.PI
    }

    const lod1EdgeIdx = (c: number, r: number) =>
      r === 0 ? c : r === 64 ? 65 + c : c === 0 ? 130 + (r - 1) : 193 + (r - 1)

    const assertSmoothRimParity = (
      lod0: ReturnType<typeof buildTerrainTileRenderMeshes>['lod0'],
      lod1: NonNullable<ReturnType<typeof buildTerrainTileRenderMeshes>['lod1']>,
    ) => {
      expect(lod0.positions.length / 3).toBe(4225)
      expect(lod1.positions.length / 3).toBe(481)
      expect(lod1.indices.length / 3).toBe(704)
      expect(lod1.simplified).toBe(true)
      expect(lod1.facetedGround).toBeUndefined()

      let maxPosDelta = 0
      let maxNormalAngleDeg = 0
      let sampleCount = 0
      const checkSample = (c: number, r: number) => {
        sampleCount++
        const i0 = (r * 65 + c) * 3
        const i1 = lod1EdgeIdx(c, r) * 3
        for (let a = 0; a < 3; a++) {
          maxPosDelta = Math.max(
            maxPosDelta,
            Math.abs(lod0.positions[i0 + a]! - lod1.positions[i1 + a]!),
          )
        }
        maxNormalAngleDeg = Math.max(
          maxNormalAngleDeg,
          normalAngleDeg(
            lod0.normals[i0]!,
            lod0.normals[i0 + 1]!,
            lod0.normals[i0 + 2]!,
            lod1.normals[i1]!,
            lod1.normals[i1 + 1]!,
            lod1.normals[i1 + 2]!,
          ),
        )
      }
      for (let c = 0; c <= 64; c++) {
        checkSample(c, 0)
        checkSample(c, 64)
      }
      for (let r = 1; r <= 63; r++) {
        checkSample(0, r)
        checkSample(64, r)
      }
      expect(sampleCount).toBe(256)
      expect(maxPosDelta).toBe(0)
      expect(maxNormalAngleDeg).toBeLessThan(1e-6)
    }

    const prevMode = getTerrainBreakGround()
    try {
      // 1. Plain curved tile: 0 m position delta & < 1e-6° normal angle across all 256 rim samples
      const plain = buildTerrainTileRenderMeshes(tCurved, fieldPlain)
      expect(plain.lod1).not.toBeNull()
      assertSmoothRimParity(plain.lod0, plain.lod1!)

      // 2. Smooth-break curved tile: 0 m position delta & < 1e-6° normal angle across all 256 rim samples
      setTerrainBreakGround('smooth')
      const smooth = buildTerrainTileRenderMeshes(tCurved, fieldBreak)
      expect(smooth.lod1).not.toBeNull()
      assertSmoothRimParity(smooth.lod0, smooth.lod1!)

      // 3. Faceted-break curved tile: 2,112 verts / 704 tris, facetedGround: true, world-space (x, z) UVs,
      // 0 rim position delta vs LOD0 across all 256 perimeter samples, and exact flat cross-product normals.
      setTerrainBreakGround('faceted')
      const faceted = buildTerrainTileRenderMeshes(tCurved, fieldBreak)
      expect(faceted.lod0.facetedGround).toBe(true)
      expect(faceted.lod0.positions.length / 3).toBe(24576)
      expect(faceted.lod1).not.toBeNull()
      const fLod1 = faceted.lod1!
      expect(fLod1.positions.length / 3).toBe(2112)
      expect(fLod1.indices.length / 3).toBe(704)
      expect(fLod1.simplified).toBe(true)
      expect(fLod1.facetedGround).toBe(true)

      for (let v = 0; v < 2112; v++) {
        expect(fLod1.indices[v]).toBe(v)
        expect(fLod1.uvs[v * 2]).toBe(fLod1.positions[v * 3]!)
        expect(fLod1.uvs[v * 2 + 1]).toBe(fLod1.positions[v * 3 + 2]!)
      }

      const lod0RimY = new Map<string, number>()
      for (let v = 0; v < faceted.lod0.positions.length / 3; v++) {
        const x = faceted.lod0.positions[v * 3]!
        const y = faceted.lod0.positions[v * 3 + 1]!
        const z = faceted.lod0.positions[v * 3 + 2]!
        if (x === 0 || x === 32 || z === 0 || z === 32) {
          const key = `${x},${z}`
          const existing = lod0RimY.get(key)
          if (existing !== undefined) expect(y).toBe(existing)
          else lod0RimY.set(key, y)
        }
      }
      expect(lod0RimY.size).toBe(256)

      const seenLod1Rim = new Set<string>()
      let maxFacetedRimDelta = 0
      for (let v = 0; v < 2112; v++) {
        const x = fLod1.positions[v * 3]!
        const y = fLod1.positions[v * 3 + 1]!
        const z = fLod1.positions[v * 3 + 2]!
        if (x === 0 || x === 32 || z === 0 || z === 32) {
          const key = `${x},${z}`
          const expectedY = lod0RimY.get(key)
          expect(expectedY).toBeDefined()
          maxFacetedRimDelta = Math.max(maxFacetedRimDelta, Math.abs(y - expectedY!))
          seenLod1Rim.add(key)
        }
      }
      expect(seenLod1Rim.size).toBe(256)
      expect(maxFacetedRimDelta).toBe(0)

      let maxFaceNormalF32ErrorDeg = 0
      let maxFaceNormalF64ErrorDeg = 0
      for (let t = 0; t < 704; t++) {
        const ia = t * 3 * 3
        const ib = (t * 3 + 1) * 3
        const ic = (t * 3 + 2) * 3
        const ax = fLod1.positions[ia]!
        const ay = fLod1.positions[ia + 1]!
        const az = fLod1.positions[ia + 2]!
        const bx = fLod1.positions[ib]!
        const by = fLod1.positions[ib + 1]!
        const bz = fLod1.positions[ib + 2]!
        const cx = fLod1.positions[ic]!
        const cy = fLod1.positions[ic + 1]!
        const cz = fLod1.positions[ic + 2]!
        const ux = bx - ax
        const uy = by - ay
        const uz = bz - az
        const vx = cx - ax
        const vy = cy - ay
        const vz = cz - az
        const nx = uy * vz - uz * vy
        const ny = uz * vx - ux * vz
        const nz = ux * vy - uy * vx
        const len = Math.hypot(nx, ny, nz)
        expect(len).toBeGreaterThan(0)
        expect(ny).toBeGreaterThan(0)
        const enx = nx / len
        const eny = ny / len
        const enz = nz / len
        const fnx = Math.fround(enx)
        const fny = Math.fround(eny)
        const fnz = Math.fround(enz)
        for (const base of [ia, ib, ic]) {
          expect(fLod1.normals[base]).toBe(fnx)
          expect(fLod1.normals[base + 1]).toBe(fny)
          expect(fLod1.normals[base + 2]).toBe(fnz)
          maxFaceNormalF32ErrorDeg = Math.max(
            maxFaceNormalF32ErrorDeg,
            normalAngleDeg(
              fLod1.normals[base]!,
              fLod1.normals[base + 1]!,
              fLod1.normals[base + 2]!,
              fnx,
              fny,
              fnz,
            ),
          )
          maxFaceNormalF64ErrorDeg = Math.max(
            maxFaceNormalF64ErrorDeg,
            normalAngleDeg(
              fLod1.normals[base]!,
              fLod1.normals[base + 1]!,
              fLod1.normals[base + 2]!,
              enx,
              eny,
              enz,
            ),
          )
        }
      }
      expect(maxFaceNormalF32ErrorDeg).toBeLessThan(1e-6)
      expect(maxFaceNormalF64ErrorDeg).toBeLessThan(1e-5)
    } finally {
      setTerrainBreakGround(prevMode)
    }
  })

  test('O(1) tile index preserves first-tile ownership and matches tileRimDependencies across interior, perimeter, and gap tiles', () => {
    const tiles: TerrainTileNode[] = []
    const baseField = createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })
    const encoded = encodeTerrainField(baseField).heights
    // 18×16 grid (288 tiles) minus a 1-tile gap at (2, 0) to test continuation dependencies
    for (let iz = 0; iz < 16; iz++) {
      for (let ix = 0; ix < 18; ix++) {
        if (ix === 2 && iz === 0) continue
        tiles.push(
          TerrainTileNode.parse({
            id: `terrain-tile_idx_${ix}_${iz}`,
            parentId: 'site_idx',
            ix,
            iz,
            level: 0,
            step: 0.01,
            heights: encoded,
          }),
        )
      }
    }
    // Duplicate coordinate at (0, 0) appended after the owner
    const duplicate = TerrainTileNode.parse({
      id: 'terrain-tile_idx_0_0_dup',
      parentId: 'site_idx',
      ix: 0,
      iz: 0,
      level: 0,
      step: 0.01,
      heights: encoded,
    })
    const withDuplicate = [...tiles, duplicate]
    const index = buildTerrainTileIndex(withDuplicate)
    expect(index.size).toBe(tiles.length)
    expect(index.get(terrainTileCoordKey(0, 0))?.id).toBe('terrain-tile_idx_0_0')
    expect(index.get(terrainTileCoordKey(17, 15))?.id).toBe('terrain-tile_idx_17_15')
    expect(index.get(terrainTileCoordKey(2, 0))).toBeUndefined()

    // WeakMap caching returns the exact same index instance for the same array ref
    const cachedA = getTerrainTileIndex(withDuplicate)
    const cachedB = getTerrainTileIndex(withDuplicate)
    expect(cachedB).toBe(cachedA)
    expect(getTerrainTileIndex(withDuplicate, index)).toBe(index)

    // Exact parity with O(T) tileRimDependencies for interior, corner, and gap-bordering tiles
    for (const probe of [
      { ix: 8, iz: 8 },
      { ix: 0, iz: 0 },
      { ix: 1, iz: 0 },
      { ix: 3, iz: 0 },
      { ix: 17, iz: 15 },
    ]) {
      const fast = indexedTileRimDependencies(probe, index, 0.5)
      const slow = tileRimDependencies(probe, tiles, 0.5)
      expect(fast.map((t) => t?.id)).toEqual(slow.map((t) => t?.id))
    }
  })

  test('TerrainTileClusterController builds incrementally within per-frame budget, prioritizes closest tiles to camera, and defers LOD1 lazily', () => {
    const { Vector3 } = require('three') as typeof import('three')
    const makeCurvedTile = (ix: number, iz: number) => {
      const f = createTerrainField({ origin: [ix * 32, iz * 32], cols: 65, rows: 65, spacing: 0.5 })
      for (let r = 0; r < 65; r++) {
        for (let c = 0; c < 65; c++) {
          f.heights[r * 65 + c] = Math.round(
            Math.sin((ix * 64 + c) * 0.15) * 120 + Math.cos((iz * 64 + r) * 0.15) * 90,
          )
        }
      }
      return TerrainTileNode.parse({
        id: `terrain-tile_budget_${ix}_${iz}`,
        parentId: 'site_budget',
        ix,
        iz,
        level: 0,
        step: f.step,
        heights: encodeTerrainField(f).heights,
      })
    }

    // 8×8 = 64 curved tiles
    const tiles: TerrainTileNode[] = []
    for (let iz = 0; iz < 8; iz++) {
      for (let ix = 0; ix < 8; ix++) {
        tiles.push(makeCurvedTile(ix, iz))
      }
    }
    const site = SiteNode.parse({
      id: 'site_budget',
      children: tiles.map((t) => t.id),
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [256, 0],
          [256, 256],
          [0, 256],
        ],
      },
    })
    const nodes: Record<string, any> = { [site.id]: site }
    for (const t of tiles) nodes[t.id] = t
    const field = persistedTerrainFieldOf(site, nodes)!
    const tileIndex = buildTerrainTileIndex(tiles)

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, site.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, site.polygon.points)

    // Deterministic synthetic clock: advances 2 ms on every `now()` check so a 4.5 ms budget
    // builds strictly 3 tiles per frame (start=0, after 1st=2, after 2nd=4, after 3rd=6 >= 4.5).
    let fakeMs = 0
    let invalidations = 0
    const controller = new TerrainTileClusterController({
      now: () => {
        const cur = fakeMs
        fakeMs += 2
        return cur
      },
      onInvalidate: () => {
        invalidations++
      },
    })

    try {
      controller.syncInputs(
        {
          siteId: site.id,
          field,
          material: baseMat,
          veil: baseVeil,
          lotMaterial: sharedSurface,
          lotVeil: sharedVeil,
          holes: [],
          cuts: [],
          polygon: site.polygon.points,
          visible: true,
          showSkirt: false,
          tiles,
          tileIndex,
          clusteredTiles: true,
          tileBuildBudgetMs: 4.5,
        },
        sharedSurface,
        sharedVeil,
        true,
        null,
      )

      // Zero synchronous tile builds during syncInputs (eliminates cold-load React commit freeze).
      expect(controller.builtCount).toBe(0)
      expect(controller.pendingCount).toBe(64)
      expect(controller.lod1BuiltCount).toBe(0)
      expect(invalidations).toBeGreaterThan(0)

      // Place camera near corner tile (7, 7) at world (240, 10, 240).
      const cam = { position: new Vector3(240, 10, 240) }
      const frame1 = controller.stepFrame(cam, 4.5)
      expect(frame1.builtLod0).toBeGreaterThan(0)
      expect(frame1.builtLod0).toBeLessThan(64)
      expect(frame1.pendingRemaining).toBe(64 - frame1.builtLod0)
      // Closest tile (7,7) is built on Frame 1; far corner (0,0) is still queued!
      expect(controller.getTileDebugState('terrain-tile_budget_7_7')?.built).toBe(true)
      expect(controller.getTileDebugState('terrain-tile_budget_0_0')?.built).toBe(false)
      // Close tile (7,7) must NOT have built LOD1 upfront.
      expect(controller.getTileDebugState('terrain-tile_budget_7_7')?.lod1Built).toBe(false)
      expect(controller.lod1BuiltCount).toBe(0)
      // Incomplete clusters stay deferred rather than re-uploading on every incremental frame.
      expect(frame1.rebuiltClusters).toBe(0)

      // Step frames until all 64 tiles finish streaming in: 4 clusters => 4 total uploads (1 per cluster).
      let frames = 1
      let coldClusterUploads = frame1.rebuiltClusters
      while (controller.pendingCount > 0 && frames < 100) {
        const step = controller.stepFrame(cam, 4.5)
        coldClusterUploads += step.rebuiltClusters
        frames++
      }
      expect(frames).toBeGreaterThan(1)
      expect(controller.pendingCount).toBe(0)
      expect(controller.builtCount).toBe(64)
      expect(coldClusterUploads).toBe(4)

      // Step a few more frames so distant clusters (>= 95 m) lazily build LOD1 atomically while close tiles stay LOD0.
      let lod1ClusterRebuilds = 0
      for (let i = 0; i < 30; i++) {
        lod1ClusterRebuilds += controller.stepFrame(cam, 4.5).rebuiltClusters
      }
      expect(controller.getTileDebugState('terrain-tile_budget_7_7')?.lod1Built).toBe(false)
      expect(controller.getTileDebugState('terrain-tile_budget_7_7')?.lod1Active).toBe(false)
      expect(controller.getTileDebugState('terrain-tile_budget_0_0')?.lod1Built).toBe(true)
      expect(controller.getTileDebugState('terrain-tile_budget_0_0')?.lod1Active).toBe(true)
      expect(controller.lod1ActiveCount).toBeGreaterThan(0)
      expect(controller.lod1ActiveCount % 16).toBe(0)
      expect(lod1ClusterRebuilds).toBe(controller.lod1ActiveCount / 16)

      // Export/capture safety: flushAndRestoreLod0 synchronously restores every tile to LOD0.
      controller.flushAndRestoreLod0()
      expect(controller.lod1ActiveCount).toBe(0)
    } finally {
      controller.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      baseMat.dispose()
      baseVeil.dispose()
    }
  })

  test('spatial clustering collapses 64 and 288 tiles into <= 16 meshes while preserving exact positions, normals, UVs, raycasting, veil, and LOD switching', async () => {
    const { Raycaster, Vector3 } = await import('three')
    const { useThree } = await import('@react-three/fiber')
    const { useViewer } = await import('@pascal-app/viewer')

    // Verify adaptive spatial cluster sizing stays <= MAX_TERRAIN_CLUSTERS (16) for 64, 256, and 288 tiles.
    const gridCoords = (w: number, h: number, ox = 0, oz = 0) => {
      const coords: Array<{ ix: number; iz: number }> = []
      for (let iz = 0; iz < h; iz++) {
        for (let ix = 0; ix < w; ix++) coords.push({ ix: ox + ix, iz: oz + iz })
      }
      return coords
    }
    for (const coords of [
      gridCoords(8, 8, 0, 0),
      gridCoords(16, 16, 0, 0),
      gridCoords(18, 16, 0, 0),
      gridCoords(18, 16, -9, -8),
      gridCoords(24, 12, -12, -6),
    ]) {
      const clusterSize = computeTerrainClusterSize(coords)
      const buckets = new Set(coords.map((c) => terrainClusterKey(c.ix, c.iz, clusterSize)))
      expect(buckets.size).toBeLessThanOrEqual(MAX_TERRAIN_CLUSTERS)
    }

    // Build an 8×8 = 64 curved tile site and mount ClusteredTerrainTiles in R3F.
    const tiles: TerrainTileNode[] = []
    for (let iz = 0; iz < 8; iz++) {
      for (let ix = 0; ix < 8; ix++) {
        const f = createTerrainField({
          origin: [ix * 32, iz * 32],
          cols: 65,
          rows: 65,
          spacing: 0.5,
        })
        for (let r = 0; r < 65; r++) {
          for (let c = 0; c < 65; c++) {
            f.heights[r * 65 + c] = Math.round(
              Math.sin((ix * 64 + c) * 0.12) * 140 + Math.cos((iz * 64 + r) * 0.12) * 100,
            )
          }
        }
        tiles.push(
          TerrainTileNode.parse({
            id: `terrain-tile_cluster_${ix}_${iz}`,
            parentId: 'site_cluster_64',
            ix,
            iz,
            level: 0,
            step: f.step,
            heights: encodeTerrainField(f).heights,
          }),
        )
      }
    }
    const site = SiteNode.parse({
      id: 'site_cluster_64',
      children: tiles.map((t) => t.id),
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [256, 0],
          [256, 256],
          [0, 256],
        ],
      },
    })
    const nodes: Record<string, any> = { [site.id]: site }
    for (const t of tiles) nodes[t.id] = t
    const field = persistedTerrainFieldOf(site, nodes)!
    const tileIndex = buildTerrainTileIndex(tiles)

    const prevRaf = globalThis.requestAnimationFrame
    const prevCaf = globalThis.cancelAnimationFrame
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    const prevViewer = useViewer.getState()
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, site.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, site.polygon.points)

    let activeCamera: any = null
    function Harness() {
      activeCamera = useThree((s) => s.camera)
      return createElement(
        'group',
        null,
        // Mount both ClusteredTerrainTiles and 64 TerrainTileRenderers (which must delegate without duplicating meshes!)
        createElement(ClusteredTerrainTiles),
        ...tiles.map((t) => createElement(TerrainTileRenderer, { key: t.id, node: t })),
      )
    }

    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        {
          value: {
            siteId: site.id,
            field,
            material: baseMat,
            veil: baseVeil,
            lotMaterial: sharedSurface,
            lotVeil: sharedVeil,
            holes: [],
            cuts: [],
            polygon: site.polygon.points,
            visible: true,
            showSkirt: false,
            tiles,
            tileIndex,
            clusteredTiles: true,
            tileBuildBudgetMs: Number.POSITIVE_INFINITY,
          },
        },
        createElement(Harness),
      ),
    )

    try {
      const meshesByRole = (role: 'solid' | 'veil') => {
        const out: Mesh[] = []
        renderer.scene.instance.traverse((obj) => {
          const m = obj as Mesh
          if (m.isMesh && m.userData?.[SITE_GROUND] === role) out.push(m)
        })
        return out
      }

      const solids = meshesByRole('solid')
      const veils = meshesByRole('veil')
      // 64 tiles (8×8) collapse into exactly 4 spatial chunks (4×4 tiles each) — <= 16 draws!
      expect(solids).toHaveLength(4)
      expect(veils).toHaveLength(4)
      for (const m of solids) {
        expect(m.material).toBe(sharedSurface)
        expect(m.receiveShadow).toBe(true)
        expect(m.castShadow).toBe(true)
        expect(m.frustumCulled).toBe(true)
        expect(m.geometry.boundingSphere).not.toBeNull()
        expect(m.geometry.attributes.position.count).toBe(16 * 65 * 65)
      }

      // Bit-for-bit parity of merged chunk positions, normals, and UVs against per-tile reference meshes.
      const chunk00 = solids.find((m) => m.name === 'terrain-cluster:0,0')!
      expect(chunk00).toBeDefined()
      const refTiles00 = tiles
        .filter((t) => t.ix < 4 && t.iz < 4)
        .sort((a, b) => a.ix - b.ix || a.iz - b.iz)
      const refMerged = mergeTerrainClusterBuffers(
        refTiles00.map(
          (t) => buildTerrainTileRenderMeshes(t, field, [], [], { includeLod1: false }).lod0,
        ),
      )!
      expect(chunk00.geometry.attributes.position.array).toEqual(refMerged.positions)
      expect(chunk00.geometry.attributes.normal.array).toEqual(refMerged.normals)
      expect(chunk00.geometry.attributes.uv.array).toEqual(refMerged.uvs)
      expect(chunk00.geometry.index!.array).toEqual(refMerged.indices)

      // Ground-veil visibility follows viewer state and never intercepts raycasts.
      expect(veils.every((v) => v.visible === false)).toBe(true)
      await act(async () => {
        useViewer.setState({ groundMode: 'auto', groundWindowVeiled: true })
      })
      expect(veils.every((v) => v.visible === true)).toBe(true)

      renderer.scene.instance.updateWorldMatrix(true, true)
      const ray = new Raycaster(new Vector3(48.25, 50, 48.25), new Vector3(0, -1, 0))
      const hits = ray.intersectObject(renderer.scene.instance, true)
      expect(hits.length).toBeGreaterThan(0)
      expect(hits.every((h) => h.object.userData?.[SITE_GROUND] === 'solid')).toBe(true)

      // Moving camera far away (> 95 m from all tiles) lazily builds LOD1 and shrinks chunk vertex counts
      // from 16 × 4,225 = 67,600 down to 16 × 481 = 7,696 while keeping exact 4-chunk draw count!
      activeCamera.position.set(128, 450, 128)
      await renderer.advanceFrames(1, 1 / 60)
      expect(meshesByRole('solid')).toHaveLength(4)
      for (const m of meshesByRole('solid')) {
        expect(m.geometry.attributes.position.count).toBe(16 * 481)
      }

      // Verify bit-for-bit LOD1 vertex parity for chunk (0,0).
      const refLod1Merged = mergeTerrainClusterBuffers(
        refTiles00.map((t) => buildTerrainTileLod1Mesh(t, field, [], [])!),
      )!
      expect(chunk00.geometry.attributes.position.array).toEqual(refLod1Merged.positions)
      expect(chunk00.geometry.attributes.normal.array).toEqual(refLod1Merged.normals)
      expect(chunk00.geometry.attributes.uv.array).toEqual(refLod1Merged.uvs)

      // Synchronous acquireLod0Lock() restores all 4 chunks to full LOD0 immediately before any frame!
      const release = await acquireLod0Lock()
      for (const m of meshesByRole('solid')) {
        expect(m.geometry.attributes.position.count).toBe(16 * 65 * 65)
      }
      release()
    } finally {
      useViewer.setState({
        groundMode: prevViewer.groundMode,
        groundWindowVeiled: prevViewer.groundWindowVeiled,
      })
      await renderer.unmount()
      sharedSurface.dispose()
      sharedVeil.dispose()
      baseMat.dispose()
      baseVeil.dispose()
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCaf
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct
    }
  })

  test('288-tile (18×16) grid collapses to <= 16 spatial cluster draw calls with zero synchronous cold-load builds', () => {
    const { Vector3 } = require('three') as typeof import('three')
    const base = createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })
    const encoded = encodeTerrainField(base).heights
    const tiles: TerrainTileNode[] = []
    for (let iz = -8; iz < 8; iz++) {
      for (let ix = -9; ix < 9; ix++) {
        tiles.push(
          TerrainTileNode.parse({
            id: `terrain-tile_288_${ix}_${iz}`,
            parentId: 'site_288',
            ix,
            iz,
            level: 0,
            step: 0.01,
            heights: encoded,
          }),
        )
      }
    }
    expect(tiles).toHaveLength(288)
    const site = SiteNode.parse({
      id: 'site_288',
      children: tiles.map((t) => t.id),
      polygon: {
        type: 'polygon',
        points: [
          [-288, -256],
          [288, -256],
          [288, 256],
          [-288, 256],
        ],
      },
    })
    const nodes: Record<string, any> = { [site.id]: site }
    for (const t of tiles) nodes[t.id] = t
    const field = persistedTerrainFieldOf(site, nodes)!
    const tileIndex = buildTerrainTileIndex(tiles)

    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, site.polygon.points)
    const sharedVeil = lotMaskedMaterial(baseVeil, site.polygon.points)
    const controller = new TerrainTileClusterController()

    try {
      const t0 = performance.now()
      controller.syncInputs(
        {
          siteId: site.id,
          field,
          material: baseMat,
          veil: baseVeil,
          lotMaterial: sharedSurface,
          lotVeil: sharedVeil,
          holes: [],
          cuts: [],
          polygon: site.polygon.points,
          visible: true,
          showSkirt: false,
          tiles,
          tileIndex,
          clusteredTiles: true,
        },
        sharedSurface,
        sharedVeil,
        true,
        null,
      )
      const syncMs = performance.now() - t0
      expect(controller.builtCount).toBe(0)
      expect(controller.pendingCount).toBe(288)
      expect(syncMs).toBeLessThan(250)

      // Flush and verify <= 16 clustered solid meshes (and <= 16 veil meshes) across all 288 tiles.
      controller.flushAll()
      expect(controller.builtCount).toBe(288)
      expect(controller.pendingCount).toBe(0)
      expect(controller.clusterCount).toBeLessThanOrEqual(MAX_TERRAIN_CLUSTERS)

      const solids: Mesh[] = []
      controller.group.traverse((obj) => {
        const m = obj as Mesh
        if (m.isMesh && m.userData?.[SITE_GROUND] === 'solid') solids.push(m)
      })
      expect(solids.length).toBeGreaterThan(0)
      expect(solids.length).toBeLessThanOrEqual(MAX_TERRAIN_CLUSTERS)
      // Step once with camera present to ensure no extra chunks spawn.
      controller.stepFrame({ position: new Vector3(0, 120, 0) })
      expect(controller.clusterCount).toBeLessThanOrEqual(MAX_TERRAIN_CLUSTERS)
    } finally {
      controller.dispose()
      sharedSurface.dispose()
      sharedVeil.dispose()
      baseMat.dispose()
      baseVeil.dispose()
    }
  })
})
