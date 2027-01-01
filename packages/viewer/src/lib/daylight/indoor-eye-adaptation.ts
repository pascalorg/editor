import { MathUtils, type PerspectiveCamera, Quaternion, Vector3 } from 'three'
import { adaptAndSnapDaylightValue } from './adaptation'
import { meterEV } from './photometry'
import type { RoomLighting } from './rooms'
import { windowAdaptation, windowInView } from './window-radiance'

/** How much less the corners of the frame count than its centre, where the eye rests. */
const EDGE_FALLOFF = 0.6
/** Frame coverage where the eye starts to follow a window, and where it has: under it, a room shot. */
const VIEW_FROM = 0.28
const VIEW_TO = 0.78
/** Coverage from which a window dazzles in full. One 3 m away fills 0.07 to 0.2 of the frame. */
const DAZZLES_AT = 0.06
/** Stops between room and outdoors: a room lit almost like the outdoors leaves nothing to adapt to. */
const GAP_FROM = 0.5
const GAP_TO = 2
/** How far the exposure goes towards the outdoor one. All the way would leave the room near black. */
const REACH = 0.8
/** Per second. The eye takes to a bright window in about 0.4 s and back to the room in 0.65 s. */
const TO_BRIGHT = 15
const TO_DARK = 9
const SETTLE = 0.003

type Lighting = Pick<RoomLighting, 'rooms' | 'roomAt'>
type Portal = RoomLighting['rooms'][number]['portals'][number]
/** x, y and w of a clip-space point: it is on screen while |x| and |y| stay under w. */
type ClipPoint = [number, number, number]

const _corner = new Vector3()
const _inverse = new Quaternion()
const _probe = new Vector3()

const CORNERS = [
  [-0.5, -0.5],
  [0.5, -0.5],
  [0.5, 0.5],
  [-0.5, 0.5],
] as const
const FRAME_SIDES = [
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
] as const
/** Gauss-Legendre points: exact on the polynomial an edge integrates. */
const GAUSS = [
  [0.5 - Math.sqrt(0.15), 5 / 18],
  [0.5, 8 / 18],
  [0.5 + Math.sqrt(0.15), 5 / 18],
] as const
const FRAME_WEIGHT = (2 * (1 - EDGE_FALLOFF / 3)) ** 2

/** Cut `polygon` to the frame. The four sides also remove whatever is behind the camera. */
function clipToFrame(polygon: ClipPoint[]) {
  let kept = polygon
  for (const [axis, sign] of FRAME_SIDES) {
    const from = kept
    kept = []
    from.forEach((a, i) => {
      const b = from[(i + 1) % from.length]!
      const insideA = a[2] - sign * a[axis]
      const insideB = b[2] - sign * b[axis]
      if (insideA >= 0) kept.push(a)
      if (insideA >= 0 === insideB >= 0) return
      const t = insideA / (insideA - insideB)
      kept.push([0, 1, 2].map((k) => MathUtils.lerp(a[k]!, b[k]!, t)) as ClipPoint)
    })
  }
  return kept
}

/** Integral of the frame's weight, `(1 - k·x²)(1 - k·y²)`, over a polygon in NDC (Green). */
function weigh(polygon: ClipPoint[]) {
  let sum = 0
  polygon.forEach(([ax, ay, aw], i) => {
    const [bx, by, bw] = polygon[(i + 1) % polygon.length]!
    // The camera is in the plane of the glass, and sees it edge on.
    if (aw < 1e-6 || bw < 1e-6) return
    const [x0, y0, x1, y1] = [ax / aw, ay / aw, bx / bw, by / bw]
    for (const [t, weight] of GAUSS) {
      const x = x0 + (x1 - x0) * t
      const y = y0 + (y1 - y0) * t
      sum += weight * (y1 - y0) * (x - (EDGE_FALLOFF * x ** 3) / 3) * (1 - EDGE_FALLOFF * y * y)
    }
  })
  return Math.abs(sum) / FRAME_WEIGHT
}

/** Share of the frame a portal fills for a camera on its room side, before anything hides it. */
function portalCoverage({ center, normal, width, height }: Portal, camera: PerspectiveCamera) {
  if (_corner.subVectors(camera.position, center).dot(normal) <= 0) return 0
  // From the pose: at this point of the frame the camera's matrices still hold the last one.
  _inverse.copy(camera.quaternion).invert()
  const tan = Math.tan(MathUtils.degToRad(camera.getEffectiveFOV()) / 2)
  const polygon = CORNERS.map(([u, v]): ClipPoint => {
    _corner
      .set(center.x + normal.z * width * u, center.y + height * v, center.z - normal.x * width * u)
      .sub(camera.position)
      .applyQuaternion(_inverse)
    return [_corner.x / (tan * camera.aspect), _corner.y / tan, -_corner.z]
  })
  return weigh(clipToFrame(polygon))
}

