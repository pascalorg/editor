import { MathUtils, Vector3 } from 'three'
import { SPEED_OF_SOUND, type Thunder } from './immersion-audio'

/**
 * The lightning of a storm, without a renderer: when it strikes, where, how its light flickers, and
 * the jagged channels it runs through. All of it follows from a seed.
 */

export type StrikeKind = Thunder['kind']
export const STRIKE_KINDS: readonly StrikeKind[] = ['sheet', 'crawler', 'ground']

export type Random = () => number

/** Mulberry32: 0 to 1, the same for the same seed. */
export function seeded(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const between = (random: Random, from: number, to: number) => from + (to - from) * random()
const whole = (random: Random, from: number, to: number) =>
  Math.min(to, Math.floor(between(random, from, to + 1)))

/** One discharge through the channel: it flares up at once and dies away. */
export type Stroke = { at: number; peak: number; decay: number }

/** One line of the channel. */
export type Channel = {
  /** x, y, z of each point. */
  points: Float32Array
  /** When the tip that draws it passes its start and its end, 0 to 1. */
  from: number
  to: number
  /** Radius of its bright core in metres at its start, and how bright it is beside the trunk. */
  radius: number
  power: number
  /** Shares of its length over which it comes out of the cloud, and dies out at its end. */
  rises: number
  dies: number
}

export type Strike = {
  kind: StrikeKind
  /** Seconds the tip takes to run through the whole channel. */
  growth: number
  strokes: Stroke[]
  /** Seconds until it is dark again. */
  duration: number
  /** Trunk first. None for a flash inside the clouds. */
  channels: Channel[]
  /** Where the clouds light up, stroke by stroke. A crawler's light runs with its tip, at this height. */
  lights: Vector3[]
  distanceM: number
  azimuthRad: number
  /** Seconds from the flash to its thunder. */
  delaySec: number
}

export type StrikePlace = {
  eye: { x: number; y: number; z: number }
  /** Heights of the cloud layer. */
  base: number
  top: number
  /** Compass angle the camera looks at. */
  heading: number
}

const RISE = 0.012
/** A stroke is dark after this many of its decays. */
const DARK_AFTER = 4.6

/** The strokes of a strike: a faint leader feels its way, then the channel flashes and flashes again. */
export function strikeStrokes(kind: StrikeKind, growth: number, random: Random): Stroke[] {
  if (kind === 'sheet') {
    let at = 0
    return Array.from({ length: whole(random, 3, 5) }, (_, i) => {
      const stroke = {
        at,
        peak: i === 1 ? 1 : between(random, 0.45, 0.85),
        decay: between(random, 0.05, 0.12),
      }
      at += between(random, 0.07, 0.17)
      return stroke
    })
  }
  const strokes: Stroke[] = []
  const leaders = kind === 'ground' ? whole(random, 2, 3) : 3
  for (let i = 0; i < leaders; i++)
    strokes.push({
      at: (growth * i) / leaders,
      peak: (kind === 'ground' ? 0.16 : 0.5) + 0.08 * i,
      decay: kind === 'ground' ? 0.03 : 0.16,
    })
  strokes.push({ at: growth, peak: 1, decay: between(random, 0.06, 0.09) })
  let at = growth
  const again = whole(random, 1, kind === 'ground' ? 3 : 2)
  for (let i = 0; i < again; i++) {
    at += between(random, 0.07, 0.15)
    strokes.push({
      at,
      peak: between(random, 0.55, 0.9),
      // Current that keeps flowing after the last stroke is the afterglow.
      decay: i === again - 1 ? between(random, 0.13, 0.2) : between(random, 0.04, 0.07),
    })
  }
  return strokes
}

/** For who asked for less motion: one swell and no flicker. */
const calmStrokes = (growth: number): Stroke[] => [{ at: growth * 0.5, peak: 0.6, decay: 0.35 }]

function strokeLevel({ at, peak, decay }: Stroke, seconds: number): number {
  const since = seconds - at
  if (since < 0) return 0
  return peak * (since < RISE ? since / RISE : Math.exp((RISE - since) / decay))
}

/** How bright a strike is `seconds` after it began, 0 to 1, and which stroke lights it. */
export function strikeLevel(strike: Pick<Strike, 'strokes' | 'duration'>, seconds: number) {
  let level = 0
  let stroke = 0
  if (seconds < strike.duration)
    strike.strokes.forEach((each, i) => {
      const now = strokeLevel(each, seconds)
      if (now > level) {
        level = now
        stroke = i
      }
    })
  return { level, stroke }
}

/** When a strike is at its brightest, with its whole channel drawn. */
export const strikePeak = ({ strokes }: Pick<Strike, 'strokes'>): number =>
  strokes.reduce((best, stroke) => (stroke.peak > best.peak ? stroke : best)).at + RISE

const perpendicular = new Vector3()
const line = new Vector3()

/** A straight line broken at its middle, and each half again, `levels` times. */
export function jagged(
  from: Vector3,
  to: Vector3,
  levels: number,
  rough: number,
  random: Random,
  flat = 1,
): Float32Array {
  const last = 2 ** levels
  const points = new Float32Array((last + 1) * 3)
  from.toArray(points, 0)
  to.toArray(points, last * 3)
  for (let span = last; span > 1; span /= 2)
    for (let i = 0; i < last; i += span) {
      const [a, b, middle] = [i * 3, (i + span) * 3, (i + span / 2) * 3]
      line.set(
        points[b]! - points[a]!,
        points[b + 1]! - points[a + 1]!,
        points[b + 2]! - points[a + 2]!,
      )
      const length = line.length()
      line.normalize()
      perpendicular.set(random() - 0.5, (random() - 0.5) * flat, random() - 0.5)
      perpendicular.addScaledVector(line, -perpendicular.dot(line))
      perpendicular.normalize().multiplyScalar(length * rough * between(random, 0.25, 1))
      perpendicular.y *= flat
      const share = between(random, 0.42, 0.58)
      for (let axis = 0; axis < 3; axis++)
        points[middle + axis] =
          MathUtils.lerp(points[a + axis]!, points[b + axis]!, share) +
          perpendicular.getComponent(axis)
    }
  return points
}

const pointAt = ({ points }: Channel, share: number, out = new Vector3()) => {
  const at = MathUtils.clamp(share, 0, 1) * (points.length / 3 - 1)
  const i = Math.min(points.length / 3 - 2, Math.floor(at))
  return out.fromArray(points, i * 3).lerp(perpendicular.fromArray(points, (i + 1) * 3), at - i)
}

const clampHeights = (points: Float32Array, low: number, high: number) => {
  for (let i = 1; i < points.length; i += 3) points[i] = MathUtils.clamp(points[i]!, low, high)
  return points
}

/** A branch off `parent`, `length` metres long, leaving it at `turn` radians to one side. */
function branch(
  parent: Channel,
  share: number,
  length: number,
  turn: number,
  { random, levels, flat, low, high }: BranchRules,
): Channel {
  const start = pointAt(parent, share)
  const ahead = pointAt(parent, share + 0.2).sub(pointAt(parent, share - 0.1))
  if (flat < 1) ahead.y = 0
  ahead.normalize()
  // Sideways of the parent: around it for a stroke that falls, in the plane of the clouds otherwise.
  const side = new Vector3(random() - 0.5, 0, random() - 0.5)
  if (flat < 1) side.set(-ahead.z, 0, ahead.x)
  side.addScaledVector(ahead, -side.dot(ahead)).normalize()
  const end = ahead
    .multiplyScalar(Math.cos(turn))
    .addScaledVector(side, Math.sin(turn))
    .multiplyScalar(length)
    .add(start)
  const span = parent.to - parent.from
  const from = parent.from + span * share
  return {
    points: clampHeights(jagged(start, end, levels, 0.15, random, flat), low, high),
    from,
    to: Math.min(1, from + Math.max(0.12, (1 - from) * between(random, 0.6, 1))),
    radius: parent.radius * between(random, 0.45, 0.65),
    power: parent.power * between(random, 0.4, 0.65),
    rises: 0,
    dies: 1,
  }
}
type BranchRules = { random: Random; levels: number; flat: number; low: number; high: number }

/** From inside the clouds down to `foot`, with two to five forks that never land. */
function groundChannels(foot: Vector3, base: number, random: Random): Channel[] {
  const lean = base * 0.22
  const root = new Vector3(
    foot.x + between(random, -lean, lean),
    base + 45,
    foot.z + between(random, -lean, lean),
  )
  const trunk: Channel = {
    points: clampHeights(jagged(root, foot, 7, 0.17, random), foot.y, root.y),
    from: 0,
    to: 1,
    radius: 0.95,
    power: 1,
    rises: 0.1,
    // The haze on the horizon takes its foot.
    dies: 0.07,
  }
  const channels = [trunk]
  const forks = whole(random, 2, 5)
  const rules = { random, levels: 5, flat: 1, low: Math.max(base * 0.1, foot.y), high: base }
  for (let i = 0; i < forks; i++) {
    const share = 0.16 + (0.55 * (i + random())) / forks
    const length = base * (1 - share) * between(random, 0.3, 0.65)
    const fork = branch(trunk, share, length, between(random, 0.4, 0.95), rules)
    channels.push(fork)
    if (random() < 0.7)
      channels.push(
        branch(fork, between(random, 0.25, 0.6), length * 0.45, between(random, 0.4, 0.9), {
          ...rules,
          levels: 4,
        }),
      )
  }
  return channels
}

/** Along the underside of the clouds, across the view, with arms that fan out ahead of it. */
function crawlerChannels(middle: Vector3, across: number, base: number, random: Random): Channel[] {
  const length = between(random, 620, 1150)
  const turn = across + between(random, -0.45, 0.45) + (random() < 0.5 ? Math.PI : 0)
  const half = new Vector3(Math.sin(turn), 0, -Math.cos(turn)).multiplyScalar(length / 2)
  const [low, high] = [base - 70, base - 8]
  const under = () => base - between(random, 14, 45)
  const from = middle.clone().sub(half).setY(under())
  const to = middle.clone().add(half).setY(under())
  const trunk: Channel = {
    points: clampHeights(jagged(from, to, 7, 0.16, random, 0.3), low, high),
    from: 0,
    to: 1,
    radius: 0.85,
    power: 1,
    rises: 0.18,
    dies: 0.35,
  }
  const channels = [trunk]
  const arms = whole(random, 6, 10)
  const rules = { random, levels: 5, flat: 0.3, low, high }
  for (let i = 0; i < arms; i++) {
    const share = 0.05 + (0.82 * (i + random())) / arms
    const reach = length * between(random, 0.16, 0.38)
    const side = i % 2 ? 1 : -1
    const arm = branch(trunk, share, reach, side * between(random, 0.35, 0.95), rules)
    channels.push(arm)
    if (random() < 0.75)
      channels.push(
        branch(arm, between(random, 0.25, 0.65), reach * 0.5, -side * between(random, 0.3, 0.9), {
          ...rules,
          levels: 4,
        }),
      )
  }
  return channels
}

/** Farthest strike whose thunder is still heard. */
export const FARTHEST_M = 1800

/**
 * How far out strikes stand, on the ground. Clouds hang 640 m over a house: a strike has to be some
 * 800 m away for a level view to hold it from the clouds to the sea. Low clouds bring it closer.
 */
export function strikeReach(kind: StrikeKind, base: number, height = 0): [number, number] {
  const far = Math.sqrt(
    Math.max(400 ** 2, (FARTHEST_M - 60) ** 2 - Math.max(0, base - height) ** 2),
  )
  if (kind === 'sheet') return [Math.min(300 + base * 0.6, far * 0.6), Math.min(1400, far)]
  const near = MathUtils.clamp(base * 1.3, 320, 850)
  return [near, Math.min(MathUtils.clamp(base * 2.2, 1100, 1500), far)]
}

export type StrikeOptions = {
  azimuthRad?: number
  /** Metres to the strike on the ground. */
  reachM?: number
  calm?: boolean
}

/** Everything about one strike. The same seed and place give the same strike. */
export function planStrike(
  kind: StrikeKind,
  { eye, base, top, heading }: StrikePlace,
  seed: number,
  { azimuthRad, reachM, calm = false }: StrikeOptions = {},
): Strike {
  const random = seeded(seed)
  // Most stand somewhere ahead. The others light the clouds and are only heard.
  const ahead = random() < 0.65
  const turn = (random() - 0.5) * (ahead ? 1.5 : Math.PI * 2)
  const azimuth = azimuthRad ?? heading + turn
  const [near, far] = strikeReach(kind, base, eye.y)
  // One stroke in seven to the ground lands close enough to crack.
  const close = kind === 'ground' && random() < 0.15
  const share = random()
  const reach =
    reachM ?? (close ? MathUtils.lerp(320, 580, share) : MathUtils.lerp(near, far, share))
  const spot = new Vector3(eye.x + Math.sin(azimuth) * reach, 0, eye.z - Math.cos(azimuth) * reach)

  const growth =
    kind === 'sheet'
      ? 0
      : kind === 'ground'
        ? between(random, 0.07, 0.11)
        : between(random, 0.2, 0.4)
  const strokes = calm ? calmStrokes(growth) : strikeStrokes(kind, growth, random)

  let channels: Channel[] = []
  const lights: Vector3[] = []
  if (kind === 'ground') {
    // Down to the horizon as the eye sees it. The haze is laid over a pixel by the depth of the
    // ground in it: a foot any lower would be lost in the far sea and show again in the near one.
    channels = groundChannels(spot.setY(MathUtils.clamp(eye.y, 0, base * 0.5)), base, random)
    lights.push(pointAt(channels[0]!, 0).setY(base + 0.18 * (top - base)))
  } else if (kind === 'crawler') {
    channels = crawlerChannels(spot, azimuth + Math.PI / 2, base, random)
    lights.push(new Vector3(spot.x, base + 0.12 * (top - base), spot.z))
  } else
    for (let i = 0; i < 2; i++)
      lights.push(
        new Vector3(
          spot.x + between(random, -130, 130),
          MathUtils.lerp(base, top, between(random, 0.12, 0.4)),
          spot.z + between(random, -130, 130),
        ),
      )

  // Thunder leaves the whole channel at once: its nearest point is heard first.
  let distanceM = Number.POSITIVE_INFINITY
  const at = new Vector3()
  const hear = (point: Vector3) => {
    distanceM = Math.min(distanceM, point.distanceTo(eye as Vector3))
  }
  const trunk = channels[0]
  if (trunk) for (let i = 0; i < trunk.points.length; i += 3) hear(at.fromArray(trunk.points, i))
  else lights.forEach(hear)

  return {
    kind,
    growth,
    strokes,
    duration: Math.max(...strokes.map((stroke) => stroke.at + stroke.decay * DARK_AFTER)),
    channels,
    lights,
    distanceM,
    azimuthRad: Math.atan2(Math.sin(azimuth), Math.cos(azimuth)),
    delaySec: distanceM / SPEED_OF_SOUND,
  }
}

/** How far the tip has run through the channel, 0 to 1. */
export const strikeTip = ({ growth }: Pick<Strike, 'growth'>, seconds: number): number =>
  growth <= 0 ? 1 : MathUtils.clamp(seconds / growth, 0, 1)

/** Where the clouds are lit from, `seconds` into the strike. */
export function strikeLight(strike: Strike, seconds: number, out: Vector3): Vector3 {
  if (strike.kind !== 'crawler')
    return out.copy(strike.lights[strikeLevel(strike, seconds).stroke % strike.lights.length]!)
  const share = 0.15 + 0.6 * strikeTip(strike, seconds)
  return pointAt(strike.channels[0]!, share, out).setY(strike.lights[0]!.y)
}

/** Points of all the channels of a strike, their halos included. */
export const MAX_RIBBON_POINTS = 1400

export type RibbonBuffers = {
  position: Float32Array
  /** Direction of the channel, and 1 for a halo, 0 for a core. */
  along: Float32Array
  /** Side (-1 or 1), radius in metres, when the tip passes, brightness. */
  shape: Float32Array
  index: Uint16Array
}

export const createRibbonBuffers = (): RibbonBuffers => ({
  position: new Float32Array(MAX_RIBBON_POINTS * 6),
  along: new Float32Array(MAX_RIBBON_POINTS * 8),
  shape: new Float32Array(MAX_RIBBON_POINTS * 8),
  index: new Uint16Array(MAX_RIBBON_POINTS * 6),
})

/** A halo is this much wider than the core it surrounds, and follows it more smoothly. */
const HALO_WIDTH = 22
const HALO_STEP = 4

/** How bright a channel is at a share of its length, beside its brightest. */
function channelLight({ power, rises, dies }: Channel, share: number): number {
  const out = rises > 0 ? Math.min(1, share / rises) : 1
  const dying = dies > 0 ? Math.max(0, (share - 1 + dies) / dies) : 0
  return power * out * (1 - dying * dying)
}

/** Writes a strike into buffers that are used again for every other. */
export function writeRibbons(channels: readonly Channel[], out: RibbonBuffers) {
  let vertex = 0
  let index = 0
  const at = new Vector3()
  const next = new Vector3()
  const write = (channel: Channel, step: number) => {
    const { points, from, to, radius } = channel
    const last = points.length / 3 - 1
    const halo = step > 1
    const smooth = (i: number, target: Vector3) => {
      const reach = halo ? Math.min(3, i, last - i) : 0
      target.set(0, 0, 0)
      for (let j = i - reach; j <= i + reach; j++)
        target.add(perpendicular.fromArray(points, j * 3))
      return target.divideScalar(2 * reach + 1)
    }
    const count = last / step + 1
    if (vertex / 2 + count > MAX_RIBBON_POINTS) return
    for (let n = 0; n < count; n++) {
      const i = n * step
      smooth(Math.min(last, i + step), next)
      line
        .copy(next)
        .sub(smooth(Math.max(0, i - step), at))
        .normalize()
      smooth(i, at)
      const share = i / last
      const taper = 1 - 0.65 * share
      for (const side of [-1, 1]) {
        at.toArray(out.position, vertex * 3)
        line.toArray(out.along, vertex * 4)
        out.along[vertex * 4 + 3] = halo ? 1 : 0
        out.shape[vertex * 4] = side
        out.shape[vertex * 4 + 1] = radius * taper * (halo ? HALO_WIDTH : 1)
        out.shape[vertex * 4 + 2] = from + (to - from) * share
        out.shape[vertex * 4 + 3] = channelLight(channel, share)
        vertex++
      }
      if (n < count - 1) {
        const v = vertex - 2
        for (const corner of [v, v + 1, v + 2, v + 2, v + 1, v + 3]) out.index[index++] = corner
      }
    }
  }
  for (const channel of channels) write(channel, HALO_STEP)
  for (const channel of channels) write(channel, 1)
  return { vertices: vertex, indices: index }
}

/** When the next strike comes: every 4 to 11 seconds, and now and then a few on each other's heels. */
export class LightningSchedule {
  private readonly random: Random
  private wait: number
  private following = 0

  constructor(seed: number) {
    this.random = seeded(seed)
    this.wait = between(this.random, 1.5, 4)
  }

  /** Moves on by `seconds` of dark sky. The strike that is due, if one is. */
  step(seconds: number): { kind: StrikeKind; seed: number } | null {
    this.wait -= seconds
    if (this.wait > 0) return null
    const { random } = this
    if (this.following > 0) this.following--
    else if (random() < 0.35) this.following = whole(random, 1, 2)
    this.wait = this.following > 0 ? between(random, 0.35, 1.5) : between(random, 4, 11)
    const pick = random()
    return {
      kind: pick < 0.42 ? 'sheet' : pick < 0.68 ? 'crawler' : 'ground',
      seed: Math.floor(random() * 0xffffffff),
    }
  }
}
