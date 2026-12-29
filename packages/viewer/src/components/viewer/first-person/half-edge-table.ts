import type * as THREE from 'three'

export function getTriVertexIndices(
  idx: THREE.BufferAttribute | null,
  triIdx: number,
): [number, number, number] {
  const base = triIdx * 3
  return idx ? [idx.getX(base), idx.getX(base + 1), idx.getX(base + 2)] : [base, base + 1, base + 2]
}

export interface HalfEdgeTable {
  usedSlots: Int32Array
  usedCount: number
  fwdCount: Int32Array
  revCount: Int32Array
  slotPosA: Int32Array
  slotPosB: Int32Array
  edgeHead: Int32Array
  nextCorner: Int32Array
  triEdgeSlot: Int32Array
  triEdgeDir: Int8Array
  hasDuplicateHalfEdge: boolean
  residualCount: number
}

/**
 * Indexes undirected vertex pairs in flat typed arrays to count exact `u->v` vs `v->u`
 * multiplicities in O(N) without per-edge string allocations.
 */
export function buildHalfEdgeTable(
  tris: readonly number[],
  triVerts: Int32Array,
  vertexCount: number,
  idx: THREE.BufferAttribute | null,
  buildAdjacency: boolean,
): HalfEdgeTable {
  const triLen = tris.length
  const cornerCount = triLen * 3
  let cap = 16
  while (cap < cornerCount * 2) cap <<= 1
  const mask = cap - 1
  const stride = Math.max(1, vertexCount)

  const slotKeys = new Float64Array(cap)
  const usedSlots = new Int32Array(cornerCount)
  const fwdCount = new Int32Array(cap)
  const revCount = new Int32Array(cap)
  const slotPosA = new Int32Array(cap)
  const slotPosB = new Int32Array(cap)
  const edgeHead = buildAdjacency ? new Int32Array(cap).fill(-1) : new Int32Array(0)
  const nextCorner = buildAdjacency ? new Int32Array(cornerCount).fill(-1) : new Int32Array(0)
  const triEdgeSlot = buildAdjacency ? new Int32Array(cornerCount) : new Int32Array(0)
  const triEdgeDir = buildAdjacency ? new Int8Array(cornerCount) : new Int8Array(0)

  let usedCount = 0
  let hasDuplicateHalfEdge = false

  const insertCorner = (cornerIdx: number, u: number, v: number, posU: number, posV: number) => {
    const isFwd = u < v
    const a = isFwd ? u : v
    const b = isFwd ? v : u
    const key = a * stride + b + 1
    let h = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b + 1, 0x85ebca6b)) >>> 0
    h ^= h >>> 16
    let slot = h & mask
    while (true) {
      const existing = slotKeys[slot]!
      if (existing === 0) {
        slotKeys[slot] = key
        usedSlots[usedCount] = slot
        usedCount += 1
        slotPosA[slot] = isFwd ? posU : posV
        slotPosB[slot] = isFwd ? posV : posU
        break
      }
      if (existing === key) break
      slot = (slot + 1) & mask
    }

    if (isFwd) {
      const next = fwdCount[slot]! + 1
      fwdCount[slot] = next
      if (next > 1) hasDuplicateHalfEdge = true
    } else {
      const next = revCount[slot]! + 1
      revCount[slot] = next
      if (next > 1) hasDuplicateHalfEdge = true
    }

    if (buildAdjacency) {
      triEdgeSlot[cornerIdx] = slot
      triEdgeDir[cornerIdx] = isFwd ? 1 : -1
      nextCorner[cornerIdx] = edgeHead[slot]!
      edgeHead[slot] = cornerIdx
    }
  }

  for (let i = 0; i < triLen; i += 1) {
    const t = tris[i]!
    const [ia, ib, ic] = getTriVertexIndices(idx, t)
    const vbBase = t * 3
    const va = triVerts[vbBase]!
    const vb = triVerts[vbBase + 1]!
    const vc = triVerts[vbBase + 2]!
    const cBase = i * 3
    insertCorner(cBase, va, vb, ia, ib)
    insertCorner(cBase + 1, vb, vc, ib, ic)
    insertCorner(cBase + 2, vc, va, ic, ia)
  }

  let residualCount = 0
  for (let i = 0; i < usedCount; i += 1) {
    const slot = usedSlots[i]!
    if (fwdCount[slot] !== revCount[slot]) {
      residualCount += 1
    }
  }

  return {
    usedSlots,
    usedCount,
    fwdCount,
    revCount,
    slotPosA,
    slotPosB,
    edgeHead,
    nextCorner,
    triEdgeSlot,
    triEdgeDir,
    hasDuplicateHalfEdge,
    residualCount,
  }
}

/**
 * Returns true if any two distinct undirected edges in `table` lie on the same 3D collinear line
 * (within 5 mm spatial cell tolerance) and overlap by `> 1e-6`, catching both visible and
 * attached-pane-canceled T-junctions without per-edge string allocations.
 */
