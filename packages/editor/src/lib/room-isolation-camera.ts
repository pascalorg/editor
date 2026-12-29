import { type AnyNode, sceneRegistry, type ZoneNode } from '@pascal-app/core'
import { Box3, type Camera, type OrthographicCamera, type PerspectiveCamera, Vector3 } from 'three'

/**
 * Critically-damped smoothTime for Blender `/` room isolation transitions.
 * Settles ~90–95% within ~300 ms while respecting `CameraControlsImpl` damping and interruption.
 */
export const ROOM_ISOLATION_SMOOTH_TIME = 0.09
const ROOM_ISOLATION_FIT_MARGIN = 1.25
const MIN_ORBIT_ELEVATION_Y = 0.25
const DEFAULT_ORBIT_ELEVATION_Y = 0.42

export type RoomIsolationCameraMode = 'perspective' | 'orthographic'

export type RoomIsolationBookmark = {
  position: Vector3
  target: Vector3
  zoom: number
  cameraMode: RoomIsolationCameraMode
}

export type RoomIsolationCameraControl = {
  camera: Camera & { zoom: number }
  smoothTime: number
  minDistance: number
  maxDistance: number
  minZoom: number
  maxZoom: number
  getPosition: (target: Vector3, receiveEndValue?: boolean) => Vector3
  getTarget: (target: Vector3, receiveEndValue?: boolean) => Vector3
  setLookAt: (
    positionX: number,
    positionY: number,
    positionZ: number,
    targetX: number,
    targetY: number,
    targetZ: number,
    enableTransition?: boolean,
  ) => unknown
  zoomTo: (zoom: number, enableTransition?: boolean) => unknown
}

function isPerspectiveCamera(camera: Camera): camera is PerspectiveCamera {
  return (camera as PerspectiveCamera).isPerspectiveCamera === true
}

function isOrthographicCamera(camera: Camera): camera is OrthographicCamera {
  return (camera as OrthographicCamera).isOrthographicCamera === true
}

function clampDistance(control: RoomIsolationCameraControl, distance: number): number {
  const min = Number.isFinite(control.minDistance) ? control.minDistance : 0.25
  const max = Number.isFinite(control.maxDistance) ? control.maxDistance : 1000
  return Math.max(min, Math.min(max, distance))
}

function clampZoom(control: RoomIsolationCameraControl, zoom: number): number {
  const min = Number.isFinite(control.minZoom) ? control.minZoom : 0.01
  const max = Number.isFinite(control.maxZoom) ? control.maxZoom : 1000
  return Math.max(min, Math.min(max, zoom))
}

/**
 * Computes the room's transformed world-space bounding box from its polygon and storey height
 * using its mounted level/zone world matrix (without mutating semantic matrices).
 * Returns `null` while the zone's level/object is not mounted yet.
 */
export function roomIsolationWorldBounds(
  zoneId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): Box3 | null {
  const zone = nodes[zoneId]
  if (zone?.type !== 'zone' || zone.polygon.length < 3) return null
  const level = zone.parentId ? nodes[zone.parentId] : undefined
  if (level?.type !== 'level') return null

  const frameObj = sceneRegistry.nodes.get(level.id) ?? sceneRegistry.nodes.get(zone.id)
  if (!frameObj) return null

  frameObj.updateWorldMatrix(true, false)
  const height = Math.max(0.5, level.height ?? 2.5)
  const box = new Box3()
  const pt = new Vector3()
  for (const [x, z] of zone.polygon) {
    pt.set(x, 0, z).applyMatrix4(frameObj.matrixWorld)
    box.expandByPoint(pt)
    pt.set(x, height, z).applyMatrix4(frameObj.matrixWorld)
    box.expandByPoint(pt)
  }
  return box.isEmpty() ? null : box
}

/**
 * Computes a fitted camera framing around `bounds` that preserves the current orbit heading
 * (lifting low/under-floor angles gently so the isolated room reads clearly).
 */
