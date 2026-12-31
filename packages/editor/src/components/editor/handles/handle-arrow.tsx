'use client'

import { type Cursor, emitter, sceneRegistry } from '@pascal-app/core'
import { markPureRaycast, STATIC_RENDER_LIVE_USER_DATA } from '@pascal-app/viewer'
import type { ThreeEvent } from '@react-three/fiber'
import { type ReactNode, useEffect, useMemo, useRef } from 'react'
import {
  BoxGeometry,
  type BufferGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  ExtrudeGeometry,
  type Group,
  type Intersection,
  Mesh,
  type Object3D,
  type Raycaster,
  Shape,
  TorusGeometry,
  Vector3,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../../lib/constants'
import {
  EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY,
  EDITOR_POINT_HIT_AREA_USER_DATA_KEY,
} from '../../../lib/direct-manipulation'
import { HANDLE_COLOR, HANDLE_HOVER_COLOR } from '../../../lib/point-look'
import { createSpatialDragPlane, intersectSpatialDragPlane } from '../../../lib/spatial-drag-plane'
import { getSpatialPointerId, spatialPointerInput } from '../../../lib/spatial-pointer-input'
import { getActiveBuildingId } from '../../../lib/world-grid-snap'
import useEditor from '../../../store/use-editor'

// While a press-drag move is in flight (`placementDragMode`), the move tool
// owns the pointer and the handle rig rides the moving node — so a handle hit
// area would sit under the cursor and starve the tool's surface raycast
// (`wall:move` for openings, `grid:move` for free movers), freezing the drag.
// Make every handle hit area inert for the duration; the indicator mesh still
// renders (it's already NO_RAYCAST + depthTest off) so the grip stays visible.
export function hitAreaRaycast(this: Mesh, raycaster: Raycaster, intersects: Intersection[]): void {
  if (useEditor.getState().placementDragMode) return
  // A grip that is not shown (`revealRigGrips`) cannot be taken either.
  for (let object: Object3D | null = this; object; object = object.parent)
    if (!object.visible) return
  Mesh.prototype.raycast.call(this, raycaster, intersects)
}
markPureRaycast(hitAreaRaycast)

export const ARROW_SCALE = 0.65
export const ARROW_COLOR = HANDLE_COLOR
export const ARROW_HOVER_COLOR = HANDLE_HOVER_COLOR
export const NO_RAYCAST = () => null
export const HIT_AREA_MARGIN = 0.035

const HIT_AREA_RENDER_ORDER = 1011
const HIT_AREA_POINTER_EVENTS_ORDER = 10
const HIT_AREA_THICKNESS = 0.08
const CHEVRON_MIN_X = -0.2
const CHEVRON_MAX_X = 0.22
const CHEVRON_HALF_WIDTH = 0.12
const CHEVRON_NOTCH_X = -0.04
const CHEVRON_SHAFT_HALF_WIDTH = 0.035
const CHEVRON_DEPTH = 0.08
const CHEVRON_BEVEL_THICKNESS = 0.035
const CHEVRON_BEVEL_SIZE = 0.03
const CHEVRON_BEVEL_SEGMENTS = 10
// Slimmer extrude profile matching the legacy wall side handles
// (`wall-move-side-handles.tsx`) — opt-in via the `thin` prop so the chunkier
// default is preserved for every other handle that uses the shared chevron.
const CHEVRON_THIN_DEPTH = 0.045
const CHEVRON_THIN_BEVEL_THICKNESS = 0.018
const CHEVRON_THIN_BEVEL_SIZE = 0.02
const CHEVRON_THIN_BEVEL_SEGMENTS = 8
const MOVE_CROSS_HALF_LENGTH = 0.36
const MOVE_CROSS_SHAFT_HALF_WIDTH = 0.03
const MOVE_CROSS_HEAD_HALF_WIDTH = 0.12
const MOVE_CROSS_HEAD_INSET = 0.2
const MOVE_CROSS_DEPTH = 0.06
const MOVE_CROSS_BEVEL_THICKNESS = 0.018
const MOVE_CROSS_BEVEL_SIZE = 0.012
const MOVE_CROSS_BEVEL_SEGMENTS = 6
const PLUS_HALF_LENGTH = 0.18
const PLUS_HALF_WIDTH = 0.045
const PLUS_DEPTH = 0.06
const PLUS_BEVEL_THICKNESS = 0.018
const PLUS_BEVEL_SIZE = 0.012
const PLUS_BEVEL_SEGMENTS = 6
const ROTATE_HANDLE_RADIUS = 0.2
const ROTATE_HANDLE_HALF_SWEEP = Math.PI / 3
const ROTATE_RIBBON_HALF_WIDTH = 0.02
const ROTATE_HEAD_HALF_WIDTH = 0.045
const TRACKER_CUBE_SIZE = 0.16
export const CORNER_HEX_RADIUS = 0.11

export type HandleArrowShape =
  | 'chevron'
  | 'cross'
  | 'bar'
  | 'plus'
  | 'curved-arrow'
  | 'tracker'
  | 'corner-picker'
export type HandleArrowInputShape = HandleArrowShape | 'arrow' | 'move-cross'

export type HandleArrowPlacement = {
  position: readonly [number, number, number]
  rotation?: readonly [number, number, number]
  baseScale: number
}

type PointerHandler = (event: ThreeEvent<PointerEvent>) => void

export type HandleArrowProps = {
  shape: HandleArrowInputShape
  placement: HandleArrowPlacement
  hover: boolean
  cursor: Cursor
  onHoverChange: (hovered: boolean) => void
  onDoubleClick?: (event: ThreeEvent<MouseEvent>) => void
  onPointerDown: PointerHandler
  activeCursor?: Cursor
  children?: ReactNode
  hoverScale?: number
  indicatorRotation?: readonly [number, number, number]
  onPointerEnter?: PointerHandler
  onPointerLeave?: PointerHandler
  // Extrude the slimmer wall-handle chevron profile (chevron shape only).
  thin?: boolean
  // Render the corner-picker disc as a smooth circle instead of a hexagon.
  round?: boolean
}

function normalizeHandleArrowShape(shape: HandleArrowInputShape, cursor: Cursor): HandleArrowShape {
  if (shape === 'arrow') return 'chevron'
  if (shape === 'move-cross') return 'cross'
  if (shape === 'chevron' && cursor === 'move') return 'cross'
  return shape
}

// Two-headed curved-arrow silhouette for whole-node rotation handles
// (today: the elevator's corner rotate gizmo). Symmetric arc centred on
// +X with sweeps to +/-halfSweep, arrowhead wings + tangentially-extended
// tips at each end. Drawn in 2D then extruded and rotated to lie in the
// XZ plane - same final-orientation contract as the chevron, so the
// outer rotation Y and inner-rotation chain in the renderer are reused
// unchanged.
export function createRotateArrowHandleGeometry() {
  const R = 0.2
  const ribbonHalfWidth = 0.02
  const halfSweep = Math.PI / 3
  const headHalfWidth = 0.045
  const headOvershoot = 0.075
  const rIn = R - ribbonHalfWidth
  const rOut = R + ribbonHalfWidth
  const a1 = halfSweep
  const a2 = -halfSweep

  const tip1: [number, number] = [
    R * Math.cos(a1) - headOvershoot * Math.sin(a1),
    R * Math.sin(a1) + headOvershoot * Math.cos(a1),
  ]
  const tip2: [number, number] = [
    R * Math.cos(a2) + headOvershoot * Math.sin(a2),
    R * Math.sin(a2) - headOvershoot * Math.cos(a2),
  ]
  const innerWing1: [number, number] = [
    (rIn - headHalfWidth) * Math.cos(a1),
    (rIn - headHalfWidth) * Math.sin(a1),
  ]
  const outerWing1: [number, number] = [
    (rOut + headHalfWidth) * Math.cos(a1),
    (rOut + headHalfWidth) * Math.sin(a1),
  ]
  const innerWing2: [number, number] = [
    (rIn - headHalfWidth) * Math.cos(a2),
    (rIn - headHalfWidth) * Math.sin(a2),
  ]
  const outerWing2: [number, number] = [
    (rOut + headHalfWidth) * Math.cos(a2),
    (rOut + headHalfWidth) * Math.sin(a2),
  ]
  const innerCorner1: [number, number] = [rIn * Math.cos(a1), rIn * Math.sin(a1)]
  const outerCorner1: [number, number] = [rOut * Math.cos(a1), rOut * Math.sin(a1)]
  const innerCorner2: [number, number] = [rIn * Math.cos(a2), rIn * Math.sin(a2)]
  const outerCorner2: [number, number] = [rOut * Math.cos(a2), rOut * Math.sin(a2)]

  const shape = new Shape()
  shape.moveTo(innerCorner1[0], innerCorner1[1])
  shape.lineTo(innerWing1[0], innerWing1[1])
  shape.lineTo(tip1[0], tip1[1])
  shape.lineTo(outerWing1[0], outerWing1[1])
  shape.lineTo(outerCorner1[0], outerCorner1[1])
  shape.absarc(0, 0, rOut, a1, a2, true)
  shape.lineTo(outerWing2[0], outerWing2[1])
  shape.lineTo(tip2[0], tip2[1])
  shape.lineTo(innerWing2[0], innerWing2[1])
  shape.lineTo(innerCorner2[0], innerCorner2[1])
  shape.absarc(0, 0, rIn, a2, a1, false)
  shape.closePath()

  const geometry = new ExtrudeGeometry(shape, {
    depth: 0.06,
    bevelEnabled: true,
    bevelThickness: 0.018,
    bevelSize: 0.012,
    bevelOffset: 0,
    bevelSegments: 6,
    curveSegments: 24,
    steps: 1,
  })
  geometry.translate(0, 0, -0.03)
  geometry.rotateX(-Math.PI / 2)
  geometry.computeVertexNormals()
  geometry.computeBoundingSphere()
  return geometry
}

// Reused chevron+shaft silhouette. The chevron points along +X by default;
// callers rotate it around Y for Z-axis handles and into a vertical frame for
// Y-axis handles. `thin` extrudes the slimmer wall-handle profile.
export function createArrowHandleGeometry(thin = false) {
  const depth = thin ? CHEVRON_THIN_DEPTH : CHEVRON_DEPTH
  const shape = new Shape()
  shape.moveTo(CHEVRON_MAX_X, 0)
  shape.lineTo(CHEVRON_NOTCH_X, CHEVRON_HALF_WIDTH)
  shape.lineTo(CHEVRON_NOTCH_X, CHEVRON_SHAFT_HALF_WIDTH)
  shape.lineTo(CHEVRON_MIN_X, CHEVRON_SHAFT_HALF_WIDTH)
  shape.lineTo(CHEVRON_MIN_X, -CHEVRON_SHAFT_HALF_WIDTH)
  shape.lineTo(CHEVRON_NOTCH_X, -CHEVRON_SHAFT_HALF_WIDTH)
  shape.lineTo(CHEVRON_NOTCH_X, -CHEVRON_HALF_WIDTH)
  shape.lineTo(CHEVRON_MAX_X, 0)
  const geometry = new ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: thin ? CHEVRON_THIN_BEVEL_THICKNESS : CHEVRON_BEVEL_THICKNESS,
    bevelSize: thin ? CHEVRON_THIN_BEVEL_SIZE : CHEVRON_BEVEL_SIZE,
    bevelOffset: 0,
    bevelSegments: thin ? CHEVRON_THIN_BEVEL_SEGMENTS : CHEVRON_BEVEL_SEGMENTS,
    curveSegments: 16,
    steps: 1,
  })
  geometry.translate(0, 0, -depth / 2)
  geometry.rotateX(-Math.PI / 2)
  geometry.computeVertexNormals()
  geometry.computeBoundingSphere()
  return geometry
}

