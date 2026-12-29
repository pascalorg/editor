type Point = Readonly<{ x: number; y: number; z: number }>

export type HorizonOptions = {
  bins?: number
  maxRange?: number
  steps?: number
  /** Certified Lipschitz bound in metres per horizontal metre for a point sampler. */
  maxGradient?: number
}

/**
 * Only opaque, solid ground below the sampled surface may contribute.
 * A point sampler needs maxGradient. Without it terrain culling is disabled.
 * Alternatively certify a lower bound over each entire closed XZ disk.
 * Return -Infinity for holes, missing tiles and uncertain disks.
 */
export type TerrainSampler =
  | ((x: number, z: number) => number)
  | { minimumHeight: (x: number, z: number, radius: number) => number }

export type HorizonOccluder = {
  min: Point
  max: Point
  /** The entire volume must be inside visible, unclipped, opaque geometry. */
  solid: boolean
  opaque: boolean
  open?: boolean
  transparent?: boolean
}

/** Verified vertical quad, with the eye on its drawn side and beyond near clipping. */
export type HorizonWall = {
  a: Point
  b: Point
  top: number
}

const TAU = 2 * Math.PI
const EPS = 1e-8
const EMPTY = Number.NEGATIVE_INFINITY

function valid(p: Point) {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)
}

function wrap(angle: number) {
  if (angle > Math.PI) return angle - TAU
  if (angle < -Math.PI) return angle + TAU
  return angle
}

// Outside the footprint the four corners fit in an open semicircle, so
// unwrapping about any corner gives the true angular hull even across -π.
function project(min: Point, max: Point, eye: Point, bins: number) {
  if (!valid(min) || !valid(max) || max.x < min.x || max.y < min.y || max.z < min.z) return null
  const x0 = min.x - eye.x
  const x1 = max.x - eye.x
  const z0 = min.z - eye.z
  const z1 = max.z - eye.z
  const near = Math.hypot(Math.max(x0, -x1, 0), Math.max(z0, -z1, 0))
  const far = Math.hypot(Math.max(-x0, x1), Math.max(-z0, z1))
  if (near <= EPS || !Number.isFinite(far)) return null
  const a = Math.atan2(z0, x0)
  const b = wrap(Math.atan2(z0, x1) - a)
  const c = wrap(Math.atan2(z1, x0) - a)
  const d = wrap(Math.atan2(z1, x1) - a)
  const left = Math.min(0, b, c, d)
  const right = Math.max(0, b, c, d)
  if (right - left >= Math.PI - EPS) return null
  return {
    near,
    far,
    start: ((a + left) / TAU + 2) * bins,
    end: ((a + right) / TAU + 2) * bins,
    bottom: min.y - eye.y,
    top: max.y - eye.y,
  }
}

// A vertical facade need not be axis-aligned. The rays between its
// endpoints all cross the segment. Never stamp the facade's enclosing box.
function projectWall({ a, b, top }: HorizonWall, eye: Point, bins: number) {
  if (!valid(a) || !valid(b) || a.y !== b.y || !(top > a.y) || !Number.isFinite(top)) return
  const x = a.x - eye.x,
    z = a.z - eye.z
  const dx = b.x - a.x,
    dz = b.z - a.z
  const start = Math.atan2(z, x)
  const span = wrap(Math.atan2(z + dz, x + dx) - start)
  if (Math.abs(span) >= Math.PI - EPS) return
  const left = ((start + Math.min(0, span)) / TAU + 2) * bins
  const right = ((start + Math.max(0, span)) / TAU + 2) * bins
  // A partial bin can never contribute. Avoid sorting those short segments.
  if (Math.ceil(left + EPS) >= Math.floor(right - EPS)) return
  const t = Math.max(0, Math.min(1, -(x * dx + z * dz) / (dx * dx + dz * dz)))
  const near = Math.hypot(x + t * dx, z + t * dz)
  const far = Math.max(Math.hypot(x, z), Math.hypot(x + dx, z + dz))
  if (!(near > EPS && Number.isFinite(far))) return
  return {
    near,
    far,
    start: left,
    end: right,
    bottom: a.y - eye.y,
    top: top - eye.y,
  }
}

