import {
  heightAt,
  type TerrainBreakNode,
  type TerrainField,
  terrainBreakHeightAt,
  terrainBreakIsClosed,
  terrainBreakIsConvex,
  terrainBreakIsStraightOpen,
  terrainBreakSideAt,
} from '@pascal-app/core'
import { type Point, polygonTrianglesOf, type Side } from './terrain-break-pieces'
import type { TerrainMeshBuffers } from './terrain-geometry'

export function terrainRegionHeight(
  field: TerrainField,
  breaks: readonly TerrainBreakNode[],
  sides: readonly Side[],
  x: number,
  z: number,
): number {
  for (let i = breaks.length - 1; i >= 0; i--) {
    const edge = breaks[i] as TerrainBreakNode
    const side = sides[i] as Side
    if (edge[side] !== 'ground') return terrainBreakHeightAt(field, edge, side, x, z)
  }
  for (let i = breaks.length - 1; i >= 0; i--) {
    const edge = breaks[i] as TerrainBreakNode
    const side = sides[i] as Side
    if (terrainBreakSideAt(edge, x, z) !== side)
      return terrainBreakHeightAt(field, edge, side, x, z)
  }
  const edge = breaks.at(-1)
  return edge
    ? terrainBreakHeightAt(field, edge, sides.at(-1) as Side, x, z)
    : heightAt(field, x, z)
}

/**
 * The normal of the ground of one region at a point of it: central differences of that region's
 * own ground one spacing away, as `normalAt` takes them, never the ground across a break. A
 * read the region has no ground for (past the last triangle of its side) leaves the difference
 * one-sided.
 */
function regionNormal(
  field: TerrainField,
  read: (px: number, pz: number) => number | null,
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  const d = field.spacing
  const slope = (low: number | null, high: number | null) =>
    low !== null && high !== null
      ? (high - low) / (2 * d)
      : high !== null
        ? (high - y) / d
        : low !== null
          ? (y - low) / d
          : 0
  const dhdx = slope(read(x - d, z), read(x + d, z))
  const dhdz = slope(read(x, z - d), read(x, z + d))
  const length = Math.hypot(dhdx, 1, dhdz)
  return [-dhdx / length, 1 / length, -dhdz / length]
}

type RegionReads = {
  /** A region's ground at a point, or null where the region has none to read. */
  read(sides: readonly Side[], x: number, z: number): number | null
  /** A height already read the plain way, kept for the neighbours that will ask for it. */
  keep(sides: readonly Side[], x: number, z: number, height: number): void
}

/**
 * The reads of one pass over a ground. A vertex on the grid asks for its region's ground at its
 * four neighbours, which are those neighbours' own heights: each (region, grid point) is read
 * once and kept, five reads a vertex become about one. A point off the grid (a cut triangle's
 * corner) is read each time, as before; the values are the same either way.
 */
function regionReads(field: TerrainField, breaks: readonly TerrainBreakNode[]): RegionReads {
  const d = field.spacing
  const kept = new Map<number, Map<number, number>>()
  const SPAN = 2 ** 20
  const place = (sides: readonly Side[], x: number, z: number) => {
    const ix = Math.round(x / d)
    const iz = Math.round(z / d)
    if (
      sides.length > 30 ||
      Math.abs(x - ix * d) > 1e-9 ||
      Math.abs(z - iz * d) > 1e-9 ||
      Math.abs(ix) >= SPAN ||
      Math.abs(iz) >= SPAN
    )
      return null
    let region = 0
    for (let i = 0; i < sides.length; i++) if (sides[i] === 'left') region |= 1 << i
    let heights = kept.get(region)
    if (!heights) {
      heights = new Map()
      kept.set(region, heights)
    }
    return { heights, key: (ix + SPAN) * 2 * SPAN + iz + SPAN }
  }
  const plain = (sides: readonly Side[], x: number, z: number) => {
    try {
      return terrainRegionHeight(field, breaks, sides, x, z)
    } catch {
      return null
    }
  }
  return {
    read(sides, x, z) {
      const at = place(sides, x, z)
      if (!at) return plain(sides, x, z)
      let height = at.heights.get(at.key)
      if (height === undefined) {
        height = plain(sides, x, z) ?? Number.NaN
        at.heights.set(at.key, height)
      }
      return Number.isNaN(height) ? null : height
    },
    keep(sides, x, z, height) {
      place(sides, x, z)?.heights.set(
        (Math.round(x / d) + SPAN) * 2 * SPAN + Math.round(z / d) + SPAN,
        height,
      )
    },
  }
}

