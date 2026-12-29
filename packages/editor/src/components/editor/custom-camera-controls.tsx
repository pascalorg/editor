'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type CameraControlEvent,
  type CameraControlFitSceneEvent,
  type CameraControlFrameEvent,
  type CameraPose,
  deepestDrawnY,
  emitter,
  groundHeightAt,
  lowestGroundY,
  nodeAt,
  nodesOfKind,
  sceneMaxOrbitDistance,
  sceneRegistry,
  terrainFieldOf,
  useScene,
} from '@pascal-app/core'
import {
  GRID_LAYER,
  useSceneGroundReplacement,
  useViewer,
  worldBounds,
  ZONE_LAYER,
} from '@pascal-app/viewer'
import {
  type CameraPoseApplicationPlan,
  frameViewerCamera,
  framingAnimates,
  normalizeCameraPose,
  planCameraPoseApplication,
  publishCameraPose,
  publishInitialCameraPose,
  releaseCameraPoseEventSuppression,
  stepCameraPoseInterpolation,
  withCameraPoseDistance,
} from '@pascal-app/viewer/ui'
import { CameraControls, CameraControlsImpl } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import {
  Box3,
  type Camera,
  Euler,
  Matrix4,
  type OrthographicCamera,
  type PerspectiveCamera,
  Sphere,
  Spherical,
  Vector3,
} from 'three'
import { useSpaceMouseNavigation } from '../../hooks/use-spacemouse-navigation'
import { EDITOR_LAYER } from '../../lib/constants'
import {
  acceptsKeyboardPan,
  advanceKeyboardPanMotion,
  clearKeyboardPanKeys,
  createKeyboardPanMotion,
  hasKeyboardPanInput,
  isEditableKeyboardTarget,
  isKeyboardPanKey,
  type KeyboardPanState,
  keyboardPanSpeed,
  setKeyboardPanKey,
  syncKeyboardPanMotion,
} from '../../lib/keyboard-pan'
import { levelOrbitFloorY } from '../../lib/level-orbit-floor'
import {
  diveFloorY,
  MAX_ORBIT_POLAR_ANGLE,
  ORBIT_TARGET_HEIGHT,
  orbitFloorMinY,
  overviewEyeY,
} from '../../lib/orbit-floor-clearance'
import { orbitNearPlane } from '../../lib/orbit-near-plane'
import {
  paintIsolationBounds,
  paintIsolationRestoreZoom,
  paintIsolationViewDirection,
  paintIsolationYaw,
  usePaintIsolation,
} from '../../lib/paint-isolation'
import { createRoomIsolationCameraSession } from '../../lib/room-isolation-camera'
import type { SpaceMouseView } from '../../lib/spacemouse-session'
import { editorOwnsOneFingerDrag } from '../../lib/touch-gesture-priority'
import useEditor, { takePreviewCameraRestore } from '../../store/use-editor'
import {
  useActiveHandleDrag,
  useEndpointReshape,
  useMovingNode,
} from '../../store/use-interaction-scope'
import { visibleScene } from '../../store/view-layout'
import { createCameraDraggingLifecycle } from './camera-dragging-lifecycle'
import {
  type FitSceneLookAt,
  type PendingFitScene,
  planFitSceneOnEvent,
  planFitSceneOnOrbitResume,
  planLevelFollow,
} from './fit-scene-framing'
import { FloorAwareCameraControls } from './floor-aware-camera-controls'
import { FloorSurface } from './floor-surface'
import { expandBySiteGround, landscapeBounds } from './landscape-bounds'
import {
  applySavedCameraView,
  captureSavedCameraView,
  readSavedCameraView,
  type SavedCameraView,
  savedCameraMatchesInstance,
} from './saved-camera-view'

const currentTarget = new Vector3()
const tempBox = new Box3()
const OPENING_FRAME_FOLLOW_MS = [1500, 4000] as const
const OPENING_FRAME_MIN_RADIUS = 8
const openingSphere = new Sphere()

/** A view saved on a node (`node.camera`), when it is complete. */
const savedView = (node: AnyNode): SavedCameraView | null => readSavedCameraView(node.camera)

/**
 * What a project holds on screen: its buildings and scans, as drawn, or its landscape while there
 * is no house on it. Null when nothing is.
 */
export function openingBounds(nodes: readonly AnyNode[]): Box3 | null {
  const bounds = new Box3()
  for (const node of nodes) {
    if (node.type !== 'building' && node.type !== 'scan') continue
    const object = sceneRegistry.nodes.get(node.id)
    if (object) bounds.union(worldBounds(object, undefined, true))
  }
  if (bounds.isEmpty()) bounds.copy(landscapeBounds(nodes))
  return bounds.isEmpty() ? null : bounds
}

/** Within half a metre at every corner: a re-check that found nothing new. */
function boundsClose(a: Box3, b: Box3): boolean {
  return a.min.distanceTo(b.min) < 0.5 && a.max.distanceTo(b.max) < 0.5
}
const tempCenter = new Vector3()
const tempDelta = new Vector3()
const tempPosition = new Vector3()
const tempSize = new Vector3()
const tempTarget = new Vector3()
const fitSceneSphere = new Sphere()
const transitionFreezePosition = new Vector3()
const transitionFreezeTarget = new Vector3()
const keyboardPanSpherical = new Spherical()
const spaceMouseCamera = new Matrix4()
const spaceMouseEuler = new Euler()
/** Mouse/touch orbit speed (camera-controls default 1): slower for precise looks. */
const ORBIT_ROTATE_SPEED = 0.6
// In 2D-only view the canvas is paused, so the floor plan drives WASD, orbit and
// top view itself (`floorplan-panel.tsx`) and the camera stands down.
const planOwnsNavigation = () => visibleScene(useEditor.getState()) === '2d'
const DEFAULT_MAX_POLAR_ANGLE = Math.PI / 2 - 0.1
// Focusing one of these aims at its floor (raised to the orbit's pivot
// height), not at the middle of its bounding box.
const GROUND_FOCUS_TYPES = new Set(['site', 'building', 'level', 'zone', 'slab'])

type LevelMode = ReturnType<typeof useViewer.getState>['levelMode']

/**
 * Where the orbit pivot rests on a level: its floor plus the pivot height. A level with nothing on
 * it yet has no floor to look at, so over sculpted ground the pivot stands on the ground at
 * (atX, atZ), which may be metres from the datum.
 */
function orbitGroundY(
  levelId: string | null | undefined,
  levelMode: LevelMode = useViewer.getState().levelMode,
  atX = 0,
  atZ = 0,
) {
  const { nodes } = useScene.getState()
  const baseFloorY = levelOrbitFloorY(levelId, nodes, levelMode)
  const level = nodeAt(nodes, levelId, 'level')
  // A linked storey draws another one's children and has none itself.
  if (!(level?.children.length || level?.instanceOf)) {
    const site = nodesOfKind(nodes, 'site')[0]
    if (terrainFieldOf(site)) {
      const terrainY = groundHeightAt(site, atX, atZ)
      if (Number.isFinite(terrainY)) return terrainY + ORBIT_TARGET_HEIGHT
    }
  }
  return baseFloorY + ORBIT_TARGET_HEIGHT
}

/**
 * `eyeY` for an overview eye at (x, z) whose pivot is being sent to another level: kept over the
 * ground it was over (a deep level shown is looked at through the hole, not from under the lid),
 * unless the person has dived.
 */
function keepEyeOverGround(x: number, eyeY: number, z: number, previousEyeY = eyeY): number {
  const { nodes } = useScene.getState()
  const siteId = sceneRegistry.byType.site?.values().next().value as AnyNodeId | undefined
  const groundY = groundHeightAt(siteId ? nodes[siteId] : null, x, z)
  return overviewEyeY(eyeY, previousEyeY, groundY, useViewer.getState().eyeUnderGround)
}

function applyFitLookAt(control: CameraControlsImpl, lookAt: FitSceneLookAt) {
  control.setLookAt(
    lookAt.eyeX,
    keepEyeOverGround(lookAt.eyeX, lookAt.eyeY, lookAt.eyeZ, lookAt.eyeHeight),
    lookAt.eyeZ,
    lookAt.targetX,
    lookAt.targetY,
    lookAt.targetZ,
    true,
  )
  if (isOrthographicCamera(control.camera)) {
    fitSceneSphere.center.set(...lookAt.fitSphere.center)
    fitSceneSphere.radius = lookAt.fitSphere.radius
    control.fitToSphere(fitSceneSphere, true)
  }
}

function levelOf(nodeId: string): string | null {
  const nodes = useScene.getState().nodes
  let node: AnyNode | undefined = nodes[nodeId as AnyNodeId]
  while (node) {
    if (node.type === 'level') return node.id
    node = node.parentId ? nodes[node.parentId as AnyNodeId] : undefined
  }
  return null
}

type CameraMode = ReturnType<typeof useViewer.getState>['cameraMode']
type CameraPoseSnapshot = {
  mode: CameraMode
  position: [number, number, number]
  target: [number, number, number]
}
type CameraViewWidthUpdate =
  | { type: 'distance'; distance: number; viewWidth: number }
  | { type: 'zoom'; viewWidth: number; zoom: number }
  | { type: 'none'; viewWidth: number }

function writeVectorTuple(tuple: [number, number, number], vector: Vector3) {
  tuple[0] = vector.x
  tuple[1] = vector.y
  tuple[2] = vector.z
}

function saveCameraPose(
  control: CameraControlsImpl,
  mode: CameraMode,
  pose: CameraPoseSnapshot,
  position: Vector3,
  target: Vector3,
) {
  control.getPosition(position)
  control.getTarget(target)
  pose.mode = mode
  writeVectorTuple(pose.position, position)
  writeVectorTuple(pose.target, target)
}

function restoreCameraPose(control: CameraControlsImpl, pose: CameraPoseSnapshot) {
  control.setLookAt(
    pose.position[0],
    pose.position[1],
    pose.position[2],
    pose.target[0],
    pose.target[1],
    pose.target[2],
    false,
  )
}

