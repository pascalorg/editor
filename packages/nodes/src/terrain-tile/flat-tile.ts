import {
  boxCrossesTerrainBreak,
  containsPoint,
  heightAt,
  normalAt,
  type Ring,
  type SiteWater as SiteWaterConfig,
  type TerrainField,
  terrainBreakSideAt,
} from '@pascal-app/core'
import type { TerrainMeshBuffers } from '../site/terrain-geometry'
import { resolveWaterShore } from '../site/terrain-surround'

export function holesOverlapTile(
  holes: readonly Ring[],
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  pad: number,
): boolean {
  const minX = x0 - pad
  const minZ = z0 - pad
  const maxX = x1 + pad
  const maxZ = z1 + pad
  for (const ring of holes) {
    if (ring.length === 0) continue
    let rMinX = Number.POSITIVE_INFINITY
    let rMaxX = Number.NEGATIVE_INFINITY
    let rMinZ = Number.POSITIVE_INFINITY
    let rMaxZ = Number.NEGATIVE_INFINITY
    for (const [x, z] of ring) {
      if (x < rMinX) rMinX = x
      if (x > rMaxX) rMaxX = x
      if (z < rMinZ) rMinZ = z
      if (z > rMaxZ) rMaxZ = z
    }
    if (rMaxX >= minX && rMinX <= maxX && rMaxZ >= minZ && rMinZ <= maxZ) {
      return true
    }
  }
  return false
}

export function breaksClearOfTile(
  field: TerrainField,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  reach: number,
): boolean {
  const breaks = field.terrainBreaks
  if (!breaks?.length) return true
  for (const edge of breaks) {
    if (boxCrossesTerrainBreak(edge, x0 - reach, z0 - reach, x1 + reach, z1 + reach)) {
      return false
    }
    const side = terrainBreakSideAt(edge, x0, z0)
    if (
      terrainBreakSideAt(edge, x1, z0) !== side ||
      terrainBreakSideAt(edge, x0, z1) !== side ||
      terrainBreakSideAt(edge, x1, z1) !== side
    ) {
      return false
    }
    if (edge[side] !== 'ground') return false
  }
  return true
}

export function isExactFlatTileWithFlatHalo(
  grid: TerrainField,
  field: TerrainField,
  x0: number,
  z0: number,
): number | null {
  const { cols, rows, spacing, heights } = grid
  if (cols < 2 || rows < 2 || heights.length !== cols * rows) return null
  const firstSample = heights[0] ?? 0
  for (let i = 1; i < heights.length; i++) {
    if (heights[i] !== firstSample) return null
  }

  const eps = 1e-6
  const y0 = heightAt(field, x0, z0)
  if (Math.abs(y0 - firstSample * grid.step) > eps) return null

  const x1 = x0 + (cols - 1) * spacing
  const z1 = z0 + (rows - 1) * spacing

  if (field.readStoredHeightAt) {
    // When ramp grading is present, verify every interior sample as well as the 1-cell halo so
    // an isolated interior ramp corridor never collapses to a flat quad.
    for (let r = -1; r <= rows; r++) {
      const z = z0 + r * spacing
      for (let c = -1; c <= cols; c++) {
        const x = x0 + c * spacing
        if (Math.abs(heightAt(field, x, z) - y0) > eps) return null
      }
    }
  } else {
    // Check perimeter strips (`r in {-1, 0, rows-1, rows}` or `c in {-1, 0, cols-1, cols}`) + center.
    for (let c = -1; c <= cols; c++) {
      const x = x0 + c * spacing
      if (
        Math.abs(heightAt(field, x, z0 - spacing) - y0) > eps ||
        Math.abs(heightAt(field, x, z0) - y0) > eps ||
        Math.abs(heightAt(field, x, z1) - y0) > eps ||
        Math.abs(heightAt(field, x, z1 + spacing) - y0) > eps
      ) {
        return null
      }
    }
    for (let r = 1; r < rows - 1; r++) {
      const z = z0 + r * spacing
      if (
        Math.abs(heightAt(field, x0 - spacing, z) - y0) > eps ||
        Math.abs(heightAt(field, x0, z) - y0) > eps ||
        Math.abs(heightAt(field, x1, z) - y0) > eps ||
        Math.abs(heightAt(field, x1 + spacing, z) - y0) > eps
      ) {
        return null
      }
    }
    const cxMid = x0 + Math.floor(cols / 2) * spacing
    const czMid = z0 + Math.floor(rows / 2) * spacing
    if (Math.abs(heightAt(field, cxMid, czMid) - y0) > eps) return null
  }

  for (const [cx, cz] of [
    [x0, z0],
    [x1, z0],
    [x0, z1],
    [x1, z1],
  ] as const) {
    const [nx, , nz] = normalAt(field, cx, cz)
    if (Math.abs(nx) > eps || Math.abs(nz) > eps) return null
  }
  return y0
}

