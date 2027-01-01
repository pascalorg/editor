import * as THREE from 'three'
import * as TSL from 'three/tsl'
import { MeshBasicNodeMaterial, MeshPhysicalNodeMaterial, type NodeBuilder } from 'three/webgpu'
import { isUnderRainRoof } from '../../../lib/daylight/rain-shelter'
import { daylightRooms } from '../../../lib/daylight/rooms'
import { daylightUniforms, getActiveDaylightAtmosphere } from '../../../lib/daylight/runtime'
import {
  cellHash,
  coverField,
  coverReady,
  outsideRooms,
  RAIN_LEAVE_DROP,
  rainCoverNode,
} from '../../../lib/daylight/weather-rain'
import { OVERLAY_LAYER } from '../../../lib/layers'
import { subscribeOverlaySceneDepth } from '../../../lib/overlay-scene-depth'
import useViewer from '../../../store/use-viewer'
import { compileBesideFrames, rainThinning } from '../rain-particles'
import { wrap } from '../rain-splashes'
import { cabinPane, inCabin } from './car-cabin'
import { borrowHeadlights } from './car-headlights'
import type { DrivingState } from './driving-physics'
import { createWindowRain } from './side-window-rain'
import {
  createWindshieldRainRig,
  WINDSHIELD,
  WIPER_REACH,
  type Windshield,
  windshieldRainLevel,
  wiperPoint,
} from './windshield-rain'

const { damp, lerp } = THREE.MathUtils
const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
// The generic node types do not follow graphs of this size.
type N = any
const { float, If, max, mix, normalize, select, smoothstep, uniform, varyingProperty } = TSL as N
const { cameraPosition, cameraProjectionMatrix, cameraViewMatrix, uv, vec2, vec3, vec4 } = TSL as N
/** The light of the sky just above the horizon: grey at noon, gold at dusk, next to none at night. */
const skyLight = (way: N): N => (getActiveDaylightAtmosphere() as N)?.fogRadiance?.(way) ?? vec3(0)

type ViewerSky = Pick<
  ReturnType<typeof useViewer.getState>,
  'timeOfDay' | 'timeOfDayMinutes' | 'skyLive' | 'weather'
>

export const wantsWipers = ({ weather }: Pick<ViewerSky, 'weather'>) =>
  weather === 'rain' || weather === 'storm'

/**
 * At dawn, in the blue hour and at night. A sky set to an exact time or to the clock keeps the last
 * preset in the store, so there it is the sun that tells: `lampLevel` rises as it nears the horizon.
 */
export function wantsHeadlights(sky: ViewerSky, lampLevel = daylightUniforms.lampLevel.value) {
  if (sky.skyLive || sky.timeOfDayMinutes !== null) return lampLevel > 0.02
  return sky.timeOfDay === 'dawn' || sky.timeOfDay === 'blue' || sky.timeOfDay === 'night'
}

/** Follows its sensor. A press overrules it until the sensor next changes its mind. */
export function createAutoSwitch() {
  let [manual, last] = [null as boolean | null, null as boolean | null]
  return {
    toggle() {
      manual = !(manual ?? last ?? false)
    },
    read(auto: boolean) {
      if (last !== null && last !== auto) manual = null
      last = auto
      return manual ?? auto
    },
  }
}

type Section = readonly (readonly [across: number, up: number])[]

