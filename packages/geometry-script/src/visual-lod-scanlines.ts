import { consumeWork, segmentFreeOf2DTris, type WorkBudget } from './visual-lod-intersections'

export { collectFeatureScanCoords, collectLocalFeatureScanCoords } from './visual-lod-axes'

const PHI = 0.6180339887498949

export function triSpanAtLine(
  a0: number,
  b0: number,
  a1: number,
  b1: number,
  a2: number,
  b2: number,
  lineB: number,
  epsB: number,
): [number, number] {
  let lo = Infinity
  let hi = -Infinity
  const edge = (xa: number, ya: number, xb: number, yb: number) => {
    if (Math.abs(ya - yb) <= epsB) {
      if (Math.abs(ya - lineB) <= epsB) {
        if (xa < lo) lo = xa
        if (xa > hi) hi = xa
        if (xb < lo) lo = xb
        if (xb > hi) hi = xb
      }
    } else if ((ya - lineB) * (yb - lineB) <= 0) {
      const x = xa + ((lineB - ya) / (yb - ya)) * (xb - xa)
      if (x < lo) lo = x
      if (x > hi) hi = x
    }
  }
  edge(a0, b0, a1, b1)
  edge(a1, b1, a2, b2)
  edge(a2, b2, a0, b0)
  return [lo, hi]
}

export function hasMaterialBothSides(
  tris: readonly number[],
  aVal: number,
  bVal: number,
  epsA: number,
) {
  let below = false
  let above = false
  for (let t = 0; t < tris.length; t += 6) {
    const a0 = tris[t]!
    const b0 = tris[t + 1]!
    const a1 = tris[t + 2]!
    const b1 = tris[t + 3]!
    const a2 = tris[t + 4]!
    const b2 = tris[t + 5]!
    if (aVal < Math.min(a0, a1, a2) - epsA || aVal > Math.max(a0, a1, a2) + epsA) continue
    const [lo, hi] = triSpanAtLine(b0, a0, b1, a1, b2, a2, aVal, epsA)
    if (hi < lo) continue
    if (lo < bVal) below = true
    if (hi > bVal) above = true
    if (below && above) return true
  }
  return false
}

