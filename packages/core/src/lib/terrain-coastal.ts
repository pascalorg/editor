/**
 * The ground about a water level, as pure profiles: a distance in, a height out. A beach that runs
 * on under the water to a seabed, an island plateau with its underwater skirt, a basin with its
 * banks. Heights are metres above the scene datum, negative under it; the tools that write them and
 * the facts that check them read the same limits from here.
 */

export type PlanPoint = readonly [number, number]

/** The heights the ground may take at a point: ground already between them is left as it is. */
export type GroundBand = { floor: number; ceil: number }

export const COAST_DEFAULTS = {
  seabedDepthM: 6,
  beachSlopePercent: 6,
  beachWidthM: 12,
  /** The least a shoreline's dry land stands over the water, and an island's plateau. */
  uplandM: 1,
  freeboardM: 2.5,
  /** Horizontal metres per metre of height: an island's armoured skirt, and every other bank. */
  skirtRun: 2,
  bankRun: 4,
} as const

export const COAST_LIMITS = {
  /** An island plateau stands at least this far over the water, its seabed at least this far under. */
  minFreeboardM: 0.5,
  minIslandDepthM: 5,
  maxDepthM: 100,
  /** How far under the seabed the base of a pier, a dock pile or a seawall belongs. */
  footingEmbedM: 0.5,
  /** A base this far over the seabed under it, or over the water, is off it. */
  footingGapM: 0.15,
  /** Ground this close to the water level is flush with it: neither shore nor seabed. */
  flushM: 0.05,
  /** Water whose deepest ground is no deeper than this has no seabed. */
  seabedMinM: 0.3,
  /** A waterline steeper than this over this length is a cliff, not a shore. */
  shoreCliffDeg: 45,
  shoreCliffLengthM: 5,
} as const

/** How far the beach's own slope runs on under the water: the wet swash zone. */
const SWASH_DEPTH_M = 0.6
const OFFSHORE_SLOPE = { min: 0.1, max: 0.5 } as const
/** The dry side behind the beach climbs no steeper than this until it meets the ground there. */
const BACKSHORE_RUN = 3
/** The bend from the offshore slope into the flat seabed, as a share of the depth. */
const TOE_ROUNDING = 0.4
/** Bars and ripples take at most this share of the water over them. */
const RIPPLE_SHARE = 0.25
/** The level ring of seabed at the foot of an island's skirt. */
const APRON_M = 6

export const withinBand = (existingM: number, band: GroundBand): number =>
  Math.min(Math.max(existingM, band.floor), band.ceil)

/** A band `u` metres outside the outline it holds in: it opens as a bank would, one in `run`. */
export const bandBeyond = (band: GroundBand, u: number, run: number): GroundBand => ({
  floor: band.floor - u / run,
  ceil: band.ceil + u / run,
})

const COMPASS = [
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
]

/** The unit vector toward open water of a declared water body: north is -z, east +x. */
export function seawardOf(water: {
  azimuthDeg?: number
  shoreDirection?: string
}): PlanPoint | null {
  const sector = COMPASS.indexOf(water.shoreDirection ?? '')
  const bearing = water.azimuthDeg ?? (sector < 0 ? undefined : sector * 45)
  if (bearing === undefined) return null
  const radians = (bearing * Math.PI) / 180
  return [Math.sin(radians), -Math.cos(radians)]
}

/** Far past any lot: where a waterline is carried on beyond its last point. */
const FAR_M = 100_000

/**
 * Signed distance to a waterline, positive on the seaward side. The line is carried on straight,
 * square to `seaward`, beyond both ends. `null` when it runs along `seaward` instead of across it.
 */
export function shoreDistance(
  line: readonly PlanPoint[],
  seaward: PlanPoint,
): ((x: number, z: number) => number) | null {
  const first = line[0]
  const last = line.at(-1)
  if (!first || !last) return null
  const across: PlanPoint = [-seaward[1], seaward[0]]
  const span = (last[0] - first[0]) * across[0] + (last[1] - first[1]) * across[1]
  if (line.length > 1 && Math.abs(span) < 1e-6) return null
  const way = span < 0 ? -1 : 1
  const beyond = (point: PlanPoint, sign: number): PlanPoint => [
    point[0] + across[0] * FAR_M * sign * way,
    point[1] + across[1] * FAR_M * sign * way,
  ]
  const offshore = (point: PlanPoint): PlanPoint => [
    point[0] + seaward[0] * FAR_M,
    point[1] + seaward[1] * FAR_M,
  ]
  const shore = [beyond(first, -1), ...line, beyond(last, 1)]
  const sea = [...shore, offshore(shore.at(-1)!), offshore(shore[0]!)]
  return (x, z) => {
    let nearest = Number.POSITIVE_INFINITY
    for (let i = 1; i < shore.length; i++)
      nearest = Math.min(nearest, segmentDistance(x, z, shore[i - 1]!, shore[i]!))
    let wet = false
    for (let i = 0, j = sea.length - 1; i < sea.length; j = i++) {
      const [ax, az] = sea[i]!
      const [bx, bz] = sea[j]!
      if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) wet = !wet
    }
    return wet ? nearest : -nearest
  }
}

