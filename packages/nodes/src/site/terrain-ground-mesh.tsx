'use client'

import {
  emitter,
  isFullDetailCaptureSessionOn,
  type Ring,
  type SiteWater as SiteWaterConfig,
  type TerrainField,
  type TerrainTileNode,
  terrainPreviewField,
  useDrawnTerrain,
} from '@pascal-app/core'
import {
  getActiveDaylightAtmosphere,
  lod0Locked,
  registerVisualOwner,
  SITE_GROUND,
  subscribeActiveDaylightAtmosphere,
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
import type { BufferAttribute, BufferGeometry, Material, Mesh } from 'three'
import { shouldFlatTileSkipShadowCast } from '../terrain-tile/flat-tile'
import { GroundVeil } from './ground-veil'
import { lotMaskedMaterial } from './lot-mask'
import type { GroundCutFaceSpec } from './ramp-cut-faces'
import type { TerrainMeshBuffers } from './terrain-geometry'
import {
  groundMeshInReach,
  type TerrainGroundBounds,
  terrainFieldBounds,
  updateTerrainGroundMesh,
} from './terrain-ground'
import { boundsOverlapXZ, computeTileBoundsXZ } from './terrain-tile-bounds'
import { terrainBufferGeometry } from './terrain-tile-cluster-set'
import { TERRAIN_TILE_LOD1_ENTER_M, TERRAIN_TILE_LOD1_EXIT_M } from './terrain-tile-clusters'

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

export const isDaylightActive = () => getActiveDaylightAtmosphere() !== null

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
