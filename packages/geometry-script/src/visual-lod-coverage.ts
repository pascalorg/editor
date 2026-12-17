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
const _corner = new THREE.Vector3()
const _instance = new THREE.Matrix4()
const _world = new THREE.Matrix4()

function drawnTriangleCount(mesh: THREE.Mesh): number {
  const { start, end } = drawRangeWindow(mesh.geometry)
  const instanced = mesh as THREE.InstancedMesh
  return Math.floor((end - start) / 3) * (instanced.isInstancedMesh ? instanced.count : 1)
}

function triangleIntersectsCell(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  px: number,
  py: number,
  tol: number,
) {
  const e0 = (bx - ax) * (py - ay) - (by - ay) * (px - ax)
  const e1 = (cx - bx) * (py - by) - (cy - by) * (px - bx)
  const e2 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx)
  return (e0 >= -tol && e1 >= -tol && e2 >= -tol) || (e0 <= tol && e1 <= tol && e2 <= tol)
}

function forEachDrawnTriangle(
  meshes: THREE.Mesh[],
  visit: (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3) => boolean | void,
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

function symmetricEigenAxes(
  xx: number,
  xy: number,
  xz: number,
  yy: number,
  yz: number,
  zz: number,
): [THREE.Vector3, THREE.Vector3, THREE.Vector3] {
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
  return [
    new THREE.Vector3(v[0]![0]!, v[1]![0]!, v[2]![0]!).normalize(),
    new THREE.Vector3(v[0]![1]!, v[1]![1]!, v[2]![1]!).normalize(),
    new THREE.Vector3(v[0]![2]!, v[1]![2]!, v[2]![2]!).normalize(),
  ]
}

// Principal axes of drawn triangles keep rotated thin openwork aligned to its broad face.
function thinFaceAxes(meshes: THREE.Mesh[]): [THREE.Vector3, THREE.Vector3] | undefined {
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
    const w = area / 12
    xx += w * (px * px + qx * qx + rx * rx + 9 * cx * cx)
    xy += w * (px * py + qx * qy + rx * ry + 9 * cx * cy)
    xz += w * (px * pz + qx * qz + rx * rz + 9 * cx * cz)
    yy += w * (py * py + qy * qy + ry * ry + 9 * cy * cy)
    yz += w * (py * pz + qy * qz + ry * rz + 9 * cy * cz)
    zz += w * (pz * pz + qz * qz + rz * rz + 9 * cz * cz)
  })

  const axes = symmetricEigenAxes(xx, xy, xz, yy, yz, zz)
  let min0 = Infinity
  let min1 = Infinity
  let min2 = Infinity
  let max0 = -Infinity
  let max1 = -Infinity
  let max2 = -Infinity
  const [ax0, ax1, ax2] = axes
  forEachDrawnTriangle(meshes, (a, b, c) => {
    for (const pt of [a, b, c]) {
      const p0 = pt.dot(ax0)
      const p1 = pt.dot(ax1)
      const p2 = pt.dot(ax2)
      if (p0 < min0) min0 = p0
      if (p0 > max0) max0 = p0
      if (p1 < min1) min1 = p1
      if (p1 > max1) max1 = p1
      if (p2 < min2) min2 = p2
      if (p2 > max2) max2 = p2
    }
  })
  const ranked = [
    { axis: ax0, span: max0 - min0 },
    { axis: ax1, span: max1 - min1 },
    { axis: ax2, span: max2 - min2 },
  ].sort((u, v) => u.span - v.span)
  if (4 * ranked[0]!.span < ranked[1]!.span) return [ranked[2]!.axis, ranked[1]!.axis]
}

const R2_JX = 0.7548776662466927
const R2_JY = 0.5698402909980532

