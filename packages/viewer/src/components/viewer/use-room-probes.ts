'use client'

import {
  getSceneHistoryPauseDepth,
  roomProbeParticipationOf,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { type RefObject, useEffect, useMemo, useRef } from 'react'
import { type Matrix4, type Object3D, Vector3 } from 'three'
import { context } from 'three/tsl'
import type { WebGPURenderer } from 'three/webgpu'
import { sameTransform } from '../../lib/daylight/camera-pose'
import { projectionChanged } from '../../lib/daylight/frame-history'
import { openingsSwinging } from '../../lib/daylight/opening-swing'
import { cameraProbePending, type RoomBakeBudget } from '../../lib/daylight/room-bake-budget'
import { daylightRoomContext, supportsRoomProbes } from '../../lib/daylight/room-context'
import { type RoomPmremStats, RoomProbeCapture } from '../../lib/daylight/room-pmrem'
import { daylightRooms } from '../../lib/daylight/rooms'
import { requestViewerFrame } from '../../lib/frame-demand'
import { scenePendingWork } from '../../lib/perf-pending-work'
import { heldReasons } from '../../lib/scene-visibility'
import useViewer, { lightingQuality } from '../../store/use-viewer'
import { hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getPendingWallCount } from '../../systems/wall/wall-inputs'
import { useViewerEngine } from './viewer-island'

let daylightProbesPending = false
let daylightProbesPaused = false
let activeProbeCapture: RoomProbeCapture | null = null

/** Whether GI probe grid or room PMREM cubemap baking still has pending rooms (`?perf` gate helper). */
export function areDaylightProbesPending(): boolean {
  return daylightProbesPending
}

/** Whether active probe baking is genuinely paused by busy/moving/build state (`?perf` status). */
export function areDaylightProbesPaused(): boolean {
  return daylightProbesPaused
}

/** The scene is gone, and what was pending with it. */
export function resetRoomProbeStatus(): void {
  daylightProbesPending = false
  daylightProbesPaused = false
}

/** Exposes active PMREM atlas allocation/eviction counters for perf probes. */
export function readRoomPmremStats(): RoomPmremStats | null {
  return activeProbeCapture?.getStats() ?? null
}

/**
 * Orders enclosed room indices for progressive GI and PMREM probe baking:
 * 1. The camera's current room first;
 * 2. Direct portal / opening neighbor rooms second;
 * 3. Remaining rooms ordered nearest-first by squared distance to the camera.
 */
export function prioritizeRoomOrder(
  rooms: readonly {
    centroid: Vector3
    enclosed?: boolean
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
  // Keep the doorway ranking even when standing on an open landing, but
  // reserve the camera slot for a room that can actually publish a probe.
  return order.filter((i) => rooms[i]!.enclosed !== false)
}

/** What the room build shares with the probes baked from it. */
export type RoomProbeState = {
  /** Cached prioritized room order for progressive GI & PMREM bakes. */
  orderCacheKey: string
  order: number[]
  budget: RoomBakeBudget
  preferPMREM: boolean
  /** Probes were published since the last frame that showed them whole. */
  unseen: boolean
  skyRevision: number
  cameraWorld: Matrix4
  projection: Matrix4
  levelsMoved: boolean
  rebuild: object | null
  job: object | null
  moving: boolean
  wheelUntil: number
  pointers: Set<number>
  committed: { levelObjects: (Object3D | undefined)[] } | null
}

/**
 * Bakes the light grid and the reflections of the rooms, a slice at a time: within the frames
 * while there are any, and between them once the view rests.
 */
export function useRoomProbes(
  state: RefObject<RoomProbeState>,
  probeVersion: RefObject<number>,
  skyRevision?: RefObject<number>,
) {
  const scene = useThree((s) => s.scene)
  const gl = useThree((s) => s.gl)
  const camera = useThree((s) => s.camera)
  const engine = useViewerEngine()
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

  const advanceProbes = (delta: number, atRest: boolean): boolean => {
    const s = state.current
    if (atRest) s.budget.beginFrame(performance.now(), true)
    if (!s.committed) {
      daylightProbesPending = Boolean(s.rebuild) || !!s.job
      const viewer = useViewer.getState()
      daylightProbesPaused =
        daylightProbesPending &&
        (Boolean(s.rebuild) ||
          !!s.job ||
          s.moving ||
          s.pointers.size > 0 ||
          getSceneHistoryPauseDepth() > 0 ||
          viewer.cameraDragging ||
          viewer.inputDragging)
      return false
    }
    const viewer = useViewer.getState()
    const renderer = gl as unknown as WebGPURenderer
    const webgpuReady = Boolean(
      renderer.initialized && (renderer.backend as { device?: GPUDevice }).device,
    )
    if (
      !renderer.initialized ||
      !supportsRoomProbes(renderer) ||
      lightingQuality(viewer.renderQuality) !== 'high'
    ) {
      daylightRooms.gi.presented.value = 0
      capture.current?.setPresented(false)
      daylightProbesPending = Boolean(s.rebuild) || !!s.job
      daylightProbesPaused = false
      return false
    }
    // Orphaned ids and terrain work can outlive the room build. Edits to
    // actual indoor meshes must still interrupt an in-progress capture.
    const { dirtyNodes, nodes } = useScene.getState()
    let dirty = false
    let buildingExterior = scenePendingWork.size > 0
    for (const id of dirtyNodes) {
      const node = nodes[id]
      if (!node) continue
      const participation = roomProbeParticipationOf(node.type)
      if (participation === 'exterior-build') buildingExterior = true
      if (!participation) {
        dirty = true
        break
      }
    }
    const levels = s.committed.levelObjects
    const offsets = levels.map((object, i) =>
      object ? object.getWorldPosition(scratch).y - (daylightRooms.levels[i]?.y ?? 0) : 0,
    )
    const shown = levels.map((object) => !!object && presented(object))
    const focus = selectedFocusLevel()
    const selected = levels.map((object) => !!object && object === focus)
    const rooms = daylightRooms.rooms
    const eye = camera.getWorldPosition(scratch)
    const cameraRoom = rooms.length > 0 ? daylightRooms.roomAt(eye) : -1
    const orderKey = `${rooms.length}:${cameraRoom}:${Math.round(eye.x * 2)},${Math.round(eye.y * 2)},${Math.round(eye.z * 2)}`
    if (orderKey !== s.orderCacheKey) {
      s.orderCacheKey = orderKey
      s.order = prioritizeRoomOrder(rooms, eye, cameraRoom, daylightRooms.openings)
    }

    const cameraMoving =
      viewer.cameraDragging ||
      !sameTransform(camera.matrixWorld, s.cameraWorld) ||
      projectionChanged(s.projection, camera.projectionMatrix)
    s.cameraWorld.copy(camera.matrixWorld)
    s.projection.copy(camera.projectionMatrix)
    const geometryAssembled = viewer.wallMode === 'up' && !offsets.some((y) => Math.abs(y) > 0.001)
    const assembled = geometryAssembled && !shown.includes(false) && !selected.includes(true)
    const giEnabled =
      webgpuReady &&
      lightingQuality(viewer.renderQuality) === 'high' &&
      !s.levelsMoved &&
      !s.rebuild &&
      !s.job &&
      assembled
    const pointerOrWheelActive = s.pointers.size > 0 || performance.now() < s.wheelUntil
    const busy =
      dirty ||
      s.levelsMoved ||
      Boolean(s.rebuild) ||
      !!s.job ||
      getSceneHistoryPauseDepth() > 0 ||
      viewer.inputDragging
    if (s.skyRevision !== (skyRevision?.current ?? 0)) {
      s.skyRevision = skyRevision?.current ?? 0
      capture.current?.invalidateRooms(daylightRooms.skyAffectedRooms())
    }
    const start = performance.now()
    // A capture builds the shaders of what it draws, 20 ms at a time. An opening on its way is
    // motion like the camera's, and its landing invalidates what it lights.
    const moving =
      cameraMoving || pointerOrWheelActive || viewer.inputDragging || openingsSwinging()
    // Rocks can still publish batch buffers after their dirty marks clear.
    // Yield that frame outdoors, but keep both views current so offscreen
    // work can go idle. An occupied room keeps its normal capture cadence.
    const outside = cameraRoom < 0 || !rooms[cameraRoom]?.bounds.containsPoint(eye)
    const waitForBuild =
      outside && (buildingExterior || hasPendingRoofMerges() || getPendingWallCount() > 0)
    const canSubmit =
      s.budget.canSubmit(start, moving) &&
      !waitForBuild &&
      // A capture compiles dozens of programs, in the same queue as the ones a picture still lacks.
      engine?.initialPresentation.complete !== false &&
      // What the last frame uploaded is no load on a slice between frames.
      !(outside && !atRest && engine?.frameBudget?.spentBytes)
    let publishedCameraRoom = false
    let published = false
    daylightRooms.gi.presented.value = assembled ? 1 : 0
    capture.current?.setPresented(geometryAssembled)
    const updatePMREM = (allowed: boolean) =>
      geometryAssembled &&
      (capture.current?.update(
        scene,
        rooms,
        offsets,
        shown,
        String(probeVersion.current),
        busy || moving,
        delta,
        s.order,
        allowed,
        daylightRooms,
        {
          budget: s.budget,
          cameraMotionOnly: moving && !busy,
          onPublish: (roomIndex) => {
            published = true
            if (roomIndex === cameraRoom) publishedCameraRoom = true
          },
        },
      ) ??
        false)
    const first = s.order[0]
    if (moving || busy) s.preferPMREM = true
    const pmremFirst = s.preferPMREM || cameraProbePending(renderer, rooms, first)
    let pmremSubmitted = pmremFirst && updatePMREM(canSubmit)
    let giSubmitted = false
    if (!giEnabled || busy || moving) {
      // A hidden level or a cutaway only withholds the grid. Its tiles were captured
      // fully assembled, and edits made meanwhile invalidate their own rooms.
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
          budget: s.budget,
          topology: daylightRooms,
          canSubmit: canSubmit && !pmremSubmitted,
          onPublish: (roomIndex) => {
            published = true
            if (roomIndex === cameraRoom) publishedCameraRoom = true
            daylightRooms.markRoomGIPublished(roomIndex)
          },
        },
      )
    }
    if (!pmremFirst) pmremSubmitted = updatePMREM(canSubmit && !giSubmitted)
    if (giSubmitted || pmremSubmitted) {
      // A completed reflection hands off to the grid. Resume alternating
      // background work once neither producer holds the camera slot.
      s.preferPMREM =
        giSubmitted &&
        (first === undefined || !daylightRooms.gi.prioritizes(renderer, rooms[first]))
      const device = (renderer.backend as { device?: GPUDevice }).device
      const done = giSubmitted ? daylightRooms.gi.completion : device?.queue.onSubmittedWorkDone()
      s.budget.charge(performance.now() - start, done ?? undefined)
    }
    const giPending = giEnabled && daylightRooms.gi.hasPendingWork(rooms.length)
    // PMREM also runs on WebGL2. Keep demand rendering awake through its quiet
    // period and six faces, even when the compute-only GI grid is unavailable.
    const pmremPending =
      geometryAssembled && (capture.current?.hasPendingWork(rooms, shown) ?? false)
    daylightProbesPending = Boolean(s.rebuild) || !!s.job || giPending || pmremPending
    daylightProbesPaused = daylightProbesPending && (busy || moving || waitForBuild)
    // Wheel quiet time has no release event. Keep demand alive through it.
    const probesBlocked = busy || waitForBuild || viewer.cameraDragging || s.pointers.size > 0
    const wanted = (giPending || pmremPending) && !probesBlocked
    s.unseen ||= published
    if (!atRest && daylightRooms.gi.blend.value >= 0.999) s.unseen = false
    // The room around the camera is shown as soon as it is done, and the others together.
    if (!probesBlocked && (publishedCameraRoom || (s.unseen && !wanted) || (wanted && !engine)))
      requestViewerFrame('daylight-probes')
    return wanted
  }
  const probes = useRef(advanceProbes)
  probes.current = advanceProbes

  // Walk and drone update the pose at priority 2.5. Sample it after those
  // controllers so even the first moving frame defers background captures.
  useFrame((_, delta) => void probes.current(delta, false), 6.5)
  useEffect(() => engine?.onRest((delta) => probes.current(delta, true)), [engine])
  return capture
}

const scratch = new Vector3()

/**
 * On screen: visible through every ancestor (hidden levels are switched off on their group) and
 * not drawn for shadows only (levels hidden above the selection keep shadowing it).
 */
export function presented(object: Object3D): boolean {
  for (let x: Object3D | null = object; x; x = x.parent) if (!x.visible) return false
  return !heldReasons(object)?.has('shadow-only')
}

/** The selected level when the levels over it are hidden (solo, or hide-above), else null. */
export function selectedFocusLevel(): Object3D | null {
  const viewer = useViewer.getState()
  const hidesAbove = viewer.levelMode === 'solo' || viewer.hideLevelsAboveSelection
  const levelId = viewer.selection.levelId
  if (!hidesAbove || !levelId) return null
  return sceneRegistry.nodes.get(levelId) ?? null
}
