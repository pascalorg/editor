import { BufferAttribute, DoubleSide, MathUtils, Mesh, PlaneGeometry } from 'three'
import * as TSL from 'three/tsl'
import { MeshPhysicalNodeMaterial, type NodeBuilder, PhysicalLightingModel } from 'three/webgpu'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { cellHash } from '../../../lib/daylight/weather-rain'
import { type Canopy, createWindowFlows, skyBehind, turned, windowWater } from './side-window-rain'

type N = any
// The generic node types do not follow a graph of this size: it is checked as WGSL by its tests.
const { acos, cos, float, floor, fract, max, mix, select, sin, smoothstep } = TSL as N
const { normalViewGeometry, screenUV, tangentGeometry, uniform, uv, vec2, vec3, vec4 } = TSL as N
const hash = cellHash as (cell: N) => N

export type WindshieldWeather = 'clear' | 'fair' | 'cloudy' | 'overcast' | 'rain' | 'storm'

export type WindshieldRainRig = ReturnType<typeof createWindshieldRainRig>

type WindshieldStep = { dt: number; weather: WindshieldWeather; speedMs: number } & Partial<{
  lateralG: number
  wiperEnabled: boolean
}>

/** The laminated pane in metres, in the car's frame: see `createWindshieldRainRig`. */
export const WINDSHIELD = {
  rake: MathUtils.degToRad(28),
  length: 0.79,
  cowl: { y: 0.76, z: -1.12, halfWidth: 0.72 },
  headerHalfWidth: 0.56,
  /** How far the pillars sit behind the middle of the glass, and how far that bulges out. */
  wrap: 0.16,
  crown: 0.022,
}
export type Windshield = Readonly<typeof WINDSHIELD> & {
  /** The header's own corners, where its middle is not simply `wrap` ahead of them. */
  header?: { wrap: number; drop: number }
  /** The rest of the glass of the car. */
  canopy?: Canopy
}
/** Metres across the pane that u spans, halfway up. */
const SPAN = WINDSHIELD.cowl.halfWidth + WINDSHIELD.headerHalfWidth

export const windshieldRainLevel = (weather: WindshieldWeather) =>
  weather === 'storm' ? 1 : weather === 'rain' ? 0.55 : 0

/** Halfway between the two, at 6 m/s, the slipstream holds the drops against gravity. */
const [CALM, GALE] = [2, 10] as const
/** Direction of the water on the glass: -1 runs down, 1 streams up. */
export const windshieldFlow = (speed: number) => 2 * MathUtils.smoothstep(speed, CALM, GALE) - 1
/** Metres a second that the water advances up the glass, on average. */
export const windshieldFlowRate = (speed: number) => {
  const flow = windshieldFlow(speed)
  return flow * (flow < 0 ? 0.05 : 0.06 + 0.012 * speed)
}

/** How far the wind draws the water out along the glass, 0 to 1: from town to open road. */
const gustOf = (u: RainNodes): N => between(6, 24, u.uCarSpeed)

/** Lanes of running drops: their width, and the length of glass that each of their drops has. */
const LANES = [
  { width: 0.074, reach: 0.31, seed: 11 },
  { width: 0.043, reach: 0.2, seed: 47 },
] as const
/** Cells of still beads. From the wheel one is a third as high as it is wide, for the rake. */
const BEADS = [
  { size: 0.031, seed: 3, life: 1 / 16 },
  { size: 0.0175, seed: 29, life: 5 / 64 },
  { size: 0.0088, seed: 71, life: 3 / 32 },
] as const
/** `travel` counts reaches, and wraps where every lane is back at a whole number of its cells. */
const [TRAVEL_WRAP, ROWS, TIME_WRAP] = [512, 64, 1024] as const

const PIVOT = [0, -0.05] as const
const ARC = [MathUtils.degToRad(6), MathUtils.degToRad(174)] as const
const SWING = ARC[1] - ARC[0]
/** Metres from the pivot that the rubber wipes between. */
export const WIPER_REACH = [0.106, 0.767] as const

/** A point of the pane in the car's frame: `side` runs -1 to 1 across, `v` 0 to 1 up the glass. */
function panePoint(side: number, v: number, pane: Windshield): [number, number, number] {
  const { rake, length, cowl, headerHalfWidth, wrap, crown } = pane
  const [rise, run] = [Math.sin(rake), Math.cos(rake)]
  const bulge = 4 * crown * v * (1 - v)
  const { wrap: end, drop } = pane.header ?? { wrap, drop: 0 }
  const back = v * length * run - bulge * rise + MathUtils.lerp(wrap, end, v) * side * side
  const half = MathUtils.lerp(cowl.halfWidth, headerHalfWidth, v)
  const up = v * length * rise + bulge * run - v * drop * side * side
  return [side * half, cowl.y + up, cowl.z + back]
}

