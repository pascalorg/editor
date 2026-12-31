import {
  type CeilingNode,
  type CeilingVaultShape,
  difference,
  intersection,
  type MultiPolygon,
  type Polygon,
  type Ring,
  resolveCeilingVault,
  union,
} from '@pascal-app/core'
import * as THREE from 'three'
import { MeshBuilder, type Point, type Vertex } from './vault-mesh'
import { ribGeometry } from './vault-ribs'

/**
 * Barrel vaults and coved ceilings, in ceiling-local metres with the crown at y = 0.
 *
 * The underside keeps the flat ceiling's convention (up-facing winding and normals, drawn BackSide)
 * so it takes the same materials. Where it hangs below the crown, its rim is closed by a skirt
 * rising to the crown, behind the curve: no light passes over a wall head, an opening or an open
 * end, and nothing shares a plane with the visible wall below the curve.
 * Ribs are solid and face the room, drawn FrontSide like the plaster ornaments.
 */

type Barrel = Extract<CeilingVaultShape, { kind: 'barrel' }>
type Coved = Extract<CeilingVaultShape, { kind: 'coved' }>

/** One step of a curve: plan position, fall, developed length and the outward normal's two parts. */
type Station = { at: number; y: number; arc: number; out: number; up: number }

/** Plan snapping (m): the polygon booleans round to a tenth of a millimetre. */
const SNAP = 3e-4
const FAN_STEP = Math.PI / 12

export type CeilingVaultMeshes = {
  /** The underside over some of the ceiling's area: all of it, or one painted part. */
  underside: (pieces: MultiPolygon) => THREE.BufferGeometry
  /** Every rib in one geometry; null without ribs. */
  ribs: () => THREE.BufferGeometry | null
}

/** Meshes of a vaulted ceiling with `holes` cut through it; null when the ceiling is flat. */
export function ceilingVaultMeshes(
  node: CeilingNode,
  holes: readonly (readonly Point[])[],
): CeilingVaultMeshes | null {
  const shape = resolveCeilingVault(node)
  if (!shape) return null
  const cuts = holes.filter((hole) => hole.length >= 3)
  const rims = [node.polygon, ...cuts]
  const build = shape.kind === 'barrel' ? barrelTriangles(shape) : covedTriangles(shape)
  return {
    underside: (pieces) => {
      const mesh = new MeshBuilder()
      const triangles = build(pieces)
      for (const triangle of triangles) mesh.triangle(...triangle)
      addSkirts(mesh, triangles, rims)
      return mesh.build()
    },
    ribs: () => (shape.kind === 'barrel' && shape.ribs ? ribGeometry(shape, rims) : null),
  }
}

/** The whole ceiling as one area, its holes merged and cut out. */
export function ceilingVaultArea(
  outline: readonly Point[],
  holes: readonly (readonly Point[])[],
): MultiPolygon {
  const cuts = holes.filter((hole) => hole.length >= 3)
  const whole: MultiPolygon = [{ outer: outline as Ring, holes: [] }]
  return cuts.length ? difference(whole, union(cuts.map((hole) => hole as Ring))) : whole
}

type Triangle = [Vertex, Vertex, Vertex]

function triangulate({ outer, holes }: Polygon): [Point, Point, Point][] {
  const rings = [outer, ...holes.filter((hole) => hole.length >= 3)]
  const [contour, ...inner] = rings.map((ring) => ring.map(([x, z]) => new THREE.Vector2(x, z)))
  if (!contour || contour.length < 3) return []
  const points = rings.flat()
  return THREE.ShapeUtils.triangulateShape(contour, inner).map(([a, b, c]) => [
    points[a!]!,
    points[b!]!,
    points[c!]!,
  ])
}

