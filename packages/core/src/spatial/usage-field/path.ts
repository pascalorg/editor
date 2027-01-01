import { inOneGo, type Steps } from '../../lib/steps'
import { type BucketIndex, cellOf, cellX, cellZ, type Grid } from './field'

/** A binary min-heap on a numeric key. `pop` returns the value and leaves its key in `key`. */
class Heap {
  private keys: number[] = []
  private values: number[] = []
  key = 0

  get size() {
    return this.keys.length
  }

  push(key: number, value: number) {
    const keys = this.keys
    const values = this.values
    let i = keys.length
    keys.push(key)
    values.push(value)
    while (i > 0) {
      const parent = (i - 1) >> 1
      const above = keys[parent]!
      if (key >= above) break
      keys[i] = above
      values[i] = values[parent]!
      i = parent
    }
    keys[i] = key
    values[i] = value
  }

  pop(): number {
    const keys = this.keys
    const values = this.values
    this.key = keys[0]!
    const top = values[0]!
    const key = keys.pop()!
    const value = values.pop()!
    const size = keys.length
    if (size) {
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        const r = l + 1
        let m = i
        let least = key
        if (l < size && keys[l]! < least) {
          m = l
          least = keys[l]!
        }
        if (r < size && keys[r]! < least) m = r
        if (m === i) break
        keys[i] = keys[m]!
        values[i] = values[m]!
        i = m
      }
      keys[i] = key
      values[i] = value
    }
    return top
  }
}

const FOUR: [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
]

/**
 * The widest path (maximin) from the source cells over cells where `inside` holds and the clearance
 * is positive, 4-neighbour. `B[c]` is the best bottleneck, the least clearance along the widest path
 * to `c`; `P[c]` the cell before it.
 */
export function widestPath(
  g: Grid,
  F: Float32Array,
  inside: Uint8Array,
  sources: Iterable<number>,
): { B: Float32Array; P: Int32Array } {
  return inOneGo(widestPathSteps(g, F, inside, sources))
}

/** Bound how much of a search runs before the caller can interrupt it. */
const CELLS_A_STEP = 1 << 16

/** `widestPath`, in steps. */
export function* widestPathSteps(
  g: Grid,
  F: Float32Array,
  inside: Uint8Array,
  sources: Iterable<number>,
): Steps<{ B: Float32Array; P: Int32Array }> {
  const P = new Int32Array(g.W * g.H).fill(-1)
  const B = yield* bottlenecksSteps(g, F, inside, sources, Number.NEGATIVE_INFINITY, P)
  return { B, P }
}

/**
 * The bottlenecks of `widestPath` alone, exact above `least`: the search takes the widest cells
 * first, so it stops at the first one no wider than that. `P`, when given, receives the paths.
 */
export function* bottlenecksSteps(
  g: Grid,
  F: Float32Array,
  inside: Uint8Array,
  sources: Iterable<number>,
  least: number,
  P?: Int32Array,
): Steps<Float32Array> {
  // the values are the field's own, so its precision holds them exactly
  const B = new Float32Array(g.W * g.H).fill(Number.NEGATIVE_INFINITY)
  const done = new Uint8Array(g.W * g.H)
  const heap = new Heap()
  // a max-heap on the bottleneck, as a min-heap on its negative
  for (const s of sources)
    if (F[s]! > 0 && inside[s]) {
      B[s] = F[s]!
      heap.push(-F[s]!, s)
    }
  let taken = 0
  while (heap.size) {
    const c = heap.pop()
    if (++taken % CELLS_A_STEP === 0) yield
    if (done[c]) continue
    const b = -heap.key
    if (b <= least) break
    done[c] = 1
    const i = c % g.W
    const j = (c / g.W) | 0
    for (const [di, dj] of FOUR) {
      const ii = i + di
      const jj = j + dj
      if (ii < 0 || jj < 0 || ii >= g.W || jj >= g.H) continue
      const n = jj * g.W + ii
      if (!inside[n] || F[n]! <= 0 || done[n]) continue
      const nb = Math.min(b, F[n]!)
      if (nb > B[n]!) {
        B[n] = nb
        if (P) P[n] = c
        heap.push(-nb, n)
      }
    }
  }
  return B
}

/** The cells of the widest path from its source to `c`, in order, and the index of its narrowest. */
export function pathTo(
  P: Int32Array,
  F: Float32Array,
  c: number,
): { cells: number[]; narrowest: number } {
  const cells: number[] = []
  for (let k = c; k >= 0; k = P[k]!) cells.push(k)
  cells.reverse()
  let narrowest = 0
  for (let k = 1; k < cells.length; k++) if (F[cells[k]!]! < F[cells[narrowest]!]!) narrowest = k
  return { cells, narrowest }
}

