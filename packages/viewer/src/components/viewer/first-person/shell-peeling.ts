import type * as THREE from 'three'
import {
  buildCollinearEdgeLines,
  collectUnbalancedIntervals,
  isLineEdgesBalanced,
  isSpanCoveredByMerged,
  mergeIntervals,
} from './collinear-edges'
import {
  buildHalfEdgeTable,
  getTriVertexIndices,
  type HalfEdgeTable,
  hasCollinearEdgeOverlap,
} from './half-edge-table'
import {
  computeShellClosure,
  partitionTrianglesByVertices,
  type ShellClosureInfo,
} from './shell-closure'

export interface PeeledShell {
  tris: number[]
  closure: ShellClosureInfo
}

/** Drops exact duplicate cyclic vertex-winding faces, preserving the first copy. */
function dedupSameWindingFaces(tris: readonly number[], triVerts: Int32Array): number[] {
  const seenFaces = new Set<string>()
  const uniqueTris: number[] = []
  for (let i = 0; i < tris.length; i += 1) {
    const t = tris[i]!
    const b = t * 3
    const va = triVerts[b]!
    const vb = triVerts[b + 1]!
    const vc = triVerts[b + 2]!
    let minA = va
    let b1 = vb
    let c1 = vc
    if (vb < minA && vb <= vc) {
      minA = vb
      b1 = vc
      c1 = va
    } else if (vc < minA) {
      minA = vc
      b1 = va
      c1 = vb
    }
    const faceKey = `${minA},${b1},${c1}`
    if (seenFaces.has(faceKey)) continue
    seenFaces.add(faceKey)
    uniqueTris.push(t)
  }
  return uniqueTris
}

/**
 * O(N) exact half-edge Kahn peeling for meshes without T-junctions (such as heightfield terrains).
 * Mutates `table.fwdCount` and `table.revCount` while stripping open triangles wave by wave.
 */
function runExactKahnPeeling(
  tris: readonly number[],
  table: HalfEdgeTable,
): { survivingTris: number[]; hasUnbalancedEdges: boolean } {
  const count = tris.length
  const alive = new Uint8Array(count).fill(1)
  let aliveCount = count
  const inQueue = new Uint8Array(count)
  const queue: number[] = []
  let qHead = 0

  const { fwdCount, revCount, edgeHead, nextCorner, triEdgeSlot, triEdgeDir } = table

  for (let i = 0; i < count; i += 1) {
    const cBase = i * 3
    for (let k = 0; k < 3; k += 1) {
      const c = cBase + k
      const slot = triEdgeSlot[c]!
      const oppCount = triEdgeDir[c]! > 0 ? revCount[slot]! : fwdCount[slot]!
      if (oppCount === 0) {
        inQueue[i] = 1
        queue.push(i)
        break
      }
    }
  }

  while (qHead < queue.length && aliveCount >= 4) {
    const triLocal = queue[qHead]!
    qHead += 1
    if (!alive[triLocal]) continue
    alive[triLocal] = 0
    aliveCount -= 1

    const cBase = triLocal * 3
    for (let k = 0; k < 3; k += 1) {
      const c = cBase + k
      const slot = triEdgeSlot[c]!
      const dir = triEdgeDir[c]!
      let sameRemaining = 0
      if (dir > 0) {
        sameRemaining = fwdCount[slot]! - 1
        fwdCount[slot] = sameRemaining
      } else {
        sameRemaining = revCount[slot]! - 1
        revCount[slot] = sameRemaining
      }
      if (sameRemaining === 0) {
        let cur = edgeHead[slot]!
        while (cur !== -1) {
          const nbTri = Math.floor(cur / 3)
          if (alive[nbTri] && !inQueue[nbTri]) {
            inQueue[nbTri] = 1
            queue.push(nbTri)
          }
          cur = nextCorner[cur]!
        }
      }
    }
  }

  if (aliveCount < 4) {
    return { survivingTris: [], hasUnbalancedEdges: false }
  }

  const survivingTris: number[] = []
  let hasUnbalancedEdges = false
  for (let i = 0; i < count; i += 1) {
    if (!alive[i]) continue
    survivingTris.push(tris[i]!)
    if (!hasUnbalancedEdges) {
      const cBase = i * 3
      for (let k = 0; k < 3; k += 1) {
        const slot = triEdgeSlot[cBase + k]!
        if (fwdCount[slot] !== revCount[slot]) {
          hasUnbalancedEdges = true
          break
        }
      }
    }
  }
  return { survivingTris, hasUnbalancedEdges }
}

