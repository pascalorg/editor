import { type AnyNode, sceneRegistry, useDrawnOverrides, useScene } from '@pascal-app/core'
import * as THREE from 'three'
import { hasMeasuredPortals } from '../../../engine/portal-graph'
import {
  smallFeatureMargin,
  type VisibilityRecord,
  WALK_STOREY_BAND_M,
} from '../../../engine/visibility-plan'
import { getLayoutRevision } from '../../../lib/layer-pass'
import { readPerfBatchStats } from '../../../lib/perf-panel-store'
import { heldReasons } from '../../../lib/scene-visibility'
import { isDerivedGeometryChange } from '../../../lib/shadow-urgency'
import useViewer from '../../../store/use-viewer'
import {
  buildInteriorStructure,
  type InteriorStructure,
  sameStoreys,
} from '../interior-structure-build'
import {
  collectProtectedIds,
  type InteriorCullController,
  type InteriorCullUpdateOptions,
  type InteriorCullViewerState,
} from './cull-view'
import { createEyePlanner } from './eye-planner'
import { behindFloor, FLOOR_OCCLUSION_BAND_M, type FloorOccluders } from './floor-occlusion'
import { readFrameView } from './frame-view'
import { RING_CATEGORIES } from './furnishings'
import { createInteriorHolds, keepBatchedCasters } from './interior-holds'
import { decorMargin, measureInteriorItem } from './interior-item'
import { isStandInObject } from './item-draws'
import { forgetLevelCullMetadata, getLevelCullMetadata } from './level-metadata'
import { resolveObjectLevelXZ } from './level-position'
import { holdPackedPages } from './packed-page-holds'
import { createRingFades, type RingProp } from './ring-fades'
import { createStoreyDrawGate } from './storey-draws'
import { createDriftScan, createFrameFacts } from './structure-drift'
import { _hashA, _hashB, computeObjectStructureHash } from './structure-hash'
import { distanceCullSuspendDepth } from './suspension'
import {
  INTERIOR_CULL_ENTER_M,
  INTERIOR_CULL_EXIT_M,
  INTERIOR_CULL_HULL_ENTER_M,
  INTERIOR_CULL_HULL_EXIT_M,
} from './thresholds'

export function createInteriorCullController(): InteriorCullController {
  return createFrameController()
}

/** Per-frame shares of the resumable work. */
const REBUILD_SLICE_MS = 0.75
const noStoreys: ReadonlySet<string> = new Set()

