import type * as THREE from 'three'
import type { MeshBVH } from 'three-mesh-bvh'
import type { CapsuleCollisionWorkspace } from './capsule-collision-workspace'
import { getTriVertexIndices } from './half-edge-table'
import { computeShellClosure, partitionTrianglesByVertices } from './shell-closure'
import { isLocalPointInsideShell } from './shell-containment-ray'
import { type PeeledShell, peelClosedSubcomponents } from './shell-peeling'

export interface ClosedSolidTopology {
  /** 0 = open surface / non-solid; 1..componentCount = watertight outward-wound solid id (indexed by post-BVH triangle index). */
  triComponent: Int32Array
  componentCount: number
  /** Flat [minX, minY, minZ, maxX, maxY, maxZ] per closed component (0-based index `compId - 1`). */
  componentBounds: Float64Array
  /** Post-BVH triangle indices belonging to each closed component (0-based index `compId - 1`). */
  componentTris: Int32Array[]
}

export const topologyCache = new WeakMap<MeshBVH, ClosedSolidTopology>()

interface CandidateShell extends PeeledShell {
  group: number
}

function boundsContainBounds(
  outer: readonly [number, number, number, number, number, number],
  inner: readonly [number, number, number, number, number, number],
): boolean {
  return (
    inner[0] >= outer[0] - 1e-4 &&
    inner[1] >= outer[1] - 1e-4 &&
    inner[2] >= outer[2] - 1e-4 &&
    inner[3] <= outer[3] + 1e-4 &&
    inner[4] <= outer[4] + 1e-4 &&
    inner[5] <= outer[5] + 1e-4
  )
}

