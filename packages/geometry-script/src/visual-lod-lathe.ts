import type * as THREE from 'three'
import type { Vec3Tuple } from './visual-lod-intersections'
import type { MeshTopology } from './visual-lod-topology'

export type UnbackedLoop = {
  cx: number
  cy: number
  cz: number
  nx: number
  ny: number
  nz: number
  area: number
  diam: number
  h: number
  loopPts?: readonly Vec3Tuple[]
}

function sortedAngles(coords2d: readonly [number, number][]): number[] {
  return coords2d.map(([u, v]) => Math.atan2(v, u)).sort((p, q) => p - q)
}

function isUniformAngularSpacing(angles: readonly number[], expectedCount: number): boolean {
  if (angles.length !== expectedCount || expectedCount < 3) return false
  const step = (2 * Math.PI) / expectedCount
  const minGap = 0.75 * step
  const maxGap = 1.25 * step
  for (let i = 0; i < angles.length; i++) {
    const gap =
      i + 1 < angles.length ? angles[i + 1]! - angles[i]! : angles[0]! + 2 * Math.PI - angles[i]!
    if (gap < minGap || gap > maxGap) return false
  }
  return true
}

function minCircDist(a: number, b: number): number {
  const d = Math.abs(a - b)
  return d > Math.PI ? 2 * Math.PI - d : d
}

function matchesPoleMeridians(
  ringAngles: readonly number[],
  poleAngles: readonly number[],
  tol: number,
  expectedPerPole: number,
): boolean {
  const hits = new Int32Array(poleAngles.length)
  for (let i = 0; i < ringAngles.length; i++) {
    const ra = ringAngles[i]!
    let bestIdx = -1
    let bestDist = Infinity
    for (let pi = 0; pi < poleAngles.length; pi++) {
      const d = minCircDist(ra, poleAngles[pi]!)
      if (d < bestDist) {
        bestDist = d
        bestIdx = pi
      }
    }
    if (bestIdx < 0 || bestDist > tol) return false
    hits[bestIdx]!++
  }
  for (let pi = 0; pi < hits.length; pi++) {
    if (hits[pi] !== expectedPerPole) return false
  }
  return true
}

function axisBasis(nx: number, ny: number, nz: number): [Vec3Tuple, Vec3Tuple] {
  const rx = Math.abs(nx) < 0.9 ? 1 : 0
  const ry = Math.abs(nx) < 0.9 ? 0 : 1
  const rz = 0
  let ux = ny * rz - nz * ry
  let uy = nz * rx - nx * rz
  let uz = nx * ry - ny * rx
  const uInv = 1 / (Math.hypot(ux, uy, uz) || 1)
  ux *= uInv
  uy *= uInv
  uz *= uInv
  return [
    [ux, uy, uz],
    [ny * uz - nz * uy, nz * ux - nx * uz, nx * uy - ny * ux],
  ]
}

/**
 * Only exempt small planar circular lathe-pole apertures on a single rotationally symmetric component.
 */