/** Validates surviving triangles via vertex partitioning and T-junction-aware closure checks. */
function collectClosedPartitionShells(
  tris: readonly number[],
  triVerts: Int32Array,
  vertexCount: number,
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  idx: THREE.BufferAttribute | null,
): PeeledShell[] {
  if (tris.length < 4) return []
  const remaining = partitionTrianglesByVertices(tris, triVerts)
  const closed: PeeledShell[] = []
  for (const sub of remaining) {
    const closure = computeShellClosure(sub, triVerts, vertexCount, pos, idx)
    if (closure.closed) {
      closed.push({ tris: sub, closure })
    }
  }
  return closed
}

/** Wave-batched O(K log K) collinear peeling for meshes with T-junctions or internal excess faces. */
function runWaveTJunctionPeeling(
  tris: readonly number[],
  triVerts: Int32Array,
  vertexCount: number,
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  idx: THREE.BufferAttribute | null,
): PeeledShell[] {
  const count = tris.length
  if (count < 4) return []

  let cx = 0
  let cy = 0
  let cz = 0
  for (let i = 0; i < count; i += 1) {
    const [ia, ib, ic] = getTriVertexIndices(idx, tris[i]!)
    cx += pos.getX(ia) + pos.getX(ib) + pos.getX(ic)
    cy += pos.getY(ia) + pos.getY(ib) + pos.getY(ic)
    cz += pos.getZ(ia) + pos.getZ(ib) + pos.getZ(ic)
  }
  const invVerts = 1 / (count * 3)
  cx *= invVerts
  cy *= invVerts
  cz *= invVerts

  const lines = buildCollinearEdgeLines(tris, pos, idx, cx, cy, cz)
  const triLines: number[][] = Array.from({ length: count }, () => [])
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const edges = lines[lineIdx]!.edges
    for (let k = 0; k < edges.length; k += 1) {
      const list = triLines[edges[k]!.triIdx]!
      if (!list.includes(lineIdx)) {
        list.push(lineIdx)
      }
    }
  }

  const alive = new Uint8Array(count).fill(1)
  let aliveCount = count
  const inQueue = new Uint8Array(count)
  const queue: number[] = []
  let qHead = 0
  const dirtyLines = new Uint8Array(lines.length).fill(1)
  const dirtyLineList: number[] = Array.from({ length: lines.length }, (_, li) => li)

  const evaluateDirtyLines = () => {
    for (let di = 0; di < dirtyLineList.length; di += 1) {
      const lineIdx = dirtyLineList[di]!
      dirtyLines[lineIdx] = 0
      const edges = lines[lineIdx]!.edges
      const mergedPos = mergeIntervals(edges, alive, 1)
      const mergedNeg = mergeIntervals(edges, alive, -1)
      for (let k = 0; k < edges.length; k += 1) {
        const e = edges[k]!
        if (!alive[e.triIdx] || inQueue[e.triIdx]) continue
        const opp = e.w > 0 ? mergedNeg : mergedPos
        if (!isSpanCoveredByMerged(opp, e.tStart, e.tEnd)) {
          inQueue[e.triIdx] = 1
          queue.push(e.triIdx)
        }
      }
    }
    dirtyLineList.length = 0
  }

  const killTriangle = (i: number) => {
    if (!alive[i]) return
    alive[i] = 0
    aliveCount -= 1
    const affectedLines = triLines[i]!
    for (let k = 0; k < affectedLines.length; k += 1) {
      const li = affectedLines[k]!
      if (!dirtyLines[li]) {
        dirtyLines[li] = 1
        dirtyLineList.push(li)
      }
    }
  }

  const excessByTri = new Int32Array(count)
  const maxExcessKills = Math.min(count, 256)
  let excessKills = 0
  while (aliveCount >= 4) {
    while ((dirtyLineList.length > 0 || qHead < queue.length) && aliveCount >= 4) {
      if (dirtyLineList.length > 0) {
        evaluateDirtyLines()
      }
      const batchEnd = queue.length
      while (qHead < batchEnd && aliveCount >= 4) {
        const idxLocal = queue[qHead]!
        qHead += 1
        killTriangle(idxLocal)
      }
    }
    if (aliveCount < 4) break

    excessByTri.fill(0)
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx]!
      if (isLineEdgesBalanced(line.edges, alive)) continue
      const unbalancedSegs = collectUnbalancedIntervals(line.edges, alive)
      for (let k = 0; k < line.edges.length; k += 1) {
        const e = line.edges[k]!
        if (!alive[e.triIdx]) continue
        const eSign = e.w > 0 ? 1 : -1
        for (let s = 0; s < unbalancedSegs.length; s += 3) {
          const segStart = unbalancedSegs[s]!
          const segEnd = unbalancedSegs[s + 1]!
          const segSign = unbalancedSegs[s + 2]!
          if (segSign !== eSign) continue
          if (Math.min(e.tEnd, segEnd) - Math.max(e.tStart, segStart) > 1e-3) {
            excessByTri[e.triIdx]! += 1
            break
          }
        }
      }
    }

    let maxExcess = 0
    let bestExcessTri = -1
    for (let i = 0; i < count; i += 1) {
      if (alive[i] && excessByTri[i]! > maxExcess) {
        maxExcess = excessByTri[i]!
        bestExcessTri = i
      }
    }
    if (maxExcess === 0 || bestExcessTri < 0 || excessKills >= maxExcessKills) break
    killTriangle(bestExcessTri)
    excessKills += 1
  }

  if (aliveCount < 4) return []
  const remainingTris: number[] = []
  for (let i = 0; i < count; i += 1) {
    if (alive[i]) remainingTris.push(tris[i]!)
  }
  return collectClosedPartitionShells(remainingTris, triVerts, vertexCount, pos, idx)
}

