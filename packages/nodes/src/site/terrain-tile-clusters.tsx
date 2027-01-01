'use client'

import {
  isFullDetailCaptureSessionOn,
  TERRAIN_TILE_SIZE,
  type TerrainField,
  type TerrainTileNode,
  terrainBaseIdentityOf,
  terrainPreviewField,
  useDrawnTerrain,
} from '@pascal-app/core'
import { lod0Locked } from '@pascal-app/viewer'
import type { BufferAttribute, Camera, Material, Vector3 } from 'three'
import {
  computeTerrainClusterSize,
  getTerrainTileIndex,
  indexedTileRimDependencies,
  terrainClusterKey,
  terrainTileCoordKey,
} from '../terrain-tile/clusters'
import { buildTerrainTileLod1Mesh } from '../terrain-tile/lod1'
import { breakGeometryKey, identityKey } from '../terrain-tile/mesh-inputs'
import { tileCutKeys } from './terrain-cut-inputs'
import {
  groundMeshInReach,
  type TerrainGroundBounds,
  terrainFieldBounds,
  updateTerrainGroundMesh,
} from './terrain-ground'
import type { TerrainGroundPresentation } from './terrain-ground-mesh'
import {
  boundsOverlapXZ,
  computeBuffersBoundingSphere,
  computePolygonBoundsXZ,
  tileMeetsLotBounds,
} from './terrain-tile-bounds'

import {
  type ClusterTileState,
  type TerrainBudget,
  TerrainTileClusterSet,
} from './terrain-tile-cluster-set'

/** Distance (m) from tile bounding sphere surface at which curved tiles switch to LOD1. */
export const TERRAIN_TILE_LOD1_ENTER_M = 95
/** Distance (m) from tile bounding sphere surface at which LOD1 tiles return to LOD0. */
export const TERRAIN_TILE_LOD1_EXIT_M = 80
/** Default per-frame CPU budget (ms) for incremental camera-prioritized terrain tile builds. */
export const TERRAIN_TILE_BUILD_BUDGET_MS = 4.5

export type TerrainTileClusterStepStats = {
  builtLod0: number
  builtLod1: number
  pendingRemaining: number
  rebuiltClusters: number
}

/**
 * Imperative controller for terrain tiles in a site:
 * 1. Indexes tiles in O(1) (`getTerrainTileIndex` + `indexedTileRimDependencies`).
 * 2. Decouples `buildTerrainTileRenderMeshes` from synchronous React `useMemo` into a
 *    camera-prioritized per-frame budgeted build queue (`TERRAIN_TILE_BUILD_BUDGET_MS`).
 * 3. Builds LOD1 lazily only when a curved tile crosses `TERRAIN_TILE_LOD1_ENTER_M`.
 * 4. Merges tiles into at most `MAX_TERRAIN_CLUSTERS` (<= 16) spatial chunk `BufferGeometry`
 *    meshes sharing the single site terrain material + ground-veil pair.
 */
