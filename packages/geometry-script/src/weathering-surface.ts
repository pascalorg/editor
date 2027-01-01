import * as THREE from 'three'

/** Vertices closer than this (m) are one point of the surface. */
const WELD = 1e-4
/** Neighbours that turn less than this (rad) are one flat facet. */
const FLAT = 0.02
/** Turn (rad) past which an edge is a sharp corner, not a step of a round. */
const SHARP = 0.9
/** Curvature (1/m) at which a round starts to wear, and at which it is worn: 11 cm to 25 mm. */
const WORN = [9, 40] as const
/** Curvature (1/m) from which a strip belongs to a pipe or a dome, not to a flat face. */
const ROUND = 1.5
/** Turn (rad) a bevel makes from one face to the next. A rod or a ball turns on and on. */
const BEVEL_TURN = [2.6, 5] as const
/** Wear left on a rod, a ring or a ball, which is all edge. */
const ROUND_WEAR = 0.12
/** Width (m) under which a sharp little part wears whole, as a bolt head does. */
const SMALL = [0.007, 0.016] as const
/** Wear spills this far (m) from an edge onto the flat face beside it, and at most this share. */
const SPILL = { reach: 0.014, share: 0.2, least: 0.0012 } as const

const { smoothstep, clamp } = THREE.MathUtils

/**
 * The drawn triangles of a mesh, free to be cut: `points` (metres, frame of the build) and `values`
 * per vertex, then `corners`, `slots` and `edge` per triangle. `edge` is the wear, 0 … 1, at a
 * corner: it stops dead at the border of a face, so a vertex cannot hold it.
 */
export type Surface = {
  points: number[]
  attributes: { name: string; size: number; values: number[] }[]
  corners: number[]
  slots: number[]
  edge: number[]
  mirrored: boolean
}

export function readSurface(mesh: THREE.Mesh, toBuild: THREE.Matrix4): Surface {
  const { geometry } = mesh
  const position = geometry.getAttribute('position')
  const index = geometry.index
  const drawn = index?.count ?? position.count
  const first = geometry.drawRange.start
  const last = Math.min(drawn, first + geometry.drawRange.count)
  const mirrored = toBuild.determinant() < 0
  const groups = Array.isArray(mesh.material)
    ? geometry.groups
    : [{ start: 0, count: drawn, materialIndex: 0 }]
  const corners: number[] = []
  const slots: number[] = []
  for (const { start, count, materialIndex } of groups)
    for (let i = Math.max(first, start); i + 2 < Math.min(last, start + count); i += 3) {
      const tri = [i, i + 1, i + 2].map((k) => (index ? index.getX(k) : k))
      corners.push(...(mirrored ? tri.reverse() : tri))
      slots.push(materialIndex ?? 0)
    }
  const point = new THREE.Vector3()
  const points: number[] = []
  for (let i = 0; i < position.count; i++)
    points.push(...point.fromBufferAttribute(position, i).applyMatrix4(toBuild))
  const attributes = Object.entries(geometry.attributes)
    .filter(([name]) => name !== '_weathering')
    .map(([name, attribute]) => {
      const values: number[] = []
      for (let i = 0; i < attribute.count; i++)
        for (let k = 0; k < attribute.itemSize; k++) values.push(attribute.getComponent(i, k))
      return { name, size: attribute.itemSize, values }
    })
  return { points, attributes, corners, slots, edge: corners.map(() => 0), mirrored }
}

/** A new vertex at `point`, its values the weighted ones of `from`. */
export function addVertex(
  surface: Surface,
  point: readonly number[],
  from: readonly number[],
  weights: readonly number[],
): number {
  const id = surface.points.length / 3
  surface.points.push(...point)
  for (const { name, size, values } of surface.attributes) {
    // A texture runs on past a triangle. A normal does not.
    const by = name === 'normal' ? weights.map((w) => Math.max(0, w)) : weights
    const mixed = Array.from({ length: size }, (_, k) =>
      from.reduce((sum, v, i) => sum + values[v * size + k]! * by[i]!, 0),
    )
    if (name === 'normal') {
      const length = Math.hypot(...mixed) || 1
      values.push(...mixed.map((v) => v / length))
    } else values.push(...mixed)
  }
  return id
}

