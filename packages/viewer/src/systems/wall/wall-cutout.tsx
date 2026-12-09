import { type AnyNodeId, emitter, sceneRegistry, useScene, type WallNode } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo } from 'react'
import type { Camera, Material } from 'three'
import { type Mesh, Vector3 } from 'three/webgpu'
import { hasMaterialsForGroups } from '../../lib/pointer-events'
import useViewer, { type WallMode } from '../../store/use-viewer'
import {
  sameMaterialArray,
  WallCutoutCache,
  type WallCutoutViewerStore,
  wallHiddenFromFacing,
} from './wall-cutout-cache'
import { getWallFinishData, getWallFinishRefs } from './wall-finish-data'
import { cutoutAssignedVariantOf } from './wall-material-variant'
import {
  getMaterialsForWall,
  holdWallHighlightsForCapture,
  isWallHighlightProvenance,
  normalizeWallMaterialsForUnderpinning,
  type WallMaterialsResolver,
  wallHighlightBases,
} from './wall-materials'
import { subscribeWallRebuilds } from './wall-rebuild-notifications'

const v = new Vector3()

export const WALL_CUTOUT_FRAME_PRIORITY = 0

export function runWallCutoutFrame(
  cache: WallCutoutCache,
  { camera, clock }: { camera: Camera; clock: { elapsedTime: number } },
) {
  cache.update(camera, clock.elapsedTime)
}

/**
 * Whether a wall should be hidden or see-through for the current camera and
 * wall mode. Pure: reads only its arguments and the mesh's world direction.
 *
 * Exported so hosts rendering their own layers inside `<Viewer>` can match
 * these semantics instead of re-deriving the facing test or inferring state
 * from the assigned material variant.
 */
export function getWallHideState(
  wallNode: WallNode,
  wallMesh: Mesh,
  wallMode: WallMode,
  cameraDir: Vector3,
): boolean {
  if (wallMode === 'up') return false
  if (wallMode === 'down') return true
  wallMesh.getWorldDirection(v)
  return wallHiddenFromFacing(wallNode, wallMode, v.dot(cameraDir) < 0)
}

/**
 * The walls as a capture draws them, until the returned function puts them back: a delete or a
 * selection highlight taken off and, with `wholeWalls`, every wall whole whatever the wall mode.
 * The palettes come from the renderer's own resolver, so a curtain wall keeps its glass.
 */