export class TerrainTileClusterController extends TerrainTileClusterSet {
  /**
   * Synchronize tile metadata, cluster assignment, and dirty queue in O(T) without running
   * any `buildTerrainTileRenderMeshes` synchronously during React render/commit.
   */
  syncInputs(
    ground: TerrainGroundPresentation,
    surfaceMaterial: Material,
    veilMaterial: Material,
    daylight: boolean,
    fadeBounds: { cx: number; cz: number; radius: number } | null,
  ): void {
    const materialsChanged =
      this.surfaceMaterial !== surfaceMaterial || this.veilMaterial !== veilMaterial
    this.ground = ground
    this.surfaceMaterial = surfaceMaterial
    this.veilMaterial = veilMaterial
    this.daylight = daylight
    this.fadeBounds = fadeBounds
    this.group.visible = ground.visible

    if (materialsChanged) {
      for (const chunk of this.clusters.values()) {
        if (chunk.solidMesh) chunk.solidMesh.material = surfaceMaterial
        if (chunk.veilMesh) chunk.veilMesh.material = veilMaterial
      }
    }

    const tileIndex = getTerrainTileIndex(ground.tiles, ground.tileIndex)
    const lotBounds = computePolygonBoundsXZ(ground.polygon)
    const drawnTiles: TerrainTileNode[] = []
    for (let i = 0; i < ground.tiles.length; i++) {
      const tile = ground.tiles[i]!
      if (tileIndex.get(terrainTileCoordKey(tile.ix, tile.iz))?.id !== tile.id) continue
      if (!tileMeetsLotBounds(tile, lotBounds)) continue
      drawnTiles.push(tile)
    }

    const nextClusterSize = computeTerrainClusterSize(drawnTiles)
    this.clusterSize = nextClusterSize

    const breaksKey = breakGeometryKey(ground.field)
    const hasBreaks = (ground.field.terrainBreaks?.length ?? 0) > 0
    const baseIdentity = terrainBaseIdentityOf(ground.field)
    const storedHeightDep = ground.field.readStoredHeightAt ? ground.field : undefined
    const cutKeyOf = tileCutKeys(ground.holes, ground.cuts, Math.max(2, ground.field.spacing))
    const seenIds = new Set<string>()
    const shadowCheckClusters = new Set<string>()
    let structuralDirty = false

    for (let i = 0; i < drawnTiles.length; i++) {
      const tile = drawnTiles[i]!
      seenIds.add(tile.id)
      const deps = indexedTileRimDependencies(tile, tileIndex, ground.field.spacing)
      const needsBase = hasBreaks || deps.some((dep) => dep === undefined)
      const inputsKey = `${identityKey([
        tile,
        ...deps,
        needsBase ? baseIdentity : undefined,
        storedHeightDep,
      ])}|${ground.field.spacing}|${ground.field.contextHeight ?? ''}|${breaksKey}|${cutKeyOf(tile)}`
      const clusterKey = terrainClusterKey(tile.ix, tile.iz, nextClusterSize)
      const existing = this.tilesById.get(tile.id)

      if (existing && existing.inputsKey === inputsKey) {
        existing.tile = tile
        if (existing.clusterKey !== clusterKey) {
          const oldChunk = this.clusters.get(existing.clusterKey)
          oldChunk?.tileIds.delete(tile.id)
          this.clearChunkLod1(existing.clusterKey)
          this.dirtyClusters.add(existing.clusterKey)
          existing.clusterKey = clusterKey
          this.getOrCreateCluster(clusterKey).tileIds.add(tile.id)
          this.clearChunkLod1(clusterKey)
          this.dirtyClusters.add(clusterKey)
          structuralDirty = true
        }
        if (existing.lod0) {
          const nextSkipShadow = this.computeSkipShadow(existing.lod0)
          if (nextSkipShadow !== existing.skipShadow) {
            existing.skipShadow = nextSkipShadow
            shadowCheckClusters.add(existing.clusterKey)
          }
        }
      } else {
        if (existing && existing.clusterKey !== clusterKey) {
          this.clusters.get(existing.clusterKey)?.tileIds.delete(tile.id)
          this.clearChunkLod1(existing.clusterKey)
          this.dirtyClusters.add(existing.clusterKey)
          structuralDirty = true
        }
        const entry: ClusterTileState = {
          id: tile.id,
          tile,
          inputsKey,
          clusterKey,
          centerX: (tile.ix + 0.5) * TERRAIN_TILE_SIZE,
          centerZ: (tile.iz + 0.5) * TERRAIN_TILE_SIZE,
          forceDense: false,
          lod0: existing?.lod0 ?? null,
          lod1: null,
          lod1Eligible: false,
          lod1Active: false,
          skipShadow: existing?.skipShadow ?? false,
          boundingSphere: existing?.boundingSphere ?? null,
          tileBox: existing?.tileBox ?? null,
          clusterVertexOffset: 0,
        }
        this.tilesById.set(tile.id, entry)
        this.getOrCreateCluster(clusterKey).tileIds.add(tile.id)
        this.clearChunkLod1(clusterKey)
        this.pendingBuildSet.add(tile.id)
      }
    }

    for (const [id, entry] of this.tilesById) {
      if (seenIds.has(id)) continue
      this.tilesById.delete(id)
      this.pendingBuildSet.delete(id)
      this.clusters.get(entry.clusterKey)?.tileIds.delete(id)
      this.clearChunkLod1(entry.clusterKey)
      this.dirtyClusters.add(entry.clusterKey)
      structuralDirty = true
    }

    for (const key of shadowCheckClusters) {
      this.updateChunkCastShadow(key)
    }

    if (structuralDirty && this.dirtyClusters.size > 0) {
      this.rebuildDirtyClusters()
    }

    if (this.pendingBuildSet.size > 0) {
      this.onInvalidate?.()
    }
  }