/**
 * Where the shader has the blade, `reach` metres from its pivot, in the car's frame. `sweep` is
 * `uWiperSweep`. The blade slides in along itself rather than cross a pillar.
 */
export function wiperPoint(sweep: number, reach: number, pane: Windshield = WINDSHIELD) {
  const turn = ARC[0] + SWING * Math.sin(sweep * Math.PI) ** 2
  // Near its ends the stroke is wider than the pane: the tip stays inside of the pillar.
  const room = (0.97 * SPAN) / 2 / Math.max(1e-6, Math.abs(Math.cos(turn)) * WIPER_REACH[1])
  const out = reach * Math.min(1, room)
  const [x, y] = [PIVOT[0] + out * Math.cos(turn), PIVOT[1] + out * Math.sin(turn)]
  return panePoint((2 * x) / SPAN, y / WINDSHIELD.length, pane)
}

const createUniforms = () => ({
  uTime: uniform(0),
  /** 0 = dry, 0.55 = steady rain, 1 = storm. */
  uRainIntensity: uniform(0),
  /** Forward speed of the car in m/s: past 6 the slipstream carries the drops up the glass. */
  uCarSpeed: uniform(0),
  /** -1 to 1: leans the flow to the driver's right when positive. */
  uLateralG: uniform(0),
  /** Phase of the blade's stroke, out and back: 0 is parked under the cowl, 0.5 the far end. */
  uWiperSweep: uniform(0),
  /** 1 from the first stroke until the glass has beaded up again after the last one. */
  uWiperActive: uniform(0),
  /** The flow summed over time. Time × speed would move every drop whenever the speed changes. */
  travel: uniform(0),
  /** Seconds: a stroke, the rest after it, and the whole cycle before this one. */
  stroke: uniform(1.35),
  rest: uniform(0),
  lastCycle: uniform(1e3),
  /** On the other windows. */
  windows: createWindowFlows(),
})
type RainNodes = ReturnType<typeof createUniforms>
type Lane = (typeof LANES)[number]
type Beads = (typeof BEADS)[number]

const between = (from: number, to: number, x: N): N => smoothstep(from, to, x)
const TALL = 0.38
/** Smallest radius: r² to the fourth overflows far from a speck. Nothing is left of a drop there. */
const SPECK = 3e-4
/**
 * A bead `1 - (r^2 + r^4) / 2` high, domed all over and steepest at its foot. `from` is the way from its middle in
 * radii, and its slope is `steep` × the slope of r². One smaller than a pixel would only shimmer.
 */
function bead(from: N, radius: N, pixel: N) {
  const r2 = from.dot(from).toVar()
  const foot = pixel.div(radius).toVar()
  const edge = smoothstep(0, foot.mul(2).clamp(0.02, 1), r2.oneMinus())
  const drawn = edge.mul(between(0.35, 1.3, foot).oneMinus())
  return {
    inside: drawn.mul(between(SPECK, SPECK * 1.7, radius)).toVar(),
    height: r2.mul(r2).add(r2).mul(0.5).oneMinus().max(0).mul(radius).mul(TALL),
    steep: r2.add(0.5).mul(radius).mul(-TALL),
  }
}