function freezeCameraControlTransition(control: CameraControlsImpl) {
  // `stop()` snaps to the transition endpoint, so replace it with the current pose instead.
  control.getPosition(transitionFreezePosition, false)
  control.getTarget(transitionFreezeTarget, false)
  void control.setLookAt(
    transitionFreezePosition.x,
    transitionFreezePosition.y,
    transitionFreezePosition.z,
    transitionFreezeTarget.x,
    transitionFreezeTarget.y,
    transitionFreezeTarget.z,
    false,
  )
}

type CameraViewportSize = {
  width: number
  height: number
}

function isPerspectiveCamera(camera: Camera): camera is PerspectiveCamera {
  return (camera as PerspectiveCamera).isPerspectiveCamera === true
}

function isOrthographicCamera(camera: Camera): camera is OrthographicCamera {
  return (camera as OrthographicCamera).isOrthographicCamera === true
}

function getCameraViewAspect(size: CameraViewportSize) {
  return Math.max(size.width, 1) / Math.max(size.height, 1)
}

function getCameraViewWidth(camera: Camera, distance: number, size: CameraViewportSize) {
  if (isPerspectiveCamera(camera)) {
    const fovRadians = (camera.getEffectiveFOV() * Math.PI) / 180
    return Math.max(0.001, 2 * distance * Math.tan(fovRadians / 2) * getCameraViewAspect(size))
  }

  if (isOrthographicCamera(camera)) {
    return Math.max(0.001, (camera.right - camera.left) / camera.zoom)
  }

  return Math.max(0.001, distance)
}

function clampFinite(value: number, min: number, max: number) {
  const resolvedMin = Number.isFinite(min) ? min : Number.NEGATIVE_INFINITY
  const resolvedMax = Number.isFinite(max) ? max : Number.POSITIVE_INFINITY
  return Math.min(Math.max(value, resolvedMin), resolvedMax)
}

function clampCameraControlDistance(control: CameraControlsImpl, distance: number) {
  const bounds = control as { minDistance?: number; maxDistance?: number }
  return clampFinite(
    distance,
    bounds.minDistance ?? Number.NEGATIVE_INFINITY,
    bounds.maxDistance ?? Number.POSITIVE_INFINITY,
  )
}

function clampCameraControlZoom(control: CameraControlsImpl, zoom: number) {
  const bounds = control as { minZoom?: number; maxZoom?: number }
  return clampFinite(
    zoom,
    bounds.minZoom ?? Number.NEGATIVE_INFINITY,
    bounds.maxZoom ?? Number.POSITIVE_INFINITY,
  )
}

function getCameraDistanceForViewWidth(
  camera: Camera,
  viewWidth: number,
  size: CameraViewportSize,
) {
  if (!isPerspectiveCamera(camera)) {
    return null
  }

  const fovRadians = (camera.getEffectiveFOV() * Math.PI) / 180
  const denominator = 2 * Math.tan(fovRadians / 2) * getCameraViewAspect(size)

  return denominator > 0 ? Math.max(0.001, viewWidth / denominator) : null
}

function getCameraZoomForViewWidth(camera: Camera, viewWidth: number) {
  if (!isOrthographicCamera(camera)) {
    return null
  }

  return viewWidth > 0 ? Math.max(0.001, (camera.right - camera.left) / viewWidth) : null
}

function resolveCameraViewWidthUpdate(
  control: CameraControlsImpl,
  camera: Camera,
  viewWidth: number,
  size: CameraViewportSize,
): CameraViewWidthUpdate {
  const nextDistance = getCameraDistanceForViewWidth(camera, viewWidth, size)
  if (nextDistance !== null) {
    const appliedDistance = clampCameraControlDistance(control, nextDistance)
    return {
      type: 'distance',
      distance: appliedDistance,
      viewWidth: getCameraViewWidth(camera, appliedDistance, size),
    }
  }

  const nextZoom = getCameraZoomForViewWidth(camera, viewWidth)
  if (nextZoom !== null) {
    const appliedZoom = clampCameraControlZoom(control, nextZoom)
    if (isOrthographicCamera(camera)) {
      return {
        type: 'zoom',
        zoom: appliedZoom,
        viewWidth: Math.max(0.001, (camera.right - camera.left) / Math.max(appliedZoom, 0.001)),
      }
    }
  }

  return { type: 'none', viewWidth }
}

function applyCameraViewWidth(
  control: CameraControlsImpl,
  update: CameraViewWidthUpdate,
  enableTransition = true,
) {
  if (update.type === 'distance') {
    control.dollyTo(update.distance, enableTransition)
    return
  }

  if (update.type === 'zoom') {
    control.zoomTo(update.zoom, enableTransition)
  }
}

function useFirstPersonCameraPoseRestore(
  controls: { current: CameraControlsImpl | null },
  isFirstPersonMode: boolean,
  cameraMode: CameraMode,
) {
  const restorePose = useRef<CameraPoseSnapshot>({
    mode: cameraMode,
    position: [0, 0, 0],
    target: [0, 0, 0],
  })
  const hasRestorePose = useRef(false)
  const isRestoring = useRef(false)
  const wasFirstPersonMode = useRef(isFirstPersonMode)
  const snapshotPosition = useRef(new Vector3())
  const snapshotTarget = useRef(new Vector3())

  useFrame(() => {
    if (isFirstPersonMode || isRestoring.current) return
    const control = controls.current
    if (!control) return

    saveCameraPose(
      control,
      cameraMode,
      restorePose.current,
      snapshotPosition.current,
      snapshotTarget.current,
    )
    hasRestorePose.current = true
  })

  useEffect(() => {
    const wasFirstPerson = wasFirstPersonMode.current
    wasFirstPersonMode.current = isFirstPersonMode

    if (isFirstPersonMode) {
      return
    }

    if (!wasFirstPerson || !hasRestorePose.current) return

    const pose = restorePose.current
    isRestoring.current = true
    useViewer.getState().setCameraMode(pose.mode)

    const restoreFrame = requestAnimationFrame(() => {
      const currentControls = controls.current
      if (currentControls) {
        restoreCameraPose(currentControls, pose)
      }
      isRestoring.current = false
    })

    return () => {
      cancelAnimationFrame(restoreFrame)
      isRestoring.current = false
    }
  }, [controls, isFirstPersonMode])

  return useCallback(() => isRestoring.current, [])
}

