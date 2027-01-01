import * as THREE from 'three'
import { cloneWorldGeometry, createBoxColliderGeometry } from './collider-geometry'

const unitProxy = createBoxColliderGeometry(1, 1, 1)
const proxySize = new THREE.Vector3()
const proxyCenter = new THREE.Vector3()
const proxyAxes = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] as const
const proxyTransform = new THREE.Matrix4()
const worldBox = new THREE.Box3()
const worldSize = new THREE.Vector3()
const MIN_FURNISH_EXTENT = Math.fround(0.08)
const MIN_PANEL_THICKNESS = 0.02
const MAX_BOX_EXTENT = 5.0
const MAX_BOX_MID_FOR_DEEP_3D = 2.1
const DEEP_3D_MIN_EXTENT = 0.65
const COMPACT_MID_EXTENT = 0.65
const COMPACT_MAX_EXTENT = 2.2
const MIN_OPENING_EXTENT = 0.65
const PROJECTION_GRID = 8
const MAX_PROJECTION_TRIANGLES = 2048
const MIN_SOLID_FILL = 0.68
const MIN_CENTER_FILL = 0.75
const projectionGrid = new Uint8Array(PROJECTION_GRID * PROJECTION_GRID)

function positionComponent(
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  vertexIndex: number,
  axis: 0 | 1 | 2,
) {
  if (axis === 0) return position.getX(vertexIndex)
  if (axis === 1) return position.getY(vertexIndex)
  return position.getZ(vertexIndex)
}

function clampGridCell(value: number) {
  return Math.max(0, Math.min(PROJECTION_GRID - 1, Math.floor(value)))
}

function hasSolidProjection(
  source: THREE.BufferGeometry,
  box: THREE.Box3,
  uAxis: 0 | 1 | 2,
  vAxis: 0 | 1 | 2,
) {
  const position = source.getAttribute('position') as
    | THREE.BufferAttribute
    | THREE.InterleavedBufferAttribute
    | undefined
  if (!position) return false

  const uMin = box.min.getComponent(uAxis)
  const vMin = box.min.getComponent(vAxis)
  const uSpan = box.max.getComponent(uAxis) - uMin
  const vSpan = box.max.getComponent(vAxis) - vMin
  if (!(uSpan > 0 && vSpan > 0)) return false

  const index = source.index
  const triCount = Math.floor((index ? index.count : position.count) / 3)
  if (triCount <= 0) return false

  projectionGrid.fill(0)
  const stride = Math.max(1, Math.floor(triCount / MAX_PROJECTION_TRIANGLES))
  const uScale = PROJECTION_GRID / uSpan
  const vScale = PROJECTION_GRID / vSpan

  for (let tri = 0; tri < triCount; tri += stride) {
    const base = tri * 3
    const i0 = index ? index.getX(base) : base
    const i1 = index ? index.getX(base + 1) : base + 1
    const i2 = index ? index.getX(base + 2) : base + 2

    const ua = (positionComponent(position, i0, uAxis) - uMin) * uScale
    const va = (positionComponent(position, i0, vAxis) - vMin) * vScale
    const ub = (positionComponent(position, i1, uAxis) - uMin) * uScale
    const vb = (positionComponent(position, i1, vAxis) - vMin) * vScale
    const uc = (positionComponent(position, i2, uAxis) - uMin) * uScale
    const vc = (positionComponent(position, i2, vAxis) - vMin) * vScale

    const iu0 = clampGridCell(ua)
    const iv0 = clampGridCell(va)
    const iu1 = clampGridCell(ub)
    const iv1 = clampGridCell(vb)
    const iu2 = clampGridCell(uc)
    const iv2 = clampGridCell(vc)

    projectionGrid[iu0 * PROJECTION_GRID + iv0] = 1
    projectionGrid[iu1 * PROJECTION_GRID + iv1] = 1
    projectionGrid[iu2 * PROJECTION_GRID + iv2] = 1
    projectionGrid[
      clampGridCell((ua + ub + uc) / 3) * PROJECTION_GRID + clampGridCell((va + vb + vc) / 3)
    ] = 1

    const iuMin = Math.min(iu0, iu1, iu2)
    const iuMax = Math.max(iu0, iu1, iu2)
    const ivMin = Math.min(iv0, iv1, iv2)
    const ivMax = Math.max(iv0, iv1, iv2)
    if (iuMax === iuMin && ivMax === ivMin) continue

    const area2 = (ub - ua) * (vc - va) - (vb - va) * (uc - ua)
    if (area2 === 0) continue

    const sign = area2 > 0 ? 1 : -1
    const tol = -1e-5 * Math.abs(area2)
    for (let iu = iuMin; iu <= iuMax; iu++) {
      const cu = iu + 0.5
      for (let iv = ivMin; iv <= ivMax; iv++) {
        const cell = iu * PROJECTION_GRID + iv
        if (projectionGrid[cell]) continue
        const cv = iv + 0.5
        const e0 = (ub - ua) * (cv - va) - (vb - va) * (cu - ua)
        const e1 = (uc - ub) * (cv - vb) - (vc - vb) * (cu - ub)
        const e2 = (ua - uc) * (cv - vc) - (va - vc) * (cu - uc)
        if (e0 * sign >= tol && e1 * sign >= tol && e2 * sign >= tol) {
          projectionGrid[cell] = 1
        }
      }
    }
  }

  let filled = 0
  let centerFilled = 0
  for (let iu = 0; iu < PROJECTION_GRID; iu++) {
    for (let iv = 0; iv < PROJECTION_GRID; iv++) {
      const hit = projectionGrid[iu * PROJECTION_GRID + iv]!
      filled += hit
      if (iu >= 2 && iu <= 5 && iv >= 2 && iv <= 5) {
        centerFilled += hit
      }
    }
  }

  return (
    filled / (PROJECTION_GRID * PROJECTION_GRID) >= MIN_SOLID_FILL &&
    centerFilled / 16 >= MIN_CENTER_FILL
  )
}

