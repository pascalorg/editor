import { type AnyNode, type AnyNodeId, type LevelNode, useDrawnOverrides } from '@pascal-app/core'
import type * as THREE from 'three'
import { daylightUniforms, getActiveDaylightAtmosphere } from '../../../lib/daylight/runtime'
import { isIsolationActive } from '../../../lib/isolation'
import { SCENE_LAYER } from '../../../lib/layers'
import { liveTransformEdits } from '../../../lib/live-edits'
import { resolveCutawayCullPolicy } from '../cutaway-cull-policy'
import type { StoreyPlan } from '../storey-plan-frame'
import {
  hasFloorCut,
  type InteriorCullUpdateOptions,
  type InteriorCullViewerState,
  isWalkCamera,
} from './cull-view'
import { planStoreyInteriors } from './storey-envelopes'
import { capturing, distanceCullSuspendDepth } from './suspension'

/** What this eye may hide and by which proofs, or undefined when everything has to be drawn. */
export function readFrameView(
  cameraOrPos: THREE.Camera | THREE.Vector3,
  isCamera: boolean,
  cameraPos: THREE.Vector3,
  nodes: Readonly<Record<string, AnyNode>>,
  viewer: InteriorCullViewerState,
  options: InteriorCullUpdateOptions,
) {
  const isOrtho = isCamera
    ? Boolean((cameraOrPos as { isOrthographicCamera?: boolean }).isOrthographicCamera)
    : Boolean(options.isOrthographic)
  const walk = isWalkCamera(cameraOrPos, viewer)
  const indoor = walk || (isCamera && daylightUniforms.cameraOutside.value < 0.5)
  const drone = viewer.walkthroughMode && viewer.walkthroughMovement === 'drone'
  const daylightBlocked =
    options.requireDaylightMirror === true &&
    (getActiveDaylightAtmosphere() === null || viewer.shading === 'solid')

  if (
    distanceCullSuspendDepth > 0 ||
    isOrtho ||
    (isCamera && (cameraOrPos as THREE.ArrayCamera).isArrayCamera) ||
    options.captureActive === true ||
    capturing() ||
    isIsolationActive() ||
    viewer.isolatedZoneId !== null ||
    (!viewer.walkthroughMode && (viewer.sectionEnabled || viewer.xrayFamily != null)) ||
    (viewer.wallMode ?? 'up') !== 'up' ||
    viewer.levelMode === 'solo' ||
    viewer.levelMode === 'exploded'
  ) {
    return undefined
  }

  const lens = cameraOrPos as THREE.PerspectiveCamera
  const { overrides } = useDrawnOverrides.getState()
  const cutawayPolicy = resolveCutawayCullPolicy(viewer, nodes)
  const floorView =
    isCamera &&
    lens.isPerspectiveCamera &&
    lens.layers.isEnabled(SCENE_LAYER) &&
    viewer.levelMode === 'stacked' &&
    cutawayPolicy.mode !== 'none' &&
    !overrides.size &&
    !liveTransformEdits()
  const fullFloorView = floorView && cutawayPolicy.mode === 'full'
  const rawTiers = floorView
    ? (options.planStoreys ?? planStoreyInteriors)(cameraPos, nodes, !!viewer.walkthroughMode)
    : undefined
  let tiers: StoreyPlan | undefined = rawTiers
  if (cutawayPolicy.mode === 'cutaway-below' && rawTiers) {
    const filtered = new Map<string, number>()
    for (const [levelId, radius] of rawTiers) {
      const lvl = nodes[levelId as AnyNodeId] as LevelNode | undefined
      if (
        lvl?.type === 'level' &&
        lvl.level < cutawayPolicy.selectedLevelNumber! &&
        (lvl.parentId ?? null) === cutawayPolicy.selectedBuildingId
      ) {
        filtered.set(levelId, radius)
      }
    }
    tiers = filtered.size > 0 ? filtered : undefined
  }
  const envelopeOnly = drone || daylightBlocked
  if (envelopeOnly && !tiers?.size) return undefined
  const orbit =
    isCamera &&
    !indoor &&
    !viewer.walkthroughMode &&
    (cameraOrPos as THREE.PerspectiveCamera).isPerspectiveCamera &&
    !hasFloorCut(viewer)
  const ringView = walk || orbit || (indoor && !viewer.walkthroughMode && !hasFloorCut(viewer))
  // A cutaway exposes its selected floor. Let those visible props compile
  // the same material variant as Walk, with fading disabled. They must never
  // acquire a distance, size or occlusion hold from the full building proof.
  const warmLevel =
    isCamera && !indoor && !viewer.walkthroughMode && hasFloorCut(viewer) && !viewer.showCeilingTops
      ? viewer.selection.levelId
      : null
  const focalHeight =
    (walk || orbit) && options.viewportHeight
      ? options.viewportHeight * lens.projectionMatrix.elements[5]
      : 0
  const presentation = [
    isCamera,
    orbit,
    walk,
    floorView,
    envelopeOnly,
    !!tiers?.size,
    indoor,
    viewer.levelMode,
    viewer.showCeilingTops,
    hasFloorCut(viewer),
    viewer.selection.levelId,
    viewer.renderQuality,
  ].join(',')
  return {
    lens,
    cutawayPolicy,
    tiers,
    fullFloorView,
    envelopeOnly,
    walk,
    indoor,
    orbit,
    ringView,
    warmLevel,
    focalHeight,
    presentation,
  }
}
