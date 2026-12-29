import {
  abs,
  clamp,
  dot,
  Fn,
  float,
  hash,
  If,
  int,
  Loop,
  max,
  mix,
  positionWorld,
  select,
  smoothstep,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'

/** A room behind the glass: how many times deeper than it is high. */
const ROOM_DEPTH_RATIO = 1.5
/** Lamplight in that room, for an eye adapted to the night: scene radiance × exposure. */
const ROOM_LIGHT = [0.2, 0.156, 0.108] as const
/** Further in than `openingRoomNode` looks: glass that leans out overhangs its room. */
const OVERHANG_M = 1.6

/** 1 on a wall of glass, 0 on a skylight, which has no storey behind it. */
export function uprightPane(N: Node<'vec3'>) {
  return float(1).sub(smoothstep(0.5, 0.8, abs(N.y)))
}

/**
 * The tone of the room behind a pane, from the view ray alone: a light ceiling seen from below, a
 * mid back wall seen level, a dark floor seen from above.
 *
 * It is the mean over a storey. A ray that rises `s` metres per metre inward meets a slab before
 * the back wall from a share `s × depth / height` of the pane. So no storey height, bay width or
 * world grid enters, and no edge can fall in the middle of a pane or cross a mullion.
 */
export function roomToneNode(V: Node<'vec3'>, N: Node<'vec3'>) {
  const ray = V.negate()
  // Kept off zero: a grazing ray meets the slab instead of dividing by nothing.
  const inward = max(abs(dot(N, ray)), 0.05)
  const slab = clamp(abs(ray.y).div(inward).mul(ROOM_DEPTH_RATIO), 0, 1)
  const face = select(ray.y.greaterThan(0), vec3(1.04, 0.97, 0.86), vec3(0.65, 0.57, 0.49))
  return mix(vec3(0.75, 0.69, 0.61), face, slab)
}

/**
 * Lamplight that stands in for the real room as the pane closes. `opacity - nearOpacity` is the
 * share of the room the closing takes away: nothing while the pane is as clear as up close. Over
 * `opacity`, because blending multiplies the pane by it.
 */
export function roomStandInNode(
  tone: Node<'vec3'>,
  night: Node<'float'>,
  nearOpacity: Node<'float'>,
  opacity: Node<'float'>,
) {
  return tone.mul(vec3(...ROOM_LIGHT)).mul(night.mul(closedShare(nearOpacity, opacity)))
}

const closedShare = (nearOpacity: Node<'float'>, opacity: Node<'float'>) =>
  max(opacity.sub(nearOpacity), 0).div(max(opacity, 0.05))

/** The colour of a room's lit lamps at their strength, up to 1. Black with all of them off. */
function lampTintNode(glow: Node<'vec3'>) {
  const tint = mix(glow, vec3(glow.dot(vec3(0.33))), 0.18)
  return tint.div(max(1, max(tint.r, max(tint.g, tint.b))))
}

type ClosingPane = { N: Node<'vec3'>; fresnel: Node<'float'> }

/** The room a pane looks into, from just behind the glass. -1 without one. */
const paneRoomNode = Fn(([position, normal]: [Node<'vec3'>, Node<'vec3'>]) => {
  const room = int(-1).toVar()
  Loop({ start: int(0), end: int(3), type: 'int', condition: '<' }, ({ i }) => {
    If(room.lessThan(0), () => {
      // Resolve the step before the nested map loops reuse the TSL index.
      const probe = position.sub(normal.mul(float(i).mul(OVERHANG_M / 2))).toVar()
      room.assign(daylightRooms.openingRoomNode(probe, normal))
    })
  })
  return room
})

/** Lamplight a clear pane shows at night: a flat veil in the colour of the lit room behind it. */
export function clearPaneRoomNode(pane: ClosingPane, far: Node<'float'>): Node<'vec3'> {
  const u = daylightUniforms
  // Only a lit room can glow. No emission facing the interior.
  const room = paneRoomNode(positionWorld, pane.N)
  return lampTintNode(daylightRooms.roomGlowNode(room))
    .mul(u.windowGlow)
    .mul(u.emitterExpInv)
    .mul(u.lampLevel)
    .mul(u.cameraOutside)
    .mul(mix(0.55, 1, hash(float(room).add(7.13))))
    .mul(mix(1, 0.35, pane.fresnel))
    .mul(mix(0.4, 1, far))
}

/**
 * The reflection as the pane mirrors it, up to a white sky. Above that a glint rolls off towards
 * twice as bright, in its own hue: a closed pane has no alpha left to tame it.
 */
export function mirrorRadianceNode(rgb: Node<'vec3'>) {
  const over = max(max(rgb.r, max(rgb.g, rgb.b)).sub(1), 0)
  return rgb.mul(over.div(over.add(1)).add(1).div(over.add(1)))
}
