import { afterEach, expect, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  Group,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  type SpotLight,
  Vector3,
} from 'three'
import { select, vec3, vec4 } from 'three/tsl'
import type { MeshBasicNodeMaterial } from 'three/webgpu'
import { cpuNode } from '../../../lib/daylight/__tests__/node-cpu'
import { shaders } from '../../../lib/daylight/__tests__/rain-shaders'
import { drawRainShelter } from '../../../lib/daylight/rain-shelter'
import { OVERLAY_LAYER } from '../../../lib/layers'
import useViewer from '../../../store/use-viewer'
import { createRainMesh } from '../rain-particles'
import { cabinPane, inCabin } from './car-cabin'
import { doorOpenAt } from './car-door'
import { createHeadlights } from './car-headlights'
import { ROADSTER } from './car-interior'
import {
  beamsAt,
  createAutoSwitch,
  createCarInRain,
  createDrivingEffects,
  createStormAir,
  createTailLights,
  createWiperBlade,
  wantsHeadlights,
  wantsWipers,
} from './driving-effects'
import { createDrivingState } from './driving-physics'
import { WINDSHIELD, WIPER_REACH, wiperPoint } from './windshield-rain'

const sky = useViewer.getState()
afterEach(() => useViewer.setState(sky, true))

test('the sensors: wipers for rain and storm, headlights from dusk to dawn', () => {
  const at = (timeOfDay: string) => ({ ...sky, skyLive: false, timeOfDayMinutes: null, timeOfDay })
  const lit = ['dawn', 'midday', 'golden', 'blue', 'night'].filter((time) =>
    wantsHeadlights(at(time) as never, 0),
  )
  expect(lit).toEqual(['dawn', 'blue', 'night'])
  const wiped = ['clear', 'fair', 'cloudy', 'overcast', 'rain', 'storm'].filter((weather) =>
    wantsWipers({ ...sky, weather } as never),
  )
  expect(wiped).toEqual(['rain', 'storm'])
})

test('a sky set to an exact time asks the sun, not the preset it had before', () => {
  const noon = { ...sky, timeOfDay: 'night', timeOfDayMinutes: 720 } as never
  expect(wantsHeadlights(noon, 0)).toBe(false)
  expect(wantsHeadlights({ ...sky, timeOfDay: 'midday', timeOfDayMinutes: 1320 } as never, 1)).toBe(
    true,
  )
})

test('a press overrules the sensor until it next changes its mind', () => {
  const lights = createAutoSwitch()
  expect(lights.read(false)).toBe(false)
  lights.toggle()
  expect([lights.read(false), lights.read(false)]).toEqual([true, true])
  expect(lights.read(true)).toBe(true)
  lights.toggle()
  expect(lights.read(true)).toBe(false)
  expect(lights.read(false)).toBe(false)
})

test('the blade is on the glass exactly where the shader wipes, all along the stroke', () => {
  const blade = createWiperBlade()
  const [rubber] = blade.root.children as Mesh[]
  const at = rubber!.geometry.getAttribute('position')
  const point = new Vector3()
  for (const sweep of [0, 0.13, 0.25, 0.4, 0.5, 0.77]) {
    blade.sweep(sweep)
    for (const reach of [WIPER_REACH[0], 0.4, WIPER_REACH[1]]) {
      const target = new Vector3(...wiperPoint(sweep, reach))
      let nearest = Number.POSITIVE_INFINITY
      for (let i = 0; i < at.count; i++) {
        nearest = Math.min(nearest, point.fromBufferAttribute(at, i).distanceTo(target))
      }
      expect(nearest).toBeLessThan(0.012)
    }
  }
  blade.dispose()
})

test('the blade never bends or leaves the glass, and pushes water only while it moves', () => {
  const blade = createWiperBlade()
  const [rubber, , ridge] = blade.root.children as Mesh[]
  const at = rubber!.geometry.getAttribute('position')
  const point = new Vector3()
  for (let sweep = 0; sweep < 1; sweep += 0.02) {
    blade.sweep(sweep)
    expect(ridge!.visible).toBe(sweep > 0)
    for (let i = 0; i < at.count; i++) {
      expect(Math.abs(point.fromBufferAttribute(at, i).x)).toBeLessThan(WINDSHIELD.cowl.halfWidth)
    }
    const line = Array.from({ length: 33 }, (_, i) => {
      return new Vector3(...wiperPoint(sweep, MathUtils.lerp(...WIPER_REACH, i / 32)))
    })
    const pieces = line.slice(1).map((end, i) => end.clone().sub(line[i]!))
    for (const [i, piece] of pieces.slice(1).entries()) {
      expect(piece.angleTo(pieces[i]!)).toBeLessThan(MathUtils.degToRad(3))
    }
  }
  blade.dispose()
})

