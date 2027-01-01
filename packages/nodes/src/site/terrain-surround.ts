import {
  type AnyNode,
  isFloorPlate,
  isNativeSlab,
  isNativeWall,
  levelLocalToWorldXZ,
  normalAt,
  type ShoreDirection,
  type SiteEnvironment,
  type SiteNode,
  type SiteSurroundDem,
  type SiteWater as SiteWaterConfig,
  surfaceHeightAt,
  type TerrainField,
} from '@pascal-app/core'
import { BufferAttribute, BufferGeometry, ShapeUtils, Vector2 } from 'three'
import { buildDrapedPolyline } from './terrain-drape'

type Pt = readonly [number, number]

const SHORE_BEARING_DEG: Record<ShoreDirection, number> = {
  north: 0,
  northeast: 45,
  east: 90,
  southeast: 135,
  south: 180,
  southwest: 225,
  west: 270,
  northwest: 315,
}

/** 27 finely-graded radial rings from lot edge (0 m) to horizon fog (2800 m). */
const SURROUND_RING_DISTS = [
  0, 2.5, 6, 11, 18, 27, 39, 54, 74, 98, 128, 165, 210, 265, 330, 405, 490, 585, 695, 825, 980,
  1165, 1385, 1645, 1955, 2340, 2800,
] as const

export type NormalizedWaterMode =
  | 'coast'
  | 'peninsula'
  | 'bay'
  | 'lake'
  | 'river'
  | 'island'
  | 'lot'
  | 'polygon'

export type ResolvedWaterShore = {
  mode: NormalizedWaterMode
  /** Unit XZ vector pointing from land toward open water. */
  dirX: number
  dirZ: number
  /** Projection along `(dirX, dirZ)` where the shoreline crosses `water.levelM`. */
  shoreCoord: number
  /** Lot centre XZ and bounding radius. */
  cx: number
  cz: number
  lotRadius: number
  /** Lake / bay reach across the water (metres). */
  reachM: number
  /** Half-width of a lake basin, bay mouth, or peninsula neck (metres). */
  lakeHalfWidthM: number
  /** River channel width (metres). */
  riverWidthM: number
  /** Typical dry land elevation around the lot perimeter (metres). */
  landBaseY: number
}

type Footprint = { area: number; center: Pt }

function slabFootprint(ring: readonly Pt[]): Footprint | undefined {
  let twiceArea = 0,
    x = 0,
    z = 0
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!
    const b = ring[(i + 1) % ring.length]!
    const cross = a[0] * b[1] - b[0] * a[1]
    twiceArea += cross
    x += (a[0] + b[0]) * cross
    z += (a[1] + b[1]) * cross
  }
  if (Math.abs(twiceArea) < 1e-6) return
  return { area: Math.abs(twiceArea) / 2, center: [x / (3 * twiceArea), z / (3 * twiceArea)] }
}

/** Enclosed floors take precedence over outdoor terraces and approach slabs.
 * Measure in the building frame so turning a building never changes its rank. */
export function resolveTerrainFocus(
  nodes: Readonly<Record<string, AnyNode>>,
  site: Pick<SiteNode, 'children'> | undefined,
  shore: Pick<ResolvedWaterShore, 'cx' | 'cz'>,
): [number, number] {
  let focus: [number, number] = [shore.cx, shore.cz]
  let largest = -1
  for (const id of site?.children ?? []) {
    const building = nodes[id]
    if (building?.type !== 'building') continue
    let floor: Footprint | undefined
    let walls: Footprint | undefined
    let slab: Footprint | undefined
    for (const childId of building.children) {
      const level = nodes[childId]
      if (level?.type !== 'level') continue
      let minX = Infinity,
        minZ = Infinity,
        maxX = -Infinity,
        maxZ = -Infinity
      for (const partId of level.children) {
        const part = nodes[partId]
        if (part && isNativeWall(part)) {
          minX = Math.min(minX, part.start[0], part.end[0])
          minZ = Math.min(minZ, part.start[1], part.end[1])
          maxX = Math.max(maxX, part.start[0], part.end[0])
          maxZ = Math.max(maxZ, part.start[1], part.end[1])
        } else if (part && isNativeSlab(part)) {
          const footprint = slabFootprint(part.polygon)
          if (!footprint) continue
          if (isFloorPlate(part) || part.autoFromWalls) {
            if (!floor || footprint.area > floor.area) floor = footprint
          } else if (!slab || footprint.area > slab.area) slab = footprint
        }
      }
      if (maxX > minX && maxZ > minZ) {
        const area = (maxX - minX) * (maxZ - minZ)
        if (!walls || area > walls.area) {
          walls = { area, center: [(minX + maxX) / 2, (minZ + maxZ) / 2] }
        }
      }
    }
    const footprint = floor ?? walls ?? slab ?? { area: 0, center: [0, 0] as const }
    if (footprint.area > largest) {
      largest = footprint.area
      focus = levelLocalToWorldXZ(building, ...footprint.center)
    }
  }
  return focus
}