function createDoubleArrowShape(): Shape {
  const shape = new Shape()
  shape.moveTo(MOVE_CROSS_HALF_LENGTH, 0)
  shape.lineTo(MOVE_CROSS_HEAD_INSET, MOVE_CROSS_HEAD_HALF_WIDTH)
  shape.lineTo(MOVE_CROSS_HEAD_INSET, MOVE_CROSS_SHAFT_HALF_WIDTH)
  shape.lineTo(-MOVE_CROSS_HEAD_INSET, MOVE_CROSS_SHAFT_HALF_WIDTH)
  shape.lineTo(-MOVE_CROSS_HEAD_INSET, MOVE_CROSS_HEAD_HALF_WIDTH)
  shape.lineTo(-MOVE_CROSS_HALF_LENGTH, 0)
  shape.lineTo(-MOVE_CROSS_HEAD_INSET, -MOVE_CROSS_HEAD_HALF_WIDTH)
  shape.lineTo(-MOVE_CROSS_HEAD_INSET, -MOVE_CROSS_SHAFT_HALF_WIDTH)
  shape.lineTo(MOVE_CROSS_HEAD_INSET, -MOVE_CROSS_SHAFT_HALF_WIDTH)
  shape.lineTo(MOVE_CROSS_HEAD_INSET, -MOVE_CROSS_HEAD_HALF_WIDTH)
  shape.closePath()
  return shape
}

