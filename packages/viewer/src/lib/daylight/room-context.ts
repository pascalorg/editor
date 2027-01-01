import {
  context,
  diffuseColor,
  Fn,
  If,
  normalWorld,
  positionWorld,
  renderGroup,
  roughness,
  uniform,
  vec3,
} from 'three/tsl'
import { NodeMaterial } from 'three/webgpu'
import { installDaylightContextCompat } from '../three-internals'
import { mirrorsLamps } from './exterior-lamps'
import { isOpeningGlassMaterial } from './material-hooks'
import { daylightRooms } from './rooms'

type N = any

const MIN_ROOM_PROBE_SAMPLED_TEXTURES = 20

function webgpuDevice(renderer: object) {
  return (
    renderer as {
      backend?: { device?: { limits?: { maxSampledTexturesPerShaderStage?: number } } }
    }
  ).backend?.device
}

export function supportsRoomProbes(renderer: object): boolean {
  const device = webgpuDevice(renderer)
  if (!device) return false
  // Indoor High/Ultra need 17–18 textures before extra material maps. Samplers have a
  // separate budget (Metal can expose 32 sampled textures with only 16 samplers).
  const limit = device.limits?.maxSampledTexturesPerShaderStage
  return typeof limit !== 'number' || limit >= MIN_ROOM_PROBE_SAMPLED_TEXTURES
}

/** Room shadow spots only need suppression when a WebGPU device caps sampled textures below 20. */
export function supportsRoomShadowSpots(renderer: object): boolean {
  const limit = webgpuDevice(renderer)?.limits?.maxSampledTexturesPerShaderStage
  return typeof limit !== 'number' || limit >= MIN_ROOM_PROBE_SAMPLED_TEXTURES
}

/** Window spill only: receivers darker than this albedo are lit as if they had it (decal-style). */
const spillAlbedoFloor = uniform(0.35).setGroup(renderGroup)

/** What the surfaces of an enclosed room bounce, day and night: nothing elsewhere. */
export function roomBounceNode({ room, header: [h0, h1, , h3] }: N): N {
  const { bounceGain, lampGain } = daylightRooms
  const light = h1.yzw.mul(bounceGain).add(h3.xyz.mul(lampGain))
  return room.greaterThanEqual(0).and(h0.x.greaterThan(0.5)).select(light, vec3(0))
}

/**
 * The daylight look's scene-pass lighting hooks:
 * - room light enters the material lighting as indirect irradiance (`getGI`, × albedo, × contact AO);
 * - sky IBL attenuation (`getSkyEnclosure`) flows into `DaylightRoomEnvironmentNode` (0 in sealed
 *   blind rooms, `indoorEnv × skyVisibility` in windowed rooms, 1 outdoors) instead of abusing
 *   `getAO`, so material contact AO and Lagarde Specular Occlusion stay intact and blind rooms
 *   never black out their own lamp diffuse;
 * - local indoor specular reflections + analytic lamp specular highlights (`getRoomSpecular`) enter
 *   `builder.context.radiance` only (never `iblIrradiance`), giving metals, car paint and interior
 *   glass physically grounded indoor reflections with zero diffuse double-counting;
 * - interior glass (vitrines, furniture) also receives `getSkyEnclosure` + `getRoomSpecular` so
 *   underground glass reflects its own room instead of outdoor midday sky, while architectural
 *   opening panes stay full sky;
 * - outside surfaces receive the window spill and exterior lamps at night, and on Ultra the
 *   highlights of those lamps (`getLampHighlight`), as direct light: on a polished surface the
 *   trace takes the indirect reflections off and draws its own.
 *
 * Materials flagged `userData.noRooms` (the grounds) skip the room system: the dilated room
 * map reaches ~20 cm past the walls and would light a strip of lawn.
 */
export function daylightRoomContext(probesEnabled = true): N {
  installDaylightContextCompat(
    NodeMaterial.prototype as unknown as Parameters<typeof installDaylightContextCompat>[0],
  )
  const rooms = daylightRooms
  const probe = rooms.probeHeader(rooms.probeRoomNode())
  const { room } = probe
  const roomNode = rooms.lightingNode(room, probe).toVar()
  const enclosure = roomNode.w
  const roomSpec = rooms.roomSpecularNode(room, roughness, probe)
  const outsideMask = rooms.exteriorMaskNode(room, probe).toVar()
  // GI is later × albedo, so near-black paving would swallow the pools: lift dark receivers for
  // the spill term only (like a light decal).
  const lum = diffuseColor.rgb.dot(vec3(0.2126, 0.7152, 0.0722)).max(1e-3)
  const albedoLift = lum.max(spillAlbedoFloor).div(lum)
  const spill = rooms.exteriorSpillNode(positionWorld, normalWorld).mul(albedoLift)
  const exteriorLamps = rooms.exteriorLampsNode(positionWorld, normalWorld)
  // Inside a room the outside terms are masked to nothing anyway: skip their loops there.
  const outsideLight = Fn(() => {
    const light = vec3(0).toVar()
    If(outsideMask.greaterThan(0), () => {
      light.assign(spill.add(exteriorLamps).mul(outsideMask))
    })
    return light
  })()

  return context({
    roomProbesEnabled: probesEnabled,
    getProbeRoom: ({ material, object }: N) => {
      if (material.userData?.noRooms) return null
      if (material.transparent === true && isOpeningGlassMaterial(material, object)) return null
      return room
    },
    getOutsideMask: ({ material, object }: N) => {
      if (material.userData?.noRooms) return null
      if (material.transparent === true && isOpeningGlassMaterial(material, object)) return null
      return outsideMask
    },
    getSkyEnclosure: ({ material, object }: N) => {
      if (material.userData?.noRooms) return null
      if (material.transparent === true && isOpeningGlassMaterial(material, object)) return null
      return enclosure
    },
    // Read by Ultra alone, whose creases take this hue.
    getRoomBounce: ({ material }: N) => (material.userData?.noRooms ? null : roomBounceNode(probe)),
    getRoomSpecular: ({ material, object }: N) => {
      if (material.userData?.noRooms) return null
      if (material.transparent === true && isOpeningGlassMaterial(material, object)) return null
      return roomSpec
    },
    getLampHighlight: (builder: N) => {
      if (builder.material.userData?.noRooms || !mirrorsLamps(builder)) return null
      return Fn(() => {
        const light = vec3(0).toVar()
        If(outsideMask.greaterThan(0), () => {
          light.assign(rooms.exteriorHighlightNode(builder).mul(outsideMask))
        })
        return light
      })()
    },
    getGI: (input: N, { material }: N) => {
      if (material.transparent === true) return input
      // Contact AO is no longer overloaded with sky enclosure, so room irradiance enters directly
      // without dividing by `enclosure` (which would blow up or zero-out in blind rooms).
      const gi = material.userData?.noRooms
        ? spill.add(exteriorLamps)
        : roomNode.xyz.add(outsideLight)
      return input !== null ? input.add(gi) : gi
    },
  })
}