/** The station at `at`, on the straight facet between its two neighbours. */
function sample(stations: readonly Station[], at: number): Station {
  let i = 1
  while (i < stations.length - 1 && stations[i]!.at < at) i += 1
  const a = stations[i - 1]!
  const b = stations[i]!
  const t = Math.min(1, Math.max(0, (at - a.at) / (b.at - a.at)))
  const mix = (from: number, to: number) => from + (to - from) * t
  const out = mix(a.out, b.out)
  const up = mix(a.up, b.up)
  const length = Math.hypot(out, up)
  return {
    at,
    y: mix(a.y, b.y),
    arc: mix(a.arc, b.arc),
    out: out / length,
    up: up / length,
  }
}

function developed(stations: Omit<Station, 'arc'>[]): Station[] {
  let arc = 0
  return stations.map((station, i) => {
    const before = stations[i - 1]
    if (before) arc += Math.hypot(station.at - before.at, station.y - before.y)
    return { ...station, arc }
  })
}

function barrelStations({ halfSpan, drop, segments }: Barrel): Station[] {
  const stations = developed(
    Array.from({ length: segments + 1 }, (_, i) => {
      const angle = Math.PI * (1 - i / segments)
      const out = Math.cos(angle) / halfSpan
      const up = Math.sin(angle) / drop
      const length = Math.hypot(out, up)
      return {
        at: halfSpan * Math.cos(angle),
        y: drop * (Math.sin(angle) - 1),
        out: out / length,
        up: up / length,
      }
    }),
  )
  // Developed length counts from the crown, so the finish is centred on it.
  const middle = stations.at(-1)!.arc / 2
  return stations.map((station) => ({ ...station, arc: station.arc - middle }))
}

function barrelTriangles(shape: Barrel) {
  const { origin, span, along } = shape
  const stations = barrelStations(shape)
  const vertex = ([s, t]: Point): Vertex => {
    const { y, arc, out, up } = sample(stations, s)
    return {
      position: [origin[0] + span[0] * s + along[0] * t, y, origin[1] + span[1] * s + along[1] * t],
      normal: [span[0] * out, up, span[1] * out],
      // The vault unrolled flat about its crown, in the metric UVs a flat ceiling uses.
      uv: [origin[0] + span[0] * arc + along[0] * t, -(origin[1] + span[1] * arc + along[1] * t)],
    }
  }
  return (pieces: MultiPolygon): Triangle[] =>
    pieces.flatMap(triangulate).flatMap((corners) => {
      const local = corners.map(([x, z]): Point => {
        const dx = x - origin[0]
        const dz = z - origin[1]
        return [dx * span[0] + dz * span[1], dx * along[0] + dz * along[1]]
      })
      const low = Math.min(...local.map(([s]) => s))
      const high = Math.max(...local.map(([s]) => s))
      const triangles: Triangle[] = []
      for (let i = 1; i < stations.length; i += 1) {
        // The outer facets also take what rounding leaves past the springline.
        const from = i === 1 ? Number.NEGATIVE_INFINITY : stations[i - 1]!.at
        const to = i === stations.length - 1 ? Number.POSITIVE_INFINITY : stations[i]!.at
        if (high <= from || low >= to) continue
        const facet = clip(clip(local, from, 1), to, -1).map(vertex)
        for (let k = 2; k < facet.length; k += 1)
          triangles.push([facet[0]!, facet[k - 1]!, facet[k]!])
      }
      return triangles
    })
}

/** The part of a convex polygon on one side (`keep` 1 = above, -1 = below) of `s = limit`. */
function clip(polygon: readonly Point[], limit: number, keep: 1 | -1): Point[] {
  if (!Number.isFinite(limit)) return [...polygon]
  return polygon.flatMap((a, i) => {
    const b = polygon[(i + 1) % polygon.length]!
    const da = (a[0] - limit) * keep
    const db = (b[0] - limit) * keep
    const kept: Point[] = da >= 0 ? [a] : []
    if ((da > 0 && db < 0) || (da < 0 && db > 0))
      kept.push([limit, a[1] + ((b[1] - a[1]) * da) / (da - db)])
    return kept
  })
}

