import {
  type TerrainBreakNode,
  type TerrainField,
  terrainBreakIsClosed,
  terrainBreakIsConvex,
  terrainBreakIsStraightOpen,
  terrainBreakSideAt,
} from '@pascal-app/core'
import {
  distance,
  EPSILON,
  type Piece,
  type Point,
  partition,
  type Side,
} from './terrain-break-pieces'
import {
  buildBreakFastMeta,
  classifyUncutTriangleSide,
  terrainRegionHeight,
  updateSmoothTerrainBreakSurface,
  updateTerrainBreakSurface,
} from './terrain-break-surface'
import type { TerrainMeshBuffers, TerrainSkirtBuffers } from './terrain-geometry'

/**
 * How the ground is shaded where the site has terrain breaks. `faceted` is the first build: one
 * normal per triangle. `smooth` gives each vertex the normal of the ground on its own side of the
 * breaks, as the ground without a break has it, so only the break itself is an edge.
 */
export type TerrainBreakGround = 'faceted' | 'smooth'

function terrainBreakGroundFromEnvironment(): TerrainBreakGround {
  try {
    return process.env.NEXT_PUBLIC_PASCAL_TERRAIN_BREAK_GROUND === 'smooth' ? 'smooth' : 'faceted'
  } catch {
    return 'faceted'
  }
}

let terrainBreakGround = terrainBreakGroundFromEnvironment()

export function getTerrainBreakGround(): TerrainBreakGround {
  return terrainBreakGround
}

/** A host chooses once, before the first ground is built; a mesh keeps the choice it was built with. */
export function setTerrainBreakGround(ground: TerrainBreakGround): void {
  terrainBreakGround = ground
}

export function splitTerrainBreaks(
  source: TerrainMeshBuffers,
  field: TerrainField,
  shading: TerrainBreakGround = getTerrainBreakGround(),
): TerrainMeshBuffers {
  const breaks = field.terrainBreaks ?? []
  if (!breaks.length) return source
  if (shading === 'smooth') return splitSmoothTerrainBreaks(source, field, breaks)
  const positions: number[] = []
  const uvs: number[] = []
  const indices: number[] = []
  const regions: Side[][] = []
  const fastMeta = buildBreakFastMeta(breaks)
  const uncutRegionCache = new Map<string, Side[]>()
  const tempSides: Side[] = new Array(breaks.length)
  const srcPos = source.positions
  const srcIdx = source.indices

  for (let i = 0; i < srcIdx.length; i += 3) {
    const i0 = (srcIdx[i] ?? 0) * 3
    const i1 = (srcIdx[i + 1] ?? 0) * 3
    const i2 = (srcIdx[i + 2] ?? 0) * 3
    const ax = srcPos[i0] ?? 0
    const az = srcPos[i0 + 2] ?? 0
    const bx = srcPos[i1] ?? 0
    const bz = srcPos[i1 + 2] ?? 0
    const cx = srcPos[i2] ?? 0
    const cz = srcPos[i2 + 2] ?? 0

    const triMinX = Math.min(ax, bx, cx)
    const triMaxX = Math.max(ax, bx, cx)
    const triMinZ = Math.min(az, bz, cz)
    const triMaxZ = Math.max(az, bz, cz)

    let allUncut = true
    for (let k = 0; k < fastMeta.length; k++) {
      const side = classifyUncutTriangleSide(
        fastMeta[k]!,
        ax,
        az,
        bx,
        bz,
        cx,
        cz,
        triMinX,
        triMaxX,
        triMinZ,
        triMaxZ,
      )
      if (!side) {
        allUncut = false
        break
      }
      tempSides[k] = side
    }

    if (allUncut) {
      const area = (bx - ax) * (cz - az) - (bz - az) * (cx - ax)
      if (Math.abs(area) <= EPSILON) continue
      const key = tempSides.join()
      let sharedSides = uncutRegionCache.get(key)
      if (!sharedSides) {
        sharedSides = tempSides.slice()
        uncutRegionCache.set(key, sharedSides)
      }
      const baseVertex = positions.length / 3
      if (area < 0) {
        indices.push(baseVertex, baseVertex + 1, baseVertex + 2)
        positions.push(ax, 0, az, bx, 0, bz, cx, 0, cz)
        uvs.push(ax, az, bx, bz, cx, cz)
      } else {
        indices.push(baseVertex, baseVertex + 1, baseVertex + 2)
        positions.push(ax, 0, az, cx, 0, cz, bx, 0, bz)
        uvs.push(ax, az, cx, cz, bx, bz)
      }
      regions.push(sharedSides, sharedSides, sharedSides)
      continue
    }

    let pieces: Piece[] = [
      {
        points: [
          [ax, az],
          [bx, bz],
          [cx, cz],
        ],
        sides: [],
      },
    ]
    for (const edge of breaks)
      pieces = pieces
        .flatMap((piece) => partition(piece, edge))
        .filter((piece) => piece.points.length >= 3)
    for (const { points, sides } of pieces) {
      for (let j = 1; j < points.length - 1; j++) {
        const a = points[0] as Point
        const b = points[j] as Point
        const c = points[j + 1] as Point
        const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if (Math.abs(area) <= EPSILON) continue
        const ordered = area < 0 ? [a, b, c] : [a, c, b]
        for (const [x, z] of ordered) {
          indices.push(positions.length / 3)
          positions.push(x, 0, z)
          uvs.push(x, z)
          regions.push(sides)
        }
      }
    }
  }
  // Duplicated seam vertices carry region identity even when their XZ is identical.
  const buffers: TerrainMeshBuffers = {
    positions: Float32Array.from(positions),
    normals: new Float32Array(positions.length),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
    terrainBreaks: breaks,
    terrainBreakSides: regions,
  }
  updateTerrainBreakSurface(buffers, field)
  return buffers
}