/** Share of a portal's width in view past the corners of the room, in plan. */
function sightline(
  { center, normal, width }: Portal,
  eye: Vector3,
  isInside: (point: Vector3) => boolean,
) {
  const COLUMNS = [-0.4, -0.2, 0, 0.2, 0.4]
  const open = COLUMNS.filter((u) => {
    // Short of the wall, which belongs to no room.
    const x = center.x + normal.z * width * u + normal.x * 0.3 - eye.x
    const z = center.z - normal.x * width * u + normal.z * 0.3 - eye.z
    const steps = Math.ceil(Math.hypot(x, z) / 0.25)
    for (let i = 1; i < steps; i++) {
      _probe.set(eye.x + (x * i) / steps, eye.y, eye.z + (z * i) / steps)
      if (!isInside(_probe)) return false
    }
    return true
  })
  return open.length / COLUMNS.length
}

/**
 * How much of the view the windows of `room` fill, 0 to 1, the centre of the frame counting most.
 * Rooms of one open plan are a single space. Doorways to other rooms are no window.
 */
export function windowViewCoverage(lighting: Lighting, room: number, camera: PerspectiveCamera) {
  const { rooms } = lighting
  const here = rooms[room]
  if (!(here && camera.isPerspectiveCamera)) return 0
  const isSpace = (index: number) => {
    if (index === room) return true
    const group = rooms[index]?.zone.group
    return group !== undefined && group === here.zone.group
  }
  const isInSpace = (point: Vector3) => isSpace(lighting.roomAt(point))
  let coverage = 0
  rooms.forEach(({ portals }, index) => {
    if (!isSpace(index)) return
    for (const portal of portals) {
      const open = portal.kind === 1 ? 0 : portal.kind === 2 ? portal.gain : 1
      const seen = open > 0 ? open * portalCoverage(portal, camera) : 0
      if (seen > 0) coverage += seen * sightline(portal, camera.position, isInSpace)
    }
  })
  return Math.min(coverage, 1)
}

/**
 * The eye of someone who walks up to a bright window, in Ultra. From across the room the window
 * dazzles (see `windowGlareNode`). Close to it, the exposure and the gain of the sky both come down
 * to what the outdoors is seen at, so the sky shows its clouds and the walls around it darken.
 */
export class IndoorEyeAdaptation {
  private share = 0
  private inView = 0

  /**
   * `room` is -1 outdoors, `ev` the exposure the room itself asks for and `outdoorE` the irradiance
   * outside. Returns the stops to add to `ev` (0 or less) and whether the eye rests.
   */
  update(
    lighting: Lighting,
    view: {
      ultra: boolean
      room: number
      camera: PerspectiveCamera
      ev: number
      outdoorE: number
      delta: number
    },
  ) {
    const gap = view.ev - meterEV(view.outdoorE)
    const contrast = MathUtils.smoothstep(gap, GAP_FROM, GAP_TO)
    const coverage =
      view.ultra && contrast > 0 ? windowViewCoverage(lighting, view.room, view.camera) : 0
    // Where the eye settles, 0 (the room) to 1 (the outdoors).
    const target = MathUtils.smoothstep(coverage, VIEW_FROM, VIEW_TO) * contrast
    const inView = MathUtils.smoothstep(coverage, 0, DAZZLES_AT) * contrast
    // The other tiers never show the end of an ease.
    const ease = (from: number, to: number) => {
      const rate = to > from ? TO_BRIGHT : TO_DARK
      const alpha = 1 - Math.exp(-rate * MathUtils.clamp(view.delta, 0, 0.1))
      return view.ultra ? adaptAndSnapDaylightValue(from, to, alpha, SETTLE) : 0
    }
    this.share = ease(this.share, target)
    this.inView = ease(this.inView, inView)
    windowAdaptation.value = this.share
    windowInView.value = this.inView
    return {
      stops: this.share > 0 ? -REACH * this.share * Math.max(0, gap) : 0,
      settled: this.share === target && this.inView === inView,
    }
  }
}

export const indoorEye = new IndoorEyeAdaptation()