/**
 * Fallback for meshes where an open pane or cap shares corners/edges with a closed solid
 * (including CSG solids with T-junctions): drops exact duplicate faces only when needed,
 * fast-paths non-T-junction meshes with O(N) half-edge Kahn peeling, and uses wave-batched
 * collinear peeling when T-junctions or internal excess cycles are present.
 */
export function peelClosedSubcomponents(
  tris: readonly number[],
  triVerts: Int32Array,
  vertexCount: number,
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  idx: THREE.BufferAttribute | null,
): PeeledShell[] {
  if (tris.length < 4) return []

  const initialTable = buildHalfEdgeTable(tris, triVerts, vertexCount, idx, true)
  let uniqueTris = tris
  let table = initialTable
  if (initialTable.hasDuplicateHalfEdge) {
    const deduped = dedupSameWindingFaces(tris, triVerts)
    if (deduped.length < 4) return []
    if (deduped.length < tris.length) {
      uniqueTris = deduped
      table = buildHalfEdgeTable(uniqueTris, triVerts, vertexCount, idx, true)
    }
  }

  const count = uniqueTris.length
  if (table.residualCount === 0) {
    return collectClosedPartitionShells(uniqueTris, triVerts, vertexCount, pos, idx)
  }

  let cx = 0
  let cy = 0
  let cz = 0
  for (let i = 0; i < count; i += 1) {
    const [ia, ib, ic] = getTriVertexIndices(idx, uniqueTris[i]!)
    cx += pos.getX(ia) + pos.getX(ib) + pos.getX(ic)
    cy += pos.getY(ia) + pos.getY(ib) + pos.getY(ic)
    cz += pos.getZ(ia) + pos.getZ(ib) + pos.getZ(ic)
  }
  const invVerts = 1 / (count * 3)
  cx *= invVerts
  cy *= invVerts
  cz *= invVerts

  if (hasCollinearEdgeOverlap(table, pos, cx, cy, cz)) {
    return runWaveTJunctionPeeling(uniqueTris, triVerts, vertexCount, pos, idx)
  }

  const { survivingTris, hasUnbalancedEdges } = runExactKahnPeeling(uniqueTris, table)
  if (survivingTris.length < 4) return []
  if (!hasUnbalancedEdges) {
    return collectClosedPartitionShells(survivingTris, triVerts, vertexCount, pos, idx)
  }
  return runWaveTJunctionPeeling(survivingTris, triVerts, vertexCount, pos, idx)
}
