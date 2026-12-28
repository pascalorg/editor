'use client'

import type { Cursor, PointRole } from '@pascal-app/core'
import { subscribeOverlaySceneDepth } from '@pascal-app/viewer'
import { type ThreeEvent, useFrame } from '@react-three/fiber'
import { useRef, useSyncExternalStore } from 'react'
import {
  type Camera,
  type Group,
  Matrix4,
  type Mesh,
  type Object3D,
  OrthographicCamera,
  type PerspectiveCamera,
  PlaneGeometry,
  Quaternion,
  SphereGeometry,
  type Texture,
  Vector3,
} from 'three'
import {
  cameraFar,
  cameraNear,
  color,
  float,
  mix,
  orthographicDepthToViewZ,
  perspectiveDepthToViewZ,
  positionView,
  screenUV,
  select,
  smoothstep,
  texture,
  uniform,
  uv,
} from 'three/tsl'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../../lib/constants'
import { HANDLE_COLOR, POINT_LOOK } from '../../../lib/point-look'
import { InvisibleHandleHitArea, NO_RAYCAST, useInvisibleHitAreaMaterial } from './handle-arrow'
import { viewStamp } from './rig-grips'

/**
 * The one control for a point that moves freely over a plane: a corner, an end, a spline point. The
 * round dot of the 2D plan, the same size on the screen from anywhere. Its look is `POINT_LOOK`.
 */

/** How far from its middle it can be taken, in pixels. Where two reach each other the nearer is taken. */
const POINT_GRAB = 15
/** Half the side of the square it is drawn on, in pixels. */
const CANVAS = POINT_LOOK.hover + POINT_LOOK.rim + POINT_LOOK.shadow + 1
/** What lies nearer than this to the point is the surface it marks, not something in front. */
const SURFACE = { least: 0.12, pixels: 26 }

type PointLook = {
  radius: number
  held: number
  plus: number
  middle: number
  opacity: number
  /** Metres of depth that still count as the surface the point lies on. */
  slack: number
  flat: number
}
const NO_LOOK: PointLook = {
  radius: 0,
  held: 0,
  plus: 0,
  middle: 0,
  opacity: 0,
  slack: 1,
  flat: 0,
}
const lookOf = (object: Object3D | null | undefined) =>
  (object?.userData.pointLook as PointLook | undefined) ?? NO_LOOK
/** One material for every dot: what differs is read off the object, so no state builds a shader. */
const own = (key: keyof PointLook) =>
  uniform(0).onObjectUpdate(({ object }) => lookOf(object as Object3D)[key])

function createDotMaterial(depth: Texture | null) {
  const [radius, held, plus, middle, opacity, slack, flat] = (
    ['radius', 'held', 'plus', 'middle', 'opacity', 'slack', 'flat'] as const
  ).map(own) as ReturnType<typeof own>[]
  const at = uv()
    .sub(0.5)
    .mul(CANVAS * 2)
  const away = at.length()
  const inside = (edge: any) => smoothstep(float(edge).add(0.6), float(edge).sub(0.6), away)
  const bar = (long: any, across: any) =>
    smoothstep(2.6, 1.8, long.abs()).mul(smoothstep(1.3, 0.5, across.abs()))
  const accent = color(HANDLE_COLOR)
  const light = color(POINT_LOOK.light)
  const rim = inside(radius!.add(POINT_LOOK.rim))
  // Held it is filled, its light rim wider; at rest it is a light body in an accent line.
  const ring = inside(radius!.sub(held!.mul(0.75)))
  const body = inside(radius!.sub(POINT_LOOK.line)).mul(float(1).sub(held!))
  const mark = smoothstep(middle!.add(0.6), middle!.sub(0.6), away)
    .mul(smoothstep(0, 0.5, middle!))
    .max(bar(at.x, at.y).max(bar(at.y, at.x)).mul(plus!))
    .mul(float(1).sub(held!))
  const shadow = smoothstep(
    radius!.add(POINT_LOOK.rim + POINT_LOOK.shadow),
    radius!.add(POINT_LOOK.rim),
    away,
  ).mul(POINT_LOOK.shadowOpacity)
  const paint = mix(mix(mix(light, accent, ring), light, body), accent, mark)
  let alpha = rim.max(shadow).mul(opacity!)
  if (depth) {
    const seen = texture(depth, screenUV).r
    const sceneZ = select(
      flat!.greaterThan(0.5),
      orthographicDepthToViewZ(seen, cameraNear, cameraFar),
      perspectiveDepthToViewZ(seen, cameraNear, cameraFar),
    )
    const before = sceneZ.sub(positionView.z)
    alpha = alpha.mul(mix(1, POINT_LOOK.behind, smoothstep(slack!, slack!.mul(1.6), before)))
  }
  const material = new MeshBasicNodeMaterial({
    depthTest: false,
    depthWrite: false,
    transparent: true,
    fog: false,
  })
  material.colorNode = mix(color('#000000'), paint, rim)
  material.opacityNode = alpha
  return material
}

