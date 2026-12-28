import * as THREE from 'three'
import { identical } from './auto-uv'

/**
 * Only collapse a connected component to a fitted axis-aligned box when its position-welded
 * shell is a closed genus-0 manifold (`chi === 2`) matching all six box faces with no slits.
 */
export function isSolidAxisBox(
  component: number[],
  positions: Float32Array,
  positionRemap: Uint32Array,
  box: THREE.Box3,
): boolean {
  const size = box.getSize(new THREE.Vector3())
  if (size.x <= 1e-4 || size.y <= 1e-4 || size.z <= 1e-4) return false
  const seenTris = new Set<string>()
  const verts = new Set<number>()
  const edgeCounts = new Map<string, number>()
  const areaSum = [0, 0, 0]
  const va = new THREE.Vector3()
  const vb = new THREE.Vector3()
  const vc = new THREE.Vector3()
  for (let j = 0; j < component.length; j += 3) {
    const i0 = component[j]!,
      i1 = component[j + 1]!,
      i2 = component[j + 2]!
    const pa = positionRemap[i0]!,
      pb = positionRemap[i1]!,
      pc = positionRemap[i2]!
    if (pa === pb || pb === pc || pc === pa) continue
    let u0 = pa,
      u1 = pb,
      u2 = pc
    if (u0 > u1) [u0, u1] = [u1, u0]
    if (u1 > u2) [u1, u2] = [u2, u1]
    if (u0 > u1) [u0, u1] = [u1, u0]
    const triKey = `${u0},${u1},${u2}`
    if (seenTris.has(triKey)) continue
    seenTris.add(triKey)
    verts.add(u0)
    verts.add(u1)
    verts.add(u2)
    for (const edgeKey of [`${u0},${u1}`, `${u1},${u2}`, `${u0},${u2}`]) {
      edgeCounts.set(edgeKey, (edgeCounts.get(edgeKey) ?? 0) + 1)
    }
    va.fromArray(positions, i0 * 3)
    vb.fromArray(positions, i1 * 3).sub(va)
    vc.fromArray(positions, i2 * 3).sub(va)
    const cross = vb.cross(vc)
    areaSum[0]! += Math.abs(cross.x) * 0.5
    areaSum[1]! += Math.abs(cross.y) * 0.5
    areaSum[2]! += Math.abs(cross.z) * 0.5
  }
  if (seenTris.size < 12) return false
  for (const count of edgeCounts.values()) {
    if (count !== 2) return false
  }
  if (verts.size - edgeCounts.size + seenTris.size !== 2) return false
  const faceAreas = [size.y * size.z, size.x * size.z, size.x * size.y]
  if (areaSum.some((sum, axis) => sum < 1.95 * faceAreas[axis]! || sum > 2.05 * faceAreas[axis]!)) {
    return false
  }
  return coversBoxFaces(component, positions, box)
}

const AXES = ['x', 'y', 'z'] as const

/**
 * `fittedBox` of a component with its authored UVs: each face takes the mapping of the vertices it
 * replaces, so a metric or tiled texture keeps its scale. Null when a face is not mapped linearly,
 * where a plain box would show another layout.
 */
export function fittedBoxWithUvs(
  box: THREE.Box3,
  component: readonly number[],
  source: THREE.BufferGeometry,
): THREE.BufferGeometry | null {
  const uv = source.getAttribute('uv')
  // Vertex colors and a second UV layout have no place on the box; the usual uv1 and uv2 are copies.
  for (const [name, stream] of Object.entries(source.attributes)) {
    if (name === 'position' || name === 'normal' || name === 'uv') continue
    if (!uv || !/^uv[12]$/.test(name) || !identical(stream, uv)) return null
  }
  const fitted = fittedBox(box)
  if (!uv) {
    fitted.deleteAttribute('uv')
    return fitted
  }
  const position = source.getAttribute('position')
  const normal = source.getAttribute('normal')
  const size = box.getSize(new THREE.Vector3())
  const min = box.min
  type Sample = { p: number; q: number; u: number; v: number }
  const faces = new Map<string, Sample[]>()
  const n = new THREE.Vector3()
  const at = new THREE.Vector3()
  const faceOf = () => {
    const [x, y, z] = n.toArray().map(Math.abs) as [number, number, number]
    const axis = x >= y && x >= z ? 0 : y >= z ? 1 : 2
    return { axis, key: `${axis}${n.getComponent(axis) > 0}` }
  }
  const place = (axis: number) => {
    const [a, b] = [AXES[(axis + 1) % 3]!, AXES[(axis + 2) % 3]!]
    return { p: (at[a] - min[a]) / size[a], q: (at[b] - min[b]) / size[b] }
  }
  for (const i of new Set(component)) {
    n.fromBufferAttribute(normal, i)
    at.fromBufferAttribute(position, i)
    const { axis, key } = faceOf()
    const samples = faces.get(key) ?? []
    samples.push({ ...place(axis), u: uv.getX(i), v: uv.getY(i) })
    faces.set(key, samples)
  }
  const mappings = new Map<string, (p: number, q: number) => [number, number]>()
  for (const [key, samples] of faces) {
    const nearest = (p: number, q: number) =>
      samples.reduce((best, s) =>
        Math.hypot(s.p - p, s.q - q) < Math.hypot(best.p - p, best.q - q) ? s : best,
      )
    const [o, a, b] = [nearest(0, 0), nearest(1, 0), nearest(0, 1)]
    const det = (a.p - o.p) * (b.q - o.q) - (b.p - o.p) * (a.q - o.q)
    if (Math.abs(det) < 0.25) return null
    const map = (p: number, q: number): [number, number] => {
      const s = ((p - o.p) * (b.q - o.q) - (b.p - o.p) * (q - o.q)) / det
      const t = ((a.p - o.p) * (q - o.q) - (p - o.p) * (a.q - o.q)) / det
      return [o.u + s * (a.u - o.u) + t * (b.u - o.u), o.v + s * (a.v - o.v) + t * (b.v - o.v)]
    }
    let span = 1e-6
    for (const s of samples) span = Math.max(span, Math.abs(s.u - o.u), Math.abs(s.v - o.v))
    const linear = samples.every((s) => {
      const [u, v] = map(s.p, s.q)
      return Math.abs(u - s.u) <= 0.02 * span && Math.abs(v - s.v) <= 0.02 * span
    })
    if (!linear) return null
    mappings.set(key, map)
  }
  const target = fitted.getAttribute('uv')
  for (let i = 0; i < target.count; i++) {
    n.fromBufferAttribute(fitted.getAttribute('normal'), i)
    at.fromBufferAttribute(fitted.getAttribute('position'), i)
    const { axis, key } = faceOf()
    const map = mappings.get(key)
    if (!map) return null
    const { p, q } = place(axis)
    target.setXY(i, ...map(p, q))
  }
  return fitted
}

