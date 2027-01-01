'use client'

import { emitter } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { type RefObject, useEffect, useMemo } from 'react'
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  type Camera,
  Color,
  DoubleSide,
  DynamicDrawUsage,
  MathUtils,
  Mesh,
  Vector3,
} from 'three'
import {
  attribute,
  cameraPosition,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cross,
  exp,
  max,
  mix,
  mrt,
  normalize,
  output,
  positionGeometry,
  screenSize,
  smoothstep,
  uniform,
  varying,
  vec3,
  vec4,
} from 'three/tsl'
import { MeshBasicNodeMaterial, type Node } from 'three/webgpu'
import { cloudField } from '../../lib/daylight/cloud-field'
import { immersionAudio } from '../../lib/daylight/immersion-audio'
import { daylightUniforms } from '../../lib/daylight/runtime'
import {
  createRibbonBuffers,
  LightningSchedule,
  planStrike,
  type Strike,
  type StrikeKind,
  type StrikeOptions,
  strikeLevel,
  strikeLight,
  strikePeak,
  strikeTip,
  writeRibbons,
} from '../../lib/daylight/storm-lightning'
import { cloudFlash } from '../../lib/daylight/volumetric-clouds'
import { PERF_OVERLAY_ENABLED } from '../../lib/gpu-perf'
import { LAMP_GLOW_LAYER } from '../../lib/layers'
import { lampGlowClip, lampGlowVisibility } from '../../lib/scene-pass-mrt'
import { compileBesideFrames } from './rain-particles'

/** Brightness on screen of a channel's core and of the air around it, × display white. */
const CORE = 9
const HALO = 2
/** The least radius of a core and of a halo, in pixels: a far channel is thinner than one. */
const MIN_CORE_PIXELS = 1.8
const MIN_HALO_PIXELS = 17
const CORE_COLOR = vec3(0.86, 0.93, 1)
const HALO_COLOR = vec3(0.32, 0.5, 1)
/** Light inside the clouds, × display white. */
const CLOUD_COLOR: Record<StrikeKind, Color> = {
  sheet: new Color('#a9c6ff'),
  crawler: new Color('#7faeff'),
  ground: new Color('#b8d4ff'),
}
const CLOUD_GAIN: Record<StrikeKind, number> = { sheet: 3.4, crawler: 1.5, ground: 2.6 }
/** Seconds after a storm sets in during which the unlit mesh is drawn, so that its shader is ready. */
const WARM_UP = 1

