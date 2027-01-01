import { type SiteWater, surfaceHeightAt, type TerrainField } from '@pascal-app/core'
import { BufferGeometry, Float32BufferAttribute } from 'three'
import { createSurroundHeight, type ResolvedWaterShore } from './terrain-surround'

const MAX_DEPTH = 24
// Reserve three quarters of each texture axis for the parcel and nearby shelves.
// The outer eighths reach the last terrain ring without sacrificing near-shore detail.
export const INNER_FRACTION = 0.75
export function depthUv(metres: number, inner: number, outer: number) {
  if (inner === outer) return 0.5 + metres / (2 * inner)
  const d = Math.abs(metres)
  const unit =
    Math.min(d / inner, 1) * INNER_FRACTION +
    (Math.max(0, d - inner) / (outer - inner)) * (1 - INNER_FRACTION)
  return 0.5 + Math.sign(metres) * unit * 0.5
}

function depthAxis(min: number, max: number, extended: boolean) {
  const centre = (min + max) / 2,
    half = Math.max(0.5, (max - min) / 2)
  const inner = half + (extended ? 230 : 0),
    outer = half + (extended ? 3000 : 0)
  const count = extended ? 768 : Math.min(256, Math.ceil(half * 2) + 1)
  const samples = Float64Array.from({ length: count }, (_, i) => {
    const u = ((i + 0.5) / count) * 2 - 1,
      d = Math.abs(u)
    const metres = extended
      ? Math.min(1, d / INNER_FRACTION) * inner +
        (Math.max(0, d - INNER_FRACTION) / (1 - INNER_FRACTION)) * (outer - inner)
      : d * inner
    return centre + Math.sign(u) * metres
  })
  const pixel = (world: number) => depthUv(world - centre, inner, outer) * count - 0.5
  return { centre, inner, outer, count, samples, pixel }
}
/** Rasterize the visible triangles at texel centres. Shore depth follows the
 * piecewise planar rendered cliff even between widely spaced outer rings. */
export function bakeCoastalDepth(
  polygon: ReadonlyArray<readonly [number, number]>,
  field: TerrainField | null,
  surround: BufferGeometry | null,
  level: number,
) {
  const xs = polygon.map(([x]) => x),
    zs = polygon.map(([, z]) => z)
  const xAxis = depthAxis(Math.min(...xs), Math.max(...xs), !!surround)
  const zAxis = depthAxis(Math.min(...zs), Math.max(...zs), !!surround)
  const nx = xAxis.count,
    nz = zAxis.count
  const bytes = new Uint8Array(nx * nz).fill(255)
  const encode = (floor: number) =>
    Math.round(255 * Math.min(1, Math.max(0, (level - floor) / MAX_DEPTH)))
  // The surround raster below replaces all off-lot samples in this bounding box.
  const firstX = Math.max(0, Math.ceil(xAxis.pixel(Math.min(...xs)))),
    lastX = Math.min(nx - 1, Math.floor(xAxis.pixel(Math.max(...xs))))
  const firstZ = Math.max(0, Math.ceil(zAxis.pixel(Math.min(...zs)))),
    lastZ = Math.min(nz - 1, Math.floor(zAxis.pixel(Math.max(...zs))))
  for (let j = firstZ; j <= lastZ; j++)
    for (let i = firstX; i <= lastX; i++) {
      bytes[j * nx + i] = encode(
        field ? surfaceHeightAt(field, xAxis.samples[i]!, zAxis.samples[j]!) : -0.05,
      )
    }
  if (surround?.index) {
    const pos = surround.getAttribute('position'),
      indices = surround.index.array
    for (let k = 0; k < indices.length; k += 3) {
      const a = indices[k]!,
        b = indices[k + 1]!,
        c = indices[k + 2]!
      const ax = pos.getX(a),
        az = pos.getZ(a)
      const bx = pos.getX(b),
        bz = pos.getZ(b)
      const cx = pos.getX(c),
        cz = pos.getZ(c)
      const det = (bx - ax) * (cz - az) - (bz - az) * (cx - ax)
      if (Math.abs(det) < 1e-8) continue
      const i0 = Math.max(0, Math.ceil(xAxis.pixel(Math.min(ax, bx, cx)))),
        i1 = Math.min(nx - 1, Math.floor(xAxis.pixel(Math.max(ax, bx, cx))))
      const j0 = Math.max(0, Math.ceil(zAxis.pixel(Math.min(az, bz, cz)))),
        j1 = Math.min(nz - 1, Math.floor(zAxis.pixel(Math.max(az, bz, cz))))
      const ya = pos.getY(a),
        dyb = pos.getY(b) - ya,
        dyc = pos.getY(c) - ya
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          const u =
            ((xAxis.samples[i]! - ax) * (cz - az) - (zAxis.samples[j]! - az) * (cx - ax)) / det
          const v =
            ((bx - ax) * (zAxis.samples[j]! - az) - (bz - az) * (xAxis.samples[i]! - ax)) / det
          if (u >= 0 && v >= 0 && u + v <= 1) bytes[j * nx + i] = encode(ya + u * dyb + v * dyc)
        }
    }
  }
  return {
    cx: xAxis.centre,
    cz: zAxis.centre,
    innerX: xAxis.inner,
    innerZ: zAxis.inner,
    outerX: xAxis.outer,
    outerZ: zAxis.outer,
    nx,
    nz,
    bytes,
    maxDepth: MAX_DEPTH,
  }
}

