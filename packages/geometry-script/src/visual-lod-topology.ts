import type * as THREE from 'three'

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

export type LoopProbe = {
  cx: number
  cy: number
  cz: number
  nx: number
  ny: number
  nz: number
  area: number
  diam: number
  isNotch: boolean
}

export type MeshTopology = {
  coords: Float64Array
  featureVertexIds: Int32Array
  holeProbes: LoopProbe[]
  notchProbes: LoopProbe[]
  closedManifoldGenus: number
  nonManifoldEdges: number
  totalArea: number
  diag: number
}

const EMPTY_TOPOLOGY: MeshTopology = {
  coords: new Float64Array(0),
  featureVertexIds: new Int32Array(0),
  holeProbes: [],
  notchProbes: [],
  closedManifoldGenus: 0,
  nonManifoldEdges: 0,
  totalArea: 0,
  diag: 1,
}

type EdgeRecord = {
  u: number
  v: number
  count: number
  opp: number
  n0: [number, number, number]
  n1?: [number, number, number]
}

type BoundaryEdge = {
  u: number
  v: number
  opp: number
  n: [number, number, number]
  used: boolean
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

function appendNotchProbes(
  verts: number[],
  edges: BoundaryEdge[],
  coords: number[],
  out: LoopProbe[],
) {
  // Compress collinear boundary chains so only corner turns remain before detecting 3-edge bays.
  const n = verts.length
  const corners: { v: number; edge: BoundaryEdge }[] = []
  for (let i = 0; i < n; i++) {
    const vPrev = verts[(i - 1 + n) % n]!
    const vCur = verts[i]!
    const vNext = verts[(i + 1) % n]!
    const dx1 = coords[3 * vCur]! - coords[3 * vPrev]!
    const dy1 = coords[3 * vCur + 1]! - coords[3 * vPrev + 1]!
    const dz1 = coords[3 * vCur + 2]! - coords[3 * vPrev + 2]!
    const dx2 = coords[3 * vNext]! - coords[3 * vCur]!
    const dy2 = coords[3 * vNext + 1]! - coords[3 * vCur + 1]!
    const dz2 = coords[3 * vNext + 2]! - coords[3 * vCur + 2]!
    const l1 = Math.hypot(dx1, dy1, dz1)
    const l2 = Math.hypot(dx2, dy2, dz2)
    if (l1 > 1e-9 && l2 > 1e-9 && (dx1 * dx2 + dy1 * dy2 + dz1 * dz2) / (l1 * l2) > 0.999999) {
      continue
    }
    corners.push({ v: vCur, edge: edges[i]! })
  }
  const m = corners.length
  if (m < 4) return
  for (let i = 0; i < m; i++) {
    const cA = corners[i]!.v
    const cB = corners[(i + 1) % m]!.v
    const cC = corners[(i + 2) % m]!.v
    const cD = corners[(i + 3) % m]!.v
    const eBC = corners[(i + 1) % m]!.edge
    const ax = coords[3 * cA]!,
      ay = coords[3 * cA + 1]!,
      az = coords[3 * cA + 2]!
    const bx = coords[3 * cB]!,
      by = coords[3 * cB + 1]!,
      bz = coords[3 * cB + 2]!
    const cx = coords[3 * cC]!,
      cy = coords[3 * cC + 1]!,
      cz = coords[3 * cC + 2]!
    const dx = coords[3 * cD]!,
      dy = coords[3 * cD + 1]!,
      dz = coords[3 * cD + 2]!
    const ab = Math.hypot(bx - ax, by - ay, bz - az)
    const bc = Math.hypot(cx - bx, cy - by, cz - bz)
    const cd = Math.hypot(dx - cx, dy - cy, dz - cz)
    const ad = Math.hypot(dx - ax, dy - ay, dz - az)
    if (ad >= 0.85 * (ab + bc + cd) || bc < 0.002) continue
    const px = 0.25 * (ax + bx + cx + dx)
    const py = 0.25 * (ay + by + cy + dy)
    const pz = 0.25 * (az + bz + cz + dz)
    const opp = eBC.opp
    const ox = coords[3 * opp]!,
      oy = coords[3 * opp + 1]!,
      oz = coords[3 * opp + 2]!
    const mx = 0.5 * (bx + cx),
      my = 0.5 * (by + cy),
      mz = 0.5 * (bz + cz)
    const ex = (cx - bx) / bc,
      ey = (cy - by) / bc,
      ez = (cz - bz) / bc
    let mdx = ox - mx,
      mdy = oy - my,
      mdz = oz - mz
    const md = mdx * ex + mdy * ey + mdz * ez
    mdx -= md * ex
    mdy -= md * ey
    mdz -= md * ez
    let pdx = px - mx,
      pdy = py - my,
      pdz = pz - mz
    const pd = pdx * ex + pdy * ey + pdz * ez
    pdx -= pd * ex
    pdy -= pd * ey
    pdz -= pd * ez
    const ml = Math.hypot(mdx, mdy, mdz)
    const pl = Math.hypot(pdx, pdy, pdz)
    if (ml > 1e-9 && pl > 1e-9 && (mdx * pdx + mdy * pdy + mdz * pdz) / (ml * pl) < -0.25) {
      out.push({
        cx: px,
        cy: py,
        cz: pz,
        nx: eBC.n[0],
        ny: eBC.n[1],
        nz: eBC.n[2],
        area: bc * 0.5 * (ab + cd),
        diam: Math.max(bc, ad),
        isNotch: true,
      })
    }
  }
}

export function extractMeshTopology(geometry: THREE.BufferGeometry): MeshTopology {
  const pos = geometry.getAttribute('position')
  const { start, end } = drawRangeWindow(geometry)
  if (!pos || end - start < 3) return EMPTY_TOPOLOGY
  const idx = geometry.index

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
    const x = pos.getX(vi),
      y = pos.getY(vi),
      z = pos.getZ(vi)
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1
  const invQ = 1 / Math.max(1e-5, diag * 1e-6)

  const vMap = new Map<string, number>()
  const coords: number[] = []
  const vertRemap = new Int32Array(pos.count).fill(-1)
  const getV = (vi: number) => {
    const existing = vertRemap[vi]!
    if (existing >= 0) return existing
    const x = pos.getX(vi),
      y = pos.getY(vi),
      z = pos.getZ(vi)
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
    const a = getV(usedIdx[i]!)
    const b = getV(usedIdx[i + 1]!)
    const c = getV(usedIdx[i + 2]!)
    if (a !== b && b !== c && c !== a) rawTris.push(a, b, c)
  }
  if (!rawTris.length) return EMPTY_TOPOLOGY

  const { parent, find, unite } = createDisjointSet(coords.length / 3)
  const triSet = new Set<string>()
  const edgeMap = new Map<string, EdgeRecord>()
  const compF = new Map<number, number>()
  const triVerts: number[] = []
  let totalArea = 0

  for (let i = 0; i + 2 < rawTris.length; i += 3) {
    const a = rawTris[i]!,
      b = rawTris[i + 1]!,
      c = rawTris[i + 2]!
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
    if (nLen <= 1e-11) continue

    // Deduplicate unordered triangles so DoubleSide back-faces collapse to a single manifold sheet.
    let s0 = a,
      s1 = b,
      s2 = c
    if (s0 > s1) {
      const t = s0
      s0 = s1
      s1 = t
    }
    if (s1 > s2) {
      const t = s1
      s1 = s2
      s2 = t
    }
    if (s0 > s1) {
      const t = s0
      s0 = s1
      s1 = t
    }
    const tk = `${s0}:${s1}:${s2}`
    if (triSet.has(tk)) continue
    triSet.add(tk)

    totalArea += 0.5 * nLen
    unite(a, b)
    unite(b, c)
    triVerts.push(a)
    const fn: [number, number, number] = [nx / nLen, ny / nLen, nz / nLen]
    for (const [u0, v0, opp] of [
      [a, b, c],
      [b, c, a],
      [c, a, b],
    ] as const) {
      const lo = Math.min(u0, v0)
      const hi = Math.max(u0, v0)
      const ek = `${lo}:${hi}`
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
  const compE = new Map<number, number>()
  const compNonManifold = new Map<number, number>()
  let nonManifoldEdges = 0

  for (const e of edgeMap.values()) {
    const r = find(e.u)
    compE.set(r, (compE.get(r) ?? 0) + 1)
    if (e.count > 2) {
      nonManifoldEdges++
      compNonManifold.set(r, (compNonManifold.get(r) ?? 0) + 1)
      addFeat(e.u, e.v)
    } else if (e.count === 1) {
      const be: BoundaryEdge = { u: e.u, v: e.v, opp: e.opp, n: e.n0, used: false }
      bEdges.push(be)
      let a1 = bAdj.get(e.u)
      if (!a1) {
        a1 = []
        bAdj.set(e.u, a1)
      }
      a1.push(be)
      let a2 = bAdj.get(e.v)
      if (!a2) {
        a2 = []
        bAdj.set(e.v, a2)
      }
      a2.push(be)
      addFeat(e.u, e.v)
    } else if (e.n1) {
      const dot = Math.abs(e.n0[0] * e.n1[0] + e.n0[1] * e.n1[1] + e.n0[2] * e.n1[2])
      if (dot < 0.9999) addFeat(e.u, e.v)
    }
  }

  // Filter out collinear degree-2 vertices along flat boundaries/creases so subdivisions never bloat scanlines.
  const keptIds: number[] = []
  for (const [v, nbrs] of featAdj.entries()) {
    if (nbrs.size === 2) {
      const [n1, n2] = [...nbrs]
      const dx1 = coords[3 * v]! - coords[3 * n1!]!,
        dy1 = coords[3 * v + 1]! - coords[3 * n1! + 1]!,
        dz1 = coords[3 * v + 2]! - coords[3 * n1! + 2]!
      const dx2 = coords[3 * n2!]! - coords[3 * v]!,
        dy2 = coords[3 * n2! + 1]! - coords[3 * v + 1]!,
        dz2 = coords[3 * n2! + 2]! - coords[3 * v + 2]!
      const l1 = Math.hypot(dx1, dy1, dz1)
      const l2 = Math.hypot(dx2, dy2, dz2)
      if (
        l1 > 1e-9 &&
        l2 > 1e-9 &&
        Math.abs((dx1 * dx2 + dy1 * dy2 + dz1 * dz2) / (l1 * l2)) > 0.999999
      ) {
        continue
      }
    }
    keptIds.push(v)
  }

  const holeProbes: LoopProbe[] = []
  const notchProbes: LoopProbe[] = []
  const compB = new Map<number, number>()
  for (const se of bEdges) {
    if (se.used) continue
    se.used = true
    const verts = [se.u, se.v]
    const loopEdges: BoundaryEdge[] = [se]
    let cur = se.v
    const target = se.u
    let guard = 0
    while (cur !== target && guard++ < 100_000) {
      const nxt = bAdj.get(cur)?.find((x) => !x.used)
      if (!nxt) break
      nxt.used = true
      loopEdges.push(nxt)
      cur = nxt.u === cur ? nxt.v : nxt.u
      if (cur !== target) verts.push(cur)
    }
    if (cur !== target || verts.length < 3) continue
    const r = find(verts[0]!)
    compB.set(r, (compB.get(r) ?? 0) + 1)

    const m = verts.length
    let cx = 0,
      cy = 0,
      cz = 0
    for (const v of verts) {
      cx += coords[3 * v]!
      cy += coords[3 * v + 1]!
      cz += coords[3 * v + 2]!
    }
    cx /= m
    cy /= m
    cz /= m
    let nx = 0,
      ny = 0,
      nz = 0,
      turnNum = 0,
      perim = 0,
      maxR = 0
    for (let i = 0; i < m; i++) {
      const v0 = verts[i]!,
        v1 = verts[(i + 1) % m]!,
        opp = loopEdges[i]!.opp
      const x0 = coords[3 * v0]!,
        y0 = coords[3 * v0 + 1]!,
        z0 = coords[3 * v0 + 2]!
      const x1 = coords[3 * v1]!,
        y1 = coords[3 * v1 + 1]!,
        z1 = coords[3 * v1 + 2]!
      const ox = coords[3 * opp]!,
        oy = coords[3 * opp + 1]!,
        oz = coords[3 * opp + 2]!
      const r0 = Math.hypot(x0 - cx, y0 - cy, z0 - cz)
      if (r0 > maxR) maxR = r0
      nx += (y0 - cy) * (z1 - cz) - (z0 - cz) * (y1 - cy)
      ny += (z0 - cz) * (x1 - cx) - (x0 - cx) * (z1 - cz)
      nz += (x0 - cx) * (y1 - cy) - (y0 - cy) * (x1 - cx)
      const ex = x1 - x0,
        ey = y1 - y0,
        ez = z1 - z0,
        elen = Math.hypot(ex, ey, ez)
      if (elen > 1e-9) {
        const tx = ex / elen,
          ty = ey / elen,
          tz = ez / elen
        const mx = 0.5 * (x0 + x1),
          my = 0.5 * (y0 + y1),
          mz = 0.5 * (z0 + z1)
        let mdx = ox - mx,
          mdy = oy - my,
          mdz = oz - mz
        const md = mdx * tx + mdy * ty + mdz * tz
        mdx -= md * tx
        mdy -= md * ty
        mdz -= md * tz
        let cdx = cx - mx,
          cdy = cy - my,
          cdz = cz - mz
        const cd = cdx * tx + cdy * ty + cdz * tz
        cdx -= cd * tx
        cdy -= cd * ty
        cdz -= cd * tz
        const ml = Math.hypot(mdx, mdy, mdz)
        const cl = Math.hypot(cdx, cdy, cdz)
        if (ml > 1e-9 && cl > 1e-9) {
          turnNum += ((mdx * cdx + mdy * cdy + mdz * cdz) / (ml * cl)) * elen
          perim += elen
        }
      }
    }
    const nLen = Math.hypot(nx, ny, nz)
    const area = 0.5 * nLen
    const diam = 2 * maxR
    const turn = perim > 0 ? turnNum / perim : 0
    if (turn < -0.25 && area > 1e-6 && diam >= 0.002 && nLen > 1e-12) {
      holeProbes.push({
        cx,
        cy,
        cz,
        nx: nx / nLen,
        ny: ny / nLen,
        nz: nz / nLen,
        area,
        diam,
        isNotch: false,
      })
    } else if (turn >= -0.25 && verts.length >= 4) {
      appendNotchProbes(verts, loopEdges, coords, notchProbes)
    }
  }

  for (const a of triVerts) {
    const r = find(a)
    compF.set(r, (compF.get(r) ?? 0) + 1)
  }
  const compV = new Map<number, number>()
  for (let i = 0; i < parent.length; i++) {
    const r = find(i)
    compV.set(r, (compV.get(r) ?? 0) + 1)
  }

  let closedManifoldGenus = 0
  for (const [r, F] of compF.entries()) {
    // Only apply Euler genus on strictly closed 2-manifold components without boundary or pinched edges.
    if ((compNonManifold.get(r) ?? 0) > 0 || (compB.get(r) ?? 0) > 0) continue
    const V = compV.get(r) ?? 0
    const E = compE.get(r) ?? 0
    const twoG = 2 - (V - E + F)
    if (twoG >= 2) closedManifoldGenus += Math.floor(twoG / 2)
  }

  return {
    coords: Float64Array.from(coords),
    featureVertexIds: Int32Array.from(keptIds),
    holeProbes,
    notchProbes,
    closedManifoldGenus,
    nonManifoldEdges,
    totalArea,
    diag,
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