function clamp01(t: number): number {
  return Math.max(0, Math.min(1, t))
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (Math.abs(edge1 - edge0) < 1e-6) return x < edge0 ? 0 : 1
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

/** Deterministic 2D hash in [-1, 1] for continuous organic coastal/hillside relief. */
function hash2(ix: number, iz: number): number {
  const n = Math.sin(ix * 127.1 + iz * 311.7) * 43758.5453123
  return (n - Math.floor(n)) * 2 - 1
}

function valueNoise2(x: number, z: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash2(ix, iz)
  const b = hash2(ix + 1, iz)
  const c = hash2(ix, iz + 1)
  const d = hash2(ix + 1, iz + 1)
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uz)
}

function fbm2(x: number, z: number, octaves = 3): number {
  let sum = 0
  let amp = 0.5
  let freq = 1
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise2(x * freq, z * freq) * amp
    freq *= 2.07
    amp *= 0.5
  }
  return sum
}

/** Ridged multifractal noise in [0, 1] for alpine mountain peaks and dramatic crests. */
function ridgedFbm2(x: number, z: number, octaves = 4): number {
  let sum = 0
  let amp = 0.55
  let freq = 1
  let weight = 1
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise2(x * freq, z * freq))
    const ridge = n * n * weight
    weight = clamp01(ridge * 1.6)
    sum += ridge * amp
    freq *= 2.12
    amp *= 0.5
  }
  return clamp01(sum)
}

/** Sample a real wide-area DEM grid bilinearly; returns `{ y, inside }` (0..1 coverage factor). */
function sampleSurroundDemAt(
  dem: SiteSurroundDem,
  x: number,
  z: number,
): { y: number; weight: number } {
  const { origin, spacingM, cols, rows, heights } = dem
  if (cols < 2 || rows < 2 || heights.length < cols * rows) return { y: 0, weight: 0 }
  const gx = (x - origin[0]) / spacingM
  const gz = (z - origin[1]) / spacingM
  const maxC = cols - 1
  const maxR = rows - 1
  // Smooth fade near DEM border so far outer rings transition smoothly to horizon hills/sea.
  const marginX = Math.min(gx, maxC - gx)
  const marginZ = Math.min(gz, maxR - gz)
  const weight = smoothstep(-0.1, 0.75, Math.min(marginX, marginZ))

  const cx = Math.max(0, Math.min(maxC, gx))
  const cz = Math.max(0, Math.min(maxR, gz))
  const c0 = Math.min(maxC - 1, Math.floor(cx))
  const r0 = Math.min(maxR - 1, Math.floor(cz))
  const tx = cx - c0
  const ty = cz - r0
  const at = (r: number, c: number) => heights[r * cols + c] ?? 0
  const top = lerp(at(r0, c0), at(r0, c0 + 1), tx)
  const bottom = lerp(at(r0 + 1, c0), at(r0 + 1, c0 + 1), tx)
  return { y: lerp(top, bottom, ty), weight }
}

function normalizeWaterMode(water: SiteWaterConfig | null | undefined): NormalizedWaterMode {
  if (!water) return 'lot'
  if (water.extent === 'horizon') return 'island'
  if (water.extent) return water.extent
  if (water.polygon && water.polygon.length >= 3) return 'polygon'
  return 'coast'
}

