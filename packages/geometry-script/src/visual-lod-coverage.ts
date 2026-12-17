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
const _instance = new THREE.Matrix4()
const _world = new THREE.Matrix4()

function drawnTriangleCount(mesh: THREE.Mesh): number {
  const { start, end } = drawRangeWindow(mesh.geometry)
  const instanced = mesh as THREE.InstancedMesh
  return Math.floor((end - start) / 3) * (instanced.isInstancedMesh ? instanced.count : 1)
}

// Side faces of pickets can have plenty of area even as the railing stays mostly open.
// For thin screens, project the triangles and proxy onto their broad face as well.
function thinAxis(size: THREE.Vector3) {
  if (4 * size.x < Math.min(size.y, size.z)) return 'x'
  if (4 * size.y < Math.min(size.x, size.z)) return 'y'
  if (4 * size.z < Math.min(size.x, size.y)) return 'z'
}

type PlaneAxis = 'x' | 'y' | 'z'

const PLANE_AXES: Record<PlaneAxis, [PlaneAxis, PlaneAxis]> = {
  x: ['y', 'z'],
  y: ['x', 'z'],
  z: ['x', 'y'],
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

function thinOccupancyCovered(axis: PlaneAxis, meshes: THREE.Mesh[], boxes: THREE.Box3[]): boolean {
  const [uAxis, vAxis] = PLANE_AXES[axis]
  let minU = Infinity
  let minV = Infinity
  let maxU = -Infinity
  let maxV = -Infinity
  const boxRects: [number, number, number, number][] = []
  for (const box of boxes) {
    const bu0 = box.min[uAxis]
    const bv0 = box.min[vAxis]
    const bu1 = box.max[uAxis]
    const bv1 = box.max[vAxis]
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
  const cols = Math.min(48, Math.max(8, Math.round(48 * (spanU / maxSpan))))
  const rows = Math.min(48, Math.max(8, Math.round(48 * (spanV / maxSpan))))
  const cellU = spanU / cols
  const cellV = spanV / rows
  const boxEpsU = cellU * 1e-4
  const boxEpsV = cellV * 1e-4

  const inProxy = new Uint8Array(cols * rows)
  let proxyCells = 0
  for (let r = 0; r < rows; r++) {
    const v = minV + (r + 0.5) * cellV
    for (let c = 0; c < cols; c++) {
      const u = minU + (c + 0.5) * cellU
      if (
        boxRects.some(
          ([u0, v0, u1, v1]) =>
            u >= u0 - boxEpsU && u <= u1 + boxEpsU && v >= v0 - boxEpsV && v <= v1 + boxEpsV,
        )
      ) {
        inProxy[r * cols + c] = 1
        proxyCells++
      }
    }
  }
  if (proxyCells === 0) return true

  const covered = new Uint8Array(cols * rows)
  let coveredInProxy = 0
  const minRequired = Math.ceil(proxyCells * 0.7)

  forEachDrawnTriangle(meshes, (a, b, c) => {
    const u0 = a[uAxis]
    const v0 = a[vAxis]
    const u1 = b[uAxis]
    const v1 = b[vAxis]
    const u2 = c[uAxis]
    const v2 = c[vAxis]
    const cross2d = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)
    if (Math.abs(cross2d) <= 1e-10) return false
    const cMin = Math.max(0, Math.floor((Math.min(u0, u1, u2) - minU) / cellU))
    const cMax = Math.min(cols - 1, Math.floor((Math.max(u0, u1, u2) - minU) / cellU))
    const rMin = Math.max(0, Math.floor((Math.min(v0, v1, v2) - minV) / cellV))
    const rMax = Math.min(rows - 1, Math.floor((Math.max(v0, v1, v2) - minV) / cellV))
    const tol = Math.abs(cross2d) * 1e-6
    for (let r = rMin; r <= rMax; r++) {
      const pv = minV + (r + 0.5) * cellV
      for (let col = cMin; col <= cMax; col++) {
        const idx = r * cols + col
        if (covered[idx] || !inProxy[idx]) continue
        const pu = minU + (col + 0.5) * cellU
        if (triangleIntersectsCell(u0, v0, u1, v1, u2, v2, pu, pv, tol)) {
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

function hasCoverage(meshes: THREE.Mesh[], size: THREE.Vector3, boxes: THREE.Box3[]) {
  const axis = thinAxis(size)
  let proxyArea = 0
  for (const box of boxes) {
    const { x, y, z } = box.getSize(_a)
    proxyArea += 2 * (x * y + y * z + z * x)
  }
  const minArea = (proxyArea / 2.5) * (1 - 1e-4)
  let area = 0
  forEachDrawnTriangle(meshes, (a, b, c) => {
    area += 0.5 * b.sub(a).cross(c.sub(a)).length()
    return area >= minArea
  })
  if (area < minArea) return false
  return axis ? thinOccupancyCovered(axis, meshes, boxes) : true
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
  if (!hasCoverage(meshes, size, boxes)) return 'sparse'
}