export function weldPoints(points: readonly number[]): Uint32Array {
  const ids = new Map<string, number>()
  const welded = new Uint32Array(points.length / 3)
  for (let i = 0; i < welded.length; i++) {
    const key = `${Math.round(points[i * 3]! / WELD)},${Math.round(points[i * 3 + 1]! / WELD)},${Math.round(points[i * 3 + 2]! / WELD)}`
    let id = ids.get(key)
    if (id === undefined) {
      id = ids.size
      ids.set(key, id)
    }
    welded[i] = id
  }
  return welded
}

/** Roots of a set of numbers joined two by two. */
function union(count: number) {
  const parent = Uint32Array.from({ length: count }, (_, i) => i)
  const find = (i: number) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!
      i = parent[i]!
    }
    return i
  }
  const join = (a: number, b: number) => {
    parent[find(a)] = find(b)
  }
  return { find, join }
}

type Edge = { side: number; twin: number; turn: number; convex: boolean }

/** Flat facets, however they are cut into triangles, and how each one meets its neighbours. */
function readFacets({ points, corners }: Surface, welded: Uint32Array) {
  const count = corners.length / 3
  const at = (corner: number, out: THREE.Vector3) => out.fromArray(points, corners[corner]! * 3)
  const [a, b, c] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]
  const normals = Array.from({ length: count }, () => new THREE.Vector3())
  const areas = new Float64Array(count)
  const lengths = new Float64Array(count * 3)
  // Each side of a triangle, met by its neighbour in the opposite direction.
  const span = points.length / 3
  const sides = new Map<number, number>()
  for (let t = 0; t < count; t++) {
    at(t * 3, a)
    at(t * 3 + 1, b)
    at(t * 3 + 2, c)
    lengths[t * 3] = a.distanceTo(b)
    lengths[t * 3 + 1] = b.distanceTo(c)
    lengths[t * 3 + 2] = c.distanceTo(a)
    const normal = normals[t]!.crossVectors(b.sub(a), c.sub(a))
    areas[t] = normal.length() / 2
    if (areas[t]! < 1e-12) continue
    normal.normalize()
    for (let s = 0; s < 3; s++) {
      const from = welded[corners[t * 3 + s]!]!
      const to = welded[corners[t * 3 + ((s + 1) % 3)]!]!
      if (from !== to) sides.set(from * span + to, t * 3 + s)
    }
  }
  const facets = union(count)
  const inside = new Uint8Array(count * 3)
  const edges: Edge[] = []
  for (const [key, side] of sides) {
    const twin = sides.get((key % span) * span + Math.floor(key / span))
    if (twin === undefined) continue
    const [t, u] = [Math.floor(side / 3), Math.floor(twin / 3)]
    const turn = Math.acos(clamp(normals[t]!.dot(normals[u]!), -1, 1))
    if (turn < FLAT) {
      facets.join(t, u)
      inside[side] = 1
      continue
    }
    // The far corner of the neighbour lies under this face on a convex edge, over it in a joint.
    at(u * 3 + ((twin + 2) % 3), b).sub(at(side, a))
    edges.push({ side, twin, turn, convex: b.dot(normals[t]!) < 0 })
  }
  const area = new Float64Array(count)
  const rim = new Float64Array(count)
  for (let t = 0; t < count; t++) {
    const f = facets.find(t)
    area[f]! += areas[t]!
    for (let s = 0; s < 3; s++) if (!inside[t * 3 + s]) rim[f]! += lengths[t * 3 + s]!
  }
  const width = area.map((value, f) => (rim[f]! > 0 ? (2 * value) / rim[f]! : 0))
  const facetOf = (corner: number) => facets.find(Math.floor(corner / 3))
  return { count, normals, areas, lengths, edges, inside, area, width, facetOf }
}