/** Extract clean, deduplicated, CCW-from-+Y perimeter points of the lot or terrain field. */
function extractPerimeter(
  field: TerrainField | null,
  polygon?: ReadonlyArray<Pt> | null,
): [number, number][] {
  let raw: [number, number][] = []
  if (polygon && polygon.length >= 3) {
    if (field) {
      const flat = buildDrapedPolyline({ field, points: polygon, closed: true, lift: 0 }).positions
      for (let i = 0; i + 3 < flat.length; i += 3) {
        raw.push([flat[i]!, flat[i + 2]!])
      }
    } else {
      raw = polygon.map((p) => [p[0], p[1]])
    }
  } else if (field) {
    const x0 = field.origin[0]
    const z0 = field.origin[1]
    const x1 = x0 + Math.max(0, field.cols - 1) * field.spacing
    const z1 = z0 + Math.max(0, field.rows - 1) * field.spacing
    raw = [
      [x0, z0],
      [x0, z1],
      [x1, z1],
      [x1, z0],
    ]
  } else {
    raw = [
      [-15, -15],
      [-15, 15],
      [15, 15],
      [15, -15],
    ]
  }

  const clean: [number, number][] = []
  for (const p of raw) {
    const prev = clean[clean.length - 1]
    if (prev && Math.hypot(p[0] - prev[0], p[1] - prev[1]) < 1e-4) continue
    clean.push(p)
  }
  while (
    clean.length > 3 &&
    Math.hypot(
      clean[0]![0] - clean[clean.length - 1]![0],
      clean[0]![1] - clean[clean.length - 1]![1],
    ) < 1e-4
  ) {
    clean.pop()
  }
  if (clean.length < 3) return clean

  // Subdivide perimeter into ~240–280 finely spaced vertices for crisp shorelines & smooth outer rings.
  let perimeter = 0
  for (let i = 0; i < clean.length; i++) {
    const a = clean[i]!
    const b = clean[(i + 1) % clean.length]!
    perimeter += Math.hypot(b[0] - a[0], b[1] - a[1])
  }
  const targetStep = Math.max(0.1, Math.min(perimeter / 96, Math.max(2.5, perimeter / 260)))
  const dense: [number, number][] = []
  for (let i = 0; i < clean.length; i++) {
    const a = clean[i]!
    const b = clean[(i + 1) % clean.length]!
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1])
    const steps = Math.max(1, Math.round(segLen / targetStep))
    for (let s = 0; s < steps; s++) {
      const t = s / steps
      dense.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
    }
  }

  // Ensure CCW winding when viewed from +Y (in Three.js XZ, signedArea2 < 0).
  let signedArea2 = 0
  for (let i = 0; i < dense.length; i++) {
    const a = dense[i]!
    const b = dense[(i + 1) % dense.length]!
    signedArea2 += a[0] * b[1] - b[0] * a[1]
  }
  if (signedArea2 > 0) dense.reverse()
  return dense
}

/**
 * Shared shoreline / water-basin frame resolver used by BOTH `<TerrainSurround />` and
 * `<SiteWater />` so coastlines, peninsulas, bays, lakes, and rivers align seamlessly.
 */
export function resolveWaterShore(
  field: TerrainField | null,
  polygon?: ReadonlyArray<Pt> | null,
  water?: SiteWaterConfig | null,
): ResolvedWaterShore {
  const pts: [number, number][] =
    polygon && polygon.length >= 3
      ? polygon.map((p) => [p[0], p[1]])
      : field
        ? [
            [field.origin[0], field.origin[1]],
            [field.origin[0] + (field.cols - 1) * field.spacing, field.origin[1]],
            [
              field.origin[0] + (field.cols - 1) * field.spacing,
              field.origin[1] + (field.rows - 1) * field.spacing,
            ],
            [field.origin[0], field.origin[1] + (field.rows - 1) * field.spacing],
          ]
        : [
            [-15, -15],
            [15, -15],
            [15, 15],
            [-15, 15],
          ]

  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const [x, z] of pts) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  const cx = (minX + maxX) / 2
  const cz = (minZ + maxZ) / 2
  const lotRadius = Math.max(15, Math.hypot(maxX - minX, maxZ - minZ) / 2)
  const mode = normalizeWaterMode(water)

  const ring = field ? extractPerimeter(field, polygon) : pts
  const heights = ring.map(([x, z]) => (field ? surfaceHeightAt(field, x, z) : -0.05))
  const levelM = water?.levelM ?? 0

  const dryHeights = (water ? heights.filter((h) => h >= levelM) : heights)
    .slice()
    .sort((a, b) => a - b)
  const landBaseY =
    dryHeights.length > 0
      ? dryHeights[Math.floor(dryHeights.length * 0.5)]!
      : heights.length > 0
        ? heights[Math.floor(heights.length * 0.5)]!
        : 0

  let dirX = 0
  let dirZ = 1
  if (water?.azimuthDeg !== undefined) {
    const rad = (water.azimuthDeg * Math.PI) / 180
    dirX = Math.sin(rad)
    dirZ = -Math.cos(rad)
  } else if (water?.shoreDirection !== undefined) {
    const rad = (SHORE_BEARING_DEG[water.shoreDirection] * Math.PI) / 180
    dirX = Math.sin(rad)
    dirZ = -Math.cos(rad)
  } else if (water && field) {
    let wetX = 0
    let wetZ = 0
    let wetN = 0
    let dryX = 0
    let dryZ = 0
    let dryN = 0
    for (let i = 0; i < ring.length; i++) {
      const [x, z] = ring[i]!
      if (heights[i]! < levelM) {
        wetX += x
        wetZ += z
        wetN += 1
      } else {
        dryX += x
        dryZ += z
        dryN += 1
      }
    }
    if (wetN > 0 && dryN > 0) {
      const dx = wetX / wetN - dryX / dryN
      const dz = wetZ / wetN - dryZ / dryN
      const len = Math.hypot(dx, dz)
      if (len > 1) {
        dirX = dx / len
        dirZ = dz / len
      }
    } else if (ring.length >= 3) {
      let lowX = 0
      let lowZ = 0
      let lowN = 0
      const sorted = heights.slice().sort((a, b) => a - b)
      const q25 = sorted[Math.floor(sorted.length * 0.25)] ?? landBaseY
      for (let i = 0; i < ring.length; i++) {
        if (heights[i]! <= q25 + 0.2) {
          lowX += ring[i]![0]
          lowZ += ring[i]![1]
          lowN += 1
        }
      }
      if (lowN > 0) {
        const dx = lowX / lowN - cx
        const dz = lowZ / lowN - cz
        const len = Math.hypot(dx, dz)
        if (len > 1) {
          dirX = dx / len
          dirZ = dz / len
        }
      }
    }
  }

  const centerDot = cx * dirX + cz * dirZ
  let shoreCoord = centerDot + lotRadius * 0.45
  if (water?.shoreOffsetM !== undefined) {
    shoreCoord = centerDot + water.shoreOffsetM
  } else if (water && ring.length >= 3) {
    const crossings: number[] = []
    let maxDot = -Infinity
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!
      const b = ring[(i + 1) % ring.length]!
      const ha = heights[i]!
      const hb = heights[(i + 1) % ring.length]!
      const dotA = a[0] * dirX + a[1] * dirZ
      if (dotA > maxDot) maxDot = dotA
      if ((ha - levelM) * (hb - levelM) <= 0 && Math.abs(hb - ha) > 1e-4) {
        const t = clamp01((levelM - ha) / (hb - ha))
        const px = lerp(a[0], b[0], t)
        const pz = lerp(a[1], b[1], t)
        crossings.push(px * dirX + pz * dirZ)
      }
    }
    if (crossings.length > 0) {
      shoreCoord = crossings.reduce((s, v) => s + v, 0) / crossings.length
    } else if (Number.isFinite(maxDot)) {
      shoreCoord = maxDot + (mode === 'river' ? 14 : 24)
    }
  }

  const reachM = water?.reachM ?? 450
  const lakeHalfWidthM = water?.widthM
    ? water.widthM * 0.5
    : mode === 'bay'
      ? Math.max(lotRadius * 1.4, reachM * 0.48)
      : mode === 'peninsula'
        ? Math.max(lotRadius * 0.85, 75)
        : Math.max(lotRadius * 2.2, reachM * 0.85)
  const riverWidthM = water?.widthM ?? 65

  return {
    mode,
    dirX,
    dirZ,
    shoreCoord,
    cx,
    cz,
    lotRadius,
    reachM,
    lakeHalfWidthM,
    riverWidthM,
    landBaseY,
  }
}