/** Every channel of a strike in one draw: ribbons that face the camera, reused for every strike. */
export function createBoltMesh() {
  const buffers = createRibbonBuffers()
  const geometry = new BufferGeometry()
  const dynamic = (array: Float32Array | Uint16Array, size: number) =>
    new BufferAttribute(array, size).setUsage(DynamicDrawUsage)
  geometry.setAttribute('position', dynamic(buffers.position, 3))
  geometry.setAttribute('boltAlong', dynamic(buffers.along, 4))
  geometry.setAttribute('boltShape', dynamic(buffers.shape, 4))
  geometry.setIndex(dynamic(buffers.index, 1))
  // A degenerate triangle, for the shader to be compiled with.
  geometry.setDrawRange(0, 3)

  const level = uniform(0)
  const tip = uniform(0)
  /** How much of the halo is seen: by day the sky outshines it. */
  const air = uniform(1)
  const along = attribute<'vec4'>('boltAlong', 'vec4')
  const shape = attribute<'vec4'>('boltShape', 'vec4')

  const view = positionGeometry.sub(cameraPosition)
  const clipW = cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(positionGeometry, 1))).w
  const lens = (cameraProjectionMatrix as unknown as { element(i: number): Node<'vec4'> }).element(
    1,
  ).y
  const pixel = clipW.abs().mul(2).div(lens.abs().mul(screenSize.y))
  const least = mix(MIN_CORE_PIXELS, MIN_HALO_PIXELS, along.w).mul(mix(0.45, 1, shape.w))
  const radius = max(shape.y, pixel.mul(least))
  const across = normalize(cross(view, along.xyz).add(vec3(1e-6, 0, 0)))

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
    forceSinglePass: true,
    toneMapped: false,
    fog: false,
  })
  material.positionNode = positionGeometry.add(across.mul(shape.x.mul(radius)))
  // The halo pass is the one that blends over Ultra's attachments, holds HDR and feeds the bloom.
  material.vertexNode = lampGlowClip()

  const side = varying(shape.x)
  const passes = varying(shape.z)
  const power = varying(shape.w)
  const halo = varying(along.w)
  const edge = side.mul(side).oneMinus().max(0)
  const drawn = smoothstep(0, 0.02, tip.sub(passes))
  // The tip outshines what it leaves behind, until the whole channel flashes.
  const running = tip.lessThan(1).select(1, 0)
  const head = exp(tip.sub(passes).max(0).mul(-14)).mul(running).mul(1.2).add(1)
  const light = mix(CORE_COLOR.mul(CORE), HALO_COLOR.mul(HALO), halo)
  material.colorNode = light
    .mul(level)
    .mul(head)
    .mul(mix(1, power, 0.6))
  // Additive blending adds up the alpha as well, by which the pixel hides the clouds behind it. It
  // leaves with the light, or a dying channel would be cut out of them. A halo needs enough of it to
  // show through them.
  material.opacityNode = mix(edge, edge.pow(4).mul(air).mul(0.45), halo)
    .mul(power)
    .mul(drawn)
    .mul(level.mul(2).min(1))
    .mul(lampGlowVisibility())
  material.mrtNode = mrt({
    '': output,
    output,
    PascalLayer: output,
    diffuseColor: vec4(0),
    normal: vec4(0),
    lighting: vec4(0),
    bloomMask: vec4(0),
  })
  // The lamps' halos stay out of the light captured in rooms, and so does this.
  material.userData.isLampGlow = true

  const mesh = new Mesh(geometry, material)
  mesh.name = 'storm-lightning'
  mesh.frustumCulled = false
  mesh.visible = false
  mesh.raycast = () => {}
  mesh.layers.enable(LAMP_GLOW_LAYER)
  compileBesideFrames(mesh)

  return {
    mesh,
    level,
    tip,
    air,
    write(strike: Strike) {
      const { vertices, indices } = writeRibbons(strike.channels, buffers)
      for (const name of ['position', 'boltAlong', 'boltShape']) {
        const each = geometry.getAttribute(name) as BufferAttribute
        each.clearUpdateRanges()
        each.addUpdateRange(0, vertices * each.itemSize)
        each.needsUpdate = true
      }
      const index = geometry.getIndex()!
      index.clearUpdateRanges()
      index.addUpdateRange(0, indices)
      index.needsUpdate = true
      geometry.setDrawRange(0, indices)
    },
    dispose() {
      mesh.removeFromParent()
      geometry.dispose()
      material.dispose()
    },
  }
}

export type TriggerOptions = StrikeOptions & {
  seed?: number
  /** Stay lit: at the brightest moment, or this many seconds into the strike. Until the next one. */
  hold?: boolean | number
}

const forward = new Vector3()
/** The compass angle a camera looks at: 0 towards -Z, clockwise from above. */
export function cameraHeading(camera: Camera): number {
  camera.getWorldDirection(forward)
  return Math.atan2(forward.x, -forward.z)
}

const reducedMotion = () =>
  globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

/** One storm, from its first strike to its last. It owns all it draws with, and gives it back. */
export class LightningStorm {
  readonly bolt = createBoltMesh()
  /** Of the strike that is lit now. */
  strike: Strike | null = null
  private seconds = 0
  private hold: number | null = null
  private age = 0
  private readonly schedule: LightningSchedule
  private readonly light = new Vector3()

  constructor(seed: number) {
    this.schedule = new LightningSchedule(seed)
  }

  start(kind: StrikeKind, camera: Camera, options: TriggerOptions = {}): Strike {
    const { seed = Math.floor(Math.random() * 0xffffffff), hold, ...rest } = options
    camera.getWorldPosition(this.light)
    const strike = planStrike(
      kind,
      {
        eye: this.light,
        base: cloudField.base.value,
        top: cloudField.top.value,
        heading: cameraHeading(camera),
      },
      seed,
      { calm: reducedMotion(), ...rest },
    )
    this.strike = strike
    this.seconds = 0
    this.hold = hold === true ? strikePeak(strike) : typeof hold === 'number' ? hold : null
    if (strike.channels.length) this.bolt.write(strike)
    ;(cloudFlash.lightningColor.value as Color).copy(CLOUD_COLOR[kind])
    immersionAudio()?.triggerThunder({
      distanceM: strike.distanceM,
      azimuthRad: strike.azimuthRad,
      intensity: kind === 'sheet' ? 0.75 : 1,
      kind,
    })
    return strike
  }