/** One arm of the move cross: what moves along a single line shows only this. */
function createMoveBarHandleGeometry() {
  const bar = new ExtrudeGeometry(createDoubleArrowShape(), {
    depth: MOVE_CROSS_DEPTH,
    bevelEnabled: true,
    bevelThickness: MOVE_CROSS_BEVEL_THICKNESS,
    bevelSize: MOVE_CROSS_BEVEL_SIZE,
    bevelOffset: 0,
    bevelSegments: MOVE_CROSS_BEVEL_SEGMENTS,
    curveSegments: 8,
    steps: 1,
  })
  bar.translate(0, 0, -MOVE_CROSS_DEPTH / 2)
  bar.rotateX(-Math.PI / 2)
  bar.computeVertexNormals()
  bar.computeBoundingSphere()
  return bar
}

export function createMoveCrossHandleGeometry() {
  const armX = createMoveBarHandleGeometry()
  const armZ = armX.clone()
  armZ.rotateY(Math.PI / 2)
  const merged = mergeGeometries([armX, armZ], false)
  if (!merged) {
    armZ.dispose()
    return armX
  }
  armX.dispose()
  armZ.dispose()
  merged.computeVertexNormals()
  merged.computeBoundingSphere()
  return merged
}

export function createArrowHitAreaGeometry() {
  const length = CHEVRON_MAX_X - CHEVRON_MIN_X + HIT_AREA_MARGIN * 2
  const centerX = (CHEVRON_MIN_X + CHEVRON_MAX_X) / 2
  const geometry = new CylinderGeometry(
    CHEVRON_HALF_WIDTH + HIT_AREA_MARGIN,
    CHEVRON_HALF_WIDTH + HIT_AREA_MARGIN,
    length,
    16,
  )
  geometry.rotateZ(-Math.PI / 2)
  geometry.translate(centerX, 0, 0)
  geometry.computeBoundingSphere()
  return geometry
}

