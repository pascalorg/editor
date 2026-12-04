import { type AnyNodeId, resolveSiteGround, type SceneApi } from '@pascal-app/core'
import type { Camera } from 'three'
import { siteFrame } from '../shared/site-frame'
import {
  installSiteGroundInput,
  publishSiteGroundGrid,
  type SiteGroundCanvas,
  type SiteGroundPointerEvent,
} from '../shared/site-pointer-ground'
import { placeTree, snapTreePlacementPoint } from './placement'

type Point = [number, number]

/**
 * The tree tool's pointer input: the target follows the Site ground under the pointer, and a
 * click plants the tree there (snapping included). Returns the uninstaller.
 */
export function installTreePlacementInput({
  canvas,
  camera,
  sceneApi,
  activeLevelId,
  selectNode,
  owns,
  seed,
  onTarget,
  onRefusal,
  onPlanted,
}: {
  canvas: SiteGroundCanvas
  camera: Camera
  sceneApi: SceneApi
  activeLevelId: AnyNodeId | null
  selectNode: (id: AnyNodeId) => void
  owns: (event: SiteGroundPointerEvent) => boolean
  seed: number
  onTarget: (point: Point | null) => void
  onRefusal: (refusal: { code: string; at: Point }) => void
  onPlanted: () => void
}): () => void {
  const frame = () => {
    const site = siteFrame(sceneApi, activeLevelId)?.site ?? null
    return { site, ground: resolveSiteGround(site?.id, sceneApi.nodes()) }
  }
  return installSiteGroundInput({
    canvas,
    camera,
    frame,
    owns,
    onMove: (point, event) => {
      const landing = snapTreePlacementPoint(point, event.altKey)
      publishSiteGroundGrid(landing, frame().ground)
      onTarget(landing)
    },
    onLeave: () => onTarget(null),
    onClick: (point, event) => {
      const at = snapTreePlacementPoint(point, event.altKey)
      const siteId = frame().site?.id
      if (placeTree(sceneApi, at, selectNode, siteId, (code) => onRefusal({ code, at }), seed)) {
        onTarget(null)
        onPlanted()
      }
    },
  })
}