/** Drops that run along lanes, each with its wet track and the beads it leaves there. In metres. */
function runningDrops(at: N, lane: Lane, flow: N, travel: N, wet: N, pixel: N, u: RainNodes) {
  const { width, reach, seed } = lane
  const column = floor(at.x.div(width)).toVar()
  const own = hash(vec2(column, seed)).toVar()
  // Eighths of the pace, for `travel` to wrap. The sine makes them stick and slip.
  const paced = floor(own.x.mul(5)).add(4).div(8).mul(travel).add(own.y).toVar()
  const slip = sin(paced.mul(Math.PI * 2)).mul(0.11)
  const run = at.y.div(reach).sub(paced).sub(slip).toVar()
  const random = hash(vec2(column.add(seed), floor(run).mod(ROWS))).toVar()

  // A lane winds, and `bend` is its slope.
  const slow = at.y.mul(17).add(own.y.mul(40))
  const fast = at.y.mul(44).add(own.z.mul(40))
  const path = sin(slow).mul(0.1).add(sin(fast).mul(0.045))
  const bend = cos(slow).mul(1.7).add(cos(fast).mul(1.98)).mul(width).toVar()
  const dx = at.x.sub(column.add(0.5).add(path).mul(width)).toVar()

  // The drop leads its cell, whichever way it goes, and its track has the rest.
  const strength = flow.abs().toVar()
  const ahead = select(flow.lessThan(0), -1, 1).toVar()
  const lead = flow.mul(0.3).add(random.x.sub(0.5).mul(0.14)).add(0.5).toVar()
  const dy = fract(run).sub(lead).mul(reach).toVar()
  const alive = smoothstep(random.z, random.z.add(0.15), u.uRainIntensity.mul(1.1)).mul(wet)
  const radius = mix(0.085, 0.155, random.y.mul(random.y)).mul(width).mul(alive).max(SPECK).toVar()
  const behind = dy.mul(ahead).negate().max(0).toVar()
  const drawn = mix(1.1, 2.6, strength).add(gustOf(u).mul(3.4))
  const long = radius.mul(select(behind.greaterThan(0), drawn, 1.05)).toVar()
  const tail = behind.div(long).min(2).toVar()
  const narrow = tail.mul(tail).mul(strength).mul(0.7).add(1).toVar()
  const from = vec2(dx.mul(narrow).div(radius), dy.div(long)).toVar()
  const head = bead(from, radius, pixel)
  const headX = from.x.mul(narrow).div(radius).mul(2).toVar()
  const narrowing = tail.mul(strength).mul(ahead).mul(-1.4).div(long)
  const headY = from.y.div(long).add(from.x.mul(dx).div(radius).mul(narrowing)).mul(2)

  // The track is a film that thins out over a swath wiped clean of beads.
  const track = mix(lead.oneMinus(), lead, ahead.mul(0.5).add(0.5)).mul(reach)
  const begun = between(0, 1, behind.div(radius))
  const fade = behind.div(track).oneMinus().clamp().mul(begun).mul(strength).toVar()
  const half = radius.mul(mix(0.4, 0.75, fade)).toVar()
  const across = dx.div(half).toVar()
  const crest = across.mul(across).oneMinus().max(0).toVar()
  const sharp = between(0.3, 1.2, pixel.div(half)).oneMinus().toVar()
  const film = fade.mul(radius).mul(sharp).mul(gustOf(u).mul(0.2).add(0.06)).toVar()
  const filmX = across.mul(crest).mul(film).mul(-4).div(half).toVar()

  // What it breaks into stays where it is on the glass, and shrinks as the drop moves away.
  const pitch = width * 0.26
  const step = at.y.div(pitch).toVar()
  const left = hash(vec2(floor(step), column.add(seed * 3))).toVar()
  const shrunk = mix(0.16, 0.5, left.x).mul(fade.sqrt())
  const size = radius.mul(shrunk).max(SPECK).toVar()
  const offX = dx.sub(left.y.sub(0.5).mul(radius).mul(0.7))
  const offY = fract(step).sub(0.5).sub(left.z.sub(0.5).mul(0.35)).mul(pitch)
  const off = vec2(offX, offY).div(size).toVar()
  const spill = bead(off, size, pixel)

  // All of it follows the lane: what changes across it changes along the glass by its bend.
  const along = (x: N, y: N) => vec2(x, y.sub(x.mul(bend)))
  const spilt = along(off.x, off.y).mul(2).div(size).mul(spill.steep)
  const trail = mix(along(filmX, float(0)), spilt, spill.inside)
  const body = mix(crest.mul(crest).mul(film), spill.height, spill.inside)
  const wetTrack = spill.inside.max(crest.mul(fade).mul(sharp).mul(gustOf(u).mul(0.35).add(0.55)))
  const swath = between(0.9, 1.7, dx.abs().div(radius)).oneMinus().mul(fade)
  return {
    height: mix(body, head.height, head.inside),
    slope: mix(trail, along(headX, headY).mul(head.steep), head.inside),
    cover: mix(wetTrack, 1, head.inside),
    cleared: head.inside.max(swath),
  }
}