// Build exact vertex-event slabs along axis B so periodic narrow slits of any pitch cannot alias.
export function buildScanCoords(
  tris: readonly number[],
  minB: number,
  maxB: number,
  eventCoords?: readonly number[],
) {
  const spanB = maxB - minB
  const raw: number[] = [minB, maxB]
  if (eventCoords && eventCoords.length > 0) {
    for (let i = 0; i < eventCoords.length; i++) {
      raw.push(Math.min(maxB, Math.max(minB, eventCoords[i]!)))
    }
  } else {
    for (let t = 0; t < tris.length; t += 6) {
      raw.push(
        Math.min(maxB, Math.max(minB, tris[t + 1]!)),
        Math.min(maxB, Math.max(minB, tris[t + 3]!)),
        Math.min(maxB, Math.max(minB, tris[t + 5]!)),
      )
    }
  }
  raw.sort((x, y) => x - y)

  const dedupEps = Math.min(1e-4, 1e-4 * spanB)
  let edges: number[] = []
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i]!
    if (!edges.length || v - edges[edges.length - 1]! > dedupEps) edges.push(v)
  }
  if (edges[edges.length - 1]! < maxB - 1e-7 * spanB) {
    if (maxB - edges[edges.length - 1]! <= dedupEps && edges.length > 1) {
      edges[edges.length - 1] = maxB
    } else {
      edges.push(maxB)
    }
  }

  if (edges.length - 1 > 4096) {
    const coarse: number[] = [edges[0]!]
    const stepEps = spanB / 2048
    for (let i = 1; i < edges.length - 1; i++) {
      const cur = edges[i]!
      const next = edges[i + 1]!
      // Retain closely spaced pairs so narrow openings are not stepped over during coarsening.
      if (next - cur < stepEps && coarse.length < 4094) {
        if (cur > coarse[coarse.length - 1]!) coarse.push(cur)
        if (i + 1 < edges.length - 1 && next > coarse[coarse.length - 1]!) {
          coarse.push(next)
          i++
        }
      } else if (cur - coarse[coarse.length - 1]! >= stepEps) {
        coarse.push(cur)
      }
    }
    if (edges[edges.length - 1]! > coarse[coarse.length - 1]!) {
      coarse.push(edges[edges.length - 1]!)
    }
    edges = coarse
  }

  // Fallback to stratified scanlines only if event coarsening yielded >4096 slabs.
  if (edges.length - 1 > 4096) {
    const fallbackCount = 512
    const lines = new Float64Array(fallbackCount)
    const weights = new Float64Array(fallbackCount)
    for (let k = 0; k < fallbackCount; k++) {
      lines[k] = minB + ((k + 0.15 + 0.7 * ((k * PHI) % 1)) / fallbackCount) * spanB
      weights[k] = 1 / fallbackCount
    }
    return { lines, weights }
  }

  const maxSlab = spanB / 32
  const lineList: number[] = []
  const weightList: number[] = []
  for (let j = 0; j + 1 < edges.length; j++) {
    const b0 = edges[j]!
    const b1 = edges[j + 1]!
    const w = b1 - b0
    if (w <= 1e-9 * spanB) continue
    const sub = Math.max(1, Math.ceil(w / maxSlab))
    if (sub === 1 && w <= Math.min(0.02, 0.1 * spanB) && edges.length <= 512) {
      lineList.push(b0 + 0.1 * w, b0 + 0.5 * w, b0 + 0.9 * w)
      weightList.push((0.25 * w) / spanB, (0.5 * w) / spanB, (0.25 * w) / spanB)
    } else {
      const subW = w / sub
      for (let s = 0; s < sub; s++) {
        lineList.push(b0 + (s + 0.5) * subW)
        weightList.push(subW / spanB)
      }
    }
  }
  return {
    lines: Float64Array.from(lineList),
    weights: Float64Array.from(weightList),
  }
}