function createMoveBarHitAreaGeometry() {
  const geometry = new BoxGeometry(
    (MOVE_CROSS_HALF_LENGTH + HIT_AREA_MARGIN) * 2,
    HIT_AREA_THICKNESS,
    (MOVE_CROSS_HEAD_HALF_WIDTH + HIT_AREA_MARGIN) * 2,
  )
  geometry.computeBoundingSphere()
  return geometry
}

// The move cross is a plus, not a disk. A disk-shaped hit area fills the four
// corner gaps between the arms, so a neighbouring node sitting next to the
// selected node (a lamp by a door, a slab beside a wall) gets swallowed by the
// invisible grip and can't be picked. Wrap the visible arms instead: two flat
// arm boxes (length/width + margin) merged into a plus, leaving the corners
// empty so co-located neighbours stay selectable while the grip stays grabbable.
function createMoveCrossHitAreaGeometry() {
  const armLength = (MOVE_CROSS_HALF_LENGTH + HIT_AREA_MARGIN) * 2
  const armWidth = (MOVE_CROSS_HEAD_HALF_WIDTH + HIT_AREA_MARGIN) * 2
  const armX = createMoveBarHitAreaGeometry()
  const armZ = new BoxGeometry(armWidth, HIT_AREA_THICKNESS, armLength)
  const merged = mergeGeometries([armX, armZ], false)
  if (!merged) {
    armZ.dispose()
    return armX
  }
  armX.dispose()
  armZ.dispose()
  merged.computeBoundingSphere()
  return merged
}