type Move = { di: number; dj: number; length: number; via: [number, number][] }

/** The 16 moves of a grid walk; those that cross cells need those cells passable too, so no corner cuts a wall. */
const MOVES: Move[] = (() => {
  const seen = new Set<string>()
  const moves: Move[] = []
  const add = (di: number, dj: number) => {
    const key = `${di},${dj}`
    if (seen.has(key)) return
    seen.add(key)
    const via: [number, number][] = []
    if (Math.abs(di) === 1 && Math.abs(dj) === 1) via.push([di, 0], [0, dj])
    if (Math.abs(di) === 2) via.push([Math.sign(di), 0], [Math.sign(di), dj])
    if (Math.abs(dj) === 2) via.push([0, Math.sign(dj)], [di, Math.sign(dj)])
    moves.push({ di, dj, length: Math.hypot(di, dj), via })
  }
  for (const [a, b] of [
    [1, 0],
    [1, 1],
    [2, 1],
    [1, 2],
  ] as const)
    for (const sx of [1, -1]) for (const sz of [1, -1]) add(a * sx, b * sz)
  add(0, 1)
  add(0, -1)
  return moves
})()

/**
 * Reachability on a row-major grid (metres). Keep the mask stable while stepping.
 * Nonzero cells are passable. Blocked and out-of-range sources are ignored.
 * Resume until done for a fresh 0/1 mask, or close the generator to cancel.
 *
 * Each diagonal or longer move in travel requires a passable chain of axial steps,
 * and all four axial steps are legal. This preserves finiteness, not path length.
 * Mark on entry so even repeated sources consume at most one queue slot per cell.
 */
export function* reachableSteps(
  g: Grid,
  pass: Uint8Array,
  sources: Iterable<number>,
): Steps<Uint8Array> {
  const { W, H, h } = g
  const count = pass.length
  if (
    !Number.isInteger(W) ||
    W <= 0 ||
    !Number.isInteger(H) ||
    H <= 0 ||
    W * H !== count ||
    count > 0x7fff_ffff ||
    !Number.isFinite(h) ||
    h <= 0
  )
    throw new RangeError('Invalid reachability grid')
  const reached = new Uint8Array(count)
  // If even an axial path could overflow, connectivity no longer implies finite travel.
  if (h > Number.MAX_VALUE / (2 * count)) {
    const distance = yield* travelSteps(g, pass, sources)
    for (let c = 0; c < count; c++) {
      if (Number.isFinite(distance[c]!)) reached[c] = 1
      if ((c + 1) % CELLS_A_STEP === 0) yield
    }
    return reached
  }
  const queue = new Uint32Array(count)
  let tail = 0
  const visit = (c: number) => {
    if (!pass[c] || reached[c]) return
    reached[c] = 1
    queue[tail++] = c
  }
  let taken = 0
  for (const source of sources) {
    visit(source)
    if (++taken % CELLS_A_STEP === 0) yield
  }
  for (let head = 0; head < tail; head++) {
    const c = queue[head]!
    const x = c % W
    if (x > 0) visit(c - 1)
    if (x + 1 < W) visit(c + 1)
    if (c >= W) visit(c - W)
    if (c + W < count) visit(c + W)
    if (++taken % CELLS_A_STEP === 0) yield
  }
  return reached
}

/** Grid Dijkstra over the passable cells, 16 neighbours: the travel distance in metres, Infinity where unreached. */
export function travel(g: Grid, pass: Uint8Array, sources: Iterable<number>): Float64Array {
  return inOneGo(travelSteps(g, pass, sources))
}

/** `travel`, in steps. */
export function* travelSteps(
  g: Grid,
  pass: Uint8Array,
  sources: Iterable<number>,
): Steps<Float64Array> {
  const D = new Float64Array(g.W * g.H).fill(Number.POSITIVE_INFINITY)
  const heap = new Heap()
  let taken = 0
  for (const s of sources) {
    if (pass[s] && D[s] !== 0) {
      D[s] = 0
      heap.push(0, s)
    }
    if (++taken % CELLS_A_STEP === 0) yield
  }
  while (heap.size) {
    const c = heap.pop()
    const d = heap.key
    if (++taken % CELLS_A_STEP === 0) yield
    if (d > D[c]!) continue
    const i = c % g.W
    const j = (c / g.W) | 0
    for (const m of MOVES) {
      const ii = i + m.di
      const jj = j + m.dj
      if (ii < 0 || jj < 0 || ii >= g.W || jj >= g.H) continue
      const n = jj * g.W + ii
      if (!pass[n]) continue
      let open = true
      for (const [vi, vj] of m.via)
        if (!pass[(j + vj) * g.W + (i + vi)]) {
          open = false
          break
        }
      if (!open) continue
      const next = d + m.length * g.h
      if (next < D[n]!) {
        D[n] = next
        heap.push(next, n)
      }
    }
  }
  return D
}