function segmentIntersectsOpenRect(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  rx0: number,
  rz0: number,
  rx1: number,
  rz1: number,
): boolean {
  const dx = bx - ax
  const dz = bz - az
  let t0 = 0
  let t1 = 1
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0
    const r = q / p
    if (p < 0) {
      if (r >= t1) return false
      if (r > t0) t0 = r
    } else {
      if (r <= t0) return false
      if (r < t1) t1 = r
    }
    return true
  }
  return (
    clip(-dx, ax - rx0) &&
    clip(dx, rx1 - ax) &&
    clip(-dz, az - rz0) &&
    clip(dz, rz1 - az) &&
    t0 < t1
  )
}

/**
 * Exact rectangle-in-polygon containment check: all 4 corners + center lie inside/on the ring,
 * no ring vertex lies strictly inside the open interior `(x0 + eps, x1 - eps) × (z0 + eps, z1 - eps)`,
 * and no ring edge clips the open interior (`t0 < t1` within `[0, 1]`).
 */
export function isRectContainedInPolygon(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  ring: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (ring.length < 3) return false
  const minX = Math.min(x0, x1)
  const maxX = Math.max(x0, x1)
  const minZ = Math.min(z0, z1)
  const maxZ = Math.max(z0, z1)
  const outer = ring.map(([x, z]): [number, number] => [x, z])
  const poly = [{ outer, holes: [] }]
  if (
    !containsPoint(poly, [minX, minZ]) ||
    !containsPoint(poly, [maxX, minZ]) ||
    !containsPoint(poly, [minX, maxZ]) ||
    !containsPoint(poly, [maxX, maxZ]) ||
    !containsPoint(poly, [(minX + maxX) * 0.5, (minZ + maxZ) * 0.5])
  ) {
    return false
  }
  const eps = 1e-6
  const ix0 = minX + eps
  const ix1 = maxX - eps
  const iz0 = minZ + eps
  const iz1 = maxZ - eps
  if (ix0 >= ix1 || iz0 >= iz1) return true
  for (let i = 0; i < outer.length; i++) {
    const [vx, vz] = outer[i]!
    if (vx > ix0 && vx < ix1 && vz > iz0 && vz < iz1) {
      return false
    }
    const [nx, nz] = outer[(i + 1) % outer.length]!
    if (segmentIntersectsOpenRect(vx, vz, nx, nz, ix0, iz0, ix1, iz1)) {
      return false
    }
  }
  return true
}

export type WaterContainmentOptions = {
  daylight?: boolean
  fadeBounds?: { cx: number; cz: number; radius: number } | null
}

/**
 * True when a flat horizontal tile at `(x0..x1, z0..z1, y)` sits strictly below `water.levelM`
 * inside the active water body's XZ footprint (`polygon`, `lot`, `lake`, `river`, `coast`, etc.).
 */
