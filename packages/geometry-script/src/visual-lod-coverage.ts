import * as THREE from 'three'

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

const _a = new THREE.Vector3()
const _b = new THREE.Vector3()
const _c = new THREE.Vector3()
const _ab = new THREE.Vector3()
const _ac = new THREE.Vector3()
const _cross = new THREE.Vector3()
const _instance = new THREE.Matrix4()
const _world = new THREE.Matrix4()

const PHI = 0.6180339887498949
const THIN_MIN_COV = 0.74
const THIN_MAX_GAP = 0.001
const SOLID_MIN_COV = 0.22
const SOLID_MAX_ENC = 0.002

function drawnTriangleCount(mesh: THREE.Mesh): number {
  const { start, end } = drawRangeWindow(mesh.geometry)
  const instanced = mesh as THREE.InstancedMesh
  return Math.floor((end - start) / 3) * (instanced.isInstancedMesh ? instanced.count : 1)
}

function triangleOverlapsBox(
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  box: THREE.Box3,
  eps = 1e-4,
): boolean {
  return (
    Math.max(a.x, b.x, c.x) >= box.min.x - eps &&
    Math.min(a.x, b.x, c.x) <= box.max.x + eps &&
    Math.max(a.y, b.y, c.y) >= box.min.y - eps &&
    Math.min(a.y, b.y, c.y) <= box.max.y + eps &&
    Math.max(a.z, b.z, c.z) >= box.min.z - eps &&
    Math.min(a.z, b.z, c.z) <= box.max.z + eps
  )
}

function forEachDrawnTriangle(
  meshes: readonly THREE.Mesh[],
  visit: (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3) => boolean | undefined,
) {
  for (const mesh of meshes) {
    const geometry = mesh.geometry
    const position = geometry.getAttribute('position')
    if (!position) continue
    const index = geometry.index
    const { start, end } = drawRangeWindow(geometry)
    const instanced = mesh as THREE.InstancedMesh
    const instances = instanced.isInstancedMesh ? instanced.count : 1
    for (let k = 0; k < instances; k++) {
      if (instanced.isInstancedMesh) {
        instanced.getMatrixAt(k, _instance)
        _world.multiplyMatrices(mesh.matrixWorld, _instance)
      } else _world.copy(mesh.matrixWorld)
      for (let i = start; i + 2 < end; i += 3) {
        const i0 = index ? index.getX(i) : i
        const i1 = index ? index.getX(i + 1) : i + 1
        const i2 = index ? index.getX(i + 2) : i + 2
        _a.fromBufferAttribute(position, i0).applyMatrix4(_world)
        _b.fromBufferAttribute(position, i1).applyMatrix4(_world)
        _c.fromBufferAttribute(position, i2).applyMatrix4(_world)
        if (visit(_a, _b, _c)) return
      }
    }
  }
}

type EigenAxis = { val: number; axis: THREE.Vector3 }

function symmetricEigenAxes(
  xx: number,
  xy: number,
  xz: number,
  yy: number,
  yz: number,
  zz: number,
): EigenAxis[] {
  const a = [
    [xx, xy, xz],
    [xy, yy, yz],
    [xz, yz, zz],
  ]
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  for (let sweep = 0; sweep < 15; sweep++) {
    let p = 0
    let q = 1
    let maxOff = Math.abs(a[0]![1]!)
    if (Math.abs(a[0]![2]!) > maxOff) {
      p = 0
      q = 2
      maxOff = Math.abs(a[0]![2]!)
    }
    if (Math.abs(a[1]![2]!) > maxOff) {
      p = 1
      q = 2
      maxOff = Math.abs(a[1]![2]!)
    }
    const diagScale = Math.max(1, Math.abs(a[0]![0]!) + Math.abs(a[1]![1]!) + Math.abs(a[2]![2]!))
    if (maxOff <= 1e-12 * diagScale) break
    const app = a[p]![p]!
    const aqq = a[q]![q]!
    const apq = a[p]![q]!
    const tau = (aqq - app) / (2 * apq)
    const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau))
    const c = 1 / Math.sqrt(1 + t * t)
    const s = t * c
    a[p]![p] = app - t * apq
    a[q]![q] = aqq + t * apq
    a[p]![q] = 0
    a[q]![p] = 0
    const r = 3 - p - q
    const arp = a[r]![p]!
    const arq = a[r]![q]!
    a[r]![p] = a[p]![r] = c * arp - s * arq
    a[r]![q] = a[q]![r] = s * arp + c * arq
    for (let row = 0; row < 3; row++) {
      const vp = v[row]![p]!
      const vq = v[row]![q]!
      v[row]![p] = c * vp - s * vq
      v[row]![q] = s * vp + c * vq
    }
  }
  return [0, 1, 2]
    .map((k) => ({
      val: Math.max(0, a[k]![k]!),
      axis: new THREE.Vector3(v[0]![k]!, v[1]![k]!, v[2]![k]!).normalize(),
    }))
    .sort((u, w) => u.val - w.val)
}