/**
 * Only collapse furnish meshes to a single solid OBB when they are compact or
 * fill every large 2D projection solidly enough to rule out walkthrough openings,
 * L-shaped alcoves, or merged multi-part architectural shells.
 */
function canUseFurnishBoxProxy(
  source: THREE.BufferGeometry,
  box: THREE.Box3,
  lengths: readonly [number, number, number],
  isPlanar: boolean,
) {
  const order: [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2] = [0, 1, 2]
  order.sort((a, b) => lengths[a] - lengths[b])
  const [aMin, aMid, aMax] = order
  const dMin = lengths[aMin]
  const dMid = lengths[aMid]
  const dMax = lengths[aMax]

  if (dMax > MAX_BOX_EXTENT) return false

  if (isPlanar) {
    if (dMid < MIN_OPENING_EXTENT && dMax < COMPACT_MAX_EXTENT) return true
    return hasSolidProjection(source, box, aMid, aMax)
  }

  if (dMid > MAX_BOX_MID_FOR_DEEP_3D && dMin >= DEEP_3D_MIN_EXTENT) return false
  if (dMid < COMPACT_MID_EXTENT && dMax < COMPACT_MAX_EXTENT) return true

  let checkedAny = false
  for (const [uAxis, vAxis] of [
    [0, 1],
    [0, 2],
    [1, 2],
  ] as const) {
    if (lengths[uAxis] >= MIN_OPENING_EXTENT && lengths[vAxis] >= MIN_OPENING_EXTENT) {
      checkedAny = true
      if (!hasSolidProjection(source, box, uAxis, vAxis)) return false
    }
  }

  if (!checkedAny) {
    return hasSolidProjection(source, box, aMid, aMax)
  }

  return true
}