/** Whether a corner of the triangle stands within `reach` of a break's line in plan. */
function nearBreakLine(
  points: readonly Point[],
  breaks: readonly TerrainBreakNode[],
  reach: number,
): boolean {
  for (const edge of breaks) {
    const closed = terrainBreakIsClosed(edge)
    const straight = !closed && terrainBreakIsStraightOpen(edge)
    const sides: Array<{ a: Point; b: Point; clampLo: boolean; clampHi: boolean }> = straight
      ? [{ a: edge.line[0] as Point, b: edge.line.at(-1) as Point, clampLo: false, clampHi: false }]
      : edge.line.slice(0, -1).map((p, j, arr) => ({
          a: p,
          b: edge.line[j + 1] as Point,
          clampLo: closed || j > 0,
          clampHi: closed || j < arr.length - 1,
        }))
    for (const { a, b, clampLo, clampHi } of sides) {
      const dx = b[0] - a[0]
      const dz = b[1] - a[1]
      const length2 = dx * dx + dz * dz
      for (const p of points) {
        let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / length2
        if (clampLo && t < 0) t = 0
        if (clampHi && t > 1) t = 1
        if (Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dz) < reach) return true
      }
    }
  }
  return false
}

/**
 * The smooth ground: the grid keeps its vertices, one per sample and shared, in their rows, and
 * only a triangle that a break really cuts is redrawn in pieces with vertices of its own. So a
 * tile no break comes near is the mesh it would be without one, and a stroke uploads rows again.
 *
 * A grid vertex is given once more for each further region whose triangles meet at it (a break
 * through a sample): the two sides keep their own height and normal there. A triangle the
 * partition cut only along the extension of a ring's side, all of it in one region, is drawn
 * whole when it stands clear of every break: there each of its heights is its own samples' plane.
 */