/**
 * How far past a stroke's rectangle a break ground is read again. Beside a break a height is the
 * plane of the nearest triangle wholly on its own side, which can stand a few cells away, and a
 * normal reads one spacing farther.
 */
const BREAK_READ_REACH_CELLS = 4

/**
 * Heights and normals of a ground built smooth, in `bounds` when given: the range of the buffers
 * it wrote, as `updateTerrainGroundMesh` reports it, or null when nothing of this mesh is in reach.
 */
export function updateSmoothTerrainBreakSurface(
  buffers: TerrainMeshBuffers,
  field: TerrainField,
  bounds?: { minX: number; minZ: number; maxX: number; maxZ: number },
): { start: number; count: number } | null {
  const regions = buffers.terrainBreakSides
  const breaks = buffers.terrainBreaks
  if (!regions || !breaks) return null
  const reach = BREAK_READ_REACH_CELLS * field.spacing
  const reads = regionReads(field, breaks)
  const heights = new Float64Array(regions.length)
  const within = (i: number) => {
    if (!bounds) return true
    const x = buffers.positions[i * 3] ?? 0
    const z = buffers.positions[i * 3 + 2] ?? 0
    return !(
      x < bounds.minX - reach ||
      x > bounds.maxX + reach ||
      z < bounds.minZ - reach ||
      z > bounds.maxZ + reach
    )
  }
  // Every height first, so that a normal finds its neighbours' already read.
  for (let i = 0; i < regions.length; i++) {
    if (!within(i)) continue
    const sides = regions[i] as readonly Side[]
    const x = buffers.positions[i * 3] ?? 0
    const z = buffers.positions[i * 3 + 2] ?? 0
    const y = terrainRegionHeight(field, breaks, sides, x, z)
    heights[i] = y
    reads.keep(sides, x, z, y)
  }
  let start = regions.length * 3
  let end = 0
  for (let i = 0; i < regions.length; i++) {
    if (!within(i)) continue
    const x = buffers.positions[i * 3] ?? 0
    const z = buffers.positions[i * 3 + 2] ?? 0
    const sides = regions[i] as readonly Side[]
    const y = heights[i] as number
    buffers.positions[i * 3 + 1] = y
    buffers.normals.set(
      regionNormal(field, (px, pz) => reads.read(sides, px, pz), x, y, z),
      i * 3,
    )
    start = Math.min(start, i * 3)
    end = i * 3 + 3
  }
  return end > start ? { start, count: end - start } : null
}

function regionKey(sides: readonly Side[]): number | string {
  if (sides.length > 30) return sides.join(',')
  let mask = 0
  for (let i = 0; i < sides.length; i++) if (sides[i] === 'left') mask |= 1 << i
  return mask
}

type FastEdgeLine = {
  ax: number
  az: number
  dx: number
  dz: number
  len: number
}