/**
 * Writes the wear of every convex edge into `surface.edge`: whole bevels and rounds of any radius a
 * hand would feel, small sharp details, and a band cut into the flat faces beside them.
 */
export function wearEdges(surface: Surface): void {
  const welded = weldPoints(surface.points)
  const { count, normals, lengths, edges, inside, area, width, facetOf } = readFacets(
    surface,
    welded,
  )

  // A strip of a round turns by its own width. Runs of strips make one round.
  const curvature = new Float64Array(count)
  const corner = new Float64Array(count)
  for (const { side, twin, turn, convex } of edges) {
    if (!convex) continue
    const f = facetOf(side)
    const across = Math.max(width[f]!, 1e-9)
    if (turn < SHARP) {
      if (width[facetOf(twin)]! < across * 4) curvature[f] = Math.max(curvature[f]!, turn / across)
    } else corner[f] = Math.max(corner[f]!, 1 - smoothstep(across, ...SMALL))
  }
  const rounds = union(count)
  const curved = (f: number) => curvature[f]! > WORN[0]
  for (const { side, twin, turn, convex } of edges)
    if (convex && turn < SHARP && curved(facetOf(side)) && curved(facetOf(twin)))
      rounds.join(facetOf(side), facetOf(twin))
  const roundArea = new Float64Array(count)
  const roundRim = new Float64Array(count)
  const roundTurn = new Float64Array(count)
  for (let f = 0; f < count; f++) {
    if (!curved(f)) continue
    const r = rounds.find(f)
    roundArea[r]! += area[f]!
    roundTurn[r]! += area[f]! * curvature[f]!
  }
  for (const { side, twin } of edges) {
    const f = facetOf(side)
    if (curved(f) && (!curved(facetOf(twin)) || rounds.find(f) !== rounds.find(facetOf(twin))))
      roundRim[rounds.find(f)]! += lengths[side]!
  }
  const worn = new Float64Array(count)
  for (let f = 0; f < count; f++) {
    if (curved(f)) {
      const r = rounds.find(f)
      const turned = (2 * roundTurn[r]!) / Math.max(roundRim[r]!, 1e-9)
      const bevel = 1 - (1 - ROUND_WEAR) * smoothstep(turned, ...BEVEL_TURN)
      worn[f] = smoothstep(curvature[f]!, ...WORN) * bevel
    }
    if (curvature[f]! < ROUND) worn[f] = Math.max(worn[f]!, corner[f]!)
  }

  // Within a round the wear runs on from facet to facet.
  const sum = new Float64Array(surface.points.length / 3)
  const share = new Float64Array(surface.points.length / 3)
  const each = (visit: (corner: number, id: number, wear: number) => void) => {
    for (let i = 0; i < count * 3; i++) visit(i, welded[surface.corners[i]!]!, worn[facetOf(i)]!)
  }
  each((_, id, wear) => {
    if (wear < 0.05) return
    sum[id]! += wear
    share[id]!++
  })
  each((i, id, wear) => {
    if (wear >= 0.05) surface.edge[i] = sum[id]! / share[id]!
  })

  const lines = new Float64Array(count * 3)
  for (const { side, twin, turn, convex } of edges)
    if (convex)
      lines[side] = Math.max(worn[facetOf(twin)]!, turn < SHARP ? 0 : smoothstep(turn, 0.6, 1.2))
  const faces = new Map<number, number[]>()
  for (let t = 0; t < count; t++) {
    const f = facetOf(t * 3)
    if (worn[f]! < 0.05 && curvature[f]! < ROUND) faces.set(f, [...(faces.get(f) ?? []), t])
  }
  for (const [f, triangles] of faces) {
    const reach = Math.min(SPILL.reach, width[f]! * SPILL.share)
    if (reach > SPILL.least) spill(surface, welded, triangles, inside, lines, normals[f]!, reach)
  }
}

/**
 * Draws the worn border of a flat facet: its rim moves inward by `reach` and a strip fills the gap,
 * worn along the rim and clean inside. The rim itself is not cut, so no neighbour opens a crack.
 */