export function isFlatTileSubmergedByWater(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  flatY: number,
  water: SiteWaterConfig | undefined,
  field: TerrainField | null | undefined,
  polygon?: ReadonlyArray<readonly [number, number]> | null,
  options?: WaterContainmentOptions,
): boolean {
  if (!water || flatY > water.levelM - 0.1) return false

  const shore = resolveWaterShore(field ?? null, polygon, water)
  if (shore.mode === 'polygon') {
    return water.polygon ? isRectContainedInPolygon(x0, z0, x1, z1, water.polygon) : false
  }
  if (shore.mode === 'lot') {
    return polygon ? isRectContainedInPolygon(x0, z0, x1, z1, polygon) : false
  }

  const daylight = options?.daylight ?? true
  const fadeBounds = options?.fadeBounds
  const corners: ReadonlyArray<readonly [number, number]> = [
    [x0, z0],
    [x1, z0],
    [x0, z1],
    [x1, z1],
  ]

  if (shore.mode === 'island') {
    const cx = fadeBounds?.cx ?? shore.cx
    const cz = fadeBounds?.cz ?? shore.cz
    const radius = daylight ? 6000 : Math.max((fadeBounds?.radius ?? 60) * 8, 500)
    const segments = 64
    const pts: [number, number][] = []
    for (let i = 0; i < segments; i++) {
      const a = (i / segments) * Math.PI * 2
      pts.push([cx + Math.cos(a) * radius, cz + Math.sin(a) * radius])
    }
    return isRectContainedInPolygon(x0, z0, x1, z1, pts)
  }

  const ox = shore.dirX
  const oz = shore.dirZ
  const px = -oz
  const pz = ox
  const baseC = shore.shoreCoord - (shore.cx * ox + shore.cz * oz)
  const originX = shore.cx + ox * baseC
  const originZ = shore.cz + oz * baseC
  const pt = (along: number, side: number): [number, number] => [
    originX + ox * along + px * side,
    originZ + oz * along + pz * side,
  ]
  const toLocal = (x: number, z: number) => ({
    along: x * ox + z * oz - shore.shoreCoord,
    side: (x - shore.cx) * px + (z - shore.cz) * pz,
  })

  if (shore.mode === 'lake') {
    const back = -Math.max(shore.lotRadius * 1.15, 60)
    const front = shore.reachM + 200
    const halfW = shore.lakeHalfWidthM + 200
    return corners.every(([x, z]) => {
      const { along, side } = toLocal(x, z)
      return along >= back && along <= front && Math.abs(side) <= halfW
    })
  }
  if (shore.mode === 'river') {
    const span = daylight ? 5500 : Math.max((fadeBounds?.radius ?? 60) * 10, 800)
    const back = -Math.max(shore.lotRadius * 0.9, 130)
    const front = shore.riverWidthM + Math.max(shore.lotRadius * 0.9, 160)
    return corners.every(([x, z]) => {
      const { along, side } = toLocal(x, z)
      return along >= back && along <= front && Math.abs(side) <= span
    })
  }

  const radius = daylight ? 6000 : Math.max((fadeBounds?.radius ?? 60) * 10, 600)
  if (shore.mode === 'peninsula') {
    const back = -Math.max(shore.lotRadius * 3.5, 520)
    const pts: [number, number][] = [pt(back, -radius)]
    const segments = 56
    for (let i = 0; i <= segments; i++) {
      const theta = -Math.PI * 0.68 + (i / segments) * (Math.PI * 1.36)
      pts.push(pt(Math.cos(theta) * radius, Math.sin(theta) * radius))
    }
    pts.push(pt(back, radius))
    return isRectContainedInPolygon(x0, z0, x1, z1, pts)
  }

  // 'coast' | 'bay'
  const back = -Math.max(shore.lotRadius * 1.25, 140)
  const pts: [number, number][] = [pt(back, -radius)]
  const segments = 48
  for (let i = 0; i <= segments; i++) {
    const theta = -Math.PI / 2 + (i / segments) * Math.PI
    pts.push(pt(Math.cos(theta) * radius, Math.sin(theta) * radius))
  }
  pts.push(pt(back, radius))
  return isRectContainedInPolygon(x0, z0, x1, z1, pts)
}

/**
 * Evaluate dynamically whether a flat collapsed tile can safely disable `castShadow`
 * without rebuilding vertex buffers when water level or site minimum elevation edits occur.
 */
export function shouldFlatTileSkipShadowCast(
  buffers: TerrainMeshBuffers,
  options: {
    minTerrainY?: number
    water?: SiteWaterConfig
    field?: TerrainField | null
    polygon?: ReadonlyArray<readonly [number, number]> | null
    daylight?: boolean
    fadeBounds?: { cx: number; cz: number; radius: number } | null
  },
): boolean {
  if (!buffers.flatGround || buffers.positions.length < 12) return false
  const x0 = buffers.positions[0]!
  const flatY = buffers.positions[1]!
  const z0 = buffers.positions[2]!
  const x1 = buffers.positions[3]!
  const z1 = buffers.positions[8]!
  if (options.minTerrainY !== undefined && flatY <= options.minTerrainY + 1e-4) {
    return true
  }
  return isFlatTileSubmergedByWater(
    x0,
    z0,
    x1,
    z1,
    flatY,
    options.water,
    options.field,
    options.polygon,
    { daylight: options.daylight, fadeBounds: options.fadeBounds },
  )
}

export function buildFlatQuadBuffers(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  y: number,
  worldSpaceUvs: boolean,
  noShadowCast: boolean,
): TerrainMeshBuffers {
  return {
    positions: new Float32Array([x0, y, z0, x1, y, z0, x0, y, z1, x1, y, z1]),
    normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: worldSpaceUvs
      ? new Float32Array([x0, z0, x1, z0, x0, z1, x1, z1])
      : new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
    indices: new Uint32Array([0, 2, 1, 1, 2, 3]),
    simplified: true,
    flatGround: true,
    noShadowCast,
  }
}
