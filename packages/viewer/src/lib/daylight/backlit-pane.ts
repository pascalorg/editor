import {
  cameraPosition,
  dot,
  Fn,
  If,
  int,
  Loop,
  materialColor,
  materialEmissive,
  mix,
  normalize,
  normalWorld,
  positionWorld,
  smoothstep,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { daylightRooms, PSTRIDE, ROOM_HEADER_STRIDE } from './rooms'
import { daylightUniforms } from './runtime'
import { indoors, windowSky } from './sky'
import { windowGlareNode } from './window-radiance'

type Vec3 = Node<'vec3'>

/** Share of the light on its outer face that a frosted pane scatters into the room. */
const TRANSMISSION = 0.85
/**
 * How much more of it a pane shows while its window dazzles, by channel. The sun on its outer face
 * is left out below, and without it a pane feeds the bloom a quarter less than the clear one above.
 */
const SUNLIT = [1.7, 1.55, 1.25] as const
/** A pane sits somewhere in its wall's depth, so this far from the opening's plane at most (m). */
const REVEAL = 0.35

/**
 * The light a white frosted pane at `position` sends to `eye` from the window it fills: what its
 * room already receives through that opening, sun left out. 0 for a pane that fills no window
 * (shower screens, partitions) and from outside.
 */
export function backlight(position: Vec3, normal: Vec3, eye: Vec3): Vec3 {
  return Fn(() => {
    const light = vec3(0).toVar()
    If(daylightUniforms.ultraCloseLight.greaterThan(0), () => {
      const read = daylightRooms.map.lut.roomTexel
      const room = daylightRooms.openingRoomNode(position, normal).toVar()
      If(room.greaterThanEqual(0), () => {
        const base = int(room).mul(ROOM_HEADER_STRIDE).toVar()
        const first = int(read(base).w).toVar()
        const count = int(read(base.add(1)).x).toVar()
        const level = daylightRooms.map.levelTexel1(read(base.add(2)).z)
        const point = position.sub(vec3(0, level.z, 0)).toVar()
        const toEye = normalize(eye.sub(position)).toVar()
        Loop({ start: int(0), end: count, type: 'int', condition: '<' }, ({ i }) => {
          const portal = first.add(int(i).mul(PSTRIDE)).toVar()
          const centre = read(portal).toVar()
          const inward = read(portal.add(1)).toVar()
          const state = read(portal.add(3)).toVar()
          const local = point.sub(centre.xyz).toVar()
          const across = dot(local, vec3(inward.z.negate(), 0, inward.x)).abs()
          If(
            state.w
              .lessThan(0.5)
              .and(dot(local, inward.xyz).abs().lessThan(REVEAL))
              .and(across.lessThan(centre.w.add(0.02)))
              .and(local.y.abs().lessThan(inward.w.add(0.02))),
            () => {
              const seen = smoothstep(0, 0.2, dot(toEye, inward.xyz))
              light.assign(read(portal.add(2)).xyz.mul(state.z).mul(seen))
            },
          )
        })
      })
    })
    return light
      .mul(daylightRooms.portalGain)
      .mul(TRANSMISSION)
      .mul(indoors(windowSky.pane))
      .mul(mix(vec3(1), vec3(...SUNLIT), windowGlareNode()))
  })()
}

/**
 * A frosted pane's own emission, plus `backlight` in its colour. Alpha blending only dims the
 * picture behind a pane; a rough one scatters the whole sky it faces, so from indoors it glows.
 */
export const frostedEmission = ({ emissiveNode }: { emissiveNode?: Node | null }): Vec3 =>
  ((emissiveNode ?? materialEmissive) as Vec3).add(
    backlight(positionWorld, normalWorld, cameraPosition).mul(vec3(materialColor)),
  )
