import {
  cameraPosition,
  cameraViewMatrix,
  cos,
  cross,
  dFdx,
  dFdy,
  diffuseColor,
  diffuseContribution,
  Fn,
  float,
  floor,
  fract,
  If,
  max,
  mix,
  negateOnBackSide,
  normalView,
  normalWorld,
  normalWorldGeometry,
  output,
  positionView,
  positionWorld,
  property,
  roughness,
  select,
  sin,
  smoothstep,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { MeshStandardNodeMaterial, Node } from 'three/webgpu'
import type { ExteriorLamp } from './exterior-lamps'
import { daylightUniforms } from './runtime'

/**
 * The rain on a pane of glass, whichever way it faces. One shader has it run down a bay window, creep
 * down a roof window and stand on a flat rooflight: all of that comes from the world normal.
 */

type N = any
type Scalar = Node<'float'>
type RGB = Node<'vec3'>

/** Three randoms for a cell (Hoskins). Signed cells differ, unlike with three's `hash`. */
export const cellHash = Fn(
  ([cell]: [Node<'vec2'>]) => {
    const p = fract(cell.xyx.mul(vec3(0.1031, 0.103, 0.0973))).toVar()
    p.addAssign(p.dot(p.yzx.add(33.33)))
    return fract(p.xxy.add(p.yzz).mul(p.zyx))
  },
  { cell: 'vec2', return: 'vec3' },
) as N as (cell: Node<'vec2'>) => RGB

const ramp = (from: number, to: number, x: N): N => smoothstep(from, to, x)

/** Metres a second that a drop of average pace runs down a vertical pane. */
const RUN = 0.26
/** What gravity has left along a pane, from its slope: 1 on a vertical one, 0 on a level one. */
const PULL = 1.3
/** `|normal.y|` between which the water stops running, and rings and pools take over. */
const LEVEL = [0.78, 0.92] as const

/**
 * The steepest way down a pane and the level way across it, in the world. The normal is first
 * snapped to its nearest facet, 7° away at most on average. A coordinate along a tangent that turns
 * with a curved pane would not advance over it, and a speed that changes over it would tear its water
 * apart within seconds. Both sides of a pane have the same frame, for one water to show on them.
 */
export function glassFrame(normal: RGB) {
  const snapped = floor(normal.mul(4).add(0.5)).normalize().toVar()
  const facet = select(snapped.y.lessThan(0), snapped.negate(), snapped).toVar() as RGB
  const slope = facet.y.mul(facet.y).oneMinus().max(0).sqrt().toVar() as Scalar
  // World down, less its share along the normal: as long as the slope is steep.
  const down = vec3(0, -1, 0).add(facet.mul(facet.y)).div(slope.max(1e-3)).toVar()
  const across = (cross as N)(facet, down).toVar()
  const flat = facet.y.greaterThan(0.95)
  const side = select(across.x.add(across.z.mul(0.01)).lessThan(0), -1, 1)
  return {
    /** 1 on a vertical pane, 0 on a level one. */
    slope,
    down: select(flat, vec3(0, 0, 1), down).toVar() as RGB,
    across: select(flat, vec3(1, 0, 0), across.mul(side)).toVar() as RGB,
    /** Metres a second along `down`. */
    speed: slope.pow(PULL).mul(RUN).toVar() as Scalar,
  }
}

/** How much of each kind of water a pane carries, from its tilt: they add up to all of it. */
export function glassRegimes(normal: RGB) {
  const tilt = normal.y.abs()
  const level = ramp(...LEVEL, tilt).toVar() as Scalar
  return {
    /** Drops that run, with their tracks. Exactly none on a level pane. */
    running: level.oneMinus() as Scalar,
    /** Rings and pools. */
    level,
    /** How far beads swell before they let go: the weaker the pull, the larger they stand. */
    pooled: ramp(0.15, 0.9, tilt) as Scalar,
  }
}

/** A drop is a dome, steepest at its foot. `from` its middle in radii: slope along `from`, inside. */
const dome = (from: N, radius: N, pixel: N) => {
  const r2 = from.dot(from).toVar()
  const foot = pixel.div(radius).toVar()
  const inside = ramp(0, 1, r2.oneMinus().div(foot.mul(2).clamp(0.05, 1)))
    // One smaller than its pixel would only sparkle.
    .mul(ramp(0.6, 1.9, foot).oneMinus())
    .toVar()
  return { inside, steep: r2.add(0.45).mul(-0.62).mul(inside) }
}

/**
 * Drops that run down lanes in fits and starts, each at the foot of the wet track it leaves. `at` is
 * across and down the pane, in metres, and `lane` the width, the length and the seed of one drop's
 * share of it. Slope across and down, share inside of a drop, and share under a track.
 */
export const runningWater = Fn(
  ([at, pixel, lane, travel, amount]: [N, N, N, N, N]) => {
    const [width, reach, seed] = [lane.x, lane.y, lane.z]
    const column = floor(at.x.div(width)).toVar()
    const own = cellHash(vec2(column, seed) as N).toVar() as N
    const paced = travel.mul(own.x.mul(0.8).add(0.6)).div(reach).add(own.y).toVar() as N
    // It sticks and slips, and never climbs: the sine is flatter than the pace.
    const run = at.y
      .div(reach)
      .sub(paced)
      .sub(sin(paced.mul(6.2832)).mul(0.13))
      .toVar()
    const random = cellHash(vec2(column.add(seed), floor(run)) as N).toVar() as N

    const slow = at.y.mul(11).add(own.y.mul(40)).toVar()
    const fast = at.y.mul(31).add(own.z.mul(40)).toVar()
    // A broad one that strayed by as much of its lane would zigzag.
    const stray = width.reciprocal().mul(0.11).min(1).toVar()
    const path = sin(slow).mul(0.12).add(sin(fast).mul(0.05)).mul(stray)
    const bend = cos(slow).mul(1.32).add(cos(fast).mul(1.55)).mul(width).mul(stray).toVar()
    const dx = at.x.sub(column.add(0.5).add(path).mul(width)).toVar()

    const alive = smoothstep(random.z, random.z.add(0.2), amount.mul(1.2))
    const radius = mix(0.085, 0.16, random.y.mul(random.y)).mul(width).mul(alive).max(1e-4).toVar()
    const lead = random.x.mul(0.14).add(0.78).toVar()
    // Ahead of the drop when positive.
    const dy = fract(run).sub(lead).mul(reach).toVar() as N
    const long = radius.mul(select(dy.lessThan(0), 2.3, 1.1)).toVar()
    const tail = dy.negate().max(0).div(long).min(1.5).toVar()
    const from = vec2(dx.mul(tail.mul(0.55).add(1)).div(radius), dy.div(long)).toVar()
    const head = dome(from, radius, pixel)

    // The track thins out and breaks up as the drop leaves it.
    const age = dy.negate().div(lead.mul(reach)).toVar()
    const ragged = sin(fast.mul(1.9).add(own.x.mul(9)))
      .mul(0.3)
      .mul(age)
    const half = radius.mul(age.mul(-0.45).add(0.8).add(ragged)).max(1e-4).toVar()
    const side = dx.div(half).toVar()
    const film = ramp(0, 0.06, age)
      .mul(ramp(0.45, 1, age).oneMinus())
      .mul(side.mul(side).oneMinus().max(0))
      .mul(ramp(0.6, 1.9, pixel.div(half)).oneMinus())
      .toVar()
    const track = side.mul(film).mul(-0.75)
    const x = mix(track, from.x.mul(head.steep), head.inside).toVar() as N
    const y = from.y.mul(head.steep).mul(0.55).mul(head.inside) as N
    return vec4(x, y.sub(x.mul(bend).mul(0.5)), head.inside, film.max(head.inside)) as N
  },
  {
    at: 'vec2',
    pixel: 'float',
    lane: 'vec3',
    travel: 'float',
    amount: 'float',
    return: 'vec4',
  },
) as N as (at: N, pixel: N, lane: N, travel: N, amount: N) => N

/** Beads that swell where they are, until a neighbour takes them in. Slope, and share inside. */
export const standingWater = Fn(
  ([at, pixel, size, time, swell]: [N, N, N, N, N]) => {
    // In a plain grid the eye finds the rows: these wander by most of a cell.
    const warp = sin(at.yx.div(size).mul(vec2(0.71, 0.83))).mul(0.42)
    const grid = at.div(size).add(warp).toVar()
    const cell = floor(grid).toVar() as N
    const seed = size.mul(977).toVar()
    const life = time
      .mul(0.075)
      .add((cellHash(cell.add(seed)) as N).z)
      .toVar()
    const age = fract(life).toVar()
    const turn = floor(life).mod(16)
    const random = cellHash(cell.add(turn.mul(vec2(7, 3))).add(seed)).toVar() as N
    const grown = ramp(0, 0.35, age).mul(ramp(0.94, 1, age).oneMinus())
    const share = mix(0.12, 0.4, random.y.mul(random.y))
      .mul(grown)
      .mul(ramp(0, 0.3, swell.mul(1.3).sub(random.x)))
      .max(1e-3)
      .toVar()
    const egg = vec2(mix(0.82, 1.2, random.x), mix(1.18, 0.86, random.z)).toVar()
    const spot = random.zx.sub(0.5).mul(share.mul(2.2).oneMinus())
    const from = (fract(grid) as N).sub(0.5).sub(spot).div(share).mul(egg).toVar()
    const { inside, steep } = dome(from, share.mul(size), pixel)
    return vec3(from.mul(egg).mul(steep), inside) as N
  },
  { at: 'vec2', pixel: 'float', size: 'float', time: 'float', swell: 'float', return: 'vec3' },
) as N as (at: N, pixel: N, size: N, time: N, swell: N) => N

/** Slope along x and z of the rings that drops open on a level pane, two crests to each. */
export const impactRings = Fn(
  ([at, pixel, size, time, amount]: [N, N, N, N, N]) => {
    const cell = floor(at.div(size)).toVar() as N
    const life = time
      .mul(1.35)
      .add((cellHash(cell) as N).x)
      .toVar()
    const age = fract(life).toVar()
    const random = cellHash(cell.add(floor(life).mod(64).mul(vec2(7, 3)))).toVar() as N
    const from = (fract(at.div(size)) as N).sub(0.5).sub(random.xy.sub(0.5).mul(0.3)).toVar()
    const reach = from.length().max(1e-3).toVar()
    // It dies out before the edge of its cell.
    const crest = reach.sub(age.mul(0.33)).div(0.05).toVar()
    const steep = crest.mul(crest.mul(crest).mul(-0.5).exp()).mul(sin(crest.mul(2.2)).abs())
    const lit = ramp(0, 0.1, amount.sub(random.z))
    const fade = age
      .oneMinus()
      .pow(1.5)
      .mul(ramp(0, 0.06, age))
      .mul(ramp(0.35, 1.2, pixel.div(size.mul(0.05))).oneMinus())
    return from.div(reach).mul(steep.mul(fade).mul(lit).mul(-0.75)) as N
  },
  { at: 'vec2', pixel: 'float', size: 'float', time: 'float', amount: 'float', return: 'vec2' },
) as N as (at: N, pixel: N, size: N, time: N, amount: N) => N

/** Where the beads of a level pane have run together. Slope of the edges, and the share under it. */
const pools = (at: N, wet: N) => {
  const warped = at
    .mul(vec2(6.1, 6.9))
    .add(vec2(sin(at.y.mul(4.3)), sin(at.x.mul(5.1).add(1.7))).mul(1.4))
    .add(sin(at.yx.mul(17)).mul(0.22))
    .toVar()
  const lump = sin(warped.x).mul(sin(warped.y))
  const mask = ramp(0.12, 0.3, lump.sub(wet.oneMinus())).toVar()
  const rim = mask.mul(mask.oneMinus())
  const away = vec2(cos(warped.x).mul(sin(warped.y)), sin(warped.x).mul(cos(warped.y)))
  return { slope: away.mul(rim).mul(-1.1), mask }
}

const LANES = [
  [0.088, 0.62, 11],
  [0.052, 0.37, 47],
] as const
const BEADS = [0.036, 0.019] as const
/**
 * What is seen of the water on a tall glass wall from across a hall: broad rivulets that wander down
 * several panes. They stand in for the drops, which are finer than a pixel there.
 */
const RIVULETS = [
  [0.31, 2.3, 83],
  [0.19, 1.45, 131],
] as const
const RIVULET_PACE = 1.75
/**
 * Size of a pixel on the pane, in metres, where the one takes over from the other. Each lane goes to
 * nothing there and comes back as the other: at sizes of their own, so that one is always seen, and
 * a pane never pays for more than two.
 */
const BROAD = [0.0075, 0.0125] as const
/** And over which the rivulets are lost in turn. Past that a pane costs nothing. */
const LOST = [0.03, 0.05] as const
/** Metres from the eye over which a wet pane becomes a dry one, however fine the pixels are. */
const REACH = [30, 40] as const
const RINGS = [0.19, 0.27] as const

export type GlassRain = {
  /** World normal of the pane, to either side of it. */
  normal: RGB
  /** In the world. */
  point: RGB
  /** Size of a pixel on it, in metres. */
  footprint: Scalar
  /** How much of the rain reaches it, 0 to 1. */
  exposure: Scalar
  intensity: Scalar
  wetness: Scalar
  time: Scalar
}

/**
 * The water on a pane: the world-space `tilt` that it adds to the normal, and in `cover` the share
 * inside of a drop (x), under clear water at all (y), what of the view behind it is turned away
 * there (z), and how much of the sky it shows instead (w). A drop is a lens: its foot looks up at
 * the sky, and its head down at the ground. Hence the tilt goes inwards, which mirrors the same
 * upside-down picture. A stream has a dark side and a bright one: with the sky behind it only the
 * dark one is seen, and only the bright one with trees or the night. Build it where the pane is wet:
 * it takes no derivative, and may stand in a branch.
 */
export function glassRainSurface(rain: GlassRain) {
  const { normal, point, footprint, exposure, intensity, wetness, time } = rain
  const frame = glassFrame(normal)
  const { running, level, pooled } = glassRegimes(normal)
  const at = vec2(point.dot(frame.across), point.dot(frame.down)).toVar()
  const wet = exposure.mul(wetness).toVar()
  const slope = vec2(0).toVar()
  /** Along x and z: what stands on the glass is level, whatever the facet that it is on. */
  const swell = vec2(0).toVar()
  /** The rim of a pool, too shallow to be a lens: as one, it would be drawn like a contour line. */
  const rim = vec2(0).toVar()
  const drop = float(0).toVar()
  const clear = float(0).toVar()
  /** What is on the pane already keeps the next water out of it. */
  const add = (tilt: N, inside: N, film: N) => {
    const free = clear.oneMinus().toVar()
    slope.addAssign(tilt.mul(free))
    drop.addAssign(inside.mul(free))
    clear.assign(max(clear, film))
  }
  If(running.greaterThan(0).and(footprint.lessThan(LOST[1])), () => {
    // The little that reaches a sheltered pane beads on it, and seldom gathers enough to run.
    const gathered = wet.mul(exposure).mul(running).mul(intensity.mul(0.85).add(0.15))
    const amount = gathered.mul(ramp(...LOST, footprint).oneMinus()).toVar()
    const travel = time.mul(frame.speed).toVar()
    for (const [i, turn] of BROAD.entries()) {
      const broad = float(footprint.greaterThan(turn))
      const lane = mix(vec3(...LANES[i]!), vec3(...RIVULETS[i]!), broad)
      const drops = amount.mul(
        footprint
          .mul(5 / turn)
          .sub(5)
          .abs()
          .min(1),
      )
      const pace = travel.mul(mix(1, RIVULET_PACE, broad))
      const water = runningWater(at, footprint, lane, pace, drops).toVar()
      add(water.xy, water.z, water.w)
    }
  })
  If(level.greaterThan(0), () => {
    const plan = point.xz.toVar()
    const pool = pools(plan, wet)
    const film = pool.mask.mul(level).toVar()
    const rings = RINGS.map((size) => impactRings(plan, footprint, float(size), time, intensity))
    const struck = (rings[0] as N).add(rings[1]).mul(level).mul(exposure)
    // A ring crosses a pool at full height, and only shivers through beads.
    swell.assign(struck.mul(film.mul(0.65).add(0.35)))
    rim.assign((pool.slope as N).mul(level))
    clear.assign(max(clear, film))
  })
  const fine = ramp(...BROAD, footprint)
    .oneMinus()
    .toVar()
  If(fine.greaterThan(0), () => {
    const growth = wet.mul(pooled.mul(0.4).add(0.6)).mul(fine).toVar()
    for (const size of BEADS) {
      const water = standingWater(at, footprint, float(size), time, growth).toVar()
      // Their grid may not follow the tilt, but their weight does.
      add(water.xy.mul(pooled.mul(0.35).add(1)), water.z, water.z)
    }
  })
  const steep = ramp(0.03, 0.24, slope.length().add(swell.length()))
  return {
    tilt: frame.across
      .mul(slope.x)
      .add(frame.down.mul(slope.y))
      .add(vec3(swell.x.add(rim.x), 0, swell.y.add(rim.y))) as RGB,
    cover: vec4(
      drop.min(1),
      clear.min(1),
      steep.mul(clear),
      ramp(-0.15, 0.15, slope.x.add(slope.y).negate()),
    ) as N,
  }
}

/**
 * Three assigns its shared normal where it is first read, and derivatives may not run in a branch
 * that differs between pixels: both come before the first one.
 */
export const surfaceOf = (builder: N) => ({
  normal: (builder.isFlatShading()
    ? normalWorldGeometry
    : negateOnBackSide(normalWorldGeometry)
  ).toVar() as unknown as RGB,
  footprint: dFdx(positionWorld).length().max(dFdy(positionWorld).length()).toVar(),
  point: positionWorld as RGB,
})
export const toView = (v: N) => cameraViewMatrix.mul(vec4(v, 0)).xyz as unknown as RGB

/** How much more of the light around it the steep of a lens gathers than a flat pane mirrors. */
const GATHER = 1.6
/** How bright the ground is that the dark side of it shows, of the sky. */
const GROUND = 0.08
/**
 * How bright the sky is in its bright side, of the white of the screen, by day and more than nothing
 * by night. A pane seen from a room mirrors the room, and the sky comes through the water.
 */
const SKY = [0.42, 0.05] as const
/** What the steepest water hides of the view behind it. */
const CLOSED = 0.9
/** What a lamp puts in a drop, for the light that it sheds on the pane. */
const GLINT = 0.7
/** Three keeps no roughness lower: water has it, and a perfect mirror. */
const CLEAR = 0.045

export type RainyWeather = {
  uniforms: { rainIntensity: N; rainWetness: N; rainTime: N }
  exposure: (normal: RGB, builder: N) => Scalar
  /** Calls back with each lamp that lights the pane from outdoors, and how bright they all are. */
  eachLamp: (point: RGB, visit: (lamp: ExteriorLamp) => void) => void
  lampGain: () => Scalar
}

/**
 * The water on a pane, built on a compile-local material. It is drawn as light and dark alone: it
 * turns the normal, for the sky and the lamps to glint in it, and closes where a drop sends the view
 * behind it elsewhere. None of it scatters, as a paler pane would.
 */
export function applyGlassRain(local: MeshStandardNodeMaterial, weather: RainyWeather) {
  const own: N = local
  const { setupNormal, setupVariants, setupOutput } = own
  const { rainIntensity: intensity, rainWetness: wetness, rainTime: time } = weather.uniforms
  const raining = wetness.greaterThan(1e-3)
  const water = property('vec4', 'GlassRain')
  const mist = property('float', 'GlassMist')

  own.setupNormal = (builder: N) => {
    const base = setupNormal.call(local, builder)
    return Fn(() => {
      const out = vec3(base).toVar()
      const { normal, point, footprint } = surfaceOf(builder)
      water.assign(vec4(0))
      mist.assign(0)
      const near = ramp(...REACH, positionView.length()).oneMinus()
      const soaked = wetness.mul(near).toVar()
      // What reaches the pane is the dearest to find out: a facade across the street does not ask.
      If(soaked.greaterThan(1e-3), () => {
        const exposure = weather.exposure(normal, builder).toVar()
        mist.assign(exposure.mul(soaked))
        If(mist.greaterThan(0.01), () => {
          const pane = { normal, point, footprint, exposure }
          const { tilt, cover } = glassRainSurface({ ...pane, intensity, wetness: soaked, time })
          water.assign(cover)
          out.assign(out.add(toView(tilt)).normalize())
        })
      })
      return out
    })()
  }

  own.setupVariants = (builder: N) => {
    setupVariants.call(local, builder)
    // The normal has to be read before what it leaves.
    const facing = normalView.toVar()
    If(raining.and(facing.z.greaterThan(-2)), () => {
      const [drop, clear, turned] = [water.x, water.y, water.z]
      // Beads too fine to draw spread the glints between the drops.
      roughness.assign(mix(max(roughness, mist.mul(0.13)), CLEAR, clear))
      diffuseContribution.mulAssign(clear.oneMinus())
      const closed = turned.mul(CLOSED).add(drop.mul(0.1))
      diffuseColor.a.assign(max(diffuseColor.a, closed))
    })
  }

  /** The lamps in a drop, whichever side of the pane they stand on: it bends in those behind it. */
  const glints = () =>
    Fn(() => {
      const light = vec3(0).toVar()
      If(water.y.greaterThan(0.05), () => {
        const point = positionWorld.toVar()
        const pane = normalWorldGeometry.toVar()
        const bent = normalWorld.toVar()
        const view = cameraPosition.sub(point).normalize().toVar()
        const facing = pane.dot(view).sign().toVar()
        weather.eachLamp(point, ({ toward, light: shed, cone }) => {
          const side = toward.dot(pane).mul(facing)
          const near = toward.sub(pane.mul(facing.mul(side.min(0)).mul(2)))
          const half = near.add(view).normalize()
          light.addAssign(shed.mul(cone).mul(bent.dot(half).max(0).pow(110)))
        })
        light.mulAssign(weather.lampGain().mul(water.y).mul(GLINT))
      })
      return light
    })()

  // The hooks tone a pane down by its `outputNode`, which they set after this. Water has no coat.
  own.setupOutput = (builder: N, node: N) => {
    const lit = setupOutput.call(local, builder, node)
    if (own.transmission > 0) return lit
    const wet = (toned: N, light: N) => {
      // Light is added in full, however thin the pane that it is blended by.
      const sky = mix(1, water.w.mul(1 - GROUND).add(GROUND), water.z)
      const day = daylightUniforms.lampLevel.oneMinus().mul(SKY[0]).add(SKY[1])
      const through = daylightUniforms.emitterExpInv.mul(day).mul(water.z.mul(water.w))
      const gathered = light.rgb.mul(water.z.mul(GATHER).add(0.8)).mul(sky).add(through)
      const lens = gathered.add(glints()).div(toned.a.max(0.08))
      return vec4(mix(toned.rgb, lens, water.y), toned.a)
    }
    if (!own.outputNode) return wet(lit, lit)
    // Not a variable: that would be set here, before three has written the output it reads.
    own.outputNode = wet(vec4(own.outputNode), output)
    return lit
  }
}
