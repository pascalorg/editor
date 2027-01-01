import { type AnyNode, useDrawnOverrides } from '@pascal-app/core'
import * as THREE from 'three'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { isIsolationActive } from '../../../lib/isolation'
import { withSuppressedLayoutRevision } from '../../../lib/layer-pass'
import { SCENE_LAYER } from '../../../lib/layers'
import { LinkedVisual } from '../../../lib/linked-visual-group'
import { liveTransformEdits } from '../../../lib/live-edits'
import { sectionActive } from '../../../lib/section'
import { boundsInView, needsVisualScan } from '../../../lib/visual-lod'
import { xrayActive } from '../../../lib/xray'
import type useViewer from '../../../store/use-viewer'
import {
  CUTAWAY_LINKED_CULL_ENTER_M,
  CUTAWAY_LINKED_CULL_EXIT_M,
  isLevelBelowCutAndCovered,
  resolveCutawayCullPolicy,
} from '../cutaway-cull-policy'
import {
  behindFloor,
  FLOOR_OCCLUSION_BAND_M,
  type FloorOccluders,
  opaqueFloorMaterial,
} from '../interior-cull/floor-occlusion'
import { anyFurnishingMoving, isSilhouetteLevel } from '../interior-cull/furnishings'
import { shouldCullLinkedWalkFurniture } from '../interior-cull/linked-walk-cull'
import { planStoreyInteriors, storeyInteriorVisible } from '../interior-cull/storey-envelopes'
import { linkedCullGates } from '../interior-cull/suspension'
import { INTERIOR_CULL_HULL_ENTER_M, INTERIOR_CULL_HULL_EXIT_M } from '../interior-cull/thresholds'
import { visitDueLevels } from '../linked-level-visits'
import { bumpManagedLinkedProxy } from '../linked-proxy-versions'
import { shadowOnlyLevels } from '../shadow-only-levels'
import { clusterGroups, furnitureBranch, localDetails, structureDetails } from './proxy-tree'
import { behindSlab, enterSlabFrame } from './slab-occlusion'
import type {
  DetailGate,
  EyeLevel,
  LinkedLevelSyncState,
  PrototypeSnapshot,
  SlabFace,
} from './types'

/** Camera distance (m) beyond which furniture/props on linked levels cull while structure stays visible. */
export const LINKED_FURNITURE_CULL_DISTANCE_M = 100

const _camPos = new THREE.Vector3()
const _levelWorldPos = new THREE.Vector3()
const _furnitureWorld = new THREE.Box3()

/** Reads where the eye stands. Without a camera, the visits keep the last place. */
export function locateEye(camera: THREE.Camera) {
  camera.getWorldPosition(_camPos)
}