/** Beads that nucleate, grow where they are, and are gone when a neighbour takes them in. */
function stillBeads(at: N, layer: Beads, turn: N, wet: N, pixel: N, u: RainNodes) {
  const cell = floor(at.div(layer.size)).toVar()
  const born = hash(cell.add(layer.seed)).z
  const life = u.uTime.mul(layer.life).add(born).toVar()
  const age = fract(life).toVar()
  const random = hash(cell.add(floor(life).mod(16).mul(vec2(7, 3))).add(layer.seed)).toVar()
  const grown = between(0, 0.4, age).mul(between(0.95, 1, age).oneMinus())
  const some = between(0, 0.3, u.uRainIntensity.mul(1.25).add(0.2).sub(random.x))
  // The wind takes water off them, and draws out what it leaves.
  const gust = gustOf(u).toVar()
  const kept = gust.mul(0.25).oneMinus()
  const share = mix(0.1, 0.4, random.y.mul(random.y)).mul(grown).mul(some).mul(wet).mul(kept)
  const metres = share.mul(layer.size).max(SPECK).toVar()
  const radius = metres.div(layer.size).toVar()
  const flat = mix(1.2, 0.85, random.z).mul(gust.mul(0.6).oneMinus())
  const egg = vec2(mix(0.8, 1.25, random.x), flat).toVar()
  const spot = random.zx.sub(0.5).mul(vec2(1, gust.oneMinus())).mul(radius.mul(2.5).oneMinus())
  const off = turned(fract(at.div(layer.size)).sub(0.5).sub(spot), turn)
  const from = off.div(radius).mul(egg).toVar()
  const { inside, height, steep } = bead(from, metres, pixel)
  const slope = from.mul(egg).mul(2).div(metres).mul(steep).mul(inside)
  return { height: height.mul(inside), slope: turned(slope, turn, -1), cover: inside }
}

/** Seconds since the blade last passed over a point, from its phase: it crosses each one twice. */
function wiped(at: N, u: RainNodes) {
  const arm = at.sub(vec2(...PIVOT)).toVar()
  const length = arm.length().toVar()
  // The pivot is under the glass: `acos` has the half turn that there is.
  const turn = acos(arm.x.div(length)).sub(ARC[0]).div(SWING).toVar()
  const out = acos(turn.clamp().mul(2).oneMinus()).div(Math.PI * 2)
  const first = out.mul(u.stroke).toVar()
  const second = u.stroke.sub(first).toVar()
  const resting = u.rest.greaterThan(0)
  const now = select(resting, u.stroke.add(u.rest), u.uWiperSweep.mul(u.stroke)).toVar()
  const before = select(now.lessThan(first), now.add(u.lastCycle).sub(second), now.sub(first))
  const ends = between(0.1, 0.112, length).mul(between(0.764, 0.77, length).oneMinus())
  const sides = between(-0.004, 0.004, turn).mul(between(0.996, 1.004, turn).oneMinus())
  const reach = ends.mul(sides).mul(u.uWiperActive).toVar()
  const angle = sin(u.uWiperSweep.mul(Math.PI)).pow2()
  const gap = turn.sub(angle).abs().mul(SWING).mul(length)
  const blade = between(0.004, 0.0065, gap).oneMinus().mul(reach)
  const since = select(now.lessThan(second), before, now.sub(second)).toVar()
  // The rubber leaves hair-thin arcs of water, which are gone in half a second.
  const hairs = sin(length.mul(310)).mul(sin(length.mul(83).add(1)))
  const fresh = between(0, 0.6, since).oneMinus().mul(0.12)
  const radial = arm.div(length).toVar()
  // It pushes the water of the glass along in a ragged wave, deeper the faster it goes,
  const way = select(u.uWiperSweep.lessThan(0.5), 1, -1).toVar()
  const ahead = turn.sub(angle).mul(way).mul(SWING).mul(length).toVar()
  const ripple = (of: number, by: number) => sin(length.mul(of).add(u.uTime.mul(by))) as N
  const lobes = ripple(23, 5).add(ripple(67, -9).mul(0.7)).mul(ripple(151, 14).mul(0.4).add(0.6))
  const deep = lobes.mul(0.01).add(0.028).toVar()
  const pace = sin(u.uWiperSweep.mul(Math.PI * 2))
    .abs()
    .sqrt()
  const swell = between(0.003, 0.007, ahead).mul(between(deep.mul(0.75), deep, ahead).oneMinus())
  const wave = swell.mul(reach.mul(pace).mul(u.uRainIntensity)).toVar()
  const front = ahead.div(deep).clamp().toVar()
  // and leaves what its tip throws off along the outer edge of its arc, from where that drains.
  const wander = sin(turn.mul(47).add(u.uTime.mul(1.7))).mul(0.003)
  const over = length.sub(0.781).sub(wander).div(0.0075).toVar()
  const rim = over.mul(over).oneMinus().max(0)
  const left = between(0, 1.6, since).oneMinus().mul(0.75).add(0.25).mul(u.uRainIntensity)
  const edge = rim.mul(sides).mul(u.uWiperActive).mul(left).toVar()
  const along = vec2(radial.y.negate(), radial.x).mul(way)
  return {
    since,
    reach,
    swept: {
      cover: wave.add(edge).clamp(),
      height: wave.mul(0.0016).add(edge.mul(0.0011)),
      slope: along
        .mul(wave.mul(mix(0.25, -0.95, front)))
        .add(radial.mul(lobes.mul(wave).mul(0.5).sub(over.mul(edge).mul(0.7)))),
    },
    arcs: radial.mul(hairs.mul(reach).mul(fresh)),
    blade: blade.mul(select(resting, 0, between(0, 0.02, u.uWiperSweep))),
  }
}

