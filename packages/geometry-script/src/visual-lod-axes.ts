import * as THREE from 'three'
import { drawRangeWindow } from './visual-lod-topology'

export type TriVisitor = (
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
) => boolean | undefined
export type EigenAxis = { val: number; axis: THREE.Vector3 }

export function drawnTriangleCount(mesh: THREE.Mesh): number {
  const { start, end } = drawRangeWindow(mesh.geometry)
  const instanced = mesh as THREE.InstancedMesh
  return Math.floor((end - start) / 3) * (instanced.isInstancedMesh ? instanced.count : 1)
}

export function triangleOverlapsBox(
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

export function forEachLocalDrawnTriangle(
  mesh: THREE.Mesh | THREE.BufferGeometry,
  visit: TriVisitor,
) {
  const geometry = (mesh as THREE.Mesh).isMesh
    ? (mesh as THREE.Mesh).geometry
    : (mesh as THREE.BufferGeometry)
  const position = geometry.getAttribute('position')
  if (!position) return
  const index = geometry.index
  const { start, end } = drawRangeWindow(geometry)
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  for (let i = start; i + 2 < end; i += 3) {
    const i0 = index ? index.getX(i) : i
    const i1 = index ? index.getX(i + 1) : i + 1
    const i2 = index ? index.getX(i + 2) : i + 2
    a.fromBufferAttribute(position, i0)
    b.fromBufferAttribute(position, i1)
    c.fromBufferAttribute(position, i2)
    if (visit(a, b, c)) return
  }
}

export function forEachTransformedDrawnTriangle(
  geometry: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  visit: TriVisitor,
) {
  const position = geometry.getAttribute('position')
  if (!position) return
  const index = geometry.index
  const { start, end } = drawRangeWindow(geometry)
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  for (let i = start; i + 2 < end; i += 3) {
    const i0 = index ? index.getX(i) : i
    const i1 = index ? index.getX(i + 1) : i + 1
    const i2 = index ? index.getX(i + 2) : i + 2
    a.fromBufferAttribute(position, i0).applyMatrix4(matrix)
    b.fromBufferAttribute(position, i1).applyMatrix4(matrix)
    c.fromBufferAttribute(position, i2).applyMatrix4(matrix)
    if (visit(a, b, c)) return
  }
}

function matrixDots(m: THREE.Matrix4) {
  const e = m.elements
  const e0 = e[0]!,
    e1 = e[1]!,
    e2 = e[2]!
  const e4 = e[4]!,
    e5 = e[5]!,
    e6 = e[6]!
  const e8 = e[8]!,
    e9 = e[9]!,
    e10 = e[10]!
  return {
    d00: e0 * e0 + e1 * e1 + e2 * e2,
    d11: e4 * e4 + e5 * e5 + e6 * e6,
    d22: e8 * e8 + e9 * e9 + e10 * e10,
    d01: e0 * e4 + e1 * e5 + e2 * e6,
    d02: e0 * e8 + e1 * e9 + e2 * e10,
    d12: e4 * e8 + e5 * e9 + e6 * e10,
  }
}

export function matrixMaxScale(m: THREE.Matrix4): number {
  const { d00, d11, d22 } = matrixDots(m)
  return Math.sqrt(Math.max(d00, d11, d22))
}

type RepEntry = {
  mat: THREE.Matrix4
  bucketKey: string
  maxL: number
  midL: number
  minL: number
  l0: number
  l1: number
  l2: number
  c01: number
  c02: number
  c12: number
}

function measureMatrixRep(m: THREE.Matrix4): Omit<RepEntry, 'mat'> | null {
  const { d00, d11, d22, d01, d02, d12 } = matrixDots(m)
  const l0 = Math.sqrt(d00)
  const l1 = Math.sqrt(d11)
  const l2 = Math.sqrt(d22)
  const [minL, midL, maxL] = [l0, l1, l2].sort((a, b) => a - b) as [number, number, number]
  if (!Number.isFinite(maxL) || maxL <= 1e-30) return null
  const c01 = l0 > 0 && l1 > 0 ? d01 / (l0 * l1) : 0
  const c02 = l0 > 0 && l2 > 0 ? d02 / (l0 * l2) : 0
  const c12 = l1 > 0 && l2 > 0 ? d12 / (l1 * l2) : 0
  const invS2 = 1 / (maxL * maxL)
  const qDiag = (v: number) => (v <= 0 ? '0' : (v * invS2).toExponential(2))
  const qCos = (c: number) => (Math.abs(c) < 1e-5 ? '0' : c.toExponential(2))
  const bucketKey = `${qDiag(d00)}:${qDiag(d11)}:${qDiag(d22)}:${qCos(c01)}:${qCos(c02)}:${qCos(c12)}`
  return { bucketKey, maxL, midL, minL, l0, l1, l2, c01, c02, c12 }
}

function dominates(cand: RepEntry, other: RepEntry): boolean {
  if (cand.l0 < other.l0 || cand.l1 < other.l1 || cand.l2 < other.l2) return false
  if (
    Math.abs(cand.c01 - other.c01) > 1e-12 ||
    Math.abs(cand.c02 - other.c02) > 1e-12 ||
    Math.abs(cand.c12 - other.c12) > 1e-12
  ) {
    return false
  }
  const refCand =
    other.l0 >= other.l1 && other.l0 >= other.l2
      ? [cand.l0, other.l0]
      : other.l1 >= other.l2
        ? [cand.l1, other.l1]
        : [cand.l2, other.l2]
  if (refCand[1]! <= 0) return false
  const ratio = refCand[0]! / refCand[1]!
  const axisMatch = (cl: number, ol: number) =>
    ol === 0 ? cl === 0 : Math.abs(cl - ratio * ol) <= 1e-12 * cl
  return (
    axisMatch(cand.l0, other.l0) && axisMatch(cand.l1, other.l1) && axisMatch(cand.l2, other.l2)
  )
}

function compareRep(u: RepEntry, v: RepEntry): number {
  return (
    v.maxL - u.maxL || v.midL - u.midL || v.minL - u.minL || u.bucketKey.localeCompare(v.bucketKey)
  )
}

/** Deduplicate only exact uniform-multiple dominated instances and keep non-dominated transforms ordered largest-first. */
export function meshRepresentativeMatrices(mesh: THREE.Mesh): THREE.Matrix4[] {
  const instanced = mesh as THREE.InstancedMesh
  if (!instanced.isInstancedMesh || instanced.count <= 0) {
    const s = matrixMaxScale(mesh.matrixWorld)
    return !Number.isFinite(s) || s <= 1e-30 ? [new THREE.Matrix4()] : [mesh.matrixWorld.clone()]
  }
  const buckets = new Map<string, RepEntry[]>()
  const instMatrix = new THREE.Matrix4()
  const world = new THREE.Matrix4()
  for (let k = 0; k < instanced.count; k++) {
    instanced.getMatrixAt(k, instMatrix)
    world.multiplyMatrices(mesh.matrixWorld, instMatrix)
    const measured = measureMatrixRep(world)
    if (!measured) continue
    const cur: RepEntry = { mat: world.clone(), ...measured }
    let bucket = buckets.get(cur.bucketKey)
    if (!bucket) {
      bucket = [cur]
      buckets.set(cur.bucketKey, bucket)
      continue
    }
    if (bucket.some((rep) => dominates(rep, cur))) continue
    for (let i = bucket.length - 1; i >= 0; i--) {
      if (dominates(cur, bucket[i]!)) bucket.splice(i, 1)
    }
    bucket.push(cur)
  }
  if (!buckets.size) return [new THREE.Matrix4()]
  const out: RepEntry[] = []
  for (const list of buckets.values()) out.push(...list)
  out.sort(compareRep)
  return out.map((entry) => entry.mat)
}

export function isNonUniformMatrix(m: THREE.Matrix4): boolean {
  const { d00, d11, d22, d01, d02, d12 } = matrixDots(m)
  const l0 = Math.sqrt(d00)
  const l1 = Math.sqrt(d11)
  const l2 = Math.sqrt(d22)
  const maxL = Math.max(l0, l1, l2)
  const minL = Math.min(l0, l1, l2)
  if (!Number.isFinite(maxL) || maxL <= 1e-30) return false
  if (minL / maxL < 0.99) return true
  return (
    (l0 > 0 && l1 > 0 && Math.abs(d01) / (l0 * l1) > 1e-3) ||
    (l0 > 0 && l2 > 0 && Math.abs(d02) / (l0 * l2) > 1e-3) ||
    (l1 > 0 && l2 > 0 && Math.abs(d12) / (l1 * l2) > 1e-3)
  )
}

function clipPolyAgainstPlane(
  poly: THREE.Vector3[],
  vals: number[],
  bound: number,
  keepAbove: boolean,
): { poly: THREE.Vector3[]; vals: number[] } {
  const outPoly: THREE.Vector3[] = []
  const outVals: number[] = []
  const n = poly.length
  const inside = (v: number) => (keepAbove ? v >= bound : v <= bound)
  for (let i = 0; i < n; i++) {
    const cur = poly[i]!
    const curV = vals[i]!
    const nxt = poly[(i + 1) % n]!
    const nxtV = vals[(i + 1) % n]!
    const curIn = inside(curV)
    const nxtIn = inside(nxtV)
    if (curIn) {
      outPoly.push(cur)
      outVals.push(curV)
    }
    if (curIn !== nxtIn) {
      const denom = nxtV - curV
      const t = Math.abs(denom) <= 1e-30 ? 0.5 : Math.max(0, Math.min(1, (bound - curV) / denom))
      outPoly.push(cur.clone().lerp(nxt, t))
      outVals.push(bound)
    }
  }
  return { poly: outPoly, vals: outVals }
}

export function clipTriToSlab(
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  nAxis: THREE.Vector3,
  slabMin: number,
  slabMax: number,
): [THREE.Vector3, THREE.Vector3, THREE.Vector3][] {
  const na = a.dot(nAxis)
  const nb = b.dot(nAxis)
  const nc = c.dot(nAxis)
  const minN = Math.min(na, nb, nc)
  const maxN = Math.max(na, nb, nc)
  if (maxN < slabMin || minN > slabMax) return []
  if (minN >= slabMin && maxN <= slabMax) return [[a, b, c]]
  const lo = clipPolyAgainstPlane([a, b, c], [na, nb, nc], slabMin, true)
  if (lo.poly.length < 3) return []
  const hi = clipPolyAgainstPlane(lo.poly, lo.vals, slabMax, false)
  if (hi.poly.length < 3) return []
  const tris: [THREE.Vector3, THREE.Vector3, THREE.Vector3][] = []
  const p0 = hi.poly[0]!
  for (let i = 1; i + 1 < hi.poly.length; i++) {
    tris.push([p0, hi.poly[i]!, hi.poly[i + 1]!])
  }
  return tris
}

export function forEachMeshGeometryTriangle(
  entries: readonly { mesh: THREE.Mesh; geometry: THREE.BufferGeometry }[],
  visit: TriVisitor,
) {
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const instance = new THREE.Matrix4()
  const world = new THREE.Matrix4()
  for (const { mesh, geometry } of entries) {
    const position = geometry.getAttribute('position')
    if (!position) continue
    const index = geometry.index
    const { start, end } = drawRangeWindow(geometry)
    const instanced = mesh as THREE.InstancedMesh
    const instances = instanced.isInstancedMesh ? instanced.count : 1
    for (let k = 0; k < instances; k++) {
      if (instanced.isInstancedMesh) {
        instanced.getMatrixAt(k, instance)
        world.multiplyMatrices(mesh.matrixWorld, instance)
      } else world.copy(mesh.matrixWorld)
      for (let i = start; i + 2 < end; i += 3) {
        const i0 = index ? index.getX(i) : i
        const i1 = index ? index.getX(i + 1) : i + 1
        const i2 = index ? index.getX(i + 2) : i + 2
        a.fromBufferAttribute(position, i0).applyMatrix4(world)
        b.fromBufferAttribute(position, i1).applyMatrix4(world)
        c.fromBufferAttribute(position, i2).applyMatrix4(world)
        if (visit(a, b, c)) return
      }
    }
  }
}

export function forEachDrawnTriangle(meshes: readonly THREE.Mesh[], visit: TriVisitor) {
  forEachMeshGeometryTriangle(
    meshes.map((mesh) => ({ mesh, geometry: mesh.geometry })),
    visit,
  )
}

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
export function computePrincipalAxes(
  eachTri: (visit: TriVisitor) => void,
): EigenAxis[] | undefined {
  const ab = new THREE.Vector3()
  const ac = new THREE.Vector3()
  const cross = new THREE.Vector3()
  let totalArea = 0
  let mx = 0
  let my = 0
  let mz = 0
  eachTri((a, b, c) => {
    const area = 0.5 * cross.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a)).length()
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

  let xx = 0,
    xy = 0,
    xz = 0,
    yy = 0,
    yz = 0,
    zz = 0
  eachTri((a, b, c) => {
    const area = 0.5 * cross.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a)).length()
    if (area <= 1e-12) return
    const px = a.x - mx,
      py = a.y - my,
      pz = a.z - mz
    const qx = b.x - mx,
      qy = b.y - my,
      qz = b.z - mz
    const rx = c.x - mx,
      ry = c.y - my,
      rz = c.z - mz
    const cx = (px + qx + rx) / 3,
      cy = (py + qy + ry) / 3,
      cz = (pz + qz + rz) / 3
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

export const principalAxes = (meshes: readonly THREE.Mesh[]) =>
  computePrincipalAxes((v) => forEachDrawnTriangle(meshes, v))

export const isThinAxes = (ranked: readonly EigenAxis[]): boolean =>
  16 * ranked[0]!.val < ranked[1]!.val
