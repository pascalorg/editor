'use client'

import {
  type AnyNodeId,
  emitter,
  isFullDetailCaptureSessionOn,
  type Ring,
  type SiteNode,
  type SiteWater as SiteWaterConfig,
  TERRAIN_TILE_SIZE,
  type TerrainField,
  type TerrainTileNode,
  terrainBaseIdentityOf,
  terrainPreviewField,
  useDrawnTerrain,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import {
  getActiveDaylightAtmosphere,
  lod0Locked,
  registerVisualOwner,
  SITE_GROUND,
  subscribeActiveDaylightAtmosphere,
  useViewer,
  useViewerEngine,
} from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import {
  BufferAttribute,
  BufferGeometry,
  type Camera,
  Group,
  type Material,
  Mesh,
  type Sphere,
  type Vector3,
} from 'three'
import { useShallow } from 'zustand/react/shallow'
import {
  buildTerrainTileLod1Mesh,
  buildTerrainTileRenderMeshes,
  computeTerrainClusterSize,
  DEFAULT_TERRAIN_CLUSTER_SIZE,
  getTerrainTileIndex,
  indexedTileRimDependencies,
  mergeTerrainClusterBuffers,
  shouldFlatTileSkipShadowCast,
  terrainClusterKey,
  terrainTileCoordKey,
} from '../terrain-tile/geometry'
import { breakGeometryKey, identityKey } from '../terrain-tile/mesh-inputs'
import { GroundVeil, noopRaycast } from './ground-veil'
import { lotMaskedMaterial } from './lot-mask'
import type { GroundCutFaceSpec } from './ramp-cut-faces'
import { tileCutKeys } from './terrain-cut-inputs'
import type { TerrainMeshBuffers } from './terrain-geometry'
import {
  groundMeshInReach,
  type TerrainGroundBounds,
  terrainFieldBounds,
  updateTerrainGroundMesh,
} from './terrain-ground'
import { RestingGeometry } from './terrain-resting-geometry'
import { setTerrainFocus } from './terrain-slope-material'
import { resolveTerrainFocus, resolveWaterShore } from './terrain-surround'
import {
  boundsOverlapXZ,
  computeBuffersBoundingSphere,
  computePolygonBoundsXZ,
  computeTileBoundsXZ,
  tileMeetsLotBounds,
} from './terrain-tile-bounds'

/** Distance (m) from tile bounding sphere surface at which curved tiles switch to LOD1. */
export const TERRAIN_TILE_LOD1_ENTER_M = 95
/** Distance (m) from tile bounding sphere surface at which LOD1 tiles return to LOD0. */
export const TERRAIN_TILE_LOD1_EXIT_M = 80
/** Default per-frame CPU budget (ms) for incremental camera-prioritized terrain tile builds. */
export const TERRAIN_TILE_BUILD_BUDGET_MS = 4.5

export type TerrainGroundPresentation = {
  siteId: string
  field: TerrainField
  material: Material
  veil: Material
  /** Shared lot-masked surface and veil materials built once by `SiteRenderer` for all terrain tiles. */
  lotMaterial?: Material
  lotVeil?: Material
  holes: Ring[]
  /** The graded ramps' footprints on the ground, with what stands at their edge. */
  cuts: readonly GroundCutFaceSpec[]
  polygon: ReadonlyArray<readonly [number, number]>
  visible: boolean
  showSkirt: boolean
  tiles: readonly TerrainTileNode[]
  /** O(1) spatial index mapping `"ix,iz"` to the owning tile node (built once per tiles array). */
  tileIndex?: ReadonlyMap<string, TerrainTileNode>
  /** When true, `ClusteredTerrainTiles` owns budgeted builds, lazy LOD1, and clustered chunk meshes. */
  clusteredTiles?: boolean
  /** Optional per-frame CPU build budget (ms) for `ClusteredTerrainTiles` (defaults to `TERRAIN_TILE_BUILD_BUDGET_MS`). */
  tileBuildBudgetMs?: number
  /** Global minimum terrain elevation (m) across the site, used to skip futile shadow casters. */
  minTerrainY?: number
  /** Site water configuration, used to skip futile shadow casters on submerged flat seabed tiles. */
  water?: SiteWaterConfig
}

export const TerrainGroundContext = createContext<TerrainGroundPresentation | null>(null)
export const useTerrainGround = () => useContext(TerrainGroundContext)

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

const isDaylightActive = () => getActiveDaylightAtmosphere() !== null

function useLiveGroundGeometry(
  ground: TerrainGroundPresentation | null,
  buffers: TerrainMeshBuffers,
  geometry: BufferGeometry,
  onLiveTouch?: () => void,
  onLiveEnd?: () => void,
) {
  const onLiveTouchRef = useRef(onLiveTouch)
  onLiveTouchRef.current = onLiveTouch
  const onLiveEndRef = useRef(onLiveEnd)
  onLiveEndRef.current = onLiveEnd
  const tileBox = useMemo(
    () => (buffers.simplified ? computeTileBoundsXZ(buffers.positions) : null),
    [buffers],
  )

  useEffect(() => {
    if (!ground) return
    // A faceted break ground is read whole whatever the rectangle (`updateTerrainGroundMesh`).
    const bounded = !buffers.terrainBreakSides || buffers.terrainBreakGround === 'smooth'
    // Past the plain ground's one spacing, a height beside a break reads a few cells farther.
    const reach = ground.field.spacing * 5
    const halo = ground.field.spacing

    const patchBounds = (
      field: TerrainField,
      patch: { col0: number; row0: number; cols: number; rows: number },
    ): TerrainGroundBounds => ({
      minX: field.origin[0] + patch.col0 * field.spacing - halo,
      minZ: field.origin[1] + patch.row0 * field.spacing - halo,
      maxX: field.origin[0] + (patch.col0 + patch.cols - 1) * field.spacing + halo,
      maxZ: field.origin[1] + (patch.row0 + patch.rows - 1) * field.spacing + halo,
    })

    const applyDenseRefresh = (field: TerrainField, bounds?: TerrainGroundBounds) => {
      if (bounded && bounds && !groundMeshInReach(geometry.boundingSphere, bounds, reach)) return
      const range = updateTerrainGroundMesh(
        buffers,
        terrainPreviewField(field, ground.field),
        bounds,
      )
      if (!range) return
      for (const name of ['position', 'normal']) {
        const attribute = geometry.getAttribute(name) as BufferAttribute
        let start = range.start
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

    const liveState = useDrawnTerrain.getState()
    const live = liveState.fieldOf(ground.siteId)
    if (live) {
      const activeStroke =
        liveState.strokes.get(ground.siteId) ?? liveState.remoteStrokes.get(ground.siteId)
      const activePatch = activeStroke?.lastPatch
      if (buffers.simplified) {
        if (activePatch && boundsOverlapXZ(tileBox, patchBounds(live, activePatch))) {
          onLiveTouchRef.current?.()
        }
      } else {
        // Sync freshly promoted dense tile geometry to the full active live stroke field.
        applyDenseRefresh(live, terrainFieldBounds(live, halo))
      }
    }

    let previous = live
    return useDrawnTerrain.subscribe((state) => {
      const field = state.fieldOf(ground.siteId)
      if (field === previous) return
      const edit = field ?? previous
      previous = field
      const stroke = state.strokes.get(ground.siteId) ?? state.remoteStrokes.get(ground.siteId)
      const patch = stroke?.lastPatch

      if (buffers.simplified) {
        if (field && patch) {
          if (boundsOverlapXZ(tileBox, patchBounds(field, patch))) {
            onLiveTouchRef.current?.()
          }
        } else if (!field && edit) {
          onLiveEndRef.current?.()
        }
        return
      }

      if (!field && edit) {
        applyDenseRefresh(ground.field, terrainFieldBounds(edit, halo))
        onLiveEndRef.current?.()
        return
      }
      if (!field || !patch) {
        applyDenseRefresh(field ?? ground.field, edit ? terrainFieldBounds(edit, halo) : undefined)
        return
      }
      applyDenseRefresh(field, patchBounds(field, patch))
    })
  }, [ground?.siteId, ground?.field, buffers, geometry, tileBox, ground])
}

function TerrainGroundSurfaceMesh({
  buffers,
  lod1Buffers = null,
  lod1Builder = null,
  onLiveTouch,
  onLiveEnd,
}: {
  buffers: TerrainMeshBuffers
  lod1Buffers?: TerrainMeshBuffers | null
  lod1Builder?: (() => TerrainMeshBuffers | null) | null
  onLiveTouch?: () => void
  onLiveEnd?: () => void
}) {
  const { invalidate } = useThree()
  const ground = useTerrainGround()
  const geometry = useMemo(() => terrainBufferGeometry(buffers), [buffers])
  useEffect(() => () => geometry.dispose(), [geometry])
  const lod1Geometry = useMemo(
    () => (lod1Buffers ? terrainBufferGeometry(lod1Buffers) : null),
    [lod1Buffers],
  )
  useEffect(() => () => lod1Geometry?.dispose(), [lod1Geometry])

  const lazyLod1GeometryRef = useRef<BufferGeometry | null>(null)
  const lazyLod1AttemptedRef = useRef(false)
  useEffect(() => {
    lazyLod1AttemptedRef.current = false
    return () => {
      lazyLod1GeometryRef.current?.dispose()
      lazyLod1GeometryRef.current = null
      lazyLod1AttemptedRef.current = false
    }
  }, [])

  const hasLod1Capability = Boolean(lod1Geometry || lod1Builder)
  const meshRef = useRef<Mesh | null>(null)
  const veilRef = useRef<Mesh | null>(null)
  const lod1ActiveRef = useRef(false)
  const captureBeforeRef = useRef(false)

  useEffect(() => {
    lod1ActiveRef.current = false
  }, [])

  useLayoutEffect(() => {
    const restoreLod0 = () => {
      lod1ActiveRef.current = false
      if (meshRef.current && meshRef.current.geometry !== geometry) {
        meshRef.current.geometry = geometry
      }
      if (veilRef.current && veilRef.current.geometry !== geometry) {
        veilRef.current.geometry = geometry
      }
    }
    const releaseVisual = hasLod1Capability
      ? registerVisualOwner(
          () => {
            restoreLod0()
            return Promise.resolve()
          },
          () => invalidate(),
        )
      : null
    // `after-capture` names no capture, so the ones in flight are counted: LOD0 one of them
    // asked for is held until the last of them ends, whatever order they end in.
    let captures = 0
    const onBeforeCapture = (event?: { preserveLod?: boolean }) => {
      captures++
      // A routine look keeps the scene as drawn: the tile stays on the tier it shows.
      if (event?.preserveLod === true) return
      captureBeforeRef.current = true
      restoreLod0()
    }
    const onAfterCapture = () => {
      if (captures > 0) captures--
      if (captures === 0) captureBeforeRef.current = false
    }
    emitter.on('thumbnail:before-capture', onBeforeCapture)
    emitter.on('thumbnail:after-capture', onAfterCapture)
    return () => {
      releaseVisual?.()
      emitter.off('thumbnail:before-capture', onBeforeCapture)
      emitter.off('thumbnail:after-capture', onAfterCapture)
      captureBeforeRef.current = false
    }
  }, [geometry, hasLod1Capability, invalidate])

  const fallbackMaterials = useMemo(() => {
    if (!ground || (ground.lotMaterial && ground.lotVeil)) return null
    return {
      surface: ground.lotMaterial ? null : lotMaskedMaterial(ground.material, ground.polygon),
      veil: ground.lotVeil ? null : lotMaskedMaterial(ground.veil, ground.polygon),
    }
  }, [
    ground?.lotMaterial,
    ground?.lotVeil,
    ground?.material,
    ground?.veil,
    ground?.polygon,
    ground,
  ])
  useEffect(
    () => () => {
      fallbackMaterials?.surface?.dispose()
      fallbackMaterials?.veil?.dispose()
    },
    [fallbackMaterials],
  )
  useLiveGroundGeometry(ground, buffers, geometry, onLiveTouch, onLiveEnd)

  // Imperative geometry swap on existing GPU mesh: zero React renders, zero material swaps, zero WebGPU recompile.
  useFrame(({ camera }) => {
    const mesh = meshRef.current
    if (!mesh) return
    if (!hasLod1Capability) {
      lod1ActiveRef.current = false
      if (mesh.geometry !== geometry) mesh.geometry = geometry
      if (veilRef.current && veilRef.current.geometry !== geometry) {
        veilRef.current.geometry = geometry
      }
      return
    }
    const locked =
      Boolean((camera as { isOrthographicCamera?: boolean }).isOrthographicCamera) ||
      captureBeforeRef.current ||
      isFullDetailCaptureSessionOn() ||
      lod0Locked() ||
      Boolean(ground && useDrawnTerrain.getState().fieldOf(ground.siteId))
    let wantLod1 = false
    if (!locked) {
      const sphere = geometry.boundingSphere
      const dist = sphere
        ? Math.max(0, camera.position.distanceTo(sphere.center) - sphere.radius)
        : 0
      wantLod1 = lod1ActiveRef.current
        ? dist >= TERRAIN_TILE_LOD1_EXIT_M
        : dist >= TERRAIN_TILE_LOD1_ENTER_M
    }
    let resolvedLod1 = lod1Geometry ?? lazyLod1GeometryRef.current
    if (wantLod1 && !resolvedLod1 && lod1Builder && !lazyLod1AttemptedRef.current) {
      lazyLod1AttemptedRef.current = true
      const built = lod1Builder()
      if (built) {
        resolvedLod1 = terrainBufferGeometry(built)
        lazyLod1GeometryRef.current = resolvedLod1
      }
    }
    const activeLod1 = Boolean(wantLod1 && resolvedLod1)
    lod1ActiveRef.current = activeLod1
    const targetGeometry = activeLod1 && resolvedLod1 ? resolvedLod1 : geometry
    if (mesh.geometry !== targetGeometry) mesh.geometry = targetGeometry
    if (veilRef.current && veilRef.current.geometry !== targetGeometry) {
      veilRef.current.geometry = targetGeometry
    }
  })

  const daylight = useSyncExternalStore(
    subscribeActiveDaylightAtmosphere,
    isDaylightActive,
    isDaylightActive,
  )
  const fadeBounds = useMemo(() => {
    const pts = ground?.polygon
    if (!pts || pts.length < 3) return null
    let cx = 0
    let cz = 0
    for (const [x, z] of pts) {
      cx += x ?? 0
      cz += z ?? 0
    }
    cx /= pts.length
    cz /= pts.length
    let radius = 0
    for (const [x, z] of pts) {
      radius = Math.max(radius, Math.hypot((x ?? 0) - cx, (z ?? 0) - cz))
    }
    return { cx, cz, radius }
  }, [ground?.polygon])

  const surfaceMaterial = ground?.lotMaterial ?? fallbackMaterials?.surface ?? null
  const veilMaterial = ground?.lotVeil ?? fallbackMaterials?.veil ?? null
  if (!ground || !surfaceMaterial || !veilMaterial || !ground.visible) return null

  const skipShadow =
    buffers.noShadowCast ||
    shouldFlatTileSkipShadowCast(buffers, {
      minTerrainY: ground.minTerrainY,
      water: ground.water,
      field: ground.field,
      polygon: ground.polygon,
      daylight,
      fadeBounds,
    })

  return (
    <>
      <mesh
        castShadow={!skipShadow}
        geometry={geometry}
        material={surfaceMaterial}
        receiveShadow
        ref={meshRef}
        userData={{ [SITE_GROUND]: 'solid' }}
      />
      <GroundVeil geometry={geometry} material={veilMaterial} meshRef={veilRef} />
    </>
  )
}

export function TerrainGroundSurface({
  buffers,
  lod1Buffers = null,
  lod1Builder = null,
  drawn = true,
  onLiveTouch,
  onLiveEnd,
}: {
  buffers: TerrainMeshBuffers
  lod1Buffers?: TerrainMeshBuffers | null
  /** Optional lazy LOD1 builder invoked only once a curved tile enters LOD1 range. */
  lod1Builder?: (() => TerrainMeshBuffers | null) | null
  /** False for a mesh no part of which is inside the property line: skipped rather than mounted. */
  drawn?: boolean
  /** Called when a live sculpt dab reaches a simplified tile so it promotes to full density. */
  onLiveTouch?: () => void
  /** Called when an active sculpt stroke finishes so promoted tiles can demote cleanly if uncommitted. */
  onLiveEnd?: () => void
}) {
  if (!drawn) return null
  return (
    <TerrainGroundSurfaceMesh
      buffers={buffers}
      lod1Buffers={lod1Buffers}
      lod1Builder={lod1Builder}
      onLiveEnd={onLiveEnd}
      onLiveTouch={onLiveTouch}
    />
  )
}

export type TerrainTileClusterStepStats = {
  builtLod0: number
  builtLod1: number
  pendingRemaining: number
  rebuiltClusters: number
}

type TerrainBudget = {
  tryStart(owner: string, predictedCost?: number, bytes?: number): boolean
}

type ClusterTileState = {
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

type ClusterChunkState = {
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
 * Imperative controller for terrain tiles in a site:
 * 1. Indexes tiles in O(1) (`getTerrainTileIndex` + `indexedTileRimDependencies`).
 * 2. Decouples `buildTerrainTileRenderMeshes` from synchronous React `useMemo` into a
 *    camera-prioritized per-frame budgeted build queue (`TERRAIN_TILE_BUILD_BUDGET_MS`).
 * 3. Builds LOD1 lazily only when a curved tile crosses `TERRAIN_TILE_LOD1_ENTER_M`.
 * 4. Merges tiles into at most `MAX_TERRAIN_CLUSTERS` (<= 16) spatial chunk `BufferGeometry`
 *    meshes sharing the single site terrain material + ground-veil pair.
 */
export class TerrainTileClusterController {
  readonly group = new Group()
  private readonly tilesById = new Map<string, ClusterTileState>()
  private readonly pendingBuildSet = new Set<string>()
  private readonly dirtyClusters = new Set<string>()
  private readonly clusters = new Map<string, ClusterChunkState>()
  private readonly restingLod0 = new RestingGeometry()

  private ground: TerrainGroundPresentation | null = null
  private surfaceMaterial: Material | null = null
  private veilMaterial: Material | null = null
  private daylight = true
  private fadeBounds: { cx: number; cz: number; radius: number } | null = null
  private veiled = false
  private captureBefore = false
  private clusterSize = DEFAULT_TERRAIN_CLUSTER_SIZE

  private readonly now: () => number
  private readonly onInvalidate?: () => void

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

  private computeSkipShadow(buffers: TerrainMeshBuffers): boolean {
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

  private getOrCreateCluster(key: string): ClusterChunkState {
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

  private clusterHasPendingTiles(chunk: ClusterChunkState): boolean {
    for (const id of chunk.tileIds) {
      if (this.pendingBuildSet.has(id)) return true
    }
    return false
  }

  /** Called before any change to the tiles of a cluster. */
  private clearChunkLod1(clusterKey: string): void {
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

  private updateChunkCastShadow(clusterKey: string): void {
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

  private buildTileLod0(entry: ClusterTileState): TerrainMeshBuffers | null {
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

  private rebuildDirtyClusters(deferIncomplete = false, budget?: TerrainBudget): number {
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

/**
 * Site-level clustered terrain tile renderer:
 * - Zero synchronous `buildTerrainTileRenderMeshes` in React `useMemo` on mount;
 * - Camera-prioritized budgeted incremental builds inside `useFrame`;
 * - Lazy per-tile LOD1 built only when crossing `TERRAIN_TILE_LOD1_ENTER_M`;
 * - Up to 288+ tiles collapsed into `<= 16` spatial chunk `<mesh>` + `<GroundVeil>` pairs.
 */
export function ClusteredTerrainTiles() {
  const { invalidate } = useThree()
  const ground = useTerrainGround()
  const veiled = useViewer((state) => state.groundMode === 'auto' && state.groundWindowVeiled)
  const daylight = useSyncExternalStore(
    subscribeActiveDaylightAtmosphere,
    isDaylightActive,
    isDaylightActive,
  )

  const fadeBounds = useMemo(() => {
    const pts = ground?.polygon
    if (!pts || pts.length < 3) return null
    let cx = 0
    let cz = 0
    for (const [x, z] of pts) {
      cx += x ?? 0
      cz += z ?? 0
    }
    cx /= pts.length
    cz /= pts.length
    let radius = 0
    for (const [x, z] of pts) {
      radius = Math.max(radius, Math.hypot((x ?? 0) - cx, (z ?? 0) - cz))
    }
    return { cx, cz, radius }
  }, [ground?.polygon])

  const fallbackMaterials = useMemo(() => {
    if (!ground || (ground.lotMaterial && ground.lotVeil)) return null
    return {
      surface: ground.lotMaterial ? null : lotMaskedMaterial(ground.material, ground.polygon),
      veil: ground.lotVeil ? null : lotMaskedMaterial(ground.veil, ground.polygon),
    }
  }, [
    ground?.lotMaterial,
    ground?.lotVeil,
    ground?.material,
    ground?.veil,
    ground?.polygon,
    ground,
  ])
  useEffect(
    () => () => {
      fallbackMaterials?.surface?.dispose()
      fallbackMaterials?.veil?.dispose()
    },
    [fallbackMaterials],
  )

  const invalidateRef = useRef(invalidate)
  invalidateRef.current = invalidate
  const controller = useMemo(
    () => new TerrainTileClusterController({ onInvalidate: () => invalidateRef.current() }),
    [],
  )
  useEffect(() => () => controller.dispose(), [controller])

  const surfaceMaterial = ground?.lotMaterial ?? fallbackMaterials?.surface ?? null
  const veilMaterial = ground?.lotVeil ?? fallbackMaterials?.veil ?? null

  useLayoutEffect(() => {
    controller.setVeiled(veiled)
  }, [controller, veiled])

  useLayoutEffect(() => {
    if (!ground || !surfaceMaterial || !veilMaterial) {
      controller.group.visible = false
      return
    }
    controller.syncInputs(ground, surfaceMaterial, veilMaterial, daylight, fadeBounds)
    if (ground.tileBuildBudgetMs === Number.POSITIVE_INFINITY && ground.visible) {
      controller.flushAll()
    }
  }, [controller, ground, surfaceMaterial, veilMaterial, daylight, fadeBounds])

  useLayoutEffect(() => {
    const releaseVisual = registerVisualOwner(
      () => {
        controller.flushAndRestoreLod0()
        return Promise.resolve()
      },
      () => invalidate(),
    )
    let captures = 0
    const onBeforeCapture = (event?: { preserveLod?: boolean }) => {
      captures++
      if (event?.preserveLod === true) return
      controller.setCaptureBefore(true)
      controller.flushAndRestoreLod0()
    }
    const onAfterCapture = () => {
      if (captures > 0) captures--
      if (captures === 0) controller.setCaptureBefore(false)
    }
    emitter.on('thumbnail:before-capture', onBeforeCapture)
    emitter.on('thumbnail:after-capture', onAfterCapture)
    return () => {
      releaseVisual()
      emitter.off('thumbnail:before-capture', onBeforeCapture)
      emitter.off('thumbnail:after-capture', onAfterCapture)
      controller.setCaptureBefore(false)
    }
  }, [controller, invalidate])

  const siteId = ground?.siteId
  useEffect(() => {
    if (!siteId) return
    const initialLive = useDrawnTerrain.getState().fieldOf(siteId)
    if (initialLive) {
      const stroke =
        useDrawnTerrain.getState().strokes.get(siteId) ??
        useDrawnTerrain.getState().remoteStrokes.get(siteId)
      controller.applyLiveTerrainUpdate(initialLive, initialLive, stroke?.lastPatch)
    }
    let previous = initialLive
    return useDrawnTerrain.subscribe((state) => {
      const field = state.fieldOf(siteId)
      if (field === previous) return
      const edit = field ?? previous
      previous = field
      const stroke = state.strokes.get(siteId) ?? state.remoteStrokes.get(siteId)
      controller.applyLiveTerrainUpdate(field ?? null, edit ?? null, stroke?.lastPatch)
    })
  }, [controller, siteId])

  const engine:
    | (NonNullable<ReturnType<typeof useViewerEngine>> & { readonly frameBudget?: TerrainBudget })
    | null = useViewerEngine()
  useFrame(({ camera }) => {
    controller.stepFrame(camera, undefined, engine?.frameBudget)
  })

  if (!ground || !surfaceMaterial || !veilMaterial) return null
  return (
    <>
      <primitive object={controller.group} />
      {ground.visible && <TerrainFocus ground={ground} />}
    </>
  )
}

/** Keeps the ground's detail round the site's main building, wherever the lot's own centre is. */
function TerrainFocus({ ground }: { ground: TerrainGroundPresentation }) {
  const site = useScene((state) => state.nodes[ground.siteId as AnyNodeId])
  if (site?.type !== 'site' || (!site.surroundingBuildings?.length && !site.terrainGenOverlay))
    return null
  return <FocusedTerrain ground={ground} site={site} />
}

function FocusedTerrain({ ground, site }: { ground: TerrainGroundPresentation; site: SiteNode }) {
  const { field, polygon, water, material } = ground
  const shore = useMemo(() => resolveWaterShore(field, polygon, water), [field, polygon, water])
  const focusCenter = useSceneNodeSelector(
    useShallow((nodes) => resolveTerrainFocus(nodes, site, shore)),
  )
  const urbanCoast = site.surroundingBuildings?.length && shore.mode === 'coast' ? shore : undefined
  useLayoutEffect(() => {
    setTerrainFocus(material, focusCenter, urbanCoast)
    return () => setTerrainFocus(material, [shore.cx, shore.cz])
  }, [material, focusCenter, urbanCoast, shore.cx, shore.cz])
  return null
}