/** Compute procedural land elevation offset (above `landBaseY`) according to the chosen horizon surround profile. */
function proceduralLandRelief(
  profile: string,
  x: number,
  z: number,
  d: number,
  horizonCalm: number,
  reliefOverride?: number,
): number {
  const ramp = smoothstep(0, 145, d) * horizonCalm
  if (profile === 'flat') return 0
  if (profile === 'mountain') {
    const amp = reliefOverride ?? 155
    const range = ridgedFbm2(x * 0.0018, z * 0.0018, 4)
    const foothills = (fbm2(x * 0.0055, z * 0.0055, 3) * 0.5 + 0.5) * 0.25
    const farBoost = smoothstep(140, 750, d)
    return (range * amp * (0.28 + 0.72 * farBoost) + foothills * amp * 0.22) * ramp
  }
  if (profile === 'canyon') {
    const amp = reliefOverride ?? 62
    const raw = (fbm2(x * 0.0026, z * 0.0026, 3) * 0.5 + 0.5) * amp
    // Stepped desert mesas / stratified plateaus.
    const step = Math.max(10, amp / 4)
    const band = Math.floor(raw / step)
    const frac = (raw - band * step) / step
    const terraced = (band + smoothstep(0.68, 0.94, frac)) * step
    const detail = fbm2(x * 0.014, z * 0.014, 2) * 3.5
    return (terraced - amp * 0.25 + detail) * ramp
  }
  // 'hills' / 'auto' default: rolling natural countryside hills.
  const amp = reliefOverride ?? 26
  const scale = amp / 26
  return (fbm2(x * 0.0042, z * 0.0042, 3) * 26 + fbm2(x * 0.014, z * 0.014, 2) * 6) * scale * ramp
}

/**
 * Build a seamless radial apron mesh extending from the lot's exact perimeter out to
 * the horizon (~2800 m), with concentric outer rings and support for:
 * - Water geographies: `coast`, `peninsula`, `bay`, `lake`, `river`, `island`, `polygon`, `lot`
 * - Shore styles: `cliff`, `beach`, `bank`, `auto`
 * - Horizon topography: `real-dem` (true satellite terrain), `flat`, `hills`, `mountain`, `canyon`
 */