function ensureBoundingBox(
  source: THREE.BufferGeometry,
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
) {
  if (source.boundingBox) return source.boundingBox
  const stdAttr = THREE.BufferAttribute.prototype
  if (
    !source.morphAttributes?.position?.length &&
    !('isInterleavedBufferAttribute' in position && position.isInterleavedBufferAttribute) &&
    position.itemSize === 3 &&
    !position.normalized &&
    position.getX === stdAttr.getX &&
    position.getY === stdAttr.getY &&
    position.getZ === stdAttr.getZ &&
    (position.array instanceof Float32Array || position.array instanceof Float64Array) &&
    position.array.length >= position.count * 3
  ) {
    const arr = position.array
    const len = position.count * 3
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    let maxZ = Number.NEGATIVE_INFINITY
    for (let i = 0; i < len; i += 3) {
      const x = arr[i]!
      const y = arr[i + 1]!
      const z = arr[i + 2]!
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
      minZ = Math.min(minZ, z)
      maxZ = Math.max(maxZ, z)
    }
    if (
      Number.isNaN(minX) ||
      Number.isNaN(minY) ||
      Number.isNaN(minZ) ||
      Number.isNaN(maxX) ||
      Number.isNaN(maxY) ||
      Number.isNaN(maxZ)
    ) {
      source.computeBoundingBox()
      return source.boundingBox
    }
    const box = new THREE.Box3()
    box.min.set(minX, minY, minZ)
    box.max.set(maxX, maxY, maxZ)
    source.boundingBox = box
    return box
  }
  source.computeBoundingBox()
  return source.boundingBox
}

export function furnishColliderGeometry(mesh: THREE.Mesh) {
  const source = mesh.geometry
  const position = source.getAttribute('position')
  if (!position || position.count < 3) return null
  const count = source.index?.count ?? position.count
  if (count < 3) return null
  const box = ensureBoundingBox(source, position)
  if (!box || box.isEmpty()) return null

  worldBox.copy(box).applyMatrix4(mesh.matrixWorld).getSize(worldSize)
  const maxExtent = Math.max(worldSize.x, worldSize.y, worldSize.z)
  if (!Number.isFinite(maxExtent) || maxExtent < MIN_FURNISH_EXTENT) return null

  box.getSize(proxySize)
  const [x, y, z] = proxyAxes
  x.setFromMatrixColumn(mesh.matrixWorld, 0).multiplyScalar(proxySize.x)
  y.setFromMatrixColumn(mesh.matrixWorld, 1).multiplyScalar(proxySize.y)
  z.setFromMatrixColumn(mesh.matrixWorld, 2).multiplyScalar(proxySize.z)
  const lengths = [x.length(), y.length(), z.length()] as const
  const thinAxes = proxyAxes.filter((_, index) => lengths[index]! < MIN_FURNISH_EXTENT)
  if (thinAxes.length >= 2 && thinAxes.some((axis) => axis.lengthSq() === 0)) return null
  if (count <= 64 * 3) return cloneWorldGeometry(mesh)
  if (!canUseFurnishBoxProxy(source, box, lengths, thinAxes.length === 1)) {
    return cloneWorldGeometry(mesh)
  }

  // Give planar panels two collidable faces, including when a transform
  // flattened the normal axis. The other two edges determine its direction.
  if (thinAxes.length === 1) {
    const thin = thinAxes[0]!
    if (thin.length() < MIN_PANEL_THICKNESS) {
      if (thin.lengthSq() === 0) {
        if (thin === x) thin.crossVectors(y, z)
        else if (thin === y) thin.crossVectors(z, x)
        else thin.crossVectors(x, y)
      }
      thin.setLength(MIN_PANEL_THICKNESS)
    }
  }
  box.getCenter(proxyCenter).applyMatrix4(mesh.matrixWorld)
  proxyTransform.makeBasis(x, y, z).setPosition(proxyCenter)
  const determinant = proxyTransform.determinant()
  if (!Number.isFinite(determinant) || determinant === 0) return null
  // A box is symmetric: cancel mirrored transforms to keep its faces outward.
  if (determinant < 0) proxyTransform.makeBasis(x.negate(), y, z).setPosition(proxyCenter)
  return unitProxy.clone().applyMatrix4(proxyTransform)
}
