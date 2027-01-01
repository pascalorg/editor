import {
  abs,
  cameraPosition,
  cameraProjectionMatrix,
  clamp,
  dot,
  Fn,
  float,
  hash,
  If,
  max,
  mix,
  positionWorld,
  select,
  smoothstep,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { paneRoomNode, roomBoxNode, roomFinishNode, roomInteriorNode } from './interior-parallax'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'

/** A room behind the glass: how many times deeper than it is high. */
const ROOM_DEPTH_RATIO = 1.5
/** Lamplight in that room, for an eye adapted to the night: scene radiance × exposure. */
const ROOM_LIGHT = [0.2, 0.156, 0.108] as const
/** The same on a white wall under a room's own lamps, before their colour. */
const ROOM_LAMP = 0.9
/**
 * A white wall just inside the glass by day, × display white, and under lamps left on. The room table
 * is no guide: it counts windows and doors, and holds no daylight at all for a room behind a wall of
 * glass. Whatever is seen through a pane has that pane to light it.
 */
const ROOM_DAY = [0.32, 0.34, 0.36] as const
const DAY_LAMP = 0.16
/** Pixels up the picture that a pane's detail is resolved for. */
const VIEW_LINES = 1080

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

type ClosingPane = {
  V: Node<'vec3'>
  N: Node<'vec3'>
  fresnel: Node<'float'>
  nearOpacity: Node<'float'>
  opacity: Node<'float'>
}

/**
 * `share` of the room in perspective, under lamps that give a white wall `lamp`. `standIn` where the
 * tables hold no box to look into: a grid of made-up storeys would cut across real panes.
 */
function paneInterior(
  { V, N, fresnel }: ClosingPane,
  room: Node<'int'>,
  glow: Node<'vec3'>,
  tint: Node<'vec3'>,
  share: Node<'float'>,
  lamp: Node<'vec3'>,
  standIn: Node<'vec3'>,
) {
  const { emitterExpInv, lampLevel } = daylightUniforms
  const radiance = vec3(standIn).toVar()
  If(room.greaterThanEqual(0), () => {
    const box = roomBoxNode(room)
    const size = box.size.toVar()
    If(size.x.mul(size.y).mul(size.z).greaterThan(0), () => {
      const facing = abs(dot(N, V)).toVar()
      const finish = roomFinishNode(box.bounce, glow).toVar()
      const day = emitterExpInv.mul(lampLevel.oneMinus()).mul(fresnel.oneMinus()).toVar()
      const zoom = (
        cameraProjectionMatrix as unknown as { element(index: number): Node<'vec4'> }
      ).element(1).y
      const texel = cameraPosition
        .sub(positionWorld)
        .length()
        .mul(2 / VIEW_LINES)
        .div(zoom.mul(facing.max(0.3)))
      radiance.assign(
        roomInteriorNode({
          room,
          origin: positionWorld,
          ray: V.negate(),
          low: box.low,
          size,
          facing,
          texel: texel.toVar(),
          seed: float(room).mul(7),
          hue: finish.xyz,
          lamp: lamp.add(tint.mul(day.mul(DAY_LAMP))).mul(finish.w),
          day: vec3(...ROOM_DAY).mul(day),
        }).mul(share),
      )
    })
  })
  return radiance
}

/**
 * Lamplight a clear pane shows at night. Near, a flat veil over the real room; as the pane closes the
 * veil gives way to the room in perspective, and by day to its shaded depth.
 */
export function clearPaneRoomNode(pane: ClosingPane, far: Node<'float'>): Node<'vec3'> {
  const u = daylightUniforms
  return Fn(() => {
    // Only a lit room can glow. No emission facing the interior.
    const room = paneRoomNode(positionWorld, pane.N).toVar()
    const glow = daylightRooms.roomGlowNode(room).toVar()
    const tint = lampTintNode(glow).toVar()
    const veil = tint
      .mul(u.windowGlow)
      .mul(u.emitterExpInv)
      .mul(u.lampLevel)
      .mul(u.cameraOutside)
      .mul(mix(0.55, 1, hash(float(room).add(7.13))))
      .mul(mix(1, 0.35, pane.fresnel))
      .mul(mix(0.4, 1, far))
      .toVar()
    const share = closedShare(pane.nearOpacity, pane.opacity).toVar()
    const radiance = veil.toVar()
    If(share.greaterThan(0), () => {
      radiance.mulAssign(share.oneMinus())
      radiance.addAssign(paneInterior(pane, room, glow, tint, share, veil, veil.mul(share)))
    })
    return radiance
  })()
}

/**
 * The same for tinted glass, which has no veil: nothing is added until the pane starts to close.
 * `night` is the exposure's own scale. Without a room to look into it keeps `tone` under lamplight.
 */
export function tintedPaneRoomNode(
  pane: ClosingPane,
  tone: Node<'vec3'>,
  night: Node<'float'>,
): Node<'vec3'> {
  return Fn(() => {
    const share = closedShare(pane.nearOpacity, pane.opacity).toVar()
    const radiance = vec3(0).toVar()
    If(share.greaterThan(0), () => {
      const room = paneRoomNode(positionWorld, pane.N).toVar()
      const glow = daylightRooms.roomGlowNode(room).toVar()
      const tint = lampTintNode(glow).toVar()
      const lamp = tint
        .mul(night.mul(ROOM_LAMP))
        .mul(mix(1, 0.35, pane.fresnel))
        .toVar()
      const standIn = roomStandInNode(tone, night, pane.nearOpacity, pane.opacity)
      radiance.assign(paneInterior(pane, room, glow, tint, share, lamp, standIn))
    })
    return radiance
  })()
}

/**
 * The reflection as the pane mirrors it, up to a white sky. Above that a glint rolls off towards
 * twice as bright, in its own hue: a closed pane has no alpha left to tame it.
 */
export function mirrorRadianceNode(rgb: Node<'vec3'>) {
  const over = max(max(rgb.r, max(rgb.g, rgb.b)).sub(1), 0)
  return rgb.mul(over.div(over.add(1)).add(1).div(over.add(1)))
}