function createPlusHandleGeometry() {
  const shape = new Shape()
  shape.moveTo(-PLUS_HALF_WIDTH, PLUS_HALF_LENGTH)
  shape.lineTo(PLUS_HALF_WIDTH, PLUS_HALF_LENGTH)
  shape.lineTo(PLUS_HALF_WIDTH, PLUS_HALF_WIDTH)
  shape.lineTo(PLUS_HALF_LENGTH, PLUS_HALF_WIDTH)
  shape.lineTo(PLUS_HALF_LENGTH, -PLUS_HALF_WIDTH)
  shape.lineTo(PLUS_HALF_WIDTH, -PLUS_HALF_WIDTH)
  shape.lineTo(PLUS_HALF_WIDTH, -PLUS_HALF_LENGTH)
  shape.lineTo(-PLUS_HALF_WIDTH, -PLUS_HALF_LENGTH)
  shape.lineTo(-PLUS_HALF_WIDTH, -PLUS_HALF_WIDTH)
  shape.lineTo(-PLUS_HALF_LENGTH, -PLUS_HALF_WIDTH)
  shape.lineTo(-PLUS_HALF_LENGTH, PLUS_HALF_WIDTH)
  shape.lineTo(-PLUS_HALF_WIDTH, PLUS_HALF_WIDTH)
  shape.closePath()
  const geometry = new ExtrudeGeometry(shape, {
    depth: PLUS_DEPTH,
    bevelEnabled: true,
    bevelThickness: PLUS_BEVEL_THICKNESS,
    bevelSize: PLUS_BEVEL_SIZE,
    bevelOffset: 0,
    bevelSegments: PLUS_BEVEL_SEGMENTS,
    curveSegments: 8,
    steps: 1,
  })
  geometry.translate(0, 0, -PLUS_DEPTH / 2)
  geometry.computeVertexNormals()
  geometry.computeBoundingSphere()
  return geometry
}

function createPlusHitAreaGeometry() {
  const length = (PLUS_HALF_LENGTH + HIT_AREA_MARGIN) * 2
  const width = (PLUS_HALF_WIDTH + HIT_AREA_MARGIN) * 2
  const horizontal = new BoxGeometry(length, width, HIT_AREA_THICKNESS)
  const vertical = new BoxGeometry(width, length, HIT_AREA_THICKNESS)
  const merged = mergeGeometries([horizontal, vertical], false)
  if (!merged) {
    vertical.dispose()
    horizontal.computeBoundingSphere()
    return horizontal
  }
  horizontal.dispose()
  vertical.dispose()
  merged.computeBoundingSphere()
  return merged
}

export function createRotateArrowHitAreaGeometry() {
  const halfSweep = ROTATE_HANDLE_HALF_SWEEP + HIT_AREA_MARGIN / ROTATE_HANDLE_RADIUS
  const geometry = new TorusGeometry(
    ROTATE_HANDLE_RADIUS,
    ROTATE_RIBBON_HALF_WIDTH + ROTATE_HEAD_HALF_WIDTH + HIT_AREA_MARGIN,
    10,
    64,
    halfSweep * 2,
  )
  geometry.rotateZ(-halfSweep)
  geometry.rotateX(-Math.PI / 2)
  geometry.computeBoundingSphere()
  return geometry
}

function createTrackerHitAreaGeometry() {
  const size = TRACKER_CUBE_SIZE + HIT_AREA_MARGIN * 2
  const geometry = new BoxGeometry(size, size, size)
  geometry.computeBoundingSphere()
  return geometry
}