/**
 * The water at a point of the pane, in metres from the middle of its foot. `pixel` is the size of a
 * pixel there. The slope is along the same two axes, and `mist` is the film between the drops.
 * `pane` is 0 on the windshield, 1 and 2 on the doors, where `on` runs back along the car and up, and
 * 3 and 4 on the roof. Water goes over those as `windowFlow` has it, and no blade reaches them.
 */
export function windshieldWater(on: N, pixel: N, u: RainNodes, pane?: N) {
  const [height, slope, cover] = [float(0).toVar(), vec2(0).toVar(), float(0).toVar()]
  const [mist, blade, cleared] = [float(0).toVar(), float(0).toVar(), float(0).toVar()]
  TSL.If(u.uRainIntensity.greaterThan(1e-3), () => {
    // On the other windows this replaces what the windshield has.
    const other = pane && windowWater(on, pane, u.windows)
    const either = (there: N, here: N): N => (other ? select(other.is, there, here) : here)
    const flow = either(float(0), between(CALM, GALE, u.uCarSpeed).mul(2).sub(1)).toVar()
    const turn: N = other?.turn ?? { cos: float(1), sin: float(0) }
    const at = either(other?.beads, on).toVar()
    const wipe = wiped(at, u)
    blade.assign(wipe.blade)
    slope.assign(wipe.arcs)
    const back = (from: N, to: N) => mix(1, between(from, to, wipe.since), wipe.reach).toVar()
    const add = (water: N, free: N, turned: N) => {
      height.addAssign(water.height.mul(free))
      slope.addAssign(turned.mul(free))
      cover.addAssign(water.cover.mul(free))
    }
    // The lanes fan out to the pillars as the air takes over, and lean with the car in a bend. They
    // pivot on the foot of the glass, so a drop slides sideways and never jumps.
    const fan = flow.max(0).mul(0.42).toVar()
    const lean = u.uLateralG.mul(flow).mul(0.34).toVar()
    const spread = fan.mul(at.y).add(1).toVar()
    const across = at.x.sub(lean.mul(at.y)).div(spread).toVar()
    const fanned = (water: N) => {
      const x = water.slope.x.div(spread).toVar()
      return vec2(x, water.slope.y.sub(x.mul(lean.add(across.mul(fan)))))
    }
    // A storm strokes every 1.25 s: glass that took three seconds to bead up would always look dry.
    const pour = between(0.5, 1, u.uRainIntensity).toVar()
    const heavy = back(mix(0.7, 0.34, pour), mix(3, 1.35, pour))
    for (const [i, lane] of LANES.entries()) {
      const own = other?.lanes[i]
      const along = either(own?.at, vec2(across, at.y)).toVar()
      const [going, gone] = [either(own?.flow, flow).toVar(), either(own?.travel, u.travel).toVar()]
      const wet = either(own?.wet, float(1)).mul(heavy)
      const drops = runningDrops(along, lane, going, gone, wet, pixel, u)
      add(drops, cleared.oneMinus().toVar(), either(own?.back(drops.slope), fanned(drops)))
      cleared.assign(max(cleared, drops.cleared))
    }
    add(wipe.swept, float(1), wipe.swept.slope)
    const light = back(mix(0.2, 0.1, pour), mix(2.4, 0.95, pour))
    for (const layer of BEADS) {
      const beads = stillBeads(vec2(across, at.y), layer, turn, light, pixel, u)
      add(beads, max(cleared, cover.clamp()).oneMinus().toVar(), fanned(beads))
    }
    const fogged = between(0, 0.5, u.uRainIntensity).mul(either(float(0), back(0, 2.8).mul(0.85)))
    mist.assign(fogged.mul(max(cleared, cover.clamp()).oneMinus()))
  })
  return { height, slope, cover: cover.clamp(), mist, blade }
}

/** Opacity of the glass itself: never above 0.32, however wet it is. */
export function windshieldOpacity(slope: N, cover: N, mist: N, blade: N): N {
  const rim = between(0.35, 1.15, slope.length()).mul(0.14).add(0.08).mul(cover)
  return rim.add(mist.mul(0.07)).add(blade.mul(0.26)).add(0.06).clamp(0.06, 0.32)
}