type FastTriMeta = {
  tri: [Point, Point, Point]
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

type FastBreakMeta =
  | {
      kind: 'straight-open'
      edge: TerrainBreakNode
      line: FastEdgeLine
    }
  | {
      kind: 'closed-convex'
      edge: TerrainBreakNode
      lines: FastEdgeLine[]
      minX: number
      maxX: number
      minZ: number
      maxZ: number
    }
  | {
      kind: 'triangulated'
      edge: TerrainBreakNode
      tris: FastTriMeta[]
      minX: number
      maxX: number
      minZ: number
      maxZ: number
    }

function makeFastLine(a: Point, b: Point): FastEdgeLine {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  return { ax: a[0], az: a[1], dx, dz, len: Math.hypot(dx, dz) }
}

function pointLineDist(line: FastEdgeLine, x: number, z: number): number {
  return (line.dx * (z - line.az) - line.dz * (x - line.ax)) / line.len
}

export function buildBreakFastMeta(breaks: readonly TerrainBreakNode[]): FastBreakMeta[] {
  return breaks.map((edge) => {
    const closed = terrainBreakIsClosed(edge)
    if (!closed && terrainBreakIsStraightOpen(edge)) {
      const first = edge.line[0] as Point
      const last = edge.line.at(-1) as Point
      return { kind: 'straight-open', edge, line: makeFastLine(first, last) }
    }
    if (closed && terrainBreakIsConvex(edge)) {
      const lines: FastEdgeLine[] = []
      let minX = Number.POSITIVE_INFINITY
      let maxX = Number.NEGATIVE_INFINITY
      let minZ = Number.POSITIVE_INFINITY
      let maxZ = Number.NEGATIVE_INFINITY
      for (let i = 0; i < edge.line.length - 1; i++) {
        const a = edge.line[i] as Point
        const b = edge.line[i + 1] as Point
        lines.push(makeFastLine(a, b))
        if (a[0] < minX) minX = a[0]
        if (a[0] > maxX) maxX = a[0]
        if (a[1] < minZ) minZ = a[1]
        if (a[1] > maxZ) maxZ = a[1]
      }
      return { kind: 'closed-convex', edge, lines, minX, maxX, minZ, maxZ }
    }
    const rawTris = polygonTrianglesOf(edge)
    let minX = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    let maxZ = Number.NEGATIVE_INFINITY
    const tris: FastTriMeta[] = rawTris.map((tri) => {
      const tMinX = Math.min(tri[0][0], tri[1][0], tri[2][0])
      const tMaxX = Math.max(tri[0][0], tri[1][0], tri[2][0])
      const tMinZ = Math.min(tri[0][1], tri[1][1], tri[2][1])
      const tMaxZ = Math.max(tri[0][1], tri[1][1], tri[2][1])
      if (tMinX < minX) minX = tMinX
      if (tMaxX > maxX) maxX = tMaxX
      if (tMinZ < minZ) minZ = tMinZ
      if (tMaxZ > maxZ) maxZ = tMaxZ
      return { tri, minX: tMinX, maxX: tMaxX, minZ: tMinZ, maxZ: tMaxZ }
    })
    return { kind: 'triangulated', edge, tris, minX, maxX, minZ, maxZ }
  })
}

const AABB_DISJOINT_MARGIN = 1e-4

/**
 * Determine whether a triangle `[a, b, c]` passes through `partition(piece, edge)` as a single
 * completely unclipped copy with a uniform side (`'left' | 'right'`). Returns that side when
 * provably identical to running `partition`, or `null` when full clipping is required.
 */
export function classifyUncutTriangleSide(
  meta: FastBreakMeta,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  triMinX: number,
  triMaxX: number,
  triMinZ: number,
  triMaxZ: number,
): Side | null {
  if (meta.kind === 'straight-open') {
    const da = pointLineDist(meta.line, ax, az)
    const db = pointLineDist(meta.line, bx, bz)
    const dc = pointLineDist(meta.line, cx, cz)
    if (da > AABB_DISJOINT_MARGIN && db > AABB_DISJOINT_MARGIN && dc > AABB_DISJOINT_MARGIN) {
      return 'left'
    }
    if (da < -AABB_DISJOINT_MARGIN && db < -AABB_DISJOINT_MARGIN && dc < -AABB_DISJOINT_MARGIN) {
      return 'right'
    }
    return null
  }
  if (meta.kind === 'closed-convex') {
    // Only emit whole on the right when no edge line up to the separating edge splits the triangle.
    for (let i = 0; i < meta.lines.length; i++) {
      const line = meta.lines[i]!
      const da = pointLineDist(line, ax, az)
      const db = pointLineDist(line, bx, bz)
      const dc = pointLineDist(line, cx, cz)
      if (da < -AABB_DISJOINT_MARGIN && db < -AABB_DISJOINT_MARGIN && dc < -AABB_DISJOINT_MARGIN) {
        return 'right'
      }
      if (!(da > AABB_DISJOINT_MARGIN && db > AABB_DISJOINT_MARGIN && dc > AABB_DISJOINT_MARGIN)) {
        return null
      }
    }
    return 'left'
  }
  // `triangulated`: `partition` checks each ear-clipped triangle sequentially; if the ground
  // triangle's AABB does not touch any clipped triangle's AABB (by a generous epsilon), none of
  // `clipConvexByTriangle` succeeds and `remainingRight` stays the original unclipped triangle.
  if (
    triMaxX < meta.minX - AABB_DISJOINT_MARGIN ||
    triMinX > meta.maxX + AABB_DISJOINT_MARGIN ||
    triMaxZ < meta.minZ - AABB_DISJOINT_MARGIN ||
    triMinZ > meta.maxZ + AABB_DISJOINT_MARGIN
  ) {
    return 'right'
  }
  for (let i = 0; i < meta.tris.length; i++) {
    const t = meta.tris[i]!
    if (
      triMaxX >= t.minX - AABB_DISJOINT_MARGIN &&
      triMinX <= t.maxX + AABB_DISJOINT_MARGIN &&
      triMaxZ >= t.minZ - AABB_DISJOINT_MARGIN &&
      triMinZ <= t.maxZ + AABB_DISJOINT_MARGIN
    ) {
      return null
    }
  }
  return 'right'
}

export function updateTerrainBreakSurface(buffers: TerrainMeshBuffers, field: TerrainField): void {
  if (buffers.terrainBreakGround === 'smooth') {
    updateSmoothTerrainBreakSurface(buffers, field)
    return
  }
  const regions = buffers.terrainBreakSides
  const breaks = buffers.terrainBreaks
  if (!regions || !breaks) return
  const byRegion = new Map<number | string, Map<number, Map<number, number>>>()
  const { positions, normals, indices } = buffers
  for (let i = 0; i < regions.length; i++) {
    const x = positions[i * 3] ?? 0
    const z = positions[i * 3 + 2] ?? 0
    const sides = regions[i] as readonly Side[]
    const rKey = regionKey(sides)
    let byX = byRegion.get(rKey)
    if (!byX) {
      byX = new Map()
      byRegion.set(rKey, byX)
    }
    let byZ = byX.get(x)
    if (!byZ) {
      byZ = new Map()
      byX.set(x, byZ)
    }
    let y = byZ.get(z)
    if (y === undefined) {
      y = terrainRegionHeight(field, breaks, sides, x, z)
      byZ.set(z, y)
    }
    positions[i * 3 + 1] = y
  }
  for (let i = 0; i < indices.length; i += 3) {
    const a = (indices[i] ?? 0) * 3
    const b = (indices[i + 1] ?? 0) * 3
    const c = (indices[i + 2] ?? 0) * 3
    const ux = (positions[b] ?? 0) - (positions[a] ?? 0)
    const uy = (positions[b + 1] ?? 0) - (positions[a + 1] ?? 0)
    const uz = (positions[b + 2] ?? 0) - (positions[a + 2] ?? 0)
    const vx = (positions[c] ?? 0) - (positions[a] ?? 0)
    const vy = (positions[c + 1] ?? 0) - (positions[a + 1] ?? 0)
    const vz = (positions[c + 2] ?? 0) - (positions[a + 2] ?? 0)
    const nx = uy * vz - uz * vy
    const ny = uz * vx - ux * vz
    const nz = ux * vy - uy * vx
    const length = Math.hypot(nx, ny, nz) || 1
    const nnx = nx / length
    const nny = ny / length
    const nnz = nz / length
    normals[a] = nnx
    normals[a + 1] = nny
    normals[a + 2] = nnz
    normals[b] = nnx
    normals[b + 1] = nny
    normals[b + 2] = nnz
    normals[c] = nnx
    normals[c + 1] = nny
    normals[c + 2] = nnz
  }
}
