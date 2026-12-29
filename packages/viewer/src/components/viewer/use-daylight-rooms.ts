'use client'

import {
  type AnyNode,
  type AnyNodeId,
  changedNodeKeys,
  findLevelAncestorId,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  ROOM_TYPES,
  sceneRegistry,
  subscribeLibraryMaterials,
  useDrawnOverrides,
  useDrawnTransforms,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { type RefObject, useCallback, useEffect, useRef } from 'react'
import { Box3, Matrix4, type Mesh, type MeshStandardMaterial, type Object3D, Vector3 } from 'three'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import { isViewObserved } from '../../engine/view-motion'
import { firstRoomBuildBudget } from '../../lib/daylight/build-budget'
import { evaluateDaylightBuildMotion } from '../../lib/daylight/build-motion'
import { resumedBuildBudget } from '../../lib/daylight/build-share'
import { scheduleDaylightTask } from '../../lib/daylight/build-task'
import { CameraPose } from '../../lib/daylight/camera-pose'
import { glazedFacade, usesDocumentRoomGeometry } from '../../lib/daylight/document-walls'
import { invalidateHistory } from '../../lib/daylight/frame-history'
import { syncLampEmitters, updateManagedSwitches } from '../../lib/daylight/lamp-emitters'
import {
  flagRoomGlass,
  observeRoomContainers,
  subscribeRoomMaterials,
} from '../../lib/daylight/material-events'
import { liveOpeningGlassRoots, syncOpeningGlassMaterials } from '../../lib/daylight/opening-glass'
import { RoomBakeBudget } from '../../lib/daylight/room-bake-budget'
import { DEFAULT_TEXTURE_LIMIT } from '../../lib/daylight/room-map'
import {
  bakedLevelObjects,
  bakedRoomScene,
  feedLamps,
  lampFeeds,
  lampGeometryKey,
  liveDoorOpenness,
  liveLevelObjects,
  liveRoomScene,
  liveRoomSceneSteps,
  restRoomLevels,
  restRoomOpening,
  subscribeLampFeeds,
} from '../../lib/daylight/room-scene'
import { daylightRooms } from '../../lib/daylight/rooms'
import {
  affectedRoomBounds,
  nodeRoomChanged,
  registeredRoomObjects,
  roomGeometryBusy,
} from '../../lib/daylight/scene-changes'
import { requestViewerFrame } from '../../lib/frame-demand'
import { isEdited, liveTransformEdits } from '../../lib/live-edits'
import { pendingPerfWork, scenePendingWork } from '../../lib/perf-pending-work'
import { worldBounds } from '../../lib/world-bounds'
import { useItemLightPool } from '../../store/use-item-light-pool'
import useViewer from '../../store/use-viewer'
import {
  subscribeNodeGeometryRebuilds,
  subscribeRoomGeometryInvalidations,
} from '../../systems/geometry/geometry-rebuild-notifications'
import { hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getPendingWallCount } from '../../systems/wall/wall-inputs'
import { subscribeWallRebuilds } from '../../systems/wall/wall-rebuild-notifications'
import {
  areDaylightProbesPending,
  EXTERIOR_NON_ROOM_TYPES,
  presented,
  resetRoomProbeStatus,
  selectedFocusLevel,
  useRoomProbes,
} from './use-room-probes'
import { useViewerEngine } from './viewer-island'

export { roomInputsChanged } from '../../lib/daylight/scene-changes'

/**
 * Furniture: what the rooms are built from (walls, slabs, ceilings, roofs, doors, windows,
 * zones) never includes it, so moving or placing it doesn't rebuild them (a rebuild casts
 * thousands of rays). A lamp among it is followed by its light's position instead.
 */
const FURNITURE_TYPES = new Set([
  'item',
  'procedural-item',
  'imported-mesh',
  'cabinet',
  'cabinet-module',
  'shelf',
])

export type SceneNodeChangeKind = 'none' | 'furniture' | 'structural'

/**
 * Classifies a `useScene` node diff into:
 * - `'none'`: no-op or exterior-only landscape/reference edit (never resets indoor room probes);
 * - `'furniture'`: furniture-only edit (invalidates only the affected room(s), not all rooms);
 * - `'structural'`: wall/slab/roof/opening/zone/level change (use the object footprint).
 */
export function classifySceneNodeChanges(
  next: Readonly<Record<string, { type: string } | undefined>>,
  previous: Readonly<Record<string, { type: string } | undefined>>,
  deferred?: ReadonlySet<string>,
  ids: Iterable<string> = changedNodeKeys(previous, next),
): { kind: SceneNodeChangeKind; changedIds: string[] } {
  const changedIds: string[] = []
  let kind: SceneNodeChangeKind = 'none'
  for (const id of ids) {
    if (deferred?.has(id)) continue
    const node = next[id]
    const before = previous[id]
    if (node === before || (node && before && onlyChildrenDiffer(node, before))) continue
    const type = (node ?? before)?.type ?? ''
    if (EXTERIOR_NON_ROOM_TYPES.has(type)) continue
    changedIds.push(id)
    if (!FURNITURE_TYPES.has(type) && !(deferred && (type === 'door' || type === 'window')))
      kind = 'structural'
    else if (kind === 'none') kind = 'furniture'
  }
  return { kind, changedIds }
}

type NodeWithPos = {
  type?: string
  parentId?: string | null
  position?: readonly [number, number, number]
}

function addRoomWithNeighbors(target: Set<number>, roomIndex: number) {
  if (roomIndex < 0 || roomIndex >= daylightRooms.rooms.length) return
  target.add(roomIndex)
  const room = daylightRooms.rooms[roomIndex]
  for (const portal of room?.portals ?? []) {
    if (portal.kind === 1 && portal.neighbor >= 0 && portal.neighbor < daylightRooms.rooms.length) {
      target.add(portal.neighbor)
    }
  }
  for (const opening of daylightRooms.openings) {
    if (opening.a === roomIndex && opening.b >= 0) target.add(opening.b)
    else if (opening.b === roomIndex && opening.a >= 0) target.add(opening.a)
  }
}

/**
 * Finds rooms touched by an edited surface or by either endpoint of a moved item.
 * Returns `null` if a node's world position cannot be determined (caller falls back to full reset).
 */
function affectedRoomsForNodes(
  ids: Iterable<string>,
  levelObjects: readonly (Object3D | undefined)[],
  next: Readonly<Record<string, NodeWithPos | undefined>>,
  previous: Readonly<Record<string, NodeWithPos | undefined>>,
): Set<number> | null {
  if (daylightRooms.rooms.length === 0) return new Set()
  const rooms = new Set<number>()
  const probe = new Vector3()
  const levelPosition = new Vector3()
  const levelOf = (id: string) =>
    findLevelAncestorId(id as AnyNodeId, next as Record<string, AnyNode>) ??
    findLevelAncestorId(id as AnyNodeId, previous as Record<string, AnyNode>)
  const offsetY = (id: string, object: Object3D) => {
    // A compiled node hangs beside its storey, not under it.
    const storey = object.userData.compilerStandIn
      ? sceneRegistry.nodes.get(levelOf(id) ?? '')
      : undefined
    for (let parent: Object3D | null = storey ?? object; parent; parent = parent.parent) {
      const index = levelObjects.indexOf(parent)
      const level = daylightRooms.levels[index]
      if (level) return parent.getWorldPosition(levelPosition).y - level.y
    }
    return 0
  }
  for (const id of ids) {
    let resolved = false
    const object = sceneRegistry.nodes.get(id)
    if (object) {
      const type = (next[id] ?? previous[id])?.type
      if (!FURNITURE_TYPES.has(type ?? '')) {
        const bounds = worldBounds(object)
        if (!bounds.isEmpty()) {
          bounds.expandByScalar(0.35)
          const offset = offsetY(id, object)
          bounds.min.y -= offset
          bounds.max.y -= offset
          daylightRooms.rooms.forEach((room, i) => {
            if (room.bounds.intersectsBox(bounds)) addRoomWithNeighbors(rooms, i)
          })
          resolved = true
        }
      } else {
        object.getWorldPosition(probe)
        probe.y -= offsetY(id, object)
        addRoomWithNeighbors(rooms, daylightRooms.roomAt(probe))
        resolved = true
      }
    }
    for (const record of [next[id], previous[id]]) {
      if (!record?.position) continue
      const parentObj = record.parentId ? sceneRegistry.nodes.get(record.parentId) : undefined
      if (record.parentId && parentObj) {
        probe.set(record.position[0], record.position[1], record.position[2])
        parentObj.localToWorld(probe)
        probe.y -= offsetY(record.parentId, parentObj)
        addRoomWithNeighbors(rooms, daylightRooms.roomAt(probe))
        resolved = true
      }
    }
    if (!resolved) {
      const zone = daylightRooms.rooms.findIndex((room) => room.zone.id === id)
      if (zone < 0) return null
      addRoomWithNeighbors(rooms, zone)
    }
  }
  return rooms
}

function onlyChildrenDiffer(a: object, b: object): boolean {
  const x = a as Record<string, unknown>
  const y = b as Record<string, unknown>
  for (const key in x) if (key !== 'children' && x[key] !== y[key]) return false
  for (const key in y) if (key !== 'children' && !(key in x)) return false
  return true
}

// A demand loop can stop on the last moving frame. Recheck even without another frame.
const MOTION_RETRY_MS = 100

/**
 * Every tick derives readiness from the affected rooms' current covers, mesh-path walls
 * and openings, and document walls sharing their miter junctions. Notifications only wake
 * that check; nothing records or satisfies a wait. Edits widen the rooms and reset the 2 s
 * cap. A producer frame and stable previews precede snapshots, and any restart cancels
 * even a finished snapshot before it can publish. Appearance changes only refresh materials.
 */
export function useDaylightRooms(skyRevision?: RefObject<number>) {
  const scene = useThree((s) => s.scene)
  const gl = useThree((s) => s.gl)
  const camera = useThree((s) => s.camera)
  const engine = useViewerEngine()
  const probeVersion = useRef(0)
  const wake = useRef<() => void>(() => {})
  const tick = useRef<(frame: boolean) => number | null>(() => null)
  const pendingRef = useRef<ReturnType<typeof pendingPerfWork> | null>(null)
  pendingRef.current ??= pendingPerfWork('daylight-rooms', { frames: false })
  const pending = pendingRef.current
  const state = useRef({
    /** Cached prioritized room order for progressive GI & PMREM bakes. */
    orderCacheKey: '',
    budget: new RoomBakeBudget(),
    preferPMREM: true,
    /** Probes were published since the last frame that showed them whole. */
    unseen: false,
    skyRevision: skyRevision?.current ?? 0,
    order: [] as number[],
    cameraWorld: new Matrix4(),
    projection: new Matrix4(),
    levelsMoved: false,
    rebuild: null as { rooms: Box3[] | undefined; startedAt: number } | null,
    version: 0,
    frameVersion: -1,
    producerFrame: false,
    navigating: false,
    collection: null as ReturnType<typeof liveRoomSceneSteps> | null,
    navigationUntil: 0,
    pausedForMotion: false,
    /** When the build last yielded with more to do at once. */
    yieldedAt: 0,
    job: null as (ReturnType<typeof daylightRooms.prepare> & { finished: boolean }) | null,
    heights: new WeakMap<Object3D, number>(),
    wheelUntil: 0,
    pointers: new Set<number>(),
    pose: new CameraPose(),
    committed: null as { live: boolean; levelObjects: (Object3D | undefined)[] } | null,
    building: null as { live: boolean; levelObjects: (Object3D | undefined)[] } | null,
    live: true,
    bakedRoot: null as Object3D | null,
    levelObjects: [] as (Object3D | undefined)[],
    registry: -1,
    objects: new Map<string, Object3D>(),
    refresh: true,
    emittersDirty: true,
    emittersSynced: false,
    lampKey: lampGeometryKey(),
    documentWallIds: new Set<string>(),
    doorInputs: null as { nodes: object; doors: object; portals: object; live: boolean } | null,
    moving: false,
    movingIds: new Set<string>(),
  })
  const capture = useRoomProbes(state, probeVersion, skyRevision)
  const restartSnapshot = useCallback(
    (producerCompleted = false) => {
      const s = state.current
      if (!producerCompleted) {
        s.version++
        s.producerFrame = false
      }
      s.collection = null
      s.job?.cancel()
      s.job = null
      s.pausedForMotion = false
      s.refresh = true
      requestViewerFrame('daylight-readiness')
      pending.set(true)
      wake.current()
    },
    [pending],
  )
  const invalidate = useCallback(
    (
      ids?: Iterable<string>,
      producerCompleted = false,
      previous?: Readonly<Record<string, AnyNode>>,
    ) => {
      const s = state.current
      const rooms = affectedRoomBounds(ids ? new Set(ids) : undefined, previous)
      s.rebuild = {
        rooms: s.rebuild ? widenRooms(s.rebuild.rooms, rooms) : rooms,
        startedAt: performance.now(),
      }
      restartSnapshot(producerCompleted)
    },
    [restartSnapshot],
  )
  const fail = useCallback(
    (error: unknown) => {
      const s = state.current
      s.collection = null
      s.job?.cancel()
      s.job = null
      s.rebuild = null
      pending.set(false)
      console.error(
        '[daylight] Room build failed; retaining previous lighting until the next edit',
        error,
      )
    },
    [pending],
  )
  useEffect(() => {
    let cancel: (() => void) | null = null
    let active = true
    let running = false
    let retry = false
    const schedule = (delay = 0) => {
      if (!active || cancel) return
      retry = delay > 0
      cancel = scheduleDaylightTask(() => {
        cancel = null
        running = true
        const delay = tick.current(false)
        running = false
        if (delay !== null) schedule(delay)
      }, delay)
    }
    wake.current = () => {
      // The next task already sees all writes in this turn. Repeated producer notices must
      // neither scan dirty geometry nor push that task back: reposting it behind the next
      // long render can postpone the first slice indefinitely on a busy scene.
      if (running || (cancel && !retry)) return
      // Preserve the retry while producers are busy. Only readiness can preempt it.
      const s = state.current
      // An empty scene may commit before the document and its structural producers mount.
      const initialBuildBusy =
        (!s.committed || daylightRooms.rooms.length === 0) &&
        (getPendingWallCount() > 0 || hasPendingRoofMerges())
      if (
        cancel &&
        s.rebuild &&
        (s.moving ||
          (performance.now() - s.rebuild.startedAt < 2000 &&
            (roomGeometryBusy(s.rebuild.rooms) || initialBuildBusy)))
      )
        return
      cancel?.()
      cancel = null
      schedule()
    }
    return () => {
      active = false
      cancel?.()
      wake.current = () => {}
    }
  }, [])
  useEffect(() => {
    const materialsChanged = () => {
      if (state.current.rebuild && !state.current.job) wake.current()
      if (state.current.emittersDirty) return
      state.current.emittersDirty = true
      requestViewerFrame('daylight-materials')
    }
    const lampsChanged = () => {
      materialsChanged()
      const key = lampGeometryKey()
      if (key === state.current.lampKey) return
      state.current.lampKey = key
      invalidate([])
    }
    const transientChanged = () => {
      const nodes = useScene.document.retainedView().nodes
      const lampIds = lampNodeIds()
      const movingIds = new Set<string>()
      for (const [id, patch] of useDrawnOverrides.getState().overrides) {
        const node = nodes[id as keyof typeof nodes]
        if (node && nodeRoomChanged({ ...node, ...patch }, node, lampIds.has(id))) {
          movingIds.add(id)
          if (node.parentId && (isNativeDoor(node) || isNativeWindow(node)))
            movingIds.add(node.parentId)
        }
      }
      for (const id of useDrawnTransforms.getState().transforms.keys()) {
        if (!isEdited(id)) continue
        const node = nodes[id as keyof typeof nodes]
        if (node && nodeRoomChanged(undefined, node, lampIds.has(id))) {
          movingIds.add(id)
          if (node.parentId && (isNativeDoor(node) || isNativeWindow(node)))
            movingIds.add(node.parentId)
        }
      }
      if (movingIds.size || state.current.moving)
        invalidate(new Set([...movingIds, ...state.current.movingIds]))
      state.current.movingIds = movingIds
      state.current.moving = movingIds.size > 0
      if (state.current.rebuild && !state.current.job) wake.current()
    }
    const geometryRebuilt = (id: string, roomShape = true) => {
      const s = state.current
      const { nodes } = useScene.document.retainedView()
      const node = nodes[id as keyof typeof nodes]
      const documentGeometry =
        (isNativeWall(node) || isNativeDoor(node) || isNativeWindow(node)) &&
        usesDocumentRoomGeometry(node, nodes)
      // A removed cutter can switch a previously sampled mesh wall back to document inputs.
      const wasDocumentGeometry = s.documentWallIds.has(
        isNativeWall(node) ? id : (node?.parentId ?? ''),
      )
      if (
        !(documentGeometry && wasDocumentGeometry) &&
        roomShape &&
        node &&
        ROOM_TYPES.has(node.type)
      ) {
        const ids = [id]
        if ((isNativeDoor(node) || isNativeWindow(node)) && node.parentId) ids.push(node.parentId)
        const initialHydrationPending =
          (!s.committed || daylightRooms.rooms.length === 0) &&
          Boolean(s.rebuild) &&
          !s.job &&
          !s.collection &&
          (roomGeometryBusy(s.rebuild!.rooms) ||
            getPendingWallCount() > 0 ||
            hasPendingRoofMerges())
        if (initialHydrationPending) {
          s.rebuild!.rooms = widenRooms(s.rebuild!.rooms, affectedRoomBounds(new Set(ids)))
        } else if (
          !s.rebuild ||
          s.job ||
          s.collection ||
          performance.now() - s.rebuild.startedAt >= 2000
        ) {
          invalidate(ids, true)
        } else {
          s.rebuild.rooms = widenRooms(s.rebuild.rooms, affectedRoomBounds(new Set(ids)))
        }
      }
      if (s.rebuild) wake.current()
      materialsChanged()
    }
    const invalidateProbes = (
      next: ReturnType<typeof useScene.getState>,
      previous: ReturnType<typeof useScene.getState>,
      deferred: ReadonlySet<string>,
      ids: Iterable<string>,
    ) => {
      const change = classifySceneNodeChanges(next.nodes, previous.nodes, deferred, ids)
      if (change.kind === 'none') return
      const affected = affectedRoomsForNodes(
        change.changedIds,
        state.current.committed?.levelObjects ?? [],
        next.nodes as Record<string, NodeWithPos | undefined>,
        previous.nodes as Record<string, NodeWithPos | undefined>,
      )
      if (affected === null) {
        daylightRooms.resetGI()
        capture.current?.invalidateRooms(daylightRooms.rooms.map((_, i) => i))
        return
      }
      if (affected.size === 0) return
      daylightRooms.resetGI(affected)
      capture.current?.invalidateRooms(affected)
    }
    const resumeAfterInput = () => {
      if (state.current.pausedForMotion) wake.current()
      if (areDaylightProbesPending()) requestViewerFrame('daylight-probes')
    }
    const stops = [
      scenePendingWork.subscribe(() => {
        if (!scenePendingWork.size && areDaylightProbesPending())
          requestViewerFrame('daylight-probes')
      }),
      useScene.subscribeChanges((next, previous, ids) => {
        if (state.current.rebuild && !state.current.job) wake.current()
        if (next.nodes !== previous.nodes || next.materials !== previous.materials)
          materialsChanged()
        if (next.nodes !== previous.nodes) {
          const lamps = lampNodeIds()
          const changed = new Set<string>()
          const deferred = new Set<string>()
          for (const id of ids) {
            const node = next.nodes[id as keyof typeof next.nodes]
            const before = previous.nodes[id as keyof typeof previous.nodes]
            // Most finish edits are cosmetic. Changing facade transmission alters the portals.
            if (
              !nodeRoomChanged(node, before, lamps.has(id)) &&
              glazedFacade(node) === glazedFacade(before)
            )
              continue
            changed.add(id)
            // The sliced snapshot compares old/new lamp inputs and actual geometry
            // footprints for these edits, including the opening's rebuilt host wall.
            deferred.add(id)
            // Opening edits also rebuild their host aperture.
            if ((isNativeWindow(node) || isNativeDoor(node)) && node.parentId)
              changed.add(node.parentId)
            if ((isNativeWindow(before) || isNativeDoor(before)) && before.parentId)
              changed.add(before.parentId)
          }
          invalidateProbes(next, previous, deferred, ids)
          if (changed.size) invalidate(changed, false, previous.nodes)
        }
      }),
      useDrawnOverrides.subscribe(transientChanged),
      useDrawnTransforms.subscribe(transientChanged),
      subscribeLampFeeds(lampsChanged),
      useItemLightPool.subscribe((next, previous) => {
        if (next.registrations !== previous.registrations) lampsChanged()
      }),
      subscribeRoomMaterials(materialsChanged),
      subscribeLibraryMaterials(materialsChanged),
      subscribeNodeGeometryRebuilds(geometryRebuilt),
      subscribeWallRebuilds(geometryRebuilt),
      subscribeRoomGeometryInvalidations((id) => {
        const node =
          useScene.document.retainedView().nodes[
            id as keyof ReturnType<typeof useScene.getState>['nodes']
          ]
        if (node && ROOM_TYPES.has(node.type)) invalidate([id])
      }),
      useViewer.subscribe((next, previous) => {
        if (
          (previous.cameraDragging && !next.cameraDragging) ||
          (previous.inputDragging && !next.inputDragging)
        )
          resumeAfterInput()
        if (
          next.geometryRevision !== previous.geometryRevision ||
          next.textures !== previous.textures ||
          next.shading !== previous.shading ||
          next.colorPreset !== previous.colorPreset ||
          next.sceneTheme !== previous.sceneTheme
        )
          materialsChanged()
      }),
    ]
    const stopContainers = observeRoomContainers(scene, (child) => {
      // Helpers and gizmos carry no room inputs. Live structure is owned by the registry;
      // imported item subtrees can carry export tags without being building containers.
      let relevant = false
      // Walk children directly: this runs inside a `childadded` dispatch, and `traverse` on a
      // compiler stand-in materializes proxies. That nested `add` clears three's shared event
      // `child` for the listeners after this one. Compiled pages are observed on their own.
      const visit = (object: Object3D) => {
        if (
          (object as Object3D & { isMesh?: boolean }).isMesh &&
          (object.userData.slotId === 'glass' || hasEmission(object))
        )
          relevant = true
        if (!(sceneRegistry.byType.zone?.size ?? 0) && ROOM_TYPES.has(object.userData.kind)) {
          relevant = true
          invalidate()
        }
        for (const next of object.children) visit(next)
      }
      visit(child)
      if (relevant) materialsChanged()
    })
    const down = (event: PointerEvent) => state.current.pointers.add(event.pointerId)
    const up = (event: PointerEvent) => {
      const s = state.current
      if (s.pointers.delete(event.pointerId) && !s.pointers.size) resumeAfterInput()
    }
    const clearInput = () => {
      const s = state.current
      s.pointers.clear()
      s.navigating = false
      s.navigationUntil = 0
      s.wheelUntil = 0
      resumeAfterInput()
    }
    const wheel = () => {
      state.current.wheelUntil = performance.now() + 100
    }
    const canvas = (gl as { domElement?: HTMLElement }).domElement
    canvas?.addEventListener?.('pointerdown', down)
    canvas?.addEventListener?.('wheel', wheel, { passive: true })
    globalThis.addEventListener?.('pointerup', up, true)
    globalThis.addEventListener?.('pointercancel', up, true)
    globalThis.addEventListener?.('blur', clearInput)
    globalThis.document?.addEventListener?.('visibilitychange', clearInput)
    globalThis.document?.addEventListener?.('pointerlockchange', clearInput)
    invalidate()
    return () => {
      canvas?.removeEventListener?.('pointerdown', down)
      canvas?.removeEventListener?.('wheel', wheel)
      globalThis.removeEventListener?.('pointerup', up, true)
      globalThis.removeEventListener?.('pointercancel', up, true)
      globalThis.removeEventListener?.('blur', clearInput)
      globalThis.document?.removeEventListener?.('visibilitychange', clearInput)
      globalThis.document?.removeEventListener?.('pointerlockchange', clearInput)
      daylightRooms.resetGI()
      stopContainers()
      for (const stop of stops) stop()
      state.current.collection = null
      state.current.job?.cancel()
      state.current.rebuild = null
      pending.set(false)
      resetRoomProbeStatus()
    }
  }, [scene, gl, pending, invalidate, capture])

  // Publish before atmosphere metering and every render consumer. Tasks only stage results.
  useFrame(({ camera: frameCamera }) => {
    // Keep cameraY live before the room build commits so remounted views (e.g. orbit -> preview)
    // sharing the singleton `daylightRooms` never evaluate `openToSky` from a stale orbit height.
    daylightRooms.cameraY.value = frameCamera.position.y
    const s = state.current
    s.budget.beginFrame(performance.now())
    s.frameVersion = s.version
    if (!s.job?.finished) return
    tick.current(true)
    if (!s.job?.finished) return
    try {
      daylightRooms.setDoorOpenness(s.building!.live ? liveDoorOpenness : null)
      const previousRooms = daylightRooms.rooms
      const affected = s.job.commit()
      invalidateHistory(frameCamera, 'rooms')
      if (affected) {
        capture.current?.adoptRooms(previousRooms, daylightRooms.rooms)
        capture.current?.invalidateRooms(affected)
      } else probeVersion.current++
      s.orderCacheKey = ''
      s.committed = s.building!
      s.building = null
      s.job = null
      s.rebuild = null
      present()
      pending.set(false)
    } catch (error) {
      fail(error)
    }
  }, -100)

  tick.current = (frame) => {
    const s = state.current
    const taskStartedAt = performance.now()
    try {
      const lampDefault = useInteractive.getState().lampDefault
      if (s.registry !== sceneRegistry.revision) {
        const objects = registeredRoomObjects()
        // A material remount under an existing semantic id is not a room edit.
        if (
          objects.size !== s.objects.size ||
          [...objects.keys()].some((id) => !s.objects.has(id))
        ) {
          if (
            (!s.committed || daylightRooms.rooms.length === 0) &&
            s.rebuild &&
            !s.job &&
            !s.collection
          ) {
            // During initial hydration, keep the single pending initial build and backoff
            // window intact rather than restarting snapshots for each mounting node.
            s.rebuild.rooms = widenRooms(
              s.rebuild.rooms,
              affectedRoomBounds(new Set([...s.objects.keys(), ...objects.keys()])),
            )
            s.version++
            s.producerFrame = false
          } else {
            invalidate(new Set([...s.objects.keys(), ...objects.keys()]))
          }
        }
        s.objects = objects
        s.registry = sceneRegistry.revision
        s.refresh = true
        s.emittersDirty = true
      }
      if (s.refresh) {
        s.live = (sceneRegistry.byType.zone?.size ?? 0) > 0
        s.bakedRoot = s.live ? null : findBakedRoot(scene)
        s.levelObjects = s.live ? liveLevelObjects() : bakedLevelObjects(s.bakedRoot)
        s.refresh = false
      }
      const viewer = useViewer.getState()
      // Between two frames a rig may hold the camera elsewhere than where it is drawn.
      const cameraMoved = (frame || !isViewObserved()) && s.pose.moved(camera)
      // Walk, keyboard pan and damping all change the pose. Even a slow moving
      // frame blocks the next task. A stationary frame can resume immediately.
      if (frame) {
        s.navigating = cameraMoved
        if (!cameraMoved) s.navigationUntil = 0
      } else if (cameraMoved || s.navigating) {
        s.navigating = false
        s.navigationUntil = taskStartedAt + MOTION_RETRY_MS
      }
      const initialBuild = !s.committed || daylightRooms.rooms.length === 0
      const { navigating, pauseBuild, viewMoving } = evaluateDaylightBuildMotion({
        cameraDragging: viewer.cameraDragging,
        pointersActive: s.pointers.size > 0,
        wheelActive: taskStartedAt < s.wheelUntil,
        poseMoving: s.navigating || taskStartedAt < s.navigationUntil,
        initialBuild,
      })
      if (s.emittersDirty && (!s.emittersSynced || !navigating)) {
        flagRoomGlass(scene)
        if (s.live && (!s.rebuild || s.job)) syncOpeningGlassMaterials(liveOpeningGlassRoots())
        syncLampEmitters()
        s.emittersDirty = false
        s.emittersSynced = true
      }
      if (s.pausedForMotion && !pauseBuild) {
        s.pausedForMotion = false
        if (frame && s.job) wake.current()
      }
      const interacting = viewer.inputDragging || s.moving || liveTransformEdits() > 0
      // Only rendered producer frames may observe level motion. Task observations must not
      // consume it and mistake two checks between animation frames for a stable level.
      if (frame) {
        let levelsMoved = false
        for (const object of s.levelObjects) {
          if (!object) continue
          const y = object.getWorldPosition(scratch).y
          if (!s.heights.has(object) || Math.abs(y - s.heights.get(object)!) > 1e-4)
            levelsMoved = true
          s.heights.set(object, y)
        }
        s.levelsMoved = levelsMoved
        if (levelsMoved && s.rebuild) restartSnapshot()
      }
      if ((s.job || s.collection) && s.moving) restartSnapshot()
      const initialBuildBusy = initialBuild && (getPendingWallCount() > 0 || hasPendingRoofMerges())
      if (
        s.rebuild &&
        performance.now() - s.rebuild.startedAt < 2000 &&
        (initialBuildBusy || roomGeometryBusy(s.rebuild.rooms))
      ) {
        if (s.job || s.collection) restartSnapshot(true)
        if (!frame) return 100
      }
      let nextTask: number | null = null
      if (!frame && s.rebuild && !s.job) {
        if (!s.producerFrame) return null
        if (s.moving) return 100
      }
      if (!frame && s.rebuild && !s.job?.finished) {
        // advance(0) still runs an atomic step. Keep the staged snapshot intact
        // and yield before even assembling the scene while the camera is busy.
        if (pauseBuild) {
          s.pausedForMotion = true
          s.yieldedAt = 0
          // The view settles by being drawn. On demand, nothing else draws it after the last move.
          if (viewMoving) requestViewerFrame('daylight-readiness')
          return MOTION_RETRY_MS
        }
        // Assembly, input collection and copying share one task deadline. Rest the levels
        // once and reserve the pose cost again for restoring presentation before yielding.
        if (!s.job) s.lampKey = lampGeometryKey()
        const poseStartedAt = performance.now()
        const restore =
          !s.job || s.job.needsLevelPose
            ? restRoomLevels(s.live, s.bakedRoot, s.levelObjects)
            : null
        const restoreBudget = performance.now() - poseStartedAt
        let ready = false
        try {
          let budget = resumedBuildBudget(s.yieldedAt ? taskStartedAt - s.yieldedAt : 0)
          s.yieldedAt = 0
          const preparing = !s.job
          if (!s.job) {
            let input
            if (s.live && (s.collection || useScene.document.nodeCount > 512)) {
              s.collection ??= liveRoomSceneSteps(lampDefault)
              let progress = s.collection.next()
              while (
                !progress.done &&
                performance.now() - taskStartedAt + restoreBudget < (interacting ? 3 : budget)
              )
                progress = s.collection.next()
              if (!progress.done) {
                s.yieldedAt = performance.now()
                return 0
              }
              input = progress.value
              s.collection = null
            } else
              input = s.live
                ? liveRoomScene(lampDefault)
                : s.bakedRoot
                  ? bakedRoomScene(s.bakedRoot, lampDefault)
                  : null
            syncOpeningGlassMaterials(input?.openings ?? [])
            s.documentWallIds = new Set(input?.documentWalls?.map((wall) => wall.id))
            budget = input && !interacting && !navigating ? firstRoomBuildBudget(input) : 8
            s.building = { live: s.live, levelObjects: [...s.levelObjects] }
            daylightRooms.map.textureLimit = textureLimit(gl)
            s.job = Object.assign(
              daylightRooms.prepare(
                input ?? {
                  bounds: emptyBounds,
                  levels: [],
                  zones: [],
                  covers: [],
                  walls: [],
                  openings: [],
                  lamps: feedLamps(),
                  virtualLampsOn: lampDefault,
                },
                { sliced: true, restOpening: s.live ? restRoomOpening : undefined },
              ),
              { finished: false },
            )
          }
          const remaining =
            (interacting ? 3 : budget) - (performance.now() - taskStartedAt) - restoreBudget
          // advance always executes at least one atomic step, even with a zero budget.
          if (remaining > 0 || !preparing) ready = s.job.advance(Math.max(0, remaining))
        } finally {
          restore?.()
        }
        // A resting engine may render synchronously when requested. Never publish while
        // the live scene is still in the temporary assembled pose used by the snapshot.
        if (ready) {
          s.job!.finished = true
          requestViewerFrame('daylight-commit')
        } else {
          s.yieldedAt = performance.now()
          nextTask = 0
        }
      }
      pending.set(!!s.rebuild)
      if (frame) present()
      return nextTask
    } catch (error) {
      fail(error)
      return null
    }
  }

  function present() {
    const s = state.current
    if (!s.committed) return
    const levels = daylightRooms.levels
    const presentedLevels = s.committed.levelObjects
    const offsets = presentedLevels.map((object, index) =>
      object ? object.getWorldPosition(scratch).y - (levels[index]?.y ?? 0) : 0,
    )
    const shown = presentedLevels.map((object) => !!object && presented(object))
    const focus = selectedFocusLevel()
    daylightRooms.setLevelPresentation(
      offsets,
      shown,
      presentedLevels.map((object) => !!object && object === focus),
    )
    daylightRooms.cameraY.value = camera.position.y
    const lampDefault = useInteractive.getState().lampDefault
    // Lamp switches (fed lamps by key; virtual lamps follow the time-of-day default) and doors.
    const lit = litFeedKeys()
    updateManagedSwitches(lit)
    const affected = new Set<number>()
    if (
      daylightRooms.setLampStates(
        (lamp) => (lamp.itemId ? lit.has(lamp.itemId) : lampDefault),
        affected,
      )
    ) {
      syncLampEmitters()
      invalidateHistory(camera, 'lighting')
    }
    // liveDoorOpenness reads only the immutable authored nodes and transient door
    // states. A new portal list also needs every gain, even at the same revision.
    const nodes = useScene.document.retainedView().nodes
    const doors = useInteractive.getState().doors
    const { portals } = daylightRooms
    const { live } = s.committed
    const previous = s.doorInputs
    if (
      !previous ||
      portals !== previous.portals ||
      live !== previous.live ||
      (live && (doors !== previous.doors || nodes !== previous.nodes))
    ) {
      daylightRooms.updateDoors(live ? liveDoorOpenness : null, affected)
      s.doorInputs = { nodes, doors, portals, live }
    }
    if (affected.size) capture.current?.invalidateRooms(affected)
  }

  // Producers finish at priorities 3–5. Keep presentation and registry checks on frames too.
  useFrame(({ camera: frameCamera }) => {
    daylightRooms.cameraY.value = frameCamera.position.y
    tick.current(true)
    const s = state.current
    if (s.frameVersion === s.version) s.producerFrame = true
    if (
      (s.collection || (s.job && !s.job.finished)) &&
      !s.pausedForMotion &&
      !s.moving &&
      !s.navigating &&
      !s.pointers.size &&
      !daylightRooms.rooms.length &&
      !useViewer.getState().walkthroughMode &&
      !useViewer.getState().inputDragging
    )
      engine?.frameBudget?.deferInitialPresentation()
    if (s.rebuild && !s.job && s.producerFrame && !s.pausedForMotion) wake.current()
  }, 7)
}

/** An edit can widen a request, never forget rooms whose old geometry is still pending. */
function widenRooms(a: Box3[] | undefined, b: Box3[] | undefined): Box3[] | undefined {
  if (!a || !b) return undefined
  return [...a, ...b.filter((room) => !a.some((existing) => existing.equals(room)))]
}

function lampNodeIds(): Set<string> {
  const ids = new Set<string>()
  for (const feed of lampFeeds)
    for (const light of feed.lights()) {
      if (light.nodeId) ids.add(light.nodeId)
      const id = light.object ? sceneRegistry.mountedId(light.object) : undefined
      if (id) ids.add(id)
    }
  // A lamp attached to another item follows that item's placement too.
  const nodes = useScene.document.retainedView().nodes
  for (const id of ids) {
    const parentId = nodes[id as keyof typeof nodes]?.parentId
    if (parentId && !ids.has(parentId) && nodes[parentId as keyof typeof nodes]?.type !== 'site')
      ids.add(parentId)
  }
  return ids
}

const emptyBounds = new Box3()
const scratch = new Vector3()

function litFeedKeys(): Set<string> {
  const lit = new Set<string>()
  for (const feed of lampFeeds)
    for (const light of feed.lights()) if (feed.intensity(light) > 0) lit.add(light.key)
  return lit
}

/** The baked artifact's root (the first object carrying export identities), if any. */
function findBakedRoot(scene: Object3D): Object3D | null {
  let found: Object3D | null = null
  // Compiled stand-ins are live nodes, never baked identities: skip them unmaterialized.
  traverseCompiled(
    scene,
    (object) => {
      if (found) return
      const kind = (object.userData as { kind?: string }).kind
      if (kind === 'site' || kind === 'building' || kind === 'level')
        found = object.parent ?? object
    },
    () => {},
  )
  return found
}

/** The device's largest 2D texture side (WebGPU device limits, or the WebGL context's). */
function textureLimit(gl: unknown): number {
  const backend = (gl as { backend?: { device?: GPUDevice; gl?: WebGL2RenderingContext } }).backend
  const limit =
    backend?.device?.limits?.maxTextureDimension2D ??
    (backend?.gl?.getParameter(backend.gl.MAX_TEXTURE_SIZE) as number | undefined)
  return limit && limit > 0 ? limit : DEFAULT_TEXTURE_LIMIT
}

function hasEmission(object: Object3D): boolean {
  const material = (object as Mesh).material
  return (Array.isArray(material) ? material : [material]).some((material) => {
    const emission = (material as MeshStandardMaterial | undefined)?.emissive
    return emission && (emission.r > 0 || emission.g > 0 || emission.b > 0)
  })
}
