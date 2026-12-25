'use client'

import {
  type AnyNode,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  ROOM_TYPES,
  sceneRegistry,
  subscribeLibraryMaterials,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useRef } from 'react'
import {
  Box3,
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
  syncLampEmitters,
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
import useViewer from '../../store/use-viewer'
import {
  subscribeNodeGeometryRebuilds,
  subscribeRoomGeometryInvalidations,
} from '../../systems/geometry/geometry-rebuild-notifications'
import { subscribeWallRebuilds } from '../../systems/wall/wall-rebuild-notifications'

export { roomInputsChanged } from '../../lib/daylight/scene-changes'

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

/**
 * Every tick derives readiness from the affected rooms' current covers, mesh-path walls
 * and openings, and document walls sharing their miter junctions. Notifications only wake
 * that check; nothing records or satisfies a wait. Edits widen the rooms and reset the 2 s
 * cap. A producer frame and stable previews precede snapshots, and any restart cancels
 * even a finished snapshot before it can publish. Appearance changes only refresh materials.
 */
export function useDaylightRooms() {
  const scene = useThree((s) => s.scene)
  const gl = useThree((s) => s.gl)
  const camera = useThree((s) => s.camera)
  const wake = useRef<() => void>(() => {})
  const tick = useRef<(frame: boolean) => number | null>(() => null)
  const pendingRef = useRef<ReturnType<typeof pendingPerfWork> | null>(null)
  pendingRef.current ??= pendingPerfWork('daylight-rooms', { frames: false })
  const pending = pendingRef.current
  const state = useRef({
    rebuild: null as { rooms: Box3[] | undefined; startedAt: number } | null,
    version: 0,
    frameVersion: -1,
    producerFrame: false,
    navigating: false,
    collection: null as ReturnType<typeof liveRoomSceneSteps> | null,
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
    doorInputs: null as { nodes: object; doors: object; portals: object; live: boolean } | null,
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
      s.collection = null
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
      // The next task already sees all writes in this turn. Repeated producer
      // notices must neither scan dirty geometry nor push that task back.
      if (running || (cancel && !retry)) return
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
      const nodes = useScene.document.retainedView().nodes
      const lampIds = lampNodeIds()
      const movingIds = new Set<string>()
      for (const [id, patch] of useLiveNodeOverrides.getState().overrides) {
        const node = nodes[id as keyof typeof nodes]
        if (node && nodeRoomChanged({ ...node, ...patch }, node, lampIds.has(id))) {
          movingIds.add(id)
          if (node.parentId && (isNativeDoor(node) || isNativeWindow(node)))
            movingIds.add(node.parentId)
        }
      }
      for (const id of useLiveTransforms.getState().transforms.keys()) {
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
        if (!s.rebuild || s.job || s.collection || performance.now() - s.rebuild.startedAt >= 2000)
          invalidate(ids, true)
        else s.rebuild.rooms = widenRooms(s.rebuild.rooms, affectedRoomBounds(new Set(ids)))
      }
      if (s.rebuild) wake.current()
      materialsChanged()
    }
    const stops = [
      useScene.subscribeChanges((next, previous, ids) => {
        if (state.current.rebuild && !state.current.job) wake.current()
        if (next.nodes !== previous.nodes || next.materials !== previous.materials)
          materialsChanged()
        if (next.nodes !== previous.nodes) {
          const lamps = lampNodeIds()
          const changed = new Set<string>()
          for (const id of ids) {
            const node = next.nodes[id as keyof typeof next.nodes]
            const before = previous.nodes[id as keyof typeof previous.nodes]
            if (!nodeRoomChanged(node, before, lamps.has(id))) continue
            changed.add(id)
            // Opening edits also rebuild their host aperture.
            if ((isNativeWindow(node) || isNativeDoor(node)) && node.parentId)
              changed.add(node.parentId)
            if ((isNativeWindow(before) || isNativeDoor(before)) && before.parentId)
              changed.add(before.parentId)
          }
          if (changed.size) invalidate(changed, false, previous.nodes)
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
          useScene.document.retainedView().nodes[
            id as keyof ReturnType<typeof useScene.getState>['nodes']
          ]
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
      stopContainers()
      for (const stop of stops) stop()
      state.current.job?.cancel()
      state.current.rebuild = null
      pending.set(false)
    }
  }, [scene, gl, pending, invalidate])

  // Publish before atmosphere metering and every render consumer. Tasks only stage results.
  useFrame(() => {
    const s = state.current
    s.frameVersion = s.version
    if (!s.job?.finished) return
    tick.current(true)
    if (!s.job?.finished) return
    try {
      daylightRooms.setDoorOpenness(s.building!.live ? liveDoorOpenness : null)
      s.job.commit()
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
        if (levelsMoved && s.rebuild) restartSnapshot()
      }
      if ((s.job || s.collection) && s.moving) restartSnapshot()
      const busy = s.rebuild && roomGeometryBusy(s.rebuild.rooms)
      if (busy && performance.now() - s.rebuild!.startedAt < 2000) {
        if (s.job || s.collection) restartSnapshot(true)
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
        const restore = restRoomLevels(s.live, s.bakedRoot, s.levelObjects)
        const restoreBudget = performance.now() - poseStartedAt
        let ready = false
        try {
          let budget = 8
          const preparing = !s.job
          if (!s.job) {
            let input
            if (s.live && (s.collection || useScene.document.nodeCount > 512)) {
              s.collection ??= liveRoomSceneSteps(lampDefault)
              let progress = s.collection.next()
              while (
                !progress.done &&
                performance.now() - taskStartedAt + restoreBudget < (interacting ? 3 : 8)
              )
                progress = s.collection.next()
              if (!progress.done) return 0
              input = progress.value
              s.collection = null
            } else
              input = s.live
                ? liveRoomScene(lampDefault)
                : s.bakedRoot
                  ? bakedRoomScene(s.bakedRoot, lampDefault)
                  : null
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
          restore()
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
    const lit = litFeedKeys()
    if (
      daylightRooms.setLampStates((lamp) =>
        lamp.itemId ? lit.has(lamp.itemId) : useInteractive.getState().lampDefault,
      )
    )
      syncLampEmitters()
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
      daylightRooms.updateDoors(live ? liveDoorOpenness : null)
      s.doorInputs = { nodes, doors, portals, live }
    }
  }

  // Producers finish at priorities 3–5. Keep presentation and registry checks on frames too.
  useFrame(() => {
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
