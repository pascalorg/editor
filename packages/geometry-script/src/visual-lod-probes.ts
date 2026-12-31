import { sampleLoopInterior2D, type Vec3Tuple } from './visual-lod-loop-seal'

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
  samples?: Vec3Tuple[]
  loopPts?: Vec3Tuple[]
}

export type BoundaryEdge = {
  u: number
  v: number
  opp: number
  n: [number, number, number]
  used: boolean
}

export function isCollinear3(
  coords: readonly number[],
  a: number,
  b: number,
  c: number,
  lenEps: number,
  signed: boolean,
): boolean {
  const dx1 = coords[3 * b]! - coords[3 * a]!,
    dy1 = coords[3 * b + 1]! - coords[3 * a + 1]!,
    dz1 = coords[3 * b + 2]! - coords[3 * a + 2]!
  const dx2 = coords[3 * c]! - coords[3 * b]!,
    dy2 = coords[3 * c + 1]! - coords[3 * b + 1]!,
    dz2 = coords[3 * c + 2]! - coords[3 * b + 2]!
  const l1 = Math.hypot(dx1, dy1, dz1),
    l2 = Math.hypot(dx2, dy2, dz2)
  if (l1 <= lenEps || l2 <= lenEps) return false
  const cos = (dx1 * dx2 + dy1 * dy2 + dz1 * dz2) / (l1 * l2)
  return (signed ? cos : Math.abs(cos)) > 0.999999
}

function perpAlign(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  mx: number,
  my: number,
  mz: number,
  tx: number,
  ty: number,
  tz: number,
  lenEps: number,
): number | null {
  let dx0 = ax - mx,
    dy0 = ay - my,
    dz0 = az - mz
  const d0 = dx0 * tx + dy0 * ty + dz0 * tz
  dx0 -= d0 * tx
  dy0 -= d0 * ty
  dz0 -= d0 * tz
  let dx1 = bx - mx,
    dy1 = by - my,
    dz1 = bz - mz
  const d1 = dx1 * tx + dy1 * ty + dz1 * tz
  dx1 -= d1 * tx
  dy1 -= d1 * ty
  dz1 -= d1 * tz
  const l0 = Math.hypot(dx0, dy0, dz0),
    l1 = Math.hypot(dx1, dy1, dz1)
  return l0 > lenEps && l1 > lenEps ? (dx0 * dx1 + dy0 * dy1 + dz0 * dz1) / (l0 * l1) : null
}