  /**
   * Advance incremental budgeted tile builds (closest to `camera` first), evaluate lazy LOD1
   * distance transitions, and rebuild only dirty spatial chunk meshes.
   */
  stepFrame(
    camera: Camera | { position: Vector3; isOrthographicCamera?: boolean },
    budgetMs?: number,
    budget?: TerrainBudget,
  ): TerrainTileClusterStepStats {
    const ground = this.ground
    if (!ground || !this.surfaceMaterial || !this.veilMaterial) {
      return {
        builtLod0: 0,
        builtLod1: 0,
        pendingRemaining: this.pendingBuildSet.size,
        rebuiltClusters: 0,
      }
    }
    if (!ground.visible) {
      this.group.visible = false
      return {
        builtLod0: 0,
        builtLod1: 0,
        pendingRemaining: this.pendingBuildSet.size,
        rebuiltClusters: 0,
      }
    }
    this.group.visible = true

    const effectiveBudget = budgetMs ?? ground.tileBuildBudgetMs ?? TERRAIN_TILE_BUILD_BUDGET_MS
    const startMs = this.now()
    let builtLod0 = 0
    let builtLod1 = 0
    let deferredLod1 = false

    // 1. Cluster-grouped camera-prioritized budgeted LOD0 build queue (LOD1 is NOT built upfront).
    if (this.pendingBuildSet.size > 0) {
      const camX = camera.position.x
      const camZ = camera.position.z
      const clusterMinDistSq = new Map<string, number>()
      const pending: ClusterTileState[] = []
      for (const id of this.pendingBuildSet) {
        const entry = this.tilesById.get(id)
        if (!entry) continue
        pending.push(entry)
        const dSq =
          (entry.centerX - camX) * (entry.centerX - camX) +
          (entry.centerZ - camZ) * (entry.centerZ - camZ)
        const prev = clusterMinDistSq.get(entry.clusterKey)
        if (prev === undefined || dSq < prev) {
          clusterMinDistSq.set(entry.clusterKey, dSq)
        }
      }
      pending.sort((a, b) => {
        const cDiff = clusterMinDistSq.get(a.clusterKey)! - clusterMinDistSq.get(b.clusterKey)!
        if (cDiff !== 0) return cDiff
        if (a.clusterKey !== b.clusterKey) return a.clusterKey < b.clusterKey ? -1 : 1
        const da = (a.centerX - camX) * (a.centerX - camX) + (a.centerZ - camZ) * (a.centerZ - camZ)
        const db = (b.centerX - camX) * (b.centerX - camX) + (b.centerZ - camZ) * (b.centerZ - camZ)
        return da - db || a.tile.ix - b.tile.ix || a.tile.iz - b.tile.iz
      })

      for (let i = 0; i < pending.length; i++) {
        if (
          budget
            ? !budget.tryStart('terrain')
            : builtLod0 > 0 && this.now() - startMs >= effectiveBudget
        )
          break
        const entry = pending[i]!
        this.buildTileLod0(entry)
        this.pendingBuildSet.delete(entry.id)
        this.dirtyClusters.add(entry.clusterKey)
        builtLod0++
      }
    }

    // 2. Per-cluster atomic LOD0/LOD1 hysteresis with lazy on-demand LOD1 construction.
    const locked =
      Boolean((camera as { isOrthographicCamera?: boolean }).isOrthographicCamera) ||
      this.captureBefore ||
      isFullDetailCaptureSessionOn() ||
      lod0Locked() ||
      Boolean(useDrawnTerrain.getState().fieldOf(ground.siteId))

    for (const chunk of this.clusters.values()) {
      if (!chunk.geometry?.boundingSphere || this.clusterHasPendingTiles(chunk)) continue
      const eligibleEntries: ClusterTileState[] = []
      const chunkEntries: ClusterTileState[] = []
      for (const id of chunk.tileIds) {
        const entry = this.tilesById.get(id)
        if (!entry) continue
        chunkEntries.push(entry)
        if (entry.lod0 && entry.lod1Eligible) eligibleEntries.push(entry)
      }
      if (eligibleEntries.length === 0) continue

      const sphere = chunk.geometry.boundingSphere
      const dist = Math.max(0, camera.position.distanceTo(sphere.center) - sphere.radius)
      const wantLod1 = locked
        ? false
        : chunk.lod1Active
          ? dist >= TERRAIN_TILE_LOD1_EXIT_M
          : dist >= TERRAIN_TILE_LOD1_ENTER_M

      if (wantLod1 === chunk.lod1Active) continue

      if (wantLod1) {
        let allReady = true
        for (let i = 0; i < eligibleEntries.length; i++) {
          const entry = eligibleEntries[i]!
          if (entry.lod1) continue
          if (
            budget
              ? !budget.tryStart('terrain')
              : (builtLod0 > 0 || builtLod1 > 0) && this.now() - startMs >= effectiveBudget
          ) {
            deferredLod1 = true
            allReady = false
            break
          }
          entry.lod1 = buildTerrainTileLod1Mesh(
            entry.tile,
            ground.field,
            ground.holes,
            ground.cuts,
            { forceDense: entry.forceDense, skipEligibilityCheck: true },
          )
          builtLod1++
        }
        if (allReady) {
          for (let i = 0; i < eligibleEntries.length; i++) {
            const entry = eligibleEntries[i]!
            if (entry.lod1) entry.lod1Active = true
          }
          chunk.lod1Active = true
          this.dirtyClusters.add(chunk.key)
        }
      } else {
        for (let i = 0; i < chunkEntries.length; i++) {
          chunkEntries[i]!.lod1Active = false
        }
        chunk.lod1Active = false
        this.dirtyClusters.add(chunk.key)
      }
    }

    // 3. Rebuild only dirty spatial chunk BufferGeometries that have finished all pending tiles.
    const rebuiltClusters = this.rebuildDirtyClusters(true, budget)
    if (
      this.pendingBuildSet.size > 0 ||
      deferredLod1 ||
      this.dirtyClusters.size ||
      rebuiltClusters > 0
    ) {
      this.onInvalidate?.()
    }
    return {
      builtLod0,
      builtLod1,
      pendingRemaining: this.pendingBuildSet.size,
      rebuiltClusters,
    }
  }

