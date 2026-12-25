/**
 * Union, difference and intersection of polygons on a whole-number grid. Used through
 * `polygon-boolean.ts` only.
 *
 * It always ends. Points are whole grid units and every comparison is exact. Edges are cut where
 * they cross, at the nearest grid point, until none cross. A cut lies in the box of the edge it
 * cuts and never leads back, so the pieces are together as long as the edge was, counted along
 * both axes, and no piece is shorter than one unit: there is an end to cutting. What is left is one sweep over edges that
 * only meet at their ends. A shape that crosses itself, runs back on itself or repeats a point is
 * an input like any other.
 */
export type OverlayOperation = 'union' | 'difference' | 'intersection'
export type OverlayRing = readonly (readonly [number, number])[]
/** For each operand its polygons, each an outer ring and its holes. A ring is filled where it winds. */
export type OverlayOperand = readonly (readonly OverlayRing[])[]
type Point = [number, number]

export class OverlayLimitError extends Error {}

/** One piece of an outline, from its lower to its higher end by x, then z. */
type Edge = {
  from: number
  to: number
  /** The drawn edge it is a piece of. */
  source: number
  /** What the winding of each ring gains from below the edge to above it. */
  rings: number[]
  gains: number[]
}
/** A kept edge, walked with what is kept on its left. */
type Way = { from: number; to: number; source: number; used: boolean }
type Winding = { rings: number[]; counts: number[]; inside: boolean }

/** Above this many units a product of two lengths no longer fits a number exactly. */
const EXACT = 30_000_000
/** Two or three rounds are the rule. */
const MAX_ROUNDS = 200
/**
 * Edges are pulled onto the new corners they graze, half a unit away; from this round on also onto
 * drawn ones.
 */
const PULL_FROM = 2