export const CustomCameraControls = ({
  paused = false,
  sceneReady = true,
}: {
  paused?: boolean
  /** False while the project is still opening; the first framing waits for it. */
  sceneReady?: boolean
}) => {
  const controls = useRef<FloorAwareCameraControls | null>(null)
  // Whether the opening framing may still move the camera: not once anything else has.
  const openingFrame = useRef<'waiting' | 'framing' | 'done'>('waiting')
  // Over for this load: the store keeps it across a remount (preview swaps these controls out).
  const settleOpening = useCallback(() => {
    openingFrame.current = 'done'
    useEditor.getState().setOpeningCameraSettled(true)
  }, [])
  // Frames the opening project again; set while the opening follow runs.
  const reframeOpening = useRef<(() => boolean) | null>(null)
  const pendingAppliedPose = useRef<CameraPoseApplicationPlan | null>(null)
  const activePoseInterpolation = useRef<{
    camera: Camera
    control: CameraControlsImpl
    plan: CameraPoseApplicationPlan
  } | null>(null)
  const suppressPoseEvents = useRef(false)
  const keyboardPanKeys = useRef<KeyboardPanState>({
    forward: false,
    backward: false,
    left: false,
    right: false,
  })
  const keyboardPanMotion = useRef(createKeyboardPanMotion())
  const isPreviewMode = useEditor((s) => s.isPreviewMode)
  const isFirstPersonMode = useEditor((s) => s.isFirstPersonMode)
  const allowUndergroundCamera = useEditor((s) => s.allowUndergroundCamera)
  const selection = useViewer((s) => s.selection)
  const levelMode = useViewer((s) => s.levelMode)
  const renderPaused = useViewer((state) => state.renderPaused)
  const cameraMode = useViewer((state) => state.cameraMode)
  const isRestoringFirstPersonPose = useFirstPersonCameraPoseRestore(
    controls,
    isFirstPersonMode,
    cameraMode,
  )
  // Selecting the building or site clears the level; the camera keeps
  // standing on the last level rather than dropping to the ground floor.
  const lastLevelId = useRef<string | null>(null)
  if (selection.levelId) lastLevelId.current = selection.levelId
  const currentLevelId = lastLevelId.current
  const firstLoad = useRef(true)
  // Survives first-person (orbit unmounted) so scene-ready fit still applies
  // once CameraControls remount.
  const pendingFitSceneRef = useRef<PendingFitScene | null>(null)
  const floorY = useScene((state) => levelOrbitFloorY(currentLevelId, state.nodes, levelMode))
  const allowUnderground = !isPreviewMode && allowUndergroundCamera
  // With the ground on Auto the eye may dive under any building, down to the dive's floor; Solid
  // keeps the eye over the ground.
  const groundMode = useViewer((state) => state.groundMode)
  const diveFloor = useScene((state) =>
    groundMode === 'auto'
      ? diveFloorY(lowestGroundY(state.nodes), deepestDrawnY(state.nodes))
      : null,
  )
  const floorMinY = allowUnderground ? null : orbitFloorMinY(floorY, diveFloor)
  // The viewer mounts the eye's fill light before the first dive, so crossing the ground compiles nothing.
  const mayDive = allowUnderground || diveFloor !== null
  useEffect(() => {
    useViewer.setState({ diveAvailable: mayDive })
    return () => {
      useViewer.setState({ diveAvailable: false })
    }
  }, [mayDive])
  const paintIsolationTarget = usePaintIsolation((s) => s.targetId)
  const paintIsolationViewRequest = usePaintIsolation((s) => s.viewRequest)
  // Isolated painting looks square-on at a side, which a plan-style limit would tip.
  const maxPolarAngle =
    allowUnderground || cameraMode === 'perspective' || paintIsolationTarget !== null
      ? MAX_ORBIT_POLAR_ANGLE
      : DEFAULT_MAX_POLAR_ANGLE

  const camera = useThree((state) => state.camera)
  const scene = useThree((state) => state.scene)
  const gl = useThree((state) => state.gl)
  const raycaster = useThree((state) => state.raycaster)
  const viewportSize = useThree((state) => state.size)
  const invalidate = useThree((state) => state.invalidate)
  const cameraDraggingLifecycle = useMemo(
    () =>
      createCameraDraggingLifecycle({
        setDragging: (dragging) => useViewer.getState().setCameraDragging(dragging),
      }),
    [],
  )
  useEffect(() => () => cameraDraggingLifecycle.end(), [cameraDraggingLifecycle])
  useEffect(() => {
    camera.layers.enable(EDITOR_LAYER)
    camera.layers.enable(GRID_LAYER)
    raycaster.layers.enable(EDITOR_LAYER)
    raycaster.layers.enable(ZONE_LAYER)
  }, [camera, raycaster])

  const freezeActivePoseInterpolation = useCallback(() => {
    const active = activePoseInterpolation.current
    if (!active) return

    activePoseInterpolation.current = null
    freezeCameraControlTransition(active.control)
  }, [])

  const pendingSavedViewRef = useRef<{ view: SavedCameraView; enableTransition: boolean } | null>(
    null,
  )

  const cancelPoseApplication = useCallback(() => {
    pendingAppliedPose.current = null
    pendingSavedViewRef.current = null
    try {
      freezeActivePoseInterpolation()
    } finally {
      suppressPoseEvents.current = false
    }
  }, [freezeActivePoseInterpolation])

  const applyOrDeferSavedView = useCallback(
    (view: SavedCameraView, enableTransition: boolean) => {
      cancelPoseApplication()
      const desiredMode = view.mode ?? useViewer.getState().cameraMode
      if (useViewer.getState().cameraMode !== desiredMode) {
        pendingSavedViewRef.current = { view, enableTransition: false }
        useViewer.getState().setCameraMode(desiredMode)
        return
      }
      const control = controls.current
      if (!(control && savedCameraMatchesInstance(control.camera, desiredMode))) {
        pendingSavedViewRef.current = { view, enableTransition: false }
        return
      }
      applySavedCameraView(control, control.camera, view, enableTransition)
      invalidate()
    },
    [cancelPoseApplication, invalidate],
  )

  const beginLocalCameraInteraction = useCallback(
    ({ dragging = true }: { dragging?: boolean } = {}) => {
      cancelPoseApplication()
      settleOpening()
      if (dragging) {
        controls.current?.releaseWrittenPose()
        cameraDraggingLifecycle.begin()
      }
      emitter.emit('camera-controls:interaction-start', undefined)
    },
    [cameraDraggingLifecycle, cancelPoseApplication, settleOpening],
  )

  const applyPendingPose = useCallback(() => {
    if (isFirstPersonMode) {
      cancelPoseApplication()
      return
    }

    const plan = pendingAppliedPose.current
    const control = controls.current

    const active = activePoseInterpolation.current
    if (active && (active.camera !== camera || active.control !== control)) {
      try {
        freezeActivePoseInterpolation()
      } finally {
        if (!plan) suppressPoseEvents.current = false
      }
    }

    if (!(plan && control)) return

    const cameraMatchesProjection =
      (plan.pose.projection === 'perspective' && isPerspectiveCamera(camera)) ||
      (plan.pose.projection === 'orthographic' && isOrthographicCamera(camera))
    if (!cameraMatchesProjection) return

    pendingAppliedPose.current = null
    if (plan.perspectiveFov !== null && isPerspectiveCamera(camera)) {
      camera.fov = plan.perspectiveFov
      camera.updateProjectionMatrix()
    }
    let appliedPlan = plan
    if (plan.pose.viewWidth !== undefined) {
      const viewWidthUpdate = resolveCameraViewWidthUpdate(
        control,
        camera,
        plan.pose.viewWidth,
        viewportSize,
      )
      if (viewWidthUpdate.type === 'distance') {
        appliedPlan = {
          ...plan,
          pose: withCameraPoseDistance(plan.pose, viewWidthUpdate.distance),
        }
      } else if (viewWidthUpdate.type === 'zoom') {
        applyCameraViewWidth(control, viewWidthUpdate, false)
      }
    }

    activePoseInterpolation.current = { camera, control, plan: appliedPlan }
  }, [
    camera,
    cancelPoseApplication,
    freezeActivePoseInterpolation,
    isFirstPersonMode,
    viewportSize,
  ])

  useEffect(() => {
    applyPendingPose()
  }, [applyPendingPose])

  useEffect(() => {
    const handleAppliedPose = (pose: CameraPose) => {
      if (isFirstPersonMode || planOwnsNavigation()) return
      settleOpening()

      const plan = planCameraPoseApplication(pose)
      if (!plan) return

      pendingSavedViewRef.current = null
      pendingAppliedPose.current = plan
      suppressPoseEvents.current = true

      if (useViewer.getState().cameraMode !== plan.pose.projection) {
        freezeActivePoseInterpolation()
        useViewer.getState().setCameraMode(plan.pose.projection)
        return
      }

      applyPendingPose()
    }

    emitter.on('camera-controls:apply-pose', handleAppliedPose)
    emitter.on('camera-controls:cancel-pose', cancelPoseApplication)
    if (!isPreviewMode) {
      const restore = takePreviewCameraRestore()
      if (restore) handleAppliedPose(restore)
    }
    return () => {
      emitter.off('camera-controls:apply-pose', handleAppliedPose)
      emitter.off('camera-controls:cancel-pose', cancelPoseApplication)
    }
  }, [
    applyPendingPose,
    cancelPoseApplication,
    freezeActivePoseInterpolation,
    isFirstPersonMode,
    isPreviewMode,
    settleOpening,
  ])

  useEffect(() => cancelPoseApplication, [cancelPoseApplication])

  useEffect(() => {
    // Dev-only: deterministic camera poses for screenshot/automation tooling.
    // A getter, not a snapshot — drei recreates the impl when the default
    // camera changes, so a captured instance goes stale.
    if (process.env.NODE_ENV !== 'development') return
    const w = window as typeof window & {
      __pascalCameraControls?: (() => CameraControlsImpl | null) | null
      __pascalScene?: (() => unknown) | null
      __pascalCapture?: (() => Promise<string>) | null
    }
    w.__pascalCameraControls = () => controls.current
    // the live three.js scene, for the same tooling (a probe can walk the
    // meshes for an empty geometry the WebGPU validator complains about)
    w.__pascalScene = () => scene
    // a fresh frame read back as a PNG data URL: the canvas is cleared after
    // each presented frame, so a capture has to render and read in one task
    w.__pascalCapture = async () => {
      const r = gl as unknown as {
        renderAsync?: (s: unknown, c: unknown) => Promise<void>
        render: (s: unknown, c: unknown) => void
        domElement: HTMLCanvasElement
      }
      if (r.renderAsync) await r.renderAsync(scene, camera)
      else r.render(scene, camera)
      return r.domElement.toDataURL('image/png')
    }
    return () => {
      w.__pascalCameraControls = null
      w.__pascalScene = null
      w.__pascalCapture = null
    }
  }, [scene, gl, camera])

  const previousLevelIdRef = useRef<string | null>(null)
  const previousLevelModeRef = useRef(levelMode)
  const previousCameraRef = useRef(camera)
  // `camera` too: drei builds a fresh controls instance (pivot at the origin)
  // when the default camera mounts or changes; it is rested on the floor too.
  useEffect(() => {
    if (isFirstPersonMode || isRestoringFirstPersonPose()) return
    if (!controls.current) return
    const pendingSaved = pendingSavedViewRef.current
    // The projection changed again before the saved view's controls mounted: that view is
    // stale, and the floor handling below runs on this change.
    if (pendingSaved?.view.mode && pendingSaved.view.mode !== useViewer.getState().cameraMode) {
      pendingSavedViewRef.current = null
    } else if (pendingSaved) {
      const desiredMode = pendingSaved.view.mode ?? useViewer.getState().cameraMode
      firstLoad.current = false
      previousLevelIdRef.current = currentLevelId
      previousLevelModeRef.current = levelMode
      previousCameraRef.current = camera
      if (savedCameraMatchesInstance(controls.current.camera, desiredMode)) {
        pendingSavedViewRef.current = null
        applySavedCameraView(
          controls.current,
          controls.current.camera,
          pendingSaved.view,
          pendingSaved.enableTransition,
        )
        invalidate()
      }
      return
    }
    if (pendingAppliedPose.current || activePoseInterpolation.current) {
      // A camera remount mid-pose keeps the pose; a floor or level mode picked meanwhile is a
      // newer command, so it ends the pose and the camera follows it.
      const floorPicked =
        (previousLevelIdRef.current !== null && previousLevelIdRef.current !== currentLevelId) ||
        previousLevelModeRef.current !== levelMode
      if (!floorPicked) {
        firstLoad.current = false
        previousLevelIdRef.current = currentLevelId
        previousLevelModeRef.current = levelMode
        previousCameraRef.current = camera
        return
      }
      cancelPoseApplication()
    }
    if (isPreviewMode) return
    // Analytic destination, not `sceneRegistry` mesh position: a level created
    // this frame still sits at y=0 (LevelSystem lerps it later), and a mode
    // switch leaves every level mid-lerp - the camera must pan to where the
    // level will settle, in the CURRENT presentation mode.
    const targetY = orbitGroundY(currentLevelId, levelMode)
    const hadPreviousLevel = previousLevelIdRef.current !== null
    const levelChanged = previousLevelIdRef.current !== currentLevelId
    const modeChanged = previousLevelModeRef.current !== levelMode
    const plan = planLevelFollow({
      firstLoad: firstLoad.current,
      sceneEmpty: Object.keys(useScene.getState().nodes).length === 0,
      levelChanged,
      modeChanged,
      cameraChanged: previousCameraRef.current !== camera,
    })
    firstLoad.current = false
    previousLevelIdRef.current = currentLevelId
    previousLevelModeRef.current = levelMode
    previousCameraRef.current = camera
    if (plan === 'none') return
    // A floor or level mode picked while the project opens ends the opening (below, once the
    // camera actually moves); fresh controls alone (drei swapping the camera) keep it.
    const floorPicked = (levelChanged && hadPreviousLevel) || modeChanged
    if (openingFrame.current === 'framing' && !floorPicked && reframeOpening.current?.()) return
    if (plan === 'default-pose') {
      controls.current.setLookAt(
        20,
        keepEyeOverGround(20, 20 + targetY, 20, 20),
        20,
        0,
        targetY,
        0,
        true,
      )
      return
    }
    controls.current.getOrbitTarget(currentTarget)
    // Idempotence guard: skip when already there — also swallows the thumbnail
    // generator's synchronous stacked→restore levelMode round-trip.
    if (Math.abs(currentTarget.y - targetY) < 1e-3) return
    // Like any other camera command: the opening follow must not pull it back afterwards.
    if (floorPicked && openingFrame.current === 'framing') settleOpening()
    // The pivot goes down with the level; the eye follows it unless that would sink it under the
    // ground (a basement four storeys down): then it stays over the ground, looking down.
    controls.current.getPosition(tempPosition, false)
    const movedEyeY = tempPosition.y + targetY - currentTarget.y
    const eyeY = isPerspectiveCamera(camera)
      ? keepEyeOverGround(tempPosition.x, movedEyeY, tempPosition.z, tempPosition.y)
      : movedEyeY
    if (eyeY > movedEyeY) {
      controls.current.setLookAt(
        tempPosition.x,
        eyeY,
        tempPosition.z,
        currentTarget.x,
        targetY,
        currentTarget.z,
        true,
      )
      return
    }
    controls.current.moveTo(currentTarget.x, targetY, currentTarget.z, true)
  }, [
    camera,
    cancelPoseApplication,
    currentLevelId,
    invalidate,
    levelMode,
    isPreviewMode,
    isFirstPersonMode,
    isRestoringFirstPersonPose,
    settleOpening,
  ])

  // The first pose is a fixed one about 20 m out, which a big project (a scanned house tens of
  // metres across) fills from the roof. Once the project is open, frame what it holds instead,
  // unless the camera already has somewhere to be: a view saved on the site or a building, a pose
  // applied to it, or the person moving it. Scans and models finish streaming in after the scene
  // reports ready, so the frame follows them for a few seconds while nothing else has moved it.
  // These controls outlive a project: each one that loads gets its own opening frame.
  useEffect(() => {
    if (!sceneReady) openingFrame.current = 'waiting'
  }, [sceneReady])

  useEffect(() => {
    if (!sceneReady) return
    if (isPreviewMode || isFirstPersonMode) {
      // Walking or previewing as the project opens has moved the camera first: leaving that
      // mode later must not start the opening.
      if (openingFrame.current === 'waiting') settleOpening()
      return
    }
    if (useEditor.getState().openingCameraSettled) openingFrame.current = 'done'
    if (openingFrame.current !== 'waiting') return
    openingFrame.current = 'framing'
    let framed: Box3 | null = null
    let framedView = false
    let swappedProjection = false
    // True when the opening holds the camera: its saved view, or what it framed.
    const frame = (forced = false): boolean => {
      const control = controls.current
      if (openingFrame.current !== 'framing' || !control) return false
      const nodes = Object.values(useScene.getState().nodes)
      // The project's (site) view first, then a building's.
      const saved =
        nodes.find((node) => node.type === 'site' && savedView(node)) ??
        nodes.find((node) => node.type === 'building' && savedView(node))
      const view = saved ? savedView(saved) : null
      if (view) {
        // The saved view is the opening: the follow leaves it, and a load fit puts it back.
        const desiredMode = view.mode ?? useViewer.getState().cameraMode
        if (useViewer.getState().cameraMode !== desiredMode) {
          // Once the view has landed, a projection change is the person's: keep it, and put the
          // remounted camera (forced) where the view stands rather than at the default pose.
          if (framedView) {
            if (forced) {
              control.setLookAt(...view.position, ...view.target, false)
              invalidate()
            }
            return true
          }
          cancelPoseApplication()
          swappedProjection = true
          useViewer.getState().setCameraMode(desiredMode)
          return true
        }
        if (!savedCameraMatchesInstance(control.camera, desiredMode)) return true
        if (framedView && !forced) return true
        framedView = true
        cancelPoseApplication()
        const animate = !swappedProjection
        swappedProjection = false
        applySavedCameraView(control, control.camera, view, animate)
        invalidate()
        return true
      }
      const bounds = openingBounds(nodes)
      if (!bounds) return false
      if (framed && boundsClose(framed, bounds)) return true
      framed = bounds
      // A sphere keeps the opening's angle (a box fit turns square to it), and a floor of
      // a few metres keeps a single wall from filling the view. Expand maxDistance first so
      // fitToSphere is never clamped short on large terrains or coastal lots.
      bounds.getBoundingSphere(openingSphere)
      openingSphere.radius = Math.max(openingSphere.radius, OPENING_FRAME_MIN_RADIUS)
      const neededMax = Math.ceil(openingSphere.radius * 7)
      if (control.maxDistance < neededMax) control.maxDistance = neededMax
      void control.fitToSphere(openingSphere, true)
      return true
    }
    frame()
    reframeOpening.current = () => {
      framed = null
      return frame(true)
    }
    const timers = OPENING_FRAME_FOLLOW_MS.map((ms) => window.setTimeout(() => frame(), ms))
    // The follow window over, the opening is settled: later runs (preview, first person) leave it.
    timers.push(
      window.setTimeout(
        () => {
          if (openingFrame.current === 'framing') settleOpening()
        },
        Math.max(...OPENING_FRAME_FOLLOW_MS) + 1,
      ),
    )
    return () => {
      for (const timer of timers) window.clearTimeout(timer)
      reframeOpening.current = null
      if (openingFrame.current !== 'framing') return
      // Walking or previewing moves the camera too: the opening is over. Only a remount (or a
      // new load, reset above) frames again.
      const { isFirstPersonMode, isPreviewMode } = useEditor.getState()
      if (isFirstPersonMode || isPreviewMode) settleOpening()
      else openingFrame.current = 'waiting'
    }
  }, [
    cancelPoseApplication,
    invalidate,
    sceneReady,
    isPreviewMode,
    isFirstPersonMode,
    settleOpening,
  ])

  useEffect(() => {
    if (isFirstPersonMode || !controls.current) return

    controls.current.maxPolarAngle = maxPolarAngle
    controls.current.minPolarAngle = 0

    if (controls.current.polarAngle > maxPolarAngle) {
      controls.current.rotateTo(controls.current.azimuthAngle, maxPolarAngle, true)
    }
  }, [isFirstPersonMode, maxPolarAngle])

  const floorSurface = useMemo(() => new FloorSurface(), [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: drei builds a new controls instance per camera
  useLayoutEffect(() => {
    floorSurface.levelId = currentLevelId ?? null
    if (!controls.current) return
    controls.current.floorMinY = floorMinY
    // The level's floor and the ground hold the eye over them; the dive goes through both.
    controls.current.floorSurface = diveFloor === null ? floorSurface : null
  }, [camera, currentLevelId, diveFloor, floorMinY, floorSurface, isFirstPersonMode])

  const flushPendingFitScene = useCallback(() => {
    const pendingBounds = pendingFitSceneRef.current?.bounds ?? null
    const plan = planFitSceneOnOrbitResume({
      isPreviewMode,
      isFirstPersonMode: useEditor.getState().isFirstPersonMode,
      hasControls: !!controls.current,
      pending: pendingFitSceneRef.current,
      groundY: orbitGroundY(
        lastLevelId.current,
        useViewer.getState().levelMode,
        pendingBounds?.center[0] ?? 0,
        pendingBounds?.center[1] ?? 0,
      ),
    })
    if (plan.action !== 'apply' || !controls.current) return
    pendingFitSceneRef.current = null
    applyFitLookAt(controls.current, plan.lookAt)
  }, [isPreviewMode])

  const focusNode = useCallback(
    (nodeId: string) => {
      if (isPreviewMode || isFirstPersonMode || !controls.current) return

      const object3D = sceneRegistry.nodes.get(nodeId)
      if (!object3D) return

      const node = useScene.getState().nodes[nodeId as AnyNodeId]
      const groundFocus = node !== undefined && GROUND_FOCUS_TYPES.has(node.type)
      if (node?.type === 'site') expandBySiteGround(tempBox.makeEmpty(), object3D)
      else worldBounds(object3D, tempBox)
      if (!tempBox.isEmpty()) {
        tempBox.getCenter(tempCenter)
      } else if (groundFocus && node.type === 'zone' && node.polygon.length > 0) {
        // A room draws nothing measurable in some display modes: aim at the
        // middle of its outline instead.
        tempBox.makeEmpty()
        for (const [x, z] of node.polygon) tempBox.expandByPoint(tempCenter.set(x, 0, z))
        tempBox.getCenter(tempCenter)
        object3D.updateWorldMatrix(true, false)
        tempCenter.applyMatrix4(object3D.matrixWorld)
      } else {
        return
      }
      if (groundFocus) {
        tempCenter.y = orbitGroundY(
          levelOf(nodeId) ?? lastLevelId.current,
          useViewer.getState().levelMode,
          tempCenter.x,
          tempCenter.z,
        )
      }
      controls.current.getPosition(tempPosition)
      controls.current.getTarget(tempTarget)
      tempDelta.copy(tempCenter).sub(tempTarget)

      const focusedX = tempPosition.x + tempDelta.x
      const focusedZ = tempPosition.z + tempDelta.z
      const focusedY = isPerspectiveCamera(camera)
        ? keepEyeOverGround(focusedX, tempPosition.y + tempDelta.y, focusedZ, tempPosition.y)
        : tempPosition.y + tempDelta.y
      const floorMinY = isPerspectiveCamera(camera) ? controls.current.floorLimitY : null
      controls.current.setLookAt(
        tempPosition.x + tempDelta.x,
        floorMinY === null ? focusedY : Math.max(focusedY, floorMinY),
        tempPosition.z + tempDelta.z,
        tempCenter.x,
        tempCenter.y,
        tempCenter.z,
        true,
      )
    },
    [camera, isPreviewMode, isFirstPersonMode],
  )

  const publishCurrentPose = useCallback(() => {
    if (
      isFirstPersonMode ||
      suppressPoseEvents.current ||
      !controls.current ||
      (isRestoringFirstPersonPose() && planOwnsNavigation())
    )
      return

    controls.current.getPosition(tempPosition, false)
    controls.current.getTarget(tempTarget, false)
    const targetDistance = tempPosition.distanceTo(tempTarget)
    const projection = isPerspectiveCamera(camera)
      ? 'perspective'
      : isOrthographicCamera(camera)
        ? 'orthographic'
        : null
    if (!projection) return

    const pose = normalizeCameraPose({
      position: [tempPosition.x, tempPosition.y, tempPosition.z],
      target: [tempTarget.x, tempTarget.y, tempTarget.z],
      projection,
      viewWidth: getCameraViewWidth(camera, targetDistance, viewportSize),
      ...(isPerspectiveCamera(camera) ? { fov: camera.fov } : {}),
    })
    if (pose) {
      publishCameraPose(pose)
    }
  }, [camera, isFirstPersonMode, isRestoringFirstPersonPose, viewportSize])

  const handleCameraUpdate = useCallback(() => {
    const control = controls.current
    if (control && isPerspectiveCamera(camera)) {
      const near = orbitNearPlane(control.distance)
      if (Math.abs(camera.near - near) > 1e-4) {
        camera.near = near
        camera.updateProjectionMatrix()
      }
    }
    publishCurrentPose()
  }, [camera, publishCurrentPose])

  useEffect(() => {
    publishInitialCameraPose(publishCurrentPose)
  }, [publishCurrentPose])

  useFrame((_, delta) => {
    if (isFirstPersonMode || !controls.current) return

    const activePose = activePoseInterpolation.current
    if (activePose) {
      const control = controls.current
      if (activePose.camera !== camera || activePose.control !== control) {
        try {
          freezeActivePoseInterpolation()
        } finally {
          if (!pendingAppliedPose.current) suppressPoseEvents.current = false
        }
      } else {
        control.getPosition(tempPosition, false)
        control.getTarget(tempTarget, false)
        const step = stepCameraPoseInterpolation(
          [tempPosition.x, tempPosition.y, tempPosition.z],
          [tempTarget.x, tempTarget.y, tempTarget.z],
          activePose.plan.pose,
          delta,
        )
        try {
          // Transition-enabled calls retain one rest listener each, so this frame loop owns smoothing.
          void control.setLookAt(
            step.position[0],
            step.position[1],
            step.position[2],
            step.target[0],
            step.target[1],
            step.target[2],
            false,
          )
          control.update(0)
        } catch {
          if (activePoseInterpolation.current === activePose) {
            activePoseInterpolation.current = null
            releaseCameraPoseEventSuppression(suppressPoseEvents, publishCurrentPose)
          }
        }
        if (step.settled && activePoseInterpolation.current === activePose) {
          activePoseInterpolation.current = null
          releaseCameraPoseEventSuppression(suppressPoseEvents, publishCurrentPose)
        }
      }
    }

    const motion = keyboardPanMotion.current
    if (!advanceKeyboardPanMotion(motion, keyboardPanKeys.current, performance.now())) return

    const control = controls.current

    control.getSpherical(keyboardPanSpherical, false)
    const viewWidth = getCameraViewWidth(camera, keyboardPanSpherical.radius, viewportSize)
    const speed = keyboardPanSpeed(viewWidth)

    // The motion already eases; the controls' own smoothing would add a glide on top.
    if (motion.stepX !== 0) control.truck(motion.stepX * speed, 0, false)
    if (motion.stepY !== 0) control.forward(motion.stepY * speed, false)
  }, 0)

  const spaceMouseView: SpaceMouseView = {
    read: () => {
      const control = controls.current
      if (!control) return null
      const { distance } = control
      control.getPosition(tempPosition, false)
      return {
        kind: isPerspectiveCamera(camera) ? 'perspective' : 'orthographic',
        // From the orbit's angles: they still say which way is up in a top view.
        camera: spaceMouseCamera
          .makeRotationFromEuler(
            spaceMouseEuler.set(control.polarAngle - Math.PI / 2, control.azimuthAngle, 0, 'YXZ'),
          )
          .setPosition(tempPosition),
        distance,
        viewWidth: getCameraViewWidth(camera, distance, viewportSize),
        aspect: getCameraViewAspect(viewportSize),
        bounds: () => openingBounds(Object.values(useScene.getState().nodes)),
      }
    },
    begin: () => beginLocalCameraInteraction(),
    move: (motion) => {
      const control = controls.current
      if (!control) return
      void control.truck(motion.right, -motion.up, false)
      void control.rotate(motion.azimuth, motion.polar, false)
      if (isOrthographicCamera(camera)) {
        control.zoomBy(1 / motion.widthFactor)
      } else {
        control.advance(motion.forward)
      }
      invalidate()
    },
    end: () => cameraDraggingLifecycle.end(),
  }
  const planNavigates = useEditor((s) => visibleScene(s) === '2d')
  useSpaceMouseNavigation(spaceMouseView, !(isFirstPersonMode || planNavigates))

  // Configure mouse buttons based on control mode and camera mode
  const mouseButtons = useMemo(() => {
    // Use ZOOM for orthographic camera, DOLLY for perspective camera
    const wheelAction =
      cameraMode === 'orthographic'
        ? CameraControlsImpl.ACTION.ZOOM
        : CameraControlsImpl.ACTION.DOLLY

    // Left click selects, in Preview as in the published viewer.
    return {
      left: CameraControlsImpl.ACTION.NONE,
      middle: CameraControlsImpl.ACTION.SCREEN_PAN,
      right: CameraControlsImpl.ACTION.ROTATE,
      wheel: wheelAction,
    }
  }, [cameraMode])

  // Touch gestures (mobile / trackpad).
  // - One finger drag    → rotate by default (much easier on a phone), but
  //                        falls back to NONE while the editor owns the drag —
  //                        placing/moving something, box-select, or a brush mode
  //                        — so the editor's pointer handlers (place tool,
  //                        drag-to-move endpoint, marquee selection drag, paint
  //                        and sculpt strokes) keep priority over the camera.
  //                        In preview mode it's TOUCH_TRUCK (pan), matching
  //                        preview's left = SCREEN_PAN.
  // - Two finger pinch   → zoom + pan together (TOUCH_DOLLY_TRUCK for
  //                        perspective, TOUCH_ZOOM_TRUCK for orthographic).
  // - Three finger drag  → rotate, so the camera is always orbitable even
  //                        when one-finger is suppressed by an active
  //                        editor action.
  const tool = useEditor((s) => s.tool)
  const mode = useEditor((s) => s.mode)
  const selectionTool = useEditor((s) => s.floorplanSelectionTool)
  const movingNode = useMovingNode()
  const endpointReshape = useEndpointReshape()
  const activeHandleDrag = useActiveHandleDrag()
  const isBoxSelectActive = mode === 'select' && selectionTool === 'marquee'
  // The mode term lives in `editorOwnsOneFingerDrag` rather than in this OR: a
  // brush mode owns the drag the way an armed tool does, but none of the
  // transient terms notice it (entering paint or sculpt *clears* `tool`, and its
  // scope is `painting`/`sculpting`, not `handle-drag`).
  const isInteracting = editorOwnsOneFingerDrag({
    mode,
    activeGesture: Boolean(
      tool || movingNode || endpointReshape || activeHandleDrag || isBoxSelectActive,
    ),
  })
  const touches = useMemo(() => {
    const twoFingerAction =
      cameraMode === 'orthographic'
        ? CameraControlsImpl.ACTION.TOUCH_ZOOM_TRUCK
        : CameraControlsImpl.ACTION.TOUCH_DOLLY_TRUCK

    const oneFingerAction = isPreviewMode
      ? CameraControlsImpl.ACTION.TOUCH_TRUCK
      : isInteracting
        ? CameraControlsImpl.ACTION.NONE
        : CameraControlsImpl.ACTION.TOUCH_ROTATE

    return {
      one: oneFingerAction,
      two: twoFingerAction,
      three: CameraControlsImpl.ACTION.TOUCH_ROTATE,
    }
  }, [cameraMode, isPreviewMode, isInteracting])

  useEffect(() => {
    if (isFirstPersonMode) return

    const keyState = {
      shiftRight: false,
      shiftLeft: false,
      controlRight: false,
      controlLeft: false,
      space: false,
    }
    let ownsNavigationCursor = false
    let panPointerId: number | null = null
    let panPointerButton: number | null = null

    const setNavigationCursor = (cursor: 'grab' | 'grabbing') => {
      document.body.style.cursor = cursor
      gl.domElement.style.cursor = cursor
      ownsNavigationCursor = true
    }

    const clearNavigationCursor = () => {
      if (
        ownsNavigationCursor &&
        (document.body.style.cursor === 'grab' || document.body.style.cursor === 'grabbing')
      ) {
        document.body.style.cursor = ''
      }
      if (ownsNavigationCursor && gl.domElement.style.cursor === 'grab') {
        gl.domElement.style.cursor = ''
      }
      if (ownsNavigationCursor && gl.domElement.style.cursor === 'grabbing') {
        gl.domElement.style.cursor = ''
      }
      ownsNavigationCursor = false
    }

    const updateNavigationCursor = () => {
      if (panPointerId !== null) {
        setNavigationCursor('grabbing')
        return
      }

      if (keyState.space) {
        setNavigationCursor('grab')
        return
      }

      clearNavigationCursor()
    }

    const updateConfig = () => {
      if (!controls.current) return

      const shift = keyState.shiftRight || keyState.shiftLeft
      const control = keyState.controlRight || keyState.controlLeft
      const space = keyState.space

      const wheelAction =
        cameraMode === 'orthographic'
          ? CameraControlsImpl.ACTION.ZOOM
          : CameraControlsImpl.ACTION.DOLLY
      controls.current.mouseButtons.wheel = wheelAction
      controls.current.mouseButtons.middle = CameraControlsImpl.ACTION.SCREEN_PAN
      controls.current.mouseButtons.right = CameraControlsImpl.ACTION.ROTATE
      if (space) {
        controls.current.mouseButtons.left = CameraControlsImpl.ACTION.SCREEN_PAN
      } else {
        controls.current.mouseButtons.left = CameraControlsImpl.ACTION.NONE
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyboardPanKey(event.code)) {
        if (acceptsKeyboardPan(event) && !planOwnsNavigation()) {
          syncKeyboardPanMotion(
            keyboardPanMotion.current,
            keyboardPanKeys.current,
            performance.now(),
          )
          const changed = setKeyboardPanKey(keyboardPanKeys.current, event.code, true)
          if (changed) beginLocalCameraInteraction()
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }

      if (event.code === 'Space') {
        if (isEditableKeyboardTarget(event.target)) return
        event.preventDefault()
        keyState.space = true
        updateNavigationCursor()
      }
      if (event.code === 'ShiftRight') {
        keyState.shiftRight = true
      }
      if (event.code === 'ShiftLeft') {
        keyState.shiftLeft = true
      }
      if (event.code === 'ControlRight') {
        keyState.controlRight = true
      }
      if (event.code === 'ControlLeft') {
        keyState.controlLeft = true
      }
      updateConfig()
    }

    const onKeyUp = (event: KeyboardEvent) => {
      if (isKeyboardPanKey(event.code)) {
        syncKeyboardPanMotion(keyboardPanMotion.current, keyboardPanKeys.current, performance.now())
        const changed = setKeyboardPanKey(keyboardPanKeys.current, event.code, false)
        if (changed) {
          if (!hasKeyboardPanInput(keyboardPanKeys.current)) {
            cameraDraggingLifecycle.end()
          }
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }

      if (event.code === 'Space') {
        keyState.space = false
        if (panPointerButton === 0) {
          panPointerId = null
          panPointerButton = null
        }
        updateNavigationCursor()
      }
      if (event.code === 'ShiftRight') {
        keyState.shiftRight = false
      }
      if (event.code === 'ShiftLeft') {
        keyState.shiftLeft = false
      }
      if (event.code === 'ControlRight') {
        keyState.controlRight = false
      }
      if (event.code === 'ControlLeft') {
        keyState.controlLeft = false
      }
      updateConfig()
    }

    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !gl.domElement.contains(event.target)) return
      if (event.button !== 1 && !(event.button === 0 && keyState.space)) return

      panPointerId = event.pointerId
      panPointerButton = event.button
      updateNavigationCursor()
    }

    const onWheel = (event: WheelEvent) => {
      // Zooming in carries on past the closest orbit, the target with it; zooming out stops at
      // the farthest, or the eye would drift off the site. Seen before the controls' own listener.
      if (controls.current) controls.current.infinityDolly = event.deltaY < 0
      beginLocalCameraInteraction()
      cameraDraggingLifecycle.scheduleEnd()
    }

    const onPointerUp = (event: PointerEvent) => {
      if (panPointerId === null) return
      if (event.type !== 'pointercancel' && event.pointerId !== panPointerId) return
      if (event.type !== 'pointercancel' && event.button !== panPointerButton) return

      panPointerId = null
      panPointerButton = null
      updateNavigationCursor()
    }

    const onBlur = () => {
      keyState.space = false
      clearKeyboardPanKeys(keyboardPanKeys.current)
      panPointerId = null
      panPointerButton = null
      clearNavigationCursor()
      cameraDraggingLifecycle.end()
      updateConfig()
    }

    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('keyup', onKeyUp)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', onPointerUp, true)
    window.addEventListener('blur', onBlur)
    gl.domElement.addEventListener('wheel', onWheel, { capture: true, passive: true })
    updateConfig()

    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      window.removeEventListener('pointercancel', onPointerUp, true)
      window.removeEventListener('blur', onBlur)
      gl.domElement.removeEventListener('wheel', onWheel, true)
      clearKeyboardPanKeys(keyboardPanKeys.current)
      clearNavigationCursor()
      cameraDraggingLifecycle.end()
    }
  }, [beginLocalCameraInteraction, cameraDraggingLifecycle, cameraMode, gl, isFirstPersonMode])

  const paintIsolationRestore = useRef<{
    position: Vector3
    target: Vector3
    zoom: number
    /** Which projection `zoom` belongs to. */
    orthographic: boolean
  } | null>(null)
  // The pose the camera is animating back to after isolation ends. Another
  // object picked before it arrives keeps that pose as its bookmark, not the
  // in-between one (the live zoom has no end value to read). It lasts only
  // for that animation: the camera coming to rest, or the user taking over,
  // drops it, so it can never stand in for a view left later. Cleared from the
  // controls' own rest and start callbacks, which follow the live instance (a
  // projection switch builds a new one). First person drops it too: it takes
  // the camera off the orbit controls, whose events then never come.
  const paintIsolationReturning = useRef<typeof paintIsolationRestore.current>(null)
  // The pose to return to once isolation has ended while the controls were not
  // mounted (a projection switch rebuilding them): applied from the frame loop
  // once they are, instead of being dropped.
  const paintIsolationReturnPending = useRef<typeof paintIsolationRestore.current>(null)
  const isolatedZoneId = useViewer((state) => state.isolatedZoneId)
  const roomIsolationSession = useMemo(
    () =>
      createRoomIsolationCameraSession({
        getCameraMode: () => useViewer.getState().cameraMode,
        setCameraMode: (mode) => useViewer.getState().setCameraMode(mode),
      }),
    [],
  )
  // `controlstart` fires only for user pointer interactions. Pointerdowns
  // mapped to ACTION.NONE must not flag the camera as dragging because no
  // rest/sleep event follows to clear the flag.
  const handleControlStart = useCallback(() => {
    paintIsolationReturning.current = null
    roomIsolationSession.onControlStart(controls.current)
    beginLocalCameraInteraction({
      dragging: controls.current
        ? controls.current.currentAction !== CameraControlsImpl.ACTION.NONE
        : false,
    })
  }, [beginLocalCameraInteraction, roomIsolationSession])

  // Preview opens on the editor's floor (or building, or site) framed the
  // viewer's way; afterwards only the viewer navigation moves the camera
  // (`camera-controls:frame`), never a canvas selection.
  useEffect(() => {
    if (!(isPreviewMode && controls.current) || isFirstPersonMode) return

    const nodes = useScene.getState().nodes
    const { selection: opening } = useViewer.getState()
    const openingNodeId = opening.levelId ?? opening.buildingId
    let node = openingNodeId ? nodes[openingNodeId as AnyNodeId] : null

    if (!openingNodeId) {
      const site = nodesOfKind(nodes, 'site')[0]
      node = site || null
    }
    if (!node) return

    // Check if node has a saved camera
    const previewView = savedView(node)
    if (previewView) {
      const frame = requestAnimationFrame(() => {
        if (isFirstPersonMode) return
        applyOrDeferSavedView(previewView, true)
      })
      return () => cancelAnimationFrame(frame)
    }
    if (node.camera) return

    if (!openingNodeId) return

    // Calculate camera position from bounding box
    const object3D = sceneRegistry.nodes.get(openingNodeId)
    if (!object3D) return

    worldBounds(object3D, tempBox)
    tempBox.getCenter(tempCenter)
    tempBox.getSize(tempSize)

    const maxDim = Math.max(tempSize.x, tempSize.y, tempSize.z)
    const distance = Math.max(maxDim * 2, 15)

    controls.current.setLookAt(
      tempCenter.x + distance * 0.7,
      tempCenter.y + distance * 0.5,
      tempCenter.z + distance * 0.7,
      tempCenter.x,
      tempCenter.y,
      tempCenter.z,
      true,
    )
  }, [applyOrDeferSavedView, isPreviewMode, isFirstPersonMode])

  // Preset capture auto-framing — when `setCaptureMode({ mode: 'preset',
  // isolated })` fires, fly the camera to a pose that fits the union
  // bounds of the isolated subtree inside the locked square crop. The
  // user can still pan / orbit / zoom from there; we only set the
  // initial pose. On exit (`mode: 'idle'`), we restore the previous
  // pose so the user lands back exactly where they were before the
  // modal opened.
  const captureMode = useEditor((s) => s.captureMode)
  useEffect(() => {
    if (isFirstPersonMode) return
    if (!controls.current) return
    if (captureMode.mode !== 'preset') return
    const ids = captureMode.isolated
    if (ids.length === 0) return

    // Stash the pre-capture pose so we can restore it on exit. Using
    // a ref keeps the value across the cleanup phase without
    // re-renders.
    const restorePos = new Vector3()
    const restoreTarget = new Vector3()
    controls.current.getPosition(restorePos)
    controls.current.getTarget(restoreTarget)

    // Union the bounds of every isolated subtree root. `worldBounds`
    // walks the Three.js descendants and compiled parts, so this picks up
    // synthesized children (door/window cutouts under a wall, etc.).
    tempBox.makeEmpty()
    for (const id of ids) {
      const obj = sceneRegistry.nodes.get(id)
      if (!obj) continue
      const sub = worldBounds(obj)
      if (!sub.isEmpty()) tempBox.union(sub)
    }
    if (captureMode.framingBounds) {
      const { center, max, min, size } = captureMode.framingBounds
      const fallbackHeight = Math.max(Math.max(size[0], size[1]) * 0.35, 2.5)
      const minY = tempBox.isEmpty() ? 0 : tempBox.min.y
      const maxY = tempBox.isEmpty() ? fallbackHeight : tempBox.max.y
      tempBox.min.set(min[0], minY, min[1])
      tempBox.max.set(max[0], Math.max(maxY, minY + 0.1), max[1])
      tempCenter.set(center[0], (tempBox.min.y + tempBox.max.y) / 2, center[1])
      tempSize.set(size[0], tempBox.max.y - tempBox.min.y, size[1])
    } else {
      if (tempBox.isEmpty()) return

      tempBox.getCenter(tempCenter)
      tempBox.getSize(tempSize)
    }

    // Distance heuristic: fit the subject inside the 75%-of-shorter-
    // side square crop with comfortable padding. Multiplier 2.4 leaves
    // ~25-30% margin around the bounds so the user can frame without
    // immediately needing to zoom out, but isn't so far away that the
    // subject reads as small in the thumbnail.
    const maxDim = Math.max(tempSize.x, tempSize.y, tempSize.z)
    const distance = Math.max(maxDim * 2.4, 4)

    // Frame the subject from a 3/4 view of its front face. The node's
    // local +Z is its forward axis in this scene's authoring convention
    // (the face the user sets up to be photographed). When a single
    // subtree is isolated we read its yaw and rotate the camera around
    // the bounds center so the framing follows the user's authored
    // orientation; for multi-isolate sets we fall back to world +Z.
    // The 3/4 view offsets the camera by 35° to the right of dead-on
    // so both the front face and a side are visible — the "nice angle"
    // that reads as a product shot rather than a flat elevation. ~25°
    // elevation keeps the top visible without going isometric.
    const SIDE_OFFSET_RAD = (35 * Math.PI) / 180
    const ELEVATION_RAD = (25 * Math.PI) / 180
    let yaw = 0
    if (ids.length === 1) {
      const node = useScene.getState().nodes[ids[0] as AnyNodeId]
      if (node && 'rotation' in node) {
        const r = (node as { rotation?: unknown }).rotation
        if (typeof r === 'number') yaw = r
        else if (Array.isArray(r)) yaw = (r as [number, number, number])[1] ?? 0
      }
    }
    // World-space direction the camera should sit *along* relative to
    // bounds center: in front (object's local +Z under yaw) + a right
    // offset around Y for the 3/4 read.
    const viewAngle = yaw + SIDE_OFFSET_RAD
    const horizontal = distance * Math.cos(ELEVATION_RAD)
    const elevation = distance * Math.sin(ELEVATION_RAD)
    controls.current.setLookAt(
      tempCenter.x + Math.sin(viewAngle) * horizontal,
      tempCenter.y + elevation,
      tempCenter.z + Math.cos(viewAngle) * horizontal,
      tempCenter.x,
      tempCenter.y,
      tempCenter.z,
      true,
    )

    return () => {
      // Cleanup runs on captureMode change *or* unmount. Restore the
      // pre-capture pose only if the controls are still around (during
      // unmount they might be torn down already).
      if (!controls.current) return
      controls.current.setLookAt(
        restorePos.x,
        restorePos.y,
        restorePos.z,
        restoreTarget.x,
        restoreTarget.y,
        restoreTarget.z,
        true,
      )
    }
  }, [captureMode, isFirstPersonMode])

  // First person takes the camera off the orbit controls: no rest will come
  // to end a return from isolation, so the bookmark of it goes now.
  useEffect(() => {
    if (!isFirstPersonMode) return
    paintIsolationReturning.current = null
    paintIsolationReturnPending.current = null
    roomIsolationSession.onFirstPersonEnter(controls.current)
  }, [isFirstPersonMode, roomIsolationSession])
  // Isolated painting: when an object is picked, remember where the camera was
  // and return there when it is let go; in between, each view request looks
  // square-on at one of the object's own sides, fitted to the viewport.
  // Read at framing time, not a dependency: a resize must not undo the user's
  // orbit around the isolated object, only a view request re-frames it.
  const paintIsolationViewport = useRef(viewportSize)
  paintIsolationViewport.current = viewportSize
  // Looks square-on at the isolated object's side for the current view, fitted
  // to the viewport; false while the object is not mounted or has no bounds yet.
  const framePaintIsolation = (control: CameraControlsImpl, targetId: AnyNodeId): boolean => {
    const object = sceneRegistry.nodes.get(targetId)
    if (!object) return false
    const yaw = paintIsolationYaw(object)
    const bounds = paintIsolationBounds(object, yaw)
    if (!bounds) return false
    const { view } = usePaintIsolation.getState()
    const { direction, width, height, depth } = paintIsolationViewDirection(view, yaw, bounds.size)
    // Fit the facing side with a margin around it.
    const margin = 1.25
    const aspect = getCameraViewAspect(paintIsolationViewport.current)
    const camera = control.camera
    let distance: number
    if (isPerspectiveCamera(camera)) {
      const halfFov = (camera.getEffectiveFOV() * Math.PI) / 360
      const fitHeight = Math.max(height, width / aspect) * margin
      distance = fitHeight / 2 / Math.tan(halfFov) + depth / 2
    } else {
      distance = Math.max(width, height, depth) * 2 + 2
      if (isOrthographicCamera(camera)) {
        const viewHeight = camera.top - camera.bottom
        const fitHeight = Math.max(height, width / aspect) * margin
        control.zoomTo(clampCameraControlZoom(control, viewHeight / fitHeight), true)
      }
    }
    distance = clampCameraControlDistance(control, distance)
    const { center } = bounds
    control.setLookAt(
      center.x + direction.x * distance,
      center.y + direction.y * distance,
      center.z + direction.z * distance,
      center.x,
      center.y,
      center.z,
      true,
    )
    return true
  }
  // The pose to return to once isolation ends, taken before the first framing
  // moves the camera: from the effect, or from the frame loop when the
  // controls were still mounting then.
  const keepPaintIsolationRestore = (control: CameraControlsImpl) => {
    if (!paintIsolationRestore.current) {
      const returning = paintIsolationReturning.current ?? paintIsolationReturnPending.current
      if (returning) {
        paintIsolationRestore.current = returning
      } else {
        // One moment for all three: the live pose and the live zoom.
        const position = new Vector3()
        const target = new Vector3()
        control.getPosition(position, false)
        control.getTarget(target, false)
        paintIsolationRestore.current = {
          position,
          target,
          zoom: control.camera.zoom,
          orthographic: isOrthographicCamera(control.camera),
        }
      }
    }
    paintIsolationReturning.current = null
    paintIsolationReturnPending.current = null
  }
  // Animates back to the pose kept before isolation, and remembers it as the
  // pose being returned to until the camera arrives.
  const returnFromPaintIsolation = (
    control: CameraControlsImpl,
    restore: NonNullable<typeof paintIsolationRestore.current>,
  ) => {
    // The isolation fit zooms an orthographic camera: put the zoom back too,
    // unless the projection changed meanwhile and the zoom is not its own.
    const zoom = paintIsolationRestoreZoom(restore, control.camera)
    if (zoom !== null) control.zoomTo(zoom, true)
    control.setLookAt(
      restore.position.x,
      restore.position.y,
      restore.position.z,
      restore.target.x,
      restore.target.y,
      restore.target.z,
      true,
    )
    paintIsolationReturning.current = restore
  }
  // The isolated object the framing still waits for, retried each frame.
  const paintIsolationFramePending = useRef<AnyNodeId | null>(null)
  useFrame(() => {
    // Only with nothing isolated: another object picked meanwhile takes the
    // pending pose as its own bookmark (`keepPaintIsolationRestore`), so it is
    // left for that, not dropped.
    const pendingReturn = paintIsolationReturnPending.current
    if (
      pendingReturn &&
      controls.current &&
      !isFirstPersonMode &&
      usePaintIsolation.getState().targetId === null
    ) {
      paintIsolationReturnPending.current = null
      returnFromPaintIsolation(controls.current, pendingReturn)
    }
    const targetId = paintIsolationFramePending.current
    if (!targetId) return
    const control = controls.current
    if (!control) return
    if (isFirstPersonMode || usePaintIsolation.getState().targetId !== targetId) {
      paintIsolationFramePending.current = null
      return
    }
    keepPaintIsolationRestore(control)
    if (framePaintIsolation(control, targetId)) paintIsolationFramePending.current = null
  })
  // A projection switch mounts a new camera, at its default pose, and a new
  // controls instance: an isolated object is framed again on it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each view request re-frames, even for the same view; a new camera re-frames too
  useEffect(() => {
    const control = controls.current
    paintIsolationFramePending.current = null
    if (paintIsolationTarget === null) {
      // The pose kept at isolation, one still waiting for controls, or one the
      // camera was still animating back to when a projection switch rebuilt
      // the camera at its default pose.
      const restore =
        paintIsolationRestore.current ??
        paintIsolationReturnPending.current ??
        paintIsolationReturning.current
      paintIsolationRestore.current = null
      paintIsolationReturnPending.current = null
      // Let go of the saved pose while walking: kept, it would land on the
      // camera later, when first person ends.
      if (!restore || isFirstPersonMode) return
      // Controls still mounting: the frame loop returns once they are in.
      if (!control) {
        paintIsolationReturnPending.current = restore
        return
      }
      returnFromPaintIsolation(control, restore)
      return
    }
    if (isFirstPersonMode) return
    if (!control) {
      // Controls still mounting: the frame loop frames once they are in.
      paintIsolationFramePending.current = paintIsolationTarget
      return
    }
    keepPaintIsolationRestore(control)
    // Not there yet (still mounting, or a model still loading its meshes):
    // framed from the frame loop once it is.
    paintIsolationFramePending.current = framePaintIsolation(control, paintIsolationTarget)
      ? null
      : paintIsolationTarget
  }, [paintIsolationTarget, paintIsolationViewRequest, isFirstPersonMode, camera])

  // Interactive Blender `/` room isolation camera framing: bookmark live pose/projection/zoom
  // once on entry, ease smoothly (~300 ms, or snap under prefers-reduced-motion) while preserving
  // current orbit direction, and restore smoothly on exit.
  useFrame(() => {
    roomIsolationSession.onFrame({
      control: controls.current,
      isolatedZoneId: useViewer.getState().isolatedZoneId,
      nodes: useScene.getState().nodes,
      aspect: getCameraViewAspect(paintIsolationViewport.current),
      isFirstPersonMode,
      animate: framingAnimates(),
    })
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-frame on projection switch (`camera`) while isolated
  useEffect(() => {
    roomIsolationSession.onIsolationChange({
      zoneId: isolatedZoneId,
      control: controls.current,
      nodes: useScene.getState().nodes,
      aspect: getCameraViewAspect(paintIsolationViewport.current),
      isFirstPersonMode,
      animate: framingAnimates(),
    })
  }, [isolatedZoneId, isFirstPersonMode, camera, roomIsolationSession])
  useEffect(
    () => () => {
      roomIsolationSession.dispose(controls.current)
    },
    [roomIsolationSession],
  )

  useEffect(() => {
    const handleNodeCapture = ({ nodeId }: CameraControlEvent) => {
      if (isFirstPersonMode || !controls.current) return
      const state = useScene.getState()
      state.updateNode(nodeId, {
        camera: captureSavedCameraView(
          controls.current,
          controls.current.camera,
          useViewer.getState().cameraMode,
        ),
      })
    }
    const handleNodeView = ({ nodeId }: CameraControlEvent) => {
      if (isFirstPersonMode) return
      const node = useScene.getState().nodes[nodeId]
      const view = node ? savedView(node) : null
      if (!view) return
      applyOrDeferSavedView(view, true)
    }

    const handleTopView = () => {
      if (isFirstPersonMode || !controls.current || planOwnsNavigation()) return

      const currentPolarAngle = controls.current.polarAngle

      // Toggle: if already near top view (< 0.1 radians ≈ 5.7°), go back to 45°
      // Otherwise, go to top view (0°)
      const targetAngle = currentPolarAngle < 0.1 ? Math.PI / 4 : 0

      controls.current.rotatePolarTo(targetAngle, true)
    }

    const handleOrbitCW = () => {
      if (isFirstPersonMode || !controls.current || planOwnsNavigation()) return

      const currentAzimuth = controls.current.azimuthAngle
      const currentPolar = controls.current.orbitPolarAngle
      // Round to nearest 90° increment, then rotate 90° clockwise
      const rounded = Math.round(currentAzimuth / (Math.PI / 2)) * (Math.PI / 2)
      const target = rounded - Math.PI / 2

      controls.current.rotateTo(target, currentPolar, true)
    }

    const handleOrbitCCW = () => {
      if (isFirstPersonMode || !controls.current || planOwnsNavigation()) return

      const currentAzimuth = controls.current.azimuthAngle
      const currentPolar = controls.current.orbitPolarAngle
      // Round to nearest 90° increment, then rotate 90° counter-clockwise
      const rounded = Math.round(currentAzimuth / (Math.PI / 2)) * (Math.PI / 2)
      const target = rounded + Math.PI / 2

      controls.current.rotateTo(target, currentPolar, true)
    }

    const handleNodeFocus = ({ nodeId }: CameraControlEvent) => {
      focusNode(nodeId)
    }

    const handleFrame = (event: CameraControlFrameEvent) => {
      if (isFirstPersonMode) return
      const view = event.pose ? readSavedCameraView(event.pose) : null
      if (view) {
        applyOrDeferSavedView(view, framingAnimates())
        return
      }
      if (!controls.current) return
      cancelPoseApplication()
      frameViewerCamera(controls.current, controls.current.camera, event)
    }

    const handleFitScene = ({ bounds }: CameraControlFitSceneEvent) => {
      // While the project is opening, a fit (the load's own, or a new scene arriving) is the
      // opening frame: it frames everything drawn, scans included, which the plan's node bounds
      // leave out. Taking it here keeps the two from overriding each other.
      // With nothing drawn to frame yet (no building or scan meshes), the load's own fit applies.
      if (openingFrame.current === 'framing' && reframeOpening.current?.()) return
      const plan = planFitSceneOnEvent({
        isPreviewMode,
        isFirstPersonMode,
        hasControls: !!controls.current,
        bounds: bounds ?? null,
        groundY: orbitGroundY(
          lastLevelId.current,
          useViewer.getState().levelMode,
          bounds?.center[0] ?? 0,
          bounds?.center[1] ?? 0,
        ),
      })
      if (plan.action === 'ignore') return
      if (plan.action === 'queue') {
        pendingFitSceneRef.current = plan.pending
        // Orbit path with a not-yet-attached ref: retry next frame.
        if (!isFirstPersonMode) requestAnimationFrame(flushPendingFitScene)
        return
      }
      pendingFitSceneRef.current = null
      if (controls.current) {
        const dynamicMax = sceneMaxOrbitDistance(useScene.getState().nodes)
        controls.current.maxDistance = Math.max(controls.current.maxDistance, dynamicMax)
        applyFitLookAt(controls.current, plan.lookAt)
      }
    }

    // Any other camera command ends the opening follow, so its timers never pull the camera back.
    const endOpening = () => {
      if (openingFrame.current === 'framing') settleOpening()
    }
    const openingEnders = [
      'camera-controls:capture',
      'camera-controls:focus',
      'camera-controls:frame',
      'camera-controls:view',
      'camera-controls:top-view',
      'camera-controls:orbit-cw',
      'camera-controls:orbit-ccw',
    ] as const
    for (const event of openingEnders) emitter.on(event, endOpening)
    emitter.on('camera-controls:capture', handleNodeCapture)
    emitter.on('camera-controls:focus', handleNodeFocus)
    emitter.on('camera-controls:frame', handleFrame)
    emitter.on('camera-controls:view', handleNodeView)
    emitter.on('camera-controls:top-view', handleTopView)
    emitter.on('camera-controls:orbit-cw', handleOrbitCW)
    emitter.on('camera-controls:orbit-ccw', handleOrbitCCW)
    emitter.on('camera-controls:fit-scene', handleFitScene)

    return () => {
      for (const event of openingEnders) emitter.off(event, endOpening)
      emitter.off('camera-controls:capture', handleNodeCapture)
      emitter.off('camera-controls:focus', handleNodeFocus)
      emitter.off('camera-controls:frame', handleFrame)
      emitter.off('camera-controls:view', handleNodeView)
      emitter.off('camera-controls:top-view', handleTopView)
      emitter.off('camera-controls:orbit-cw', handleOrbitCW)
      emitter.off('camera-controls:orbit-ccw', handleOrbitCCW)
      emitter.off('camera-controls:fit-scene', handleFitScene)
    }
  }, [
    applyOrDeferSavedView,
    cancelPoseApplication,
    flushPendingFitScene,
    focusNode,
    isPreviewMode,
    isFirstPersonMode,
    settleOpening,
  ])

  // Apply a fit that arrived while first-person (orbit unmounted). Wait one
  // frame so CameraControls can remount and attach its ref.
  useEffect(() => {
    if (isFirstPersonMode || isPreviewMode || !pendingFitSceneRef.current) return
    const frame = requestAnimationFrame(flushPendingFitScene)
    return () => cancelAnimationFrame(frame)
  }, [flushPendingFitScene, isFirstPersonMode, isPreviewMode])

  const onTransitionStart = useCallback(() => {
    cameraDraggingLifecycle.begin()
  }, [cameraDraggingLifecycle])

  const onRest = useCallback(() => {
    // The camera came to rest: a return from isolation, if any, has arrived.
    paintIsolationReturning.current = null
    roomIsolationSession.onRest(controls.current)
    cameraDraggingLifecycle.end()
  }, [cameraDraggingLifecycle, roomIsolationSession])

  // Off screen the 3D view draws no frames, so a camera sent somewhere (the opening fit, a level
  // change) never comes to rest there, and the plan's tools wait for it.
  const offScreen = useEditor((s) => !['3d', 'split'].includes(visibleScene(s) ?? ''))
  useLayoutEffect(() => {
    cameraDraggingLifecycle.setPaused(paused || renderPaused || offScreen)
  }, [cameraDraggingLifecycle, offScreen, paused, renderPaused])

  const onControlEnd = useCallback(() => {
    // A mapped-button tap with zero camera movement never wakes the
    // controls, so no rest/sleep follows — clear the dragging flag on
    // release. While damping is still settling (`active`), rest/sleep
    // clears it instead.
    if (!controls.current?.active) {
      cameraDraggingLifecycle.end()
    }
  }, [cameraDraggingLifecycle])

  // The wheel dollies toward the cursor and, at the closest orbit, carries the
  // target on (infinity dolly), so the eye goes right up to a window's trim
  // or through a doorway rather than stopping short of the orbit's pivot.
  // Preset capture frames a single small subtree and orbits it closer still.
  const isPresetCapture = captureMode.mode === 'preset'
  const minDistance = isPresetCapture || paintIsolationTarget !== null ? 0.25 : 0.5
  // Dynamic zoom-out bound scaled to the 3D scene/terrain bounding box (min 100 m,
  // or 1500 m when Google Earth / mapped surroundings replace the ground disc).
  const groundReplaced = useSceneGroundReplacement()
  const maxDistance = useScene((state) => sceneMaxOrbitDistance(state.nodes, groundReplaced))
  useLayoutEffect(() => {
    if (controls.current) controls.current.maxDistance = maxDistance
  }, [maxDistance, camera, isFirstPersonMode])

  if (isFirstPersonMode) {
    return null
  }

  return (
    <CameraControls
      azimuthRotateSpeed={ORBIT_ROTATE_SPEED}
      dollyToCursor
      makeDefault
      maxDistance={maxDistance}
      impl={FloorAwareCameraControls}
      maxPolarAngle={maxPolarAngle}
      minDistance={minDistance}
      minPolarAngle={0}
      mouseButtons={mouseButtons}
      onControlEnd={onControlEnd}
      onControlStart={handleControlStart}
      onUpdate={handleCameraUpdate}
      onRest={onRest}
      polarRotateSpeed={ORBIT_ROTATE_SPEED}
      onSleep={onRest}
      onTransitionStart={onTransitionStart}
      ref={controls}
      restThreshold={0.01}
      touches={touches}
    />
  )
}
