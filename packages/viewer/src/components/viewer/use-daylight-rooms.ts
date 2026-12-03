'use client'

import {
  sceneRegistry,
  subscribeLibraryMaterials,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useRef } from 'react'
import { Box3, type Object3D, Quaternion, Vector3 } from 'three'
import { advanceGeometryWait, GEOMETRY_WAIT_TIMEOUT } from '../../lib/daylight/geometry-wait'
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
  liveDoorOpenness,
  liveLevelObjects,
  liveRoomScene,
  restRoomLevels,
  restRoomOpenings,
  subscribeLampFeeds,
  syncLampEmitters,
} from '../../lib/daylight/room-scene'
import { daylightRooms } from '../../lib/daylight/rooms'
import {
  nodeRoomChanged,
  registeredRoomObjects,
  roomGeometryBusy,
  roomInputsChanged,
} from '../../lib/daylight/scene-changes'
import { holdViewerFrames, requestViewerFrame } from '../../lib/frame-demand'
import { pendingPerfWork } from '../../lib/perf-pending-work'
import { heldReasons } from '../../lib/scene-visibility'
import { isTypingTarget } from '../../lib/typing-target'
import { useItemLightPool } from '../../store/use-item-light-pool'
import useViewer from '../../store/use-viewer'
import { subscribeNodeGeometryRebuilds } from '../../systems/geometry/geometry-rebuild-notifications'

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