export function buildTerrainSurroundGeometry(
  field: TerrainField | null,
  polygon?: ReadonlyArray<Pt> | null,
  water?: SiteWaterConfig | null,
  environment?: SiteEnvironment | null,
): BufferGeometry | null {
  const edge = extractPerimeter(field, polygon)
  const heights = edge.map(([x, z]) => (field ? surfaceHeightAt(field, x, z) : -0.05))
  const flatSpan = Math.min(
    4,
    edge.reduce((sum, [x, z], i) => {
      const [nx, nz] = edge[(i + 1) % edge.length]!
      return sum + Math.hypot(nx - x, nz - z)
    }, 0) / 96,
  )
  let last = 0
  const ring = edge.filter(([x, z], i) => {
    if (i === 0 || i === edge.length - 1) return true
    const [ax, az] = edge[last]!,
      [bx, bz] = edge[i + 1]!
    const dx = bx - ax,
      dz = bz - az,
      span = Math.hypot(dx, dz)
    const t = ((x - ax) * dx + (z - az) * dz) / Math.max(span * span, 1e-8)
    if (
      span < flatSpan &&
      Math.abs((x - ax) * dz - (z - az) * dx) < 1e-5 &&
      Math.abs(heights[i]! - lerp(heights[last]!, heights[i + 1]!, t)) < 1e-5
    )
      return false
    last = i
    return true
  })
  const count = ring.length
  if (count < 3) return null

  const shore = resolveWaterShore(field, polygon, water)
  const numRings = SURROUND_RING_DISTS.length

  const edgeHeights = ring.map(([x, z]) => (field ? surfaceHeightAt(field, x, z) : -0.05))

  // Unwrap azimuths clockwise in XZ (CCW viewed from above).
  const r0s = new Float64Array(count)
  const unwrappedThetas = new Float64Array(count)
  const ux0 = new Float64Array(count)
  const uz0 = new Float64Array(count)
  let starShaped = true
  for (let i = 0; i < count; i++) {
    const dx = ring[i]![0] - shore.cx
    const dz = ring[i]![1] - shore.cz
    const r = Math.hypot(dx, dz) || 1
    r0s[i] = r
    ux0[i] = dx / r
    uz0[i] = dz / r
    const rawTheta = Math.atan2(dz, dx)
    if (i === 0) {
      unwrappedThetas[0] = rawTheta
    } else {
      let delta = rawTheta - unwrappedThetas[i - 1]!
      while (delta > Math.PI) delta -= Math.PI * 2
      while (delta < -Math.PI) delta += Math.PI * 2
      if (delta > 1e-6) starShaped = false
      unwrappedThetas[i] = unwrappedThetas[i - 1]! + delta
    }
  }
  if (!starShaped || unwrappedThetas[count - 1]! < unwrappedThetas[0]! - 2 * Math.PI) {
    // Radial strips fold across reentrant boundaries. Fill the narrow frame
    // between the property and its box, then continue outward from the box.
    const xs = ring.map((p) => p[0]),
      zs = ring.map((p) => p[1])
    const x0 = Math.min(...xs) - 2,
      x1 = Math.max(...xs) + 2
    const z0 = Math.min(...zs) - 2,
      z1 = Math.max(...zs) + 2
    const box: Pt[] = [
      [x0, z0],
      [x0, z1],
      [x1, z1],
      [x1, z0],
    ]
    const apron = buildTerrainSurroundGeometry(field, box, water, environment)
    if (!apron) return null
    const pos = apron.getAttribute('position'),
      uv = apron.getAttribute('uv')
    const outline = Array.from(
      { length: apron.userData.perimeterCount },
      (_, i) => new Vector2(pos.getX(i), pos.getZ(i)),
    )
    const faces = ShapeUtils.triangulateShape(outline, [ring.map(([x, z]) => new Vector2(x, z))])
    const frameIndex = (i: number) => (i < outline.length ? i : pos.count + i - outline.length)
    const verts = new Float32Array((pos.count + count) * 3)
    const coords = new Float32Array((pos.count + count) * 2)
    verts.set(pos.array)
    coords.set(uv.array)
    for (let i = 0; i < count; i++) {
      const [x, z] = ring[i]!
      verts.set([x, edgeHeights[i]!, z], (pos.count + i) * 3)
      coords.set([x * 0.05, z * 0.05], (pos.count + i) * 2)
    }
    const idx = Array.from(apron.index!.array)
    for (const [a, b, c] of faces) idx.push(frameIndex(c!), frameIndex(b!), frameIndex(a!))
    apron.setAttribute('position', new BufferAttribute(verts, 3))
    apron.setAttribute('uv', new BufferAttribute(coords, 2))
    apron.deleteAttribute('normal')
    apron.setIndex(idx)
    apron.computeVertexNormals()
    apron.computeBoundingSphere()
    return apron
  }
  // Keep the entire draped boundary. On dense surveys, drop redundant rays only
  // *outside* the parcel. Retain every bend until the strip becomes circular.
  const circleEnd = Math.min(1150, shore.lotRadius * 1.65)
  const rows: number[][] = []
  let vertexCount = 0
  for (const d of SURROUND_RING_DISTS) {
    const row: number[] = []
    const angularStep = d < circleEnd ? 0 : d > 1000 ? 0.039 : 0.022
    for (let i = 0; i < count; i++) {
      if (count > 300 && d > 0 && i > 0 && i < count - 1) {
        const last = row[row.length - 1]!
        if (angularStep > 0) {
          const waterProjection =
            (ux0[i]! * shore.dirX + uz0[i]! * shore.dirZ) * (d + shore.lotRadius)
          const crossing = shore.shoreCoord - shore.cx * shore.dirX - shore.cz * shore.dirZ
          const atCoast = shore.mode === 'coast' && Math.abs(waterProjection - crossing) < 185
          if (unwrappedThetas[last]! - unwrappedThetas[i]! < angularStep * (atCoast ? 0.35 : 1))
            continue
        } else {
          const [ax, az] = ring[last]!
          const [x, z] = ring[i]!
          const [bx, bz] = ring[i + 1]!
          const collinear = Math.abs((x - ax) * (bz - az) - (z - az) * (bx - ax)) < 1e-5
          if (collinear && Math.hypot(x - ax, z - az) < Math.min(18, 3 + d * 0.09)) continue
        }
      }
      row.push(i)
    }
    rows.push(row)
    vertexCount += row.length
  }
  const positions = new Float32Array(vertexCount * 3)
  const uvs = new Float32Array(vertexCount * 2)
  let vi = 0

  const height = createSurroundHeight(shore, water, environment)
  for (let k = 0; k < numRings; k++) {
    const d = SURROUND_RING_DISTS[k]!
    const circleT = smoothstep(0, circleEnd, d)
    for (const i of rows[k]!) {
      const [rx, rz] = ring[i]!
      let x = rx
      let z = rz
      if (k > 0) {
        // A fixed azimuth avoids twisting and folding when the survey samples
        // one street much more densely than its opposite shore.
        const radius = lerp(r0s[i]!, shore.lotRadius, circleT) + d
        x = shore.cx + ux0[i]! * radius
        z = shore.cz + uz0[i]! * radius
      }

      const y = height(x, z, d, edgeHeights[i]!)
      positions[vi * 3] = x
      positions[vi * 3 + 1] = y
      positions[vi * 3 + 2] = z
      uvs[vi * 2] = x * 0.05
      uvs[vi * 2 + 1] = z * 0.05
      vi++
    }
  }

  // Stitch by the original perimeter index so unequal rings share every edge.
  const indices = new (vertexCount > 65535 ? Uint32Array : Uint16Array)(
    (vertexCount * 2 - count - rows[numRings - 1]!.length) * 3,
  )
  let ptr = 0
  let start = 0
  for (let k = 1; k < numRings; k++) {
    const inner = rows[k - 1]!
    const outer = rows[k]!
    const next = start + inner.length
    let a = 0
    let b = 0
    while (a < inner.length || b < outer.length) {
      indices[ptr++] = start + (a % inner.length)
      indices[ptr++] = next + (b % outer.length)
      if (
        b === outer.length ||
        (a < inner.length && (inner[a + 1] ?? count) <= (outer[b + 1] ?? count))
      ) {
        indices[ptr++] = start + (++a % inner.length)
      } else {
        indices[ptr++] = next + (++b % outer.length)
      }
    }
    start = next
  }

  const geometry = new BufferGeometry()
  geometry.userData.perimeterCount = count
  geometry.setAttribute('position', new BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new BufferAttribute(uvs, 2))
  geometry.setIndex(new BufferAttribute(indices, 1))
  geometry.computeVertexNormals()
  // Use the survey's central differences on both sides of the join.
  // One-sided apron normals otherwise draw a straight lighting crease.
  if (field) {
    const normals = geometry.getAttribute('normal')
    for (let i = 0; i < count; i++) normals.setXYZ(i, ...normalAt(field, ...ring[i]!))
  }
  geometry.computeBoundingSphere()
  return geometry
}