/**
 * The light in a drop: `seen` is the road that it bends to the eye, and `gathered` what its curve
 * squeezes in from further out. Its rim turns the light away and is dark, less so along the lower
 * edge, where the sky comes in.
 */
export function dropLight(slope: N, seen: N, gathered: N): N {
  const steep = slope.length().toVar()
  const low = between(-0.1, 0.75, slope.y)
  const rim = between(0.5, 0.9, steep).mul(low.mul(0.6).oneMinus()).mul(0.92)
  const caustic = between(0.12, 0.45, steep).mul(between(0.7, 1.05, steep).mul(0.7).oneMinus())
  // The brighter of the two and not their sum: a lens never outshines what it shows.
  return max(seen.mul(rim.oneMinus()), gathered.mul(caustic).mul(low.mul(0.3).add(0.65)))
}

/** Glass and drops are crystal clear, the film between them is not. */
export const windshieldRoughness = (cover: N, mist: N): N =>
  mix(mix(0.02, mix(0.14, 0.22, mist), between(0, 0.25, mist)), 0.02, cover)

/**
 * A drop bends a lamp in front of the car to the driver as brightly as it mirrors one behind: on
 * water, a light on the far side of the glass is lit from its mirror image. The alpha of the pane is
 * no reason to dim a highlight, which is divided by it before the blending.
 */
class WindshieldLighting extends PhysicalLightingModel {
  constructor(private readonly water: N) {
    super(true)
  }

  override direct(input: any, builder: NodeBuilder) {
    const facing = normalViewGeometry.mul(normalViewGeometry.dot(TSL.positionViewDirection).sign())
    const side = input.lightDirection.dot(facing).toVar()
    const lightDirection = input.lightDirection.sub(facing.mul(side.min(0).mul(2))).toVar()
    const lightColor = input.lightColor.mul(select(side.lessThan(0), this.water, 1))
    super.direct({ ...input, lightDirection, lightColor }, builder)
  }

  override finish(builder: NodeBuilder) {
    const { outgoingLight, reflectedLight } = builder.context as N
    const lift = (TSL.diffuseColor as N).a.max(0.06).reciprocal()
    outgoingLight.addAssign(reflectedLight.directSpecular.mul(lift.sub(1)))
    ;(this.clearcoatSpecularDirect as N).mulAssign(lift)
    super.finish(builder)
  }
}