export function hasCollinearEdgeOverlap(
  table: HalfEdgeTable,
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  cx: number,
  cy: number,
  cz: number,
): boolean {
  const m = table.usedCount
  if (m < 2) return false

  // Per-edge stride 8: [ux, uy, uz, ox, oy, oz, tStart, tEnd]
  const edgeData = new Float64Array(m * 8)

  let cellCap = 16
  while (cellCap < m * 2) cellCap <<= 1
  const cellMask = cellCap - 1
  const cellGx = new Int32Array(cellCap)
  const cellGy = new Int32Array(cellCap)
  const cellGz = new Int32Array(cellCap)
  const cellHead = new Int32Array(cellCap).fill(-1)
  const cellCount = new Int32Array(cellCap)
  const nextInCell = new Int32Array(m).fill(-1)
  const usedCells = new Int32Array(m)
  let usedCellCount = 0

  const cellScale = 200 // 5 mm spatial hash cells
  const hashCell = (gx: number, gy: number, gz: number): number => {
    let h =
      (Math.imul(gx, 0x9e3779b1) ^ Math.imul(gy, 0x85ebca6b) ^ Math.imul(gz, 0xc2b2ae35)) >>> 0
    h ^= h >>> 16
    return h & cellMask
  }

  for (let i = 0; i < m; i += 1) {
    const slot = table.usedSlots[i]!
    const pa = table.slotPosA[slot]!
    const pb = table.slotPosB[slot]!
    const px = pos.getX(pa) - cx
    const py = pos.getY(pa) - cy
    const pz = pos.getZ(pa) - cz
    const qx = pos.getX(pb) - cx
    const qy = pos.getY(pb) - cy
    const qz = pos.getZ(pb) - cz
    const dx = qx - px
    const dy = qy - py
    const dz = qz - pz
    const len = Math.hypot(dx, dy, dz)
    if (len < 1e-7) continue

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

    const base = i * 8
    edgeData[base] = ux
    edgeData[base + 1] = uy
    edgeData[base + 2] = uz
    edgeData[base + 3] = ox
    edgeData[base + 4] = oy
    edgeData[base + 5] = oz
    edgeData[base + 6] = tStart
    edgeData[base + 7] = tEnd

    const gx = Math.floor(ox * cellScale)
    const gy = Math.floor(oy * cellScale)
    const gz = Math.floor(oz * cellScale)
    let cSlot = hashCell(gx, gy, gz)
    while (true) {
      if (cellHead[cSlot] === -1) {
        cellGx[cSlot] = gx
        cellGy[cSlot] = gy
        cellGz[cSlot] = gz
        usedCells[usedCellCount] = cSlot
        usedCellCount += 1
        break
      }
      if (cellGx[cSlot] === gx && cellGy[cSlot] === gy && cellGz[cSlot] === gz) {
        break
      }
      cSlot = (cSlot + 1) & cellMask
    }
    nextInCell[i] = cellHead[cSlot]!
    cellHead[cSlot] = i
    cellCount[cSlot] = cellCount[cSlot]! + 1
  }

  interface OverlapSubLine {
    ux: number
    uy: number
    uz: number
    ox: number
    oy: number
    oz: number
    edges: number[]
    spans: Array<[number, number]>
  }

  const findCellSlot = (gx: number, gy: number, gz: number): number => {
    let cSlot = hashCell(gx, gy, gz)
    while (true) {
      if (cellHead[cSlot] === -1) return -1
      if (cellGx[cSlot] === gx && cellGy[cSlot] === gy && cellGz[cSlot] === gz) return cSlot
      cSlot = (cSlot + 1) & cellMask
    }
  }

  const isCollinearWithRep = (
    ux: number,
    uy: number,
    uz: number,
    ox: number,
    oy: number,
    oz: number,
    edgeIdx: number,
  ): boolean => {
    const b = edgeIdx * 8
    const bux = edgeData[b]!
    const buy = edgeData[b + 1]!
    const buz = edgeData[b + 2]!
    const dot = ux * bux + uy * buy + uz * buz
    if (Math.abs(dot) <= 1 - 1e-4) return false

    const box = edgeData[b + 3]!
    const boy = edgeData[b + 4]!
    const boz = edgeData[b + 5]!
    const bt0 = edgeData[b + 6]!
    const bt1 = edgeData[b + 7]!

    const perpSq = (ppx: number, ppy: number, ppz: number) => {
      const dx = ppx - ox
      const dy = ppy - oy
      const dz = ppz - oz
      const proj = dx * ux + dy * uy + dz * uz
      return dx * dx + dy * dy + dz * dz - proj * proj
    }

    return (
      perpSq(box + bt0 * bux, boy + bt0 * buy, boz + bt0 * buz) <= 2e-6 &&
      perpSq(box + bt1 * bux, boy + bt1 * buy, boz + bt1 * buz) <= 2e-6
    )
  }

  const hasSpanOverlap = (spans: Array<[number, number]>): boolean => {
    if (spans.length < 2) return false
    spans.sort((a, b) => a[0] - b[0])
    let maxEnd = spans[0]![1]
    for (let k = 1; k < spans.length; k += 1) {
      const s = spans[k]![0]
      const e = spans[k]![1]
      if (s < maxEnd - 1e-6) return true
      if (e > maxEnd) maxEnd = e
    }
    return false
  }

  const subLinesCache = new Map<number, OverlapSubLine[]>()
  const getSubLines = (cSlot: number): OverlapSubLine[] => {
    const cached = subLinesCache.get(cSlot)
    if (cached) return cached

    const groups: OverlapSubLine[] = []
    let eIdx = cellHead[cSlot]!
    while (eIdx !== -1) {
      const b = eIdx * 8
      const ux = edgeData[b]!
      const uy = edgeData[b + 1]!
      const uz = edgeData[b + 2]!
      const ox = edgeData[b + 3]!
      const oy = edgeData[b + 4]!
      const oz = edgeData[b + 5]!
      const tStart = edgeData[b + 6]!
      const tEnd = edgeData[b + 7]!

      let targetGroup: OverlapSubLine | null = null
      for (let gi = 0; gi < groups.length; gi += 1) {
        const g = groups[gi]!
        if (isCollinearWithRep(g.ux, g.uy, g.uz, g.ox, g.oy, g.oz, eIdx)) {
          targetGroup = g
          break
        }
      }
      if (!targetGroup) {
        targetGroup = {
          ux,
          uy,
          uz,
          ox,
          oy,
          oz,
          edges: [eIdx],
          spans: [[tStart, tEnd]],
        }
        groups.push(targetGroup)
      } else {
        targetGroup.edges.push(eIdx)
        const dot = targetGroup.ux * ux + targetGroup.uy * uy + targetGroup.uz * uz
        const shift =
          (ox - targetGroup.ox) * targetGroup.ux +
          (oy - targetGroup.oy) * targetGroup.uy +
          (oz - targetGroup.oz) * targetGroup.uz
        if (dot >= 0) {
          targetGroup.spans.push([shift + tStart * dot, shift + tEnd * dot])
        } else {
          targetGroup.spans.push([shift + tEnd * dot, shift + tStart * dot])
        }
      }
      eIdx = nextInCell[eIdx]!
    }
    subLinesCache.set(cSlot, groups)
    return groups
  }

  for (let ui = 0; ui < usedCellCount; ui += 1) {
    const cid = usedCells[ui]!
    if (cellCount[cid]! >= 2) {
      const groups = getSubLines(cid)
      for (let gi = 0; gi < groups.length; gi += 1) {
        if (hasSpanOverlap(groups[gi]!.spans)) return true
      }
    }

    const gx = cellGx[cid]!
    const gy = cellGy[cid]!
    const gz = cellGz[cid]!
    for (let dx = 0; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        if (dx === 0 && dy < 0) continue
        for (let dz = -1; dz <= 1; dz += 1) {
          if (dx === 0 && dy === 0 && dz <= 0) continue
          const nbCid = findCellSlot(gx + dx, gy + dy, gz + dz)
          if (nbCid < 0) continue
          const groupsA = getSubLines(cid)
          const groupsB = getSubLines(nbCid)
          for (let ga = 0; ga < groupsA.length; ga += 1) {
            const a = groupsA[ga]!
            for (let gb = 0; gb < groupsB.length; gb += 1) {
              const b = groupsB[gb]!
              if (!isCollinearWithRep(a.ux, a.uy, a.uz, a.ox, a.oy, a.oz, b.edges[0]!)) {
                continue
              }
              const combined = a.spans.slice()
              for (let k = 0; k < b.edges.length; k += 1) {
                const eIdx = b.edges[k]!
                const eb = eIdx * 8
                const bux = edgeData[eb]!
                const buy = edgeData[eb + 1]!
                const buz = edgeData[eb + 2]!
                const box = edgeData[eb + 3]!
                const boy = edgeData[eb + 4]!
                const boz = edgeData[eb + 5]!
                const bt0 = edgeData[eb + 6]!
                const bt1 = edgeData[eb + 7]!
                const dot = a.ux * bux + a.uy * buy + a.uz * buz
                const shift = (box - a.ox) * a.ux + (boy - a.oy) * a.uy + (boz - a.oz) * a.uz
                if (dot >= 0) {
                  combined.push([shift + bt0 * dot, shift + bt1 * dot])
                } else {
                  combined.push([shift + bt1 * dot, shift + bt0 * dot])
                }
              }
              if (hasSpanOverlap(combined)) return true
            }
          }
        }
      }
    }
  }

  return false
}