export function isExemptLathePoles(
  mesh: THREE.Mesh,
  topo: MeshTopology,
  world: THREE.Matrix4,
  useWorld: boolean,
  unbacked: readonly UnbackedLoop[],
  scaledTotalArea: number,
  scaledDiag: number,
  allTris: Float64Array,
  isThinMesh: (mesh: THREE.Mesh) => boolean,
  segmentHitsAnyTri: (
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    tris: Float64Array,
  ) => boolean,
  exemptPolePolys?: Vec3Tuple[][],
): boolean {
  if (isThinMesh(mesh) || unbacked.length === 0 || unbacked.length > 2) return false
  let openCompIdx = -1
  for (let ci = 0; ci < topo.components.length; ci++) {
    if (!topo.components[ci]!.closed) {
      if (openCompIdx >= 0) return false
      openCompIdx = ci
    }
  }
  if (openCompIdx < 0) return false

  const vertCount = topo.coords.length / 3
  if (vertCount > 100_000) return false
  const we = useWorld ? null : world.elements
  const worldCoord = (vi: number): Vec3Tuple => {
    const lx = topo.coords[3 * vi]!
    const ly = topo.coords[3 * vi + 1]!
    const lz = topo.coords[3 * vi + 2]!
    return we
      ? [
          we[0]! * lx + we[4]! * ly + we[8]! * lz + we[12]!,
          we[1]! * lx + we[5]! * ly + we[9]! * lz + we[13]!,
          we[2]! * lx + we[6]! * ly + we[10]! * lz + we[14]!,
        ]
      : [lx, ly, lz]
  }
  const toWorldPts = (pts: readonly Vec3Tuple[]): Vec3Tuple[] =>
    we
      ? pts.map(([lx, ly, lz]) => [
          we[0]! * lx + we[4]! * ly + we[8]! * lz + we[12]!,
          we[1]! * lx + we[5]! * ly + we[9]! * lz + we[13]!,
          we[2]! * lx + we[6]! * ly + we[10]! * lz + we[14]!,
        ])
      : [...pts]

  let inOpen: Uint8Array | null = null
  let openArea = scaledTotalArea
  let openDiag = scaledDiag
  if (topo.components.length > 1) {
    inOpen = new Uint8Array(vertCount)
    openArea = 0
    let oMinX = Infinity,
      oMinY = Infinity,
      oMinZ = Infinity
    let oMaxX = -Infinity,
      oMaxY = -Infinity,
      oMaxZ = -Infinity
    const { dedupTris, triComp } = topo
    for (let t = 0; t < triComp.length; t++) {
      if (triComp[t] !== openCompIdx) continue
      const i0 = dedupTris[3 * t]!,
        i1 = dedupTris[3 * t + 1]!,
        i2 = dedupTris[3 * t + 2]!
      inOpen[i0] = 1
      inOpen[i1] = 1
      inOpen[i2] = 1
      const [ax, ay, az] = worldCoord(i0)
      const [bx, by, bz] = worldCoord(i1)
      const [cx, cy, cz] = worldCoord(i2)
      const ex = bx - ax,
        ey = by - ay,
        ez = bz - az
      const fx = cx - ax,
        fy = cy - ay,
        fz = cz - az
      openArea += 0.5 * Math.hypot(ey * fz - ez * fy, ez * fx - ex * fz, ex * fy - ey * fx)
      for (const [px, py, pz] of [
        [ax, ay, az],
        [bx, by, bz],
        [cx, cy, cz],
      ] as const) {
        if (px < oMinX) oMinX = px
        if (px > oMaxX) oMaxX = px
        if (py < oMinY) oMinY = py
        if (py > oMaxY) oMaxY = py
        if (pz < oMinZ) oMinZ = pz
        if (pz > oMaxZ) oMaxZ = pz
      }
    }
    openDiag = Math.hypot(oMaxX - oMinX, oMaxY - oMinY, oMaxZ - oMinZ)
    if (!(openDiag > 1e-6) || !(openArea > 0)) return false
  }

  if (
    !unbacked.every(
      (u) =>
        u.area < 0.0005 * scaledTotalArea &&
        u.diam < 0.025 * scaledDiag &&
        u.area < 0.0005 * openArea &&
        u.diam < 0.025 * openDiag,
    )
  ) {
    return false
  }

  const loopCentroids: Vec3Tuple[] = []
  const loopCounts: number[] = []
  const worldLoopPts: Vec3Tuple[][] = []
  for (const loop of unbacked) {
    if (!loop.loopPts || loop.loopPts.length < 12) return false
    const pts = toWorldPts(loop.loopPts)
    worldLoopPts.push(pts)
    const [uAx, vAx] = axisBasis(loop.nx, loop.ny, loop.nz)
    const o = pts[0]!
    let minW = Infinity,
      maxW = -Infinity,
      sumU = 0,
      sumV = 0,
      sumX = 0,
      sumY = 0,
      sumZ = 0
    const uvs: [number, number][] = []
    for (const [px, py, pz] of pts) {
      sumX += px
      sumY += py
      sumZ += pz
      const dx = px - o[0],
        dy = py - o[1],
        dz = pz - o[2]
      const u = dx * uAx[0] + dy * uAx[1] + dz * uAx[2]
      const v = dx * vAx[0] + dy * vAx[1] + dz * vAx[2]
      const w = dx * loop.nx + dy * loop.ny + dz * loop.nz
      if (w < minW) minW = w
      if (w > maxW) maxW = w
      sumU += u
      sumV += v
      uvs.push([u, v])
    }
    loopCentroids.push([sumX / pts.length, sumY / pts.length, sumZ / pts.length])
    loopCounts.push(pts.length)
    if (maxW - minW > 1e-4 * loop.diam) return false
    const cu = sumU / pts.length,
      cv = sumV / pts.length
    let minR = Infinity,
      maxR = -Infinity,
      sumR = 0,
      perim = 0
    for (let i = 0; i < uvs.length; i++) {
      const [u0, v0] = uvs[i]!,
        [u1, v1] = uvs[(i + 1) % uvs.length]!
      const r = Math.hypot(u0 - cu, v0 - cv)
      if (r < minR) minR = r
      if (r > maxR) maxR = r
      sumR += r
      perim += Math.hypot(u1 - u0, v1 - v0)
    }
    const meanR = sumR / uvs.length
    if (!(meanR > 0) || maxR - minR > 0.02 * meanR) return false
    if (!(perim > 0) || (4 * Math.PI * loop.area) / (perim * perim) < 0.95) return false
    const loopAngles = sortedAngles(uvs.map(([u, v]) => [u - cu, v - cv]))
    if (!isUniformAngularSpacing(loopAngles, pts.length)) return false
  }

  const a = unbacked[0]!
  let axX = a.nx
  let axY = a.ny
  let axZ = a.nz
  let ox = loopCentroids[0]![0]
  let oy = loopCentroids[0]![1]
  let oz = loopCentroids[0]![2]
  if (unbacked.length === 1) {
    const u = a
    if (
      !segmentHitsAnyTri(
        u.cx + u.h * u.nx,
        u.cy + u.h * u.ny,
        u.cz + u.h * u.nz,
        2 * scaledDiag * u.nx,
        2 * scaledDiag * u.ny,
        2 * scaledDiag * u.nz,
        allTris,
      ) &&
      !segmentHitsAnyTri(
        u.cx - u.h * u.nx,
        u.cy - u.h * u.ny,
        u.cz - u.h * u.nz,
        -2 * scaledDiag * u.nx,
        -2 * scaledDiag * u.ny,
        -2 * scaledDiag * u.nz,
        allTris,
      )
    ) {
      return false
    }
  } else {
    const b = unbacked[1]!
    if (loopCounts[0] !== loopCounts[1]) return false
    const dotN = a.nx * b.nx + a.ny * b.ny + a.nz * b.nz
    if (Math.abs(dotN) <= 0.999) return false
    const sign = dotN >= 0 ? 1 : -1
    const sx = a.nx + sign * b.nx
    const sy = a.ny + sign * b.ny
    const sz = a.nz + sign * b.nz
    const sLen = Math.hypot(sx, sy, sz)
    if (!(sLen > 0)) return false
    axX = sx / sLen
    axY = sy / sLen
    axZ = sz / sLen
    const c0 = loopCentroids[0]!
    const c1 = loopCentroids[1]!
    ox = 0.5 * (c0[0] + c1[0])
    oy = 0.5 * (c0[1] + c1[1])
    oz = 0.5 * (c0[2] + c1[2])
    const dx = c1[0] - c0[0]
    const dy = c1[1] - c0[1]
    const dz = c1[2] - c0[2]
    const dist = Math.hypot(dx, dy, dz)
    const proj = dx * axX + dy * axY + dz * axZ
    const perp = Math.hypot(dx - proj * axX, dy - proj * axY, dz - proj * axZ)
    if (dist <= 0.25 * openDiag || perp > 1e-4 * openDiag) return false
  }

  const [uAx, vAx] = axisBasis(axX, axY, axZ)
  const poleCount = loopCounts[0]!
  const poleStep = (2 * Math.PI) / poleCount
  const meridianTol = 0.15 * poleStep
  const projectLoopAngles = (pts: readonly Vec3Tuple[]) =>
    sortedAngles(
      pts.map(([px, py, pz]) => {
        const dx = px - ox
        const dy = py - oy
        const dz = pz - oz
        return [dx * uAx[0] + dy * uAx[1] + dz * uAx[2], dx * vAx[0] + dy * vAx[1] + dz * vAx[2]]
      }),
    )
  const poleAngles = projectLoopAngles(worldLoopPts[0]!)
  if (
    worldLoopPts.length === 2 &&
    !matchesPoleMeridians(projectLoopAngles(worldLoopPts[1]!), poleAngles, meridianTol, 1)
  ) {
    return false
  }
  const minRingR = 0.015 * openDiag
  const vKeyEps = Math.max(1e-7, 1e-5 * openDiag)
  const seenVerts = new Set<string>()
  let minH = Infinity,
    maxH = -Infinity,
    maxR = 0
  const verts: { h: number; r: number; u: number; v: number }[] = []
  for (let vi = 0; vi < vertCount; vi++) {
    if (inOpen && !inOpen[vi]) continue
    const [wx, wy, wz] = worldCoord(vi)
    const dx = wx - ox,
      dy = wy - oy,
      dz = wz - oz
    const vk = `${Math.round(dx / vKeyEps)},${Math.round(dy / vKeyEps)},${Math.round(dz / vKeyEps)}`
    if (seenVerts.has(vk)) continue
    seenVerts.add(vk)
    const h = dx * axX + dy * axY + dz * axZ
    const u = dx * uAx[0] + dy * uAx[1] + dz * uAx[2]
    const v = dx * vAx[0] + dy * vAx[1] + dz * vAx[2]
    const r = Math.hypot(u, v)
    if (h < minH) minH = h
    if (h > maxH) maxH = h
    if (r > maxR) maxR = r
    if (r > minRingR) verts.push({ h, r, u, v })
  }
  if (maxR < 5 * Math.max(...unbacked.map((l) => 0.5 * l.diam)) || !verts.length) return false

  const capTol = 1e-3 * openDiag
  let nearMinCap = false,
    nearMaxCap = false
  for (const lc of loopCentroids) {
    const hl = (lc[0] - ox) * axX + (lc[1] - oy) * axY + (lc[2] - oz) * axZ
    const atMin = Math.abs(hl - minH) <= capTol
    const atMax = Math.abs(hl - maxH) <= capTol
    if (!atMin && !atMax) return false
    if (atMin) nearMinCap = true
    if (atMax) nearMaxCap = true
  }
  if (unbacked.length === 2 && (!nearMinCap || !nearMaxCap)) return false

  let totalRings = 0
  let exactMatches = 0
  verts.sort((p, q) => p.h - q.h)
  const sliceTol = 1e-3 * openDiag
  let si = 0
  while (si < verts.length) {
    let sj = si + 1
    while (sj < verts.length && verts[sj]!.h - verts[si]!.h <= sliceTol) sj++
    const slice = verts.slice(si, sj).sort((p, q) => p.r - q.r)
    let ri = 0
    while (ri < slice.length) {
      let rj = ri + 1
      while (rj < slice.length && slice[rj]!.r - slice[ri]!.r <= sliceTol) rj++
      const count = rj - ri
      if (count < 12 || (count !== poleCount && count !== 2 * poleCount)) return false
      totalRings++
      if (count === poleCount) exactMatches++
      let sumU = 0,
        sumV = 0,
        sumR = 0
      const ringAngles: number[] = []
      for (let k = ri; k < rj; k++) {
        const pt = slice[k]!
        sumU += pt.u
        sumV += pt.v
        sumR += pt.r
        ringAngles.push(Math.atan2(pt.v, pt.u))
      }
      if (Math.hypot(sumU / count, sumV / count) > 0.03 * (sumR / count)) return false
      ringAngles.sort((p, q) => p - q)
      if (count === poleCount) {
        if (
          !isUniformAngularSpacing(ringAngles, poleCount) ||
          !matchesPoleMeridians(ringAngles, poleAngles, meridianTol, 1)
        ) {
          return false
        }
      } else {
        const halfAligned =
          isUniformAngularSpacing(ringAngles, 2 * poleCount) &&
          poleAngles.every((pa) => ringAngles.some((ra) => minCircDist(ra, pa) <= meridianTol))
        const doubledAtPoles = matchesPoleMeridians(ringAngles, poleAngles, meridianTol, 2)
        if (!halfAligned && !doubledAtPoles) return false
      }
      ri = rj
    }
    si = sj
  }
  if (!(exactMatches > 0 && exactMatches * 2 >= totalRings)) return false
  if (exemptPolePolys) {
    for (const pts of worldLoopPts) exemptPolePolys.push(pts)
  }
  return true
}