export function computeRoomIsolationFraming({
  bounds,
  currentPosition,
  currentTarget,
  camera,
  aspect,
  margin = ROOM_ISOLATION_FIT_MARGIN,
}: {
  bounds: Box3
  currentPosition: Vector3
  currentTarget: Vector3
  camera: Camera & { zoom: number }
  aspect: number
  margin?: number
}): { position: Vector3; target: Vector3; distance: number; zoom: number | null } {
  const center = bounds.getCenter(new Vector3())
  const size = bounds.getSize(new Vector3())

  const dir = currentPosition.clone().sub(currentTarget)
  if (dir.lengthSq() < 1e-6) {
    dir.set(1, 1, 1).normalize()
  } else {
    dir.normalize()
    if (dir.y < MIN_ORBIT_ELEVATION_Y) {
      const horiz = Math.hypot(dir.x, dir.z)
      if (horiz < 1e-5) {
        dir.set(1, 1, 1).normalize()
      } else {
        const clampedY = DEFAULT_ORBIT_ELEVATION_Y
        const horizScale = Math.sqrt(1 - clampedY * clampedY) / horiz
        dir.set(dir.x * horizScale, clampedY, dir.z * horizScale)
      }
    }
  }

  const worldUp = Math.abs(dir.y) > 0.98 ? new Vector3(0, 0, -1) : new Vector3(0, 1, 0)
  const right = new Vector3().crossVectors(worldUp, dir).normalize()
  const up = new Vector3().crossVectors(dir, right).normalize()

  let minR = Number.POSITIVE_INFINITY
  let maxR = Number.NEGATIVE_INFINITY
  let minU = Number.POSITIVE_INFINITY
  let maxU = Number.NEGATIVE_INFINITY
  let minD = Number.POSITIVE_INFINITY
  let maxD = Number.NEGATIVE_INFINITY
  const corner = new Vector3()
  const rel = new Vector3()
  for (let i = 0; i < 8; i++) {
    corner.set(
      i & 1 ? bounds.max.x : bounds.min.x,
      i & 2 ? bounds.max.y : bounds.min.y,
      i & 4 ? bounds.max.z : bounds.min.z,
    )
    rel.subVectors(corner, center)
    const r = rel.dot(right)
    const u = rel.dot(up)
    const d = rel.dot(dir)
    if (r < minR) minR = r
    if (r > maxR) maxR = r
    if (u < minU) minU = u
    if (u > maxU) maxU = u
    if (d < minD) minD = d
    if (d > maxD) maxD = d
  }

  const width = Math.max(0.5, maxR - minR)
  const height = Math.max(0.5, maxU - minU)
  const depth = Math.max(0.5, maxD - minD)
  const safeAspect = Math.max(aspect, 0.25)

  let distance: number
  let zoom: number | null = null
  if (isPerspectiveCamera(camera)) {
    const halfFov = (camera.getEffectiveFOV() * Math.PI) / 360
    const fitHeight = Math.max(height, width / safeAspect) * margin
    distance = fitHeight / (2 * Math.tan(halfFov)) + depth / 2
  } else {
    distance = Math.max(size.x, size.y, size.z) * 2 + 2
    if (isOrthographicCamera(camera)) {
      const viewHeight = Math.abs(camera.top - camera.bottom) || 1
      const fitHeight = Math.max(height, width / safeAspect) * margin
      zoom = viewHeight / Math.max(fitHeight, 0.01)
    }
  }

  const position = center.clone().addScaledVector(dir, distance)
  return { position, target: center, distance, zoom }
}