function splitSmoothTerrainBreaks(
  source: TerrainMeshBuffers,
  field: TerrainField,
  breaks: readonly TerrainBreakNode[],
): TerrainMeshBuffers {
  const count = source.positions.length / 3
  const positions: number[] = []
  const uvs: number[] = []
  const regions: Side[][] = []
  const signatures: string[] = []
  for (let i = 0; i < count; i++) {
    const x = source.positions[i * 3] ?? 0
    const z = source.positions[i * 3 + 2] ?? 0
    positions.push(x, 0, z)
    uvs.push(x, z)
  }
  const again = new Map<string, number>()
  const shared = (vertex: number, sides: Side[], signature: string): number => {
    if (signatures[vertex] === undefined) {
      regions[vertex] = sides
      signatures[vertex] = signature
      return vertex
    }
    if (signatures[vertex] === signature) return vertex
    const key = `${vertex}:${signature}`
    let index = again.get(key)
    if (index === undefined) {
      index = positions.length / 3
      positions.push(positions[vertex * 3] as number, 0, positions[vertex * 3 + 2] as number)
      uvs.push(uvs[vertex * 2] as number, uvs[vertex * 2 + 1] as number)
      regions[index] = sides
      signatures[index] = signature
      again.set(key, index)
    }
    return index
  }
  const indices: number[] = []
  const clear = field.spacing * 2
  // Which side of every line a break is cut along each sample stands on (0: on it, to a micron).
  // A triangle whose three corners agree on every line is not cut and needs no clipping: all but
  // a few hundred of a tile's 8 192.
  const lines = breaks.map((edge) => {
    const closed = terrainBreakIsClosed(edge)
    const straight = !closed && terrainBreakIsStraightOpen(edge)
    const convex = closed && terrainBreakIsConvex(edge)
    return {
      edge,
      closed,
      convexOrStraight: straight || convex,
      sides: straight
        ? ([[edge.line[0] as Point, edge.line.at(-1) as Point]] as [Point, Point][])
        : edge.line.slice(0, -1).map((p, j): [Point, Point] => [p, edge.line[j + 1] as Point]),
    }
  })
  const lineCount = lines.reduce((sum, line) => sum + line.sides.length, 0)
  const standing = new Int8Array(count * lineCount)
  for (let v = 0; v < count; v++) {
    const p: Point = [positions[v * 3] as number, positions[v * 3 + 2] as number]
    let at = v * lineCount
    for (const line of lines)
      for (const [a, b] of line.sides) {
        const d = distance(a, b, p)
        standing[at++] = d > 1e-6 ? 1 : d < -1e-6 ? -1 : 0
      }
  }
  const uncutRegions = new Map<number, { sides: Side[]; signature: string }>()
  const uncutRegion = (vertex: number) => {
    let region = 0
    let at = vertex * lineCount
    const vx = positions[vertex * 3] as number
    const vz = positions[vertex * 3 + 2] as number
    for (let k = 0; k < lines.length; k++) {
      const line = lines[k] as (typeof lines)[number]
      let left: boolean
      if (line.convexOrStraight) {
        left = true
        for (let j = 0; j < line.sides.length; j++) if (standing[at++] !== 1) left = false
      } else {
        at += line.sides.length
        left = terrainBreakSideAt(line.edge, vx, vz) === 'left'
      }
      if (left) region |= 1 << k
    }
    let found = uncutRegions.get(region)
    if (!found) {
      const sides = lines.map((_, k): Side => (region & (1 << k) ? 'left' : 'right'))
      found = { sides, signature: sides.join() }
      uncutRegions.set(region, found)
    }
    return found
  }
  for (let i = 0; i < source.indices.length; i += 3) {
    const triangle = Array.from(source.indices.subarray(i, i + 3))
    const corners: Point[] = triangle.map((index) => [
      source.positions[index * 3] ?? 0,
      source.positions[index * 3 + 2] ?? 0,
    ])
    let apart = lines.length > 30
    for (let k = 0; k < lineCount && !apart; k++) {
      const side = standing[(triangle[0] as number) * lineCount + k]
      apart =
        side === 0 ||
        side !== standing[(triangle[1] as number) * lineCount + k] ||
        side !== standing[(triangle[2] as number) * lineCount + k]
    }
    if (!apart) {
      const [a, b, c] = corners as [Point, Point, Point]
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
      if (Math.abs(area) <= EPSILON) continue
      const { sides, signature } = uncutRegion(triangle[0] as number)
      for (const corner of area < 0 ? [0, 1, 2] : [0, 2, 1])
        indices.push(shared(triangle[corner] as number, sides, signature))
      continue
    }
    let pieces: Piece[] = [{ points: corners, sides: [] }]
    for (const edge of breaks)
      pieces = pieces
        .flatMap((piece) => partition(piece, edge))
        .filter((piece) => piece.points.length >= 3)
    const first = pieces[0]
    if (!first) continue
    const signature = first.sides.join()
    const uncut =
      pieces.length === 1 &&
      first.points.length === 3 &&
      first.points.every((p, j) => p[0] === corners[j]?.[0] && p[1] === corners[j]?.[1])
    const whole =
      uncut ||
      (pieces.every((piece) => piece.sides.join() === signature) &&
        !nearBreakLine(corners, breaks, clear))
    if (whole) {
      const [a, b, c] = corners as [Point, Point, Point]
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
      if (Math.abs(area) <= EPSILON) continue
      for (const corner of area < 0 ? [0, 1, 2] : [0, 2, 1])
        indices.push(shared(triangle[corner] as number, first.sides, signature))
      continue
    }
    for (const { points, sides } of pieces) {
      for (let j = 1; j < points.length - 1; j++) {
        const a = points[0] as Point
        const b = points[j] as Point
        const c = points[j + 1] as Point
        const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if (Math.abs(area) <= EPSILON) continue
        for (const [x, z] of area < 0 ? [a, b, c] : [a, c, b]) {
          const index = positions.length / 3
          indices.push(index)
          positions.push(x, 0, z)
          uvs.push(x, z)
          regions[index] = sides
        }
      }
    }
  }
  // A sample no whole triangle uses (cut on every side, or under a hole) still has a height.
  for (let i = 0; i < count; i++)
    regions[i] ??= breaks.map((edge) =>
      terrainBreakSideAt(edge, positions[i * 3] as number, positions[i * 3 + 2] as number),
    )
  const buffers: TerrainMeshBuffers = {
    positions: Float32Array.from(positions),
    normals: new Float32Array(positions.length),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
    terrainBreaks: breaks,
    terrainBreakSides: regions,
    terrainBreakGround: 'smooth',
  }
  updateSmoothTerrainBreakSurface(buffers, field)
  return buffers
}