function appendNotchProbes(
  verts: number[],
  edges: BoundaryEdge[],
  coords: number[],
  minBc: number,
  lenEps: number,
  out: LoopProbe[],
) {
  // Compress collinear boundary chains so only corner turns remain before detecting 3-edge bays.
  const n = verts.length
  const corners: { v: number; edge: BoundaryEdge }[] = []
  for (let i = 0; i < n; i++) {
    if (
      !isCollinear3(coords, verts[(i - 1 + n) % n]!, verts[i]!, verts[(i + 1) % n]!, lenEps, true)
    ) {
      corners.push({ v: verts[i]!, edge: edges[i]! })
    }
  }
  const m = corners.length
  if (m < 4) return
  const dist = (u: number, v: number) =>
    Math.hypot(
      coords[3 * v]! - coords[3 * u]!,
      coords[3 * v + 1]! - coords[3 * u + 1]!,
      coords[3 * v + 2]! - coords[3 * u + 2]!,
    )
  for (let i = 0; i < m; i++) {
    const cA = corners[i]!.v,
      cB = corners[(i + 1) % m]!.v,
      cC = corners[(i + 2) % m]!.v,
      cD = corners[(i + 3) % m]!.v
    const eBC = corners[(i + 1) % m]!.edge
    const ab = dist(cA, cB),
      bc = dist(cB, cC),
      cd = dist(cC, cD),
      ad = dist(cA, cD)
    if (ad >= 0.85 * (ab + bc + cd) || bc < minBc) continue
    const px = 0.25 * (coords[3 * cA]! + coords[3 * cB]! + coords[3 * cC]! + coords[3 * cD]!)
    const py =
      0.25 * (coords[3 * cA + 1]! + coords[3 * cB + 1]! + coords[3 * cC + 1]! + coords[3 * cD + 1]!)
    const pz =
      0.25 * (coords[3 * cA + 2]! + coords[3 * cB + 2]! + coords[3 * cC + 2]! + coords[3 * cD + 2]!)
    const opp = eBC.opp
    const dot = perpAlign(
      coords[3 * opp]!,
      coords[3 * opp + 1]!,
      coords[3 * opp + 2]!,
      px,
      py,
      pz,
      0.5 * (coords[3 * cB]! + coords[3 * cC]!),
      0.5 * (coords[3 * cB + 1]! + coords[3 * cC + 1]!),
      0.5 * (coords[3 * cB + 2]! + coords[3 * cC + 2]!),
      (coords[3 * cC]! - coords[3 * cB]!) / bc,
      (coords[3 * cC + 1]! - coords[3 * cB + 1]!) / bc,
      (coords[3 * cC + 2]! - coords[3 * cB + 2]!) / bc,
      lenEps,
    )
    if (dot !== null && dot < -0.25) {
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

export function classifyBoundaryLoops(
  bEdges: readonly BoundaryEdge[],
  bAdj: ReadonlyMap<number, readonly BoundaryEdge[]>,
  coords: number[],
  diag: number,
  lenEps: number,
  hasMatrix: boolean,
  realDiag = diag,
): { holeProbes: LoopProbe[]; notchProbes: LoopProbe[] } {
  const holeProbes: LoopProbe[] = []
  const notchProbes: LoopProbe[] = []
  const scaleToReal = diag > 0 ? realDiag / diag : 1
  const minDiam = hasMatrix ? 0.002 / scaleToReal : lenEps
  const minArea = hasMatrix ? 1e-6 / (scaleToReal * scaleToReal) : 0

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

    const m = verts.length
    const r0 = verts[0]!
    const rx0 = coords[3 * r0]!,
      ry0 = coords[3 * r0 + 1]!,
      rz0 = coords[3 * r0 + 2]!
    let nx = 0,
      ny = 0,
      nz = 0
    for (let i = 0; i < m; i++) {
      const v0 = verts[i]!,
        v1 = verts[(i + 1) % m]!
      const ax = coords[3 * v0]! - rx0,
        ay = coords[3 * v0 + 1]! - ry0,
        az = coords[3 * v0 + 2]! - rz0
      const bx = coords[3 * v1]! - rx0,
        by = coords[3 * v1 + 1]! - ry0,
        bz = coords[3 * v1 + 2]! - rz0
      nx += ay * bz - az * by
      ny += az * bx - ax * bz
      nz += ax * by - ay * bx
    }
    const nLen = Math.hypot(nx, ny, nz)
    if (!(nLen > 0)) continue
    const unx = nx / nLen,
      uny = ny / nLen,
      unz = nz / nLen
    let turnNum = 0,
      perim = 0
    for (let i = 0; i < m; i++) {
      const v0 = verts[i]!,
        v1 = verts[(i + 1) % m]!,
        opp = loopEdges[i]!.opp
      const x0 = coords[3 * v0]!,
        y0 = coords[3 * v0 + 1]!,
        z0 = coords[3 * v0 + 2]!
      const ex = coords[3 * v1]! - x0,
        ey = coords[3 * v1 + 1]! - y0,
        ez = coords[3 * v1 + 2]! - z0,
        elen = Math.hypot(ex, ey, ez)
      if (elen <= lenEps) continue
      const tx = ex / elen,
        ty = ey / elen,
        tz = ez / elen
      const ix = uny * tz - unz * ty,
        iy = unz * tx - unx * tz,
        iz = unx * ty - uny * tx
      const iLen = Math.hypot(ix, iy, iz)
      let wx = coords[3 * opp]! - x0,
        wy = coords[3 * opp + 1]! - y0,
        wz = coords[3 * opp + 2]! - z0
      const wd = wx * tx + wy * ty + wz * tz
      wx -= wd * tx
      wy -= wd * ty
      wz -= wd * tz
      const wLen = Math.hypot(wx, wy, wz)
      if (iLen > lenEps && wLen > lenEps) {
        turnNum += ((wx * ix + wy * iy + wz * iz) / (wLen * iLen)) * elen
        perim += elen
      }
    }
    const area = 0.5 * nLen
    const turn = perim > 0 ? turnNum / perim : 0
    if (turn < -0.25) {
      const cornerVerts: number[] = []
      for (let i = 0; i < m; i++) {
        if (
          !isCollinear3(
            coords,
            verts[(i - 1 + m) % m]!,
            verts[i]!,
            verts[(i + 1) % m]!,
            lenEps,
            true,
          )
        ) {
          cornerVerts.push(verts[i]!)
        }
      }
      const keptVerts = cornerVerts.length >= 3 ? cornerVerts : verts
      const loopPts: Vec3Tuple[] = keptVerts.map((v) => [
        coords[3 * v]!,
        coords[3 * v + 1]!,
        coords[3 * v + 2]!,
      ])
      const sampled = sampleLoopInterior2D(loopPts, [unx, uny, unz])
      if (area > minArea && sampled.diam >= minDiam) {
        holeProbes.push({
          cx: sampled.cx,
          cy: sampled.cy,
          cz: sampled.cz,
          nx: unx,
          ny: uny,
          nz: unz,
          area,
          diam: sampled.diam,
          isNotch: false,
          samples: sampled.samples,
          loopPts,
        })
      }
    } else if (turn >= -0.25 && verts.length >= 4) {
      appendNotchProbes(verts, loopEdges, coords, minDiam, lenEps, notchProbes)
    }
  }

  return { holeProbes, notchProbes }
}

function fanSplitTriangleEdges(
  a: number,
  b: number,
  c: number,
  edgeSplits: ReadonlyMap<string, readonly number[]>,
  out: number[],
) {
  let work: [number, number, number][] = [[a, b, c]]
  for (const [ea, eb] of [
    [a, b],
    [b, c],
    [c, a],
  ] as const) {
    const key = ea < eb ? `${ea}:${eb}` : `${eb}:${ea}`
    const sorted = edgeSplits.get(key)
    if (!sorted?.length) continue
    const chain = ea < eb ? sorted : [...sorted].reverse()
    for (let ti = 0; ti < work.length; ti++) {
      const [p0, p1, p2] = work[ti]!
      const opp =
        p0 === ea && p1 === eb ? p2 : p1 === ea && p2 === eb ? p0 : p2 === ea && p0 === eb ? p1 : -1
      if (opp < 0) continue
      const nextWork: [number, number, number][] = []
      for (let k = 0; k < ti; k++) nextWork.push(work[k]!)
      let prev = ea
      for (const s of chain) {
        if (s !== prev && s !== opp) nextWork.push([prev, s, opp])
        prev = s
      }
      if (prev !== eb && prev !== opp) nextWork.push([prev, eb, opp])
      for (let k = ti + 1; k < work.length; k++) nextWork.push(work[k]!)
      work = nextWork
      break
    }
  }
  for (const [p0, p1, p2] of work) {
    if (p0 !== p1 && p1 !== p2 && p2 !== p0) out.push(p0, p1, p2)
  }
}

export function boundaryWeldTol(diag: number, invQ: number): number {
  return Math.max(2.5e-6 * diag, 2.5 / invQ)
}

/** Merge open-boundary vertices in traversal-order-invariant lexicographic order with strict cluster diameter bounds. */
export function weldBoundaryVertices(
  dedupTris: readonly number[],
  coords: readonly number[],
  bVerts: readonly number[],
  diag: number,
  invQ: number,
  vertTols?: readonly number[],
): number[] | null {
  if (bVerts.length < 2) return null
  const defaultTol = boundaryWeldTol(diag, invQ)
  const tolOf = (v: number) => (vertTols ? (vertTols[v] ?? defaultTol) : defaultTol)
  const sorted = [...bVerts].sort(
    (u, v) =>
      coords[3 * u]! - coords[3 * v]! ||
      coords[3 * u + 1]! - coords[3 * v + 1]! ||
      coords[3 * u + 2]! - coords[3 * v + 2]! ||
      u - v,
  )
  const sweepTol = vertTols ? sorted.reduce((acc, v) => Math.max(acc, tolOf(v)), 0) : defaultTol
  const bSet = new Set(bVerts)
  const triAdj = new Map<number, Set<number>>()
  const addTriAdj = (u: number, v: number) => {
    let su = triAdj.get(u)
    if (!su) {
      su = new Set()
      triAdj.set(u, su)
    }
    su.add(v)
  }
  for (let i = 0; i + 2 < dedupTris.length; i += 3) {
    const a = dedupTris[i]!,
      b = dedupTris[i + 1]!,
      c = dedupTris[i + 2]!
    for (const [e0, e1] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      if (bSet.has(e0) && bSet.has(e1)) {
        addTriAdj(e0, e1)
        addTriAdj(e1, e0)
      }
    }
  }

  const rank = new Map<number, number>()
  const parent = new Map<number, number>()
  const cBox = new Map<number, [number, number, number, number, number, number]>()
  const cTol = new Map<number, number>()
  const members = new Map<number, number[]>()
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i]!
    const vx = coords[3 * v]!,
      vy = coords[3 * v + 1]!,
      vz = coords[3 * v + 2]!
    rank.set(v, i)
    parent.set(v, v)
    cBox.set(v, [vx, vx, vy, vy, vz, vz])
    cTol.set(v, tolOf(v))
    members.set(v, [v])
  }
  const find = (x: number): number => {
    let cur = x
    while (parent.get(cur) !== cur) {
      const p = parent.get(cur)!
      parent.set(cur, parent.get(p)!)
      cur = p
    }
    return cur
  }

  let merged = false
  for (let i = 0; i < sorted.length; i++) {
    const u = sorted[i]!
    const ux = coords[3 * u]!,
      uy = coords[3 * u + 1]!,
      uz = coords[3 * u + 2]!
    for (let j = i + 1; j < sorted.length; j++) {
      const v = sorted[j]!
      const vx = coords[3 * v]!
      if (vx - ux > sweepTol) break
      const pairTol = Math.min(tolOf(u), tolOf(v))
      if (vx - ux > pairTol) continue
      const vy = coords[3 * v + 1]!
      if (Math.abs(vy - uy) > pairTol) continue
      const vz = coords[3 * v + 2]!
      if (Math.abs(vz - uz) > pairTol) continue
      const ru = find(u)
      const rv = find(v)
      if (ru === rv) continue
      const bu = cBox.get(ru)!,
        bv = cBox.get(rv)!
      const mergeTol = Math.min(cTol.get(ru)!, cTol.get(rv)!)
      const minX = Math.min(bu[0], bv[0]),
        maxX = Math.max(bu[1], bv[1])
      const minY = Math.min(bu[2], bv[2]),
        maxY = Math.max(bu[3], bv[3])
      const minZ = Math.min(bu[4], bv[4]),
        maxZ = Math.max(bu[5], bv[5])
      const dx = maxX - minX,
        dy = maxY - minY,
        dz = maxZ - minZ
      if (dx * dx + dy * dy + dz * dz > mergeTol * mergeTol) continue
      const mu = members.get(ru)!,
        mv = members.get(rv)!
      let edgeConflict = false
      for (const a of mu) {
        const adj = triAdj.get(a)
        if (!adj) continue
        for (const b of mv) {
          if (adj.has(b)) {
            edgeConflict = true
            break
          }
        }
        if (edgeConflict) break
      }
      if (edgeConflict) continue
      const [keep, drop] = rank.get(ru)! < rank.get(rv)! ? [ru, rv] : [rv, ru]
      parent.set(drop, keep)
      cBox.set(keep, [minX, maxX, minY, maxY, minZ, maxZ])
      cTol.set(keep, mergeTol)
      members.get(keep)!.push(...members.get(drop)!)
      members.delete(drop)
      merged = true
    }
  }
  if (!merged) return null

  const remap = new Map<number, number>()
  for (const v of sorted) {
    const root = find(v)
    if (root !== v) remap.set(v, root)
  }
  const out: number[] = []
  for (let i = 0; i + 2 < dedupTris.length; i += 3) {
    const a = remap.get(dedupTris[i]!) ?? dedupTris[i]!
    const b = remap.get(dedupTris[i + 1]!) ?? dedupTris[i + 1]!
    const c = remap.get(dedupTris[i + 2]!) ?? dedupTris[i + 2]!
    if (a !== b && b !== c && c !== a) out.push(a, b, c)
  }
  return out
}