/** A bar laid along the blade on the outside of the glass, bent to it again whenever it moves. */
function createBar(
  [start, end]: readonly [number, number],
  section: Section,
  shape: (along: number, sweep: number) => { scale: number; lift: number; shift?: number },
  material: THREE.Material,
) {
  const STATIONS = 33
  const ring = section.length
  const at = new THREE.BufferAttribute(new Float32Array(STATIONS * ring * 3), 3)
  at.setUsage(THREE.DynamicDrawUsage)
  const index: number[] = []
  for (let i = 0; i < STATIONS - 1; i++) {
    for (let j = 0; j < ring; j++) {
      const [a, b] = [i * ring + j, i * ring + ((j + 1) % ring)]
      index.push(a, a + ring, b, b, a + ring, b + ring)
    }
  }
  const last = (STATIONS - 1) * ring
  for (let j = 1; j < ring - 1; j++) index.push(0, j, j + 1, last, last + j + 1, last + j)
  const geometry = new THREE.BufferGeometry().setAttribute('position', at).setIndex(index)
  const mesh = new THREE.Mesh(geometry, material)
  mesh.frustumCulled = false
  mesh.raycast = () => {}
  const [outward, point, next, side] = [V(), V(), V(), V()]
  const reachOf = (i: number) => lerp(start, end, i / (STATIONS - 1))

  function bend(sweep: number, pane: Windshield) {
    outward.set(0, Math.cos(pane.rake), -Math.sin(pane.rake))
    for (let i = 0; i < STATIONS; i++) {
      const { scale, lift, shift = 0 } = shape(i / (STATIONS - 1), sweep)
      point.set(...wiperPoint(sweep, reachOf(i), pane))
      // The way along the bar, without the pillar's bend: over there the points are all but one.
      next.set(...wiperPoint(sweep, 0.5, pane)).sub(side.set(...wiperPoint(sweep, 0, pane)))
      side.crossVectors(outward, next).normalize()
      for (const [j, [across, up]] of section.entries()) {
        next.copy(point).addScaledVector(side, across * scale + shift)
        next.addScaledVector(outward, up * scale + lift)
        at.setXYZ(i * ring + j, next.x, next.y, next.z)
      }
    }
    at.needsUpdate = true
    geometry.computeVertexNormals()
  }
  return { mesh, bend }
}

/** The single aero wiper: a carbon arm on a hub under the cowl, and the rubber with its spoiler. */
export function createWiperBlade() {
  const root = new THREE.Group()
  root.name = 'driving-wiper'
  const carbon = new MeshPhysicalNodeMaterial({
    color: 0x202429,
    metalness: 0.6,
    roughness: 0.3,
    clearcoat: 1,
    clearcoatRoughness: 0.08,
  })
  const matte = new MeshPhysicalNodeMaterial({ color: 0x0b0c0e, roughness: 0.55 })
  const water = new MeshPhysicalNodeMaterial({ color: 0x20262c, roughness: 0.04 })
  carbon.side = matte.side = water.side = THREE.DoubleSide
  // Nothing behind the windshield lights the face that the driver sees: what draws the blade at
  // night is the wet sky along its edges.
  const facing = (TSL.normalView as N).dot(TSL.positionViewDirection).abs()
  const edge = facing.oneMinus().clamp().pow(2)
  const wetSky = TSL.Fn(() => skyLight((TSL.positionWorld as N).sub(cameraPosition)))
  carbon.emissiveNode = wetSky().mul(edge.mul(0.55).add(0.03))
  matte.emissiveNode = wetSky().mul(edge.mul(0.2).add(0.01))
  water.emissiveNode = wetSky().mul(edge.mul(0.6).add(0.15))
  // A lip on the glass, a neck, and the spoiler leaning over it that the slipstream presses down.
  const rubber: Section = [
    [-0.0016, 0],
    [0.0016, 0],
    [0.002, 0.006],
    [0.0078, 0.0085],
    [0.0062, 0.0115],
    [-0.0022, 0.0195],
    [-0.0046, 0.0125],
    [-0.006, 0.0085],
    [-0.002, 0.006],
  ]
  const spar: Section = Array.from({ length: 10 }, (_, i) => {
    const angle = (i / 10) * Math.PI * 2
    return [0.0095 * Math.cos(angle), 0.0048 * Math.sin(angle)] as const
  })
  const blade = createBar(
    WIPER_REACH,
    rubber,
    (along) => ({ scale: lerp(1, 0.72, Math.abs(2 * along - 1) ** 4), lift: 0 }),
    matte,
  )
  // Rises off the hub, arches over the glass and comes down on the middle of the blade.
  const arm = createBar(
    [0, lerp(...WIPER_REACH, 0.52)],
    spar,
    (along) => ({
      scale: lerp(1.5, 0.75, along),
      lift: 0.016 + 0.026 * Math.sin(Math.PI * along ** 0.8),
    }),
    carbon,
  )
  // The water that the rubber pushes ahead of it, on whichever side that is.
  const ridge = createBar(
    [lerp(...WIPER_REACH, 0.02), lerp(...WIPER_REACH, 0.98)],
    spar,
    (along, sweep) => {
      const swell = 0.8 + 0.35 * Math.sin(along * 41) * Math.sin(along * 17 + 2)
      const pace = Math.abs(Math.sin(2 * Math.PI * sweep))
      const scale = 0.42 * swell * pace ** 0.5 * Math.sin(Math.PI * along) ** 0.25
      return { scale, lift: 0.001, shift: sweep < 0.5 ? -0.009 : 0.009 }
    },
    water,
  )
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.024, 0.034, 28), carbon)
  hub.raycast = () => {}
  root.add(blade.mesh, arm.mesh, ridge.mesh, hub)

  let [posed, pane]: [number, Windshield] = [Number.NaN, WINDSHIELD]
  function sweep(value: number) {
    if (value === posed) return
    posed = value
    for (const bar of [blade, arm, ridge]) bar.bend(value, pane)
    ridge.mesh.visible = value > 0
  }
  function fit(windshield: Windshield) {
    ;[posed, pane] = [Number.NaN, windshield]
    hub.position.set(...wiperPoint(0, 0, pane))
    hub.rotation.x = -pane.rake
    hub.translateY(0.012)
    sweep(0)
  }
  fit(WINDSHIELD)
  return {
    root,
    sweep,
    fit,
    dispose() {
      root.removeFromParent()
      for (const { geometry } of [blade.mesh, arm.mesh, ridge.mesh, hub]) geometry.dispose()
      for (const material of [carbon, matte, water]) material.dispose()
    },
  }
}