export function createEndpointHitAreaGeometry(radius: number) {
  const geometry = new CylinderGeometry(
    radius + HIT_AREA_MARGIN,
    radius + HIT_AREA_MARGIN,
    HIT_AREA_THICKNESS,
    24,
  )
  geometry.rotateX(Math.PI / 2)
  geometry.computeBoundingSphere()
  return geometry
}

// Hexagon (6 segments) by default; a smooth circle (32 segments) when `round`.
const CORNER_DISC_SEGMENTS = 6
const CORNER_DISC_ROUND_SEGMENTS = 32

function createHandleArrowGeometry(shape: HandleArrowShape, thin = false, round = false) {
  if (shape === 'chevron') return createArrowHandleGeometry(thin)
  if (shape === 'cross') return createMoveCrossHandleGeometry()
  if (shape === 'bar') return createMoveBarHandleGeometry()
  if (shape === 'plus') return createPlusHandleGeometry()
  if (shape === 'curved-arrow') return createRotateArrowHandleGeometry()
  if (shape === 'tracker') {
    const geometry = new BoxGeometry(TRACKER_CUBE_SIZE, TRACKER_CUBE_SIZE, TRACKER_CUBE_SIZE)
    geometry.computeBoundingSphere()
    return geometry
  }
  const geometry = new CircleGeometry(
    CORNER_HEX_RADIUS,
    round ? CORNER_DISC_ROUND_SEGMENTS : CORNER_DISC_SEGMENTS,
  )
  geometry.computeBoundingSphere()
  return geometry
}

function createHandleArrowHitGeometry(shape: HandleArrowShape, round = false) {
  if (shape === 'chevron') return createArrowHitAreaGeometry()
  if (shape === 'cross') return createMoveCrossHitAreaGeometry()
  if (shape === 'bar') return createMoveBarHitAreaGeometry()
  if (shape === 'plus') return createPlusHitAreaGeometry()
  if (shape === 'curved-arrow') return createRotateArrowHitAreaGeometry()
  if (shape === 'tracker') return createTrackerHitAreaGeometry()
  const geometry = new CircleGeometry(
    CORNER_HEX_RADIUS,
    round ? CORNER_DISC_ROUND_SEGMENTS : CORNER_DISC_SEGMENTS,
  )
  geometry.computeBoundingSphere()
  return geometry
}

let sharedHitAreaMaterial: MeshBasicNodeMaterial | null = null
const sharedHandleGeometries = new Map<string, BufferGeometry>()
const sharedHandleHitGeometries = new Map<string, BufferGeometry>()
const sharedHandleMaterials = new Map<string, MeshBasicNodeMaterial>()

function sharedHandleGeometry(shape: HandleArrowShape, thin: boolean, round: boolean) {
  const key = `${shape}:${thin}:${round}`
  let geometry = sharedHandleGeometries.get(key)
  if (!geometry) {
    geometry = createHandleArrowGeometry(shape, thin, round)
    sharedHandleGeometries.set(key, geometry)
  }
  return geometry
}

function sharedHandleHitGeometry(shape: HandleArrowShape, round: boolean) {
  const key = `${shape}:${round}`
  let geometry = sharedHandleHitGeometries.get(key)
  if (!geometry) {
    geometry = createHandleArrowHitGeometry(shape, round)
    sharedHandleHitGeometries.set(key, geometry)
  }
  return geometry
}

function createInvisibleHitAreaMaterial() {
  return new MeshBasicNodeMaterial({
    color: new Color('#ffffff'),
    colorWrite: false,
    depthTest: false,
    depthWrite: false,
    opacity: 0,
    side: DoubleSide,
    transparent: true,
  })
}

export function useInvisibleHitAreaMaterial(): MeshBasicNodeMaterial {
  sharedHitAreaMaterial ??= createInvisibleHitAreaMaterial()
  return sharedHitAreaMaterial
}