// Area-weighted RMS principal axes detect thin shapes and per-wing orientation under any rotation.
function principalAxes(meshes: readonly THREE.Mesh[]): EigenAxis[] | undefined {
  let totalArea = 0
  let mx = 0
  let my = 0
  let mz = 0
  forEachDrawnTriangle(meshes, (a, b, c) => {
    const area = 0.5 * _cross.crossVectors(_ab.subVectors(b, a), _ac.subVectors(c, a)).length()
    if (area <= 1e-12) return
    totalArea += area
    mx += (area / 3) * (a.x + b.x + c.x)
    my += (area / 3) * (a.y + b.y + c.y)
    mz += (area / 3) * (a.z + b.z + c.z)
  })
  if (totalArea <= 1e-12) return undefined
  mx /= totalArea
  my /= totalArea
  mz /= totalArea

  let xx = 0
  let xy = 0
  let xz = 0
  let yy = 0
  let yz = 0
  let zz = 0
  forEachDrawnTriangle(meshes, (a, b, c) => {
    const area = 0.5 * _cross.crossVectors(_ab.subVectors(b, a), _ac.subVectors(c, a)).length()
    if (area <= 1e-12) return
    const px = a.x - mx
    const py = a.y - my
    const pz = a.z - mz
    const qx = b.x - mx
    const qy = b.y - my
    const qz = b.z - mz
    const rx = c.x - mx
    const ry = c.y - my
    const rz = c.z - mz
    const cx = (px + qx + rx) / 3
    const cy = (py + qy + ry) / 3
    const cz = (pz + qz + rz) / 3
    const w = area / (12 * totalArea)
    xx += w * (px * px + qx * qx + rx * rx + 9 * cx * cx)
    xy += w * (px * py + qx * qy + rx * ry + 9 * cx * cy)
    xz += w * (px * pz + qx * qz + rx * rz + 9 * cx * cz)
    yy += w * (py * py + qy * qy + ry * ry + 9 * cy * cy)
    yz += w * (py * pz + qy * qz + ry * rz + 9 * cy * cz)
    zz += w * (pz * pz + qz * qz + rz * rz + 9 * cz * cz)
  })

  return symmetricEigenAxes(xx, xy, xz, yy, yz, zz)
}

const isThinAxes = (ranked: readonly EigenAxis[]): boolean => 16 * ranked[0]!.val < ranked[1]!.val

function triSpanAtLine(
  a0: number,
  b0: number,
  a1: number,
  b1: number,
  a2: number,
  b2: number,
  lineB: number,
  epsB: number,
): [number, number] {
  let lo = Infinity
  let hi = -Infinity
  const edge = (xa: number, ya: number, xb: number, yb: number) => {
    if (Math.abs(ya - yb) <= epsB) {
      if (Math.abs(ya - lineB) <= epsB) {
        if (xa < lo) lo = xa
        if (xa > hi) hi = xa
        if (xb < lo) lo = xb
        if (xb > hi) hi = xb
      }
    } else if ((ya - lineB) * (yb - lineB) <= 0) {
      const x = xa + ((lineB - ya) / (yb - ya)) * (xb - xa)
      if (x < lo) lo = x
      if (x > hi) hi = x
    }
  }
  edge(a0, b0, a1, b1)
  edge(a1, b1, a2, b2)
  edge(a2, b2, a0, b0)
  return [lo, hi]
}