/** Split collinear boundary T-junctions conformally so subdivided holes and borders weld into a 2-manifold. */
export function splitBoundaryTJunctions(
  dedupTris: readonly number[],
  coords: readonly number[],
  bEdges: readonly BoundaryEdge[],
  bVerts: readonly number[],
  diag: number,
  invQ: number,
  vertTols?: readonly number[],
): number[] | null {
  if (!bEdges.length || bVerts.length < 3) return null
  const defaultTol = boundaryWeldTol(diag, invQ)
  const tolOf = (v: number) => (vertTols ? (vertTols[v] ?? defaultTol) : defaultTol)
  const maxWTol = vertTols ? bVerts.reduce((acc, v) => Math.max(acc, tolOf(v)), 0) : defaultTol
  const sortedVerts = [...bVerts].sort((u, v) => coords[3 * u]! - coords[3 * v]!)

  const lowerBoundX = (xVal: number) => {
    let lo = 0
    let hi = sortedVerts.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (coords[3 * sortedVerts[mid]!]! < xVal) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  const edgeSplits = new Map<string, number[]>()
  for (const e of bEdges) {
    const lo = Math.min(e.u, e.v)
    const hi = Math.max(e.u, e.v)
    const ax = coords[3 * lo]!,
      ay = coords[3 * lo + 1]!,
      az = coords[3 * lo + 2]!
    const bx = coords[3 * hi]!,
      by = coords[3 * hi + 1]!,
      bz = coords[3 * hi + 2]!
    const ex = bx - ax,
      ey = by - ay,
      ez = bz - az
    const len2 = ex * ex + ey * ey + ez * ez
    const len = Math.sqrt(len2)
    const edgeTol = Math.max(tolOf(lo), tolOf(hi))
    if (len <= 2 * edgeTol) continue
    const searchTol = Math.max(edgeTol, maxWTol)
    const minX = Math.min(ax, bx) - searchTol
    const maxX = Math.max(ax, bx) + searchTol
    const minY = Math.min(ay, by) - searchTol
    const maxY = Math.max(ay, by) + searchTol
    const minZ = Math.min(az, bz) - searchTol
    const maxZ = Math.max(az, bz) + searchTol

    const hits: { w: number; t: number }[] = []
    for (let idx = lowerBoundX(minX); idx < sortedVerts.length; idx++) {
      const w = sortedVerts[idx]!
      const wx = coords[3 * w]!
      if (wx > maxX) break
      if (w === lo || w === hi) continue
      const wy = coords[3 * w + 1]!
      if (wy < minY || wy > maxY) continue
      const wz = coords[3 * w + 2]!
      if (wz < minZ || wz > maxZ) continue
      const tol = Math.max(edgeTol, tolOf(w))
      const t = ((wx - ax) * ex + (wy - ay) * ey + (wz - az) * ez) / len2
      if (t * len <= tol || (1 - t) * len <= tol) continue
      const px = ax + t * ex - wx
      const py = ay + t * ey - wy
      const pz = az + t * ez - wz
      if (px * px + py * py + pz * pz <= tol * tol) hits.push({ w, t })
    }
    if (hits.length) {
      hits.sort((p, q) => p.t - q.t)
      const uniq: number[] = []
      for (const h of hits) {
        if (!uniq.length || uniq[uniq.length - 1] !== h.w) uniq.push(h.w)
      }
      edgeSplits.set(`${lo}:${hi}`, uniq)
    }
  }
  if (!edgeSplits.size) return null

  const out: number[] = []
  for (let i = 0; i + 2 < dedupTris.length; i += 3) {
    fanSplitTriangleEdges(dedupTris[i]!, dedupTris[i + 1]!, dedupTris[i + 2]!, edgeSplits, out)
  }
  return out
}