test('the storm around the car falls only in the rain, over the picture of the scene', () => {
  const air = createStormAir()
  const scene = new Group().add(air.mesh)
  const pose = new Group()
  pose.rotation.y = Math.PI / 2
  air.update(pose, 10, 0.05, true, 1 / 60)
  expect(air.mesh.visible).toBe(false)
  for (let i = 0; i < 60; i++) air.update(pose, 10, 1, true, 1 / 60)
  expect(air.mesh.visible).toBe(true)
  expect(air.mesh.layers.isEnabled(OVERLAY_LAYER)).toBe(true)
  expect(air.mesh.layers.isEnabled(0)).toBe(false)
  expect(air.uniforms.beam.value).toBeCloseTo(1, 3)
  expect(air.uniforms.velocity.value.x).toBeCloseTo(-10, 5)
  air.update(pose, 10, 1, true, Number.NaN)
  expect(air.uniforms.time.value).toBeCloseTo(61 / 60, 1)
  for (let i = 0; i < 60; i++) air.update(pose, 0, 1, false, 1 / 60)
  expect(air.uniforms.beam.value).toBeCloseTo(0, 3)
  air.dispose()
  expect(scene.children).toHaveLength(0)
})

test('the cabin ends at its glass: the dashboard is in it, the bonnet and the mirrors are not', () => {
  const pane = vec4(...cabinPane(ROADSTER.windshield))
  const cabin = cpuNode({ at: 'vec3' }, ({ at }) => vec3(select(inCabin(at, pane), 1, 0)) as never)
  const inside = (...at: number[]) => cabin({ at })[0]
  const { mirrors, speed, power, windshield } = ROADSTER
  const eye = [-0.4, 0.98, 0.105]
  for (const at of [eye, speed.at, power.at, [0, 0.75, -0.47], [0.3, 0.8, -0.8], [0.6, 0.6, 0]])
    expect(inside(...at)).toBe(1)
  const wings = mirrors.filter(({ name }) => name !== 'rearview').map(({ at }) => at)
  const { y, z } = windshield.cowl
  // The wings, the bonnet, a splash that leaps off it, the roof, the road.
  for (const at of [...wings, [0, y, z - 0.1], [0, y + 0.2, z + 0.1], [0, 1.3, 0.2], [-1.4, 0, 0]])
    expect(inside(...at)).toBe(0)
})

test('the headlights light the drops ahead of the car, not those beside or behind it', () => {
  const beams = cpuNode({ at: 'vec3' }, ({ at }) => vec3(beamsAt(at)) as never)
  const lit = (...at: number[]) => beams({ at })[0]!
  expect(lit(0, 0.6, -6)).toBeGreaterThan(0.6)
  expect(lit(0, 0.1, -6)).toBeGreaterThan(lit(0, 0.1, -20))
  for (const at of [
    [6, 0.6, -4],
    [0, 5, -5],
    [0, 0.6, 5],
  ])
    expect(lit(...at)).toBe(0)
  // A drop throws most of the light on ahead: it glares at whoever looks into the lamps.
  const seen = cpuNode({ at: 'vec3', eye: 'vec3' }, (p) => vec3(beamsAt(p.at, p.eye)) as never)
  const at = [0, 0.6, -6]
  expect(seen({ at, eye: [-0.4, 0.98, 0.1] })[0]).toBeCloseTo(lit(...at), 3)
  expect(seen({ at, eye: [0, 0.6, -14] })[0]).toBeGreaterThan(lit(...at) * 2.5)
})