export type RoomIsolationCameraSession = {
  onIsolationChange: (params: {
    zoneId: ZoneNode['id'] | null
    control: RoomIsolationCameraControl | null
    nodes: Readonly<Record<string, AnyNode>>
    aspect: number
    isFirstPersonMode: boolean
    animate: boolean
  }) => 'none' | 'frame' | 'defer-frame' | 'return' | 'defer-return' | 'switch-projection'
  onFrame: (params: {
    control: RoomIsolationCameraControl | null
    isolatedZoneId: ZoneNode['id'] | null
    nodes: Readonly<Record<string, AnyNode>>
    aspect: number
    isFirstPersonMode: boolean
    animate: boolean
  }) => boolean
  onControlStart: (control: RoomIsolationCameraControl | null) => void
  onRest: (control: RoomIsolationCameraControl | null) => void
  onFirstPersonEnter: (control: RoomIsolationCameraControl | null) => void
  dispose: (control: RoomIsolationCameraControl | null) => void
  getState: () => {
    restore: RoomIsolationBookmark | null
    returning: RoomIsolationBookmark | null
    returnPending: RoomIsolationBookmark | null
    framePending: ZoneNode['id'] | null
  }
}

/**
 * Stateful camera controller for Blender `/` room isolation, mirroring `paintIsolation`:
 * - Bookmarks live position, target, zoom, and projection mode ONCE on entry (never overwritten
 *   during room-to-room switches or rapid re-entry while returning).
 * - Frames the room's transformed world bounds preserving orbit heading over ~300 ms (or snaps
 *   immediately when `animate` is false / `prefers-reduced-motion: reduce`).
 * - Smoothly restores the bookmarked pose, zoom, and projection mode on exit.
 */