function covedStations({ reach, drop, segments }: Coved): Station[] {
  return developed(
    Array.from({ length: segments + 1 }, (_, i) => {
      const angle = (Math.PI / 2) * (i / segments)
      const out = Math.cos(angle) / reach
      const up = Math.sin(angle) / drop
      const length = Math.hypot(out, up)
      return {
        at: i === segments ? reach : reach * (1 - Math.cos(angle)),
        y: i === segments ? 0 : drop * (Math.sin(angle) - 1),
        out: i === segments ? 0 : out / length,
        up: i === segments ? 1 : up / length,
      }
    }),
  )
}

/**
 * Each corner of the outline moved in by `distance`: one mitred point in a corner of the room, an
 * arc of points about a corner that projects into it.
 */
function cornersAt(outline: Ring, distance: number): Ring[] {
  return outline.map((corner, i) => {
    const before = outline[(i + outline.length - 1) % outline.length]!
    const after = outline[(i + 1) % outline.length]!
    const first = inwardNormal(before, corner) ?? [0, 0]
    const second = inwardNormal(corner, after) ?? [0, 0]
    const cosine = first[0] * second[0] + first[1] * second[1]
    const turn = Math.atan2(first[0] * second[1] - first[1] * second[0], cosine)
    if (turn >= -1e-4) {
      const mitre = distance / Math.max(1 + cosine, 1e-6)
      return [
        [corner[0] + (first[0] + second[0]) * mitre, corner[1] + (first[1] + second[1]) * mitre],
      ]
    }
    const steps = Math.max(1, Math.ceil(-turn / FAN_STEP))
    return Array.from({ length: steps + 1 }, (_, k): [number, number] => {
      const angle = (turn * k) / steps
      const x = first[0] * Math.cos(angle) - first[1] * Math.sin(angle)
      const z = first[0] * Math.sin(angle) + first[1] * Math.cos(angle)
      return [corner[0] + x * distance, corner[1] + z * distance]
    })
  })
}

/** Between two contours, the facets that turn about the projecting corners. */
function turnFacets(outline: Ring, near: number, far: number): Ring[] {
  const outer = cornersAt(outline, near)
  return cornersAt(outline, far).flatMap((points, i) =>
    points.slice(1).map((point, k): Ring => {
      const from = outer[i]!
      return near === 0
        ? [outline[i]!, points[k]!, point]
        : [from[k]!, points[k]!, point, from[k + 1]!]
    }),
  )
}

/** Whether the coves of two walls that are not neighbours would run into each other. */
function covesCollide(outline: Ring, reach: number): boolean {
  const corners = cornersAt(outline, reach)
  return corners.some((points, i) => {
    const next = (i + 1) % outline.length
    const from = points.at(-1)!
    const to = corners[next]![0]!
    const wall = [outline[next]![0] - outline[i]![0], outline[next]![1] - outline[i]![1]] as const
    const run = (to[0] - from[0]) * wall[0] + (to[1] - from[1]) * wall[1]
    return run <= 0 || points.some((point) => nearestWall(point, outline).distance < reach - SNAP)
  })
}

/** The cove facet by facet, one per wall (or step of a turn) and station, and its flat middle. */
function coveFacets(outline: Ring, stations: readonly Station[]): MultiPolygon {
  const contours = stations.map(({ at }) => cornersAt(outline, at))
  const facets = stations.slice(1).flatMap(({ at }, i): Ring[] => {
    const near = contours[i]!
    const far = contours[i + 1]!
    return [
      ...outline.map((_, wall): Ring => {
        const next = (wall + 1) % outline.length
        return [near[wall]!.at(-1)!, near[next]![0]!, far[next]![0]!, far[wall]!.at(-1)!]
      }),
      ...turnFacets(outline, stations[i]!.at, at),
    ]
  })
  return [...facets, contours.at(-1)!.flat()].map((outer) => ({ outer, holes: [] }))
}

/**
 * The same cove where parts of the room are too tight for it: each contour is what the walls leave
 * at that distance, so coves that meet end in a pocket below the crown.
 */