/** Two bars of light on the tail: faint with the headlights, and flaring as the car slows down. */
export function createTailLights() {
  const root = new THREE.Group()
  root.name = 'driving-tail-lights'
  const geometry = new THREE.BoxGeometry(0.2, 0.022, 0.012)
  const material = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false })
  const bars = [-1, 1].map((side) => {
    const bar = new THREE.Mesh(geometry, material)
    bar.raycast = () => {}
    bar.position.x = side * 0.56
    bar.visible = false
    root.add(bar)
    return bar
  })
  let glow = 0
  return {
    root,
    /** Lays the bars on the tail of this very car: `root` has its pose. */
    fitTo(car: THREE.Object3D) {
      root.updateWorldMatrix(true, false)
      car.updateWorldMatrix(true, true)
      const ray = new THREE.Raycaster()
      ray.layers.enableAll()
      ray.far = 3
      const ahead = V(0, 0, -1).transformDirection(root.matrixWorld)
      for (const bar of bars) {
        const from = root.localToWorld(V(bar.position.x, 0.76, 4))
        ray.set(from, ahead)
        const hit = ray.intersectObject(car, true)[0]
        bar.visible = !!hit
        if (hit) bar.position.copy(root.worldToLocal(hit.point)).z += 0.004
      }
    },
    update(on: boolean, braking: boolean, dt: number) {
      glow = damp(glow, braking ? 7 : on ? 1.1 : 0, braking ? 30 : 12, dt)
      material.color.setRGB(glow, glow * 0.035, glow * 0.02)
      root.visible = glow > 0.02
    },
    dispose() {
      root.removeFromParent()
      geometry.dispose()
      material.dispose()
    },
  }
}