type Window = {
  x0: number
  z0: number
  n: number
  step: number
  sources: number[]
  targets: number[]
}

/** A fine grid (the coarse step divided by `fine`) of side 2R around path cell `k`, with its source and target cells. */
function windowAround(
  g: Grid,
  cells: number[],
  k: number,
  isSource: (cell: number) => boolean,
  isTarget: (x: number, z: number) => boolean,
  R: number,
  fine: number,
): Window {
  const cx = (c: number) => cellX(g, c % g.W)
  const cz = (c: number) => cellZ(g, (c / g.W) | 0)
  const X = cx(cells[k]!)
  const Z = cz(cells[k]!)
  const step = g.h / fine
  const n = Math.round((2 * R) / step)
  const fx = (i: number) => X - R + (i + 0.5) * step
  const fz = (j: number) => Z - R + (j + 0.5) * step
  const far = (c: number) => Math.hypot(cx(c) - X, cz(c) - Z) > 0.75 * R
  let before = -1
  let after = -1
  for (let q = k; q >= 0; q--)
    if (far(cells[q]!)) {
      before = cells[q]!
      break
    }
  for (let q = k; q < cells.length; q++)
    if (far(cells[q]!)) {
      after = cells[q]!
      break
    }
  const near = (c: number, i: number, j: number) =>
    Math.hypot(fx(i) - cx(c), fz(j) - cz(c)) <= g.h / 2
  const sources: number[] = []
  const targets: number[] = []
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const coarse = Math.floor((fz(j) - g.z0) / g.h) * g.W + Math.floor((fx(i) - g.x0) / g.h)
      if (before >= 0 ? near(before, i, j) : isSource(coarse)) sources.push(j * n + i)
      if (after >= 0 ? near(after, i, j) : isTarget(fx(i), fz(j))) targets.push(j * n + i)
    }
  return { x0: X - R, z0: Z - R, n, step, sources, targets }
}

/**
 * The widest path inside one window, on the exact clearance of its fine cells: the best bottleneck
 * and where it pinches. Only fine cells that could still limit the path are asked exactly; where
 * the grid says the clearance is `slack` above the coarse bottleneck, it cannot be the bottleneck.
 */
function solveWindow(
  w: Window,
  index: BucketIndex,
  g: Grid,
  F: Float32Array,
  limit: number,
): { d: number; at: [number, number] } {
  const field = new Float32Array(w.n * w.n)
  // a fine cell's coarse cell is off its centre by at most this
  const reach = Math.SQRT1_2 * g.h
  for (let j = 0; j < w.n; j++)
    for (let i = 0; i < w.n; i++) {
      const x = w.x0 + (i + 0.5) * w.step
      const z = w.z0 + (j + 0.5) * w.step
      const coarse = cellOf(g, x, z)
      field[j * w.n + i] =
        coarse >= 0 && F[coarse]! - reach > limit ? F[coarse]! : index.query(x, z).d
    }
  const fine = { W: w.n, H: w.n, h: w.step, x0: w.x0, z0: w.z0 }
  const { B } = widestPath(fine, field, new Uint8Array(w.n * w.n).fill(1), w.sources)
  let best = Number.NEGATIVE_INFINITY
  for (const c of w.targets) if (B[c]! > best) best = B[c]!
  let at: [number, number] = [w.x0 + w.n * w.step * 0.5, w.z0 + w.n * w.step * 0.5]
  let nearest = Number.POSITIVE_INFINITY
  for (let c = 0; c < B.length; c++) {
    const gap = Math.abs(field[c]! - best)
    if (Math.abs(B[c]! - best) < 1e-6 && gap < nearest) {
      nearest = gap
      at = [w.x0 + ((c % w.n) + 0.5) * w.step, w.z0 + (((c / w.n) | 0) + 0.5) * w.step]
    }
  }
  return { d: best, at }
}

export type WindowCache = Map<string, { d: number; at: [number, number] }>