function thinOccupancyCovered(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  meshes: THREE.Mesh[],
  boxes: THREE.Box3[],
): boolean {
  let minU = Infinity
  let minV = Infinity
  let maxU = -Infinity
  let maxV = -Infinity
  const boxRects: [number, number, number, number][] = []
  for (const box of boxes) {
    let bu0 = Infinity
    let bv0 = Infinity
    let bu1 = -Infinity
    let bv1 = -Infinity
    for (let corner = 0; corner < 8; corner++) {
      _corner.set(
        corner & 1 ? box.max.x : box.min.x,
        corner & 2 ? box.max.y : box.min.y,
        corner & 4 ? box.max.z : box.min.z,
      )
      const u = _corner.dot(uAxis)
      const v = _corner.dot(vAxis)
      if (u < bu0) bu0 = u
      if (u > bu1) bu1 = u
      if (v < bv0) bv0 = v
      if (v > bv1) bv1 = v
    }
    minU = Math.min(minU, bu0)
    minV = Math.min(minV, bv0)
    maxU = Math.max(maxU, bu1)
    maxV = Math.max(maxV, bv1)
    boxRects.push([bu0, bv0, bu1, bv1])
  }
  const spanU = maxU - minU
  const spanV = maxV - minV
  if (spanU <= 1e-6 || spanV <= 1e-6) return true
  const maxSpan = Math.max(spanU, spanV)
  const cols = Math.min(64, Math.max(16, Math.round(64 * (spanU / maxSpan))))
  const rows = Math.min(64, Math.max(16, Math.round(64 * (spanV / maxSpan))))
  const cellU = spanU / cols
  const cellV = spanV / rows
  const boxEpsU = cellU * 1e-4
  const boxEpsV = cellV * 1e-4

  const totalCells = cols * rows
  const sampleU = new Float64Array(totalCells)
  const sampleV = new Float64Array(totalCells)
  const inProxy = new Uint8Array(totalCells)
  let proxyCells = 0
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c
      const k = idx + 1
      const jx = (0.5 + k * R2_JX) % 1
      const jy = (0.5 + k * R2_JY) % 1
      const u = minU + (c + jx) * cellU
      const v = minV + (r + jy) * cellV
      sampleU[idx] = u
      sampleV[idx] = v
      if (
        boxRects.some(
          ([u0, v0, u1, v1]) =>
            u >= u0 - boxEpsU && u <= u1 + boxEpsU && v >= v0 - boxEpsV && v <= v1 + boxEpsV,
        )
      ) {
        inProxy[idx] = 1
        proxyCells++
      }
    }
  }
  if (proxyCells === 0) return true

  const covered = new Uint8Array(totalCells)
  let coveredInProxy = 0
  const minRequired = Math.ceil(proxyCells * 0.7)

  forEachDrawnTriangle(meshes, (a, b, c) => {
    const u0 = a.dot(uAxis)
    const v0 = a.dot(vAxis)
    const u1 = b.dot(uAxis)
    const v1 = b.dot(vAxis)
    const u2 = c.dot(uAxis)
    const v2 = c.dot(vAxis)
    const cross2d = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)
    if (Math.abs(cross2d) <= 1e-10) return false
    const cMin = Math.max(0, Math.floor((Math.min(u0, u1, u2) - minU) / cellU))
    const cMax = Math.min(cols - 1, Math.floor((Math.max(u0, u1, u2) - minU) / cellU))
    const rMin = Math.max(0, Math.floor((Math.min(v0, v1, v2) - minV) / cellV))
    const rMax = Math.min(rows - 1, Math.floor((Math.max(v0, v1, v2) - minV) / cellV))
    const tol = Math.abs(cross2d) * 1e-6
    for (let r = rMin; r <= rMax; r++) {
      for (let col = cMin; col <= cMax; col++) {
        const idx = r * cols + col
        if (covered[idx] || !inProxy[idx]) continue
        if (triangleIntersectsCell(u0, v0, u1, v1, u2, v2, sampleU[idx]!, sampleV[idx]!, tol)) {
          covered[idx] = 1
          coveredInProxy++
          if (coveredInProxy >= minRequired) return true
        }
      }
    }
    return false
  })
  return coveredInProxy >= minRequired
}

function hasCoverage(meshes: THREE.Mesh[], boxes: THREE.Box3[]) {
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
  const faceAxes = thinFaceAxes(meshes)
  return faceAxes ? thinOccupancyCovered(faceAxes[0], faceAxes[1], meshes, boxes) : true
}

export function proxyReuseReason(meshes: THREE.Mesh[], size: THREE.Vector3, boxes: THREE.Box3[]) {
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
  if (!hasCoverage(meshes, boxes)) return 'sparse'
}
