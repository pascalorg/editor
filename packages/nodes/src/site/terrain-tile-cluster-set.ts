import type { TerrainTileNode } from '@pascal-app/core'
import { SITE_GROUND } from '@pascal-app/viewer'
import { BufferAttribute, BufferGeometry, Group, type Material, Mesh, type Sphere } from 'three'
import { DEFAULT_TERRAIN_CLUSTER_SIZE, mergeTerrainClusterBuffers } from '../terrain-tile/clusters'
import { shouldFlatTileSkipShadowCast } from '../terrain-tile/flat-tile'
import { buildTerrainTileRenderMeshes } from '../terrain-tile/geometry'
import { noopRaycast } from './ground-veil'
import type { TerrainMeshBuffers } from './terrain-geometry'
import type { TerrainGroundBounds } from './terrain-ground'
import type { TerrainGroundPresentation } from './terrain-ground-mesh'
import { RestingGeometry } from './terrain-resting-geometry'
import { computeBuffersBoundingSphere, computeTileBoundsXZ } from './terrain-tile-bounds'

export function terrainBufferGeometry(buffers: TerrainMeshBuffers): BufferGeometry {
  const geometry = new BufferGeometry()
  // DynamicDrawUsage uploads on every WebGPU render, even without a new version (`terrain-mesh.ts`).
  // Live sculpt patches call `addUpdateRange` + `needsUpdate`; static terrain stays GPU-resident.
  geometry.setAttribute('position', new BufferAttribute(buffers.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(buffers.normals, 3))
  geometry.setAttribute('uv', new BufferAttribute(buffers.uvs, 2))
  geometry.setIndex(new BufferAttribute(buffers.indices, 1))
  geometry.computeBoundingSphere()
  return geometry
}

export type TerrainBudget = {
  tryStart(owner: string, predictedCost?: number, bytes?: number): boolean
}

export type ClusterTileState = {
  id: string
  tile: TerrainTileNode
  inputsKey: string
  clusterKey: string
  centerX: number
  centerZ: number
  forceDense: boolean
  lod0: TerrainMeshBuffers | null
  lod1: TerrainMeshBuffers | null
  lod1Eligible: boolean
  lod1Active: boolean
  skipShadow: boolean
  boundingSphere: Sphere | null
  tileBox: TerrainGroundBounds | null
  clusterVertexOffset: number
}

export type ClusterChunkState = {
  key: string
  tileIds: Set<string>
  geometry: BufferGeometry | null
  solidMesh: Mesh | null
  veilMesh: Mesh | null
  lod1Active: boolean
  /** Whether `geometry` is the dense tier of the tiles as they are now. */
  currentLod0: boolean
}

/**
 * The tiles of a site as drawn: merged into a few spatial chunks, each one mesh and its veil. What is
 * built when, and at which tier, is `TerrainTileClusterController`’s to say.
 */
export class TerrainTileClusterSet {
  readonly group = new Group()
  protected readonly tilesById = new Map<string, ClusterTileState>()
  protected readonly pendingBuildSet = new Set<string>()
  protected readonly dirtyClusters = new Set<string>()
  protected readonly clusters = new Map<string, ClusterChunkState>()
  protected readonly restingLod0 = new RestingGeometry()

  protected ground: TerrainGroundPresentation | null = null
  protected surfaceMaterial: Material | null = null
  protected veilMaterial: Material | null = null
  protected daylight = true
  protected fadeBounds: { cx: number; cz: number; radius: number } | null = null
  protected veiled = false
  protected captureBefore = false
  protected clusterSize = DEFAULT_TERRAIN_CLUSTER_SIZE

  protected readonly now: () => number
  protected readonly onInvalidate?: () => void

  constructor(options?: { now?: () => number; onInvalidate?: () => void }) {
    this.now = options?.now ?? (() => performance.now())
    this.onInvalidate = options?.onInvalidate
    this.group.name = 'terrain-tile-clusters'
  }

  get clusterCount(): number {
    return this.clusters.size
  }

  get activeClusterSize(): number {
    return this.clusterSize
  }

  get pendingCount(): number {
    return this.pendingBuildSet.size
  }

  get tileCount(): number {
    return this.tilesById.size
  }

  get builtCount(): number {
    let count = 0
    for (const entry of this.tilesById.values()) {
      if (entry.lod0) count++
    }
    return count
  }

  get lod1BuiltCount(): number {
    let count = 0
    for (const entry of this.tilesById.values()) {
      if (entry.lod1) count++
    }
    return count
  }

  get lod1ActiveCount(): number {
    let count = 0
    for (const entry of this.tilesById.values()) {
      if (entry.lod1Active) count++
    }
    return count
  }

  getTileDebugState(tileId: string): {
    clusterKey: string
    built: boolean
    lod1Built: boolean
    lod1Active: boolean
    lod1Eligible: boolean
    skipShadow: boolean
  } | null {
    const entry = this.tilesById.get(tileId)
    if (!entry) return null
    return {
      clusterKey: entry.clusterKey,
      built: entry.lod0 !== null,
      lod1Built: entry.lod1 !== null,
      lod1Active: entry.lod1Active,
      lod1Eligible: entry.lod1Eligible,
      skipShadow: entry.skipShadow,
    }
  }

  setVeiled(veiled: boolean): void {
    if (this.veiled === veiled) return
    this.veiled = veiled
    for (const chunk of this.clusters.values()) {
      if (chunk.veilMesh) chunk.veilMesh.visible = veiled
    }
  }

  setCaptureBefore(active: boolean): void {
    this.captureBefore = active
  }

  protected computeSkipShadow(buffers: TerrainMeshBuffers): boolean {
    const ground = this.ground
    if (!ground) return false
    return (
      Boolean(buffers.noShadowCast) ||
      shouldFlatTileSkipShadowCast(buffers, {
        minTerrainY: ground.minTerrainY,
        water: ground.water,
        field: ground.field,
        polygon: ground.polygon,
        daylight: this.daylight,
        fadeBounds: this.fadeBounds,
      })
    )
  }

  protected getOrCreateCluster(key: string): ClusterChunkState {
    let chunk = this.clusters.get(key)
    if (!chunk) {
      chunk = {
        key,
        tileIds: new Set<string>(),
        geometry: null,
        solidMesh: null,
        veilMesh: null,
        lod1Active: false,
        currentLod0: false,
      }
      this.clusters.set(key, chunk)
    }
    return chunk
  }

  protected clusterHasPendingTiles(chunk: ClusterChunkState): boolean {
    for (const id of chunk.tileIds) {
      if (this.pendingBuildSet.has(id)) return true
    }
    return false
  }

  /** Called before any change to the tiles of a cluster. */
  protected clearChunkLod1(clusterKey: string): void {
    this.restingLod0.drop(clusterKey)
    const chunk = this.clusters.get(clusterKey)
    if (!chunk) return
    chunk.lod1Active = false
    chunk.currentLod0 = false
    for (const id of chunk.tileIds) {
      const entry = this.tilesById.get(id)
      if (entry) entry.lod1Active = false
    }
  }

  protected updateChunkCastShadow(clusterKey: string): void {
    const chunk = this.clusters.get(clusterKey)
    if (!chunk?.solidMesh) return
    let castShadow = false
    for (const id of chunk.tileIds) {
      const entry = this.tilesById.get(id)
      if (entry?.lod0 && !entry.skipShadow) {
        castShadow = true
        break
      }
    }
    chunk.solidMesh.castShadow = castShadow
  }

  protected buildTileLod0(entry: ClusterTileState): TerrainMeshBuffers | null {
    const ground = this.ground
    if (!ground) return null
    const built = buildTerrainTileRenderMeshes(
      entry.tile,
      ground.field,
      ground.holes,
      ground.cuts,
      {
        forceDense: entry.forceDense,
        includeLod1: false,
      },
    )
    entry.lod0 = built.lod0
    entry.lod1 = null
    entry.lod1Eligible = Boolean(built.lod1Eligible)
    entry.lod1Active = false
    entry.skipShadow = this.computeSkipShadow(built.lod0)
    entry.boundingSphere = computeBuffersBoundingSphere(built.lod0.positions)
    entry.tileBox = built.lod0.simplified ? computeTileBoundsXZ(built.lod0.positions) : null
    return built.lod0
  }

  protected rebuildDirtyClusters(deferIncomplete = false, budget?: TerrainBudget): number {
    if (this.dirtyClusters.size === 0 || !this.surfaceMaterial || !this.veilMaterial) return 0
    let rebuilt = 0
    for (const key of [...this.dirtyClusters]) {
      const chunk = this.clusters.get(key)
      if (!chunk) {
        this.dirtyClusters.delete(key)
        continue
      }
      if (deferIncomplete && this.clusterHasPendingTiles(chunk)) continue
      const builtEntries: ClusterTileState[] = []
      for (const id of chunk.tileIds) {
        const entry = this.tilesById.get(id)
        if (entry?.lod0) builtEntries.push(entry)
      }
      if (builtEntries.length === 0) {
        if (chunk.solidMesh) this.group.remove(chunk.solidMesh)
        if (chunk.veilMesh) this.group.remove(chunk.veilMesh)
        chunk.geometry?.dispose()
        chunk.geometry = null
        chunk.solidMesh = null
        chunk.veilMesh = null
        if (chunk.tileIds.size === 0) {
          this.clusters.delete(key)
        }
        this.dirtyClusters.delete(key)
        rebuilt++
        continue
      }

      const rested = chunk.lod1Active ? undefined : this.restingLod0.take(key)
      if (budget && !rested) {
        let bytes = 0
        for (const entry of builtEntries) {
          const buffers = entry.lod1Active && entry.lod1 ? entry.lod1 : entry.lod0!
          bytes +=
            buffers.positions.byteLength +
            buffers.normals.byteLength +
            buffers.uvs.byteLength +
            buffers.indices.byteLength
        }
        if (!budget.tryStart('terrain-upload', 0, bytes)) break
      }
      builtEntries.sort((a, b) => a.tile.ix - b.tile.ix || a.tile.iz - b.tile.iz)
      const activeBuffers: TerrainMeshBuffers[] = []
      let vOffset = 0
      let castShadow = false
      for (let i = 0; i < builtEntries.length; i++) {
        const entry = builtEntries[i]!
        const buffers = entry.lod1Active && entry.lod1 ? entry.lod1 : entry.lod0!
        entry.clusterVertexOffset = vOffset
        vOffset += buffers.positions.length / 3
        activeBuffers.push(buffers)
        if (!entry.skipShadow) castShadow = true
      }

      const merged = rested ? null : mergeTerrainClusterBuffers(activeBuffers)
      const nextGeometry = rested ?? (merged && terrainBufferGeometry(merged))
      if (!nextGeometry) {
        this.dirtyClusters.delete(key)
        continue
      }
      const prevGeometry = chunk.geometry
      const prevRests =
        prevGeometry &&
        chunk.lod1Active &&
        chunk.currentLod0 &&
        this.restingLod0.keep(key, prevGeometry)

      if (!chunk.solidMesh || !chunk.veilMesh) {
        const solidMesh = new Mesh(nextGeometry, this.surfaceMaterial)
        solidMesh.name = `terrain-cluster:${key}`
        solidMesh.castShadow = castShadow
        solidMesh.receiveShadow = true
        solidMesh.frustumCulled = true
        solidMesh.userData = { [SITE_GROUND]: 'solid' }

        const veilMesh = new Mesh(nextGeometry, this.veilMaterial)
        veilMesh.name = `terrain-cluster-veil:${key}`
        veilMesh.raycast = noopRaycast
        veilMesh.visible = this.veiled
        veilMesh.frustumCulled = true
        veilMesh.userData = { [SITE_GROUND]: 'veil', pascalExport: 'strip' }

        chunk.solidMesh = solidMesh
        chunk.veilMesh = veilMesh
        this.group.add(solidMesh, veilMesh)
      } else {
        chunk.solidMesh.geometry = nextGeometry
        chunk.solidMesh.castShadow = castShadow
        chunk.solidMesh.material = this.surfaceMaterial
        chunk.veilMesh.geometry = nextGeometry
        chunk.veilMesh.material = this.veilMaterial
        chunk.veilMesh.visible = this.veiled
      }

      chunk.geometry = nextGeometry
      chunk.currentLod0 = !chunk.lod1Active
      if (!prevRests) prevGeometry?.dispose()
      this.dirtyClusters.delete(key)
      rebuilt++
    }
    return rebuilt
  }

  dispose(): void {
    for (const chunk of this.clusters.values()) {
      if (chunk.solidMesh) this.group.remove(chunk.solidMesh)
      if (chunk.veilMesh) this.group.remove(chunk.veilMesh)
      chunk.geometry?.dispose()
      chunk.geometry = null
      chunk.solidMesh = null
      chunk.veilMesh = null
    }
    this.restingLod0.clear()
    this.clusters.clear()
    this.tilesById.clear()
    this.pendingBuildSet.clear()
    this.dirtyClusters.clear()
    this.ground = null
    this.surfaceMaterial = null
    this.veilMaterial = null
  }
}