  /** One frame. Returns how bright the flash is where the camera stands, 0 to 1. */
  step(delta: number, camera: Camera): number {
    const dt = Math.min(delta, 0.1)
    const { bolt } = this
    this.age += dt
    immersionAudio()?.face(cameraHeading(camera))
    if (this.strike) {
      this.seconds = this.hold ?? this.seconds + dt
      if (this.seconds >= this.strike.duration) this.strike = null
    } else {
      const due = this.schedule.step(dt)
      if (due) this.start(due.kind, camera, { seed: due.seed })
    }

    const { strike, seconds } = this
    const level = strike ? strikeLevel(strike, seconds).level : 0
    bolt.level.value = 0
    bolt.mesh.visible = this.age < WARM_UP
    cloudFlash.lightningIntensity.value = 0
    if (!strike || level <= 0) return 0

    const night = Number(daylightUniforms.ultraNightGlow.value)
    if (strike.channels.length) {
      const tip = strikeTip(strike, seconds)
      // From in or over the clouds, what runs under them is hidden: only their glow is left.
      camera.getWorldPosition(this.light)
      const base = cloudField.base.value
      const seen = 1 - MathUtils.smoothstep(this.light.y, base - 25, base + 35)
      bolt.level.value = level * seen
      bolt.tip.value = tip < 1 ? tip : 2
      bolt.air.value = MathUtils.lerp(0.12, 1, night)
      bolt.mesh.visible = seen > 0
    }
    strikeLight(strike, seconds, cloudFlash.lightningPos.value as Vector3)
    // The clouds are in the light of the scene, which the exposure lifts at night.
    cloudFlash.lightningIntensity.value =
      level *
      CLOUD_GAIN[strike.kind] *
      Number(daylightUniforms.emitterExpInv.value) *
      MathUtils.lerp(0.55, 1, night)
    return level * MathUtils.clamp(1.25 - strike.distanceM / 2000, 0.25, 1)
  }

  dispose() {
    this.strike = null
    cloudFlash.lightningIntensity.value = 0
    this.bolt.dispose()
  }
}

let trigger: ((kind?: StrikeKind, options?: TriggerOptions) => Strike) | null = null

/**
 * Strikes now, beside the storm's own timing, for a capture or a test. The strike, whose distance,
 * delay and duration say what to expect. Null when no storm is shown.
 */
export const triggerStormLightning = (
  kind: StrikeKind = 'ground',
  options?: TriggerOptions,
): Strike | null => trigger?.(kind, options) ?? null

type TestWindow = {
  __pascalTest?: { triggerStormLightning?: typeof triggerStormLightning }
}

/**
 * The lightning and the thunder of a storm. Mounted only while there is one: the rest of the time
 * there is no mesh, no frame callback and no light in the clouds. `flash` takes how bright the sky
 * flashes in the frame.
 */
export function StormLightning({ flash }: { flash: RefObject<number> }) {
  const scene = useThree((state) => state.scene)
  const getThree = useThree((state) => state.get)
  const invalidate = useThree((state) => state.invalidate)
  const storm = useMemo(() => new LightningStorm(Math.floor(Math.random() * 0xffffffff)), [])

  useEffect(() => {
    const { mesh } = storm.bolt
    scene.add(mesh)
    const strike: typeof trigger = (kind = 'ground', options) => {
      const started = storm.start(kind, getThree().camera, options)
      invalidate()
      return started
    }
    trigger = strike
    const host = PERF_OVERLAY_ENABLED ? (globalThis.window as TestWindow | undefined) : undefined
    if (host) host.__pascalTest = { ...host.__pascalTest, triggerStormLightning }
    const hide = () => {
      mesh.visible = false
    }
    emitter.on('thumbnail:before-capture', hide)
    invalidate()
    return () => {
      emitter.off('thumbnail:before-capture', hide)
      if (trigger === strike) trigger = null
      if (host?.__pascalTest) delete host.__pascalTest.triggerStormLightning
      flash.current = 0
      storm.dispose()
    }
  }, [storm, scene, getThree, invalidate, flash])

  useFrame(({ camera }, delta) => {
    flash.current = storm.step(delta, camera)
    invalidate()
  }, -2)

  return null
}