let dot: { depth: Texture | null; material: MeshBasicNodeMaterial } | null = null
const watchers = new Set<() => void>()
let stopDepth: (() => void) | null = null
function watchDot(listener: () => void) {
  watchers.add(listener)
  stopDepth ??= subscribeOverlaySceneDepth((depth) => {
    if (dot?.depth === depth && dot) return
    dot?.material.dispose()
    dot = { depth, material: createDotMaterial(depth) }
    for (const watcher of [...watchers]) watcher()
  })
  return () => {
    watchers.delete(listener)
    // The next selection's dots mount in the same turn and take the material over.
    queueMicrotask(() => {
      if (watchers.size) return
      stopDepth?.()
      stopDepth = null
      dot?.material.dispose()
      dot = null
    })
  }
}
function dotMaterial() {
  dot ??= { depth: null, material: createDotMaterial(null) }
  return dot.material
}

const DOT_GEOMETRY = new PlaneGeometry(2, 2)
const GRAB_GEOMETRY = new SphereGeometry(1, 12, 8)
const _world = new Vector3()
const _camera = new Vector3()
const _turn = new Quaternion()

/** How many metres a screen pixel takes at a point. */
export function metresPerPixel(
  camera: Camera,
  at: Vector3,
  height: number,
  immersive = false,
): number {
  const off = _camera.copy(at).applyMatrix4(camera.matrixWorldInverse)
  // In a headset there is no screen to measure on: the angle it takes at a desk.
  if (immersive) return off.length() * 0.0012
  if (camera instanceof OrthographicCamera)
    return (camera.top - camera.bottom) / camera.zoom / height
  const { fov, zoom } = camera as PerspectiveCamera
  return (2 * Math.max(0.01, -off.z) * Math.tan((fov * Math.PI) / 360)) / zoom / height
}

export type PointControlProps = {
  position: readonly [number, number, number]
  hover: boolean
  /** It is being dragged. */
  held?: boolean
  /** All but a corner are smaller until the pointer is on them; `'add'` then shows a plus. */
  kind?: PointRole
  cursor?: Cursor
  onHoverChange: (hovered: boolean) => void
  onPointerDown: (event: ThreeEvent<PointerEvent>) => void
  onDoubleClick?: (event: ThreeEvent<MouseEvent>) => void
}

export function PointControl({
  position,
  hover,
  held = false,
  kind = 'corner',
  cursor = 'move',
  onHoverChange,
  onPointerDown,
  onDoubleClick,
}: PointControlProps) {
  const material = useSyncExternalStore(watchDot, dotMaterial, dotMaterial)
  const hitMaterial = useInvisibleHitAreaMaterial()
  const body = useRef<Group>(null)
  const mark = useRef<Mesh>(null)
  const small = kind !== 'corner' && !hover && !held
  const plus = kind === 'add' && hover
  const drawn = useRef({ view: 0, state: '', at: new Matrix4() })

  useFrame(({ camera, size, gl }) => {
    const group = body.current
    const mesh = mark.current
    if (!group || !mesh?.parent) return
    const [last, view, state] = [
      drawn.current,
      viewStamp(camera, size),
      `${small} ${held} ${hover} ${plus}`,
    ]
    group.updateWorldMatrix(true, false)
    if (last.view === view && last.state === state && last.at.equals(group.matrixWorld)) return
    drawn.current = { view, state, at: last.at.copy(group.matrixWorld) }
    const pixel = metresPerPixel(
      camera,
      group.getWorldPosition(_world),
      size.height,
      (gl as { xr?: { isPresenting?: boolean } }).xr?.isPresenting,
    )
    group.children[0]!.scale.setScalar(POINT_GRAB * pixel)
    group.userData.gripReach = POINT_LOOK.rest * 1.5 * pixel
    mesh.scale.setScalar(CANVAS * pixel)
    // Upright to the camera, whatever it stands in is turned to.
    mesh.quaternion
      .copy(mesh.parent.getWorldQuaternion(_turn).invert())
      .multiply(camera.getWorldQuaternion(_turn))
    mesh.userData.pointLook = {
      radius: small
        ? POINT_LOOK.quiet
        : held
          ? POINT_LOOK.held
          : hover
            ? POINT_LOOK.hover
            : POINT_LOOK.rest,
      held: held ? 1 : 0,
      plus: plus ? 1 : 0,
      middle: small || plus ? 0 : POINT_LOOK.middle,
      opacity: small ? POINT_LOOK.quietOpacity : 1,
      slack: Math.max(SURFACE.least, SURFACE.pixels * pixel),
      flat: camera instanceof OrthographicCamera ? 1 : 0,
    } satisfies PointLook
  })

  const setCursor = (next: string) => {
    document.body.style.cursor = next
  }
  return (
    <group position={[position[0], position[1], position[2]]}>
      <group ref={body} userData={{ gripReach: 0.06 }}>
        <group>
          <InvisibleHandleHitArea
            geometry={GRAB_GEOMETRY}
            material={hitMaterial}
            onDoubleClick={onDoubleClick}
            onPointerDown={onPointerDown}
            point
            onPointerEnter={(event) => {
              event.stopPropagation()
              onHoverChange(true)
              setCursor(cursor)
            }}
            onPointerLeave={(event) => {
              event.stopPropagation()
              onHoverChange(false)
              if (!held && document.body.style.cursor === cursor) setCursor('')
            }}
            scale={1}
          />
        </group>
        <mesh
          frustumCulled={false}
          geometry={DOT_GEOMETRY}
          layers={EDITOR_LAYER}
          material={material}
          raycast={NO_RAYCAST}
          ref={mark}
          renderOrder={held || hover ? 1021 : small ? 1019 : 1020}
        />
      </group>
    </group>
  )
}