/** Rebuild from semantic edits; presentation and switches feed the committed textures directly. */
export function useDaylightRooms() {
  const scene = useThree((s) => s.scene)
  const gl = useThree((s) => s.gl)
  const pendingRef = useRef<ReturnType<typeof pendingPerfWork> | null>(null)
  pendingRef.current ??= pendingPerfWork('daylight-rooms')
  const pending = pendingRef.current
  const state = useRef({
    invalid: true,
    readyFrame: false,
    elapsed: 0,
    job: null as ReturnType<typeof daylightRooms.prepare> | null,
    release: null as (() => void) | null,
    heights: new WeakMap<Object3D, number>(),
    wheelRemaining: 0,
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
    moving: false,
    // A timeout may build before a real producer finishes. Revisit once that producer drains.
    timedOut: false,
  })
  const invalidate = useCallback(() => {
    const s = state.current
    s.invalid = true
    s.readyFrame = false
    s.elapsed = 0
    s.job?.cancel()
    s.job = null
    s.refresh = true
    s.release ??= holdViewerFrames('daylight-rooms')
    pending.set(true)
  }, [pending])
  useEffect(() => {
    const materialsChanged = () => {
      if (state.current.emittersDirty) return
      state.current.emittersDirty = true
      requestViewerFrame('daylight-materials')
    }
    const transientChanged = () => {
      const nodes = useScene.getState().nodes
      const lampIds = lampNodeIds()
      let moving = false
      for (const [id, patch] of useLiveNodeOverrides.getState().overrides) {
        const node = nodes[id as keyof typeof nodes]
        if (node && nodeRoomChanged({ ...node, ...patch }, node, lampIds.has(id))) moving = true
      }
      for (const id of useLiveTransforms.getState().transforms.keys()) {
        const node = nodes[id as keyof typeof nodes]
        if (node && nodeRoomChanged(undefined, node, lampIds.has(id))) moving = true
      }
      if (moving || state.current.moving) invalidate()
      state.current.moving = moving
    }
    const stops = [
      useScene.subscribe((next, previous) => {
        if (next.nodes !== previous.nodes || next.materials !== previous.materials)
          materialsChanged()
        if (next.nodes !== previous.nodes) {
          if (roomInputsChanged(next.nodes, previous.nodes, lampNodeIds())) invalidate()
        }
      }),
      useLiveNodeOverrides.subscribe(transientChanged),
      useLiveTransforms.subscribe(transientChanged),
      subscribeLampFeeds(() => {
        state.current.emittersDirty = true
        invalidate()
      }),
      useItemLightPool.subscribe((next, previous) => {
        if (next.registrations !== previous.registrations) {
          state.current.emittersDirty = true
          invalidate()
        }
      }),
      subscribeRoomMaterials(materialsChanged),
      subscribeLibraryMaterials(materialsChanged),
      subscribeNodeGeometryRebuilds(materialsChanged),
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
      child.traverse((object) => {
        if (['site', 'building', 'level'].includes(object.userData.kind)) invalidate()
      })
      materialsChanged()
    })
    const down = (event: PointerEvent) => state.current.pointers.add(event.pointerId)
    const up = (event: PointerEvent) => state.current.pointers.delete(event.pointerId)
    const clearInput = () => {
      state.current.pointers.clear()
      state.current.navigationKeys.clear()
      state.current.wheelRemaining = 0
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
      state.current.wheelRemaining = 0.1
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
      state.current.release?.()
      state.current.release = null
      pending.set(false)
    }
  }, [scene, gl, pending, invalidate])

  // Geometry and level systems finish at priorities 3–5. Read their final state in this frame.
  useFrame(({ camera }, dt) => {
    const s = state.current
    try {
      const lampDefault = useInteractive.getState().lampDefault
      if (s.registry !== sceneRegistry.revision) {
        const objects = registeredRoomObjects()
        // A material remount under an existing semantic id is not a room edit.
        if (objects.size !== s.objects.size || [...objects.keys()].some((id) => !s.objects.has(id)))
          invalidate()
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
      const navigating = cameraMoved && (viewer.walkthroughMode || s.navigationKeys.size > 0)
      const interacting =
        navigating ||
        s.pointers.size > 0 ||
        s.wheelRemaining > 0 ||
        viewer.inputDragging ||
        s.moving ||
        useLiveTransforms.getState().transforms.size > 0
      // cameraDragging includes transitions until rest; damping must not throttle committed edits.
      s.wheelRemaining = Math.max(0, s.wheelRemaining - dt)
      let levelsMoved = false
      for (const object of s.levelObjects) {
        if (!object) continue
        const y = object.getWorldPosition(scratch).y
        if (Math.abs(y - (s.heights.get(object) ?? y)) > 1e-4) levelsMoved = true
        s.heights.set(object, y)
      }
      const geometryBusy = (s.invalid || s.job || s.timedOut) && roomGeometryBusy()
      if (s.timedOut && !geometryBusy) {
        s.timedOut = false
        invalidate()
      }
      if (s.job && s.moving) invalidate()
      if (s.invalid) {
        s.elapsed = s.moving || levelsMoved ? 0 : advanceGeometryWait(s.elapsed, dt)
        const timeout = s.elapsed >= GEOMETRY_WAIT_TIMEOUT
        const busy = s.moving || levelsMoved || (geometryBusy && !timeout)
        if (busy) s.readyFrame = false
        else if (!s.readyFrame) s.readyFrame = true
        else {
          const restore = restRoomLevels(s.live, s.bakedRoot)
          const restoreOpenings = s.live ? restRoomOpenings() : () => {}
          try {
            const input = s.live
              ? liveRoomScene(lampDefault)
              : s.bakedRoot
                ? bakedRoomScene(s.bakedRoot, lampDefault)
                : null
            s.building = { live: s.live, levelObjects: [...s.levelObjects] }
            daylightRooms.map.textureLimit = textureLimit(gl)
            s.job = daylightRooms.prepare(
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
            )
            s.invalid = false
            s.timedOut = !!geometryBusy && timeout
          } finally {
            restoreOpenings()
            restore()
          }
        }
      } else if (s.job?.advance(interacting ? 4 : 12)) {
        daylightRooms.setDoorOpenness(s.building!.live ? liveDoorOpenness : null)
        s.job.commit()
        s.committed = s.building!
        s.building = null
        s.job = null
      }
      if (!s.invalid && !s.job) {
        s.release?.()
        s.release = null
      }
      pending.set(s.invalid || !!s.job)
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
      if (daylightRooms.setLampStates((lamp) => (lamp.itemId ? lit.has(lamp.itemId) : lampDefault)))
        syncLampEmitters()
      daylightRooms.updateDoors(s.committed.live ? liveDoorOpenness : null)
    } catch (error) {
      s.job?.cancel()
      s.job = null
      s.release?.()
      s.release = null
      s.invalid = false
      s.timedOut = false
      pending.set(false)
      console.error(
        '[daylight] Room build failed; retaining previous lighting until the next edit',
        error,
      )
    }
  }, 7)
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
  scene.traverse((object) => {
    if (found) return
    const kind = (object.userData as { kind?: string }).kind
    if (kind === 'site' || kind === 'building' || kind === 'level') found = object.parent ?? object
  })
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
