import type * as THREE from 'three'
import { getTriVertexIndices, type HalfEdgeTable } from './half-edge-table'

interface CollinearLineEdge {
  triIdx: number
  tStart: number
  tEnd: number
  /** Positive or negative orientation along canonical line direction (+n/-n multiplier). */
  w: number
}

interface CollinearLine {
  ux: number
  uy: number
  uz: number
  ox: number
  oy: number
  oz: number
  edges: CollinearLineEdge[]
}

function buildLineEvents(
  edges: readonly CollinearLineEdge[],
  alive: Uint8Array | null,
): Array<{ t: number; delta: number }> {
  const events: Array<{ t: number; delta: number }> = []
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i]!
    if (alive && !alive[e.triIdx]) continue
    events.push({ t: e.tStart, delta: e.w })
    events.push({ t: e.tEnd, delta: -e.w })
  }
  events.sort((a, b) => a.t - b.t)
  return events
}

export function isLineEdgesBalanced(
  edges: readonly CollinearLineEdge[],
  alive: Uint8Array | null,
): boolean {
  const events = buildLineEvents(edges, alive)
  if (events.length === 0) return true

  let running = 0
  let i = 0
  while (i < events.length) {
    const posT = events[i]!.t
    while (i < events.length && events[i]!.t - posT <= 5e-4) {
      running += events[i]!.delta
      i += 1
    }
    if (i < events.length && running !== 0 && events[i]!.t - posT > 1e-3) {
      return false
    }
  }
  return running === 0
}

export function collectUnbalancedIntervals(
  edges: readonly CollinearLineEdge[],
  alive: Uint8Array,
): number[] {
  const events = buildLineEvents(edges, alive)
  if (events.length === 0) return []

  const segments: number[] = []
  let running = 0
  let i = 0
  while (i < events.length) {
    const posT = events[i]!.t
    while (i < events.length && events[i]!.t - posT <= 5e-4) {
      running += events[i]!.delta
      i += 1
    }
    if (i < events.length && running !== 0 && events[i]!.t - posT > 1e-3) {
      segments.push(posT, events[i]!.t, running > 0 ? 1 : -1)
    }
  }
  return segments
}

/** Merges alive intervals for one orientation (`+1` or `-1`) along a collinear line. */
export function mergeIntervals(
  edges: readonly CollinearLineEdge[],
  alive: Uint8Array | null,
  dir: 1 | -1,
): number[] {
  const raw: Array<[number, number]> = []
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i]!
    if (alive && !alive[e.triIdx]) continue
    if (dir > 0 ? e.w <= 0 : e.w >= 0) continue
    if (e.tEnd > e.tStart + 1e-7) {
      raw.push([e.tStart, e.tEnd])
    }
  }
  if (raw.length === 0) return []
  raw.sort((a, b) => a[0] - b[0])

  const merged: number[] = []
  let curStart = raw[0]![0]
  let curEnd = raw[0]![1]
  for (let i = 1; i < raw.length; i += 1) {
    const s = raw[i]![0]
    const e = raw[i]![1]
    if (s <= curEnd + 1e-3) {
      if (e > curEnd) curEnd = e
    } else {
      merged.push(curStart, curEnd)
      curStart = s
      curEnd = e
    }
  }
  merged.push(curStart, curEnd)
  return merged
}

/** Returns true if `[tStart, tEnd]` is covered within `1e-3` by a disjoint merged interval. */
export function isSpanCoveredByMerged(
  merged: readonly number[],
  tStart: number,
  tEnd: number,
): boolean {
  const pairCount = merged.length >> 1
  if (pairCount === 0) return false
  let lo = 0
  let hi = pairCount - 1
  let found = -1
  const startTarget = tStart + 1e-3
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (merged[mid * 2]! <= startTarget) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found >= 0 && merged[found * 2 + 1]! >= tEnd - 1e-3
}

/**
 * Accumulates directed 3D segments into canonical collinear line buckets and merges
 * quantization-split collinear neighbors via a 5 mm spatial footpoint hash.
 */
