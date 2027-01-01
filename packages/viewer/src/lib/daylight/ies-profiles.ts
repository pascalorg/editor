import { kelvinToLinear, LAMP_OPTICS, type LampOptic } from '@pascal-app/core'
import {
  Color,
  DataTexture,
  LinearFilter,
  MathUtils,
  RedFormat,
  UnsignedByteType,
  Vector4,
} from 'three'
import {
  Fn,
  float,
  If,
  int,
  Loop,
  normalWorld,
  positionWorld,
  renderGroup,
  select,
  smoothstep,
  texture,
  uniformArray,
  vec2,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { disableTextureMatrix } from '../three-internals'
import { bounceFacing, hallGainNode } from './hall-light'
import {
  LAMP_MIN_D2,
  lampDistribution,
  lampGraze,
  softClampGraze,
  softClampLight,
} from './lamp-near-field'
import { ROOM_HEADER_STRIDE, type RoomLighting } from './rooms'

// Synthetic, rotationally symmetric IES-style curves. Angles are degrees from the
// fixture axis (normally down). An uplight therefore peaks beyond 90°.
type Lobe = readonly [center: number, innerRadius: number, outerRadius: number, intensity: number]
const curves = {
  recessed_downlight: LAMP_OPTICS.recessed_downlight.lobes,
  wall_washer_sconce: LAMP_OPTICS.wall_washer_sconce.lobes,
  crystal_chandelier: LAMP_OPTICS.crystal_chandelier.lobes,
  narrow_gallery_spot: [[0, 3, 15, 1]],
  cove_uplight: [
    [108, 1, 16, 0.9],
    [123, 0, 36, 0.32],
  ],
  pendant_diffuser: [
    [0, 10, 28, 0.68],
    [0, 87, 181, 0.32],
  ],
  bollard_pathway: [[67, 5, 19, 1]],
  uniform_reference: [[0, 180, 181, 1]],
} as const satisfies Record<string, readonly Lobe[]>

export type IesProfile = keyof typeof curves
/** Stable row order for the per-light profile index. */
export const IES_PROFILES = Object.freeze(Object.keys(curves) as IesProfile[])
const WIDTH = 256
const HEIGHT = IES_PROFILES.length
const STEP = Math.PI / (WIDTH - 1)

function packProfiles() {
  const data = new Uint8Array(WIDTH * HEIGHT)
  const solidAngles = new Map<IesProfile, number>()
  for (const [row, profile] of IES_PROFILES.entries()) {
    let integral = 0
    for (let x = 0; x < WIDTH; x++) {
      const angle = (180 * x) / (WIDTH - 1)
      let value = 0
      for (const [center, inner, outer, gain] of curves[profile]) {
        value += gain * (1 - MathUtils.smoothstep(Math.abs(angle - center), inner, outer))
      }
      const i = row * WIDTH + x
      data[i] = Math.round(Math.min(value, 1) * 255)
      // Integrate the *quantized*, linearly interpolated intensity against sin(theta).
      // Integration by parts leaves two endpoints and the slopes of each interval.
      if (x > 0) {
        integral +=
          ((data[i]! - data[i - 1]!) * (Math.sin(x * STEP) - Math.sin((x - 1) * STEP))) / STEP
      }
    }
    integral += data[row * WIDTH]! + data[(row + 1) * WIDTH - 1]!
    solidAngles.set(profile, (2 * Math.PI * integral) / 255)
  }
  const map = new DataTexture(data, WIDTH, HEIGHT, RedFormat, UnsignedByteType)
  map.name = 'Daylight.IES'
  map.magFilter = map.minFilter = LinearFilter
  map.needsUpdate = true
  return { map, solidAngles }
}

const { map, solidAngles } = packProfiles()
/** Shared across materials and fixtures. Do not mutate or dispose per light. */
export const iesProfileTexture = map
const lut = texture(map)
disableTextureMatrix(lut)

function tilt(lightDirWorld: Node<'vec3'>, lightForwardWorld: Node<'vec3'>) {
  return lightDirWorld.dot(lightForwardWorld).negate().clamp(-1, 1).acos()
}

/** Both directions are unit vectors. L points from receiver to lamp, forward from lamp to target. */
export function sampleIesAttenuation(
  profileIndexNode: Node<'float'> | Node<'int'> | Node<'uint'> | number,
  lightDirWorld: Node<'vec3'>,
  lightForwardWorld: Node<'vec3'>,
) {
  const id =
    typeof profileIndexNode === 'number' ? float(profileIndexNode) : profileIndexNode.toFloat()
  const row = select(id.greaterThanEqual(0).and(id.lessThan(HEIGHT)), id.floor(), HEIGHT - 1)
  // Sample texel centers even at the poles. Explicit LOD works in divergent light loops.
  const x = tilt(lightDirWorld, lightForwardWorld).div(STEP).add(0.5).div(WIDTH)
  return lut.sample(vec2(x, row.add(0.5).div(HEIGHT))).level(float(0)).r
}

/** Zero-sampler variant for a profile known when building the material. */
export function analyticIesAttenuation(
  profile: IesProfile,
  lightDirWorld: Node<'vec3'>,
  lightForwardWorld: Node<'vec3'>,
): Node<'float'> {
  if (profile === 'uniform_reference') return float(1)
  const angle = tilt(lightDirWorld, lightForwardWorld).mul(180 / Math.PI)
  let value: Node<'float'> = float(0)
  for (const [center, inner, outer, gain] of curves[profile]) {
    value = value.add(smoothstep(inner, outer, angle.sub(center).abs()).oneMinus().mul(gain))
  }
  return value.clamp()
}

/** `kelvinToLinear` as a colour. */
export const kelvinToLinearRgb = (kelvin: number): Color => new Color(...kelvinToLinear(kelvin))

export function lumensToCandela(lumens: number, profile: IesProfile = 'uniform_reference') {
  return Math.max(0, lumens) / solidAngles.get(profile)!
}

export function candelaToLumens(peakCandela: number, profile: IesProfile = 'uniform_reference') {
  return Math.max(0, peakCandela) * solidAngles.get(profile)!
}

/** Incident illuminance before albedo / π, range windows, or the viewer's exposure scale. */
export function candelaToLux(candela: number, distanceMeters: number, incidenceCosine = 1) {
  if (!(distanceMeters > 0)) throw new RangeError('Illuminance requires a positive distance')
  return (Math.max(0, candela) * MathUtils.clamp(incidenceCosine, 0, 1)) / distanceMeters ** 2
}

export type PracticalProfile = LampOptic

/** Match the native spot's full angle and penumbra to an axial photometric lobe. */
export function practicalSpot(
  profile: 'wall_washer_sconce' | 'recessed_downlight',
  lobe: 0 | 1 = 0,
) {
  const [center, inner, outer, gain] = curves[profile][lobe]!
  const direction: [number, number, number] = [0, center === 180 ? 1 : -1, 0]
  return { spot: { direction, angle: outer * 2, softness: 1 - inner / outer }, gain }
}

type ProfileLookup = (key: string) => PracticalProfile | undefined
const feeds = new WeakMap<object, ProfileLookup>()

/** Keep the live canvas separate from thumbnails and canvases owned by a bake. */
export function bindPracticalProfiles(scene: object, lookup: ProfileLookup) {
  feeds.set(scene, lookup)
  return () => {
    if (feeds.get(scene) === lookup) feeds.delete(scene)
  }
}

type UpdateBindingBackend = {
  updateBinding?: (binding: { nodeUniform?: unknown }) => void
  get?: (binding: object) => { buffer?: object; bufferGPU?: object } | undefined
}
const installedBackends = new WeakSet<object>()
const versionByNode = new WeakMap<object, () => number>()

/**
 * Three r187's `NodeUniformBuffer.update()` always returns `true`, so attaching `iesProfiles`
 * to `renderGroup` re-uploads 8 KiB per bind group on every render pass. Skip redundant GPU
 * writes keyed by the underlying GPU buffer + CPU data version without altering WGSL/bind groups.
 */
function installIesUploadSkip(renderer: object, profiles: object, readVersion: () => number): void {
  versionByNode.set(profiles, readVersion)
  const backend = (renderer as { backend?: UpdateBindingBackend | null }).backend
  if (!backend || typeof backend.updateBinding !== 'function' || installedBackends.has(backend)) {
    return
  }
  installedBackends.add(backend)
  const original = backend.updateBinding
  const uploaded = new WeakMap<object, number>()
  backend.updateBinding = function (binding) {
    const read = binding?.nodeUniform ? versionByNode.get(binding.nodeUniform as object) : undefined
    if (read) {
      const version = read()
      const data = backend.get?.(binding)
      const target = data?.buffer ?? data?.bufferGPU ?? binding
      if (uploaded.get(target) === version) return
      original.call(this, binding)
      uploaded.set(target, version)
      return
    }
    original.call(this, binding)
  }
}

// The room slice already owns positions, switched RGB, group caps and linked
// instances. Index just the missing axis and row by its two-texel indoor stride.
// One 8 KiB uniform block fits the WebGL2 minimum. Overflow retains room lighting.
const PROFILE_SLOTS = 512
function roomProfiles(rooms: RoomLighting, renderer: object) {
  const values = Array.from({ length: PROFILE_SLOTS }, () => new Vector4(0, 0, 0, 0))
  let previous: RoomLighting['rooms'] | undefined
  let lastLookup: ProfileLookup | undefined
  let dataVersion = 1
  const profiles = uniformArray(values, 'vec4' as const).setGroup(renderGroup)
  profiles.name = 'iesProfiles'
  installIesUploadSkip(renderer, profiles, () => dataVersion)
  profiles.onRenderUpdate(({ scene }) => {
    const lookup = scene ? feeds.get(scene) : undefined
    if (previous === rooms.rooms && lookup === lastLookup) return
    previous = rooms.rooms
    lastLookup = lookup
    let dirty = false
    for (const record of values) {
      if (record.w !== 0) {
        record.w = 0
        dirty = true
      }
    }
    if (lookup) {
      const base = rooms.rooms.length * ROOM_HEADER_STRIDE
      // Same order as RoomLighting.allocateData. Open-plan groups share a list,
      // and empty lists do not consume a slot.
      let slot = 1
      for (const lamps of new Set(rooms.rooms.map((room) => room.lamps))) {
        if (slot + lamps.length > PROFILE_SLOTS) break
        const first = slot
        for (const lamp of lamps) {
          const record = values[slot++]!
          const profile = lamp.itemId && lookup(lamp.itemId)
          if (!profile) continue
          const axis = lamp.spot?.direction
          const x = axis?.x ?? 0
          const y = axis?.y ?? -1
          const z = axis?.z ?? 0
          const w = IES_PROFILES.indexOf(profile) + 1
          if (record.x !== x || record.y !== y || record.z !== z || record.w !== w) {
            record.set(x, y, z, w)
            dirty = true
          }
          // A negative sentinel on an unprofiled first light enables the list
          // without changing that light. Entirely unprofiled lists skip the loop.
          if (values[first]!.w === 0) {
            values[first]!.w = -1
            dirty = true
          }
          if (values[0]!.x !== base || values[0]!.w !== 1) {
            values[0]!.set(base, 0, 0, 1)
            dirty = true
          }
        }
      }
    }
    if (dirty) dataVersion++
  })
  return profiles
}

const profileBuffers = new WeakMap<object, ReturnType<typeof roomProfiles>>()

function practicalAttenuation(
  row: Node<'float'>,
  dir: Node<'vec3'>,
  axis: Node<'vec3'>,
  analytic: boolean,
) {
  const sconce = row.equal(IES_PROFILES.indexOf('wall_washer_sconce'))
  const chandelier = row.equal(IES_PROFILES.indexOf('crystal_chandelier'))
  const attenuation = analytic
    ? select(
        sconce,
        analyticIesAttenuation('wall_washer_sconce', dir, axis),
        select(
          chandelier,
          analyticIesAttenuation('crystal_chandelier', dir, axis),
          analyticIesAttenuation('recessed_downlight', dir, axis),
        ),
      )
    : sampleIesAttenuation(row, dir, axis)
  const gain = (profile: PracticalProfile) => lumensToCandela(4 * Math.PI, profile)
  return attenuation.mul(
    select(
      sconce,
      float(gain('wall_washer_sconce')),
      select(chandelier, float(gain('crystal_chandelier')), float(gain('recessed_downlight'))),
    ),
  )
}

/** Replace the legacy direct distribution in the receiver's own room. Evaluate
 * the delta after the room's luminance cap, leaving portal, sky and bounce inputs alone. */
export function practicalIrradianceDelta(
  rooms: RoomLighting,
  renderer: object,
  room: Node<'int'>,
  analytic: boolean,
) {
  let profiles = profileBuffers.get(renderer)
  if (!profiles) {
    profiles = roomProfiles(rooms, renderer)
    profileBuffers.set(renderer, profiles)
  }
  const slots = profiles
  const read = rooms.map.lut.roomTexel
  const cap = (value: Node<'vec3'>) => softClampLight(value, rooms.lampMaxE)
  return Fn(() => {
    const change = vec3(0).toVar()
    const info = slots.element(0)
    If(info.w.greaterThan(0).and(room.greaterThanEqual(0)), () => {
      const base = room.mul(ROOM_HEADER_STRIDE)
      const header = read(base)
      const first = int(header.y.sub(info.x).mul(0.5)).add(1)
      const count = int(header.z)
      If(
        count
          .greaterThan(0)
          .and(first.greaterThan(0))
          .and(first.add(count).lessThanEqual(PROFILE_SLOTS))
          .and(slots.element(int(first.toFloat().clamp(0, PROFILE_SLOTS - 1))).w.notEqual(0)),
        () => {
          const level = rooms.map.levelTexel1(read(base.add(2)).z)
          const p = positionWorld.sub(vec3(0, level.z, 0))
          const bounce = read(base.add(3)).xyz.mul(hallGainNode(read(base.add(4)).w))
          const original = bounce.mul(bounceFacing(normalWorld)).toVar()
          const delta = vec3(0).toVar()
          const graze = vec3(0).toVar()
          const grazeDelta = vec3(0).toVar()
          Loop({ start: int(0), end: count, type: 'int', condition: '<' }, ({ i }) => {
            const index = int(header.y).add(i.mul(2))
            const a = read(index)
            const l = a.xyz.sub(p)
            const d2 = l.dot(l)
            If(d2.lessThan(a.w.mul(a.w)), () => {
              const d = d2.sqrt().max(1e-4)
              const dir = l.div(d)
              const window = d.div(a.w).pow(4).oneMinus().pow2()
              const facing = normalWorld.dot(dir)
              const wrap = facing.mul(0.78).add(0.22).max(0)
              const c = read(index.add(1))
              const incident = c.xyz.mul(window.mul(wrap).div(d2.max(LAMP_MIN_D2)))
              const old = lampDistribution(dir, c.w, normalWorld, d)
              original.addAssign(incident.mul(old))
              const close = c.xyz.mul(window).mul(lampGraze(d2, facing, c.w))
              graze.addAssign(close)
              const profile = slots.element(first.add(i))
              If(profile.w.greaterThan(0), () => {
                const beam = practicalAttenuation(profile.w.sub(1), dir, profile.xyz, analytic)
                delta.addAssign(incident.mul(beam.sub(old)))
                grazeDelta.addAssign(close.mul(beam.sub(1)))
              })
            })
          })
          change.assign(cap(original.add(delta).max(0)).sub(cap(original)))
          change.addAssign(softClampGraze(graze.add(grazeDelta)).sub(softClampGraze(graze)))
        },
      )
    })
    return change.mul(rooms.lampGain).mul(rooms.lampView)
  })()
}