test('the rain of the scene stays out of the cabin, and is itself again after the drive', () => {
  const backend = { isWebGPUBackend: true, device: { limits: {} } }
  const scene = new Group()
  const cabin = createCarInRain(scene)
  cabin.update(new Group())
  const falls = () => createRainMesh({ fogRadiance: () => vec3(0.4) } as never, { backend })
  const [first, second] = [falls(), falls()]
  const materials = [first, second].map((mesh) => mesh.material as MeshBasicNodeMaterial)
  const own = materials.map((material) => material.opacityNode)
  const colors = materials.map((material) => material.colorNode)
  scene.add(first)
  cabin.update(new Group())
  const wrapped = materials[0]!.opacityNode
  expect(wrapped).not.toBe(own[0]!)
  expect(materials[0]!.colorNode).not.toBe(colors[0])
  cabin.update(new Group())
  expect(materials[0]!.opacityNode).toBe(wrapped)
  expect(shaders(first as never).fragmentShader).toContain('v_rainDepth')
  // Another sky brings another rain.
  scene.remove(first)
  scene.add(second)
  cabin.update(new Group())
  expect(materials[0]!.opacityNode).toBe(own[0]!)
  expect(materials[1]!.opacityNode).not.toBe(own[1])
  cabin.dispose()
  for (const [i, material] of materials.entries()) {
    expect(material.opacityNode).toBe(own[i]!)
    expect(material.colorNode).toBe(colors[i]!)
  }
})

test('the headlights are always there for the compiler, and only their intensity changes', () => {
  const { root, lamps, update, dispose } = createHeadlights()
  update(false, 0.1)
  expect(root.children).toHaveLength(4)
  expect(lamps.map((lamp) => lamp.intensity)).toEqual([0, 0])
  for (let i = 0; i < 60; i++) update(true, 1 / 60)
  for (const lamp of lamps as SpotLight[]) {
    expect(lamp.intensity).toBeCloseTo(28, 1)
    expect([lamp.angle, lamp.penumbra, lamp.distance, lamp.decay]).toEqual([0.52, 0.55, 48, 1.6])
    expect(lamp.castShadow).toBe(false)
    expect(lamp.color.getHexString()).toBe('f4f8ff')
    expect(lamp.target.position.z).toBe(-24)
  }
  for (let i = 0; i < 120; i++) update(false, 1 / 60)
  expect(lamps.map((lamp) => lamp.intensity)).toEqual([0, 0])
  expect(root.children).toHaveLength(4)
  dispose()
})

test('the tail lights sit on the tail of the car they are given, and flare under braking', () => {
  const tail = createTailLights()
  const car = new Group()
  const body = new Mesh(new BoxGeometry(1.98, 1, 4.4), new MeshBasicMaterial())
  body.position.y = 0.6
  car.add(body)
  tail.fitTo(car)
  for (const bar of tail.root.children) {
    expect(bar.visible).toBe(true)
    expect(bar.position.z).toBeCloseTo(2.2, 1)
  }
  const { color } = (tail.root.children[0] as Mesh<BoxGeometry, MeshBasicMaterial>).material
  for (let i = 0; i < 60; i++) tail.update(true, false, 1 / 60)
  const cruising = color.r
  for (let i = 0; i < 20; i++) tail.update(true, true, 1 / 60)
  expect(color.r).toBeGreaterThan(cruising * 4)
  tail.dispose()
})

test('the session follows the weather and the hour, and its switches', () => {
  useViewer.setState({ weather: 'rain', timeOfDay: 'night', timeOfDayMinutes: null })
  const scene = new Group()
  const effects = createDrivingEffects(scene)
  const pose = new Group()
  pose.position.set(3, 0, 4)
  const state = createDrivingState({ position: [3, 0, 4], yaw: 0 })
  const step = () => effects.update({ state, pose, load: 0, dt: 1 / 60 })
  expect(step()).toEqual({ headlightsOn: true, wiperEnabled: true })
  expect(effects.root.position.toArray()).toEqual([3, 0, 4])
  expect(scene.getObjectByName('driving-headlights')?.position.toArray()).toEqual([3, 0, 4])
  effects.toggle('lights')
  effects.toggle('wipers')
  expect(step()).toEqual({ headlightsOn: false, wiperEnabled: false })
  useViewer.setState({ weather: 'clear', timeOfDay: 'midday' })
  expect(step()).toEqual({ headlightsOn: false, wiperEnabled: false })
  effects.toggle('lights')
  expect(step().headlightsOn).toBe(true)
  effects.dispose()
  expect(scene.children).toHaveLength(0)
})

