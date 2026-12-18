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
export function buildScanCoords(tris: readonly number[], minB: number, maxB: number) {
  const spanB = maxB - minB
  const raw: number[] = [minB, maxB]
  for (let t = 0; t < tris.length; t += 6) {
    raw.push(
      Math.min(maxB, Math.max(minB, tris[t + 1]!)),
      Math.min(maxB, Math.max(minB, tris[t + 3]!)),
      Math.min(maxB, Math.max(minB, tris[t + 5]!)),
    )
  }
  raw.sort((x, y) => x - y)

  const dedupEps = 1e-4 * spanB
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

  if (edges.length - 1 > 1024) {
    const coarse: number[] = [edges[0]!]
    const stepEps = spanB / 512
    for (let i = 1; i < edges.length - 1; i++) {
      if (edges[i]! - coarse[coarse.length - 1]! >= stepEps) coarse.push(edges[i]!)
    }
    if (edges[edges.length - 1]! > coarse[coarse.length - 1]!) {
      coarse.push(edges[edges.length - 1]!)
    }
    edges = coarse
  }

  // Fallback to stratified scanlines only if event coarsening yielded >1024 slabs.
  if (edges.length - 1 > 1024) {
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
    const subW = w / sub
    for (let s = 0; s < sub; s++) {
      lineList.push(b0 + (s + 0.5) * subW)
      weightList.push(subW / spanB)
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
): [number, number][][] {
  const spanA = maxA - minA
  const spanB = maxB - minB
  const scanCount = lines.length
  const buckets: number[][] = Array.from({ length: scanCount }, () => [])
  const epsB = 1e-9 * spanB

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

  for (let t = 0; t < tris.length; t += 6) {
    const a0 = tris[t]!
    const b0 = tris[t + 1]!
    const a1 = tris[t + 2]!
    const b1 = tris[t + 3]!
    const a2 = tris[t + 4]!
    const b2 = tris[t + 5]!
    const tMinB = Math.min(b0, b1, b2)
    const tMaxB = Math.max(b0, b1, b2)
    for (let k = lowerBound(tMinB - epsB); k < scanCount && lines[k]! <= tMaxB + epsB; k++) {
      const [rawLo, rawHi] = triSpanAtLine(a0, b0, a1, b1, a2, b2, lines[k]!, epsB)
      const lo = Math.max(minA, rawLo)
      const hi = Math.min(maxA, rawHi)
      if (hi > lo + 1e-7 * spanA) buckets[k]!.push(lo, hi)
    }
  }

  const mergeEps = 1e-4 * spanA
  const merged: [number, number][][] = []
  for (let k = 0; k < scanCount; k++) {
    const raw = buckets[k]!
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
  return merged
}

export function aggregateScanlines(
  lines: Float64Array,
  weights: Float64Array,
  merged: readonly (readonly [number, number][])[],
  tris: readonly number[],
  span: number,
  minGap: number,
  checkEnclosed: boolean,
) {
  const epsA = 1e-9 * span
  let cov = 0
  let gap = 0
  let enc = 0
  for (let k = 0; k < merged.length; k++) {
    const ivs = merged[k]!
    const lineCoord = lines[k]!
    const wLine = weights[k]!
    for (const [lo, hi] of ivs) cov += ((hi - lo) / span) * wLine
    for (let j = 0; j + 1 < ivs.length; j++) {
      const gLo = ivs[j]![1]
      const gHi = ivs[j + 1]![0]
      const w = gHi - gLo
      if (w >= minGap) {
        const gapContrib = (w / span) * wLine
        gap += gapContrib
        if (checkEnclosed && hasMaterialBothSides(tris, 0.5 * (gLo + gHi), lineCoord, epsA)) {
          enc += gapContrib
        }
      }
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

export function faceOpeningSealedRatio(
  srcTris: readonly number[],
  candTris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  minGap: number,
  checkEnclosed: boolean,
): { srcOpen: number; sealedRatio: number } {
  const spanA = maxA - minA
  if (spanA <= 1e-6 || maxB - minB <= 1e-6) return { srcOpen: 0, sealedRatio: 0 }
  const { lines, weights } = buildScanCoords(srcTris, minB, maxB)
  const srcIvs = evalScanlines(srcTris, minA, maxA, minB, maxB, lines)
  const candIvs = evalScanlines(candTris, minA, maxA, minB, maxB, lines)
  const epsA = 1e-9 * spanA
  let srcOpen = 0
  let sealed = 0
  for (let k = 0; k < lines.length; k++) {
    const ivs = srcIvs[k]!
    const cIvs = candIvs[k]!
    const lineCoord = lines[k]!
    const wLine = weights[k]!
    for (let j = 0; j + 1 < ivs.length; j++) {
      const gLo = ivs[j]![1]
      const gHi = ivs[j + 1]![0]
      const gw = gHi - gLo
      if (gw < minGap) continue
      if (checkEnclosed && !hasMaterialBothSides(srcTris, 0.5 * (gLo + gHi), lineCoord, epsA)) {
        continue
      }
      srcOpen += (gw / spanA) * wLine
      sealed += (intervalOverlapLength(gLo, gHi, cIvs) / spanA) * wLine
    }
  }
  return { srcOpen, sealedRatio: srcOpen > 0 ? sealed / srcOpen : 0 }
}