const STREAKS = 1500
/** Metres of falling rain around a point ahead of the car, where its beams are. */
const AIR = [17, 7, 17] as const
/** Seconds that an eye sees a drop for: its streak is as long as it goes meanwhile. */
const PERSISTENCE = 1 / 30
const DROP_WIDTH = 0.0032
/** How much of the road shows through a drop that no lamp lights: nearly all of it at night. */
const unlit = (day: number, night: number): N => mix(day, night, daylightUniforms.lampLevel)
/** The colour of the headlights, and how bright a drop in the core of one is, in display brightness. */
const XENON = vec3(0.9, 0.94, 1)

/**
 * What the two beams of `createHeadlights` give a drop at a point of the car's frame, 0 to 2, and
 * more to an `eye` that looks into them: a drop throws most of the light on ahead, and a little back.
 */
export const beamsAt = (at: N, eye?: N): N => {
  let light = float(0)
  for (const side of [-1, 1]) {
    const way = V(side * 0.38, -1.22, -21.85).normalize()
    const from = at.sub(vec3(side * 0.72, 0.62, -2.15)).toVar()
    const far = from.length().max(0.05).toVar()
    const ray = from.div(far).toVar()
    const cone = smoothstep(Math.cos(0.5), Math.cos(0.14), ray.dot(vec3(...way.toArray())))
    const ahead = eye ? normalize(eye.sub(at)).dot(ray).max(0).pow(4).mul(2.5).add(1) : 1
    light = light.add(cone.mul(cone).mul(ahead).div(far.mul(far).mul(0.02).add(1)))
  }
  return light
}

/**
 * The storm in front of the car. The rain of the scene is as wide as a garden and takes its light
 * from the sky alone, which at night leaves it black on black: this one is denser, close, and lit by
 * the headlights that it falls through. It is drawn after the scene's temporal AA, like the other,
 * which would keep a twentieth of a drop that is on a pixel for one frame.
 */