function collidingCove(outline: Ring, stations: readonly Station[]): MultiPolygon {
  const contours = stations.map(
    ({ at }, i): MultiPolygon => (i === 0 ? [{ outer: outline, holes: [] }] : inset(outline, at)),
  )
  return contours.flatMap((contour, i) => {
    const next = stations[i + 1]
    const turns = next ? turnFacets(outline, stations[i]!.at, next.at) : []
    return contour.flatMap((part): MultiPolygon => {
      const inner = (contours[i + 1] ?? []).map((polygon) => polygon.outer)
      const band: Polygon = {
        outer: part.outer,
        holes: inner.filter((ring) => insideRing(ring[0]!, part.outer)),
      }
      if (!turns.length) return [band]
      return [
        ...difference([band], union(turns)),
        ...turns.flatMap((turn) => intersection([band], turn)),
      ]
    })
  })
}

/** What is left of the outline further than `distance` from every wall. */
function inset(outline: Ring, distance: number): MultiPolygon {
  const strips = outline.flatMap((a, i): Ring[] => {
    const b = outline[(i + 1) % outline.length]!
    const inward = inwardNormal(a, b)
    if (!inward) return []
    const [nx, nz] = inward
    // A millimetre past the wall line, so rounding leaves no sliver along it.
    const past = 1e-3
    return [
      [
        [a[0] - nx * past, a[1] - nz * past],
        [b[0] - nx * past, b[1] - nz * past],
        [b[0] + nx * distance, b[1] + nz * distance],
        [a[0] + nx * distance, a[1] + nz * distance],
      ],
    ]
  })
  return difference(outline, union([...strips, ...turnFacets(outline, 0, distance)]))
}

/** Unit normal into the room, for an outline wound with a positive signed area. */
function inwardNormal(a: Point, b: Point): Point | null {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  const length = Math.hypot(dx, dz)
  return length < 1e-6 ? null : [-dz / length, dx / length]
}

function signedArea(ring: readonly Point[]): number {
  return ring.reduce((sum, [x, z], i) => {
    const [nx, nz] = ring[(i + 1) % ring.length]!
    return sum + (x * nz - nx * z) / 2
  }, 0)
}

function covedTriangles(shape: Coved) {
  const outline = shape.outline
    .filter(([x, z], i, ring) => {
      const [nx, nz] = ring[(i + 1) % ring.length]!
      return Math.hypot(nx - x, nz - z) > SNAP
    })
    .map(([x, z]): [number, number] => [x, z])
  if (signedArea(outline) < 0) outline.reverse()
  const stations = covedStations(shape)
  const total = stations.at(-1)!.arc
  const facets = covesCollide(outline, shape.reach)
    ? collidingCove(outline, stations)
    : coveFacets(outline, stations)

  const place = ([x, z]: Point, wall: NearestWall): Vertex => {
    const raw = nearestWall([x, z], outline).distance
    const on = stations.find(({ at }) => Math.abs(at - raw) < SNAP)
    const { at, y, arc, out, up } = on ?? sample(stations, Math.min(raw, shape.reach))
    const [ox, oz] = wall.outwardAt([x, z])
    // Unrolled outwards from the flat middle, whose UVs it continues.
    const slide = total - arc - (shape.reach - at)
    return {
      position: [x, y, z],
      normal: [ox * out, up, oz * out],
      uv: [x + ox * slide, -(z + oz * slide)],
    }
  }
  return (pieces: MultiPolygon): Triangle[] => {
    const whole =
      pieces.length === 1 &&
      pieces[0]!.holes.length === 0 &&
      Math.abs(Math.abs(signedArea(pieces[0]!.outer)) - signedArea(outline)) < 1e-6
    return (whole ? facets : facets.flatMap((facet) => intersection([facet], pieces)))
      .flatMap(triangulate)
      .map((corners) => {
        // One wall per triangle keeps the mitre crisp and the curve smooth on each side of it.
        const middle: Point = [
          (corners[0][0] + corners[1][0] + corners[2][0]) / 3,
          (corners[0][1] + corners[1][1] + corners[2][1]) / 3,
        ]
        const wall = nearestWall(middle, outline)
        return corners.map((corner) => place(corner, wall)) as Triangle
      })
  }
}

