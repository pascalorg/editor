import { BufferGeometry, Float32BufferAttribute, ShapeUtils, Vector2 } from 'three'

// A section is taken before the palette is split. Float32 CSG vertices can differ
// by several ulps across a seam, including where a finish meets the edge slot.
const EPS = 0.000005
type Point = { x: number; z: number }
type Segment = [Point, Point]
type Vertex = number[]

function inside(point: Vector2, loop: Vector2[]) {
  let hit = false
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const a = loop[i]!,
      b = loop[j]!
    if (
      a.y > point.y !== b.y > point.y &&
      point.x < a.x + ((point.y - a.y) * (b.x - a.x)) / (b.y - a.y)
    )
      hit = !hit
  }
  return hit
}

function sectionLoops(segments: Segment[]) {
  const vertices: Vector2[] = []
  const grid = new Map<string, number>()
  const weld = ({ x, z }: Point) => {
    const i = Math.round(x / EPS),
      j = Math.round(z / EPS)
    for (let a = i - 1; a <= i + 1; a++)
      for (let b = j - 1; b <= j + 1; b++) {
        const index = grid.get(`${a}:${b}`)
        if (index === undefined) continue
        const v = vertices[index]!
        if (Math.abs(v.x - x) <= EPS && Math.abs(v.y - z) <= EPS) return index
      }
    const index = vertices.length
    vertices.push(new Vector2(x, z))
    grid.set(`${i}:${j}`, index)
    return index
  }
  const lines = segments.map(([a, b]) => [weld(a), weld(b)] as const)
  const edges = new Map<number, Set<number>>()
  const toggle = (a: number, b: number) => {
    let neighbours = edges.get(a)
    if (!neighbours) {
      neighbours = new Set()
      edges.set(a, neighbours)
    }
    if (!neighbours.delete(b)) neighbours.add(b)
  }
  // Split T junctions before cancellation. An internal seam may be one long
  // edge on one face and several shorter edges on the other.
  for (const [a, b] of lines) {
    if (a === b) continue
    const start = vertices[a]!,
      end = vertices[b]!
    const dx = end.x - start.x,
      dz = end.y - start.y,
      length = Math.hypot(dx, dz)
    const stops = [
      { index: a, t: 0 },
      { index: b, t: length },
    ]
    for (const [index, v] of vertices.entries()) {
      if (index === a || index === b) continue
      const x = v.x - start.x,
        z = v.y - start.y
      if (Math.abs(x * dz - z * dx) > EPS * length) continue
      const t = (x * dx + z * dz) / length
      if (t > EPS && t < length - EPS) stops.push({ index, t })
    }
    stops.sort((p, q) => p.t - q.t)
    for (let i = 1; i < stops.length; i++) {
      const u = stops[i - 1]!.index,
        v = stops[i]!.index
      toggle(u, v)
      toggle(v, u)
    }
  }
  const loops: Vector2[][] = []
  for (const [start, links] of edges) {
    if (!links.size) continue
    const loop: Vector2[] = []
    let current = start,
      previous = -1
    do {
      const neighbours = edges.get(current)!
      if (neighbours.size !== 2) throw new Error('Non-manifold wall section')
      loop.push(vertices[current]!)
      const next = [...neighbours].find((v) => v !== previous)!
      neighbours.clear()
      previous = current
      current = next
    } while (current !== start)
    if (loop.length >= 3 && Math.abs(ShapeUtils.area(loop)) > EPS * EPS) loops.push(loop)
  }
  return loops
}

function cap(segments: Segment[], y: number, normal: number, emit: (v: Vertex) => void) {
  const loops = sectionLoops(segments).sort(
    (a, b) => Math.abs(ShapeUtils.area(b)) - Math.abs(ShapeUtils.area(a)),
  )
  const shells: { outer: Vector2[]; holes: Vector2[][] }[] = []
  for (const loop of loops) {
    const shell = [...shells]
      .reverse()
      .find(
        ({ outer, holes }) => inside(loop[0]!, outer) && !holes.some((h) => inside(loop[0]!, h)),
      )
    if (shell) shell.holes.push(loop)
    else shells.push({ outer: loop, holes: [] })
  }
  for (const { outer, holes } of shells) {
    const triangles = ShapeUtils.triangulateShape(outer, holes)
    const points = [...outer, ...holes.flat()]
    let area = 0
    for (const indices of triangles) {
      const [a, b, c] = indices.map((i) => points[i]!) as [Vector2, Vector2, Vector2]
      const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
      area += Math.abs(cross) / 2
      for (const { x, y: z } of cross * normal > 0 ? [a, c, b] : [a, b, c])
        emit([x, y, z, 0, normal, 0, x, z, x, z])
    }
    const expected =
      Math.abs(ShapeUtils.area(outer)) -
      holes.reduce((sum, h) => sum + Math.abs(ShapeUtils.area(h)), 0)
    // A short wall mitred between thick ones can have an outline that crosses itself. Its cap then
    // covers more than the outline's signed area, as the wall's own top does; only a gap is a failure.
    if (expected - area > EPS * Math.max(1, expected)) throw new Error('Incomplete wall section')
  }
}