export function createStormAir() {
  const u = {
    time: uniform(0),
    /** 0 = dry, 1 = storm. */
    rain: uniform(0),
    /** How lit the headlights are, 0 to 1. */
    beam: uniform(0),
    car: uniform(V()),
    ahead: uniform(V(0, 0, -1)),
    velocity: uniform(V()),
  }
  const scene = TSL.texture(new THREE.DepthTexture(1, 1))
  const tint = varyingProperty('vec4', 'v_storm')
  const depth = varyingProperty('vec2', 'v_stormDepth')

  const clip = TSL.Fn((builder: NodeBuilder) => {
    const index = float(TSL.instanceIndex).toVar()
    const [seed, own] = [5, 83].map((salt) => (cellHash as N)(vec2(index, salt)).toVar())
    const fall = vec3(1.9, mix(8.5, 11, own.x).negate(), 0.9).toVar()
    const box = vec3(...AIR)
    const centre = u.car.add(u.ahead.mul(6.5).add(vec3(0, 1.8, 0))).toVar()
    const at: N = wrap(seed.mul(box).add(fall.mul(u.time)), centre, box).toVar()
    // As seen from the wheel: the faster the car, the more they come at the glass.
    const going = fall.sub(u.velocity).toVar()
    const along = normalize(going).toVar()
    const size = vec2(DROP_WIDTH, going.length().mul(PERSISTENCE).min(0.9)).toVar()

    const off = at.sub(u.car).toVar()
    const right = vec3(u.ahead.z.negate(), 0, u.ahead.x)
    const local = vec3(off.dot(right), off.y, off.dot(u.ahead)).toVar()
    const cabin = local.x.abs().lessThan(1.05).and(local.y.lessThan(1.4))
    const inside = cabin.and(local.z.greaterThan(-2.3)).and(local.z.lessThan(1.35))
    const within = smoothstep(AIR[0] * 0.5, AIR[0] * 0.36, at.sub(centre).xz.length())
    const alpha = select(inside, 0, within).toVar()
    alpha.mulAssign(smoothstep(own.z, own.z.add(0.1), u.rain.mul(1.1)))

    const out = vec4(0, 0, 2, 1).toVar()
    If(alpha.greaterThan(0), () => {
      const open = outsideRooms(at, TSL.bool(false) as N).toVar() as N
      // The field is read by a function that only WebGPU has.
      const { backend } = builder.renderer as unknown as { backend: { isWebGPUBackend?: boolean } }
      if (backend.isWebGPUBackend)
        If(coverReady.greaterThan(0.5).and(open.greaterThan(0)), () => {
          open.mulAssign(
            rainCoverNode({ p: at, start: 0, ...coverField(1), leave: RAIN_LEAVE_DROP }),
          )
        })
      alpha.mulAssign(open)
    })
    If(alpha.greaterThan(0.004), () => {
      const view = at.sub(cameraPosition).toVar()
      const middle = cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(at, 1))).toVar()
      const lens = cameraProjectionMatrix.element(1).y
      const pixel = middle.w.mul(2).div(lens.mul(TSL.screenSize.y))
      const width = max(size.x, pixel.mul(1.5)).toVar()
      const across = normalize(TSL.cross(view, along))
      const corner = (TSL.positionGeometry as N).xy
      const point = at.add(across.mul(corner.x.mul(width))).add(along.mul(corner.y.mul(size.y)))
      out.assign(cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(point, 1))))

      const eye = cameraPosition.sub(u.car).toVar()
      const driver = vec3(eye.dot(right), eye.y, eye.dot(u.ahead).negate())
      const lit = u.beam.mul(beamsAt(local.mul(vec3(1, 1, -1)), driver)).toVar()
      // A drop shows the sky behind it, and what lamps are near: in the dark that is nothing.
      const { emitterExpInv } = daylightUniforms
      const lamps = daylightRooms
        .exteriorLampsNode(at, vec3(0, 1, 0))
        .div(emitterExpInv)
        .toVar() as N
      const sky = skyLight(view).div(emitterExpInv).min(1)
      const near = lamps.dot(vec3(0.3, 0.6, 0.1)).min(1)
      const seen = unlit(0.3, 0.05).add(lit.mul(1.1)).add(near.mul(0.35)).min(0.92)
      const glow = sky
        .add(lamps.mul(1.5))
        .add(XENON.mul(lit.mul(1.9)))
        .min(2.5)
      tint.assign(vec4(glow, alpha.mul(seen).mul(rainThinning(size.x, width))))
    })
    depth.assign(out.zw)
    return out
  })

  const shown = TSL.Fn((builder: NodeBuilder) => {
    const [x, y] = [uv().x.mul(2).sub(1), uv().y]
    const taper = smoothstep(0, 0.2, y).mul(smoothstep(0.35, 1, y).oneMinus())
    const dims = scene.size(TSL.int(0)) as N
    const extent = vec2(dims)
    const pixel = TSL.ivec2((TSL.screenUV as N).mul(extent).clamp(vec2(0), extent.sub(1)))
    const front = scene.load(pixel) as N
    const near = depth.x.div(depth.y)
    const hidden = builder.renderer.reversedDepthBuffer
      ? near.lessThan(front)
      : near.greaterThan(front)
    return select(dims.x.greaterThan(1).and(hidden), 0, x.mul(x).oneMinus().mul(taper).mul(tint.a))
  })

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: false,
    fog: false,
    side: THREE.DoubleSide,
    forceSinglePass: true,
  })
  material.name = 'rain'
  material.vertexNode = clip()
  const opacity = shown().toVar()
  // The overlay's picture comes in by its alpha, which blending has multiplied into it already.
  material.colorNode = tint.rgb.div(opacity.max(0.06))
  material.opacityNode = opacity
  const unsubscribe = subscribeOverlaySceneDepth((map) => {
    if (map) scene.value = map
  })
  const geometry = new THREE.InstancedBufferGeometry()
  const quad = new THREE.PlaneGeometry(1, 1)
  geometry.setIndex(quad.index)
  for (const name of ['position', 'uv']) geometry.setAttribute(name, quad.getAttribute(name))
  geometry.instanceCount = STREAKS
  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'driving-storm'
  compileBesideFrames(mesh)
  mesh.layers.set(OVERLAY_LAYER)
  mesh.renderOrder = -1
  mesh.frustumCulled = false
  mesh.raycast = () => {}
  mesh.visible = false
  return {
    mesh,
    uniforms: u,
    update(pose: THREE.Object3D, speed: number, rain: number, lit: boolean, frame: number) {
      const dt = THREE.MathUtils.clamp(frame || 0, 0, 0.1)
      mesh.visible = rain > 0.05
      u.time.value = (u.time.value + dt) % 1000
      u.rain.value = rain
      u.beam.value = damp(u.beam.value, lit ? 1 : 0, 16, dt)
      u.car.value.copy(pose.position)
      u.ahead.value.set(0, 0, -1).applyQuaternion(pose.quaternion).setY(0).normalize()
      u.velocity.value.copy(u.ahead.value).multiplyScalar(speed)
    },
    dispose() {
      unsubscribe()
      mesh.removeFromParent()
      geometry.dispose()
      material.dispose()
    },
  }
}