function createMaterial(u: RainNodes) {
  const material = new MeshPhysicalNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    // Three draws a blended material with two sides twice, by two pipelines.
    forceSinglePass: true,
    roughness: 0.02,
    ior: 1.52,
    clearcoat: 1,
    clearcoatRoughness: 0.03,
  })
  // Not named after glass: `rainFinish` would run the drips of a house's walls over it.
  material.name = 'windshield-rain'

  // The colour is the first thing that three works out: it leaves the water for the rest.
  const slope: N = TSL.property('vec2', 'WindshieldSlope')
  const film: N = TSL.property('vec3', 'WindshieldFilm')
  const pane = (TSL.attribute('foot', 'vec4') as N).w.toVarying('v_windshieldPane').round()
  const [cover, mist] = [film.x, film.y]
  material.colorNode = TSL.Fn(() => {
    const metres = uv().sub(vec2(0.5, 0)).mul(vec2(SPAN, WINDSHIELD.length))
    const at = select(pane.greaterThan(0.5), uv(), metres).toVar()
    const pixel = max(TSL.dFdx(at).length(), TSL.dFdy(at).length()).toVar()
    const water = windshieldWater(at, pixel, u, pane)
    slope.assign(water.slope)
    film.assign(vec3(water.cover, water.mist, water.blade))
    // Neither glass nor water scatters any light: a paler colour is a veil over the road.
    return vec4(0.004, 0.005, 0.006, 1)
  })() as N
  // The curve of the water inside a pixel spreads its glints, or they would sparkle one by one.
  const spread = max(TSL.dFdx(slope).length(), TSL.dFdy(slope).length()).mul(0.4).min(0.4) as N
  material.roughnessNode = max(windshieldRoughness(cover, mist), spread)
  material.clearcoatRoughnessNode = spread.max(0.03)

  // Three's own `tangentView` turns round on the back of a face, and would dent the drops.
  const along = (TSL.modelViewMatrix as N).mul(vec4(tangentGeometry.xyz, 0)).xyz
  const right = along.toVarying('v_windshieldRight').normalize()
  const up = normalViewGeometry.cross(right).mul(tangentGeometry.w)
  const outward = normalViewGeometry.sub(right.mul(slope.x)).sub(up.mul(slope.y)).normalize()
  material.normalNode = material.clearcoatNormalNode = TSL.negateOnBackSide(outward) as N

  // Through a drop the road is upside down. All the light it has comes out of that picture: amber
  // beside a lamp, as dark as the night elsewhere.
  const tilt = outward.xy.sub(normalViewGeometry.xy).mul(0.68)
  const bend = tilt.mul(vec2(TSL.screenSize.y.div(TSL.screenSize.x).negate(), 1)).toVar()
  const road = (TSL.viewportTexture as N)()
  // Three copies the road for every target that it draws into, and would free none of the copies.
  const copies: N[] = [road.defaultFramebuffer]
  const clone = copies[0].clone.bind(copies[0])
  copies[0].clone = () => copies[copies.push(clone()) - 1]
  material.addEventListener('dispose', () => copies.forEach((copy) => void copy.dispose()))
  // It sees out through the glass only: under the cowl the picture has the lights of the dashboard.
  const [foot, head] = ['foot', 'head'].map((edge) => {
    const seen = (TSL.modelViewMatrix as N).mul(vec4((TSL.attribute(edge, 'vec4') as N).xyz, 1))
    const clip = (TSL.cameraProjectionMatrix as N).mul(seen).toVarying(`v_windshield_${edge}`)
    return clip.y.div(clip.w.max(0.05)).mul(-0.5).add(0.5).toVar()
  })
  const behind = road.sample(screenUV).a.clamp().toVar()
  const sky = skyBehind(screenUV.add(bend)).mul(behind).toVar()
  const through = (reach: number): N => {
    const to = screenUV.add(bend.mul(reach))
    // Overhead there is no up or down to the edges of the glass.
    const y = select(pane.greaterThan(2.5), to.y, to.y.min(foot).max(head))
    const seen = road.sample(vec2(to.x, y).clamp(0.002, 0.998)).toVar()
    return vec4(seen.rgb.add(sky.mul(seen.a.oneMinus().max(0))), seen.a.clamp()).toVar()
  }
  const seen = through(1)
  // A drop paints what it bends over what is behind it: a thin one could brighten that, not darken it,
  // as three cuts off light below zero. Only sky in front of sky stays clear, but for the rim: the
  // viewer lays in the real one, with its clouds, after the scene.
  const clear = dropLight(slope, seen.a.oneMinus().mul(behind.oneMinus()), float(0))
  const thin = windshieldOpacity(slope, cover, mist, film.z)
  const opacity = mix(thin, clear.oneMinus(), cover).toVar()
  material.opacityNode = opacity
  // A lamp would be a speck in a picture this small: a drop near one is filled with its light.
  const lamps = [0.12, 0.3, 0.6, 1.4].map((reach) => through(reach).rgb)
  const lamp = lamps.reduce((a, b) => max(a, b)).toVar()
  const bright = lamp.dot(vec3(0.4, 0.5, 0.1)).div(daylightUniforms.emitterExpInv)
  const shines = between(0.45, 0.95, bright)
  const gathered = max(max(through(1.8).rgb, through(2.8).rgb), lamp.mul(shines))
  material.emissiveNode = dropLight(slope, seen.rgb, gathered).mul(cover).div(opacity)
  material.setupLightingModel = () => new WindshieldLighting(cover)
  return material
}

function layPane(geometry: PlaneGeometry, pane: Windshield) {
  const { cowl, headerHalfWidth, wrap } = pane
  const { wrap: end, drop } = pane.header ?? { wrap, drop: 0 }
  const { position, uv: coords } = geometry.attributes as Record<string, BufferAttribute>
  const tangent = new Float32Array(position!.count * 4)
  const ends = [0, 1].map(() => new Float32Array(position!.count * 4))
  for (let i = 0; i < position!.count; i++) {
    const [side, v] = [2 * coords!.getX(i) - 1, coords!.getY(i)]
    const half = MathUtils.lerp(cowl.halfWidth, headerHalfWidth, v)
    position!.setXYZ(i, ...panePoint(side, v, pane))
    for (const [end, points] of ends.entries()) points.set(panePoint(side, end, pane), i * 4)
    // Across the glass. -1: up the glass is the opposite of normal × tangent.
    const [down, back] = [-2 * v * drop * side, 2 * MathUtils.lerp(wrap, end, v) * side]
    const slant = Math.hypot(half, down, back)
    tangent.set([half / slant, down / slant, back / slant, -1], i * 4)
  }
  position!.needsUpdate = true
  geometry.setAttribute('tangent', new BufferAttribute(tangent, 4))
  geometry.setAttribute('foot', new BufferAttribute(ends[0]!, 4))
  geometry.setAttribute('head', new BufferAttribute(ends[1]!, 4))
  geometry.computeVertexNormals()
  geometry.computeBoundingSphere()
}