/**
 * One instance per perspective view. Rebuild on changes to the eye or
 * occluders, before querying that frame. No visibility history or readback.
 * Ring i contains only blockers at or before (i + 1) * ringWidth.
 */
export class HorizonCuller {
  private readonly bins: number
  private readonly steps: number
  private readonly ringWidth: number
  private readonly maxGradient?: number
  private readonly terrain: Float64Array
  private readonly roof: Float64Array
  private readonly base: Float64Array
  private eye?: Point

  constructor({ bins = 360, steps = 48, maxRange = 600, maxGradient }: HorizonOptions = {}) {
    if (
      !Number.isSafeInteger(bins) ||
      bins < 4 ||
      !Number.isSafeInteger(steps) ||
      steps < 1 ||
      !Number.isFinite(maxRange) ||
      maxRange / steps <= EPS
    ) {
      throw new RangeError('Invalid horizon dimensions')
    }
    this.bins = bins
    this.steps = steps
    this.ringWidth = maxRange / steps
    this.maxGradient = maxGradient
    this.terrain = new Float64Array(steps * bins).fill(EMPTY)
    const size = steps * bins * (Math.floor(Math.log2(bins)) + 1)
    this.roof = new Float64Array(size)
    this.base = new Float64Array(size)
  }

  private sameEye(p: Point) {
    return this.eye !== undefined && this.eye.x === p.x && this.eye.y === p.y && this.eye.z === p.z
  }

  buildTerrainHorizon(camPos: Point, sampleHeight: TerrainSampler) {
    this.eye = undefined
    this.terrain.fill(EMPTY)
    const gradient = this.maxGradient
    // A point observation alone cannot exclude an arbitrarily narrow gap.
    if (
      valid(camPos) &&
      (typeof sampleHeight !== 'function' ||
        (gradient !== undefined && Number.isFinite(gradient) && gradient >= 0))
    ) {
      const chord = 2 * Math.sin(Math.PI / (2 * this.bins))
      for (let bin = 0; bin < this.bins; bin++) {
        const angle = ((bin + 0.5) * TAU) / this.bins
        const dx = Math.cos(angle)
        const dz = Math.sin(angle)
        let slope = EMPTY
        for (let ring = 0; ring < this.steps; ring++) {
          const r = (ring + 1) * this.ringWidth
          const x = camPos.x + dx * r
          const z = camPos.z + dz * r
          // The disk contains the entire constant-range arc of this bin.
          const radius = r * chord + EPS * (1 + r + Math.abs(x) + Math.abs(z))
          const h =
            typeof sampleHeight === 'function'
              ? sampleHeight(x, z) - (gradient ?? 0) * radius
              : sampleHeight.minimumHeight(x, z, radius)
          const lower = (h - camPos.y) / r
          if (Number.isFinite(lower)) slope = Math.max(slope, lower - EPS * (1 + Math.abs(lower)))
          this.terrain[ring * this.bins + bin] = slope
        }
      }
    }
    this.resetSkyline()
    this.indexSpans()
    if (valid(camPos)) this.eye = { x: camPos.x, y: camPos.y, z: camPos.z }
    return this
  }

  private resetSkyline() {
    this.roof.set(this.terrain)
    this.base.fill(EMPTY, 0, this.terrain.length)
  }