function skirtSegmentCuts(a: Point, b: Point, breaks: readonly TerrainBreakNode[]): number[] {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  const cuts = [0, 1]
  for (const edge of breaks) {
    const closed = terrainBreakIsClosed(edge)
    const straight = !closed && terrainBreakIsStraightOpen(edge)
    const lines: Array<{ p: Point; q: Point; clampLo: boolean; clampHi: boolean }> = straight
      ? [{ p: edge.line[0] as Point, q: edge.line.at(-1) as Point, clampLo: false, clampHi: false }]
      : edge.line.slice(0, -1).map((p, j, arr) => ({
          p,
          q: edge.line[j + 1] as Point,
          clampLo: closed || j > 0,
          clampHi: closed || j < arr.length - 1,
        }))
    for (const { p, q, clampLo, clampHi } of lines) {
      const ex = q[0] - p[0]
      const ez = q[1] - p[1]
      const det = dx * ez - dz * ex
      if (Math.abs(det) < EPSILON) continue
      const t = ((p[0] - a[0]) * ez - (p[1] - a[1]) * ex) / det
      const u = ((p[0] - a[0]) * dz - (p[1] - a[1]) * dx) / det
      if (t > 0 && t < 1 && (!clampLo || u >= 0) && (!clampHi || u <= 1)) cuts.push(t)
    }
  }
  return cuts.sort((p, q) => p - q)
}

export function buildTerrainBreakSkirt(
  field: TerrainField,
  ring: Float32Array,
  base: number,
): TerrainSkirtBuffers {
  const breaks = field.terrainBreaks ?? []
  const positions: number[] = []
  const indices: number[] = []
  const regions: Side[][] = []
  const count = ring.length / 2
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % count
    const a: Point = [ring[i * 2] ?? 0, ring[i * 2 + 1] ?? 0]
    const b: Point = [ring[next * 2] ?? 0, ring[next * 2 + 1] ?? 0]
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const cuts = skirtSegmentCuts(a, b, breaks)
    for (let j = 1; j < cuts.length; j++) {
      const lo = cuts[j - 1] ?? 0
      const hi = cuts[j] ?? 1
      if (hi - lo < EPSILON) continue
      const at = (t: number): Point => [a[0] + dx * t, a[1] + dz * t]
      const sides = breaks.map((edge) => terrainBreakSideAt(edge, ...at((lo + hi) / 2)))
      const offset = positions.length / 3
      for (const point of [at(lo), at(hi), at(lo), at(hi)]) positions.push(point[0], 0, point[1])
      indices.push(offset, offset + 1, offset + 2, offset + 2, offset + 1, offset + 3)
      regions.push(sides)
    }
  }
  const buffers: TerrainSkirtBuffers = {
    positions: Float32Array.from(positions),
    normals: new Float32Array(positions.length),
    indices: Uint32Array.from(indices),
    ring,
    terrainBreaks: breaks,
    terrainBreakSides: regions,
  }
  updateTerrainBreakSkirt(field, buffers, base)
  return buffers
}

export function updateTerrainBreakSkirt(
  field: TerrainField,
  buffers: TerrainSkirtBuffers,
  base: number,
): void {
  const breaks = buffers.terrainBreaks ?? []
  for (const [i, sides] of (buffers.terrainBreakSides ?? []).entries()) {
    const offset = i * 12
    const dx = (buffers.positions[offset + 3] ?? 0) - (buffers.positions[offset] ?? 0)
    const dz = (buffers.positions[offset + 5] ?? 0) - (buffers.positions[offset + 2] ?? 0)
    const length = Math.hypot(dx, dz) || 1
    for (let j = 0; j < 4; j++) {
      const at = offset + j * 3
      buffers.positions[at + 1] =
        j < 2
          ? terrainRegionHeight(
              field,
              breaks,
              sides,
              buffers.positions[at] ?? 0,
              buffers.positions[at + 2] ?? 0,
            )
          : base
      buffers.normals.set([dz / length, 0, -dx / length], at)
    }
  }
}