export function createFrameController(scene?: THREE.Scene) {
  let movementMargin = Infinity
  let structure: InteriorStructure | undefined
  let building: { steps: Generator<void, InteriorStructure>; storeys: string } | undefined
  let measuring = false
  let epoch = 0
  let lastPresentation = ''

  const facts = createFrameFacts()
  const readDelta = (
    nodes: Readonly<Record<string, AnyNode>>,
    viewer: InteriorCullViewerState,
    reusingPlan = false,
  ) =>
    // Recheck the portal graph before using it. Distance-only plans have no such dependency.
    facts.delta(structure, nodes, viewer, !reusingPlan || candidates.length > 0)
  const gateStoreyDraws = createStoreyDrawGate()
  const roomTargets = new Map<number, THREE.Object3D[]>()
  const eye = new THREE.Vector3()
  const projection = new THREE.Matrix4()
  const lastObjects = new Map<number, string>()
  let revealsPending = false
  let smallHolds = new Set<string>()
  const walkFrustum = new THREE.Frustum()
  const planes: FloorOccluders = new Map()
  const levelHullDistCache = new Map<string, number>()
  const protectedIds = new Set<string>()
  let nextSmall = new Set<string>()
  const nextCulled = new Set<string>()
  const nextHeld = new Set<THREE.Object3D>()
  const nextRings = new Map<string, RingProp>()
  const candidates: VisibilityRecord[] = []
  const occluded = new Set<number>()

  const rings = createRingFades()
  const holds = createInteriorHolds(rings)
  const { culledHostIds, heldObjects, packedHolds } = holds
  const drift = createDriftScan(planes, holds)
  const planner = createEyePlanner()

  const bypass = (pos: THREE.Vector3, radiusScale: number): boolean => {
    rings.update(pos, radiusScale, true)
    if (distanceCullSuspendDepth) return false
    planner.forget()
    building = undefined
    drift.cancel()
    measuring = false
    lastObjects.clear()
    revealsPending = false
    movementMargin = Infinity
    planes.clear()
    smallHolds.clear()
    return holds.releaseAll()
  }

  const restoreAll = (): boolean => {
    // Capture and remount may replace surfaces without a document revision.
    structure = undefined
    roomTargets.clear()
    rings.clear()
    return bypass(rings.eye, rings.scale)
  }

  const update = (
    cameraOrPos: THREE.Camera | THREE.Vector3,
    nodes: Readonly<Record<string, AnyNode>> = useScene.getState().nodes,
    viewer: InteriorCullViewerState = useViewer.getState(),
    options: InteriorCullUpdateOptions = {},
  ): boolean => {
    const isCamera = (cameraOrPos as THREE.Camera).isCamera === true
    const cameraPos = isCamera
      ? (cameraOrPos as THREE.Camera).getWorldPosition(eye)
      : (cameraOrPos as THREE.Vector3)
    const view = readFrameView(cameraOrPos, isCamera, cameraPos, nodes, viewer, options)
    if (!view) return bypass(cameraPos, options.radiusScale ?? 1)
    const {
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
    } = view
    const { overrides } = useDrawnOverrides.getState()
    if (walk)
      walkFrustum.setFromProjectionMatrix(
        projection.multiplyMatrices(lens.projectionMatrix, lens.matrixWorldInverse),
        lens.coordinateSystem,
        lens.reversedDepth,
      )
    const delta = presentation === lastPresentation ? readDelta(nodes, viewer) : 'edited'
    const stale = delta === 'derived' || !sameStoreys(structure?.storeys ?? noStoreys, tiers)
    const reset = delta === 'edited' || (stale && !options.sliced)
    const read = (portalEpoch: number, carry?: InteriorStructure['metrics']) => {
      const last = structure?.epoch
      if (
        nodes === last?.nodes &&
        last.geometry !== viewer.geometryRevision &&
        !isDerivedGeometryChange(last.geometry, viewer.geometryRevision ?? 0)
      )
        forgetLevelCullMetadata(nodes)
      return buildInteriorStructure({
        nodes,
        viewer,
        tiers,
        portalEpoch,
        isCamera,
        indoor,
        walk,
        fullFloorView,
        envelopeOnly,
        scene,
        carry,
      })
    }
    let structureChanged = reset || drift.found
    if (structureChanged) {
      if (reset) {
        planner.forget()
        epoch++
      }
      lastPresentation = presentation
      const steps = read(epoch)
      let step = steps.next()
      while (!step.done) step = steps.next()
      structure = step.value
    } else if (stale || building) {
      // The standing structure keeps answering, but may only reveal: see `publish`.
      const storeys = [...(tiers?.keys() ?? [])].join()
      if (building?.storeys !== storeys)
        building = { steps: read(epoch, structure!.metrics), storeys }
      const deadline = performance.now() + REBUILD_SLICE_MS
      do {
        const step = building.steps.next()
        if (!step.done) continue
        structure = step.value
        structureChanged = true
        break
      } while (performance.now() < deadline)
    }
    if (structureChanged) {
      drift.settle()
      building = undefined
      levelHullDistCache.clear()
    } else if (!facts.drawsCurrent(structure)) {
      const batch = readPerfBatchStats()
      structureChanged = structure!.draws.refresh(false)
      structure!.epoch.layout = getLayoutRevision()
      structure!.epoch.batch = batch
    }
    const {
      draws,
      graph,
      items,
      roomProofs,
      walkBases,
      metrics: metricsCache,
      hulls: levelHullBounds,
      protectedLevels: levelProtectedCache,
    } = structure!
    measuring = false
    const measureDeadline =
      options.sliced && !reset ? performance.now() + REBUILD_SLICE_MS : Infinity

    const meta = getLevelCullMetadata(nodes)
    collectProtectedIds(viewer.selection.selectedIds, viewer.hoveredId, nodes, protectedIds)
    nextSmall.clear()
    nextCulled.clear()
    nextRings.clear()
    nextHeld.clear()
    roomTargets.clear()
    candidates.length = 0
    planes.clear()
    occluded.clear()
    lastObjects.clear()
    movementMargin = Infinity
    revealsPending = false
    for (const [levelId, box] of levelHullBounds) {
      if (!indoor) levelHullDistCache.set(levelId, box.distanceToPoint(cameraPos))
      if (walk || fullFloorView) {
        const delta = Math.abs(box.min.y - cameraPos.y)
        movementMargin = Math.min(
          movementMargin,
          Math.abs(delta - WALK_STOREY_BAND_M),
          Math.abs(delta - FLOOR_OCCLUSION_BAND_M),
        )
      }
    }
    let outsideRooms = false
    if (indoor && graph && !tiers?.size) {
      // Mounted links span the whole opening. The seed set stays valid until the eye
      // reaches any room boundary. Directional aperture clipping would also require a new pose.
      let inside = false
      for (const { bounds: b, open } of graph.cells.values()) {
        const dx = Math.min(cameraPos.x - b[0], b[3] - cameraPos.x)
        const dy = Math.min(cameraPos.y - b[1], b[4] - cameraPos.y)
        const dz = Math.min(cameraPos.z - b[2], b[5] - cameraPos.z)
        const margin = Math.min(dx, dy, dz)
        if (!open && margin > 0) inside = true
        movementMargin = Math.min(movementMargin, Math.max(0, Math.abs(margin) - 1e-5))
      }
      outsideRooms = !inside && !walk
      if (outsideRooms && (!fullFloorView || !meta.floorPlates.size)) {
        const restored = bypass(cameraPos, options.radiusScale ?? 1)
        movementMargin = 0
        return restored
      }
    }
    if (tiers?.size) {
      // Re-evaluate the exact room boundary on every translation, even a
      // sub-millimetre crossing. No two-frame delay applies to this mask.
      movementMargin = 0
      gateStoreyDraws({
        draws,
        roomProofs,
        tiers,
        lens,
        cameraPos,
        nodes,
        viewer,
        cutawayBelow: cutawayPolicy.mode === 'cutaway-below',
        protectedIds,
        heldObjects,
        renew: !options.moving || structureChanged,
        nextHeld,
        candidates,
        roomTargets,
      })
    }
    for (const { id, node, levelId, floorCandidate } of items) {
      if (draws.excluded.has(id) || protectedIds.has(id) || (outsideRooms && !floorCandidate))
        continue
      const levelProtected = levelProtectedCache.get(levelId)
      const prototype = meta.linkedPrototypeLevelIds.has(levelId)
      const sizeOnly = levelProtected || (prototype && !walk)
      const warmOnly = warmLevel === levelId && levelProtected
      const decorCandidate =
        (ringView || warmOnly) && node.type === 'item' && RING_CATEGORIES.has(node.asset.category)
      if ((sizeOnly || walk) && !decorCandidate && !floorCandidate) continue
      const baseY = walkBases.get(levelId)
      const offFloor =
        walk && baseY !== undefined && Math.abs(baseY - cameraPos.y) > WALK_STOREY_BAND_M
      if (walk && overrides.has(id)) continue

      const hullDist = levelHullDistCache.get(levelId) ?? 0
      const currentlyCulled = culledHostIds.has(id)
      const hullOk = currentlyCulled
        ? hullDist >= INTERIOR_CULL_HULL_EXIT_M
        : hullDist >= INTERIOR_CULL_HULL_ENTER_M
      if (!indoor && !hullOk) {
        movementMargin = Math.min(movementMargin, INTERIOR_CULL_HULL_ENTER_M - hullDist)
        if (!decorCandidate && !floorCandidate) continue
      }

      const obj = sceneRegistry.nodes.get(id)
      // Compiler slot visibility is shared by every linked occurrence. Its
      // physical copies must decide independently through LinkedLevelSystem.
      if (!obj || (prototype && (isStandInObject(obj) || heldReasons(obj)?.has('batched'))))
        continue
      // A camera turn cannot change membership, roof cover or object bounds. Cache
      // negative results too, keyed by the same live hierarchy used for drift checks.
      let entry = metricsCache.get(id)
      // Position-only queries have no frame driver. Also notice an imperative
      // move of the root without walking its children or parent chain.
      if (!isCamera) computeObjectStructureHash(obj, id)
      if (
        !entry ||
        (!isCamera && (entry.sigA !== _hashA || entry.sigB !== _hashB)) ||
        !entry.origin.equals(obj.position)
      ) {
        // Unmeasured is unknown, and unknown stays visible.
        if (performance.now() >= measureDeadline) {
          measuring = true
          continue
        }
        structureChanged = true
        if (isCamera) computeObjectStructureHash(obj, id)
        const resolvedLevelPosition = resolveObjectLevelXZ(obj, levelId)
        entry = { sigA: _hashA, sigB: _hashB, origin: obj.position.clone(), resolvedLevelPosition }
        metricsCache.set(id, entry)
        measureInteriorItem(entry, obj, node, levelId, nodes, {
          viewer: warmOnly
            ? {
                hideLevelsAboveSelection: false,
                showCeilingTops: false,
                selection: viewer.selection,
              }
            : viewer,
          allowPrototype: orbit || walk,
          floorCandidate,
          decorCandidate,
        })
      }
      const metrics = entry.metrics
      if (!metrics) continue
      const fromBelow =
        walk &&
        entry.floorBox &&
        baseY !== undefined &&
        baseY - cameraPos.y > FLOOR_OCCLUSION_BAND_M &&
        meta.floorPlates.get(levelId)?.some((plate) => plate.type === 'slab')
      if (entry.belowOnly && !fromBelow) {
        // Unzoned floors have no hull to track a crossing of the Walk band.
        if (walk && baseY !== undefined)
          movementMargin = Math.min(
            movementMargin,
            Math.abs(baseY - cameraPos.y - FLOOR_OCCLUSION_BAND_M),
          )
        continue
      }
      const room = !overrides.has(id) && entry.room
      if (
        !outsideRooms &&
        !fromBelow &&
        entry.ring &&
        !overrides.has(id) &&
        !overrides.has(levelId) &&
        !overrides.has(entry.ring.room.id)
      )
        nextRings.set(id, entry.ring)
      if (warmOnly) continue
      if (
        entry.floorBox &&
        metrics.bounds &&
        baseY !== undefined &&
        Math.abs(baseY - cameraPos.y) > FLOOR_OCCLUSION_BAND_M
      ) {
        // Recheck the live blocker and the local eye cube on every translation.
        movementMargin = 0
        const level = sceneRegistry.nodes.get(levelId)
        if (
          level?.visible &&
          behindFloor(
            lens,
            level.matrixWorld,
            entry.floorBox,
            meta.floorPlates.get(levelId),
            planes,
            !fromBelow && viewer.showCeilingTops,
          )
        ) {
          occluded.add(obj.id)
          candidates.push({ handle: obj.id, bounds: metrics.bounds, cells: [] })
          lastObjects.set(obj.id, id)
          continue
        }
      }
      // Never replace a failed slab projection through an opening with a
      // room, fade or projected-size guess.
      if (fromBelow || entry.floorOnly || outsideRooms) continue
      const distance = cameraPos.distanceTo(metrics.center)
      const itemDist = Math.max(0, distance - metrics.radius)
      const itemOk = currentlyCulled
        ? itemDist >= INTERIOR_CULL_EXIT_M
        : itemDist >= INTERIOR_CULL_ENTER_M
      // A hidden prop reappears across either exit. A visible one hides only after
      // both entry boundaries have been reached. Both distances are 1-Lipschitz.
      const margin = itemOk
        ? Math.min(hullDist - INTERIOR_CULL_HULL_EXIT_M, itemDist - INTERIOR_CULL_EXIT_M)
        : Math.max(INTERIOR_CULL_HULL_ENTER_M - hullDist, INTERIOR_CULL_ENTER_M - itemDist)
      if (!indoor && hullOk) movementMargin = Math.min(movementMargin, margin)
      if (room && focalHeight > 0) {
        const m = lens.matrixWorldInverse.elements
        const { x, y, z } = metrics.center
        const depth = -(m[2] * x + m[6] * y + m[10] * z + m[14])
        const held = smallHolds.has(id)
        const slack = smallFeatureMargin(metrics.radius, distance, depth, focalHeight, held)
        movementMargin = Math.min(movementMargin, Math.abs(slack))
        if (slack > 0 || (held && slack === 0 && itemDist > 18 && depth > metrics.radius)) {
          nextSmall.add(id)
          nextCulled.add(id)
          continue
        }
      }
      if (walk) {
        if (!room || baseY === undefined || !metrics.bounds) continue
        // Preserve the existing off-screen proof for small decor.
        let clearance = Infinity
        if (offFloor) {
          for (const plane of walkFrustum.planes)
            clearance = Math.min(clearance, plane.distanceToPoint(metrics.center) + metrics.radius)
          movementMargin = Math.min(movementMargin, Math.abs(clearance))
        }
        if (!offFloor) continue
        candidates.push({
          handle: obj.id,
          bounds: metrics.bounds,
          cells: [room.id],
          walkStorey: { baseY, outsideFrustum: clearance < 0 },
        })
        lastObjects.set(obj.id, id)
        continue
      }
      if (!indoor && !hullOk) continue
      if (orbit && room) {
        const sizeMargin = decorMargin(lens, metrics, currentlyCulled)
        movementMargin = Math.min(movementMargin, Math.abs(sizeMargin))
        if (sizeMargin >= 0) {
          nextCulled.add(id)
          continue
        }
      }
      if (sizeOnly) continue
      if (indoor || itemOk) {
        if (isCamera) {
          if (!metrics.bounds) continue
          candidates.push({ handle: obj.id, bounds: metrics.bounds })
          lastObjects.set(obj.id, id)
        } else {
          // Position-only queries have no lens or frame sequence. They return the static
          // distance mask used by non-rendering consumers.
          nextCulled.add(id)
        }
      }
    }

    if (fullFloorView) {
      const margin = holdPackedPages({
        draws,
        lens,
        cameraPos,
        nodes,
        walk,
        orbit,
        ceilingTops: viewer.showCeilingTops,
        protectedIds,
        heldObjects,
        planes,
        nextHeld,
      })
      movementMargin = Math.min(movementMargin, margin)
    }

    rings.reconcile(nextRings)
    // A measured aperture clips what lies beyond it, which any translation changes.
    if (candidates.length && graph && hasMeasuredPortals(graph)) movementMargin = 0
    rings.update(cameraPos, options.radiusScale ?? 1, !ringView)
    const oldSmall = smallHolds
    smallHolds = nextSmall
    nextSmall = oldSmall
    return publish(isCamera ? lens : undefined, cameraPos, nodes, structureChanged, reset, walk)
  }

  const publish = (
    camera: THREE.Camera | undefined,
    cameraPos: THREE.Vector3,
    nodes: Readonly<Record<string, AnyNode>>,
    structureChanged: boolean,
    reset: boolean,
    walk: boolean,
  ) => {
    const firstOrbit = !walk && !planner.previous
    if (camera) {
      const plan = planner.plan({
        camera,
        cameraPos,
        nodes,
        structure,
        epoch,
        occluded,
        candidates,
        reset,
      })
      for (const handle of plan.rejected.keys()) {
        const targets = roomTargets.get(handle)
        if (targets) {
          for (const target of targets) nextHeld.add(target)
        } else nextCulled.add(lastObjects.get(handle)!)
      }
      revealsPending = plan.proofs.size > plan.rejected.size
    } else planner.forget()

    // Keep Orbit's two-frame startup after a reset or capture. The first draw
    // already has zero coverage outside the band.
    if (firstOrbit && rings.hidden.size) revealsPending = true
    else for (const id of rings.hidden) nextCulled.add(id)

    // Geometry has moved on from what these proofs were read from. Release on them, never hide.
    if (building) {
      for (const target of nextHeld) if (!heldObjects.has(target)) nextHeld.delete(target)
      for (const id of nextCulled) if (!culledHostIds.has(id)) nextCulled.delete(id)
    }

    // A camera move often changes only the proof, not a single held host.
    // Avoid expanding every hidden subtree and rewriting the same masks.
    if (!structureChanged && holds.match(nextHeld, nextCulled)) {
      holds.listen(nextHeld, nextCulled)
      return false
    }
    keepBatchedCasters(nextCulled, occluded)
    for (const id of smallHolds) if (!nextCulled.has(id)) smallHolds.delete(id)
    return holds.replace(nextHeld, nextCulled, nodes, structure?.epoch)
  }

  return {
    update,
    promote(camera: THREE.Camera, nodes: Readonly<Record<string, AnyNode>>, walk: boolean) {
      // Only a second consecutive proof is missing. Restore the unexpanded
      // host set before publishing, so a held descendant cannot become a host.
      nextHeld.clear()
      for (const target of packedHolds) nextHeld.add(target)
      nextCulled.clear()
      for (const id of culledHostIds) nextCulled.add(id)
      publish(camera, planner.lastEye, nodes, false, false, walk)
    },
    updateRingFrame(pos: THREE.Vector3, scale: number) {
      if (!distanceCullSuspendDepth && rings.scale === scale && rings.eye.equals(pos)) return false
      return rings.update(pos, scale)
    },
    bypass,
    restoreAll,
    hasStructureDrift: (nodes: Readonly<Record<string, AnyNode>> = useScene.getState().nodes) =>
      drift.whole(structure, nodes),
    checkStationary: (nodes: Readonly<Record<string, AnyNode>>) => drift.slice(structure, nodes),
    withFrameFacts: facts.share,
    structureCurrent: (
      nodes: Readonly<Record<string, AnyNode>>,
      viewer: InteriorCullViewerState,
      reusingPlan: boolean,
    ) => readDelta(nodes, viewer, reusingPlan) === 'current',
    drawsCurrent: () => facts.drawsCurrent(structure),
    /** A sliced rebuild or measurement still needs frames. */
    get unfinished() {
      return !!building || measuring
    },
    get movementMargin() {
      return movementMargin
    },
    get revealsPending() {
      return revealsPending
    },
  }
}
