import {
  getLevelElevations,
  type LevelNode,
  resolveLinkedLevelPrototype,
  sceneRegistry,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { useViewerEngine } from '../../components/viewer/viewer-island'
import { attachGeometryUploads } from '../../engine/geometry-uploads'
import { compiledStoreyGroups } from '../../lib/compiled-frame-sync'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { isIsolationActive } from '../../lib/isolation'
import { sectionActive } from '../../lib/section'
import { visualBudgetForCamera } from '../../lib/visual-lod'
import { lodShadow } from '../../lib/visual-lod-shadow'
import { xrayActive } from '../../lib/xray'
import useViewer from '../../store/use-viewer'
import { hasFloorCut } from './interior-cull/cull-view'
import { getItemPlaybackRevision } from './interior-cull/furnishings'
import { interiorCullSuspended, linkedCullGates } from './interior-cull/suspension'
import {
  createLinkedAuthoring,
  publishLinkedShadow,
  readAuthoringInputs,
  restLinkedAuthoring,
  trackLinkedAuthoring,
} from './linked-authoring-inputs'
import { locateEye, planEyeVisits } from './linked-level/eye-visits'
import { placementChecks } from './linked-level/placement-checks'
import { prototypeRevisions } from './linked-level/prototype-revisions'
import { collectPrototypeSnapshot } from './linked-level/prototype-snapshot'
import { templateFor } from './linked-level/prototype-template'
import { disposeProxyOwnedResources } from './linked-level/proxy-mesh'
import {
  findProxyTree,
  populateProxyGroups,
  rebuildProxyTree,
  releaseTrackedProxy,
} from './linked-level/proxy-tree'
import { disposePublished, publishGroups } from './linked-level/published-pools'
import type {
  LastSync,
  LinkedGroup,
  LinkedLevelSyncState,
  LinkedTemplate,
  PrivateParts,
  PrototypeSnapshot,
} from './linked-level/types'
import {
  bumpManagedLinkedProxy,
  clearManagedLinkedProxy,
  managedLinkedProxyVersions,
} from './linked-proxy-versions'
import { addStoreySource, removeStoreySource } from './linked-shadow-casters'
import { awaitsPrototype } from './prototype-wait'
import { shadowOnlyLevels } from './shadow-only-levels'
import { storeyPlannerFor } from './storey-plan-frame'

let cachedElevationsNodes: unknown
let cachedLevelElevations: ReturnType<typeof getLevelElevations> = new Map()

function readLevelElevations(nodes: Parameters<typeof getLevelElevations>[0]) {
  if (cachedElevationsNodes !== nodes) {
    cachedElevationsNodes = nodes
    cachedLevelElevations = getLevelElevations(nodes)
  }
  return cachedLevelElevations
}

let linkedProxyRevision = 0

/** Monotonic revision bumped whenever linked-level proxy geometry is populated, rebuilt, or removed. */
export function getLinkedProxyRevision(): number {
  return linkedProxyRevision
}

let linkedStructureRevision = 0
const proxyWorlds = new WeakMap<THREE.Object3D, THREE.Matrix4>()

/** Advances when linked storeys gain, lose or move geometry. Eye gates and tiers leave it alone. */
export function getLinkedStructureRevision(): number {
  return linkedStructureRevision
}

/** Per-frame share of the source watches. A moving eye leaves them less: it also visits storeys. */
const WATCH_SLICE_MS = 0.5
const MOVING_WATCH_SLICE_MS = 0.1

/** Imperative hosts can retain local wrappers when they own per-level presentation. */
export function createLinkedLevelSyncState(templates = false): LinkedLevelSyncState {
  const state: LinkedLevelSyncState = {
    templates,
    authoring: createLinkedAuthoring(),
    levels: new Map(),
    queue: [],
    view: 0,
    toggleHidden(visible) {
      for (const { hidden } of state.levels.values())
        for (const group of hidden) group.visible = visible
      for (const published of state.published.values()) published.updateVisibility()
    },
    epoch: 0,
    published: new Map(),
    signatures: new Map(),
    proxyRoots: new Map(),
    prototypes: new Map(),
    waits: new Map(),
  }
  return state
}

/**
 * Synchronize all linked levels' lightweight GPU proxy subtrees and apply distance-based
 * furniture culling. Pure imperative step called from `LinkedLevelSystem`'s `useFrame` (priority 5.5)
 * and directly testable without needing a full canvas.
 */
export function syncLinkedLevels(
  syncState: LinkedLevelSyncState,
  camera?: THREE.Camera | null,
  logicalHeight?: number,
  wake?: () => void,
  capture = false,
): boolean {
  const nodes = useScene.getState().nodes
  const viewerState = useViewer.getState()
  const levelIds = sceneRegistry.byType.level
  const captureActive = capture || interiorCullSuspended()
  const inputs = [
    nodes,
    sceneRegistry.revision,
    levelIds?.size,
    viewerState.geometryRevision,
    getItemPlaybackRevision(),
    viewerState.levelMode,
    viewerState.wallMode,
    viewerState.walkthroughMode,
    viewerState.walkthroughMovement,
    viewerState.isolatedZoneId,
    viewerState.showCeilingTops,
    viewerState.selection.levelId,
    viewerState.hoveredId,
    viewerState.hideLevelsAboveSelection,
    hasFloorCut(viewerState),
    sectionActive(viewerState),
    xrayActive(viewerState),
    isIsolationActive(),
    useDrawnOverrides.getState().overrides,
    useDrawnTransforms.getState().transforms,
    daylightUniforms.cameraOutside.value >= 0.5,
    syncState.templates,
    syncState.privateParts,
    camera,
    camera?.layers.mask,
    camera?.coordinateSystem,
    camera?.reversedDepth,
    camera && lodShadow(camera),
    camera instanceof THREE.PerspectiveCamera && camera.near,
    logicalHeight,
    ...viewerState.selection.selectedIds,
  ]
  if (camera) locateEye(camera)
  const last = syncState.last
  const sameInputs =
    last &&
    last.inputs.length === inputs.length &&
    inputs.every((value, i) => value === last.inputs[i])
  const cacheable = !captureActive && !syncState.privateParts?.size
  const samePlacementsAsLastFrame =
    last && cacheable && sameInputs && !last.placements.some((changed) => changed())
  trackLinkedAuthoring(
    syncState.authoring,
    readAuthoringInputs(nodes, viewerState, syncState.templates, syncState.privateParts),
  )
  const sameView =
    !!last &&
    (!camera ||
      (last.world.equals(camera.matrixWorld) && last.projection.equals(camera.projectionMatrix)))
  if (!sameInputs || !sameView) syncState.view++
  // Synchronous captures can release gates while the eye is still. Put those back at once.
  // Captures need every storey, and an edit shows complete in the frame it lands.
  const gatesReleased = [...syncState.levels.values()].some(
    ({ hidden, levelObj }) => hidden.size && !linkedCullGates.has(levelObj),
  )
  const sliceEye = !!syncState.sliced && !captureActive && !!sameInputs && !gatesReleased
  const watchMs = sameView ? WATCH_SLICE_MS : MOVING_WATCH_SLICE_MS
  const deadline = syncState.sliced && !captureActive ? performance.now() + watchMs : Infinity
  const structureIdle =
    samePlacementsAsLastFrame &&
    !gatesReleased &&
    ![...syncState.prototypes].some(([id, cached]) => {
      const groups = compiledStoreyGroups(id)
      return (
        (cached.root && prototypeRevisions.get(cached.root) !== cached.revision) ||
        groups.length !== cached.groups.length ||
        groups.some((group, i) => group !== cached.groups[i]) ||
        !cached.snapshot.watch.idle(deadline)
      )
    })
  // A resumable watch must not go to rest with part of an announced change unread.
  for (const { snapshot } of syncState.prototypes.values()) if (snapshot.watch.unread) wake?.()
  const eyeSettled =
    !syncState.queue.length &&
    ![...syncState.levels.values()].some(({ view }) => view !== syncState.view)
  if (structureIdle && eyeSettled) {
    // Retry deferred admissions while reusing storey visibility and matrices.
    if (camera && logicalHeight)
      for (const { visuals, proxyRoot } of syncState.levels.values())
        for (const { child, inView } of visuals)
          if (child.retryTier) {
            const prevVersion = child.installedVersion
            const prevVisible = child.visible
            child.update(camera, logicalHeight, inView)
            if (child.installedVersion !== prevVersion || child.visible !== prevVisible)
              bumpManagedLinkedProxy(proxyRoot)
          }
    let changed = false
    for (const group of syncState.published.values())
      if (group.sourceChanged(deadline) && group.updateVisibility()) changed = true
    if (changed) linkedProxyRevision++
    restLinkedAuthoring(syncState.authoring)
    return changed
  }

  const { distanceChanges, walkCamera, visitEyes } = planEyeVisits({
    syncState,
    camera,
    logicalHeight,
    nodes,
    viewerState,
    captureActive,
    sliceEye,
  })
  const commitLast = (placements: LastSync['placements']) => {
    syncState.last = {
      inputs,
      world: camera
        ? (last?.world ?? new THREE.Matrix4()).copy(camera.matrixWorld)
        : new THREE.Matrix4(),
      projection: camera
        ? (last?.projection ?? new THREE.Matrix4()).copy(camera.projectionMatrix)
        : new THREE.Matrix4(),
      placements,
    }
  }
  if (structureIdle && last) {
    // Only the eye moved: the storeys, their pools and their owners stand as published.
    if (!visitEyes()) wake?.()
    let changed = false
    for (const published of syncState.published.values())
      if (
        (distanceChanges.size || published.sourceChanged(deadline)) &&
        published.updateVisibility(distanceChanges)
      )
        changed = true
    if (changed) linkedProxyRevision++
    commitLast(last.placements)
    restLinkedAuthoring(syncState.authoring)
    return changed
  }
  syncState.last = undefined
  // A storey can have moved under a resting eye.
  syncState.view++
  const elevations = readLevelElevations(nodes)
  let structureChanged = false
  let boundsChanged = false
  let unfinished = false
  const activeLinkedIds = new Set<string>()
  const deferredPrototypes = new Set<string>()
  const activePrototypes = new Set<string>()
  const protoSnapshotCache = new Map<string, PrototypeSnapshot>()
  const groups = new Map<string, LinkedGroup>()
  const pool =
    syncState.templates &&
    !captureActive &&
    viewerState.isolatedZoneId === null &&
    !isIsolationActive() &&
    !xrayActive(viewerState)
  for (const levelId of levelIds ?? []) {
    const levelObj = sceneRegistry.nodes.get(levelId)
    const level = nodes[levelId as LevelNode['id']] as LevelNode | undefined
    if (!levelObj || level?.type !== 'level') continue

    const resolved = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
    if (!resolved) {
      if (releaseTrackedProxy(syncState, levelId, levelObj)) {
        structureChanged = true
      }
      continue
    }

    activeLinkedIds.add(levelId)
    const { prototype, rotationDeg, mirrorAxis } = resolved
    const prototypeBaseY = elevations.get(prototype.id)?.baseY ?? 0
    activePrototypes.add(prototype.id)
    if (deferredPrototypes.has(prototype.id)) continue
    let snapshot = protoSnapshotCache.get(prototype.id)
    if (!snapshot) {
      const protoObj = sceneRegistry.nodes.get(prototype.id)
      const compiledGroups = compiledStoreyGroups(prototype.id)
      const cached = syncState.prototypes.get(prototype.id)
      if (!cached && !captureActive && awaitsPrototype(syncState.waits, prototype.id, nodes)) {
        deferredPrototypes.add(prototype.id)
        continue
      }
      const revision = protoObj ? (prototypeRevisions.get(protoObj) ?? 0) : 0
      if (
        cached &&
        cached.root === protoObj &&
        (cached.nodes === nodes || !cached.snapshot.sourceNodesChanged(nodes)) &&
        cached.baseY === prototypeBaseY &&
        cached.revision === revision &&
        cached.groups.length === compiledGroups.length &&
        cached.groups.every((g, i) => g === compiledGroups[i]) &&
        ((sameInputs && cached.snapshot.watch.idle(deadline)) || !cached.snapshot.changed())
      ) {
        cached.nodes = nodes
        snapshot = cached.snapshot
      } else {
        if (protoObj) prototypeRevisions.set(protoObj, revision)
        snapshot = collectPrototypeSnapshot(
          protoObj,
          compiledGroups,
          prototypeBaseY,
          prototype,
          nodes,
        )
        snapshot.mergedPages = cached?.snapshot.mergedPages
        snapshot.watch.cursor = cached?.snapshot.watch.cursor ?? 0
        snapshot.version =
          cached?.snapshot.fingerprint === snapshot.fingerprint
            ? cached.snapshot.version
            : (cached?.snapshot.version ?? 0) + 1
        syncState.prototypes.set(prototype.id, {
          root: protoObj,
          groups: compiledGroups,
          nodes,
          revision,
          baseY: prototypeBaseY,
          snapshot,
        })
      }
      protoSnapshotCache.set(prototype.id, snapshot)
    }

    const parent = levelObj.parent
    const usePool = !!(
      pool &&
      parent &&
      !(shadowOnlyLevels.has(levelObj) && syncState.privateParts?.get(levelId)?.size) &&
      levelObj.renderOrder === 0 &&
      !('isClippingGroup' in levelObj)
    )
    let template: LinkedTemplate | undefined
    if (usePool) {
      try {
        template = templateFor(snapshot)
      } catch (error) {
        console.warn('Invalid linked template, keeping local draws', error)
        snapshot.template = {
          parts: [],
          bindings: new Map(),
          admitted: [],
          residual: snapshot.drawables,
        }
      }
    }
    const signature = `${prototype.id}:${rotationDeg}:${mirrorAxis}:${prototypeBaseY}:${snapshot.version}:${!!template?.parts.length}`
    let { proxyRoot, structureGroup, furnitureGroup } = findProxyTree(levelObj)
    let proxyMutated = false

    if (syncState.signatures.get(levelId) !== signature || !proxyRoot) {
      ;({ proxyRoot, structureGroup, furnitureGroup } = rebuildProxyTree({
        levelId,
        levelObj,
        resolved,
        prototypeBaseY,
        snapshot,
        drawables: template?.residual ?? snapshot.drawables,
        wake,
      }))
      syncState.signatures.set(levelId, signature)
      structureChanged = true
      proxyMutated = true
    }
    if (!managedLinkedProxyVersions.has(proxyRoot)) proxyMutated = true
    const tracked = syncState.proxyRoots.get(levelId)
    if (tracked && tracked !== proxyRoot) {
      clearManagedLinkedProxy(tracked)
      disposeProxyOwnedResources(tracked)
      tracked.removeFromParent()
    }
    syncState.proxyRoots.set(levelId, proxyRoot)

    if (structureGroup && template?.parts.length) {
      const build = (root: THREE.Group) => populateProxyGroups(template.admitted, root, root)
      const swapped = shadowOnlyLevels.has(levelObj)
        ? addStoreySource(structureGroup, build, disposeProxyOwnedResources)
        : removeStoreySource(structureGroup)
      if (swapped) proxyMutated = boundsChanged = true
    }

    proxyRoot.updateWorldMatrix(true, false)
    const world = proxyWorlds.get(proxyRoot)
    if (!world?.equals(proxyRoot.matrixWorld)) {
      proxyWorlds.set(proxyRoot, (world ?? new THREE.Matrix4()).copy(proxyRoot.matrixWorld))
      boundsChanged = true
    }
    if (structureGroup && furnitureGroup) {
      const entry = syncState.levels.get(levelId)
      const rebuilt = entry?.snapshot !== snapshot || entry.proxyRoot !== proxyRoot
      syncState.levels.set(levelId, {
        levelId,
        levelObj,
        level,
        snapshot,
        proxyRoot,
        structureGroup,
        furnitureGroup,
        // Rebuilt groups start revealed. Their own visit hides them again.
        view: rebuilt || proxyMutated ? -1 : entry.view,
        tier: entry?.tier,
        hidesDetails: !!entry && !rebuilt && entry.hidesDetails,
        hidden: entry && !rebuilt ? entry.hidden : new Set(),
        visuals: entry && !rebuilt ? entry.visuals : [],
      })
    }
    if (proxyMutated) bumpManagedLinkedProxy(proxyRoot)
    if (template?.parts.length && parent && structureGroup && furnitureGroup) {
      const key = `${prototype.id}/${parent.uuid}`
      let group = groups.get(key)
      if (!group) {
        group = {
          parent,
          prototypeId: prototype.id,
          buildingId: level.parentId ?? parent.uuid,
          snapshot,
          placements: [],
        }
        groups.set(key, group)
      }
      const detached = syncState.privateParts?.get(levelId)
      group.placements.push({
        levelId,
        detached: detached && [...detached].filter((key) => template.bindings.has(key)),
        root: proxyRoot,
        structure: structureGroup,
        furniture: furnitureGroup,
      })
    }
  }

  if (!visitEyes()) unfinished = true

  const {
    structureChanged: poolsChanged,
    visibilityChanged,
    republish,
  } = publishGroups(syncState, groups, camera, walkCamera, distanceChanges)
  if (poolsChanged) structureChanged = true

  for (const id of new Set([...syncState.signatures.keys(), ...syncState.proxyRoots.keys()])) {
    if (!activeLinkedIds.has(id)) {
      if (releaseTrackedProxy(syncState, id, sceneRegistry.nodes.get(id))) {
        structureChanged = true
      }
    }
  }

  for (const id of syncState.prototypes.keys())
    if (!activePrototypes.has(id)) syncState.prototypes.delete(id)
  // Nothing else may ask for the frame in which the wait ends.
  if (deferredPrototypes.size) wake?.()
  // Eye gates update resident slots and proxy branches in place. Only
  // publishing or retiring geometry changes the shadow owners here.
  const settled = !republish && !deferredPrototypes.size
  if (structureChanged) publishLinkedShadow(syncState.authoring, settled)
  else restLinkedAuthoring(syncState.authoring)
  if (structureChanged || visibilityChanged) linkedProxyRevision += 1
  if (structureChanged || boundsChanged) linkedStructureRevision += 1

  if (cacheable && settled) {
    // Include children published above in this tick's committed layout.
    commitLast(
      samePlacementsAsLastFrame && !structureChanged ? last.placements : placementChecks(syncState),
    )
  }
  if (unfinished || republish) wake?.()

  return structureChanged || visibilityChanged
}

export const LinkedLevelSystem = ({
  templates = true,
  privateParts,
}: {
  templates?: boolean
  privateParts?: PrivateParts
} = {}) => {
  const engine = useViewerEngine()
  const syncStateRef = useRef<LinkedLevelSyncState | null>(null)
  if (!syncStateRef.current) {
    syncStateRef.current = createLinkedLevelSyncState(templates)
  }

  useEffect(() => {
    const state = syncStateRef.current!
    return () => {
      state.last = undefined
      state.prototypes.clear()
      state.waits.clear()
      for (const group of state.published.values()) disposePublished(group)
      state.published.clear()
      for (const id of new Set([...state.proxyRoots.keys(), ...state.signatures.keys()])) {
        releaseTrackedProxy(state, id, sceneRegistry.nodes.get(id))
      }
    }
  }, [])

  // Priority 5.5: runs after LevelSystem (5) so level positions & visibility are settled,
  // and before Lights (6) and RoomIsolationSystem (6) so shadow bounds immediately include proxies.
  useFrame(({ camera, size, invalidate, gl, clock }) => {
    attachGeometryUploads(engine?.scene, gl)
    const state = Object.assign(syncStateRef.current!, { templates, privateParts, sliced: true })
    state.planStoreys = storeyPlannerFor(syncStateRef, clock.elapsedTime)
    const request = engine?.viewRequest
    const sync = () => syncLinkedLevels(state, camera, size.height, invalidate, !!request?.capture)
    // Sample every pose, including Walk frames with no requests. The first
    // stopped frame can then coalesce already loaded, repeated copies.
    const budget = visualBudgetForCamera(gl, clock.elapsedTime, camera)
    if (request?.pass === 'beauty' && !request.capture && !request.moving)
      budget.withLinkedCopies(sync)
    else sync()
  }, 5.5)

  return null
}
