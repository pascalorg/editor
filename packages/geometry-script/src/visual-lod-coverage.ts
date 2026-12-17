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

function hasCoverage(meshes: THREE.Mesh[], size: THREE.Vector3, boxes: THREE.Box3[]) {
  const axis = thinAxis(size)
  let proxyArea = 0
  let faceArea = 0
  for (const box of boxes) {
    const { x, y, z } = box.getSize(_a)
    proxyArea += 2 * (x * y + y * z + z * x)
    if (axis) faceArea += axis === 'x' ? y * z : axis === 'y' ? x * z : x * y
  }
  // Opposite faces both contribute, so one face's area requires half coverage on a solid.
  const minArea = proxyArea / 2.5
  let projected = 0
  let area = 0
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
        const normal = _b.sub(_a).cross(_c.sub(_a))
        area += 0.5 * normal.length()
        if (axis) projected += 0.5 * Math.abs(normal[axis])
        if (area >= minArea && projected >= faceArea) return true
      }
    }
  }
  return area >= minArea && projected >= faceArea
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