test('no more rain comes to a car in its garage, and what is on its glass runs off', () => {
  useViewer.setState({ weather: 'storm', timeOfDay: 'midday', timeOfDayMinutes: null })
  const roof = [new Box3(new Vector3(-6, 3, -6), new Vector3(6, 3.3, 6))]
  drawRainShelter(new Vector3(), false, roof, () => [])
  const effects = createDrivingEffects(new Group())
  const pose = new Group()
  const wet = (z: number, seconds: number) => {
    const state = createDrivingState({ position: [0, 0, z], yaw: 0 })
    pose.position.z = z
    for (let i = 0; i < seconds * 60; i++) effects.update({ state, pose, load: 0, dt: 1 / 60 })
    return effects.glass.getObjectByName('windshield-rain')!.visible
  }
  // Dry from the first frame where it was parked, then out into the storm and back.
  expect(wet(0, 0.1)).toBe(false)
  expect(wet(20, 3)).toBe(true)
  expect(wet(0, 4)).toBe(true)
  expect(wet(0, 1)).toBe(false)
  effects.dispose()
  drawRainShelter(new Vector3(), false, [], () => [])
})

test('the rain stays on the glass of the car until its driver has left, and not in a view of it', () => {
  useViewer.setState({ weather: 'storm', timeOfDay: 'midday', timeOfDayMinutes: null })
  const scene = new Group()
  const [effects, cockpit] = [createDrivingEffects(scene), new Group()]
  scene.add(cockpit.add(effects.glass))
  cockpit.position.set(3, 0, 4)
  const state = createDrivingState({ position: [3, 0, 4], yaw: 0 })
  const step = (shown: boolean, frames = 1) => {
    cockpit.visible = shown
    for (let i = 0; i < frames; i++) effects.update({ state, pose: cockpit, load: 0, dt: 1 / 60 })
    const seen: string[] = []
    scene.traverseVisible(({ name }) => seen.push(name))
    return ['door-window-rain', 'window-rain', 'windshield-rain'].map((name) => seen.includes(name))
  }
  const [all, none] = [
    [true, true, true],
    [false, false, false],
  ]
  let clear = false
  const hinge = {
    at: new Vector3(-0.948, 0.6, -0.804),
    axis: new Vector3(0.17365, 0.98481, 0),
    clearGlass: (on: boolean) => {
      clear = on
    },
  }
  effects.glaze({ ...ROADSTER.windshield, canopy: { ...ROADSTER.windshield.canopy, hinge } })
  // Wet from the first frame: it rained on the parked car as well.
  expect(step(true)).toEqual(all)
  const pivot = scene.getObjectByName('door-window-pivot')!
  for (const phase of ['exiting', 'entering'] as const) {
    state.phase = phase
    for (const [sequence, inside] of [
      [0.1, true],
      [0.45, false],
      [0.65, false],
      [0.95, false],
    ] as const) {
      state.sequence = sequence
      const open = doorOpenAt(state)
      effects.openDoor(open)
      expect(step(inside)).toEqual(all)
      expect(clear).toBe(true)
      expect(2 * Math.acos(Math.min(1, pivot.quaternion.w))).toBeCloseTo(1.0123 * open, 5)
      expect(pivot.getWorldPosition(new Vector3()).toArray()).toEqual([3 - 0.948, 0.6, 4 - 0.804])
    }
  }
  // From afar the glass of the car has all of its own look back.
  state.cameraView = 'chase'
  expect(step(false)).toEqual(none)
  expect(clear).toBe(false)
  state.cameraView = 'cockpit'
  // The pane of a car whose own glass is not known is only there for whoever sits behind it.
  effects.glaze(WINDSHIELD)
  expect(step(true)).toEqual([false, false, true])
  expect(step(false)).toEqual(none)
  effects.glaze(ROADSTER.windshield)
  expect(step(false)).toEqual(all)
  useViewer.setState({ weather: 'clear' })
  expect(step(true, 600)).toEqual(none)
  expect(clear).toBe(false)
  effects.dispose()
  expect(scene.children).toEqual([cockpit])
})