function createCollinearBucketCollector(cx: number, cy: number, cz: number) {
  const buckets = new Map<string, CollinearLine>()

  const addSegment = (
    triIdx: number,
    rx0: number,
    ry0: number,
    rz0: number,
    rx1: number,
    ry1: number,
    rz1: number,
    weightMult: number,
  ) => {
    const px = rx0 - cx
    const py = ry0 - cy
    const pz = rz0 - cz
    const qx = rx1 - cx
    const qy = ry1 - cy
    const qz = rz1 - cz
    const dx = qx - px
    const dy = qy - py
    const dz = qz - pz
    const len = Math.hypot(dx, dy, dz)
    if (len < 1e-7) return

    let ux = dx / len
    let uy = dy / len
    let uz = dz / len
    const dirSign =
      Math.abs(ux) > 1e-4
        ? ux < 0
          ? -1
          : 1
        : Math.abs(uy) > 1e-4
          ? uy < 0
            ? -1
            : 1
          : uz < 0
            ? -1
            : 1
    const w = dirSign * weightMult
    if (dirSign < 0) {
      ux = -ux
      uy = -uy
      uz = -uz
    }

    const t1 = px * ux + py * uy + pz * uz
    const t2 = qx * ux + qy * uy + qz * uz
    const tStart = dirSign > 0 ? t1 : t2
    const tEnd = dirSign > 0 ? t2 : t1
    const ox = px - t1 * ux
    const oy = py - t1 * uy
    const oz = pz - t1 * uz

    const key = `${Math.round(ux * 1e3) || 0},${Math.round(uy * 1e3) || 0},${Math.round(uz * 1e3) || 0}|${Math.round(ox * 1e3) || 0},${Math.round(oy * 1e3) || 0},${Math.round(oz * 1e3) || 0}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { ux, uy, uz, ox, oy, oz, edges: [] }
      buckets.set(key, bucket)
    }
    bucket.edges.push({ triIdx, tStart, tEnd, w })
  }

  const finish = (reconcileAll = false): CollinearLine[] => {
    const lines: CollinearLine[] = []
    let candidates: CollinearLine[]
    if (reconcileAll) {
      candidates = Array.from(buckets.values())
    } else {
      candidates = []
      for (const bucket of buckets.values()) {
        if (isLineEdgesBalanced(bucket.edges, null)) {
          lines.push(bucket)
        } else {
          candidates.push(bucket)
        }
      }
    }
    if (candidates.length === 0) {
      return lines
    }

    const cellScale = 200 // 5 mm cells
    const cellMap = new Map<string, number[]>()
    for (let i = 0; i < candidates.length; i += 1) {
      const b = candidates[i]!
      const cellKey = `${Math.floor(b.ox * cellScale)},${Math.floor(b.oy * cellScale)},${Math.floor(b.oz * cellScale)}`
      let list = cellMap.get(cellKey)
      if (!list) {
        list = []
        cellMap.set(cellKey, list)
      }
      list.push(i)
    }

    const visited = new Uint8Array(candidates.length)
    for (let i = 0; i < candidates.length; i += 1) {
      if (visited[i]) continue
      visited[i] = 1
      const a = candidates[i]!
      const mergedEdges = a.edges.slice()

      const perpDistSq = (px: number, py: number, pz: number) => {
        const dx = px - a.ox
        const dy = py - a.oy
        const dz = pz - a.oz
        const proj = dx * a.ux + dy * a.uy + dz * a.uz
        return dx * dx + dy * dy + dz * dz - proj * proj
      }

      const gx = Math.floor(a.ox * cellScale)
      const gy = Math.floor(a.oy * cellScale)
      const gz = Math.floor(a.oz * cellScale)
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            const candidatesAtCell = cellMap.get(`${gx + dx},${gy + dy},${gz + dz}`)
            if (!candidatesAtCell) continue
            for (let ci = 0; ci < candidatesAtCell.length; ci += 1) {
              const j = candidatesAtCell[ci]!
              if (visited[j]) continue
              const b = candidates[j]!
              const dot = a.ux * b.ux + a.uy * b.uy + a.uz * b.uz
              if (Math.abs(dot) <= 1 - 1e-4) continue

              const refEdge = b.edges[0]!
              if (
                perpDistSq(
                  b.ox + refEdge.tStart * b.ux,
                  b.oy + refEdge.tStart * b.uy,
                  b.oz + refEdge.tStart * b.uz,
                ) > 2e-6 ||
                perpDistSq(
                  b.ox + refEdge.tEnd * b.ux,
                  b.oy + refEdge.tEnd * b.uy,
                  b.oz + refEdge.tEnd * b.uz,
                ) > 2e-6
              ) {
                continue
              }

              visited[j] = 1
              const shift = (b.ox - a.ox) * a.ux + (b.oy - a.oy) * a.uy + (b.oz - a.oz) * a.uz
              for (let m = 0; m < b.edges.length; m += 1) {
                const e = b.edges[m]!
                if (dot >= 0) {
                  mergedEdges.push({
                    triIdx: e.triIdx,
                    tStart: shift + e.tStart * dot,
                    tEnd: shift + e.tEnd * dot,
                    w: e.w,
                  })
                } else {
                  mergedEdges.push({
                    triIdx: e.triIdx,
                    tStart: shift + e.tEnd * dot,
                    tEnd: shift + e.tStart * dot,
                    w: -e.w,
                  })
                }
              }
            }
          }
        }
      }

      lines.push({ ux: a.ux, uy: a.uy, uz: a.uz, ox: a.ox, oy: a.oy, oz: a.oz, edges: mergedEdges })
    }

    return lines
  }

  return { addSegment, finish }
}

/**
 * Groups all non-degenerate directed edges from `tris` into canonical 3D collinear lines
 * (merging quantization-split collinear neighbors via a 5 mm spatial footpoint hash).
 */
export function buildCollinearEdgeLines(
  tris: readonly number[],
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  idx: THREE.BufferAttribute | null,
  cx: number,
  cy: number,
  cz: number,
): CollinearLine[] {
  const collector = createCollinearBucketCollector(cx, cy, cz)
  for (let i = 0; i < tris.length; i += 1) {
    const [ia, ib, ic] = getTriVertexIndices(idx, tris[i]!)
    const ax = pos.getX(ia)
    const ay = pos.getY(ia)
    const az = pos.getZ(ia)
    const bx = pos.getX(ib)
    const by = pos.getY(ib)
    const bz = pos.getZ(ib)
    const cxp = pos.getX(ic)
    const cyp = pos.getY(ic)
    const czp = pos.getZ(ic)
    collector.addSegment(i, ax, ay, az, bx, by, bz, 1)
    collector.addSegment(i, bx, by, bz, cxp, cyp, czp, 1)
    collector.addSegment(i, cxp, cyp, czp, ax, ay, az, 1)
  }
  return collector.finish(true)
}

/** Projects only unmatched net half-edges (`fwd !== rev`) into canonical collinear lines. */
export function buildCollinearLinesFromResidualTable(
  table: HalfEdgeTable,
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  cx: number,
  cy: number,
  cz: number,
): CollinearLine[] {
  const collector = createCollinearBucketCollector(cx, cy, cz)
  for (let i = 0; i < table.usedCount; i += 1) {
    const slot = table.usedSlots[i]!
    const net = table.fwdCount[slot]! - table.revCount[slot]!
    if (net === 0) continue
    const pa = table.slotPosA[slot]!
    const pb = table.slotPosB[slot]!
    collector.addSegment(
      0,
      pos.getX(pa),
      pos.getY(pa),
      pos.getZ(pa),
      pos.getX(pb),
      pos.getY(pb),
      pos.getZ(pb),
      net,
    )
  }
  return collector.finish()
}