export function createRoomIsolationCameraSession(deps: {
  getCameraMode: () => RoomIsolationCameraMode
  setCameraMode: (mode: RoomIsolationCameraMode) => void
  resolveBounds?: (zoneId: string, nodes: Readonly<Record<string, AnyNode>>) => Box3 | null
}): RoomIsolationCameraSession {
  const resolveBounds = deps.resolveBounds ?? roomIsolationWorldBounds

  let restore: RoomIsolationBookmark | null = null
  let returning: RoomIsolationBookmark | null = null
  let returnPending: RoomIsolationBookmark | null = null
  let framePending: ZoneNode['id'] | null = null
  let savedSmoothTime: number | null = null

  const applySmoothTime = (control: RoomIsolationCameraControl, animate: boolean) => {
    if (!animate) return
    if (savedSmoothTime === null) savedSmoothTime = control.smoothTime
    control.smoothTime = ROOM_ISOLATION_SMOOTH_TIME
  }

  const restoreSmoothTime = (control: RoomIsolationCameraControl | null) => {
    if (savedSmoothTime !== null && control) {
      control.smoothTime = savedSmoothTime
    }
    savedSmoothTime = null
  }

  const keepRestore = (control: RoomIsolationCameraControl) => {
    if (!restore) {
      const activeReturn = returning ?? returnPending
      if (activeReturn) {
        restore = activeReturn
      } else {
        const position = new Vector3()
        const target = new Vector3()
        control.getPosition(position, false)
        control.getTarget(target, false)
        restore = {
          position,
          target,
          zoom: control.camera.zoom,
          cameraMode: isOrthographicCamera(control.camera) ? 'orthographic' : 'perspective',
        }
      }
    }
    returning = null
    returnPending = null
  }

  const frameZone = (
    control: RoomIsolationCameraControl,
    zoneId: ZoneNode['id'],
    nodes: Readonly<Record<string, AnyNode>>,
    aspect: number,
    animate: boolean,
  ): boolean => {
    const bounds = resolveBounds(zoneId, nodes)
    if (!bounds) return false
    const currentPosition = control.getPosition(new Vector3(), false)
    const currentTarget = control.getTarget(new Vector3(), false)
    const framing = computeRoomIsolationFraming({
      bounds,
      currentPosition,
      currentTarget,
      camera: control.camera,
      aspect,
    })
    const distance = clampDistance(control, framing.distance)
    const dir = framing.position.clone().sub(framing.target).normalize()
    const pos = framing.target.clone().addScaledVector(dir, distance)
    applySmoothTime(control, animate)
    if (framing.zoom !== null && isOrthographicCamera(control.camera)) {
      control.zoomTo(clampZoom(control, framing.zoom), animate)
    }
    control.setLookAt(
      pos.x,
      pos.y,
      pos.z,
      framing.target.x,
      framing.target.y,
      framing.target.z,
      animate,
    )
    if (!animate) restoreSmoothTime(control)
    return true
  }

  const returnToBookmark = (
    control: RoomIsolationCameraControl,
    bookmark: RoomIsolationBookmark,
    animate: boolean,
  ) => {
    applySmoothTime(control, animate)
    const cameraMode: RoomIsolationCameraMode = isOrthographicCamera(control.camera)
      ? 'orthographic'
      : 'perspective'
    if (cameraMode === bookmark.cameraMode && control.camera.zoom !== bookmark.zoom) {
      control.zoomTo(clampZoom(control, bookmark.zoom), animate)
    }
    control.setLookAt(
      bookmark.position.x,
      bookmark.position.y,
      bookmark.position.z,
      bookmark.target.x,
      bookmark.target.y,
      bookmark.target.z,
      animate,
    )
    returning = animate ? bookmark : null
    if (!animate) restoreSmoothTime(control)
  }

  return {
    onIsolationChange({ zoneId, control, nodes, aspect, isFirstPersonMode, animate }) {
      framePending = null
      if (zoneId === null) {
        const bookmark = restore ?? returnPending ?? returning
        restore = null
        returnPending = null
        if (!bookmark || isFirstPersonMode) {
          returning = null
          restoreSmoothTime(control)
          return 'none'
        }
        if (deps.getCameraMode() !== bookmark.cameraMode) {
          returnPending = bookmark
          returning = null
          restoreSmoothTime(control)
          deps.setCameraMode(bookmark.cameraMode)
          return 'switch-projection'
        }
        if (!control) {
          returnPending = bookmark
          return 'defer-return'
        }
        const controlMode: RoomIsolationCameraMode = isOrthographicCamera(control.camera)
          ? 'orthographic'
          : 'perspective'
        if (controlMode !== bookmark.cameraMode) {
          returnPending = bookmark
          return 'defer-return'
        }
        returnToBookmark(control, bookmark, animate)
        return 'return'
      }

      if (isFirstPersonMode) return 'none'
      if (!control) {
        framePending = zoneId
        return 'defer-frame'
      }
      keepRestore(control)
      if (!frameZone(control, zoneId, nodes, aspect, animate)) {
        framePending = zoneId
        return 'defer-frame'
      }
      return 'frame'
    },

    onFrame({ control, isolatedZoneId, nodes, aspect, isFirstPersonMode, animate }) {
      let acted = false
      if (returnPending && control && !isFirstPersonMode && isolatedZoneId === null) {
        const controlMode: RoomIsolationCameraMode = isOrthographicCamera(control.camera)
          ? 'orthographic'
          : 'perspective'
        if (controlMode === returnPending.cameraMode) {
          const bookmark = returnPending
          returnPending = null
          returnToBookmark(control, bookmark, animate)
          acted = true
        }
      }
      if (framePending && control) {
        if (isFirstPersonMode || isolatedZoneId !== framePending) {
          framePending = null
        } else {
          keepRestore(control)
          if (frameZone(control, framePending, nodes, aspect, animate)) {
            framePending = null
            acted = true
          }
        }
      }
      return acted
    },

    onControlStart(control) {
      returning = null
      restoreSmoothTime(control)
    },

    onRest(control) {
      returning = null
      restoreSmoothTime(control)
    },

    onFirstPersonEnter(control) {
      returning = null
      returnPending = null
      framePending = null
      restoreSmoothTime(control)
    },

    dispose(control) {
      restore = null
      returning = null
      returnPending = null
      framePending = null
      restoreSmoothTime(control)
    },

    getState() {
      return { restore, returning, returnPending, framePending }
    },
  }
}
