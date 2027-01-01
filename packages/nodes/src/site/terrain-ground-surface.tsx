'use client'

import {
  type AnyNodeId,
  emitter,
  type SiteNode,
  useDrawnTerrain,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import {
  registerVisualOwner,
  subscribeActiveDaylightAtmosphere,
  useViewer,
  useViewerEngine,
} from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { lotMaskedMaterial } from './lot-mask'
import {
  isDaylightActive,
  type TerrainGroundPresentation,
  useTerrainGround,
} from './terrain-ground-mesh'
import { setTerrainFocus } from './terrain-slope-material'
import { resolveTerrainFocus, resolveWaterShore } from './terrain-surround'
import type { TerrainBudget } from './terrain-tile-cluster-set'
import { TerrainTileClusterController } from './terrain-tile-clusters'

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
