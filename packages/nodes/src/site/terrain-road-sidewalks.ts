import { MathUtils } from 'three'
import type { RoadCorridor } from './road-corridor'
import type { RoadCornerJob } from './terrain-road-asphalt'
import { SW_SKIRT, SW_W, type TerrainRoadLayout } from './terrain-road-layout'
import {
  extensionFade,
  type JunctionArm,
  lineIntersect,
  pointInPolygon,
  pointSegDist,
  ROAD_CLEARANCE_M,
  type RoadStation,
  type TerrainRoadsOptions,
} from './terrain-road-network'

function asphaltGap(
  roadSegs: ReadonlyArray<RoadCorridor>,
  px: number,
  pz: number,
  selfIdx = -1,
  selfSeg = -1,
  pad = 0,
): number {
  let best = Number.POSITIVE_INFINITY
  for (let ri = 0; ri < roadSegs.length; ri++) {
    const rs = roadSegs[ri]!
    if (px < rs.minX - pad || px > rs.maxX + pad || pz < rs.minZ - pad || pz > rs.maxZ + pad)
      continue
    const segs = rs.segs
    for (let k = 0; k < segs.length; k++) {
      if (ri === selfIdx && Math.abs(k - selfSeg) <= 3) continue
      const s = segs[k]!
      const d = pointSegDist(px, pz, s[0], s[1], s[2], s[3]) - rs.hw
      if (d < best) best = d
    }
  }
  return best
}