function segmentDistance(x: number, z: number, a: PlanPoint, b: PlanPoint): number {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  const length2 = dx * dx + dz * dz
  const t =
    length2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / length2))
  return Math.hypot(x - (a[0] + t * dx), z - (a[1] + t * dz))
}

export type BeachProfile = {
  waterM: number
  seabedDepthM: number
  /** Metres of fall per metre, from the dry beach through the swash. */
  beachSlope: number
  beachWidthM: number
  /** The least the dry land stands over the water, once the beach has climbed to it. */
  uplandM: number
  offshoreSlope: number
}

const swashReachM = (beach: { seabedDepthM: number; beachSlope: number }) =>
  Math.min(SWASH_DEPTH_M, beach.seabedDepthM) / beach.beachSlope

/**
 * The slope past the swash: 10 %, or as steep as it takes to be at the seabed inside `seawardM`
 * metres of water, no steeper than one in two.
 */
export function offshoreSlopeFor(
  beach: { seabedDepthM: number; beachSlope: number },
  seawardM: number,
): number {
  const room = 0.9 * seawardM - swashReachM(beach)
  const fall = beach.seabedDepthM * (1 + TOE_ROUNDING) - SWASH_DEPTH_M
  const needed = room > 0 ? fall / room : OFFSHORE_SLOPE.max
  return Math.max(
    beach.beachSlope,
    Math.min(OFFSHORE_SLOPE.max, Math.max(OFFSHORE_SLOPE.min, needed)),
  )
}

/** Water depth `s` metres seaward of the waterline: never shallower further out, never past the seabed. */
export function beachDepth(beach: BeachProfile, s: number): number {
  if (s <= 0) return 0
  const swash = swashReachM(beach)
  const fall =
    s <= swash ? s * beach.beachSlope : swash * beach.beachSlope + (s - swash) * beach.offshoreSlope
  const rounding = beach.seabedDepthM * TOE_ROUNDING
  const near = Math.max(0, rounding - Math.abs(fall - beach.seabedDepthM)) / rounding
  return Math.min(fall, beach.seabedDepthM) - (near * near * rounding) / 4
}

/**
 * The ground a shoreline allows `s` metres seaward of the waterline (negative inland). The sea side
 * is the profile itself. The dry side keeps the ground there where it is between a beach that climbs
 * to the upland and a beach backed by a bank.
 */
export function beachBand(beach: BeachProfile, s: number, rippleM = 0): GroundBand {
  if (s >= 0) {
    const depth = beachDepth(beach, s)
    const most = RIPPLE_SHARE * depth
    const heightM = beach.waterM - depth + Math.max(-most, Math.min(most, rippleM))
    return { floor: heightM, ceil: heightM }
  }
  const inland = -s
  const climb = inland * beach.beachSlope
  return {
    floor: beach.waterM + Math.min(climb, beach.uplandM),
    ceil:
      beach.waterM +
      Math.min(inland, beach.beachWidthM) * beach.beachSlope +
      Math.max(0, inland - beach.beachWidthM) / BACKSHORE_RUN,
  }
}

export type IslandProfile = { plateauM: number; seabedM: number; run: number; bankRun: number }

/** How far from the plateau's edge its skirt meets the seabed. */
export const islandToeM = (island: IslandProfile): number =>
  (island.plateauM - island.seabedM) * island.run

/**
 * The ground an island allows `u` metres outside its plateau (negative inside). The skirt is cut and
 * filled down to the seabed, and on down where the bed there is deeper. Past its toe the ground
 * stands no higher than the seabed, then no higher than a bank back up to what was there.
 */
export function islandBand(island: IslandProfile, u: number): GroundBand {
  if (u <= 0) return { floor: island.plateauM, ceil: island.plateauM }
  const skirtM = island.plateauM - u / island.run
  const bankM = island.seabedM + Math.max(0, u - islandToeM(island) - APRON_M) / island.bankRun
  return { floor: skirtM, ceil: Math.max(skirtM, bankM) }
}

/** The ground a basin allows `u` metres outside its outline: it only cuts, so its depth is a minimum. */
export function basinBand(seabedM: number, run: number, u: number, rippleM = 0): GroundBand {
  return {
    floor: Number.NEGATIVE_INFINITY,
    ceil: u > 0 ? seabedM + u / run : seabedM - Math.abs(rippleM),
  }
}

/** How far outside its area each shape can still move ground that stands `reliefM` off its seabed. */
export const islandReachM = (island: IslandProfile, highestM: number, lowestM: number): number =>
  Math.max(
    islandToeM(island) + APRON_M + Math.max(0, highestM - island.seabedM) * island.bankRun,
    (island.plateauM - lowestM) * island.run,
  )

/** Sand bars along the shore with finer cross ripples, in [-1, 1]; `seed` shifts them. */
export function sandRipple(s: number, x: number, z: number, seed: number): number {
  const phase = seed * 2.399963
  const wander = 2.5 * Math.sin((x - z) / 7.5 + phase)
  return (
    0.65 * Math.sin((2 * Math.PI * (s + wander)) / 11 + phase) +
    0.35 * Math.sin((2 * Math.PI * (0.8 * x + 0.6 * z)) / 5.3 + 2 * phase)
  )
}