/**
 * What the car does to the rain of the scene. That shines in the headlights, on the way down and as
 * it splashes, and stays out of the cabin, as seen from inside of it: its splashes land on whatever
 * is on the screen, and so on the dashboard, and are drawn after the scene, over the car.
 */
export function createCarInRain(scene: THREE.Object3D, beam: N = uniform(0)) {
  const toCar = uniform(new THREE.Matrix4())
  const pane = uniform(new THREE.Vector4(...cabinPane(WINDSHIELD)))
  const local = (at: N) => toCar.mul(vec4(at, 1)).xyz.toVar()
  let held: { material: MeshBasicNodeMaterial; opacity: N; color: N } | null = null

  /** A pixel of the rain, in the car's frame. */
  const spot = () => {
    // What the rain writes for its own depth test: w is how far ahead of the camera it is.
    const far = varyingProperty('vec2', 'v_rainDepth').y as N
    const ray = (TSL.screenUV as N).mul(vec2(2, -2)).add(vec2(-1, 1)).toVar()
    const lens = vec2(cameraProjectionMatrix.element(0).x, cameraProjectionMatrix.element(1).y)
    const seen = vec4(ray.div(lens).mul(far), far.negate(), 1)
    return local((TSL.cameraWorldMatrix as N).mul(seen).xyz)
  }
  const dry = TSL.Fn(() =>
    select(inCabin(local(cameraPosition), pane).and(inCabin(spot(), pane)), 0, 1),
  )
  const lit = TSL.Fn(() => beamsAt(spot(), local(cameraPosition)).mul(beam))

  function release() {
    if (!held) return
    held.material.opacityNode = held.opacity
    held.material.colorNode = held.color
    held.material.needsUpdate = true
    held = null
  }
  return {
    fit: (windshield: Windshield) => pane.value.set(...cabinPane(windshield)),
    /** `pose` is in the scene, where the car is. */
    update(pose: THREE.Object3D) {
      toCar.value.copy(pose.matrixWorld).invert()
      // It comes with the weather, and again with another sky.
      const rain = scene.children.find(({ name }) => name === 'rain') as THREE.Mesh | undefined
      const material = rain?.material as MeshBasicNodeMaterial | undefined
      if (material === held?.material) return
      release()
      if (!material?.opacityNode || !material.colorNode) return
      held = { material, opacity: material.opacityNode, color: material.colorNode }
      // Keep the cabin dry and boost xenon scatter strictly inside existing rain/splash masks.
      const mask = held.opacity.toVar()
      const shine = lit().toVar() as N
      const beams = XENON.mul(shine.mul(1.1))
      const drops = varyingProperty('vec4', 'v_rain').rgb as N
      const opacity = mask
        .mul(float(1).add(shine.mul(1.8)))
        .min(1)
        .mul(dry())
      material.opacityNode = opacity
      material.colorNode = drops.add(beams.mul(mask)).div(opacity.max(0.06))
      material.needsUpdate = true
    },
    dispose: release,
  }
}