function insideRing([x, z]: Point, ring: readonly Point[]): boolean {
  let inside = false
  for (let i = 0; i < ring.length; i += 1) {
    const [ax, az] = ring[i]!
    const [bx, bz] = ring[(i + 1) % ring.length]!
    if (az > z !== bz > z && x < ax + ((z - az) * (bx - ax)) / (bz - az)) inside = !inside
  }
  return inside
}

type NearestWall = { distance: number; outwardAt: (point: Point) => Point }

/** The wall line nearest a point, and the way out through it — radial about a salient corner. */
function nearestWall(point: Point, outline: readonly Point[]): NearestWall {
  let best = Number.POSITIVE_INFINITY
  let edge = 0
  let foot = 0
  for (let i = 0; i < outline.length; i += 1) {
    const a = outline[i]!
    const b = outline[(i + 1) % outline.length]!
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const t = Math.min(
      1,
      Math.max(0, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / (dx * dx + dz * dz || 1)),
    )
    const distance = Math.hypot(point[0] - a[0] - t * dx, point[1] - a[1] - t * dz)
    if (distance >= best) continue
    best = distance
    edge = i
    foot = t
  }
  const a = outline[edge]!
  const b = outline[(edge + 1) % outline.length]!
  const corner = foot <= 1e-9 ? a : foot >= 1 - 1e-9 ? b : null
  const inward = inwardNormal(a, b) ?? [0, 0]
  const toward = (from: Point): Point | null => {
    if (!corner) return [-inward[0], -inward[1]]
    const dx = corner[0] - from[0]
    const dz = corner[1] - from[1]
    const length = Math.hypot(dx, dz)
    return length < SNAP ? null : [dx / length, dz / length]
  }
  const fallback = toward(point) ?? [-inward[0], -inward[1]]
  return { distance: best, outwardAt: (at) => toward(at) ?? fallback }
}

/** Closes the rim up to the crown along the outline and the holes, but not between painted parts. */
function addSkirts(
  mesh: MeshBuilder,
  triangles: readonly Triangle[],
  rims: readonly (readonly Point[])[],
) {
  const key = ({ position }: Vertex) =>
    `${Math.round(position[0] * 1e4)},${Math.round(position[2] * 1e4)}`
  const edges = new Map<string, { a: Vertex; b: Vertex; opposite: Vertex; uses: number }>()
  for (const triangle of triangles)
    for (let i = 0; i < 3; i += 1) {
      const a = triangle[i]!
      const b = triangle[(i + 1) % 3]!
      const id = [key(a), key(b)].sort().join('|')
      const edge = edges.get(id)
      if (edge) edge.uses += 1
      else edges.set(id, { a, b, opposite: triangle[(i + 2) % 3]!, uses: 1 })
    }
  for (const { a, b, opposite, uses } of edges.values()) {
    const [ax, ay, az] = a.position
    const [bx, by, bz] = b.position
    const length = Math.hypot(bx - ax, bz - az)
    if (uses !== 1 || length < 1e-4 || (ay > -1e-4 && by > -1e-4)) continue
    const middle: Point = [(ax + bx) / 2, (az + bz) / 2]
    if (!rims.some((rim) => nearestWall(middle, rim).distance < SNAP)) continue
    // Faces the vault, so that BackSide draws it to whoever looks at the open end.
    let nx = -(bz - az) / length
    let nz = (bx - ax) / length
    if ((opposite.position[0] - ax) * nx + (opposite.position[2] - az) * nz < 0) {
      nx = -nx
      nz = -nz
    }
    const corner = (x: number, y: number, z: number, u: number): Vertex => ({
      position: [x, y, z],
      normal: [nx, 0, nz],
      uv: [u, y],
    })
    const start = (ax * (bx - ax) + az * (bz - az)) / length
    const low = [corner(ax, ay, az, start), corner(bx, by, bz, start + length)] as const
    const high = [corner(ax, 0, az, start), corner(bx, 0, bz, start + length)] as const
    mesh.triangle(low[0], low[1], high[1])
    mesh.triangle(low[0], high[1], high[0])
  }
}