export function getClosedSolidTopology(
  geometry: THREE.BufferGeometry,
  boundsTree: MeshBVH,
  ws: CapsuleCollisionWorkspace,
): ClosedSolidTopology {
  const cached = topologyCache.get(boundsTree)
  if (cached) return cached

  const pos = geometry.getAttribute('position')
  const idx = geometry.index
  const triCount = idx ? Math.floor(idx.count / 3) : Math.floor((pos?.count ?? 0) / 3)
  if (!pos || triCount === 0 || geometry.userData.openTerrainSurface) {
    const empty: ClosedSolidTopology = {
      triComponent: new Int32Array(0),
      componentCount: 0,
      componentBounds: new Float64Array(0),
      componentTris: [],
    }
    topologyCache.set(boundsTree, empty)
    return empty
  }

  const rawGroups = geometry.userData?.colliderVertexSourceGroups as Int32Array | undefined
  const sourceGroups = rawGroups && rawGroups.length === pos.count ? rawGroups : undefined

  let cap = Math.max(16, pos.count)
  let tableCap = 16
  while (tableCap < cap * 2) tableCap *= 2
  let mask = tableCap - 1
  let buckets = new Int32Array(tableCap).fill(-1)
  let vGroup = new Int32Array(cap)
  let vX = new Float64Array(cap)
  let vY = new Float64Array(cap)
  let vZ = new Float64Array(cap)
  let vNext = new Int32Array(cap)
  let nextVert = 0
  const growVertexTable = () => {
    const newCap = cap * 2
    const nextGroup = new Int32Array(newCap)
    nextGroup.set(vGroup)
    const nextX = new Float64Array(newCap)
    nextX.set(vX)
    const nextY = new Float64Array(newCap)
    nextY.set(vY)
    const nextZ = new Float64Array(newCap)
    nextZ.set(vZ)
    const nextLinks = new Int32Array(newCap)
    nextLinks.set(vNext)
    vGroup = nextGroup
    vX = nextX
    vY = nextY
    vZ = nextZ
    vNext = nextLinks
    cap = newCap
    if (cap * 2 > tableCap) {
      tableCap *= 2
      mask = tableCap - 1
      buckets = new Int32Array(tableCap).fill(-1)
      for (let i = 0; i < nextVert; i += 1) {
        const qx = vX[i]! | 0
        const qy = vY[i]! | 0
        const qz = vZ[i]! | 0
        const h =
          (Math.imul(vGroup[i]!, 73856093) ^
            Math.imul(qx, 19349663) ^
            Math.imul(qy, 83492791) ^
            Math.imul(qz, -1640531535)) &
          mask
        vNext[i] = buckets[h]!
        buckets[h] = i
      }
    }
  }
  const getVid = (vertIdx: number, group: number): number => {
    const qx = Math.round(pos.getX(vertIdx) * 1e4) || 0
    const qy = Math.round(pos.getY(vertIdx) * 1e4) || 0
    const qz = Math.round(pos.getZ(vertIdx) * 1e4) || 0
    const h =
      (Math.imul(group | 0, 73856093) ^
        Math.imul(qx | 0, 19349663) ^
        Math.imul(qy | 0, 83492791) ^
        Math.imul(qz | 0, -1640531535)) &
      mask
    for (let id = buckets[h]!; id !== -1; id = vNext[id]!) {
      if (vGroup[id] === group && vX[id] === qx && vY[id] === qy && vZ[id] === qz) return id
    }
    if (nextVert >= cap) {
      growVertexTable()
      const rh =
        (Math.imul(group | 0, 73856093) ^
          Math.imul(qx | 0, 19349663) ^
          Math.imul(qy | 0, 83492791) ^
          Math.imul(qz | 0, -1640531535)) &
        mask
      const vid = nextVert
      nextVert += 1
      vGroup[vid] = group
      vX[vid] = qx
      vY[vid] = qy
      vZ[vid] = qz
      vNext[vid] = buckets[rh]!
      buckets[rh] = vid
      return vid
    }
    const vid = nextVert
    nextVert += 1
    vGroup[vid] = group
    vX[vid] = qx
    vY[vid] = qy
    vZ[vid] = qz
    vNext[vid] = buckets[h]!
    buckets[h] = vid
    return vid
  }

  const triVerts = new Int32Array(triCount * 3)
  const nonDegenerate: number[] = []
  for (let t = 0; t < triCount; t += 1) {
    const [ia, ib, ic] = getTriVertexIndices(idx, t)
    const group = sourceGroups ? (sourceGroups[ia] ?? 0) : 0
    const va = getVid(ia, group)
    const vb = getVid(ib, group)
    const vc = getVid(ic, group)
    if (va === vb || vb === vc || vc === va) continue
    triVerts[t * 3] = va
    triVerts[t * 3 + 1] = vb
    triVerts[t * 3 + 2] = vc
    nonDegenerate.push(t)
  }

  const rawComponents = partitionTrianglesByVertices(nonDegenerate, triVerts)
  const shellsByGroup = new Map<number, CandidateShell[]>()
  const pushShell = (shell: CandidateShell) => {
    let list = shellsByGroup.get(shell.group)
    if (!list) {
      list = []
      shellsByGroup.set(shell.group, list)
    }
    list.push(shell)
  }

  for (const comp of rawComponents) {
    if (comp.length < 4) continue
    const group = sourceGroups ? (sourceGroups[getTriVertexIndices(idx, comp[0]!)[0]] ?? 0) : 0
    const closure = computeShellClosure(comp, triVerts, nextVert, pos, idx)
    if (closure.closed) {
      pushShell({ group, tris: comp, closure })
    } else if (comp.length >= 5) {
      const peeled = peelClosedSubcomponents(comp, triVerts, nextVert, pos, idx)
      for (const p of peeled) {
        pushShell({ group, tris: p.tris, closure: p.closure })
      }
    }
  }

  const finalSolids: Array<{
    tris: number[]
    bounds: [number, number, number, number, number, number]
  }> = []

  for (const groupShells of shellsByGroup.values()) {
    let hasNegative = false
    for (let i = 0; i < groupShells.length; i += 1) {
      if (groupShells[i]!.closure.volume < 0) {
        hasNegative = true
        break
      }
    }

    if (!hasNegative) {
      for (let i = 0; i < groupShells.length; i += 1) {
        const s = groupShells[i]!
        finalSolids.push({ tris: s.tris, bounds: s.closure.bounds })
      }
      continue
    }

    // General nesting pairing: attach inward-wound cavity shells to their enclosing positive solid
    // while keeping solid islands inside hollow rooms independent.
    groupShells.sort((a, b) => Math.abs(a.closure.volume) - Math.abs(b.closure.volume))
    const shellIdByTri = new Int32Array(triCount)
    for (let i = 0; i < groupShells.length; i += 1) {
      const s = groupShells[i]!
      const shellId = i + 1
      for (let k = 0; k < s.tris.length; k += 1) {
        shellIdByTri[s.tris[k]!] = shellId
      }
    }

    const parentIndex = new Int32Array(groupShells.length).fill(-1)
    const sampleVec = ws.closestTestPt
    for (let i = 0; i < groupShells.length; i += 1) {
      const inner = groupShells[i]!
      sampleVec.set(
        inner.closure.samplePoint[0],
        inner.closure.samplePoint[1],
        inner.closure.samplePoint[2],
      )
      for (let j = i + 1; j < groupShells.length; j += 1) {
        const outer = groupShells[j]!
        if (!boundsContainBounds(outer.closure.bounds, inner.closure.bounds)) continue
        const outerSign: 1 | -1 = outer.closure.volume > 0 ? 1 : -1
        if (isLocalPointInsideShell(boundsTree, shellIdByTri, j + 1, outerSign, sampleVec, ws)) {
          parentIndex[i] = j
          break
        }
      }
    }

    const shellSolidIdx = new Int32Array(groupShells.length).fill(-1)
    for (let i = groupShells.length - 1; i >= 0; i -= 1) {
      const shell = groupShells[i]!
      const parent = parentIndex[i]!
      if (shell.closure.volume > 0) {
        const solidIdx = finalSolids.length
        finalSolids.push({ tris: shell.tris.slice(), bounds: [...shell.closure.bounds] })
        shellSolidIdx[i] = solidIdx
      } else if (
        parent >= 0 &&
        groupShells[parent]!.closure.volume > 0 &&
        shellSolidIdx[parent]! >= 0
      ) {
        const solidIdx = shellSolidIdx[parent]!
        const target = finalSolids[solidIdx]!
        for (let k = 0; k < shell.tris.length; k += 1) {
          target.tris.push(shell.tris[k]!)
        }
        shellSolidIdx[i] = solidIdx
      }
    }
  }

  const triComponent = new Int32Array(triCount)
  const componentCount = finalSolids.length
  const componentBounds = new Float64Array(componentCount * 6)
  const componentTris: Int32Array[] = new Array(componentCount)

  for (let cIdx = 0; cIdx < componentCount; cIdx += 1) {
    const solid = finalSolids[cIdx]!
    const tris = solid.tris
    const compId = cIdx + 1
    for (let i = 0; i < tris.length; i += 1) {
      triComponent[tris[i]!] = compId
    }
    const bOffset = cIdx * 6
    const bounds = solid.bounds
    componentBounds[bOffset] = bounds[0]
    componentBounds[bOffset + 1] = bounds[1]
    componentBounds[bOffset + 2] = bounds[2]
    componentBounds[bOffset + 3] = bounds[3]
    componentBounds[bOffset + 4] = bounds[4]
    componentBounds[bOffset + 5] = bounds[5]
    componentTris[cIdx] = new Int32Array(tris)
  }

  const topology: ClosedSolidTopology = {
    triComponent,
    componentCount,
    componentBounds,
    componentTris,
  }
  topologyCache.set(boundsTree, topology)
  return topology
}
