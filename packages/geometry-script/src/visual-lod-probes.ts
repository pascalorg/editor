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
): { holeProbes: LoopProbe[]; notchProbes: LoopProbe[] } {
  const holeProbes: LoopProbe[] = []
  const notchProbes: LoopProbe[] = []
  const minDiam = hasMatrix ? 0.002 : 1e-4 * diag
  const minArea = hasMatrix ? 1e-6 : 1e-9 * diag * diag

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
      if (elen > lenEps) {
        const dot = perpAlign(
          ox,
          oy,
          oz,
          cx,
          cy,
          cz,
          0.5 * (x0 + x1),
          0.5 * (y0 + y1),
          0.5 * (z0 + z1),
          ex / elen,
          ey / elen,
          ez / elen,
          lenEps,
        )
        if (dot !== null) {
          turnNum += dot * elen
          perim += elen
        }
      }
    }
    const nLen = Math.hypot(nx, ny, nz)
    const area = 0.5 * nLen
    const diam = 2 * maxR
    const turn = perim > 0 ? turnNum / perim : 0
    if (turn < -0.25 && area > minArea && diam >= minDiam && nLen > 1e-12 * diag * diag) {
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
      appendNotchProbes(verts, loopEdges, coords, minDiam, lenEps, notchProbes)
    }
  }

  return { holeProbes, notchProbes }
}