export function clip(vertices: Vertex[], limit: number, sign: number, axis = 1) {
  const result: Vertex[] = []
  for (const [i, a] of vertices.entries()) {
    const b = vertices[(i + 1) % vertices.length]!
    const da = (a[axis]! - limit) * sign,
      db = (b[axis]! - limit) * sign
    if (da >= -EPS) result.push(Math.abs(da) <= EPS ? a.map((x, j) => (j === axis ? limit : x)) : a)
    if ((da < -EPS && db > EPS) || (da > EPS && db < -EPS)) {
      const v = a.map((x, j) => x + ((b[j]! - x) * da) / (da - db))
      v[axis] = limit
      result.push(v)
    }
  }
  return result
}

/** Clip a closed body across all its draw ranges, or an open finish without caps. */
export function wallBand(
  source: BufferGeometry,
  [low, high]: readonly [number, number],
  edge: number | null = 0,
) {
  if (!(low < high)) throw new Error('Invalid wall band')
  const output = new BufferGeometry()
  const position = source.getAttribute('position')
  if (!position) return output
  const normal = source.getAttribute('normal'),
    uv = source.getAttribute('uv'),
    uv2 = source.getAttribute('uv2')
  const read = (offset: number) => {
    const i = source.index?.getX(offset) ?? offset
    return [
      position.getX(i),
      position.getY(i),
      position.getZ(i),
      normal?.getX(i) ?? 0,
      normal?.getY(i) ?? 0,
      normal?.getZ(i) ?? 0,
      uv?.getX(i) ?? 0,
      uv?.getY(i) ?? 0,
      uv2?.getX(i) ?? 0,
      uv2?.getY(i) ?? 0,
    ]
  }
  const data = new Map<number, number[]>()
  const bucket = (slot: number) => {
    let values = data.get(slot)
    if (!values) {
      values = []
      data.set(slot, values)
    }
    return values
  }
  const sections: [Segment[], Segment[]] = [[], []]
  const groups = source.groups.length
    ? source.groups
    : [{ start: 0, count: source.index?.count ?? position.count, materialIndex: 0 }]
  for (const group of groups) {
    const out = bucket(group.materialIndex ?? 0)
    for (let i = group.start; i < group.start + group.count; i += 3) {
      const polygon = clip(clip([read(i), read(i + 1), read(i + 2)], low, 1), high, -1)
      if (polygon.length < 3) continue
      // At a coplanar ledge, keep the existing outward face only in its solid's band.
      if (polygon.every((v) => v[1] === low) && polygon[0]![4]! > 0) continue
      if (polygon.every((v) => v[1] === high) && polygon[0]![4]! < 0) continue
      if (edge !== null)
        for (const [j, a] of polygon.entries()) {
          const b = polygon[(j + 1) % polygon.length]!
          if (a[1] !== b[1] || (a[1] !== low && a[1] !== high)) continue
          sections[a[1] === low ? 0 : 1].push([
            { x: a[0]!, z: a[2]! },
            { x: b[0]!, z: b[2]! },
          ])
        }
      for (let k = 2; k < polygon.length; k++)
        out.push(...polygon[0]!, ...polygon[k - 1]!, ...polygon[k]!)
    }
  }
  if (edge !== null) {
    const out = bucket(edge)
    cap(sections[0], low, -1, (v) => out.push(...v))
    cap(sections[1], high, 1, (v) => out.push(...v))
  }
  const positions: number[] = [],
    normals: number[] = [],
    uvs: number[] = [],
    uvs2: number[] = []
  for (const [slot, values] of data) {
    if (!values.length) continue
    output.addGroup(positions.length / 3, values.length / 10, slot)
    for (let i = 0; i < values.length; i += 10) {
      positions.push(values[i]!, values[i + 1]!, values[i + 2]!)
      normals.push(values[i + 3]!, values[i + 4]!, values[i + 5]!)
      uvs.push(values[i + 6]!, values[i + 7]!)
      uvs2.push(values[i + 8]!, values[i + 9]!)
    }
  }
  output.setAttribute('position', new Float32BufferAttribute(positions, 3))
  output.setAttribute('normal', new Float32BufferAttribute(normals, 3))
  if (uv) output.setAttribute('uv', new Float32BufferAttribute(uvs, 2))
  if (uv2) output.setAttribute('uv2', new Float32BufferAttribute(uvs2, 2))
  output.userData = source.userData
  return output
}