export function InvisibleHandleHitArea({
  geometry,
  material,
  onPointerDown,
  onDoubleClick,
  onPointerEnter,
  onPointerLeave,
  point = false,
  scale,
}: {
  geometry: BufferGeometry
  material: MeshBasicNodeMaterial
  onDoubleClick?: (event: ThreeEvent<MouseEvent>) => void
  onPointerDown: PointerHandler
  onPointerEnter: PointerHandler
  onPointerLeave: PointerHandler
  /** It is a ball about a point (`prioritizeEditorHandleHits`). */
  point?: boolean
  scale: number
}) {
  const handlePointerDown: PointerHandler = (event) => {
    const spatialPointerId = getSpatialPointerId(event.nativeEvent)
    if (spatialPointerId) {
      const pointerTarget = event.object as typeof event.object & {
        releasePointerCapture?: (pointerId: number) => void
        setPointerCapture?: (pointerId: number) => void
      }
      pointerTarget.setPointerCapture?.(event.pointerId)
      const buildingId = getActiveBuildingId()
      const building = buildingId ? sceneRegistry.nodes.get(buildingId) : undefined
      building?.updateWorldMatrix(true, false)
      const inverse = building?.matrixWorld.clone().invert()
      const initialPoint = event.point.clone()
      const plane = createSpatialDragPlane(initialPoint, event.ray, building?.matrixWorld)
      const point = new Vector3()
      let seeded = false
      const emitPoint = (position: Vector3, ray = event.ray) => {
        const local = inverse ? position.clone().applyMatrix4(inverse) : position
        emitter.emit('grid:move', {
          position: [position.x, position.y, position.z],
          localPosition: [local.x, local.y, local.z],
          nativeEvent: {
            ...event.nativeEvent,
            inputSource: spatialPointerId,
            pointerType: 'xr',
            pointerId: event.pointerId,
            target: event.nativeEvent.target,
            ray: ray.clone(),
          } as never,
        })
      }
      // Direct resize sessions replace this capture in onPointerDown below.
      // Move/reshape tools consume grid events in a plane frozen at the grip.
      spatialPointerInput.capture(spatialPointerId, {
        onMove: (ray) => {
          if (!seeded) {
            emitPoint(initialPoint)
            seeded = true
          }
          if (intersectSpatialDragPlane(ray, plane, point)) emitPoint(point, ray)
        },
        onRelease: () => {
          pointerTarget.releasePointerCapture?.(event.pointerId)
          window.dispatchEvent(
            new PointerEvent('pointerup', {
              bubbles: true,
              button: 0,
              pointerId: event.pointerId,
              pointerType: 'xr',
            }),
          )
        },
        onCancel: () => {
          pointerTarget.releasePointerCapture?.(event.pointerId)
          emitter.emit('tool:cancel')
        },
        onReplace: () => {
          pointerTarget.releasePointerCapture?.(event.pointerId)
        },
      })
    }
    onPointerDown(event)
  }

  return (
    <mesh
      frustumCulled={false}
      geometry={geometry}
      layers={EDITOR_LAYER}
      material={material}
      onPointerDown={handlePointerDown}
      onDoubleClick={onDoubleClick}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      {...({ pointerEventsOrder: HIT_AREA_POINTER_EVENTS_ORDER } as Record<string, unknown>)}
      raycast={hitAreaRaycast}
      renderOrder={HIT_AREA_RENDER_ORDER}
      scale={scale}
      userData={{
        [EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY]: true,
        [EDITOR_POINT_HIT_AREA_USER_DATA_KEY]: point,
      }}
    />
  )
}

export function useArrowMaterial(): MeshBasicNodeMaterial {
  return useMemo(
    () =>
      new MeshBasicNodeMaterial({
        color: new Color(ARROW_COLOR),
        side: DoubleSide,
        // `depthTest: false` keeps the chevron drawing on top of any
        // geometry under it; `depthWrite: true` puts the chevron's depth
        // into the scenePass buffer so the ink-edge shader's depth
        // Laplacian fires on its silhouette from every angle. Without
        // depthWrite, only the normal-discontinuity branch can detect
        // the chevron, and that signal collapses when the arrow's faces
        // happen to align with whatever sits behind them in screen space
        // - which is why the lines used to drop out depending on the view.
        depthTest: false,
        depthWrite: true,
        transparent: true,
        opacity: 1,
      }),
    [],
  )
}