function hasMaterialBothSides(tris: readonly number[], aVal: number, bVal: number, epsA: number) {
  let below = false
  let above = false
  for (let t = 0; t < tris.length; t += 6) {
    const a0 = tris[t]!
    const b0 = tris[t + 1]!
    const a1 = tris[t + 2]!
    const b1 = tris[t + 3]!
    const a2 = tris[t + 4]!
    const b2 = tris[t + 5]!
    if (aVal < Math.min(a0, a1, a2) - epsA || aVal > Math.max(a0, a1, a2) + epsA) continue
    const [lo, hi] = triSpanAtLine(b0, a0, b1, a1, b2, a2, aVal, epsA)
    if (hi < lo) continue
    if (lo < bVal) below = true
    if (hi > bVal) above = true
    if (below && above) return true
  }
  return false
}

function scanlineIntervals(
  tris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  scanCount: number,
) {
  const spanA = maxA - minA
  const spanB = maxB - minB
  const lines = new Float64Array(scanCount)
  const buckets: number[][] = Array.from({ length: scanCount }, () => [])
  // Golden-ratio stratified offsets eliminate aliasing against periodic slits of any pitch.
  for (let k = 0; k < scanCount; k++) {
    lines[k] = minB + ((k + 0.15 + 0.7 * ((k * PHI) % 1)) / scanCount) * spanB
  }
  const epsB = 1e-9 * spanB
  const invBand = scanCount / spanB
  for (let t = 0; t < tris.length; t += 6) {
    const a0 = tris[t]!
    const b0 = tris[t + 1]!
    const a1 = tris[t + 2]!
    const b1 = tris[t + 3]!
    const a2 = tris[t + 4]!
    const b2 = tris[t + 5]!
    const tMinB = Math.min(b0, b1, b2)
    const tMaxB = Math.max(b0, b1, b2)
    const kMin = Math.max(0, Math.floor((tMinB - minB - epsB) * invBand))
    const kMax = Math.min(scanCount - 1, Math.floor((tMaxB - minB + epsB) * invBand))
    for (let k = kMin; k <= kMax; k++) {
      const y = lines[k]!
      if (y < tMinB - epsB || y > tMaxB + epsB) continue
      const [rawLo, rawHi] = triSpanAtLine(a0, b0, a1, b1, a2, b2, y, epsB)
      const lo = Math.max(minA, rawLo)
      const hi = Math.min(maxA, rawHi)
      if (hi > lo + 1e-7 * spanA) buckets[k]!.push(lo, hi)
    }
  }
  const mergeEps = 1e-4 * spanA
  const merged: [number, number][][] = []
  for (let k = 0; k < scanCount; k++) {
    const raw = buckets[k]!
    if (!raw.length) {
      merged.push([])
      continue
    }
    const pairs: [number, number][] = []
    for (let i = 0; i < raw.length; i += 2) pairs.push([raw[i]!, raw[i + 1]!])
    pairs.sort((p, q) => p[0] - q[0])
    const out: [number, number][] = [pairs[0]!]
    for (let i = 1; i < pairs.length; i++) {
      const last = out[out.length - 1]!
      const cur = pairs[i]!
      if (cur[0] <= last[1] + mergeEps) {
        if (cur[1] > last[1]) last[1] = cur[1]
      } else {
        out.push(cur)
      }
    }
    merged.push(out)
  }
  return { lines, merged }
}

function aggregateScanlines(
  scan: { lines: Float64Array; merged: [number, number][][] },
  tris: readonly number[],
  span: number,
  minGap: number,
  checkEnclosed: boolean,
) {
  const epsA = 1e-9 * span
  let cov = 0
  let gap = 0
  let enc = 0
  for (let k = 0; k < scan.merged.length; k++) {
    const ivs = scan.merged[k]!
    const lineCoord = scan.lines[k]!
    for (const [lo, hi] of ivs) cov += (hi - lo) / span
    for (let j = 0; j + 1 < ivs.length; j++) {
      const gLo = ivs[j]![1]
      const gHi = ivs[j + 1]![0]
      const w = gHi - gLo
      if (w >= minGap) {
        gap += w / span
        if (checkEnclosed && hasMaterialBothSides(tris, 0.5 * (gLo + gHi), lineCoord, epsA)) {
          enc += w / span
        }
      }
    }
  }
  return { cov, gap, enc }
}