  /** Replaces previous solids. Terrain is retained only for an identical eye. */
  stampOpaqueOccluders(
    camPos: Point,
    boxes: readonly HorizonOccluder[],
    walls?: readonly HorizonWall[],
  ) {
    if (!this.sameEye(camPos)) this.terrain.fill(EMPTY)
    this.eye = undefined
    if (!valid(camPos)) return this
    this.resetSkyline()
    const spans = []
    for (const box of boxes) {
      if (box.solid !== true || box.opaque !== true || box.open || box.transparent) continue
      const { min, max } = box
      if (max.x <= min.x || max.y <= min.y || max.z <= min.z) continue
      const span = project(min, max, camPos, this.bins)
      if (span) spans.push(span)
    }
    if (walls) {
      for (const wall of walls) {
        const span = projectWall(wall, camPos, this.bins)
        if (span) spans.push(span)
      }
    }
    spans.sort((a, b) => a.near - b.near)
    for (const s of spans) {
      // Slope extrema switch near/far when an endpoint crosses eye height.
      const upper = s.top / (s.top < 0 ? s.near : s.far)
      const lower = s.bottom / (s.bottom < 0 ? s.far : s.near)
      // Inset before merging so roundoff cannot close a hairline gap.
      const ceiling = upper - EPS * (1 + Math.abs(upper))
      const floor = lower + EPS * (1 + Math.abs(lower))
      if (!(floor < ceiling)) continue
      const first = Math.ceil((s.far + EPS) / this.ringWidth) - 1
      const end = Math.floor(s.end - EPS)
      for (let bin = Math.ceil(s.start + EPS); bin < end; bin++) {
        for (let ring = first; ring < this.steps; ring++) {
          const i = ring * this.bins + (bin % this.bins)
          const oldRoof = this.roof[i]!
          const oldBase = this.base[i]!
          // A single interval may only bridge overlapping silhouettes. Keep
          // the higher one across a gap, sacrificing coverage, never safety.
          if (floor <= oldRoof && ceiling >= oldBase) {
            this.base[i] = Math.min(floor, oldBase)
            this.roof[i] = Math.max(ceiling, oldRoof)
          } else if (ceiling > oldRoof) {
            this.base[i] = floor
            this.roof[i] = ceiling
          }
        }
      }
    }
    this.indexSpans()
    this.eye = { x: camPos.x, y: camPos.y, z: camPos.z }
    return this
  }

  // Circular sparse table. Each entry intersects the guaranteed blocked
  // slope intervals of 2^k consecutive bins, wrapping at the azimuth seam.
  private indexSpans() {
    const { bins, terrain, roof, base } = this
    for (let half = 1, out = terrain.length; half * 2 <= bins; half *= 2, out += terrain.length) {
      for (let i = out; i < out + terrain.length; i++) {
        const a = i - terrain.length
        const b = a + half - ((a % bins) + half >= bins ? bins : 0)
        roof[i] = Math.min(roof[a]!, roof[b]!)
        base[i] = Math.max(base[a]!, base[b]!)
      }
    }
  }

  isBoxOccludedByHorizon(boxMin: Point, boxMax: Point, camPos: Point) {
    if (!this.sameEye(camPos)) return false
    const s = project(boxMin, boxMax, camPos, this.bins)
    if (!s) return false
    const ring = Math.min(this.steps, Math.floor((s.near - EPS) / this.ringWidth)) - 1
    if (ring < 0) return false
    const lo = Math.floor(s.start - EPS)
    const hi = Math.floor(s.end + EPS)
    // Two overlapping power-of-two spans cover the query exactly in O(1).
    const level = 31 - Math.clz32(hi - lo + 1)
    const row = level * this.terrain.length + ring * this.bins
    const a = row + (lo % this.bins)
    const b = row + ((hi + 1 - 2 ** level) % this.bins)
    const top = s.top / (s.top < 0 ? s.far : s.near)
    const bottom = s.bottom / (s.bottom < 0 ? s.near : s.far)
    return (
      top + EPS < Math.min(this.roof[a]!, this.roof[b]!) &&
      bottom - EPS > Math.max(this.base[a]!, this.base[b]!)
    )
  }
}

export function buildTerrainHorizon(
  camPos: Point,
  sampleHeight: TerrainSampler,
  options?: HorizonOptions,
) {
  return new HorizonCuller(options).buildTerrainHorizon(camPos, sampleHeight)
}