export function fittedBox(box: THREE.Box3) {
  const size = box.getSize(new THREE.Vector3()),
    center = box.getCenter(new THREE.Vector3())
  return new THREE.BoxGeometry(size.x, size.y, size.z).translate(center.x, center.y, center.z)
}

/** Rasterize triangles onto an odd grid per axis to verify solid face coverage without gaps. */
function coversBoxFaces(component: number[], positions: Float32Array, box: THREE.Box3): boolean {
  const size = box.getSize(new THREE.Vector3())
  if (size.x <= 1e-4 || size.y <= 1e-4 || size.z <= 1e-4) return false
  const N = 17
  const boxMin = [box.min.x, box.min.y, box.min.z] as const
  const boxMax = [box.max.x, box.max.y, box.max.z] as const
  const boxSize = [size.x, size.y, size.z] as const
  for (let axis = 0; axis < 3; axis++) {
    const uAxis = (axis + 1) % 3
    const vAxis = (axis + 2) % 3
    const uMin = boxMin[uAxis]!,
      uSize = boxSize[uAxis]!
    const vMin = boxMin[vAxis]!,
      vSize = boxSize[vAxis]!
    const wMin = boxMin[axis]!,
      wMax = boxMax[axis]!
    const wTol = Math.max(1e-4, 0.25 * boxSize[axis]!)
    const covered = new Uint8Array(N * N)
    for (let j = 0; j < component.length; j += 3) {
      const i0 = component[j]! * 3,
        i1 = component[j + 1]! * 3,
        i2 = component[j + 2]! * 3
      const au = positions[i0 + uAxis]!,
        av = positions[i0 + vAxis]!,
        aw = positions[i0 + axis]!
      const bu = positions[i1 + uAxis]!,
        bv = positions[i1 + vAxis]!,
        bw = positions[i1 + axis]!
      const cu = positions[i2 + uAxis]!,
        cv = positions[i2 + vAxis]!,
        cw = positions[i2 + axis]!
      const area2 = (bu - au) * (cv - av) - (bv - av) * (cu - au)
      if (Math.abs(area2) <= 1e-12) continue
      const invArea2 = 1 / area2
      const minU = Math.max(0, Math.floor(((Math.min(au, bu, cu) - uMin) / uSize) * N - 1e-4))
      const maxU = Math.min(N - 1, Math.floor(((Math.max(au, bu, cu) - uMin) / uSize) * N + 1e-4))
      const minV = Math.max(0, Math.floor(((Math.min(av, bv, cv) - vMin) / vSize) * N - 1e-4))
      const maxV = Math.min(N - 1, Math.floor(((Math.max(av, bv, cv) - vMin) / vSize) * N + 1e-4))
      for (let iu = minU; iu <= maxU; iu++) {
        const u = uMin + ((iu + 0.5) / N) * uSize
        for (let iv = minV; iv <= maxV; iv++) {
          const v = vMin + ((iv + 0.5) / N) * vSize
          const l0 = ((bu - u) * (cv - v) - (bv - v) * (cu - u)) * invArea2
          const l1 = ((cu - u) * (av - v) - (cv - v) * (au - u)) * invArea2
          const l2 = 1 - l0 - l1
          if (l0 >= -1e-5 && l1 >= -1e-5 && l2 >= -1e-5) {
            const w = l0 * aw + l1 * bw + l2 * cw
            let mask = 0
            if (w <= wMin + wTol) mask |= 1
            if (w >= wMax - wTol) mask |= 2
            if (mask) covered[iu * N + iv]! |= mask
          }
        }
      }
    }
    for (let k = 0; k < covered.length; k++) if (covered[k] !== 3) return false
  }
  return true
}