export function overlay(
  operation: OverlayOperation,
  operands: readonly OverlayOperand[],
  scale: number,
  maxEdges = 1_000_000,
): Point[][][] {
  // The grid starts at the corner of the shapes, so that lengths stay small far from the origin.
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const operand of operands)
    for (const polygon of operand)
      for (const ring of polygon)
        for (const [x, z] of ring) {
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (z < minZ) minZ = z
          if (z > maxZ) maxZ = z
        }
  if (minX > maxX) return []
  const originX = Math.round(minX * scale)
  const originZ = Math.round(minZ * scale)
  const extent = Math.max(Math.round(maxX * scale) - originX, Math.round(maxZ * scale) - originZ)
  const exact = extent < EXACT

  const xs: number[] = []
  const zs: number[] = []
  const ids = new Map<number | string, number>()
  const vertex = (x: number, z: number): number => {
    const key = exact ? x * EXACT + z : `${x},${z}`
    let id = ids.get(key)
    if (id === undefined) {
      id = xs.length
      ids.set(key, id)
      xs.push(x)
      zs.push(z)
    }
    return id
  }
  /** Positive when a point is to the left of a line. */
  const side = (ax: number, az: number, bx: number, bz: number, px: number, pz: number): number => {
    if (exact) return (bx - ax) * (pz - az) - (bz - az) * (px - ax)
    // Points of the grid are whole and halves come doubled.
    return Number(BigInt(bx - ax) * BigInt(pz - az) - BigInt(bz - az) * BigInt(px - ax))
  }
  const sideOf = (edge: Edge, v: number) =>
    side(xs[edge.from]!, zs[edge.from]!, xs[edge.to]!, zs[edge.to]!, xs[v]!, zs[v]!)
  const before = (a: number, b: number) => xs[a]! - xs[b]! || zs[a]! - zs[b]!

  const ringOperand: number[] = []
  const ringPolygon: number[] = []
  const ringIsOuter: boolean[] = []
  /** Ends of the drawn edges, lower end first. */
  const sourceFrom: number[] = []
  const sourceTo: number[] = []
  let edges: Edge[] = []
  let polygonCount = 0
  operands.forEach((operand, operandIndex) => {
    for (const polygon of operand) {
      polygon.forEach((ring, index) => {
        const id = ringOperand.length
        ringOperand.push(operandIndex)
        ringPolygon.push(polygonCount)
        ringIsOuter.push(index === 0)
        const points = ring.map(([x, z]) =>
          vertex(Math.round(x * scale) - originX, Math.round(z * scale) - originZ),
        )
        for (let i = 0; i < points.length; i++) {
          const a = points[i]!
          const b = points[(i + 1) % points.length]!
          if (a === b) continue
          const forward = before(a, b) < 0
          const [from, to] = forward ? [a, b] : [b, a]
          edges.push({
            from,
            to,
            source: sourceFrom.length,
            rings: [id],
            gains: [forward ? 1 : -1],
          })
          sourceFrom.push(from)
          sourceTo.push(to)
        }
      })
      polygonCount += 1
    }
  })
  const drawn = xs.length

  // 1. Edges that lie on each other become one; edges that cross are cut, until none do.
  edges = merged(edges)
  let fresh = new Set(edges)
  for (let round = 0; fresh.size; round++) {
    if (round >= MAX_ROUNDS || edges.length > maxEdges)
      throw new OverlayLimitError(`Polygon outlines still cross after ${round} rounds`)
    edges.sort((a, b) => xs[a.from]! - xs[b.from]!)
    const count = edges.length
    const low = new Float64Array(count)
    const high = new Float64Array(count)
    const start = new Float64Array(count)
    const end = new Float64Array(count)
    const isFresh = new Uint8Array(count)
    for (let i = 0; i < count; i++) {
      const edge = edges[i]!
      const a = zs[edge.from]!
      const b = zs[edge.to]!
      low[i] = Math.min(a, b)
      high[i] = Math.max(a, b)
      start[i] = xs[edge.from]!
      end[i] = xs[edge.to]!
      isFresh[i] = fresh.has(edge) ? 1 : 0
    }
    const cuts = new Map<number, number[]>()
    const cut = (index: number, v: number) => {
      const edge = edges[index]!
      if (v === edge.from || v === edge.to) return
      const list = cuts.get(index)
      if (list) list.push(v)
      else cuts.set(index, [v])
    }
    const inBox = (index: number, v: number) =>
      xs[v]! >= start[index]! &&
      xs[v]! <= end[index]! &&
      zs[v]! >= low[index]! &&
      zs[v]! <= high[index]!
    const pull = (points: number[]) => {
      for (let i = 0; i < count; i++) {
        const edge = edges[i]!
        const reach = (end[i]! - start[i]! + high[i]! - low[i]!) / 2
        let first = 0
        for (let last = points.length; first < last; ) {
          const middle = (first + last) >> 1
          if (xs[points[middle]!]! < start[i]!) first = middle + 1
          else last = middle
        }
        for (; first < points.length && xs[points[first]!]! <= end[i]!; first++) {
          const v = points[first]!
          if (inBox(i, v) && Math.abs(sideOf(edge, v)) <= reach) cut(i, v)
        }
      }
    }
    for (let i = 0; i < count; i++) {
      const edge = edges[i]!
      for (let j = i + 1; j < count && start[j]! <= end[i]!; j++) {
        if (low[j]! > high[i]! || high[j]! < low[i]! || !(isFresh[i] || isFresh[j])) continue
        const other = edges[j]!
        const a = sideOf(edge, other.from)
        const b = sideOf(edge, other.to)
        if ((a > 0 && b > 0) || (a < 0 && b < 0)) continue
        const c = sideOf(other, edge.from)
        const d = sideOf(other, edge.to)
        if ((c > 0 && d > 0) || (c < 0 && d < 0)) continue
        if (a && b && c && d) {
          const v = crossing(edge, other)
          cut(i, v)
          cut(j, v)
          continue
        }
        if (!a && inBox(i, other.from)) cut(i, other.from)
        if (!b && inBox(i, other.to)) cut(i, other.to)
        if (!c && inBox(j, edge.from)) cut(j, edge.from)
        if (!d && inBox(j, edge.to)) cut(j, edge.to)
      }
    }
    // Edges that run nearly along each other would else meet again one unit further, and again.
    const all = edges.flatMap(({ from, to }) => [from, to]).concat(...cuts.values())
    const points = [...new Set(round < PULL_FROM ? all.filter((v) => v >= drawn) : all)]
    if (points.length) pull(points.sort(before))
    if (!cuts.size) break
    /** The way from one point to another over a third is no longer than straight on. */
    const between = (from: number, v: number, to: number) =>
      (xs[v]! - xs[from]!) * (xs[to]! - xs[v]!) >= 0 &&
      (zs[v]! - zs[from]!) * (zs[to]! - zs[v]!) >= 0
    const kept: Edge[] = []
    const pieces: Edge[] = []
    edges.forEach((edge, index) => {
      const at = cuts.get(index)
      if (!at) {
        kept.push(edge)
        return
      }
      const dx = xs[edge.to]! - xs[edge.from]!
      const dz = zs[edge.to]! - zs[edge.from]!
      const along = (v: number) => xs[v]! * dx + zs[v]! * dz
      at.sort((a, b) => along(a) - along(b) || before(a, b))
      let from = edge.from
      for (const to of [...at, edge.to]) {
        // Two rounded cuts can lie the wrong way round. What is left out comes back next round.
        if (from === to || !between(from, to, edge.to)) continue
        // A steep edge can lean the other way after a cut was moved to the grid.
        const forward = before(from, to) < 0
        pieces.push({
          from: forward ? from : to,
          to: forward ? to : from,
          source: edge.source,
          rings: edge.rings,
          gains: forward ? edge.gains : edge.gains.map((gain) => -gain),
        })
        from = to
      }
    })
    const next = merged([...kept, ...pieces])
    const old = new Set(kept)
    fresh = new Set(next.filter((edge) => !old.has(edge)))
    edges = next
  }

  function merged(all: Edge[]): Edge[] {
    const at = new Map<number, Edge | Edge[]>()
    const doubled: Edge[][] = []
    const size = xs.length
    for (const edge of all) {
      const key = edge.from * size + edge.to
      const same = at.get(key)
      if (!same) at.set(key, edge)
      else if (Array.isArray(same)) same.push(edge)
      else {
        const list = [same, edge]
        at.set(key, list)
        doubled.push(list)
      }
    }
    if (!doubled.length) return all
    const result: Edge[] = []
    for (const one of at.values()) {
      if (!Array.isArray(one)) {
        result.push(one)
        continue
      }
      const rings: number[] = []
      const gains: number[] = []
      let source = one[0]!.source
      for (const edge of one) {
        source = Math.min(source, edge.source)
        edge.rings.forEach((ring, i) => {
          const index = rings.indexOf(ring)
          if (index < 0) {
            rings.push(ring)
            gains.push(edge.gains[i]!)
          } else gains[index]! += edge.gains[i]!
        })
      }
      // An outline that runs there and back again leaves nothing.
      if (gains.some((gain) => gain !== 0))
        result.push({ from: one[0]!.from, to: one[0]!.to, source, rings, gains })
    }
    return result
  }

  function crossing(a: Edge, b: Edge): number {
    const [ax, az] = [xs[a.from]!, zs[a.from]!]
    const [bx, bz] = [xs[b.from]!, zs[b.from]!]
    const [ux, uz] = [xs[a.to]! - ax, zs[a.to]! - az]
    const [vx, vz] = [xs[b.to]! - bx, zs[b.to]! - bz]
    const t = ((bx - ax) * vz - (bz - az) * vx) / (ux * vz - uz * vx)
    // In the box of both edges, so that a cut never makes an edge longer.
    const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high)
    const x = clamp(Math.round(ax + t * ux), Math.max(ax, bx), Math.min(ax + ux, bx + vx))
    const z = clamp(
      Math.round(az + t * uz),
      Math.max(Math.min(az, az + uz), Math.min(bz, bz + vz)),
      Math.min(Math.max(az, az + uz), Math.max(bz, bz + vz)),
    )
    return vertex(x, z)
  }

  // 2. One sweep from left to right tells what is below and above every edge.
  const isInside = (rings: number[], counts: number[]): boolean => {
    let found = 0
    let first = false
    for (let i = 0; i < rings.length; i++) {
      const ring = rings[i]!
      if (!counts[i] || !ringIsOuter[ring]) continue
      const polygon = ringPolygon[ring]!
      let inHole = false
      for (let j = 0; j < rings.length && !inHole; j++)
        inHole = !!counts[j] && !ringIsOuter[rings[j]!] && ringPolygon[rings[j]!] === polygon
      if (inHole) continue
      const operand = ringOperand[ring]!
      if (operation === 'union') return true
      if (operation === 'difference') {
        if (operand) return false
        first = true
      } else found |= operand ? 2 : 1
    }
    return operation === 'difference' ? first : found === 3
  }
  const nothing: Winding = { rings: [], counts: [], inside: false }
  const across = (below: Winding, edge: Edge): Winding => {
    const rings = below.rings.slice()
    const counts = below.counts.slice()
    edge.rings.forEach((ring, i) => {
      const index = rings.indexOf(ring)
      if (index < 0) {
        if (!edge.gains[i]) return
        rings.push(ring)
        counts.push(edge.gains[i]!)
      } else {
        counts[index]! += edge.gains[i]!
        if (counts[index]) return
        rings.splice(index, 1)
        counts.splice(index, 1)
      }
    })
    return { rings, counts, inside: isInside(rings, counts) }
  }
  const starts = new Map<number, Edge[]>()
  const ends = new Map<number, number>()
  for (const edge of edges) {
    const list = starts.get(edge.from)
    if (list) list.push(edge)
    else starts.set(edge.from, [edge])
    ends.set(edge.to, (ends.get(edge.to) ?? 0) + 1)
  }
  const stops = [...new Set([...starts.keys(), ...ends.keys()])].sort(before)
  const active: Edge[] = []
  const above: Winding[] = []
  /** Kept edges by the point they leave from, what is kept on their left. */
  const leaving = new Map<number, Way[]>()
  const leave = (from: number, to: number, source: number) => {
    const way = { from, to, source, used: false }
    const list = leaving.get(from)
    if (list) list.push(way)
    else leaving.set(from, [way])
  }
  for (const v of stops) {
    let low = 0
    let high = active.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (sideOf(active[middle]!, v) > 0) low = middle + 1
      else high = middle
    }
    const ending = ends.get(v) ?? 0
    for (let i = low; i < low + ending; i++)
      if (active[i]?.to !== v) throw new OverlayLimitError('Polygon outlines are out of order')
    const beginning = starts.get(v) ?? []
    if (beginning.length > 1) beginning.sort((a, b) => -sideOf(a, b.to))
    let below = low ? above[low - 1]! : nothing
    const windings = beginning.map((edge) => {
      const next = across(below, edge)
      if (next.inside !== below.inside) {
        if (next.inside) leave(edge.from, edge.to, edge.source)
        else leave(edge.to, edge.from, edge.source)
      }
      below = next
      return next
    })
    active.splice(low, ending, ...beginning)
    above.splice(low, ending, ...windings)
  }

  // 3. The kept edges are walked along with the kept side on the left.
  /** Of the ways on, the first one to the right of the way back: it stays along the same piece. */
  const wayOn = ({ from, to: v }: Way): Way => {
    const ways = leaving.get(v)
    if (!ways) throw new OverlayLimitError('A polygon outline does not close')
    if (ways.length === 1) return ways[0]!
    const half = ({ to }: Way) => {
      const turn = side(xs[v]!, zs[v]!, xs[from]!, zs[from]!, xs[to]!, zs[to]!)
      return turn < 0 ? 0 : turn > 0 ? 2 : 1
    }
    return ways.reduce((best, way) => {
      const order = half(way) - half(best)
      if (order) return order < 0 ? way : best
      return side(xs[v]!, zs[v]!, xs[best.to]!, zs[best.to]!, xs[way.to]!, zs[way.to]!) > 0
        ? way
        : best
    })
  }
  const loops: Way[][] = []
  for (const ways of leaving.values())
    for (const begin of ways) {
      const walked: Way[] = []
      /** Where in the walk a point was left. */
      const left = new Map<number, number>()
      for (let way = begin; !way.used; way = wayOn(way)) {
        way.used = true
        left.set(way.from, walked.length)
        walked.push(way)
        // Back at a point: that much is a ring of its own.
        const back = left.get(way.to)
        if (back === undefined) continue
        const loop = walked.splice(back)
        for (const { from } of loop) left.delete(from)
        loops.push(loop)
      }
      if (walked.length) throw new OverlayLimitError('A polygon outline does not close')
    }

  const metres = (v: number): Point => [
    (xs[v]! + originX) / scale + 0,
    (zs[v]! + originZ) / scale + 0,
  ]
  /** Where two drawn edges meet, not rounded, unless the grid moved them apart. */
  const meeting = (v: number, one: number, other: number): Point => {
    const point = metres(v)
    if (v < drawn || one === other) return point
    const exactly = lineCrossing(
      metres(sourceFrom[one]!),
      metres(sourceTo[one]!),
      metres(sourceFrom[other]!),
      metres(sourceTo[other]!),
    )
    return exactly &&
      Math.abs(exactly[0] - point[0]) * scale <= 1 &&
      Math.abs(exactly[1] - point[1]) * scale <= 1
      ? exactly
      : point
  }
  const doubledArea = (at: readonly number[]) => {
    let sum = 0
    const [ox, oz] = [xs[at[0]!]!, zs[at[0]!]!]
    for (let i = 0; i < at.length; i++) {
      const [a, b] = [at[i]!, at[(i + 1) % at.length]!]
      sum += (xs[a]! - ox) * (zs[b]! - oz) - (xs[b]! - ox) * (zs[a]! - oz)
    }
    return sum
  }
  const rings = loops.flatMap((loop) => {
    if (loop.length < 3) return []
    const at = loop.map(({ from }) => from)
    const points = loop.flatMap(({ from: v, source }, i) => {
      const previous = loop[(i + loop.length - 1) % loop.length]!.source
      // A cut that nothing needs any more leaves no corner in the drawn edge.
      const corner = v < drawn || previous !== source || leaving.get(v)!.length > 1
      return corner ? [meeting(v, previous, source)] : []
    })
    return [{ at, points, size: doubledArea(at) }]
  })
  const outers = rings
    .filter(({ size }) => size > 0)
    .sort((a, b) => a.size - b.size)
    .map((ring) => ({ ...ring, holes: [] as Point[][] }))
  for (const hole of rings) {
    if (hole.size >= 0) continue
    // Rings share no edge, so the middle of one lies on no other.
    const [a, b] = [hole.at[0]!, hole.at[1]!]
    const x = xs[a]! + xs[b]!
    const z = zs[a]! + zs[b]!
    outers
      .find(({ at }) => {
        let inside = false
        for (let i = 0; i < at.length; i++) {
          const [px, pz] = [2 * xs[at[i]!]!, 2 * zs[at[i]!]!]
          const next = at[(i + 1) % at.length]!
          const [qx, qz] = [2 * xs[next]!, 2 * zs[next]!]
          if (pz > z === qz > z) continue
          if (side(px, pz, qx, qz, x, z) > 0 === qz > pz) inside = !inside
        }
        return inside
      })
      ?.holes.push(hole.points)
  }
  return outers.map(({ points, holes }) => [points, ...holes])
}

function lineCrossing(a: Point, b: Point, c: Point, d: Point): Point | null {
  const [ux, uz] = [b[0] - a[0], b[1] - a[1]]
  const [vx, vz] = [d[0] - c[0], d[1] - c[1]]
  // Straight along an axis the shared coordinate stays as drawn.
  if (ux === 0) return vx === 0 ? null : [a[0], c[1] + (vz / vx) * (a[0] - c[0])]
  if (vx === 0) return [c[0], a[1] + (uz / ux) * (c[0] - a[0])]
  if (uz === 0) return vz === 0 ? null : [c[0] + (vx / vz) * (a[1] - c[1]), a[1]]
  if (vz === 0) return [a[0] + (ux / uz) * (c[1] - a[1]), c[1]]
  const cross = ux * vz - uz * vx
  if (cross === 0) return null
  const [ex, ez] = [c[0] - a[0], c[1] - a[1]]
  const t = (ex * uz - ez * ux) / cross
  const s = (ex * vz - ez * vx) / cross
  return [(a[0] + s * ux + c[0] + t * vx) / 2, (a[1] + s * uz + c[1] + t * vz) / 2]
}
