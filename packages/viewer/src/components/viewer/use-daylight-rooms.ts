'use client'

import {
  changedNodeKeys,
  getSceneHistoryPauseDepth,
  ROOM_TYPES,
  sceneRegistry,
  subscribeLibraryMaterials,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { type RefObject, useCallback, useEffect, useMemo, useRef } from 'react'
import {
  Box3,
  Matrix4,
  type Mesh,
  type MeshStandardMaterial,
  type Object3D,
  Quaternion,
  Vector3,
} from 'three'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import { firstRoomBuildBudget } from '../../lib/daylight/build-budget'
import { scheduleDaylightTask } from '../../lib/daylight/build-task'
import { usesDocumentRoomGeometry } from '../../lib/daylight/document-walls'
import {
  flagRoomGlass,
  observeRoomContainers,
  subscribeRoomMaterials,
} from '../../lib/daylight/material-events'
import { RoomBakeBudget } from '../../lib/daylight/room-bake-budget'
import { DEFAULT_TEXTURE_LIMIT } from '../../lib/daylight/room-map'
import {
  bakedLevelObjects,
  bakedRoomScene,
  feedLamps,
  glazedFacade,
  lampFeeds,
  lampGeometryKey,
  liveDoorOpenness,
  liveLevelObjects,
  liveRoomScene,
  presentFacadeGlass,
  restRoomLevels,
  restRoomOpening,
  subscribeLampFeeds,
  syncLampEmitters,
  syncOpeningGlassMaterials,
} from '../../lib/daylight/room-scene'
import { daylightRooms } from '../../lib/daylight/rooms'
import {
  affectedRoomBounds,
  nodeRoomChanged,
  registeredRoomObjects,
  roomGeometryBusy,
} from '../../lib/daylight/scene-changes'
import { requestViewerFrame } from '../../lib/frame-demand'
import { pendingPerfWork } from '../../lib/perf-pending-work'
import { heldReasons } from '../../lib/scene-visibility'
import { isTypingTarget } from '../../lib/typing-target'
import { useItemLightPool } from '../../store/use-item-light-pool'
import useViewer, { lightingQuality } from '../../store/use-viewer'
import {
  subscribeNodeGeometryRebuilds,
  subscribeRoomGeometryInvalidations,
} from '../../systems/geometry/geometry-rebuild-notifications'
import { subscribeWallRebuilds } from '../../systems/wall/wall-rebuild-notifications'

export { roomInputsChanged } from '../../lib/daylight/scene-changes'

import { context } from 'three/tsl'
import type { WebGPURenderer } from 'three/webgpu'
import { daylightRoomContext, supportsRoomProbes } from '../../lib/daylight/room-context'
import { type RoomPmremStats, RoomProbeCapture } from '../../lib/daylight/room-pmrem'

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
/** Exterior / landscape / reference node kinds that never affect enclosed indoor room probes. */
const EXTERIOR_NON_ROOM_TYPES = new Set([
  'site',
  'tree',
  'hedge',
  'lawn',
  'rock',
  'planting',
  'guide',
  'scan',
  'camera',
])
const LAMP_POSITION_STEP = 0.05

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
): { kind: SceneNodeChangeKind; changedIds: string[] } {
  const changedIds: string[] = []
  let kind: SceneNodeChangeKind = 'none'
  for (const id of changedNodeKeys(previous, next)) {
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

/**
 * Orders room indices for progressive GI and PMREM probe baking:
 * 1. The camera's current room first;
 * 2. Direct portal / opening neighbor rooms second;
 * 3. Remaining rooms ordered nearest-first by squared distance to the camera.
 */
export function prioritizeRoomOrder(
  rooms: readonly {
    centroid: Vector3
    portals?: readonly { kind: number; neighbor: number }[]
  }[],
  cameraPosition: Vector3,
  cameraRoom: number,
  openings: readonly { a: number; b: number }[] = [],
): number[] {
  const count = rooms.length
  if (count === 0) return []
  const order: number[] = []
  const seen = new Set<number>()
  const push = (index: number) => {
    if (index >= 0 && index < count && !seen.has(index)) {
      seen.add(index)
      order.push(index)
    }
  }
  if (cameraRoom >= 0 && cameraRoom < count) {
    push(cameraRoom)
    const neighbors: number[] = []
    const current = rooms[cameraRoom]
    for (const portal of current?.portals ?? []) {
      if (portal.kind === 1 && portal.neighbor >= 0 && portal.neighbor < count) {
        neighbors.push(portal.neighbor)
      }
    }
    for (const opening of openings) {
      if (opening.a === cameraRoom && opening.b >= 0 && opening.b < count) {
        neighbors.push(opening.b)
      } else if (opening.b === cameraRoom && opening.a >= 0 && opening.a < count) {
        neighbors.push(opening.a)
      }
    }
    neighbors.sort(
      (a, b) =>
        rooms[a]!.centroid.distanceToSquared(cameraPosition) -
          rooms[b]!.centroid.distanceToSquared(cameraPosition) || a - b,
    )
    for (const nb of neighbors) push(nb)
  }
  const rest: number[] = []
  for (let i = 0; i < count; i++) {
    if (!seen.has(i)) rest.push(i)
  }
  rest.sort(
    (a, b) =>
      rooms[a]!.centroid.distanceToSquared(cameraPosition) -
        rooms[b]!.centroid.distanceToSquared(cameraPosition) || a - b,
  )
  for (const i of rest) order.push(i)
  return order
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
  const offsetY = (object: Object3D) => {
    for (let parent: Object3D | null = object; parent; parent = parent.parent) {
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
        const bounds = new Box3().setFromObject(object).expandByScalar(0.35)
        if (!bounds.isEmpty()) {
          const offset = offsetY(object)
          bounds.min.y -= offset
          bounds.max.y -= offset
          daylightRooms.rooms.forEach((room, i) => {
            if (room.bounds.intersectsBox(bounds)) addRoomWithNeighbors(rooms, i)
          })
          resolved = true
        }
      } else {
        object.getWorldPosition(probe)
        probe.y -= offsetY(object)
        addRoomWithNeighbors(rooms, daylightRooms.roomAt(probe))
        resolved = true
      }
    }
    for (const record of [next[id], previous[id]]) {
      if (!record?.position) continue
      const parentObj = record.parentId ? sceneRegistry.nodes.get(record.parentId) : undefined
      if (parentObj) {
        probe.set(record.position[0], record.position[1], record.position[2])
        parentObj.localToWorld(probe)
        probe.y -= offsetY(parentObj)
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

const navigationKeys = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
])

let daylightProbesPending = false
let activeProbeCapture: RoomProbeCapture | null = null

/** Whether GI probe grid or room PMREM cubemap baking still has pending rooms (`?perf` gate helper). */
export function areDaylightProbesPending(): boolean {
  return daylightProbesPending
}

/** Exposes active PMREM atlas allocation/eviction counters for perf probes. */
export function readRoomPmremStats(): RoomPmremStats | null {
  return activeProbeCapture?.getStats() ?? null
}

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
  const probeQuality = useViewer((viewer) => lightingQuality(viewer.renderQuality) === 'high')
  const captureContext = useMemo(() => daylightRoomContext(false), [])
  const giContext = useMemo(
    () =>
      context({
        ...((gl as unknown as WebGPURenderer).contextNode?.value as object),
        ...captureContext.value,
        getRoomSpecular: () => null,
      }),
    [gl, captureContext],
  )
  const probeVersion = useRef(0)
  const capture = useRef<RoomProbeCapture | null>(null)
  useEffect(() => {
    const renderer = gl as unknown as WebGPURenderer
    if (!probeQuality || !renderer.hasInitialized?.() || !supportsRoomProbes(renderer)) return
    const probes = new RoomProbeCapture(renderer, captureContext)
    capture.current = probes
    activeProbeCapture = probes
    return () => {
      if (activeProbeCapture === probes) activeProbeCapture = null
      capture.current = null
      probes.dispose()
      daylightRooms.resetGI()
    }
  }, [gl, captureContext, probeQuality])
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
    job: null as (ReturnType<typeof daylightRooms.prepare> & { finished: boolean }) | null,
    heights: new WeakMap<Object3D, number>(),
    wheelUntil: 0,
    pointers: new Set<number>(),
    navigationKeys: new Set<string>(),
    camera: null as Object3D | null,
    cameraPosition: new Vector3(),
    cameraQuaternion: new Quaternion(),
    committed: null as { live: boolean; levelObjects: (Object3D | undefined)[] } | null,
    building: null as { live: boolean; levelObjects: (Object3D | undefined)[] } | null,
    live: true,
    bakedRoot: null as Object3D | null,
    levelObjects: [] as (Object3D | undefined)[],
    registry: -1,
    objects: new Map<string, Object3D>(),
    refresh: true,
    emittersDirty: true,
    lampKey: lampGeometryKey(),
    documentWallIds: new Set<string>(),
    moving: false,
    movingIds: new Set<string>(),
  })
  const restartSnapshot = useCallback(
    (producerCompleted = false) => {
      const s = state.current
      if (!producerCompleted) {
        s.version++
        s.producerFrame = false
      }
      s.job?.cancel()
      s.job = null
      s.refresh = true
      requestViewerFrame('daylight-readiness')
      pending.set(true)
      wake.current()
    },
    [pending],
  )
  const invalidate = useCallback(
    (ids?: Iterable<string>, producerCompleted = false) => {
      const s = state.current
      const rooms = affectedRoomBounds(ids ? new Set(ids) : undefined)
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
    let delayed = false
    let running = false
    const schedule = (delay = 0) => {
      if (!active || cancel) return
      delayed = delay > 0
      cancel = scheduleDaylightTask(() => {
        cancel = null
        running = true
        const delay = tick.current(false)
        running = false
        if (delay !== null) schedule(delay)
      }, delay)
    }
    wake.current = () => {
      // Every producer frame can wake us. Reposting immediate work behind the next
      // long render can indefinitely postpone the first slice on a busy scene.
      if (running || (cancel && !delayed)) return
      // Preserve the retry while producers are busy. Only readiness can preempt it.
      const s = state.current
      if (
        cancel &&
        s.rebuild &&
        (s.moving ||
          (performance.now() - s.rebuild.startedAt < 2000 && roomGeometryBusy(s.rebuild.rooms)))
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
      const nodes = useScene.getState().nodes
      const lampIds = lampNodeIds()
      const movingIds = new Set<string>()
      for (const [id, patch] of useLiveNodeOverrides.getState().overrides) {
        const node = nodes[id as keyof typeof nodes]
        if (node && nodeRoomChanged({ ...node, ...patch }, node, lampIds.has(id))) {
          movingIds.add(id)
          if (node.parentId) movingIds.add(node.parentId)
        }
      }
      for (const id of useLiveTransforms.getState().transforms.keys()) {
        const node = nodes[id as keyof typeof nodes]
        if (node && nodeRoomChanged(undefined, node, lampIds.has(id))) {
          movingIds.add(id)
          if (node.parentId) movingIds.add(node.parentId)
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
      const { nodes } = useScene.getState()
      const node = nodes[id as keyof typeof nodes]
      const documentGeometry =
        (node?.type === 'wall' || node?.type === 'door' || node?.type === 'window') &&
        usesDocumentRoomGeometry(node, nodes)
      // A removed cutter can switch a previously sampled mesh wall back to document inputs.
      const wasDocumentGeometry = s.documentWallIds.has(
        node?.type === 'wall' ? id : (node?.parentId ?? ''),
      )
      if (
        !(documentGeometry && wasDocumentGeometry) &&
        roomShape &&
        node &&
        ROOM_TYPES.has(node.type)
      ) {
        const ids = [id]
        if ((node.type === 'door' || node.type === 'window') && node.parentId)
          ids.push(node.parentId)
        if (!s.rebuild || s.job || performance.now() - s.rebuild.startedAt >= 2000)
          invalidate(ids, true)
        else s.rebuild.rooms = widenRooms(s.rebuild.rooms, affectedRoomBounds(new Set(ids)))
      }
      if (s.rebuild) wake.current()
      materialsChanged()
    }
    const invalidateProbes = (
      next: ReturnType<typeof useScene.getState>,
      previous: ReturnType<typeof useScene.getState>,
      deferred: Set<string>,
    ) => {
      const change = classifySceneNodeChanges(next.nodes, previous.nodes, deferred)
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
    const stops = [
      useScene.subscribe((next, previous) => {
        if (state.current.rebuild && !state.current.job) wake.current()
        if (next.nodes !== previous.nodes || next.materials !== previous.materials)
          materialsChanged()
        if (next.nodes !== previous.nodes) {
          const lamps = lampNodeIds()
          const changed = new Set<string>()
          const deferred = new Set<string>()
          for (const id of changedNodeKeys(previous.nodes, next.nodes)) {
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
            if ((node?.type === 'window' || node?.type === 'door') && node.parentId)
              changed.add(node.parentId)
            if ((before?.type === 'window' || before?.type === 'door') && before.parentId)
              changed.add(before.parentId)
          }
          invalidateProbes(next, previous, deferred)
          if (changed.size) invalidate(changed)
        }
      }),
      useLiveNodeOverrides.subscribe(transientChanged),
      useLiveTransforms.subscribe(transientChanged),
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
          useScene.getState().nodes[id as keyof ReturnType<typeof useScene.getState>['nodes']]
        if (node && ROOM_TYPES.has(node.type)) invalidate([id])
      }),
      useViewer.subscribe((next, previous) => {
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
    const up = (event: PointerEvent) => state.current.pointers.delete(event.pointerId)
    const clearInput = () => {
      state.current.pointers.clear()
      state.current.navigationKeys.clear()
      state.current.navigating = false
      state.current.wheelUntil = 0
    }
    // Hosts expose no distinct keyboard-pan signal; require actual camera motion as well.
    const keyDown = (event: KeyboardEvent) => {
      if (
        navigationKeys.has(event.code) &&
        !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) &&
        !isTypingTarget(event.target)
      )
        state.current.navigationKeys.add(event.code)
    }
    const keyUp = (event: KeyboardEvent) => state.current.navigationKeys.delete(event.code)
    const wheel = () => {
      state.current.wheelUntil = performance.now() + 100
    }
    const canvas = (gl as { domElement?: HTMLElement }).domElement
    canvas?.addEventListener?.('pointerdown', down)
    canvas?.addEventListener?.('wheel', wheel, { passive: true })
    globalThis.addEventListener?.('pointerup', up, true)
    globalThis.addEventListener?.('pointercancel', up, true)
    globalThis.addEventListener?.('blur', clearInput)
    globalThis.addEventListener?.('keydown', keyDown, true)
    globalThis.addEventListener?.('keyup', keyUp, true)
    globalThis.document?.addEventListener?.('visibilitychange', clearInput)
    invalidate()
    return () => {
      canvas?.removeEventListener?.('pointerdown', down)
      canvas?.removeEventListener?.('wheel', wheel)
      globalThis.removeEventListener?.('pointerup', up, true)
      globalThis.removeEventListener?.('pointercancel', up, true)
      globalThis.removeEventListener?.('blur', clearInput)
      globalThis.removeEventListener?.('keydown', keyDown, true)
      globalThis.removeEventListener?.('keyup', keyUp, true)
      globalThis.document?.removeEventListener?.('visibilitychange', clearInput)
      daylightRooms.resetGI()
      stopContainers()
      for (const stop of stops) stop()
      state.current.job?.cancel()
      state.current.rebuild = null
      pending.set(false)
      daylightProbesPending = false
    }
  }, [scene, gl, pending, invalidate])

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
        if (objects.size !== s.objects.size || [...objects.keys()].some((id) => !s.objects.has(id)))
          invalidate(new Set([...s.objects.keys(), ...objects.keys()]))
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
      if (s.emittersDirty) {
        // Assignments made by sync itself are already handled; don't schedule another scan.
        flagRoomGlass(scene)
        // A material-only remount can replace panes without scheduling a new snapshot.
        if (s.live && (!s.rebuild || s.job)) syncOpeningGlassMaterials()
        syncLampEmitters()
        s.emittersDirty = false
      }
      const viewer = useViewer.getState()
      const cameraMoved =
        s.camera === camera &&
        (s.cameraPosition.distanceToSquared(camera.position) > 1e-10 ||
          s.cameraQuaternion.angleTo(camera.quaternion) > 1e-5)
      s.camera = camera
      s.cameraPosition.copy(camera.position)
      s.cameraQuaternion.copy(camera.quaternion)
      if (frame || cameraMoved)
        s.navigating = cameraMoved && (viewer.walkthroughMode || s.navigationKeys.size > 0)
      const interacting =
        s.navigating ||
        s.pointers.size > 0 ||
        performance.now() < s.wheelUntil ||
        viewer.inputDragging ||
        s.moving ||
        useLiveTransforms.getState().transforms.size > 0
      // cameraDragging includes transitions until rest; damping must not throttle committed edits.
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
      if (s.job && s.moving) restartSnapshot()
      if (
        s.rebuild &&
        performance.now() - s.rebuild.startedAt < 2000 &&
        roomGeometryBusy(s.rebuild.rooms)
      ) {
        if (s.job) restartSnapshot(true)
        if (!frame) return 100
      }
      let nextTask: number | null = null
      if (!frame && s.rebuild && !s.job) {
        if (!s.producerFrame) return null
        if (s.moving) return 100
      }
      if (!frame && s.rebuild && !s.job?.finished) {
        // Assembly, input collection and copying share one task deadline. Rest the levels
        // once and reserve the pose cost again for restoring presentation before yielding.
        if (!s.job) s.lampKey = lampGeometryKey()
        const poseStartedAt = performance.now()
        const restore = !s.job || s.job.needsLevelPose ? restRoomLevels(s.live, s.bakedRoot) : null
        const restoreBudget = performance.now() - poseStartedAt
        let ready = false
        try {
          let budget = 8
          const preparing = !s.job
          if (!s.job) {
            const input = s.live
              ? liveRoomScene(lampDefault)
              : s.bakedRoot
                ? bakedRoomScene(s.bakedRoot, lampDefault)
                : null
            syncOpeningGlassMaterials(input?.openings ?? [])
            s.documentWallIds = new Set(input?.documentWalls?.map((wall) => wall.id))
            budget = input && !interacting ? firstRoomBuildBudget(input) : 8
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
        } else nextTask = 0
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
    const affected = new Set<number>()
    if (
      daylightRooms.setLampStates(
        (lamp) => (lamp.itemId ? lit.has(lamp.itemId) : lampDefault),
        affected,
      )
    ) {
      syncLampEmitters()
    }
    daylightRooms.updateDoors(s.committed.live ? liveDoorOpenness : null, affected)
    if (affected.size) capture.current?.invalidateRooms(affected)
  }

  const scheduledProbe = useRef<(() => void) | null>(null)
  useEffect(() => () => scheduledProbe.current?.(), [])
  const advanceProbes = (delta: number, offscreen: boolean) => {
    const s = state.current
    if (!s.committed) {
      daylightProbesPending = Boolean(s.rebuild) || !!s.job
      return
    }
    const viewer = useViewer.getState()
    const renderer = gl as unknown as WebGPURenderer
    if (
      !renderer.initialized ||
      !supportsRoomProbes(renderer) ||
      lightingQuality(viewer.renderQuality) !== 'high'
    ) {
      daylightProbesPending = Boolean(s.rebuild) || !!s.job
      return
    }
    const dirty = useScene.getState().dirtyNodes.size > 0
    const levels = s.committed.levelObjects
    const offsets = levels.map((object, i) =>
      object ? object.getWorldPosition(scratch).y - (daylightRooms.levels[i]?.y ?? 0) : 0,
    )
    const shown = levels.map((object) => !!object && presented(object))
    const focus = selectedFocusLevel()
    const selected = levels.map((object) => !!object && object === focus)
    const rooms = daylightRooms.rooms
    const cameraMoving = viewer.cameraDragging || !camera.matrixWorld.equals(s.cameraWorld)
    s.cameraWorld.copy(camera.matrixWorld)
    const geometryAssembled = viewer.wallMode === 'up' && !offsets.some((y) => Math.abs(y) > 0.001)
    const assembled = geometryAssembled && !shown.includes(false) && !selected.includes(true)
    const pointerOrWheelActive =
      s.pointers.size > 0 || performance.now() < s.wheelUntil || s.navigating
    const busy =
      dirty ||
      s.levelsMoved ||
      Boolean(s.rebuild) ||
      !!s.job ||
      getSceneHistoryPauseDepth() > 0 ||
      viewer.inputDragging ||
      cameraMoving ||
      pointerOrWheelActive
    const projectionChanged = !camera.projectionMatrix.equals(s.projection)
    s.projection.copy(camera.projectionMatrix)
    const cameraRoom = rooms.length > 0 ? daylightRooms.roomAt(camera.position) : -1
    if (geometryAssembled && !busy && !projectionChanged) {
      const orderKey = `${rooms.length}:${cameraRoom}:${Math.round(camera.position.x * 2)},${Math.round(camera.position.y * 2)},${Math.round(camera.position.z * 2)}`
      if (orderKey !== s.orderCacheKey) {
        s.orderCacheKey = orderKey
        s.order = prioritizeRoomOrder(rooms, camera.position, cameraRoom, daylightRooms.openings)
      }
    }
    if (s.skyRevision !== (skyRevision?.current ?? 0)) {
      s.skyRevision = skyRevision?.current ?? 0
      capture.current?.invalidateRooms(daylightRooms.skyAffectedRooms())
    }
    const start = performance.now()
    const canSubmit = s.budget.canSubmit(start)
    let publishedCameraRoom = false
    const pmremRevision = `${probeVersion.current}|${rooms.map((room) => (shown[room.levelIndex] ? '1' : '0')).join('')}`
    daylightRooms.gi.presented.value = assembled ? 1 : 0
    capture.current?.setPresented(geometryAssembled)
    const updatePMREM = (allowed: boolean) =>
      geometryAssembled &&
      (capture.current?.update(
        scene,
        rooms,
        offsets,
        shown,
        pmremRevision,
        busy || projectionChanged,
        delta,
        s.order,
        allowed,
        daylightRooms,
        (roomIndex) => {
          if (roomIndex === cameraRoom) publishedCameraRoom = true
        },
      ) ??
        false)
    const pmremFirst = s.preferPMREM
    let pmremSubmitted = pmremFirst && updatePMREM(canSubmit)
    let giSubmitted = false
    if (!assembled || busy || projectionChanged) {
      daylightRooms.gi.pause()
    } else {
      giSubmitted = daylightRooms.gi.tick(
        renderer,
        scene,
        rooms,
        (p) => daylightRooms.roomAt(p),
        delta,
        giContext,
        {
          order: s.order,
          topology: daylightRooms,
          canSubmit: canSubmit && !pmremSubmitted,
          onPublish: (roomIndex) => {
            if (roomIndex === cameraRoom) publishedCameraRoom = true
            daylightRooms.markRoomGIPublished(roomIndex)
          },
        },
      )
    }
    if (!pmremFirst) pmremSubmitted = updatePMREM(canSubmit && !giSubmitted)
    if (giSubmitted || pmremSubmitted) {
      s.preferPMREM = giSubmitted
      const device = (renderer.backend as { device?: GPUDevice }).device
      const done = giSubmitted ? daylightRooms.gi.completion : device?.queue.onSubmittedWorkDone()
      s.budget.charge(performance.now() - start, done ?? undefined)
    }
    const giPending = assembled && daylightRooms.gi.hasPendingWork(rooms.length)
    const pmremPending =
      geometryAssembled && (capture.current?.hasPendingWork(rooms, shown, s.order) ?? false)
    const previouslyPending = daylightProbesPending
    daylightProbesPending = Boolean(s.rebuild) || !!s.job || giPending || pmremPending
    const probesBlocked =
      dirty ||
      s.levelsMoved ||
      Boolean(s.rebuild) ||
      !!s.job ||
      getSceneHistoryPauseDepth() > 0 ||
      viewer.cameraDragging ||
      viewer.inputDragging
    // A final camera movement can change residency even if the previous room was complete.
    const recheckCamera = geometryAssembled && (cameraMoving || projectionChanged)
    if (
      (giPending || pmremPending || recheckCamera) &&
      !probesBlocked &&
      !globalThis.document?.hidden
    ) {
      if (offscreen && publishedCameraRoom) {
        requestViewerFrame('daylight-probes')
      }
      // Offscreen bakes have their own budget. Showing the unchanged editor for every
      // cubemap face or compute dispatch would keep the beauty pass running at idle.
      scheduledProbe.current = scheduleDaylightTask(() => {
        scheduledProbe.current = null
        if (globalThis.document?.hidden) return
        const now = performance.now()
        s.budget.beginFrame(now)
        advanceProbes((now - start) / 1000, true)
      }, 34)
    } else if (
      offscreen &&
      (publishedCameraRoom || (previouslyPending && !daylightProbesPending && geometryAssembled))
    ) {
      requestViewerFrame('daylight-probes')
    }
  }
  // Wall cutaway assigns its palette at priority 0. Beauty renders at 1.
  useFrame(presentFacadeGlass, 0.5)

  useFrame((_, delta) => {
    scheduledProbe.current?.()
    scheduledProbe.current = null
    advanceProbes(delta, false)
  })

  // Producers finish at priorities 3–5. Keep presentation and registry checks on frames too.
  useFrame(({ camera: frameCamera }) => {
    daylightRooms.cameraY.value = frameCamera.position.y
    tick.current(true)
    const s = state.current
    if (s.frameVersion === s.version) s.producerFrame = true
    if (s.rebuild && !s.job && s.producerFrame) wake.current()
  }, 7)
}

/** An edit can widen a request, never forget rooms whose old geometry is still pending. */
function widenRooms(a: Box3[] | undefined, b: Box3[] | undefined): Box3[] | undefined {
  if (!a || !b) return undefined
  return [...a, ...b.filter((room) => !a.some((existing) => existing.equals(room)))]
}

let lampRegistryRevision = -1
let lampObjectIds = new WeakMap<Object3D, string>()
function lampNodeIds(): Set<string> {
  if (lampRegistryRevision !== sceneRegistry.revision) {
    lampObjectIds = new WeakMap([...sceneRegistry.nodes].map(([id, object]) => [object, id]))
    lampRegistryRevision = sceneRegistry.revision
  }
  const ids = new Set<string>()
  for (const feed of lampFeeds)
    for (const light of feed.lights()) {
      if (light.nodeId) ids.add(light.nodeId)
      const id = light.object ? lampObjectIds.get(light.object) : undefined
      if (id) ids.add(id)
    }
  // A lamp attached to another item follows that item's placement too.
  const nodes = useScene.getState().nodes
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

/**
 * On screen: visible through every ancestor (hidden levels are switched off on their group) and
 * not drawn for shadows only (levels hidden above the selection keep shadowing it).
 */
function presented(object: Object3D): boolean {
  for (let x: Object3D | null = object; x; x = x.parent) if (!x.visible) return false
  return !heldReasons(object)?.has('shadow-only')
}

/** The selected level when the levels over it are hidden (solo, or hide-above), else null. */
function selectedFocusLevel(): Object3D | null {
  const viewer = useViewer.getState()
  const hidesAbove = viewer.levelMode === 'solo' || viewer.hideLevelsAboveSelection
  const levelId = viewer.selection.levelId
  if (!hidesAbove || !levelId) return null
  return sceneRegistry.nodes.get(levelId) ?? null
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