function faceStats(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  boundsMeshes: readonly THREE.Mesh[],
  coverMeshes: readonly THREE.Mesh[],
  clipBox?: THREE.Box3,
  checkEnclosed = false,
  scanCount = 96,
): { cov: number; gapFrac: number; encFrac: number } {
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  let minN = Infinity
  let maxN = -Infinity

  forEachDrawnTriangle(boundsMeshes, (a, b, c) => {
    if (clipBox && !triangleOverlapsBox(a, b, c, clipBox)) return false
    for (const p of [a, b, c]) {
      const u = p.dot(uAxis)
      const v = p.dot(vAxis)
      const n = p.dot(nAxis)
      if (u < minU) minU = u
      if (u > maxU) maxU = u
      if (v < minV) minV = v
      if (v > maxV) maxV = v
      if (n < minN) minN = n
      if (n > maxN) maxN = n
    }
    return false
  })

  const spanU = maxU - minU
  const spanV = maxV - minV
  const spanN = maxN - minN
  if (spanU <= 1e-6 || spanV <= 1e-6) return { cov: 1, gapFrac: 0, encFrac: 0 }

  // When checking a thin cluster against all meshes, include backing solids near its normal slab.
  const padN = coverMeshes === boundsMeshes ? Infinity : Math.max(0.04, spanN)
  const clipCoverToBox = Boolean(clipBox && coverMeshes === boundsMeshes)
  const trisUV: number[] = []
  const trisVU: number[] = []
  forEachDrawnTriangle(coverMeshes, (a, b, c) => {
    if (clipCoverToBox && clipBox && !triangleOverlapsBox(a, b, c, clipBox)) return false
    if (padN < Infinity) {
      const n0 = a.dot(nAxis)
      const n1 = b.dot(nAxis)
      const n2 = c.dot(nAxis)
      if (Math.max(n0, n1, n2) < minN - padN || Math.min(n0, n1, n2) > maxN + padN) return false
    }
    const u0 = a.dot(uAxis)
    const v0 = a.dot(vAxis)
    const u1 = b.dot(uAxis)
    const v1 = b.dot(vAxis)
    const u2 = c.dot(uAxis)
    const v2 = c.dot(vAxis)
    if (
      Math.max(u0, u1, u2) < minU ||
      Math.min(u0, u1, u2) > maxU ||
      Math.max(v0, v1, v2) < minV ||
      Math.min(v0, v1, v2) > maxV
    ) {
      return false
    }
    if (Math.abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) <= 1e-10) return false
    trisUV.push(u0, v0, u1, v1, u2, v2)
    trisVU.push(v0, u0, v1, u1, v2, u2)
    return false
  })

  const horiz = scanlineIntervals(trisUV, minU, maxU, minV, maxV, scanCount)
  const vert = scanlineIntervals(trisVU, minV, maxV, minU, maxU, scanCount)
  const minGap = Math.max(0.004, 0.002 * Math.max(spanU, spanV))
  const hStats = aggregateScanlines(horiz, trisUV, spanU, minGap, checkEnclosed)
  const vStats = aggregateScanlines(vert, trisVU, spanV, minGap, checkEnclosed)

  return {
    cov: Math.min(hStats.cov, vStats.cov) / scanCount,
    gapFrac: Math.max(hStats.gap, vStats.gap) / scanCount,
    encFrac: Math.max(hStats.enc, vStats.enc) / scanCount,
  }
}

function thinCovered(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  boundsMeshes: readonly THREE.Mesh[],
  coverMeshes: readonly THREE.Mesh[],
  clipBox?: THREE.Box3,
): boolean {
  const stats = faceStats(uAxis, vAxis, nAxis, boundsMeshes, coverMeshes, clipBox, false, 96)
  return stats.cov >= THIN_MIN_COV && stats.gapFrac < THIN_MAX_GAP
}