export function evalScanlines(
  tris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  lines: Float64Array,
): [number, number][][]
export function evalScanlines(
  tris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  lines: Float64Array,
  workBudget: WorkBudget | undefined,
): [number, number][][] | null
export function evalScanlines(
  tris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  lines: Float64Array,
  workBudget?: WorkBudget,
): [number, number][][] | null {
  const spanA = maxA - minA
  const spanB = maxB - minB
  const scanCount = lines.length
  const buckets: number[][] = Array.from({ length: scanCount }, () => [])
  const epsB = 1e-9 * spanB
  const minSegA = Math.min(1e-6, 1e-7 * spanA)

  const lowerBound = (val: number) => {
    let lo = 0
    let hi = scanCount
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (lines[mid]! < val) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  let pendingOps = 0
  for (let t = 0; t < tris.length; t += 6) {
    const a0 = tris[t]!
    const b0 = tris[t + 1]!
    const a1 = tris[t + 2]!
    const b1 = tris[t + 3]!
    const a2 = tris[t + 4]!
    const b2 = tris[t + 5]!
    const tMinB = Math.min(b0, b1, b2)
    const tMaxB = Math.max(b0, b1, b2)
    const k0 = lowerBound(tMinB - epsB)
    let k = k0
    for (; k < scanCount && lines[k]! <= tMaxB + epsB; k++) {
      const lineB = lines[k]!
      let rawLo = Infinity
      let rawHi = -Infinity
      for (let e = 0; e < 3; e++) {
        const xa = e === 0 ? a0 : e === 1 ? a1 : a2
        const ya = e === 0 ? b0 : e === 1 ? b1 : b2
        const xb = e === 0 ? a1 : e === 1 ? a2 : a0
        const yb = e === 0 ? b1 : e === 1 ? b2 : b0
        if (Math.abs(ya - yb) <= epsB) {
          if (Math.abs(ya - lineB) <= epsB) {
            if (xa < rawLo) rawLo = xa
            if (xa > rawHi) rawHi = xa
            if (xb < rawLo) rawLo = xb
            if (xb > rawHi) rawHi = xb
          }
        } else if ((ya - lineB) * (yb - lineB) <= 0) {
          const x = xa + ((lineB - ya) / (yb - ya)) * (xb - xa)
          if (x < rawLo) rawLo = x
          if (x > rawHi) rawHi = x
        }
      }
      const lo = Math.max(minA, rawLo)
      const hi = Math.min(maxA, rawHi)
      if (hi > lo + minSegA) buckets[k]!.push(lo, hi)
    }
    pendingOps += 1 + (k - k0)
    if (pendingOps >= 4096) {
      if (consumeWork(workBudget, pendingOps, true)) return null
      pendingOps = 0
    }
  }
  if (pendingOps > 0 && consumeWork(workBudget, pendingOps, true)) return null

  const mergeEps = Math.min(2e-4, 1e-4 * spanA)
  const merged: [number, number][][] = []
  let mergeOps = 0
  for (let k = 0; k < scanCount; k++) {
    const raw = buckets[k]!
    mergeOps += 1 + (raw.length >> 1)
    if ((k & 63) === 0 && mergeOps > 0) {
      if (consumeWork(workBudget, mergeOps, true)) return null
      mergeOps = 0
    }
    if (!raw.length) {
      merged.push([])
      continue
    }
    const pairs: [number, number][] = []
    for (let i = 0; i < raw.length; i += 2) pairs.push([raw[i]!, raw[i + 1]!])
    pairs.sort((p, q) => p[0] - q[0])
    const out: [number, number][] = [pairs[0]!]
    for (let i = 1; i < pairs.length; i++) {
      const last = out[out.length - 1]!
      const cur = pairs[i]!
      if (cur[0] <= last[1] + mergeEps) {
        if (cur[1] > last[1]) last[1] = cur[1]
      } else {
        out.push(cur)
      }
    }
    merged.push(out)
  }
  if (mergeOps > 0 && consumeWork(workBudget, mergeOps, true)) return null
  return merged
}

export function aggregateScanlines(
  lines: Float64Array,
  weights: Float64Array,
  merged: readonly (readonly [number, number][])[],
  tris: readonly number[],
  minA: number,
  maxA: number,
  minGap: number,
  checkEnclosed: boolean,
  workBudget?: WorkBudget,
) {
  const span = maxA - minA
  if (span <= 1e-6) return { cov: 1, gap: 0, enc: 0 }
  const epsA = 1e-9 * span
  const edgeEps = Math.min(1e-4, 1e-4 * span)
  const minVoid = Math.min(1e-6, 1e-7 * span)
  let cov = 0
  let gap = 0
  let enc = 0

  const parent: number[] = [0]
  const find = (x: number): number => {
    let cur = x
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!
      cur = parent[cur]!
    }
    return cur
  }
  const unite = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[ra] = rb
  }
  const addNode = () => {
    const id = parent.length
    parent.push(id)
    return id
  }

  const rows: { id: number; lo: number; hi: number }[][] = []
  let prevRow: { id: number; lo: number; hi: number }[] = []
  const interiorGaps: { id: number; contrib: number }[] = []

  for (let k = 0; k < merged.length; k++) {
    if ((k & 15) === 0 && consumeWork(workBudget, 16, true)) {
      return { cov: 0, gap: 1, enc: 1 }
    }
    const ivs = merged[k]!
    const lineCoord = lines[k]!
    const wLine = weights[k]!
    for (const [lo, hi] of ivs) cov += ((hi - lo) / span) * wLine

    const curRow: { id: number; lo: number; hi: number }[] = []
    if (!checkEnclosed) {
      for (let j = 0; j + 1 < ivs.length; j++) {
        const w = ivs[j + 1]![0] - ivs[j]![1]
        if (w >= minGap) gap += (w / span) * wLine
      }
      continue
    }

    if (!ivs.length) {
      const id = addNode()
      unite(id, 0)
      curRow.push({ id, lo: minA, hi: maxA })
    } else {
      if (ivs[0]![0] - minA > minVoid) {
        const id = addNode()
        unite(id, 0)
        curRow.push({ id, lo: minA, hi: ivs[0]![0] })
      }
      for (let j = 0; j + 1 < ivs.length; j++) {
        const gLo = ivs[j]![1]
        const gHi = ivs[j + 1]![0]
        const w = gHi - gLo
        if (w >= minGap) gap += (w / span) * wLine
        if (w <= minVoid) continue
        const id = addNode()
        curRow.push({ id, lo: gLo, hi: gHi })
        if (
          gLo <= minA + edgeEps ||
          gHi >= maxA - edgeEps ||
          ((k === 0 || k === merged.length - 1) &&
            !hasMaterialBothSides(tris, 0.5 * (gLo + gHi), lineCoord, epsA))
        ) {
          unite(id, 0)
        }
        if (w >= minGap) interiorGaps.push({ id, contrib: (w / span) * wLine })
      }
      const tailLo = ivs[ivs.length - 1]![1]
      if (maxA - tailLo > minVoid) {
        const id = addNode()
        unite(id, 0)
        curRow.push({ id, lo: tailLo, hi: maxA })
      }
    }

    for (const g of curRow) {
      for (const pg of prevRow) {
        if (Math.min(g.hi, pg.hi) >= Math.max(g.lo, pg.lo) - edgeEps) unite(g.id, pg.id)
      }
    }
    rows.push(curRow)
    prevRow = curRow
  }

  if (checkEnclosed) {
    const extRoot = find(0)
    if (interiorGaps.some((g) => find(g.id) !== extRoot)) {
      const triOps = tris.length / 6
      for (let pass = 0; pass < 4; pass++) {
        let changed = false
        const fwd = pass % 2 === 0
        for (let step = 0; step < rows.length; step++) {
          const k = fwd ? step : rows.length - 1 - step
          const row = rows[k]!
          for (const g of row) {
            if (find(g.id) === find(0)) continue
            const gMid = 0.5 * (g.lo + g.hi)
            for (const nk of [k - 1, k + 1]) {
              if (nk < 0 || nk >= rows.length) continue
              const nRow = rows[nk]!
              for (const ng of nRow) {
                if (find(ng.id) !== find(0)) continue
                const inset = 0.1 * (ng.hi - ng.lo)
                const tA = Math.min(ng.hi - inset, Math.max(ng.lo + inset, gMid))
                if (Math.abs(tA - gMid) > 16 * Math.abs(lines[nk]! - lines[k]!) + 0.05 * span)
                  continue
                if (consumeWork(workBudget, triOps, true)) return { cov: 0, gap: 1, enc: 1 }
                if (segmentFreeOf2DTris(gMid, lines[k]!, tA, lines[nk]!, tris)) {
                  unite(g.id, 0)
                  changed = true
                  break
                }
              }
              if (find(g.id) === find(0)) break
            }
          }
        }
        if (!changed) break
      }
    }
    const finalExt = find(0)
    for (const { id, contrib } of interiorGaps) {
      if (find(id) !== finalExt) enc += contrib
    }
  }
  return { cov, gap, enc }
}