export type DrivingEffectsFrame = {
  state: DrivingState
  /** The car's frame this frame. */
  pose: THREE.Object3D
  /** -1 (full braking) to 1. */
  load: number
  dt: number
}

/** The rain, the wiper and the lights of the driven car. `glass` starts out in the cockpit's frame. */
export function createDrivingEffects(scene: THREE.Object3D) {
  const [rain, wiper] = [createWindshieldRainRig(), createWiperBlade()]
  const [headlights, tail, air] = [borrowHeadlights(scene), createTailLights(), createStormAir()]
  const around = createCarInRain(scene, air.uniforms.beam)
  const windows = createWindowRain(rain)
  const switches = { lights: createAutoSwitch(), wipers: createAutoSwitch() }
  const glass = new THREE.Group()
  glass.name = 'driving-windshield'
  glass.add(rain.mesh, wiper.root, windows.mesh, windows.doorPivot)
  const root = new THREE.Group()
  root.name = 'driving-effects'
  scene.add(root.add(tail.root, air.mesh))
  let stood = false
  let cockpit: THREE.Object3D | null = null

  function follow(pose: THREE.Object3D) {
    for (const part of [root, headlights.root]) {
      part.position.copy(pose.position)
      part.quaternion.copy(pose.quaternion)
      part.updateMatrixWorld(true)
    }
  }

  function update({ state, pose, load, dt }: DrivingEffectsFrame) {
    const sky = useViewer.getState()
    const headlightsOn = switches.lights.read(wantsHeadlights(sky))
    // Under a roof no more of it comes, and what is on the glass runs off.
    const weather = isUnderRainRoof(pose.position) ? 'clear' : sky.weather
    const wiperEnabled = switches.wipers.read(wantsWipers({ weather }))
    follow(pose)
    glass.visible = state.cameraView === 'cockpit'
    // To the right when it turns left, like whatever is loose in the car.
    const lateralG = (state.speed * state.yawRate) / 9.81
    const { uWiperSweep, uWiperActive, uRainIntensity } = rain.uniforms
    // The car has stood in this weather before anyone got in.
    if (!stood) uRainIntensity.value = windshieldRainLevel(weather)
    stood = true
    rain.update({ dt, weather, speedMs: state.speed, lateralG, wiperEnabled })
    rain.mesh.visible = uRainIntensity.value > 0.005
    windows.update(dt, glass.visible)
    wiper.sweep(uWiperSweep.value)
    wiper.root.visible = wiperEnabled || uWiperActive.value > 0 || uRainIntensity.value > 0
    headlights.update(headlightsOn, dt)
    tail.update(headlightsOn, load < -0.12, dt)
    air.update(pose, state.speed, uRainIntensity.value, headlightsOn, dt)
    around.update(root)
    return { headlightsOn, wiperEnabled }
  }

  return {
    root,
    glass,
    update,
    toggle: (which: keyof typeof switches) => switches[which].toggle(),
    openDoor: windows.openDoor,
    /** Moves the water and the wiper to the windshield that the car itself has. */
    glaze(windshield: Windshield) {
      rain.fit(windshield)
      windows.fit(windshield.canopy)
      wiper.fit(windshield)
      around.fit(windshield)
      // The cockpit hides as the driver steps out of it, and the glass of the car itself does not.
      if (glass.parent !== root) cockpit = glass.parent
      ;(windshield.canopy ? root : cockpit)?.add(glass)
    },
    /** `pose` is the car's frame, as in `update`. */
    fitTo(car: THREE.Object3D, pose: THREE.Object3D) {
      follow(pose)
      tail.fitTo(car)
    },
    dispose() {
      headlights.release()
      for (const part of [windows, rain, wiper, tail, air, around]) part.dispose()
      for (const group of [glass, root]) group.removeFromParent()
    },
  }
}
