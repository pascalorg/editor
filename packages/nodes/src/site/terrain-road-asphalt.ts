import { MathUtils } from 'three'
import type { TerrainRoadLayout } from './terrain-road-layout'
import {
  extensionFade,
  type JunctionArm,
  type JunctionNode,
  lineIntersect,
  ROAD_CLEARANCE_M,
  type RoadStation,
} from './terrain-road-network'

export type RoadCornerJob = {
  J: JunctionNode
  a: JunctionArm
  b: JunctionArm
  fil: Array<{ x: number; z: number; yRoad: number }>
}

/** The crowned asphalt ribbons and the aprons of their junctions, and the corners a kerb turns at. */
export function paveTerrainRoads({
  live,
  junctions,
  stationAt,
  sampleHeightM,
  normalFn,
  roadSegs,
  hitsBuilding,
}: TerrainRoadLayout) {
  const rPos: number[] = []
  const rNrm: number[] = []
  const rUv: number[] = []
  const rMeta: number[] = []
  const rFade: number[] = []
  const rCross: number[] = []
  const rIdx: number[] = []
  let rVertBase = 0

  const pushRoadVert = (
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    lenM: number,
    hw: number,
    isInter: number,
    isUrb: number,
    cz0: number,
    cz1: number,
    cz2: number,
    cz3: number,
    fade = 0,
  ) => {
    rFade.push(fade)
    rPos.push(x, y, z)
    rNrm.push(nx, ny, nz)
    rUv.push(u, v)
    rMeta.push(lenM, hw, isInter, isUrb)
    rCross.push(cz0, cz1, cz2, cz3)
    return rVertBase++
  }

  const pushTriUp = (a: number, b: number, c: number) => {
    const ax = rPos[a * 3]!
    const az = rPos[a * 3 + 2]!
    const cross =
      (rPos[b * 3 + 2]! - az) * (rPos[c * 3]! - ax) - (rPos[b * 3]! - ax) * (rPos[c * 3 + 2]! - az)
    if (cross >= 0) rIdx.push(a, b, c)
    else rIdx.push(a, c, b)
  }

  const uCols = [0.0, 0.0, 0.25, 0.5, 0.75, 1.0, 1.0]
  for (let ri = 0; ri < live.length; ri++) {
    const r = live[ri]!
    const hw = r.hw
    const isUrban = r.urban ? 1.0 : 0.0
    const s0 = r.trim[0]
    const s1 = r.len - r.trim[1]
    const ribbonLen = Math.max(0.05, s1 - s0)
    const stations: RoadStation[] = [stationAt(r, s0)]
    for (let i = 0; i < r.pts.length; i++) {
      const aS = r.arc[i] ?? 0
      if (aS > s0 + 0.45 && aS < s1 - 0.45) {
        const d = r.dirs[i]!
        stations.push({
          cx: r.pts[i]![0],
          cz: r.pts[i]![1],
          nx: d.nx,
          nz: d.nz,
          s: aS,
          seg: Math.min(i, r.pts.length - 2),
          yBase: 0,
          cols: [],
        })
      }
    }
    stations.push(stationAt(r, s1))
    r.stations = stations

    const startJ = Boolean(r.node[0] && r.node[0].arms.length >= 3)
    const endJ = Boolean(r.node[1] && r.node[1].arms.length >= 3)
    const zebra0 = startJ && r.urban && ribbonLen > 11.0 ? 1.0 : 0.0
    const zebra1 = endJ && r.urban && ribbonLen > 11.0 ? 1.0 : 0.0
    const clear0 = startJ ? 4.0 : 0.0
    const clear1 = endJ ? 4.0 : 0.0
    const crownLift = r.urban
      ? [-0.42, 0.025, 0.075, 0.105, 0.075, 0.025, -0.42]
      : [-0.36, 0.02, 0.055, 0.078, 0.055, 0.02, -0.36]

    const firstVert = rVertBase
    for (let i = 0; i < stations.length; i++) {
      const st = stations[i]!
      const { cx, cz, nx, nz } = st
      const lx = cx - nx * hw
      const lz = cz - nz * hw
      const rx = cx + nx * hw
      const rz = cz + nz * hw
      const yBase =
        Math.max(
          sampleHeightM(cx, cz),
          sampleHeightM(lx, lz),
          sampleHeightM(rx, rz),
          sampleHeightM(0.5 * (cx + lx), 0.5 * (cz + lz)),
          sampleHeightM(0.5 * (cx + rx), 0.5 * (cz + rz)),
        ) + ROAD_CLEARANCE_M
      st.yBase = yBase
      st.cols = []
      const wn = normalFn(cx, cz)
      const fade = extensionFade(r, st.s)
      for (let c = 0; c < 7; c++) {
        const u = uCols[c]!
        const off = (u - 0.5) * 2.0 * hw
        const wx = cx + nx * off
        const wz = cz + nz * off
        const wY = sampleHeightM(wx, wz)
        const y =
          c === 0 || c === 6
            ? wY + crownLift[c]!
            : MathUtils.lerp(yBase, wY + ROAD_CLEARANCE_M, Math.min(1, fade * 10)) + crownLift[c]!
        pushRoadVert(
          wx,
          y,
          wz,
          wn.x,
          wn.y,
          wn.z,
          u,
          st.s - s0,
          ribbonLen,
          hw,
          0.0,
          isUrban,
          zebra0,
          zebra1,
          clear0,
          clear1,
          fade,
        )
        if (c >= 1 && c <= 5) st.cols.push([wx, y, wz])
      }
    }
    const cols = 7
    for (let i = 0; i < stations.length - 1; i++) {
      const aRow = firstVert + i * cols
      const bRow = aRow + cols
      for (let c = 0; c < cols - 1; c++) {
        rIdx.push(aRow + c, aRow + c + 1, bRow + c + 1, aRow + c, bRow + c + 1, bRow + c)
      }
    }
    for (const end of [0, 1] as const) {
      if (r.node[end] && r.node[end]!.arms.length >= 2) continue
      if (r.extension[end]) continue
      const st = end === 0 ? stations[0]! : stations[stations.length - 1]!
      const row = firstVert + (end === 0 ? 0 : (stations.length - 1) * cols)
      const wn = normalFn(st.cx, st.cz)
      // Close genuine cul-de-sacs with an unpainted half-disc and a buried rim.
      const sign = end ? 1 : -1
      let previous = row + 1,
        skirt = row
      for (let k = 1; k <= 12; k++) {
        const angle = (k * Math.PI) / 12
        const across = -hw * Math.cos(angle)
        const along = sign * hw * Math.sin(angle)
        const x = st.cx + st.nx * across + st.nz * along
        const z = st.cz + st.nz * across - st.nx * along
        const ground = sampleHeightM(x, z)
        const vertex = (y: number) =>
          pushRoadVert(x, y, z, wn.x, wn.y, wn.z, 0.5, 0, hw, hw, 1, isUrban, 0, 0, 0, 0)
        const top =
          k === 12 ? row + 5 : vertex(Math.max(st.yBase, ground + ROAD_CLEARANCE_M) + crownLift[1]!)
        const bottom = k === 12 ? row + 6 : vertex(ground - 0.42)
        pushTriUp(row + 3, previous, top)
        rIdx.push(
          previous,
          skirt,
          bottom,
          previous,
          bottom,
          top,
          previous,
          bottom,
          skirt,
          previous,
          top,
          bottom,
        )
        previous = top
        skirt = bottom
      }
    }
  }

  const cornerJobs: RoadCornerJob[] = []

  for (const J of junctions) {
    const n = J.arms.length
    for (const arm of J.arms) {
      const r = live[arm.ri]!
      const st = arm.end === 0 ? r.stations[0]! : r.stations[r.stations.length - 1]!
      arm.st = st
      arm.road = r
      const first = st.cols[0]!
      const vx = first[0] - st.cx
      const vz = first[2] - st.cz
      const firstIsCcw = arm.dx * vz - arm.dz * vx > 0
      arm.cols = firstIsCcw ? [...st.cols].reverse() : st.cols
      arm.ccwOut = firstIsCcw ? [-st.nx, -st.nz] : [st.nx, st.nz]
      arm.cwOut = [-arm.ccwOut[0], -arm.ccwOut[1]]
    }
    const isUrban = J.arms.some((a) => a.road?.urban) ? 1.0 : 0.0
    const boundary: Array<{ x: number; y: number; z: number; fillet: boolean }> = []
    for (let k = 0; k < n; k++) {
      const a = J.arms[k]!
      const b = J.arms[(k + 1) % n]!
      for (const c of a.cols) boundary.push({ x: c[0], y: c[1], z: c[2], fillet: false })
      const L = a.cols[4]!
      const Rr = b.cols[0]!
      const hit = lineIntersect(
        J.x - a.dz * a.hw,
        J.z + a.dx * a.hw,
        a.dx,
        a.dz,
        J.x + b.dz * b.hw,
        J.z - b.dx * b.hw,
        b.dx,
        b.dz,
      )
      let px = 0.5 * (L[0] + Rr[0])
      let pz = 0.5 * (L[2] + Rr[2])
      if (hit && hit.t < a.T + 0.5 && hit.s < b.T + 0.5 && hit.t > -a.hw * 3 && hit.s > -b.hw * 3) {
        px = J.x - a.dz * a.hw + a.dx * hit.t
        pz = J.z + a.dx * a.hw + a.dz * hit.t
      }
      const fil: Array<{ x: number; z: number; yRoad: number }> = []
      for (let q = 0; q <= 6; q++) {
        const t = q / 6
        const w0 = (1 - t) * (1 - t)
        const w1 = 2 * t * (1 - t)
        const w2 = t * t
        fil.push({
          x: w0 * L[0] + w1 * px + w2 * Rr[0],
          z: w0 * L[2] + w1 * pz + w2 * Rr[2],
          yRoad: L[1] + (Rr[1] - L[1]) * t,
        })
      }
      for (let q = 1; q < 6; q++) {
        const f = fil[q]!
        boundary.push({
          x: f.x,
          y: Math.max(f.yRoad, sampleHeightM(f.x, f.z) + ROAD_CLEARANCE_M),
          z: f.z,
          fillet: true,
        })
      }
      cornerJobs.push({ J, a, b, fil })
    }

    let yJ = 0
    for (const a of J.arms) yJ += a.cols[2]![1]
    yJ = Math.max(yJ / n, sampleHeightM(J.x, J.z) + 0.22)
    const wnJ = normalFn(J.x, J.z)
    const centre = pushRoadVert(
      J.x,
      yJ,
      J.z,
      wnJ.x,
      wnJ.y,
      wnJ.z,
      0.5,
      0,
      J.rad * 2,
      J.rad,
      1.0,
      isUrban,
      0,
      0,
      0,
      0,
    )
    const rings = Math.max(1, Math.min(7, Math.ceil(J.rad / 2.4)))
    const m = boundary.length
    let prevRing: number[] | null = null
    for (let ring = 1; ring <= rings; ring++) {
      const f = ring / rings
      const cur: number[] = []
      for (let q = 0; q < m; q++) {
        const bp = boundary[q]!
        const x = J.x + (bp.x - J.x) * f
        const z = J.z + (bp.z - J.z) * f
        const y =
          ring === rings
            ? bp.y
            : Math.max(yJ + (bp.y - yJ) * f, sampleHeightM(x, z) + ROAD_CLEARANCE_M)
        cur.push(
          pushRoadVert(
            x,
            y,
            z,
            wnJ.x,
            wnJ.y,
            wnJ.z,
            0.5,
            0,
            J.rad * 2,
            J.rad,
            1.0,
            isUrban,
            0,
            0,
            0,
            0,
          ),
        )
      }
      for (let q = 0; q < m; q++) {
        const q2 = (q + 1) % m
        if (!prevRing) {
          pushTriUp(centre, cur[q]!, cur[q2]!)
        } else {
          pushTriUp(prevRing[q]!, cur[q]!, cur[q2]!)
          pushTriUp(prevRing[q]!, cur[q2]!, prevRing[q2]!)
        }
      }
      prevRing = cur
    }
    if (prevRing) {
      for (let q = 0; q < m; q++) {
        const q2 = (q + 1) % m
        if (!boundary[q]!.fillet && !boundary[q2]!.fillet) continue
        const b0 = boundary[q]!
        const b1 = boundary[q2]!
        const v0 = pushRoadVert(
          b0.x,
          b0.y - 0.52,
          b0.z,
          wnJ.x,
          wnJ.y,
          wnJ.z,
          0.5,
          0,
          J.rad * 2,
          J.rad,
          1.0,
          isUrban,
          0,
          0,
          0,
          0,
        )
        const v1 = pushRoadVert(
          b1.x,
          b1.y - 0.52,
          b1.z,
          wnJ.x,
          wnJ.y,
          wnJ.z,
          0.5,
          0,
          J.rad * 2,
          J.rad,
          1.0,
          isUrban,
          0,
          0,
          0,
          0,
        )
        rIdx.push(
          prevRing[q]!,
          prevRing[q2]!,
          v1,
          prevRing[q]!,
          v1,
          v0,
          prevRing[q]!,
          v1,
          prevRing[q2]!,
          prevRing[q]!,
          v0,
          v1,
        )
      }
    }
  }

  return {
    positions: rPos,
    normals: rNrm,
    uvs: rUv,
    meta: rMeta,
    fades: rFade,
    crossings: rCross,
    indices: rIdx,
    cornerJobs,
  }
}