/**
 * The passage along a coarse widest path, to the millimetre. The grid says where the path pinches,
 * to within half a cell; this re-solves the widest path on a grid ten times finer, with exact
 * clearances, in a window around every path cell that is within one cell of the coarse bottleneck
 * (centres at least `spacing` apart), and takes the narrowest result. The passage is twice that
 * clearance.
 */
export function refinePassage(
  g: Grid,
  F: Float32Array,
  index: BucketIndex,
  path: { cells: number[]; narrowest: number },
  isSource: (cell: number) => boolean,
  isTarget: (x: number, z: number) => boolean,
  {
    R = 0.3,
    step = 0.005,
    spacing = 0.2,
    cache,
    roomKey = '',
  }: { R?: number; step?: number; spacing?: number; cache?: WindowCache; roomKey?: string } = {},
): { width: number; at: [number, number]; windows: number } {
  const { cells } = path
  const coarse = F[cells[path.narrowest]!]!
  const threshold = coarse + g.h
  const fine = Math.max(1, Math.round(g.h / step))
  const centres: number[] = []
  const at = (k: number): [number, number] => [
    cellX(g, cells[k]! % g.W),
    cellZ(g, (cells[k]! / g.W) | 0),
  ]
  for (let k = 0; k < cells.length; k++) {
    if (F[cells[k]!]! > threshold) continue
    const [x, z] = at(k)
    if (centres.every((m) => Math.hypot(at(m)[0] - x, at(m)[1] - z) > spacing)) centres.push(k)
  }
  let best: { d: number; at: [number, number] } | null = null
  for (const k of centres) {
    // a window whose path leaves it the same way for any room is shared between rooms
    const [x, z] = at(k)
    const leaves = cells
      .slice(k)
      .some((q) => Math.hypot(cellX(g, q % g.W) - x, cellZ(g, (q / g.W) | 0) - z) > 0.75 * R)
    const key = `${cells[k]}${leaves ? '' : `|${roomKey}`}`
    let result = cache?.get(key)
    if (!result) {
      result = solveWindow(
        windowAround(g, cells, k, isSource, isTarget, R, fine),
        index,
        g,
        F,
        coarse + 2 * g.h,
      )
      cache?.set(key, result)
    }
    if (!best || result.d < best.d) best = result
  }
  if (!best) {
    const c = cells[path.narrowest]!
    best = { d: F[c]!, at: [cellX(g, c % g.W), cellZ(g, (c / g.W) | 0)] }
  }
  return { width: 2 * best.d, at: best.at, windows: centres.length }
}

const EIGHT: [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
]

/**
 * The shortest way from one cell to another over the passable cells, 8 neighbours, no corner cut
 * through a blocked cell (A*). The cells in order, or null when there is no way.
 */
export function shortestRoute(
  g: Grid,
  pass: Uint8Array,
  from: number,
  to: number,
): number[] | null {
  if (!pass[from] || !pass[to]) return null
  const count = g.W * g.H
  const cost = new Float64Array(count)
  const parent = new Int32Array(count)
  const state = new Uint8Array(count) // 0 unseen, 1 queued, 2 expanded at its current cost
  const diagonal = Math.hypot(1, 1)
  const tx = to % g.W
  const tz = (to / g.W) | 0
  const heuristic = (c: number) => Math.hypot((c % g.W) - tx, ((c / g.W) | 0) - tz)
  const heap = new Heap()
  state[from] = 1
  parent[from] = -1
  heap.push(heuristic(from), from)
  while (heap.size) {
    const c = heap.pop()
    if (c === to) break
    // Duplicate heap entries can only repeat the same relaxations until
    // a strictly cheaper path (even by one ulp) reopens this cell.
    if (state[c] === 2) continue
    state[c] = 2
    const i = c % g.W
    const j = (c / g.W) | 0
    for (const [di, dj] of EIGHT) {
      const ii = i + di
      const jj = j + dj
      if (ii < 0 || jj < 0 || ii >= g.W || jj >= g.H) continue
      const n = jj * g.W + ii
      if (!pass[n]) continue
      if (di !== 0 && dj !== 0 && !(pass[j * g.W + ii] && pass[jj * g.W + i])) continue
      const next = cost[c]! + (di && dj ? diagonal : 1)
      if (state[n] === 0 || next < cost[n]!) {
        state[n] = 1
        cost[n] = next
        parent[n] = c
        heap.push(next + heuristic(n), n)
      }
    }
  }
  if (state[to] === 0) return null
  const route: number[] = []
  for (let c = to; c >= 0; c = parent[c]!) route.push(c)
  return route.reverse()
}