/** Seconds of a stroke out and back, and of the rest after it: a storm leaves the glass no time. */
const WIPING = { rain: [1.35, 1.75], storm: [0.95, 0.3] } as const
/** By then the last stroke has left no trace. */
const BEADED_AGAIN = 3.2

/**
 * The windshield of the Roadster and the rain on it, for Ultra's WebGPU renderer.
 *
 * The mesh is in the car's frame: metres, origin on the ground under the middle of the car, -Z ahead,
 * +X to the driver's right. Add it to a group with the pose of the car. `u` runs from the driver's left
 * to the right, `v` from the cowl up to the header. Call `update` once a frame, in any weather.
 */
export function createWindshieldRainRig() {
  const nodes = createUniforms()
  const { uTime, uRainIntensity, uCarSpeed, uLateralG, uWiperSweep, uWiperActive } = nodes
  const uniforms = { uTime, uRainIntensity, uCarSpeed, uLateralG, uWiperSweep, uWiperActive }
  const [geometry, material] = [new PlaneGeometry(1, 1, 48, 24), createMaterial(nodes)]
  // The front of the pane is its outer face, and the front of a plane faces the driver.
  geometry.setIndex(Array.from(geometry.index!.array).reverse())
  layPane(geometry, WINDSHIELD)
  const mesh = new Mesh(geometry, material)
  mesh.name = 'windshield-rain'
  // The car is raycast for the ground under it, and its own glass is not in the way.
  mesh.raycast = () => {}
  // Over whatever else is see-through: the driver looks at all of it through this pane.
  mesh.renderOrder = 10

  let clock = 0 // Seconds since the last stroke began.
  const stepWiper = (dt: number, weather: WindshieldWeather, enabled: boolean) => {
    const [stroke, rest] = WIPING[weather === 'storm' ? 'storm' : 'rain']
    clock += dt
    const parked = uWiperActive.value === 0 || clock >= nodes.stroke.value
    const due = uWiperActive.value === 0 || clock >= nodes.stroke.value + rest
    if (parked && due && enabled && uRainIntensity.value > 0.02) {
      // Nothing was wiped before the first stroke.
      nodes.lastCycle.value = uWiperActive.value === 0 ? 1e3 : clock
      nodes.stroke.value = stroke
      uWiperActive.value = 1
      clock = 0
    } else if (parked && clock >= nodes.stroke.value + BEADED_AGAIN) uWiperActive.value = 0
    const over = uWiperActive.value === 0 ? 0 : clock - nodes.stroke.value
    uWiperSweep.value = uWiperActive.value && over < 0 ? clock / nodes.stroke.value : 0
    nodes.rest.value = uWiperActive.value && over >= 0 ? Math.max(over, 1e-4) : 0
  }

  /** Heavier rain feeds the drops, and heavier drops run faster: at `rate` metres a second. */
  const travelled = (travel: number, rate: number, dt: number) => {
    const reaches = (rate * dt * (0.6 + 0.6 * uRainIntensity.value)) / LANES[0].reach
    return MathUtils.euclideanModulo(travel + reaches, TRAVEL_WRAP)
  }

  return {
    mesh,
    material,
    travelled,
    uniforms,
    windows: nodes.windows,
    fit: (pane: Windshield) => layPane(geometry, pane),
    update({ dt: delta, weather, speedMs, lateralG = 0, wiperEnabled = false }: WindshieldStep) {
      // A tab that comes back after a minute has not rained for a minute.
      const dt = MathUtils.clamp(delta || 0, 0, 0.1)
      const [wet, target] = [uRainIntensity.value, windshieldRainLevel(weather)]
      uRainIntensity.value = wet + MathUtils.clamp(target - wet, -0.22 * dt, 0.5 * dt)
      // In reverse there is no slipstream on the windshield.
      uCarSpeed.value = MathUtils.damp(uCarSpeed.value, Math.max(0, speedMs), 5, dt)
      uLateralG.value = MathUtils.damp(uLateralG.value, MathUtils.clamp(lateralG, -1, 1), 2.2, dt)
      uTime.value = (uTime.value + dt) % TIME_WRAP
      nodes.travel.value = travelled(nodes.travel.value, windshieldFlowRate(uCarSpeed.value), dt)
      stepWiper(dt, weather, wiperEnabled)
    },
    dispose() {
      mesh.removeFromParent()
      for (const part of [geometry, material]) part.dispose()
    },
  }
}
