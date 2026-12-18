import type * as THREE from 'three'
import {
  type BoundaryEdge,
  classifyBoundaryLoops,
  isCollinear3,
  type LoopProbe,
  splitBoundaryTJunctions,
  weldBoundaryVertices,
} from './visual-lod-probes'

export type { LoopProbe }

export function drawRangeWindow(source: THREE.BufferGeometry): {
  start: number
  end: number
  total: number
  restricted: boolean
} {
  const pos = source.getAttribute('position')
  const total = source.index ? source.index.count : (pos?.count ?? 0)
  const start = Math.max(0, Math.floor(source.drawRange.start))
  const rawEnd =
    source.drawRange.count === Infinity
      ? total
      : start + Math.max(0, Math.floor(source.drawRange.count))
  const end = Math.min(total, rawEnd)
  return { start, end, total, restricted: start > 0 || end < total }
}

export type MeshComponent = {
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
  genus: number
  triCount: number
}

export type MeshTopology = {
  coords: Float64Array
  featureVertexIds: Int32Array
  holeProbes: LoopProbe[]
  notchProbes: LoopProbe[]
  manifoldGenus: number
  boundaryPinches: number
  nonManifoldEdges: number
  totalArea: number
  diag: number
  boundaryEdgeCount: number
  components: MeshComponent[]
  dedupTris: Int32Array
  triComp: Int32Array
}

const EMPTY_TOPOLOGY: MeshTopology = {
  coords: new Float64Array(0),
  featureVertexIds: new Int32Array(0),
  holeProbes: [],
  notchProbes: [],
  manifoldGenus: 0,
  boundaryPinches: 0,
  nonManifoldEdges: 0,
  totalArea: 0,
  diag: 1,
  boundaryEdgeCount: 0,
  components: [],
  dedupTris: new Int32Array(0),
  triComp: new Int32Array(0),
}

type EdgeRecord = {
  u: number
  v: number
  count: number
  opp: number
  n0: [number, number, number]
  n1?: [number, number, number]
}

function pushMap<K, V>(map: Map<K, V[]>, key: K, val: V) {
  let list = map.get(key)
  if (!list) {
    list = []
    map.set(key, list)
  }
  list.push(val)
}

function createDisjointSet(size: number) {
  const parent = new Int32Array(size)
  for (let i = 0; i < size; i++) parent[i] = i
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
  return { parent, find, unite }
}