function solidClusterCovered(
  cMeshes: readonly THREE.Mesh[],
  allMeshes: readonly THREE.Mesh[],
  clipBox?: THREE.Box3,
): boolean {
  const cAxes = principalAxes(cMeshes)
  if (!cAxes) return true
  if (isThinAxes(cAxes)) {
    return thinCovered(cAxes[2]!.axis, cAxes[1]!.axis, cAxes[0]!.axis, cMeshes, allMeshes, clipBox)
  }
  const s0 = faceStats(
    cAxes[2]!.axis,
    cAxes[1]!.axis,
    cAxes[0]!.axis,
    cMeshes,
    cMeshes,
    clipBox,
    true,
    64,
  )
  const s1 = faceStats(
    cAxes[2]!.axis,
    cAxes[0]!.axis,
    cAxes[1]!.axis,
    cMeshes,
    cMeshes,
    clipBox,
    true,
    64,
  )
  const s2 = faceStats(
    cAxes[1]!.axis,
    cAxes[0]!.axis,
    cAxes[2]!.axis,
    cMeshes,
    cMeshes,
    clipBox,
    true,
    64,
  )
  return (
    Math.min(s0.cov, s1.cov, s2.cov) >= SOLID_MIN_COV &&
    Math.max(s0.encFrac, s1.encFrac, s2.encFrac) < SOLID_MAX_ENC
  )
}

function thinBoxesCovered(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  meshes: readonly THREE.Mesh[],
  boxes: THREE.Box3[],
  clusterMeshes?: readonly (readonly THREE.Mesh[])[],
): boolean {
  return boxes.every((box, i) => {
    const cm = clusterMeshes?.[i] ?? meshes
    const clipBox = clusterMeshes?.[i] ? undefined : box
    const cAxes = clusterMeshes?.[i] ? principalAxes(cm) : undefined
    const [bu, bv, bn] =
      cAxes && isThinAxes(cAxes)
        ? [cAxes[2]!.axis, cAxes[1]!.axis, cAxes[0]!.axis]
        : [uAxis, vAxis, nAxis]
    return thinCovered(bu, bv, bn, cm, meshes, clipBox)
  })
}

function hasCoverage(
  meshes: readonly THREE.Mesh[],
  boxes: THREE.Box3[],
  clusterMeshes?: readonly (readonly THREE.Mesh[])[],
) {
  let proxyArea = 0
  for (const box of boxes) {
    const { x, y, z } = box.getSize(_a)
    proxyArea += 2 * (x * y + y * z + z * x)
  }
  const minArea = (proxyArea / 2.5) * (1 - 1e-4)
  let area = 0
  forEachDrawnTriangle(meshes, (a, b, c) => {
    area += 0.5 * _cross.crossVectors(_ab.subVectors(b, a), _ac.subVectors(c, a)).length()
    return area >= minArea
  })
  if (area < minArea) return false
  const gAxes = principalAxes(meshes)
  if (gAxes && isThinAxes(gAxes)) {
    return thinBoxesCovered(
      gAxes[2]!.axis,
      gAxes[1]!.axis,
      gAxes[0]!.axis,
      meshes,
      boxes,
      clusterMeshes,
    )
  }
  for (let i = 0; i < boxes.length; i++) {
    const cMeshes = clusterMeshes?.[i] ?? meshes
    if (!cMeshes.length) continue
    const clipBox = clusterMeshes?.[i] ? undefined : boxes[i]
    if (cMeshes.length === 2) {
      if (!cMeshes.every((m) => solidClusterCovered([m], meshes, clipBox))) return false
    } else if (!solidClusterCovered(cMeshes, meshes, clipBox)) {
      return false
    }
  }
  return true
}

export function proxyReuseReason(
  meshes: readonly THREE.Mesh[],
  size: THREE.Vector3,
  boxes: THREE.Box3[],
  clusterMeshes?: readonly (readonly THREE.Mesh[])[],
) {
  const hasTransparent = meshes.some((mesh) => {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    return mats.some((m) =>
      Boolean(
        m &&
          (m.transparent ||
            m.opacity < 1 ||
            m.alphaTest > 0 ||
            (m as THREE.MeshPhysicalMaterial).transmission > 0),
      ),
    )
  })
  if (hasTransparent) return 'transparent'
  // Only large structures get the low-triangle shortcut. Small furniture is often a solid box.
  if (
    Math.max(size.x, size.y, size.z) >= 4 &&
    meshes.reduce((n, mesh) => n + drawnTriangleCount(mesh), 0) <= 600
  )
    return 'sparse'
  if (!hasCoverage(meshes, boxes, clusterMeshes)) return 'sparse'
}