/**
 * Eases a valley by the water to a floor just over its level. The sheets end a little way inland,
 * so ground under the level there would show their straight edge.
 */
function dryLandY(landY: number, levelM: number): number {
  const ease = 2
  const over = landY - (levelM + 1 + ease)
  return over >= 0 ? landY : levelM + 1 + ease * Math.exp(over / ease)
}

/** Shared off-lot height field. The mesh, shelf and skyline use the same
 * coastline, DEM blend and relief at a given distance from the parcel. */
export function createSurroundHeight(
  shore: ResolvedWaterShore,
  water?: SiteWaterConfig | null,
  environment?: SiteEnvironment | null,
) {
  const levelM = water?.levelM ?? 0
  const shoreStyle = water?.shoreStyle ?? 'auto'
  const requestedSurround: string = environment?.surround ?? 'auto'
  const surroundDem = environment?.surroundDem
  const useRealDem =
    surroundDem !== undefined && (requestedSurround === 'real-dem' || requestedSurround === 'auto')
  const fallbackProfile: string =
    requestedSurround === 'real-dem' || requestedSurround === 'auto' ? 'hills' : requestedSurround
  const reliefOverride = environment?.reliefM

  return (x: number, z: number, d: number, edgeY = shore.landBaseY) => {
    if (d <= 0) return edgeY
    const blendFromEdge = smoothstep(0, useRealDem ? 36 : 58, d)
    const horizonCalm = 1 - smoothstep(1250, 2650, d)
    // Distance-adapted shoreline transition span prevents steep drops from stair-stepping across
    // coarse outer rings while keeping cliffs crisp near the lot.
    const baseEdgeSpan =
      shoreStyle === 'beach' ? 62 : shoreStyle === 'cliff' ? 20 : shoreStyle === 'bank' ? 36 : 28
    const edgeSpan = Math.max(baseEdgeSpan, d * 0.082)

    const landRelief = proceduralLandRelief(fallbackProfile, x, z, d, horizonCalm, reliefOverride)
    const baseLandY =
      water && shore.mode !== 'lot' && shore.mode !== 'polygon'
        ? Math.max(levelM + (shoreStyle === 'beach' ? 3 : 6), shore.landBaseY)
        : shore.landBaseY

    let proceduralY = baseLandY + landRelief

    if (water && shore.mode !== 'lot' && shore.mode !== 'polygon') {
      const along = x * shore.dirX + z * shore.dirZ - shore.shoreCoord
      const perp = -(x - shore.cx) * shore.dirZ + (z - shore.cz) * shore.dirX
      const meanderFade = smoothstep(0, 80, d)

      if (shore.mode === 'coast') {
        // Filter short coves before the coarse outer rings undersample them.
        const detail = 1 - smoothstep(180, 820, d)
        const meander =
          (fbm2(perp * 0.002, 1.7, 2) * 56 + fbm2(perp * 0.009, 4.3, 2) * 18 * detail) * meanderFade
        const s = along + meander
        const seaMask = smoothstep(-edgeSpan * 0.65, edgeSpan * 0.95, s)
        const inlandRise =
          fallbackProfile === 'flat'
            ? 0
            : smoothstep(-10, -320, s) * (reliefOverride ?? 36) * horizonCalm
        const landY = dryLandY(baseLandY + inlandRise + landRelief, levelM)
        const seaBedY = levelM - 11 - smoothstep(edgeSpan, 380, s) * 14
        proceduralY = lerp(landY, seaBedY, seaMask)
      } else if (shore.mode === 'peninsula') {
        // Promontory jutting into open ocean on 3 sides (front + left + right), connected to
        // mainland hills behind (-along) via a natural curving isthmus.
        const neckHalfW = shore.lakeHalfWidthM
        const meander =
          (fbm2(along * 0.0045, 2.3, 3) * 32 + fbm2(perp * 0.0055, 6.1, 2) * 24) * meanderFade
        // Signed distance outside the peninsula land mass (> 0 means open ocean).
        const tipDist = along + meander * 0.55
        const neckFlare = smoothstep(-80, -680, along) * 950
        const sideDist = Math.abs(perp + meander * 0.5) - (neckHalfW + neckFlare)
        const outsidePeninsula = Math.max(tipDist, sideDist)
        const seaMask = smoothstep(-edgeSpan * 0.6, edgeSpan * 0.95, outsidePeninsula)
        const inlandRise =
          fallbackProfile === 'flat'
            ? 0
            : smoothstep(-60, -450, along) * (reliefOverride ?? 42) * horizonCalm
        const landY = dryLandY(baseLandY + inlandRise + landRelief, levelM)
        const seaBedY = levelM - 12 - smoothstep(edgeSpan, 420, outsidePeninsula) * 14
        proceduralY = lerp(landY, seaBedY, seaMask)
      } else if (shore.mode === 'bay') {
        // Sheltered cove / fjord: water ahead inside two curving headlands wrapping forward on
        // left and right out to `reachM`, opening to ocean beyond.
        const bayHalfW = shore.lakeHalfWidthM
        const meander =
          (fbm2(along * 0.0045, 5.1, 3) * 34 + fbm2(perp * 0.0042, 8.7, 2) * 28) * meanderFade
        const mouthFlare = smoothstep(shore.reachM * 0.55, shore.reachM * 1.15, along) * 1400
        const inFront = smoothstep(-edgeSpan * 0.55, edgeSpan * 0.85, along + meander * 0.45)
        const insideArms =
          1 -
          smoothstep(
            bayHalfW + mouthFlare - edgeSpan * 0.65,
            bayHalfW + mouthFlare + edgeSpan * 0.85,
            Math.abs(perp + meander * 0.45),
          )
        const openSea = smoothstep(
          shore.reachM - edgeSpan,
          shore.reachM + edgeSpan * 1.6,
          along + meander * 0.4,
        )
        const seaMask = Math.max(inFront * insideArms, openSea)
        const armBoost =
          fallbackProfile === 'flat'
            ? 0
            : smoothstep(bayHalfW * 0.7, bayHalfW * 1.6, Math.abs(perp)) *
              (1 - openSea) *
              28 *
              horizonCalm
        const landY = dryLandY(baseLandY + armBoost + landRelief, levelM)
        const seaBedY = levelM - 11 - smoothstep(edgeSpan, 340, along) * 10
        proceduralY = lerp(landY, seaBedY, seaMask)
      } else if (shore.mode === 'lake') {
        const meander =
          (fbm2(perp * 0.0042, 3.1, 3) * 42 + fbm2(along * 0.0042, 7.2, 3) * 30) * meanderFade
        const inFront = smoothstep(-edgeSpan * 0.5, edgeSpan * 0.75, along + meander * 0.45)
        const beforeFar =
          1 -
          smoothstep(shore.reachM - edgeSpan * 0.9, shore.reachM + edgeSpan * 1.1, along + meander)
        const withinBanks =
          1 -
          smoothstep(
            shore.lakeHalfWidthM * 0.78 - edgeSpan * 0.5,
            shore.lakeHalfWidthM * 1.08 + edgeSpan * 0.7,
            Math.abs(perp) + meander * 0.65,
          )
        const lakeMask = inFront * beforeFar * withinBanks
        const farHills =
          fallbackProfile === 'flat'
            ? 0
            : smoothstep(shore.reachM, shore.reachM + 260, along) *
              (reliefOverride ?? 38) *
              horizonCalm
        const landY = dryLandY(baseLandY + farHills + landRelief, levelM)
        const lakeBedY = levelM - 9
        proceduralY = lerp(landY, lakeBedY, lakeMask)
      } else if (shore.mode === 'river') {
        // Continuous meandering river flowing perpendicular to shoreDirection (left↔right to
        // the horizon), with opposite riverbank rising smoothly back into land/hills.
        const riverMeander =
          (fbm2(perp * 0.0022, 1.9, 3) * 75 + fbm2(perp * 0.0075, 5.4, 2) * 18) *
          smoothstep(0, 140, Math.abs(perp))
        const riverCenter = shore.riverWidthM * 0.5 + riverMeander
        const distFromChannel = Math.abs(along - riverCenter) - shore.riverWidthM * 0.5
        const bankSpan = Math.max(12, Math.min(edgeSpan * 0.65, shore.riverWidthM * 0.45))
        const riverMask = 1 - smoothstep(-bankSpan * 0.35, bankSpan, distFromChannel)
        const farBankRise =
          fallbackProfile === 'flat'
            ? 0
            : smoothstep(shore.riverWidthM, shore.riverWidthM + 260, along - riverMeander) *
              (reliefOverride ?? 24) *
              horizonCalm
        const landY = dryLandY(baseLandY + farBankRise + landRelief, levelM)
        const riverBedY = levelM - 6
        proceduralY = lerp(landY, riverBedY, riverMask)
      } else {
        // Island (360° sea): gentle organic coastal drop into surrounding seabed.
        const cove = fbm2(x * 0.011, z * 0.011, 3) * 24 * smoothstep(0, 35, d)
        const drop = smoothstep(3, Math.max(58, baseEdgeSpan * 1.4), d + cove)
        proceduralY = lerp(edgeY, levelM - 14, drop)
      }
    }

    // If real wide-area satellite DEM was captured from `lot_from_address`, blend it directly
    // over its ±900 m footprint so real mountains & real coastlines match the actual site!
    if (useRealDem && surroundDem) {
      const dem = sampleSurroundDemAt(surroundDem, x, z)
      let realY = dem.y
      // When coastal water sits at sea level, push ocean-flat DEM points gently beneath the
      // water plane so Z-fighting never occurs on the ocean surface.
      if (water && realY <= levelM + 0.65) {
        realY = Math.min(realY, levelM - 4.5)
      }
      // When a ray exits the real-DEM boundary over open water (`dem.y <= levelM + 1.2`),
      // keep the far horizon cleanly submerged so procedural hills never emerge as a phantom
      // distant island out in the ocean.
      const farY = water && dem.y <= levelM + 1.2 ? Math.min(proceduralY, levelM - 8) : proceduralY
      const combined = lerp(farY, realY, dem.weight)
      return lerp(edgeY, combined, blendFromEdge)
    }
    return lerp(edgeY, proceduralY, blendFromEdge)
  }
}