export function extractMeshTopology(
  geometry: THREE.BufferGeometry,
  matrix?: THREE.Matrix4,
): MeshTopology {
  const pos = geometry.getAttribute('position')
  const { start, end } = drawRangeWindow(geometry)
  if (!pos || end - start < 3) return EMPTY_TOPOLOGY
  const idx = geometry.index
  const me = matrix ? matrix.elements : null

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity
  const usedIdx = new Int32Array(end - start)
  for (let i = start; i < end; i++) {
    const vi = idx ? idx.getX(i) : i
    usedIdx[i - start] = vi
    const rx = pos.getX(vi),
      ry = pos.getY(vi),
      rz = pos.getZ(vi)
    const x = me ? me[0]! * rx + me[4]! * ry + me[8]! * rz + me[12]! : rx
    const y = me ? me[1]! * rx + me[5]! * ry + me[9]! * rz + me[13]! : ry
    const z = me ? me[2]! * rx + me[6]! * ry + me[10]! * rz + me[14]! : rz
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1
  const invQ = 1 / Math.max(1e-150, diag * 1e-6)
  const areaEps = 1e-11 * diag * diag
  const lenEps = 1e-9 * diag

  const vMap = new Map<string, number>()
  const coords: number[] = []
  const vertRemap = new Int32Array(pos.count).fill(-1)
  const getV = (vi: number) => {
    const existing = vertRemap[vi]!
    if (existing >= 0) return existing
    const rx = pos.getX(vi),
      ry = pos.getY(vi),
      rz = pos.getZ(vi)
    const x = me ? me[0]! * rx + me[4]! * ry + me[8]! * rz + me[12]! : rx
    const y = me ? me[1]! * rx + me[5]! * ry + me[9]! * rz + me[13]! : ry
    const z = me ? me[2]! * rx + me[6]! * ry + me[10]! * rz + me[14]! : rz
    const key = `${Math.round(x * invQ)},${Math.round(y * invQ)},${Math.round(z * invQ)}`
    let id = vMap.get(key)
    if (id === undefined) {
      id = coords.length / 3
      vMap.set(key, id)
      coords.push(x, y, z)
    }
    vertRemap[vi] = id
    return id
  }

  const rawTris: number[] = []
  for (let i = 0; i + 2 < usedIdx.length; i += 3) {
    const a = getV(usedIdx[i]!),
      b = getV(usedIdx[i + 1]!),
      c = getV(usedIdx[i + 2]!)
    if (a !== b && b !== c && c !== a) rawTris.push(a, b, c)
  }
  if (!rawTris.length) return EMPTY_TOPOLOGY

  const buildEdgeGraph = (triInput: readonly number[], minCross: number) => {
    const triSet = new Set<string>()
    const edgeMap = new Map<string, EdgeRecord>()
    const edgeTris = new Map<string, number[]>()
    const dedupTrisList: number[] = []
    let totalArea = 0

    for (let i = 0; i + 2 < triInput.length; i += 3) {
      const a = triInput[i]!,
        b = triInput[i + 1]!,
        c = triInput[i + 2]!
      if (a === b || b === c || c === a) continue
      const ax = coords[3 * a]!,
        ay = coords[3 * a + 1]!,
        az = coords[3 * a + 2]!
      const bx = coords[3 * b]!,
        by = coords[3 * b + 1]!,
        bz = coords[3 * b + 2]!
      const cx = coords[3 * c]!,
        cy = coords[3 * c + 1]!,
        cz = coords[3 * c + 2]!
      const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay)
      const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az)
      const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
      const nLen = Math.hypot(nx, ny, nz)
      if (nLen <= minCross) continue

      // Deduplicate unordered triangles so DoubleSide back-faces collapse to a single manifold sheet.
      const s0 = Math.min(a, b, c)
      const s2 = Math.max(a, b, c)
      const s1 = a + b + c - s0 - s2
      const tk = `${s0}:${s1}:${s2}`
      if (triSet.has(tk)) continue
      triSet.add(tk)

      totalArea += 0.5 * nLen
      const triIdx = dedupTrisList.length / 3
      dedupTrisList.push(a, b, c)
      const fn: [number, number, number] = [nx / nLen, ny / nLen, nz / nLen]
      for (const [u0, v0, opp] of [
        [a, b, c],
        [b, c, a],
        [c, a, b],
      ] as const) {
        const lo = Math.min(u0, v0),
          hi = Math.max(u0, v0)
        const ek = `${lo}:${hi}`
        pushMap(edgeTris, ek, triIdx)
        const e = edgeMap.get(ek)
        if (e) {
          e.count++
          if (e.count === 2) e.n1 = fn
        } else {
          edgeMap.set(ek, { u: lo, v: hi, count: 1, opp, n0: fn })
        }
      }
    }

    const featAdj = new Map<number, Set<number>>()
    const addFeat = (u: number, v: number) => {
      let su = featAdj.get(u)
      if (!su) {
        su = new Set()
        featAdj.set(u, su)
      }
      su.add(v)
      let sv = featAdj.get(v)
      if (!sv) {
        sv = new Set()
        featAdj.set(v, sv)
      }
      sv.add(u)
    }

    const bEdges: BoundaryEdge[] = []
    const bAdj = new Map<number, BoundaryEdge[]>()
    let nonManifoldEdges = 0

    for (const e of edgeMap.values()) {
      if (e.count > 2) {
        nonManifoldEdges++
        addFeat(e.u, e.v)
      } else if (e.count === 1) {
        const be: BoundaryEdge = { u: e.u, v: e.v, opp: e.opp, n: e.n0, used: false }
        bEdges.push(be)
        pushMap(bAdj, e.u, be)
        pushMap(bAdj, e.v, be)
        addFeat(e.u, e.v)
      } else if (e.n1) {
        const dot = Math.abs(e.n0[0] * e.n1[0] + e.n0[1] * e.n1[1] + e.n0[2] * e.n1[2])
        if (dot < 0.9999) addFeat(e.u, e.v)
      }
    }
    return { edgeTris, dedupTrisList, totalArea, featAdj, bEdges, bAdj, nonManifoldEdges }
  }

  let graph = buildEdgeGraph(rawTris, areaEps)
  if (graph.bEdges.length > 0) {
    const weldedTris = weldBoundaryVertices(
      graph.dedupTrisList,
      coords,
      [...graph.bAdj.keys()],
      diag,
      invQ,
    )
    if (weldedTris) graph = buildEdgeGraph(weldedTris, 1e-20 * diag * diag)
  }
  for (let pass = 0; pass < 2 && graph.bEdges.length > 0; pass++) {
    const splitTris = splitBoundaryTJunctions(
      graph.dedupTrisList,
      coords,
      graph.bEdges,
      [...graph.bAdj.keys()],
      diag,
      invQ,
    )
    if (!splitTris) break
    graph = buildEdgeGraph(splitTris, 1e-20 * diag * diag)
  }

  const { edgeTris, dedupTrisList, totalArea, featAdj, bEdges, bAdj, nonManifoldEdges } = graph

  let boundaryPinches = 0
  for (const arr of bAdj.values()) {
    if (arr.length !== 2) boundaryPinches++
  }

  // Filter out collinear degree-2 vertices along flat boundaries/creases so subdivisions never bloat scanlines.
  const keptIds: number[] = []
  for (const [v, nbrs] of featAdj.entries()) {
    if (nbrs.size === 2) {
      const [n1, n2] = [...nbrs]
      if (isCollinear3(coords, n1!, v, n2!, lenEps, false)) continue
    }
    keptIds.push(v)
  }

  const { holeProbes, notchProbes } = classifyBoundaryLoops(
    bEdges,
    bAdj,
    coords,
    diag,
    lenEps,
    Boolean(matrix),
  )

  // Decompose into edge-connected 2-manifold face patches so touching non-manifold solids never erase handle genus.
  const triCount = dedupTrisList.length / 3
  const { find: tFind, unite: tUnite } = createDisjointSet(triCount)
  for (const inc of edgeTris.values()) {
    if (inc.length === 2) tUnite(inc[0]!, inc[1]!)
  }
  const patchMap = new Map<number, number[]>()
  for (let t = 0; t < triCount; t++) pushMap(patchMap, tFind(t), t)

  let manifoldGenus = 0
  const components: MeshComponent[] = []
  const triComp = new Int32Array(triCount)
  const cornerOf = (localIdx: number, t: number, v: number) =>
    3 * localIdx + (dedupTrisList[3 * t] === v ? 0 : dedupTrisList[3 * t + 1] === v ? 1 : 2)

  for (const triList of patchMap.values()) {
    const F = triList.length
    const localTri = new Map<number, number>()
    for (let ti = 0; ti < F; ti++) localTri.set(triList[ti]!, ti)
    const { find: cFind, unite: cUnite } = createDisjointSet(3 * F)
    for (let ti = 0; ti < F; ti++) {
      const t = triList[ti]!
      const a = dedupTrisList[3 * t]!,
        b = dedupTrisList[3 * t + 1]!,
        c = dedupTrisList[3 * t + 2]!
      for (const [u, v] of [
        [a, b],
        [b, c],
        [c, a],
      ] as const) {
        const inc = edgeTris.get(u < v ? `${u}:${v}` : `${v}:${u}`)!
        if (inc.length === 2) {
          const ot = inc[0] === t ? inc[1]! : inc[0]!
          const oti = localTri.get(ot)!
          cUnite(cornerOf(ti, t, u), cornerOf(oti, ot, u))
          cUnite(cornerOf(ti, t, v), cornerOf(oti, ot, v))
        }
      }
    }
    const cVerts = new Set<number>()
    for (let c = 0; c < 3 * F; c++) cVerts.add(cFind(c))
    const interiorEdges = new Set<string>()
    const pBEdges: { lu: number; lv: number; used: boolean }[] = []
    const pBAdj = new Map<number, { lu: number; lv: number; used: boolean }[]>()
    for (let ti = 0; ti < F; ti++) {
      const t = triList[ti]!
      const a = dedupTrisList[3 * t]!,
        b = dedupTrisList[3 * t + 1]!,
        c = dedupTrisList[3 * t + 2]!
      for (const [u, v] of [
        [a, b],
        [b, c],
        [c, a],
      ] as const) {
        const lu = cFind(cornerOf(ti, t, u)),
          lv = cFind(cornerOf(ti, t, v))
        const inc = edgeTris.get(u < v ? `${u}:${v}` : `${v}:${u}`)!
        if (inc.length === 2) {
          interiorEdges.add(lu < lv ? `${lu}:${lv}` : `${lv}:${lu}`)
        } else {
          const be = { lu, lv, used: false }
          pBEdges.push(be)
          pushMap(pBAdj, lu, be)
          pushMap(pBAdj, lv, be)
        }
      }
    }
    let pinch = false
    for (const arr of pBAdj.values()) {
      if (arr.length !== 2) {
        pinch = true
        break
      }
    }
    let B = 0
    if (!pinch) {
      for (const se of pBEdges) {
        if (se.used) continue
        se.used = true
        let cur = se.lv
        const target = se.lu
        let guard = 0
        while (cur !== target && guard++ <= pBEdges.length) {
          const nxt = pBAdj.get(cur)?.find((x) => !x.used)
          if (!nxt) break
          nxt.used = true
          cur = nxt.lu === cur ? nxt.lv : nxt.lu
        }
        if (cur === target) B++
        else {
          pinch = true
          break
        }
      }
    }
    let g = 0
    if (!pinch) {
      const E = interiorEdges.size + pBEdges.length
      const twoG = 2 - B - (cVerts.size - E + F)
      if (twoG >= 2) g = Math.floor(twoG / 2)
    }
    manifoldGenus += g
    const ci = components.length
    const cObj: MeshComponent = {
      minX: Infinity,
      minY: Infinity,
      minZ: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
      maxZ: -Infinity,
      genus: g,
      triCount: F,
    }
    for (const t of triList) {
      triComp[t] = ci
      for (let k = 0; k < 3; k++) {
        const v = dedupTrisList[3 * t + k]!
        const x = coords[3 * v]!,
          y = coords[3 * v + 1]!,
          z = coords[3 * v + 2]!
        if (x < cObj.minX) cObj.minX = x
        if (x > cObj.maxX) cObj.maxX = x
        if (y < cObj.minY) cObj.minY = y
        if (y > cObj.maxY) cObj.maxY = y
        if (z < cObj.minZ) cObj.minZ = z
        if (z > cObj.maxZ) cObj.maxZ = z
      }
    }
    components.push(cObj)
  }

  return {
    coords: Float64Array.from(coords),
    featureVertexIds: Int32Array.from(keptIds),
    holeProbes,
    notchProbes,
    manifoldGenus,
    boundaryPinches,
    nonManifoldEdges,
    totalArea,
    diag,
    boundaryEdgeCount: bEdges.length,
    components,
    dedupTris: Int32Array.from(dedupTrisList),
    triComp,
  }
}

export function getCachedTopology(
  geometry: THREE.BufferGeometry,
  cache?: Map<THREE.BufferGeometry, MeshTopology>,
): MeshTopology {
  if (!cache) return extractMeshTopology(geometry)
  let topo = cache.get(geometry)
  if (!topo) {
    topo = extractMeshTopology(geometry)
    cache.set(geometry, topo)
  }
  return topo
}