export function wallsForCapture(
  materialResolver: WallMaterialsResolver,
  viewerStore: WallCutoutViewerStore,
  wholeWalls: boolean,
): () => void {
  const snapshot = new Map<Mesh, { material: Material | Material[]; release: () => void }>()
  const viewer = viewerStore.getState()
  sceneRegistry.byType.wall!.forEach((wallId) => {
    const wallMesh = sceneRegistry.nodes.get(wallId) as Mesh | undefined
    if (!wallMesh) return
    const wallNode = useScene.getState().nodes[wallId as AnyNodeId] as WallNode | undefined
    if (wallNode?.type !== 'wall') return
    const finishData = getWallFinishData(wallMesh.geometry)
    const finishRefs = finishData?.refs ?? getWallFinishRefs(wallMesh.geometry)
    const mats = normalizeWallMaterialsForUnderpinning(
      materialResolver(
        wallNode,
        viewer.shading,
        viewer.textures,
        viewer.colorPreset,
        viewer.sceneTheme,
        useScene.getState().materials,
        finishRefs,
        finishData?.underpinning,
      ),
      finishRefs.length,
      finishData?.underpinning,
    )
    const current = wallMesh.material as Material | Material[]
    const applyCapturePalette = (next: Material[]) => {
      if (hasMaterialsForGroups(wallMesh, next) || !hasMaterialsForGroups(wallMesh)) {
        snapshot.set(wallMesh, {
          material: current,
          release: holdWallHighlightsForCapture(current),
        })
        wallMesh.material = next
      }
    }
    if (wholeWalls) {
      applyCapturePalette(mats.visible)
      return
    }
    if (current === mats.visible || current === mats.invisible || current === mats.translucent) {
      return
    }
    const stamped = cutoutAssignedVariantOf.get(wallMesh)
    if (stamped && stamped.material === current) {
      if (stamped.variant === 'delete-visible' || stamped.variant === 'selection-visible') {
        applyCapturePalette(mats.visible)
        return
      }
      if (
        stamped.variant === 'delete-invisible' ||
        stamped.variant === 'selection-invisible' ||
        stamped.variant === 'hover-invisible'
      ) {
        applyCapturePalette(mats.invisible)
        return
      }
      if (stamped.variant === 'delete-translucent' || stamped.variant === 'selection-translucent') {
        applyCapturePalette(mats.translucent)
        return
      }
      if (
        stamped.variant === 'visible' ||
        stamped.variant === 'invisible' ||
        stamped.variant === 'translucent'
      ) {
        return
      }
    }
    if (
      isWallHighlightProvenance(current, mats.visible, 'delete') ||
      isWallHighlightProvenance(current, mats.visible, 'selection')
    ) {
      applyCapturePalette(mats.visible)
      return
    }
    if (
      isWallHighlightProvenance(current, mats.invisible, 'delete') ||
      isWallHighlightProvenance(current, mats.invisible, 'selection') ||
      isWallHighlightProvenance(current, mats.invisible, 'hover')
    ) {
      applyCapturePalette(mats.invisible)
      return
    }
    if (
      isWallHighlightProvenance(current, mats.translucent, 'delete') ||
      isWallHighlightProvenance(current, mats.translucent, 'selection')
    ) {
      applyCapturePalette(mats.translucent)
      return
    }
    const originalBases = wallHighlightBases(current, mats)
    if (originalBases) {
      applyCapturePalette(originalBases)
      return
    }
    // Check exact array identity across all custom-resolver delete palettes before
    // element-level equality, ordered by current display state so shared red arrays
    // or distinct arrays sharing material instances map back to visible vs invisible vs translucent.
    const deleteVisible = mats.deleteVisible
    const deleteInvisible = mats.deleteInvisible
    const deleteTranslucent = mats.deleteTranslucent
    const candidates: Array<[Material[], Material[]]> =
      viewer.wallMode === 'translucent'
        ? [
            [mats.translucent, deleteTranslucent],
            [mats.visible, deleteVisible],
            [mats.invisible, deleteInvisible],
          ]
        : wallMesh.userData.wallHidden === true
          ? [
              [mats.invisible, deleteInvisible],
              [mats.visible, deleteVisible],
              [mats.translucent, deleteTranslucent],
            ]
          : [
              [mats.visible, deleteVisible],
              [mats.invisible, deleteInvisible],
              [mats.translucent, deleteTranslucent],
            ]
    for (const [base, palette] of candidates) {
      if (current === palette) {
        applyCapturePalette(base)
        return
      }
    }
    for (const [base, palette] of candidates) {
      if (sameMaterialArray(current, palette)) {
        applyCapturePalette(base)
        return
      }
    }
  })
  return () => {
    snapshot.forEach(({ material, release }, mesh) => {
      mesh.material = material
      release()
    })
    snapshot.clear()
  }
}

export const WallCutout = ({
  viewerStore = useViewer,
  materialResolver = getMaterialsForWall,
}: {
  viewerStore?: WallCutoutViewerStore
  materialResolver?: WallMaterialsResolver
}) => {
  const cache = useMemo(
    () => new WallCutoutCache(viewerStore, materialResolver),
    [viewerStore, materialResolver],
  )

  useEffect(() => subscribeWallRebuilds((id) => cache.handleRebuilt(id)), [cache])

  useEffect(() => cache.subscribeLiveTransforms(), [cache])

  // Camera changes reach PostProcessing (1) in this frame. WallSystem (4)
  // notifies the next frame; WallBatchSystem (5) reads this frame's stamps.
  useFrame((state) => runWallCutoutFrame(cache, state), WALL_CUTOUT_FRAME_PRIORITY)

  useEffect(() => {
    let restore: (() => void) | null = null
    const restoreForCapture = (event?: { wholeWalls?: boolean }) => {
      restore?.()
      restore = wallsForCapture(materialResolver, viewerStore, event?.wholeWalls === true)
    }
    const reapplyAfterCapture = () => {
      restore?.()
      restore = null
    }

    emitter.on('thumbnail:before-capture', restoreForCapture)
    emitter.on('thumbnail:after-capture', reapplyAfterCapture)
    return () => {
      reapplyAfterCapture()
      emitter.off('thumbnail:before-capture', restoreForCapture)
      emitter.off('thumbnail:after-capture', reapplyAfterCapture)
    }
  }, [viewerStore, materialResolver])

  return null
}
