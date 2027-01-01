import * as THREE from 'three'
import type { SlabFace } from './types'

const normal = new THREE.Vector3()

// A complete projected box must fit strictly inside one rendered, downward
// facing triangle. Crossing a joint is a miss, including the edge of a void.
export function collectSlabFaces(
  out: SlabFace[],
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  matrix: THREE.Matrix4,
) {
  const pos = geometry.getAttribute('position')
  const index = geometry.index
  const { start, count } = geometry.drawRange
  const end = Math.min(start + count, index?.count ?? pos.count)
  const vertex = (i: number) =>
    new THREE.Vector3().fromBufferAttribute(pos, index?.getX(i) ?? i).applyMatrix4(matrix)
  if (end - start > 4096 || start < 0 || start % 3) return
  for (let i = start; i + 2 < end && out.length < 64; i += 3) {
    const a = vertex(i),
      b = vertex(i + 1),
      c = vertex(i + 2)
    if (a.y !== b.y || b.y !== c.y) continue
    const triangle = new THREE.Triangle(a, b, c)
    if (triangle.getNormal(normal).y < -0.999 && triangle.getArea() > 1)
      out.push({ triangle, material })
  }
}

const localEye = new THREE.Vector3()
const corner = new THREE.Vector3()
const barycentric = new THREE.Vector3()
const localView = new THREE.Matrix4()
const worldToLocal = new THREE.Matrix4()

/** Moves the eye into the frame of one storey, for the `behindSlab` calls on that storey. */
export function enterSlabFrame(eye: THREE.Vector3, camera: THREE.Camera, world: THREE.Matrix4) {
  localEye.copy(eye).applyMatrix4(worldToLocal.copy(world).invert())
  localView.multiplyMatrices(camera.matrixWorldInverse, world)
}

export function behindSlab(bounds: THREE.Box3, faces: readonly SlabFace[], near: number) {
  const { min, max } = bounds
  outer: for (const { triangle } of faces) {
    const y = triangle.a.y
    if (!(y > localEye.y + 0.1 && y < min.y - 0.05)) continue
    for (let i = 0; i < 8; i++) {
      const t = (y - localEye.y) / ((i & 1 ? max.y : min.y) - localEye.y)
      corner.set(
        localEye.x + ((i & 2 ? max.x : min.x) - localEye.x) * t,
        y,
        localEye.z + ((i & 4 ? max.z : min.z) - localEye.z) * t,
      )
      if (
        !triangle.getBarycoord(corner, barycentric) ||
        !(Math.min(barycentric.x, barycentric.y, barycentric.z) >= 0.001) ||
        !(-corner.applyMatrix4(localView).z > near + 0.05)
      )
        continue outer
    }
    return true
  }
  return false
}
