import { Color, Data3DTexture, type PerspectiveCamera, Vector3 } from 'three'
import { Fn, int, normalWorld, positionWorld, texture3D, uniform, vec4 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { ENV_INTENSITY } from '../photometry'
import { creaseHue, roomBounceHues } from '../room-bounce'
import { roomBounceNode } from '../room-context'
import { daylightRooms, type RoomLamp } from '../rooms'
import { daylightUniforms } from '../runtime'
import { creaseBounce } from '../ultra-ao-history'
import { shadeLamps } from '../ultra-lamp-shade'
import { makeInjectKernel, makePrefilterKernel } from '../ultra-sdf-kernels'
import {
  CELL_FAR,
  CELL_NEAR,
  GRID_FAR,
  GRID_NEAR,
  MAX_PORTALS,
  packLamps,
  packPortals,
} from '../ultra-sdf-scene'
import { traceWgsl } from '../ultra-sdf-trace'
import { COUNTER, type lightBathroom, props, roomLight, VESSEL } from './bathroom'
import { cpuNode, cpuSurface } from './node-cpu'
import { matrix, openness, plane, type Shape, screen, trace } from './screen-scene'
import { type Solid, sdfField, trilinear } from './sdf-field'
import { type CpuTexture, compileWgsl } from './wgsl-cpu'

type Vec = readonly number[]
type Rgb = [number, number, number]
type Light = ReturnType<typeof lightBathroom>
type Finish = { albedo: Vec; rough: number }

export const lum = (c: Vec) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!
/** A colour at luminance 1. */
export const hue = (c: Vec) => c.map((v) => v / lum(c)) as Rgb
const rgb = (f: (c: number) => number) => [0, 1, 2].map(f) as Rgb

/** Means of the maps of the bench, in linear light. */
export const FINISHES = {
  emerald: { albedo: [0.0653, 0.1338, 0.0697], rough: 0.07 },
  terracotta: { albedo: [0.5329, 0.1767, 0.105], rough: 0.075 },
  darkCement: { albedo: [0.1462, 0.1388, 0.1279], rough: 0.65 },
  cement: { albedo: [0.3124, 0.2761, 0.2371], rough: 0.65 },
  plaster: { albedo: [0.8565, 0.793, 0.6926], rough: 0.88 },
  marble: { albedo: [0.7752, 0.7682, 0.7291], rough: 0.19 },
  oak: { albedo: [0.5566, 0.3857, 0.2595], rough: 0.67 },
  enamel: { albedo: [0.82, 0.82, 0.8], rough: 0.3 },
  white: { albedo: [0.7, 0.7, 0.7], rough: 0.8 },
} satisfies Record<string, Finish>

/** A sconce at either end of the mirror and a pendant, as `feedLamps` passes them on. */
export const LAMPS: RoomLamp[] = [
  { at: [0.1, 1.91, 2.431], candela: 2.8 },
  { at: [0.1, 1.91, 1.315], candela: 2.8 },
  { at: [1.595, 2.44, 1.85], candela: 5.6 },
].map(({ at, candela }, i) => ({
  itemId: `lamp-${i}`,
  position: new Vector3(...(at as Rgb)),
  color: new Color('#fae3c3'),
  intensity: 4 + 3 * Math.log2(1 + candela),
  candela,
  range: 5.2,
  on: true,
}))

/** `CONTACT_SKY_BOUNCE`. */
const SKY_BOUNCE = [0, 0.014, 0.084]
const [W, D, H] = [3.17, 3.48, 2.75]
const WAINSCOT = 1.28
const VANITY = { min: [0, 0.4, 1.218], max: [0.507, 0.846, 2.528] }

const face = (name: string, axis: number, side: number, { min, max }: Solid) => {
  const n = [0, 0, 0]
  n[axis] = side
  const at = side * (side > 0 ? max : min)[axis]!
  return plane(name, n, at, (p) =>
    p.every((v, i) => i === axis || (v >= min[i]! - 1e-9 && v <= max[i]! + 1e-9)),
  )
}

/** The bathroom of `bathroom.ts` with the underside of its vanity, in the finishes of a shot. */
export function colouredRoom(tile: Finish, floor: Finish, bare?: Finish) {
  const paint = (finish: Finish) => bare ?? finish
  const { plaster, marble, oak, enamel } = FINISHES
  const boxFaces = [
    [0, 1],
    [1, -1],
    [2, 1],
    [2, -1],
  ].map(([axis, side]) => face('vanity', axis!, side!, VANITY))
  const window = (p: Vec) => p[0]! > 0.675 && p[0]! < 2.485 && p[1]! > 1.032 && p[1]! < 2.445
  const shapes: Shape[] = [
    ...props.filter(({ name }) => name !== 'basin'),
    VESSEL,
    plane('floor', [0, 1, 0], 0),
    plane('ceiling', [0, -1, 0], -H),
    ...boxFaces,
    plane('counter', [0, 1, 0], COUNTER, ([x, , z]) => x! < 0.507 && z! > 1.206 && z! < 2.54),
    plane('left', [1, 0, 0], 0),
    plane('right', [-1, 0, 0], -W),
    plane('back', [0, 0, -1], -D),
    plane('window', [0, 0, 1], 0, (p) => !window(p)),
    plane('pane', [0, 0, 1], 0, window),
  ]
  const finish = (name: string, p: Vec): Finish => {
    if (name === 'floor') return paint(floor)
    if (name === 'ceiling') return paint(plaster)
    if (name === 'vanity') return paint(oak)
    if (name === 'counter') return paint(marble)
    if (name === 'left' || name === 'window') return paint(tile)
    if (name === 'right' || name === 'back') return paint(p[1]! < WAINSCOT ? tile : plaster)
    if (name === 'pane') return { albedo: [0, 0, 0], rough: 0 }
    return paint(enamel)
  }
  // `surfaceColor` gives a box the mean of its faces, times 0.8.
  const share = WAINSCOT / H
  const half = rgb((c) => tile.albedo[c]! * share + plaster.albedo[c]! * (1 - share))
  const solid = (min: Vec, max: Vec, { albedo }: Finish, structural = true): Solid => ({
    min,
    max,
    structural,
    colour: albedo.map((v) => v * 0.8),
  })
  const mixed = paint({ albedo: half, rough: 0 })
  const T = 0.16
  const solids = [
    solid([-T, -0.12, -T], [W + T, 0, D + T], paint(floor)),
    solid([-T, H, -T], [W + T, H + 0.05, D + T], paint(plaster)),
    solid([-T, 0, 0], [0, H, D], paint(tile)),
    solid([W, 0, 0], [W + T, H, D], mixed),
    solid([-T, 0, D], [W + T, H, D + T], mixed),
    solid([-T, 0, -T], [0.675, H, 0], paint(tile)),
    solid([2.485, 0, -T], [W + T, H, 0], paint(tile)),
    solid([0.675, 0, -T], [2.485, 1.032, 0], paint(tile)),
    solid([0.675, 2.445, -T], [2.485, H, 0], paint(tile)),
    solid([0, 0.4, 1.206], [0.507, COUNTER, 2.54], paint(oak), false),
    solid([0.074, COUNTER, 1.611], [0.446, 1.018, 2.135], paint(enamel), false),
    solid([0.735, 0, 0.11], [2.425, 0.59, 0.95], paint(enamel), false),
  ]
  return { shapes, solids, finish }
}
export type Room = ReturnType<typeof colouredRoom>

/** Gives the room light the finishes of `room`, as the trace does. The caller empties it again. */
export function finishRoom({ solids }: Room) {
  const boxes = solids.map(({ min, max, colour }) => ({
    center: new Vector3(...min.map((v, i) => (v + max[i]!) / 2)),
    extent: new Vector3(...min.map((v, i) => (max[i]! - v) / 2)),
    cos: 1,
    sin: 0,
    color: new Color(...(colour as Rgb)),
  }))
  const hues = roomBounceHues(daylightRooms, boxes)
  daylightRooms.setBounceHues(hues)
  return hues.get('bath')!.toArray()
}

function random(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

function cosine(n: Vec, u: number, v: number): Vec {
  const normal = new Vector3(...(n as Rgb))
  const up = Math.abs(n[1]!) > 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)
  const tangent = up.cross(normal).normalize()
  const other = normal.clone().cross(tangent)
  const [r, a] = [Math.sqrt(u), 2 * Math.PI * v]
  return normal
    .multiplyScalar(Math.sqrt(1 - u))
    .addScaledVector(tangent, r * Math.cos(a))
    .addScaledVector(other, r * Math.sin(a))
    .toArray()
}

/** What lights the room: the radiance of its window, the sun behind that, and its lamps. */
export function sources(light: Light) {
  const pane = new Color(0, 0, 0)
  daylightRooms.readPortalRadiance(0, pane)
  const night = light.balance.nightGlow > 0
  return {
    pane: night ? [0, 0, 0] : pane.toArray(),
    // The glass takes a fifth of it, as `updateSky` has it.
    sun: light.sun.key.clone().multiplyScalar(0.8).toArray(),
    toSun: light.sun.direction.toArray(),
    lamps: night
      ? LAMPS.map(({ position, color, intensity }) => ({
          at: position.toArray(),
          power: color.clone().multiplyScalar(intensity).toArray(),
        }))
      : [],
  }
}

/**
 * Irradiance at a point by path tracing, up to eight bounces: what the Ultra approximations should
 * come close to in hue. `direct` is the part that comes straight from the window and the lamps.
 */
export function pathTraced(
  { shapes, finish }: Room,
  { pane, sun, toSun, lamps }: ReturnType<typeof sources>,
  p: Vec,
  n: Vec,
  paths = 1500,
) {
  const next = random(7)
  const solid = shapes.filter(({ name }) => name !== 'pane')
  const from = (q: Vec, m: Vec) => q.map((v, i) => v + m[i]! * 1e-4)
  const straight = (q: Vec, m: Vec): Rgb => {
    const light: Rgb = [0, 0, 0]
    const add = (to: Vec, value: (d2: number, dir: Vec) => Vec) => {
      const way = to.map((v, i) => v - q[i]!)
      const d2 = way.reduce((s, v) => s + v * v, 0)
      const dir = way.map((v) => v / Math.sqrt(d2))
      const facing = dir.reduce((s, v, i) => s + v * m[i]!, 0)
      if (facing <= 0) return
      const hit = trace(solid, from(q, m), dir)
      if (hit && hit.t < Math.sqrt(d2) - 0.01) return
      for (const [c, v] of value(d2, dir).entries()) light[c]! += v * facing
    }
    if (lum(pane) > 0) {
      const at = [0.675 + 1.81 * next(), 1.032 + 1.413 * next(), 0]
      add(at, (d2, dir) => pane.map((v) => (v * 1.81 * 1.413 * Math.max(0, -dir[2]!)) / d2))
    }
    const high = toSun.reduce((s, v, i) => s + v * m[i]!, 0)
    if (high > 0 && lum(sun) > 0 && trace(shapes, from(q, m), toSun)?.name === 'pane')
      for (const [c, v] of sun.entries()) light[c]! += v * high
    for (const { at, power } of lamps) add(at, (d2) => power.map((v) => v / d2))
    return light
  }
  const direct: Rgb = [0, 0, 0]
  const total: Rgb = [0, 0, 0]
  for (let i = 0; i < paths; i++) {
    let [q, m]: [Vec, Vec] = [p, n]
    let through: Vec = [1, 1, 1]
    for (let bounce = 0; bounce < 8; bounce++) {
      for (const [c, v] of straight(q, m).entries()) {
        total[c]! += (v * through[c]!) / paths
        if (!bounce) direct[c]! += v / paths
      }
      const dir = cosine(m, next(), next())
      const hit = trace(shapes, from(q, m), dir)
      if (!hit || hit.name === 'pane') break
      q = q.map((v, k) => v + dir[k]! * hit.t)
      const { albedo } = finish(hit.name, q)
      through = through.map((v, c) => v * albedo[c]!)
      m = hit.n
    }
  }
  return { total, direct }
}

/** Contact shading as `CaptureLights` has it, on the light a surface scatters. */
const CREASE = cpuNode(
  { term: 'vec3', visibility: 'float', albedo: 'vec3', bounce: 'vec3', sky: 'vec3' },
  ({ term, visibility, albedo, bounce, sky }) => {
    const seen = term.mul(visibility)
    const day = daylightUniforms.ultraNightGlow.oneMinus()
    return seen
      .mul(creaseBounce(visibility, albedo))
      .add(creaseHue(seen, albedo, visibility, bounce).mul(day))
      .add(term.mul(sky).mul(visibility.oneMinus()).mul(day))
  },
)

/** The light the beauty pass gives a matte surface, before the trace. */
export function beautyPass(room: Room, light: Light) {
  const lit = roomLight(true)
  const bounce = vec4(roomBounceNode(daylightRooms.probeHeader(int(0))), 1)
  const bounced = cpuSurface(bounce as Node<'vec4'>)([1.6, 1, 1.5], [0, 1, 0]).slice(0, 3)
  const skyBounce = SKY_BOUNCE.map((v) => v * daylightRooms.indoorEnv.value)
  const ambient = new Map<string, Rgb>()
  const sky = (n: Vec) => {
    const key = n.map((v) => v.toFixed(1)).join()
    if (!ambient.has(key)) {
      const sum = new Color(0, 0, 0)
      for (let i = 0; i < 64; i++)
        sum.add(
          light.sky.radianceCpu(new Vector3(...(cosine(n, (i + 0.5) / 64, i * 0.618) as Rgb))),
        )
      const gain = (Math.PI / 64) * ENV_INTENSITY * daylightUniforms.ultraSkyScale.value
      ambient.set(key, sum.multiplyScalar(gain * daylightRooms.indoorEnv.value).toArray() as Rgb)
    }
    return ambient.get(key)!
  }
  return (p: Vec, n: Vec, albedo: Vec): Rgb => {
    const [near, wide] = [0.24, 1.15].map((r) => openness(room.shapes, p, n, r, 48))
    const visibility = 1 - 0.68 * (1 - near! * (1 - 0.48 * (1 - wide!)))
    const [e, s] = [lit(p, n), sky(n)]
    const term = rgb((c) => ((e[c]! + s[c]!) * albedo[c]!) / Math.PI)
    const given = { term, visibility, albedo: [...albedo], bounce: bounced, sky: skyBounce }
    return CREASE(given) as Rgb
  }
}

/** The diffuse part of the trace. The screen-space reflections stay out of it. */
function diffuseTrace(source: string) {
  const { ultraTrace } = compileWgsl(
    `${source.slice(0, source.indexOf('fn viewPoint('))}
fn viewPoint(uv:vec2f, z:f32, inverse:mat4x4f) -> vec3f {
  let p = inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), z, 1.0);
  return p.xyz / p.w;
}`,
    { hizContactReflection: () => [0, 0, 0, 0] } as unknown as Record<string, CpuTexture>,
  )
  const names = parameters(source)
  return (values: Record<string, unknown>) =>
    ultraTrace!(...names.map((name) => values[name] ?? 0)) as number[]
}

/** The texel of `createLampShade` for a point of the room. */
function shadeOfLamps(near: CpuTexture, centre: Vec) {
  const cache = new Data3DTexture(new Uint8Array(4), 1, 1, 1)
  const volume = { centre0: uniform(new Vector3(...(centre as Rgb))), cache0: texture3D(cache) }
  const node = Fn(() =>
    shadeLamps(
      positionWorld,
      normalWorld.toVar(),
      volume as never,
      daylightUniforms.ultraNightGlow,
    ),
  )()
  const run = cpuSurface(node as Node<'vec4'>, undefined, new Map([[cache, near]]))
  return (p: Vec, n: Vec) => run([...p], [...n])
}
const codeOf = (kernel: unknown) => (kernel as { code: string }).code
const parameters = (code: string) =>
  [...code.slice(code.indexOf('('), code.indexOf(') ->')).matchAll(/(\w+):/g)].map(([, n]) => n!)
const flat = (value: Vec) => ({ size: [1, 1], load: () => [...value] })

type Bench = {
  room: Room
  light: Light
  camera: PerspectiveCamera
  source?: string
}

/**
 * The Ultra diffuse chain on the CPU for a matte pixel: the light of the room, its AO, the light
 * caches as the compute kernels fill them from the frame, and the whole trace on top.
 */
export function ultraChain({ room, light, camera, source = traceWgsl(false) }: Bench) {
  const trace = diffuseTrace(source)
  const view = screen(room.shapes, camera, [1600, 900])
  const drawn = beautyPass(room, light)
  const shaded = new Map<string, Rgb>()
  const at = (x: number, y: number) => {
    const found = view.at(x, y)
    if (!found || found.name === 'pane') return null
    const finish = room.finish(found.name, found.p)
    const key = `${x},${y}`
    if (!shaded.has(key)) shaded.set(key, drawn(found.p, found.n, finish.albedo))
    return { ...found, finish, beauty: shaded.get(key)! }
  }
  const viewNormal = (n: Vec) =>
    new Vector3(...(n as Rgb)).transformDirection(camera.matrixWorldInverse).toArray()
  const frame = {
    depth: view.depth,
    beauty: view.image((x, y) => [...(at(x, y)?.beauty ?? [0, 0, 0]), at(x, y) ? 1 : 0]),
    normal: view.image((x, y) => {
      const found = at(x, y)
      return [...(found ? viewNormal(found.n) : [0, 0, 1]).map((v) => v * 0.5 + 0.5), 1]
    }),
    reflection: view.image((x, y) => [0, 0, 0, at(x, y)?.finish.rough ?? 256]),
  }
  const forward = camera.getWorldDirection(new Vector3())
  const snap = (cell: number, bias: number) =>
    camera.position.toArray().map((v, i) => {
      const b = forward.getComponent(i) * bias
      return Math.round((v + (i === 1 ? Math.max(-1, Math.min(1, b)) : b)) / cell) * cell
    })
  const centre0 = snap(CELL_NEAR, 2)
  const centre1 = snap(CELL_FAR, 10)
  const table = new Float32Array(MAX_PORTALS * 12)
  const windows = packPortals(daylightRooms, new Vector3(...centre1), table)
  const lampGain = daylightRooms.lampGain.value * daylightRooms.lampView.value
  const key = light.sun.key.toArray()
  const lampsAbout = (centre: Vec) => {
    const data = new Float32Array(24 * 12)
    const count = packLamps(daylightRooms, new Vector3(...(centre as Rgb)), data)
    return {
      count,
      load: ([x, y]: number[]) => [...data.subarray((y! * 3 + x!) * 4, (y! * 3 + x!) * 4 + 4)],
    }
  }
  function cascade(
    cell: number,
    grid: readonly [number, number, number],
    centre: Vec,
    far: boolean,
  ) {
    const fields = sdfField(room.solids, centre)
    const field = far ? fields.far : fields.near
    const code = codeOf(makeInjectKernel(cell, grid, false, true))
    const { inject } = compileWgsl(code)
    const lamps = lampsAbout(centre)
    const values: Record<string, unknown> = {
      ...frame,
      field,
      lamps,
      count: lamps.count,
      gain: lampGain,
      sun: light.sun.direction.toArray(),
      key,
      centre,
      view: matrix(camera.matrixWorldInverse),
      projection: matrix(camera.projectionMatrix),
      inverse: matrix(camera.projectionMatrixInverse),
      world: matrix(camera.matrixWorld),
      detail: flat([0, 0.04, 0, 0]),
      keyRG: flat([0, 0, 0, 0]),
    }
    const order = parameters(code)
    const radiance = trilinear(grid, (id) =>
      inject!(...order.map((name) => (name === 'id' ? id : (values[name] ?? null)))),
    )
    return { field, radiance }
  }
  const near = cascade(CELL_NEAR, GRID_NEAR, centre0, false)
  const far = cascade(CELL_FAR, GRID_FAR, centre1, true)
  // The runner knows no block without a condition.
  const filter = codeOf(makePrefilterKernel(CELL_FAR, GRID_FAR)).replace(
    /\n {2}\{\n/,
    '\n  if(true) {\n',
  )
  const { prefilter } = compileWgsl(filter)
  const wide = trilinear(GRID_FAR.map((v) => v / 2) as Rgb, (id) =>
    prefilter!(id, far.radiance, null, far.field),
  )
  const empty = { sample: () => [0, 0, 0, 0] }
  const shadeAt = shadeOfLamps(near.radiance, centre0)
  const lit = daylightUniforms.ultraNightGlow.value > 0
  /** The light of a pixel after the trace, averaged over the turns its cones take. */
  function pixel(x: number, y: number) {
    const turns = [0, 0.25, 0.5, 0.75].map((jitter) => traced(x, y, jitter))
    return { ...turns[0]!, light: rgb((c) => turns.reduce((s, { light }) => s + light[c]! / 4, 0)) }
  }
  function traced(x: number, y: number, jitter: number) {
    const found = at(x, y)!
    const shade = lit ? shadeAt(found.p, found.n) : [0, 0, 0, 1]
    const values: Record<string, unknown> = {
      uv: [(x + 0.5) / 1600, (y + 0.5) / 900],
      ready: 1,
      ...frame,
      // A rough pixel keeps to the diffuse part of the trace.
      reflection: { size: [1600, 900], load: () => [0, 0, 0, 1] },
      surface: flat([0, 0.04, 0, 0]),
      projection: matrix(camera.projectionMatrix),
      inverse: matrix(camera.projectionMatrixInverse),
      world: matrix(camera.matrixWorld),
      centre0,
      centre1,
      cache0: near.radiance,
      cache1: far.radiance,
      wide1: wide,
      air1: empty,
      sun: light.sun.direction.toArray(),
      key,
      ao: 1,
      keyRG: flat([0, 0, 0, 0]),
      portals: {
        load: ([x, y]: number[]) => [...table.subarray(y! * 12 + x! * 4, y! * 12 + x! * 4 + 4)],
      },
      portalCount: windows,
      skyRefl: [0, 0, 0],
      windowGlaze: 1,
      indoors: 1,
      frameJitter: jitter,
      shade: flat(shade),
      opened: daylightUniforms.ultraRoomFill.value.w / 2,
      night: daylightUniforms.ultraNightGlow.value,
    }
    const delta = trace(values)
    return { ...found, light: rgb((c) => found.beauty[c]! * shade[3]! + delta[c]!), shade, delta }
  }
  return { pixel, view, near, far, centre0, centre1, at }
}