function spill(
  surface: Surface,
  welded: Uint32Array,
  triangles: number[],
  inside: Uint8Array,
  lines: Float64Array,
  normal: THREE.Vector3,
  reach: number,
): void {
  const { points, corners, slots, edge } = surface
  const rim = triangles.flatMap((t) => [0, 1, 2].map((s) => t * 3 + s)).filter((i) => !inside[i])
  if (!rim.some((side) => lines[side]! > 0.05)) return
  const next = (side: number) => side - (side % 3) + ((side + 1) % 3)
  const point = (vertex: number) => new THREE.Vector3().fromArray(points, vertex * 3)
  const turns = new Map<number, THREE.Vector3[]>()
  for (const side of rim) {
    const [from, to] = [corners[side]!, corners[next(side)]!]
    const inward = normal
      .clone()
      .cross(point(to).sub(point(from)))
      .normalize()
    for (const vertex of [from, to]) {
      const id = welded[vertex]!
      turns.set(id, [...(turns.get(id) ?? []), inward])
    }
  }
  if ([...turns.values()].some((inward) => inward.length !== 2)) return
  const shift = (id: number, by: number) => {
    const [a, b] = turns.get(id) as [THREE.Vector3, THREE.Vector3]
    return a
      .clone()
      .add(b)
      .multiplyScalar(by / Math.max(1 + a.dot(b), 0.5))
  }
  const areaOf = (t: number, by: number) => {
    const [a, b, c] = [0, 1, 2].map((s) => {
      const vertex = corners[t * 3 + s]!
      const moved = point(vertex)
      return turns.has(welded[vertex]!) ? moved.add(shift(welded[vertex]!, by)) : moved
    }) as [THREE.Vector3, THREE.Vector3, THREE.Vector3]
    return b.sub(a).cross(c.sub(a)).dot(normal)
  }
  // A triangle that would turn over says the face is too narrow there for this much.
  let by = reach
  while (triangles.some((t) => areaOf(t, by) < 0.15 * areaOf(t, 0))) {
    by /= 2
    if (by < SPILL.least) return
  }

  const drawn = new Map(triangles.map((t) => [t, corners.slice(t * 3, t * 3 + 3)]))
  const around = new Map<number, number[][]>()
  for (const tri of drawn.values())
    for (const vertex of tri) around.set(vertex, [...(around.get(vertex) ?? []), tri])
  const moved = new Map<number, number>()
  const triangle = new THREE.Triangle()
  const weights = new THREE.Vector3()
  const inset = (vertex: number): number => {
    const id = welded[vertex]!
    if (!turns.has(id)) return vertex
    const known = moved.get(vertex)
    if (known !== undefined) return known
    const target = point(vertex).add(shift(id, by))
    // Its values come from the triangle it now stands in, so texture and shading stay in place.
    let best = { least: Number.NEGATIVE_INFINITY, from: [vertex], weights: [1] }
    for (const from of around.get(vertex)!) {
      triangle.set(point(from[0]!), point(from[1]!), point(from[2]!))
      if (!triangle.getBarycoord(target, weights)) continue
      const least = Math.min(...weights)
      if (least > best.least) best = { least, from, weights: weights.toArray() }
    }
    const placed = addVertex(surface, target.toArray(), best.from, best.weights)
    moved.set(vertex, placed)
    return placed
  }
  for (const side of rim) {
    const tri = drawn.get(Math.floor(side / 3))!
    const [from, to] = [tri[side % 3]!, tri[(side + 1) % 3]!]
    const wear = lines[side]!
    corners.push(from, to, inset(to), from, inset(to), inset(from))
    edge.push(wear, wear, 0, wear, 0, 0)
    slots.push(slots[Math.floor(side / 3)]!, slots[Math.floor(side / 3)]!)
  }
  for (const [t, tri] of drawn) for (let s = 0; s < 3; s++) corners[t * 3 + s] = inset(tri[s]!)
}