/** Sets what one frame's eye asks of the linked storeys. `visitEyes` applies it to those due. */
export function planEyeVisits({
  syncState,
  camera,
  logicalHeight,
  nodes,
  viewerState,
  captureActive,
  sliceEye,
}: {
  syncState: LinkedLevelSyncState
  camera?: THREE.Camera | null
  logicalHeight?: number
  nodes: Readonly<Record<string, AnyNode>>
  viewerState: ReturnType<typeof useViewer.getState>
  captureActive: boolean
  sliceEye: boolean
}) {
  const distanceChanges = new Set<THREE.Group | DetailGate>()
  const planes: FloorOccluders = new Map()
  const zoneIsolated = viewerState.isolatedZoneId !== null
  const cutawayPolicy = resolveCutawayCullPolicy(viewerState, nodes)
  const view =
    camera instanceof THREE.PerspectiveCamera &&
    !(camera as THREE.ArrayCamera).isArrayCamera &&
    !useDrawnOverrides.getState().overrides.size &&
    viewerState.levelMode === 'stacked' &&
    viewerState.wallMode === 'up' &&
    cutawayPolicy.mode !== 'none' &&
    !captureActive &&
    !zoneIsolated &&
    !isIsolationActive() &&
    !xrayActive(viewerState) &&
    !sectionActive(viewerState)
      ? camera
      : null
  const canCull =
    !!view && !viewerState.walkthroughMode && daylightUniforms.cameraOutside.value >= 0.5
  const floorView = view?.layers.isEnabled(SCENE_LAYER) && !liveTransformEdits()
  const walkCamera =
    floorView &&
    viewerState.walkthroughMode &&
    viewerState.walkthroughMovement !== 'drone' &&
    !viewerState.selection.selectedIds.length &&
    !viewerState.hoveredId
      ? view
      : null
  const opaqueFaces = new Map<PrototypeSnapshot, SlabFace[]>()
  const tiers = floorView
    ? (syncState.planStoreys ?? planStoreyInteriors)(_camPos, nodes, viewerState.walkthroughMode)
    : undefined
  const visitEye = (entry: EyeLevel) => {
    const { levelId, levelObj, level, snapshot, proxyRoot, structureGroup, furnitureGroup } = entry
    const hidden: EyeLevel['hidden'] = new Set()
    const visuals: EyeLevel['visuals'] = []
    let proxyMutated = false
    {
      const local = localDetails.get(structureGroup)
      const pooled = structureDetails.get(structureGroup)
      if (local || pooled) {
        const world = proxyRoot.matrixWorld
        const cull =
          walkCamera &&
          !tiers?.has(levelId) &&
          !shadowOnlyLevels.has(levelObj) &&
          !syncState.privateParts?.get(levelId)?.size &&
          Math.abs(_camPos.y - world.elements[13]) > FLOOR_OCCLUSION_BAND_M &&
          Math.abs(world.determinant()) > 1e-8
        let faces = opaqueFaces.get(snapshot)
        if (cull) {
          if (!faces) {
            faces = snapshot.faces.filter(({ material }) => opaqueFloorMaterial(material))
            opaqueFaces.set(snapshot, faces)
          }
          enterSlabFrame(_camPos, walkCamera, world)
        }
        const check = (gate: DetailGate, draw: { visible: boolean }) => {
          const { bounds, material } = gate.detail
          const visible =
            !cull ||
            !material.depthTest ||
            material.depthFunc !== THREE.LessEqualDepth ||
            material.polygonOffset ||
            ('depthNode' in material && !!material.depthNode) ||
            (!(
              gate.detail.plates &&
              behindFloor(
                walkCamera,
                world,
                bounds,
                gate.detail.plates,
                planes,
                viewerState.showCeilingTops,
              )
            ) &&
              boundsInView(bounds, world, walkCamera) &&
              !behindSlab(bounds, faces!, walkCamera.near))
          if (draw.visible !== visible) {
            withSuppressedLayoutRevision(() => {
              draw.visible = visible
            })
            distanceChanges.add(gate)
            proxyMutated = true
          }
          if (!visible) {
            hidden.add(draw)
          }
        }
        if (local) for (const gate of local) check(gate, gate.mesh)
        if (pooled) for (const gate of pooled) check(gate, gate)
      }
    }
    entry.hidesDetails = hidden.size > 0
    if (snapshot.furniture.size) {
      const tier = tiers?.get(levelId)
      const offStorey =
        floorView &&
        tier === undefined &&
        (!viewerState.walkthroughMode || viewerState.walkthroughMovement !== 'drone') &&
        !syncState.privateParts?.get(levelId)?.size &&
        Math.abs(_camPos.y - proxyRoot.matrixWorld.elements[13]) > FLOOR_OCCLUSION_BAND_M
      const silhouette = isSilhouetteLevel(level)
      const walkBelow =
        viewerState.walkthroughMode && proxyRoot.matrixWorld.elements[13] > _camPos.y
      let anyVisible = false
      for (const [key, cluster] of snapshot.furniture) {
        const branch = furnitureBranch(furnitureGroup, key)
        const { bounds, ids, radius, zoned } = cluster
        const cutawayProtected =
          cutawayPolicy.mode === 'cutaway-below' &&
          !isLevelBelowCutAndCovered(
            levelId,
            level,
            bounds,
            proxyRoot.matrix,
            nodes,
            viewerState,
            cutawayPolicy.selectedLevelNumber!,
            cutawayPolicy.selectedBuildingId,
          )
        let visible = true
        if (
          camera instanceof THREE.PerspectiveCamera &&
          !shadowOnlyLevels.has(levelObj) &&
          !cutawayProtected &&
          !bounds.isEmpty() &&
          !viewerState.selection.selectedIds.some((id) => ids.has(id)) &&
          !ids.has(viewerState.hoveredId ?? '')
        ) {
          const held = !branch.visible
          let clusterDistance: number | undefined
          const readClusterDistance = () => {
            if (clusterDistance !== undefined) return clusterDistance
            _furnitureWorld.copy(bounds).applyMatrix4(proxyRoot.matrixWorld)
            _levelWorldPos.setFromMatrixPosition(levelObj.matrixWorld)
            clusterDistance = Math.min(
              zoned ? Infinity : _camPos.distanceTo(_levelWorldPos),
              _furnitureWorld.distanceToPoint(_camPos),
              boundsInView(bounds, proxyRoot.matrixWorld, camera)
                ? -_furnitureWorld.applyMatrix4(camera.matrixWorldInverse).max.z
                : Infinity,
            )
            return clusterDistance
          }
          const outsideCutawayBand =
            cutawayPolicy.mode !== 'cutaway-below' ||
            readClusterDistance() >
              (held ? CUTAWAY_LINKED_CULL_EXIT_M : CUTAWAY_LINKED_CULL_ENTER_M)
          if (outsideCutawayBand) {
            if (
              cluster.indoor &&
              tier !== undefined &&
              !syncState.privateParts?.get(levelId)?.size
            ) {
              // The physical storey owns the complete gate. Keep resident slots
              // and skip the independent far-distance hysteresis for these draws.
              visible = storeyInteriorVisible(tier, bounds, _camPos, proxyRoot.matrixWorld)
            }
            const belowOnly = silhouette || cluster.belowOnly
            if (offStorey && (!belowOnly || (walkBelow && !anyFurnishingMoving(ids)))) {
              visible = cluster.regions
                ? !behindFloor(
                    camera,
                    proxyRoot.matrixWorld,
                    bounds,
                    cluster.plates,
                    planes,
                    !belowOnly && viewerState.showCeilingTops,
                    cluster.regions,
                  )
                : !shouldCullLinkedWalkFurniture(
                    camera,
                    levelId,
                    proxyRoot.matrixWorld,
                    ids,
                    bounds,
                    planes,
                    cluster.floorOnly,
                  )
            }
            if (tier === undefined && visible && !belowOnly && !cluster.floorOnly && canCull) {
              const distance = readClusterDistance()
              const focal = camera.projectionMatrix.elements[5]
              const enterDistance =
                cutawayPolicy.mode === 'cutaway-below'
                  ? CUTAWAY_LINKED_CULL_ENTER_M
                  : zoned
                    ? INTERIOR_CULL_HULL_ENTER_M
                    : LINKED_FURNITURE_CULL_DISTANCE_M
              const exitDistance =
                cutawayPolicy.mode === 'cutaway-below'
                  ? CUTAWAY_LINKED_CULL_EXIT_M
                  : zoned
                    ? INTERIOR_CULL_HULL_EXIT_M
                    : LINKED_FURNITURE_CULL_DISTANCE_M - 15
              const threshold = Math.max(
                held ? exitDistance : enterDistance,
                (radius * focal) / (held ? 0.02 : 0.016),
              )
              visible = !(focal > 0 && distance > threshold)
            }
          }
        }
        anyVisible ||= visible
        if (visible !== branch.visible) {
          distanceChanges.add(branch)
          withSuppressedLayoutRevision(() => {
            branch.visible = visible
          })
          proxyMutated = true
        }
        if (!visible) {
          hidden.add(branch)
        }
      }
      if (furnitureGroup.visible !== anyVisible) {
        withSuppressedLayoutRevision(() => {
          furnitureGroup.visible = anyVisible
        })
        proxyMutated = true
      }
      if (!anyVisible) hidden.add(furnitureGroup)
    }
    if (camera && logicalHeight && snapshot.sources.length) {
      structureGroup.updateWorldMatrix(false, false)
      const inView = needsVisualScan(snapshot.visualBounds, structureGroup.matrixWorld, camera)
      const branches = clusterGroups.get(furnitureGroup)?.values() ?? [furnitureGroup]
      if (inView) furnitureGroup.updateWorldMatrix(false, false)
      for (const branch of [structureGroup, ...branches]) {
        if (inView && branch !== structureGroup && branch !== furnitureGroup)
          branch.updateWorldMatrix(false, false)
        for (const child of branch.children) {
          if (!(child instanceof LinkedVisual)) continue
          if (inView) child.updateWorldMatrix(false, false)
          const prevVersion = child.installedVersion
          const prevVisible = child.visible
          child.update(camera, logicalHeight, inView)
          if (child.installedVersion !== prevVersion || child.visible !== prevVisible)
            proxyMutated = true
          visuals.push({ child, inView })
        }
      }
    }
    entry.view = syncState.view
    entry.tier = tiers?.get(levelId)
    entry.hidden = hidden
    entry.visuals = visuals
    if (hidden.size) linkedCullGates.set(levelObj, syncState.toggleHidden)
    else linkedCullGates.delete(levelObj)
    if (proxyMutated) bumpManagedLinkedProxy(proxyRoot)
  }
  const visitEyes = () => visitDueLevels(syncState, _camPos, tiers, sliceEye, visitEye)
  return { distanceChanges, walkCamera, visitEyes }
}