type XZ = readonly [number, number]

/** The clipped site ocean has no depth sampler on sparse terrain. Put depth
 * on the water vertices instead. Keep the original convex outline (including
 * the island's exact 64 chords), tightening samples only around the lot. */
export function buildOceanGeometry(
  boundary: readonly XZ[],
  polygon: readonly XZ[],
  field: TerrainField | null,
  shore: ResolvedWaterShore,
  water: SiteWater,
) {
  // Snap corners to the same precision as the position attribute. Otherwise
  // a cardinal bearing can split a horizontal chord into two almost-equal rows.
  const outline: XZ[] = boundary.map(([x, z]) => [Math.fround(x), Math.fround(z)])
  const height = createSurroundHeight(shore, water, { surround: 'flat' })
  const { cx, cz, lotRadius } = shore
  const depthAt = (x: number, z: number) => {
    let edgeX = x
    let edgeZ = z
    let distanceSq = Infinity
    let inside = false
    for (let i = 0; i < polygon.length; i++) {
      const [ax, az] = polygon[i]!
      const [bx, bz] = polygon[(i + 1) % polygon.length]!
      const dx = bx - ax,
        dz = bz - az
      if (az > z !== bz > z && x < ax + ((z - az) * dx) / dz) inside = !inside
      const t = Math.max(
        0,
        Math.min(1, ((x - ax) * dx + (z - az) * dz) / Math.max(1e-8, dx * dx + dz * dz)),
      )
      const d = (x - ax - t * dx) ** 2 + (z - az - t * dz) ** 2
      if (d >= distanceSq) continue
      distanceSq = d
      edgeX = ax + t * dx
      edgeZ = az + t * dz
    }
    if (inside)
      return Math.min(MAX_DEPTH, water.levelM - (field ? surfaceHeightAt(field, x, z) : -0.05))
    const edgeY = field ? surfaceHeightAt(field, edgeX, edgeZ) : -0.05
    return Math.min(MAX_DEPTH, water.levelM - height(x, z, Math.sqrt(distanceSq), edgeY))
  }

  const xs = polygon.map(([x]) => x)
  const zs = polygon.map(([, z]) => z)
  // Beyond the detailed shelf the fog hides sub-block relief. Expand the
  // spacing geometrically so the ocean costs the same at any horizon radius.
  const axis = (center: number, span: number) => {
    const n = Math.max(1, Math.min(96, Math.ceil(span / 2)))
    const result = Array.from({ length: 2 * n + 1 }, (_, i) => center + (i / n - 1) * span)
    for (const margin of [5, 12, 22, 38, 62, 100, 175, 300, 540, 920, 1600]) {
      result.push(center + span + margin)
      result.unshift(center - span - margin)
    }
    return result
  }
  const gridX = axis(cx, (Math.max(...xs) - Math.min(...xs)) / 2 || lotRadius)
  const gridZ = axis(cz, (Math.max(...zs) - Math.min(...zs)) / 2 || lotRadius)
  // The actual depth can jump several metres on one cell at a quay. Let
  // white water travel a few metres past that ledge. A separable distance
  // transform widens breakers only. Keep the optical depth unmodified.
  const columns = new Map(gridX.map((x, i) => [x, i]))
  const lines = new Map(gridZ.map((z, j) => [z, j]))
  const shelf = gridZ.map((z) => Float32Array.from(gridX, (x) => depthAt(x, z)))
  const swash = shelf.map((row) => row.map((d) => Math.max(0, d)))
  const spread = (a: number, b: number, step: number) => Math.min(a, b + 0.22 * step)
  for (const row of swash) {
    for (let i = 1; i < row.length; i++)
      row[i] = spread(row[i]!, row[i - 1]!, gridX[i]! - gridX[i - 1]!)
    for (let i = row.length - 2; i >= 0; i--)
      row[i] = spread(row[i]!, row[i + 1]!, gridX[i + 1]! - gridX[i]!)
  }
  for (let i = 0; i < gridX.length; i++) {
    for (let j = 1; j < gridZ.length; j++)
      swash[j]![i] = spread(swash[j]![i]!, swash[j - 1]![i]!, gridZ[j]! - gridZ[j - 1]!)
    for (let j = gridZ.length - 2; j >= 0; j--)
      swash[j]![i] = spread(swash[j]![i]!, swash[j + 1]![i]!, gridZ[j + 1]! - gridZ[j]!)
  }
  const rows = [...gridZ, ...outline.map(([, z]) => z)].sort((a, b) => a - b)
  const positions: number[] = [],
    depths: number[] = [],
    breakers: number[] = [],
    indices: number[] = []
  let previous: number[] = []
  let lastZ = -Infinity
  for (const z of rows) {
    if (z - lastZ < 1e-5) continue
    let left = Infinity,
      right = -Infinity
    for (let i = 0; i < outline.length; i++) {
      const [ax, az] = outline[i]!
      const [bx, bz] = outline[(i + 1) % outline.length]!
      if (z < Math.min(az, bz) || z > Math.max(az, bz) || az === bz) continue
      const x = ax + (bx - ax) * ((z - az) / (bz - az))
      left = Math.min(left, x)
      right = Math.max(right, x)
    }
    if (left > right) continue
    lastZ = z
    let row = [left]
    if (right - left > 1e-5) {
      if (Math.abs(z - cz) <= lotRadius + 360) {
        for (const x of gridX) if (x > left + 1e-5 && x < right - 1e-5) row.push(x)
      }
      row.push(right)
    }
    // A chord and a sampled row can coincide to within floating-point
    // tolerance (e.g. cos(π/2) at the east point of the disc).
    const line = lines.get(z) ?? gridZ.findIndex((sample) => Math.abs(sample - z) < 1e-5)
    const signed = row.map((x) => {
      const col = columns.get(x)
      return line < 0 || col === undefined ? depthAt(x, z) : shelf[line]![col]!
    })
    const profile = signed.map((d) => Math.max(0, d))
    const wash = row.map((x, i) => {
      // Interpolate across zero instead of starting the foam at the first
      // dry vertex. Limit the extrapolation at vertical quays.
      if (signed[i]! < 0) return Math.max(-0.45, signed[i]!)
      const col = columns.get(x)
      return line < 0 || col === undefined ? profile[i]! : swash[line]![col]!
    })
    const base = depths.length
    const kept: number[] = []
    for (let i = 0; i < row.length; i++) {
      const x = row[i]!
      const depth = profile[i]!
      // Compress flat shelves without removing depth discontinuities at rocks.
      if (
        i > 0 &&
        i < row.length - 1 &&
        depth === profile[i - 1] &&
        depth === profile[i + 1] &&
        wash[i] === wash[i - 1] &&
        wash[i] === wash[i + 1] &&
        x - kept[kept.length - 1]! < 16
      )
        continue
      kept.push(x)
      positions.push(x, -z, 0)
      depths.push(depth)
      breakers.push(wash[i]!)
    }
    row = kept
    if (previous.length) {
      let a = 0,
        b = 0
      while (a + 1 < previous.length || b + 1 < row.length) {
        const top = base - previous.length + a,
          bottom = base + b
        // Use the shorter diagonal. A long sliver pulled across a rocky
        // shoreline would interpolate a shallow streak into open water.
        if (
          b + 1 === row.length ||
          (a + 1 < previous.length &&
            Math.abs(previous[a + 1]! - row[b]!) < Math.abs(row[b + 1]! - previous[a]!))
        ) {
          indices.push(top, bottom, top + 1)
          a++
        } else {
          indices.push(top, bottom, bottom + 1)
          b++
        }
      }
    }
    previous = row
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.setAttribute('waterDepth', new Float32BufferAttribute(depths, 1))
  geometry.setAttribute('breakerDepth', new Float32BufferAttribute(breakers, 1))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  return geometry
}