/** The raised sidewalks along the roads and round their corners, off buildings, water and the lot. */
export function kerbTerrainRoads(
  { live, roadSegs, stationAt, hitsBuilding, sampleHeightM }: TerrainRoadLayout,
  cornerJobs: readonly RoadCornerJob[],
  options: TerrainRoadsOptions,
) {
  const lotPolygon = options.lotPolygon ?? null
  const waterLevelM = options.waterLevelM
  const swPos: number[] = []
  const swUv: number[] = []
  const swIdx: number[] = []
  let swVertBase = 0

  const widthAt = (
    cx: number,
    cz: number,
    ox: number,
    oz: number,
    hw: number,
    ri: number,
    seg: number,
  ) => {
    const fits = (w: number) =>
      asphaltGap(roadSegs, cx + ox * (hw + w), cz + oz * (hw + w), ri, seg) >= w - 0.01
    if (fits(SW_W)) return SW_W
    let lo = 0.0
    let hi = SW_W
    for (let it = 0; it < 7; it++) {
      const mid = 0.5 * (lo + hi)
      if (fits(mid)) lo = mid
      else hi = mid
    }
    return Math.max(0, lo - 0.02)
  }

  const emitStrip = (
    ring: Array<{ qx: number; qz: number; ox: number; oz: number; yRoad: number; s: number }>,
  ) => {
    if (ring.length < 2) return
    const firstV = swVertBase
    const cols = 5
    for (const p of ring) {
      let dx = p.ox - p.qx
      let dz = p.oz - p.qz
      const w = Math.hypot(dx, dz)
      if (w > 1e-4) {
        dx /= w
        dz /= w
      }
      const lip = Math.min(0.18, w * 0.4)
      const gIn = sampleHeightM(p.qx, p.qz)
      const gOut = sampleHeightM(p.ox, p.oz)
      const curbLipY = Math.max(p.yRoad, gIn + ROAD_CLEARANCE_M) + 0.165
      const outerTopY = Math.max(curbLipY - 0.01, gOut + 0.14)
      const pts: Array<[number, number, number, number]> = [
        [p.qx - dx * 0.04, Math.min(p.yRoad, gIn) - 0.22, p.qz - dz * 0.04, 0.0],
        [p.qx - dx * 0.04, p.yRoad + 0.015, p.qz - dz * 0.04, 0.08],
        [p.qx + dx * lip, curbLipY, p.qz + dz * lip, 0.24],
        [p.ox, outerTopY, p.oz, 0.94],
        [p.ox + dx * SW_SKIRT, gOut - 0.4, p.oz + dz * SW_SKIRT, 1.0],
      ]
      for (const q of pts) {
        swPos.push(q[0], q[1], q[2])
        swUv.push(q[3], p.s)
        swVertBase++
      }
    }
    for (let i = 0; i < ring.length - 1; i++) {
      const aR = firstV + i * cols
      const bR = aR + cols
      for (let c = 0; c < cols - 1; c++) {
        swIdx.push(aR + c, aR + c + 1, bR + c + 1, aR + c, bR + c + 1, bR + c)
      }
    }
  }

  const groundBlocked = (px: number, pz: number) => {
    if (
      waterLevelM !== undefined &&
      Number.isFinite(waterLevelM) &&
      sampleHeightM(px, pz) < waterLevelM + 0.15
    ) {
      return true
    }
    if (lotPolygon && lotPolygon.length >= 3 && pointInPolygon(px, pz, lotPolygon)) {
      return true
    }
    return hitsBuilding(px, pz)
  }

  for (let ri = 0; ri < live.length; ri++) {
    const r = live[ri]!
    if (!r.sidewalk) continue
    const stations = r.stations
    const hw = r.hw
    r.endWidth = [
      [0, 0],
      [0, 0],
    ]
    for (const side of [-1, 1] as const) {
      const dense: RoadStation[] = []
      for (let i = 0; i < stations.length; i++) {
        const cur = stations[i]!
        dense.push(cur)
        if (i + 1 < stations.length && !extensionFade(r, cur.s)) {
          const nxt = stations[i + 1]!
          if (nxt.s - cur.s > 0.9) {
            let nx = cur.nx + nxt.nx
            let nz = cur.nz + nxt.nz
            const nl = Math.hypot(nx, nz) || 1
            nx /= nl
            nz /= nl
            dense.push({
              cx: 0.5 * (cur.cx + nxt.cx),
              cz: 0.5 * (cur.cz + nxt.cz),
              nx,
              nz,
              s: 0.5 * (cur.s + nxt.s),
              seg: cur.seg,
              yBase: Math.max(cur.yBase, nxt.yBase),
              cols: [],
              mid: true,
            })
          }
        }
      }
      let run: Array<{ qx: number; qz: number; ox: number; oz: number; yRoad: number; s: number }> =
        []
      let prevOuter: [number, number] | null = null
      let prevSt: RoadStation | null = null
      const flush = () => {
        if (run.length >= 2) emitStrip(run)
        run = []
        prevOuter = null
      }
      for (let i = 0; i < dense.length; i++) {
        const st = dense[i]!
        const ox = st.nx * side
        const oz = st.nz * side
        const taper = 1 - MathUtils.smoothstep(extensionFade(r, st.s), 0.02, 0.38)
        if (!taper) {
          flush()
          continue
        }
        const w = widthAt(st.cx, st.cz, ox, oz, hw, ri, st.seg) * taper
        const qx = st.cx + ox * hw
        const qz = st.cz + oz * hw
        const outX = st.cx + ox * (hw + w)
        const outZ = st.cz + oz * (hw + w)
        if (i === 0) r.endWidth[0][side < 0 ? 0 : 1] = w
        if (i === dense.length - 1) r.endWidth[1][side < 0 ? 0 : 1] = w
        let blocked =
          w < 0.22 ||
          asphaltGap(roadSegs, qx + ox * 0.05, qz + oz * 0.05, ri, st.seg) < 0.0 ||
          asphaltGap(
            roadSegs,
            st.cx + ox * (hw + w * 0.5),
            st.cz + oz * (hw + w * 0.5),
            ri,
            st.seg,
          ) < 0.0 ||
          asphaltGap(roadSegs, outX, outZ, ri, st.seg) < 0.0 ||
          groundBlocked(st.cx + ox * (hw + w * 0.5), st.cz + oz * (hw + w * 0.5)) ||
          groundBlocked(outX, outZ)
        if (!blocked && prevOuter && prevSt) {
          const tx = st.cx - prevSt.cx
          const tz = st.cz - prevSt.cz
          if ((outX - prevOuter[0]) * tx + (outZ - prevOuter[1]) * tz <= 0.01) blocked = true
        }
        if (blocked) {
          flush()
        } else {
          run.push({ qx, qz, ox: outX, oz: outZ, yRoad: st.yBase, s: st.s })
          prevOuter = [outX, outZ]
          prevSt = st
        }
      }
      flush()
    }
  }

  for (const job of cornerJobs) {
    const { a, b, fil } = job
    if (!a.road?.sidewalk && !b.road?.sidewalk) continue
    const sideOf = (arm: JunctionArm, out: [number, number]) =>
      arm.st && out[0] * arm.st.nx + out[1] * arm.st.nz > 0 ? 1 : 0
    const wa = a.road?.sidewalk ? (a.road.endWidth?.[a.end]?.[sideOf(a, a.ccwOut)] ?? 0) : 0
    const wb = b.road?.sidewalk ? (b.road.endWidth?.[b.end]?.[sideOf(b, b.cwOut)] ?? 0) : 0
    const L = fil[0]!
    const Rr = fil[fil.length - 1]!
    const Oa: [number, number] = [L.x + a.ccwOut[0] * wa, L.z + a.ccwOut[1] * wa]
    const Ob: [number, number] = [Rr.x + b.cwOut[0] * wb, Rr.z + b.cwOut[1] * wb]
    let A: [number, number] | null = null
    if (wa > SW_W - 0.05 && wb > SW_W - 0.05) {
      const hit = lineIntersect(Oa[0], Oa[1], -a.dx, -a.dz, Ob[0], Ob[1], -b.dx, -b.dz)
      if (hit && hit.t > -0.3 && hit.s > -0.3 && hit.t < a.T + 6 && hit.s < b.T + 6) {
        A = [Oa[0] - a.dx * hit.t, Oa[1] - a.dz * hit.t]
      }
    }
    const outer: Array<[number, number]> = A ? [Oa, A, Ob] : [Oa, Ob]
    const segLen: number[] = []
    let total = 0
    for (let i = 1; i < outer.length; i++) {
      const l = Math.hypot(outer[i]![0] - outer[i - 1]![0], outer[i]![1] - outer[i - 1]![1])
      segLen.push(l)
      total += l
    }
    const outerAt = (t: number): [number, number] => {
      if (total < 1e-4) return outer[0]!
      let d = t * total
      for (let i = 0; i < segLen.length; i++) {
        const sl = segLen[i]!
        if (d <= sl || i === segLen.length - 1) {
          const f = sl > 1e-6 ? Math.min(1, d / sl) : 0
          return [
            outer[i]![0] + (outer[i + 1]![0] - outer[i]![0]) * f,
            outer[i]![1] + (outer[i + 1]![1] - outer[i]![1]) * f,
          ]
        }
        d -= sl
      }
      return outer[outer.length - 1]!
    }
    const ring: Array<{
      qx: number
      qz: number
      ox: number
      oz: number
      yRoad: number
      s: number
    }> = []
    let bad = false
    for (let q = 0; q < fil.length; q++) {
      const f = fil[q]!
      const o = outerAt(q / (fil.length - 1))
      if (groundBlocked(0.5 * (f.x + o[0]), 0.5 * (f.z + o[1]))) bad = true
      ring.push({ qx: f.x, qz: f.z, ox: o[0], oz: o[1], yRoad: f.yRoad, s: q * 0.7 })
    }
    if (bad) continue
    const LAP = 0.16
    const la = Math.hypot(a.dx, a.dz) || 1
    const lb = Math.hypot(b.dx, b.dz) || 1
    const first = ring[0]!
    const last = ring[ring.length - 1]!
    if (wa > 0.3) {
      const ex = (a.dx / la) * LAP
      const ez = (a.dz / la) * LAP
      ring.unshift({
        qx: first.qx + ex,
        qz: first.qz + ez,
        ox: first.ox + ex,
        oz: first.oz + ez,
        yRoad: first.yRoad,
        s: first.s - LAP,
      })
    }
    if (wb > 0.3) {
      const ex = (b.dx / lb) * LAP
      const ez = (b.dz / lb) * LAP
      ring.push({
        qx: last.qx + ex,
        qz: last.qz + ez,
        ox: last.ox + ex,
        oz: last.oz + ez,
        yRoad: last.yRoad,
        s: last.s + LAP,
      })
    }
    emitStrip(ring)
  }

  return { positions: swPos, uvs: swUv, indices: swIdx }
}