function intervalOverlapLength(
  gLo: number,
  gHi: number,
  ivs: readonly (readonly [number, number])[],
): number {
  let len = 0
  for (const [lo, hi] of ivs) {
    const a = Math.max(gLo, lo)
    const b = Math.min(gHi, hi)
    if (b > a) len += b - a
  }
  return len
}

type ScanGap = {
  id: number
  lo: number
  hi: number
  open: number
  sealed: number
  enclosed: boolean
}

export function faceOpeningSealedRatio(
  srcTris: readonly number[],
  candTris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  minGap: number,
  checkEnclosed: boolean,
  eventCoords?: readonly number[],
  trackEnclosed = false,
  workBudget?: WorkBudget,
): {
  srcOpen: number
  sealedRatio: number
  sealedCompCount: number
  maxCompSealedRatio: number
  enclosedOpenCompCount: number
  timedOut: boolean
} {
  const timedOutResult = {
    srcOpen: 0,
    sealedRatio: 0,
    sealedCompCount: 0,
    maxCompSealedRatio: 0,
    enclosedOpenCompCount: 0,
    timedOut: true,
  }
  const spanA = maxA - minA
  if (spanA <= 1e-6 || maxB - minB <= 1e-6) {
    return { ...timedOutResult, timedOut: false }
  }
  const { lines, weights } = buildScanCoords(srcTris, minB, maxB, eventCoords)
  const srcIvs = evalScanlines(srcTris, minA, maxA, minB, maxB, lines, workBudget)
  if (!srcIvs) return timedOutResult
  const candIvs = evalScanlines(candTris, minA, maxA, minB, maxB, lines, workBudget)
  if (!candIvs) return timedOutResult
  const epsA = 1e-9 * spanA
  const triOps = srcTris.length / 6
  let srcOpen = 0
  let sealed = 0

  const allGaps: ScanGap[] = []
  const parent: number[] = []
  const find = (x: number): number => {
    let cur = x
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!
      cur = parent[cur]!
    }
    return cur
  }
  const unite = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[ra] = rb
  }

  let prevRow: ScanGap[] = []
  for (let k = 0; k < lines.length; k++) {
    if ((k & 15) === 0 && consumeWork(workBudget, 16, true)) return timedOutResult
    const ivs = srcIvs[k]!
    const cIvs = candIvs[k]!
    const lineCoord = lines[k]!
    const wLine = weights[k]!
    const row: ScanGap[] = []
    for (let j = 0; j + 1 < ivs.length; j++) {
      const gLo = ivs[j]![1]
      const gHi = ivs[j + 1]![0]
      const gw = gHi - gLo
      if (gw < minGap) continue
      let enclosed = false
      if (checkEnclosed || trackEnclosed) {
        if (consumeWork(workBudget, triOps, true)) return timedOutResult
        enclosed = hasMaterialBothSides(srcTris, 0.5 * (gLo + gHi), lineCoord, epsA)
      }
      if (checkEnclosed && !enclosed) {
        continue
      }
      const openContrib = (gw / spanA) * wLine
      const sealedContrib = (intervalOverlapLength(gLo, gHi, cIvs) / spanA) * wLine
      srcOpen += openContrib
      sealed += sealedContrib
      const gap: ScanGap = {
        id: allGaps.length,
        lo: gLo,
        hi: gHi,
        open: openContrib,
        sealed: sealedContrib,
        enclosed,
      }
      allGaps.push(gap)
      parent.push(gap.id)
      row.push(gap)
    }
    for (const g of row) {
      for (const pg of prevRow) {
        if (Math.min(g.hi, pg.hi) > Math.max(g.lo, pg.lo)) unite(g.id, pg.id)
      }
    }
    prevRow = row
  }

  const compTotals = new Map<number, { open: number; sealed: number; enclosed: boolean }>()
  for (const g of allGaps) {
    const r = find(g.id)
    let tot = compTotals.get(r)
    if (!tot) {
      tot = { open: 0, sealed: 0, enclosed: true }
      compTotals.set(r, tot)
    }
    tot.open += g.open
    tot.sealed += g.sealed
    if (!g.enclosed) tot.enclosed = false
  }

  let sealedCompCount = 0
  let enclosedOpenCompCount = 0
  let maxCompSealedRatio = 0
  for (const tot of compTotals.values()) {
    if (tot.open <= 0) continue
    if (tot.enclosed) enclosedOpenCompCount++
    const ratio = tot.sealed / tot.open
    if (ratio > maxCompSealedRatio) maxCompSealedRatio = ratio
    if (ratio >= 0.75) sealedCompCount++
  }

  return {
    srcOpen,
    sealedRatio: srcOpen > 0 ? sealed / srcOpen : 0,
    sealedCompCount,
    maxCompSealedRatio,
    enclosedOpenCompCount,
    timedOut: false,
  }
}