function useHandleArrowMaterial(shape: HandleArrowShape, hover: boolean): MeshBasicNodeMaterial {
  const key = `${shape}:${hover}`
  let material = sharedHandleMaterials.get(key)
  if (!material) {
    material = new MeshBasicNodeMaterial({
      color: new Color(hover ? ARROW_HOVER_COLOR : ARROW_COLOR),
      side: DoubleSide,
      transparent: true,
      opacity: shape === 'corner-picker' ? 0.95 : 1,
      depthTest: false,
      depthWrite: shape !== 'corner-picker',
    })
    sharedHandleMaterials.set(key, material)
  }
  return material
}

function indicatorRenderOrder(shape: HandleArrowShape) {
  return shape === 'tracker' || shape === 'corner-picker' ? 1003 : 1010
}

export function HandleArrow({
  shape,
  placement,
  hover,
  cursor,
  activeCursor,
  children,
  hoverScale = 1.12,
  indicatorRotation,
  onHoverChange,
  onPointerDown,
  onDoubleClick,
  onPointerEnter,
  onPointerLeave,
  thin = false,
  round = false,
}: HandleArrowProps) {
  const visualShape = normalizeHandleArrowShape(shape, cursor)
  const geometry = sharedHandleGeometry(visualShape, thin, round)
  const hitGeometry = sharedHandleHitGeometry(visualShape, round)
  const indicatorMaterial = useHandleArrowMaterial(visualShape, hover)
  const hitMaterial = useInvisibleHitAreaMaterial()
  const rootRef = useRef<Group>(null)
  const rotation: [number, number, number] = placement.rotation
    ? [placement.rotation[0], placement.rotation[1], placement.rotation[2]]
    : [0, 0, 0]
  const localRotation: [number, number, number] = indicatorRotation
    ? [indicatorRotation[0], indicatorRotation[1], indicatorRotation[2]]
    : [0, 0, 0]
  const scale = (hover ? hoverScale : 1) * placement.baseScale
  const hitScale = visualShape === 'corner-picker' ? scale : placement.baseScale

  useEffect(() => {
    const hideForCapture = () => {
      if (rootRef.current) rootRef.current.visible = false
    }
    const restoreAfterCapture = () => {
      if (rootRef.current) rootRef.current.visible = true
    }
    emitter.on('thumbnail:before-capture', hideForCapture)
    emitter.on('thumbnail:after-capture', restoreAfterCapture)
    return () => {
      emitter.off('thumbnail:before-capture', hideForCapture)
      emitter.off('thumbnail:after-capture', restoreAfterCapture)
    }
  }, [])

  const handleEnter: PointerHandler = (event) => {
    event.stopPropagation()
    onHoverChange(true)
    if (!activeCursor || document.body.style.cursor !== activeCursor) {
      document.body.style.cursor = cursor
    }
    onPointerEnter?.(event)
  }
  const handleLeave: PointerHandler = (event) => {
    event.stopPropagation()
    onHoverChange(false)
    if (document.body.style.cursor === cursor) {
      document.body.style.cursor = ''
    }
    onPointerLeave?.(event)
  }

  return (
    <group
      position={placement.position}
      ref={rootRef}
      rotation={rotation}
      userData={STATIC_RENDER_LIVE_USER_DATA}
    >
      {children}
      <group
        rotation={localRotation}
        userData={{ gripReach: (hitGeometry.boundingSphere?.radius ?? 0) * hitScale }}
      >
        <InvisibleHandleHitArea
          geometry={hitGeometry}
          material={hitMaterial}
          onPointerDown={onPointerDown}
          onDoubleClick={onDoubleClick}
          onPointerEnter={handleEnter}
          onPointerLeave={handleLeave}
          scale={hitScale}
        />
        <mesh
          frustumCulled={false}
          geometry={geometry}
          material={indicatorMaterial}
          raycast={NO_RAYCAST}
          renderOrder={indicatorRenderOrder(visualShape)}
          scale={scale}
        />
      </group>
    </group>
  )
}