  /** Synchronously build every queued tile (LOD0 only) and update all dirty clusters. */
  flushAll(): void {
    if (!this.ground || !this.surfaceMaterial || !this.veilMaterial) return
    for (const id of [...this.pendingBuildSet]) {
      const entry = this.tilesById.get(id)
      if (!entry) {
        this.pendingBuildSet.delete(id)
        continue
      }
      this.buildTileLod0(entry)
      this.pendingBuildSet.delete(id)
      this.dirtyClusters.add(entry.clusterKey)
    }
    this.rebuildDirtyClusters()
  }

  /** Synchronously flush pending builds and restore every tile to LOD0 (for export/capture safety). */
  flushAndRestoreLod0(): void {
    this.flushAll()
    for (const chunk of this.clusters.values()) {
      let changed = chunk.lod1Active
      chunk.lod1Active = false
      for (const id of chunk.tileIds) {
        const entry = this.tilesById.get(id)
        if (entry?.lod1Active) {
          entry.lod1Active = false
          changed = true
        }
      }
      if (changed) {
        this.dirtyClusters.add(chunk.key)
      }
    }
    this.rebuildDirtyClusters()
  }

  /** Imperatively apply live terrain sculpt dabs, flat-tile promotion/demotion, and partial GPU uploads. */
  applyLiveTerrainUpdate(
    field: TerrainField | null,
    edit: TerrainField | null,
    patch: { col0: number; row0: number; cols: number; rows: number } | null | undefined,
  ): void {
    const ground = this.ground
    if (!ground) return
    // A dab rewrites the dense tiles in place, those of the resting geometry included.
    this.restingLod0.clear()
    const halo = ground.field.spacing
    const reach = ground.field.spacing * 5
    const pBounds: TerrainGroundBounds | null =
      field && patch
        ? {
            minX: field.origin[0] + patch.col0 * field.spacing - halo,
            minZ: field.origin[1] + patch.row0 * field.spacing - halo,
            maxX: field.origin[0] + (patch.col0 + patch.cols - 1) * field.spacing + halo,
            maxZ: field.origin[1] + (patch.row0 + patch.rows - 1) * field.spacing + halo,
          }
        : null

    const uploadTileRange = (
      entry: ClusterTileState,
      range: { start: number; count: number },
    ): void => {
      const chunk = this.clusters.get(entry.clusterKey)
      const geometry = chunk?.geometry
      if (!geometry || !entry.lod0) return
      const offsetFloats = entry.clusterVertexOffset * 3
      const posAttr = geometry.getAttribute('position') as BufferAttribute | undefined
      const normAttr = geometry.getAttribute('normal') as BufferAttribute | undefined
      if (!posAttr || !normAttr) return

      const dstPos = posAttr.array as Float32Array
      const dstNorm = normAttr.array as Float32Array
      if (dstPos !== entry.lod0.positions) {
        dstPos.set(
          entry.lod0.positions.subarray(range.start, range.start + range.count),
          offsetFloats + range.start,
        )
        dstNorm.set(
          entry.lod0.normals.subarray(range.start, range.start + range.count),
          offsetFloats + range.start,
        )
      }
      for (const attribute of [posAttr, normAttr]) {
        let start = offsetFloats + range.start
        let end = start + range.count
        for (const pending of attribute.updateRanges) {
          start = Math.min(start, pending.start)
          end = Math.max(end, pending.start + pending.count)
        }
        attribute.clearUpdateRanges()
        attribute.addUpdateRange(start, end - start)
        attribute.needsUpdate = true
      }
      geometry.computeBoundingSphere()
    }

    let touchedAny = false
    for (const entry of this.tilesById.values()) {
      if (!field && edit) {
        if (entry.forceDense) {
          entry.forceDense = false
          this.buildTileLod0(entry)
          this.clearChunkLod1(entry.clusterKey)
          this.dirtyClusters.add(entry.clusterKey)
          touchedAny = true
          continue
        }
        if (entry.lod0 && !entry.lod0.simplified) {
          const bounds = terrainFieldBounds(edit, halo)
          const bounded =
            !entry.lod0.terrainBreakSides || entry.lod0.terrainBreakGround === 'smooth'
          if (!bounded || groundMeshInReach(entry.boundingSphere, bounds, reach)) {
            const range = updateTerrainGroundMesh(entry.lod0, ground.field, bounds)
            if (range) {
              entry.boundingSphere = computeBuffersBoundingSphere(entry.lod0.positions)
              if (this.clusters.get(entry.clusterKey)?.lod1Active || entry.lod1Active) {
                this.clearChunkLod1(entry.clusterKey)
                this.dirtyClusters.add(entry.clusterKey)
              } else if (!this.dirtyClusters.has(entry.clusterKey)) {
                uploadTileRange(entry, range)
              }
              touchedAny = true
            }
          }
        }
        continue
      }

      if (!field) continue

      if (!entry.lod0) {
        if (pBounds) {
          const box: TerrainGroundBounds = {
            minX: entry.tile.ix * TERRAIN_TILE_SIZE,
            maxX: (entry.tile.ix + 1) * TERRAIN_TILE_SIZE,
            minZ: entry.tile.iz * TERRAIN_TILE_SIZE,
            maxZ: (entry.tile.iz + 1) * TERRAIN_TILE_SIZE,
          }
          if (boundsOverlapXZ(box, pBounds)) {
            entry.forceDense = true
            const builtLod0 = this.buildTileLod0(entry)
            this.pendingBuildSet.delete(entry.id)
            if (builtLod0) {
              updateTerrainGroundMesh(
                builtLod0,
                terrainPreviewField(field, ground.field),
                terrainFieldBounds(field, halo),
              )
              entry.boundingSphere = computeBuffersBoundingSphere(builtLod0.positions)
            }
            this.clearChunkLod1(entry.clusterKey)
            this.dirtyClusters.add(entry.clusterKey)
            touchedAny = true
          }
        }
        continue
      }

      if (entry.lod0.simplified) {
        if (pBounds && boundsOverlapXZ(entry.tileBox, pBounds)) {
          entry.forceDense = true
          const builtLod0 = this.buildTileLod0(entry)
          if (builtLod0) {
            updateTerrainGroundMesh(
              builtLod0,
              terrainPreviewField(field, ground.field),
              terrainFieldBounds(field, halo),
            )
            entry.boundingSphere = computeBuffersBoundingSphere(builtLod0.positions)
          }
          this.clearChunkLod1(entry.clusterKey)
          this.dirtyClusters.add(entry.clusterKey)
          touchedAny = true
        }
        continue
      }

      const bounds = pBounds ?? (edit ? terrainFieldBounds(edit, halo) : undefined)
      const bounded = !entry.lod0.terrainBreakSides || entry.lod0.terrainBreakGround === 'smooth'
      if (bounded && bounds && !groundMeshInReach(entry.boundingSphere, bounds, reach)) continue

      if (this.clusters.get(entry.clusterKey)?.lod1Active || entry.lod1Active) {
        this.clearChunkLod1(entry.clusterKey)
        this.dirtyClusters.add(entry.clusterKey)
      }
      const range = updateTerrainGroundMesh(
        entry.lod0,
        terrainPreviewField(field, ground.field),
        bounds,
      )
      if (range) {
        entry.boundingSphere = computeBuffersBoundingSphere(entry.lod0.positions)
        if (!this.dirtyClusters.has(entry.clusterKey)) {
          uploadTileRange(entry, range)
        }
        touchedAny = true
      }
    }

    if (this.dirtyClusters.size > 0) {
      this.rebuildDirtyClusters()
    }
    if (touchedAny) {
      this.onInvalidate?.()
    }
  }
}
