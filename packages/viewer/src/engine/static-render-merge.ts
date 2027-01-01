import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  InstancedMesh,
  IntType,
  Material,
  Matrix3,
  Matrix4,
  Mesh,
  type Object3D,
  StaticDrawUsage,
  UnsignedIntType,
} from 'three'
import { inheritUvSpan } from '../lib/materials/anti-tiling'
import { bindSurfaceDepth } from '../lib/surface-depth'
import type { MeshRange, PoolSource, RangedMesh } from './static-render-types'

export const MAX_CHUNK_VERTS = 131072

export type CullableMesh = {
  mesh: Mesh
  worldBounds: Box3
  gate: Object3D | null
  clipped?: boolean
}

export type InteriorSegment = MeshRange & { source: Mesh; origin: PoolSource }
export type InteriorGatedChunk = CullableMesh & RangedMesh<InteriorSegment>

export type TransversalGate = {
  root: Object3D
  clip: Object3D & { isClippingGroup?: boolean; enabled?: boolean; clippingPlanes?: unknown[] }
  bakedChildCount: number
  bakedFirstChild: Object3D | null
}

export type TransversalGatedChunk = CullableMesh & {
  transversalRoot: Object3D
}

export type AttrSpec = { name: string; itemSize: number }

export type MergeSource = {
  geometry: BufferGeometry
  start: number
  count: number
  fullGeometry: boolean
  matrix: Matrix4
  detNegative: boolean
  sourceMesh?: Object3D
  /** What its own draw reads the texture span from, when that is not `geometry`. */
  spanned?: BufferGeometry
}

export type MergeBucket = {
  material: Material
  castShadow: boolean
  receiveShadow: boolean
  layerMask: number
  renderOrder: number
  attrs: AttrSpec[]
  gate: Object3D | null
  transversalRoot: Object3D | null
  clipped: boolean
  interiorHeld: boolean
  /** Every source spans enough texture repeats for stochastic sampling, or none does. */
  wideUv: boolean
  sources: MergeSource[]
}

export type VertexMap = Map<number, number> | null

const _mat3 = new Matrix3()

function isIntegerAttribute(attr: BufferGeometry['attributes'][string]): boolean {
  const gpuType = (attr as { gpuType?: number }).gpuType
  if (gpuType === IntType || gpuType === UnsignedIntType) return true
  const arr = attr.array
  return !attr.normalized && (arr instanceof Int32Array || arr instanceof Uint32Array)
}

export function getAttrSpecs(geometry: BufferGeometry): AttrSpec[] | null {
  if ('isInstancedBufferGeometry' in geometry) return null
  const pos = geometry.attributes.position
  if (!pos || pos.itemSize !== 3 || pos.count === 0) return null
  const names = Object.keys(geometry.attributes).sort()
  const specs: AttrSpec[] = []
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!
    const attr = geometry.attributes[name]!
    if (
      attr.count !== pos.count ||
      attr.itemSize > 4 ||
      'isInstancedBufferAttribute' in attr ||
      ('data' in attr && 'isInstancedInterleavedBuffer' in attr.data) ||
      isIntegerAttribute(attr)
    ) {
      return null
    }
    specs.push({ name, itemSize: attr.itemSize })
  }
  return specs
}

export function effectiveRange(
  geometry: BufferGeometry,
  start = 0,
  count = Infinity,
): [number, number, boolean] | null {
  const available = geometry.index?.count ?? geometry.attributes.position?.count ?? 0
  const s = Math.max(start, geometry.drawRange.start)
  const drEnd =
    geometry.drawRange.count === Infinity
      ? available
      : geometry.drawRange.start + geometry.drawRange.count
  const gEnd = count === Infinity ? available : start + count
  const e = Math.min(available, drEnd, gEnd)
  const c = e - s
  if (c < 3 || c % 3 !== 0) return null
  return [s, c, s === 0 && c === available]
}

function writeVertexAttr(
  spec: AttrSpec,
  srcAttr: BufferGeometry['attributes'][string],
  v: number,
  dst: Float32Array,
  dstOff: number,
  e: readonly number[],
  n: readonly number[],
  detNegative: boolean,
): number {
  const itemSize = spec.itemSize
  if (spec.name === 'position') {
    const x = srcAttr.getX(v),
      y = srcAttr.getY(v),
      z = srcAttr.getZ(v)
    dst[dstOff++] = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!
    dst[dstOff++] = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!
    dst[dstOff++] = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!
  } else if (spec.name === 'normal') {
    const x = srcAttr.getX(v),
      y = srcAttr.getY(v),
      z = srcAttr.getZ(v)
    const nx = n[0]! * x + n[3]! * y + n[6]! * z
    const ny = n[1]! * x + n[4]! * y + n[7]! * z
    const nz = n[2]! * x + n[5]! * y + n[8]! * z
    const len = Math.hypot(nx, ny, nz)
    if (len > 1e-8) {
      const inv = 1 / len
      dst[dstOff++] = nx * inv
      dst[dstOff++] = ny * inv
      dst[dstOff++] = nz * inv
    } else {
      dst[dstOff++] = 0
      dst[dstOff++] = 1
      dst[dstOff++] = 0
    }
  } else if (spec.name === 'tangent' && itemSize === 4) {
    const x = srcAttr.getX(v),
      y = srcAttr.getY(v),
      z = srcAttr.getZ(v),
      w = srcAttr.getW(v)
    const tx = e[0]! * x + e[4]! * y + e[8]! * z
    const ty = e[1]! * x + e[5]! * y + e[9]! * z
    const tz = e[2]! * x + e[6]! * y + e[10]! * z
    const len = Math.hypot(tx, ty, tz)
    if (len > 1e-8) {
      const inv = 1 / len
      dst[dstOff++] = tx * inv
      dst[dstOff++] = ty * inv
      dst[dstOff++] = tz * inv
    } else {
      dst[dstOff++] = 1
      dst[dstOff++] = 0
      dst[dstOff++] = 0
    }
    dst[dstOff++] = detNegative ? -w : w
  } else {
    dst[dstOff++] = srcAttr.getX(v)
    if (itemSize > 1) dst[dstOff++] = srcAttr.getY(v)
    if (itemSize > 2) dst[dstOff++] = srcAttr.getZ(v)
    if (itemSize > 3) dst[dstOff++] = srcAttr.getW(v)
  }
  return dstOff
}

function copyAttrFull(
  spec: AttrSpec,
  srcAttr: BufferGeometry['attributes'][string],
  vCount: number,
  dst: Float32Array,
  vBase: number,
  e: readonly number[],
  n: readonly number[],
  detNegative: boolean,
): void {
  const itemSize = spec.itemSize
  let dstOff = vBase * itemSize
  const directFloat =
    !('isInterleavedBufferAttribute' in srcAttr) &&
    !srcAttr.normalized &&
    srcAttr.array instanceof Float32Array
  if (spec.name === 'position' && directFloat) {
    const a = srcAttr.array as Float32Array
    const e0 = e[0]!,
      e1 = e[1]!,
      e2 = e[2]!
    const e4 = e[4]!,
      e5 = e[5]!,
      e6 = e[6]!
    const e8 = e[8]!,
      e9 = e[9]!,
      e10 = e[10]!
    const e12 = e[12]!,
      e13 = e[13]!,
      e14 = e[14]!
    for (let v = 0, o = 0; v < vCount; v++, o += 3) {
      const x = a[o]!,
        y = a[o + 1]!,
        z = a[o + 2]!
      dst[dstOff++] = e0 * x + e4 * y + e8 * z + e12
      dst[dstOff++] = e1 * x + e5 * y + e9 * z + e13
      dst[dstOff++] = e2 * x + e6 * y + e10 * z + e14
    }
    return
  }
  if (
    spec.name !== 'position' &&
    spec.name !== 'normal' &&
    spec.name !== 'tangent' &&
    directFloat
  ) {
    dst.set((srcAttr.array as Float32Array).subarray(0, vCount * itemSize), dstOff)
    return
  }
  for (let v = 0; v < vCount; v++) {
    dstOff = writeVertexAttr(spec, srcAttr, v, dst, dstOff, e, n, detNegative)
  }
}

export function buildMergedChunk(
  bucket: Omit<MergeBucket, 'sources'>,
  sources: MergeSource[],
  totalVerts: number,
  totalIndices: number,
  vertexMaps: VertexMap[],
): Mesh {
  const geo = new BufferGeometry()
  const attrs = bucket.attrs
  const outArrays = new Map<string, Float32Array>()
  for (const spec of attrs) {
    outArrays.set(spec.name, new Float32Array(totalVerts * spec.itemSize))
  }
  const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices)

  let vBase = 0
  let iCursor = 0

  for (let s = 0; s < sources.length; s++) {
    const src = sources[s]!
    const vMap = vertexMaps[s] ?? null
    const indexAttr = src.geometry.index
    const end = src.start + src.count

    if (vMap === null) {
      const vCount = src.geometry.attributes.position!.count
      if (indexAttr) {
        if (src.detNegative) {
          for (let i = src.start; i < end; i += 3) {
            indices[iCursor++] = indexAttr.getX(i) + vBase
            indices[iCursor++] = indexAttr.getX(i + 2) + vBase
            indices[iCursor++] = indexAttr.getX(i + 1) + vBase
          }
        } else {
          for (let i = src.start; i < end; i++) indices[iCursor++] = indexAttr.getX(i) + vBase
        }
      } else if (src.detNegative) {
        for (let i = src.start; i < end; i += 3) {
          indices[iCursor++] = i + vBase
          indices[iCursor++] = i + 2 + vBase
          indices[iCursor++] = i + 1 + vBase
        }
      } else {
        for (let i = src.start; i < end; i++) indices[iCursor++] = i + vBase
      }
      _mat3.getNormalMatrix(src.matrix)
      for (let aIdx = 0; aIdx < attrs.length; aIdx++) {
        const spec = attrs[aIdx]!
        copyAttrFull(
          spec,
          src.geometry.attributes[spec.name]!,
          vCount,
          outArrays.get(spec.name)!,
          vBase,
          src.matrix.elements,
          _mat3.elements,
          src.detNegative,
        )
      }
      vBase += vCount
    } else {
      if (src.detNegative) {
        for (let i = src.start; i < end; i += 3) {
          indices[iCursor++] = vMap.get(indexAttr ? indexAttr.getX(i) : i)! + vBase
          indices[iCursor++] = vMap.get(indexAttr ? indexAttr.getX(i + 2) : i + 2)! + vBase
          indices[iCursor++] = vMap.get(indexAttr ? indexAttr.getX(i + 1) : i + 1)! + vBase
        }
      } else {
        for (let i = src.start; i < end; i += 3) {
          indices[iCursor++] = vMap.get(indexAttr ? indexAttr.getX(i) : i)! + vBase
          indices[iCursor++] = vMap.get(indexAttr ? indexAttr.getX(i + 1) : i + 1)! + vBase
          indices[iCursor++] = vMap.get(indexAttr ? indexAttr.getX(i + 2) : i + 2)! + vBase
        }
      }
      _mat3.getNormalMatrix(src.matrix)
      for (let aIdx = 0; aIdx < attrs.length; aIdx++) {
        const spec = attrs[aIdx]!
        const srcAttr = src.geometry.attributes[spec.name]!
        const dst = outArrays.get(spec.name)!
        let dstOff = vBase * spec.itemSize
        for (const v of vMap.keys()) {
          dstOff = writeVertexAttr(
            spec,
            srcAttr,
            v,
            dst,
            dstOff,
            src.matrix.elements,
            _mat3.elements,
            src.detNegative,
          )
        }
      }
      vBase += vMap.size
    }
  }

  for (const spec of attrs) {
    geo.setAttribute(spec.name, new BufferAttribute(outArrays.get(spec.name)!, spec.itemSize))
  }
  geo.setIndex(new BufferAttribute(indices, 1))
  inheritUvSpan(
    geo,
    sources.map((src) => src.spanned ?? src.geometry),
    bucket.material,
  )
  geo.computeBoundingBox()
  geo.computeBoundingSphere()

  const mesh = new Mesh(geo, bucket.material)
  mesh.name = bucket.gate ? 'phase6-baked-furniture' : 'phase6-baked-static'
  mesh.matrixAutoUpdate = false
  mesh.matrixWorldAutoUpdate = false
  mesh.frustumCulled = true
  mesh.castShadow = bucket.castShadow
  mesh.receiveShadow = bucket.receiveShadow
  mesh.layers.mask = bucket.layerMask
  mesh.renderOrder = bucket.renderOrder
  mesh.userData.pascalExport = 'strip'
  bindSurfaceDepth(mesh, bucket.material)
  return mesh
}

/** Vertices one source contributes, with the remap for a source that uses part of its geometry. */
export function measureSource(src: MergeSource): { verts: number; map: VertexMap } {
  if (src.fullGeometry) return { verts: src.geometry.attributes.position!.count, map: null }
  const index = src.geometry.index
  const map = new Map<number, number>()
  const end = src.start + src.count
  for (let i = src.start; i < end; i++) {
    const v = index ? index.getX(i) : i
    if (!map.has(v)) map.set(v, map.size)
  }
  return { verts: map.size, map }
}

export function flushBucket(
  bucket: MergeBucket,
  outMeshes: Mesh[],
  outSources?: MergeSource[][],
): { verts: number; tris: number } {
  let verts = 0
  let tris = 0
  let chunkSources: MergeSource[] = []
  let chunkMaps: VertexMap[] = []
  let chunkVerts = 0
  let chunkIndices = 0

  const emit = () => {
    if (!chunkSources.length) return
    outMeshes.push(buildMergedChunk(bucket, chunkSources, chunkVerts, chunkIndices, chunkMaps))
    outSources?.push(chunkSources)
    verts += chunkVerts
    tris += chunkIndices / 3
    chunkSources = []
    chunkMaps = []
    chunkVerts = 0
    chunkIndices = 0
  }

  for (let s = 0; s < bucket.sources.length; s++) {
    const src = bucket.sources[s]!
    const { verts: srcVerts, map: vMap } = measureSource(src)
    if (chunkVerts > 0 && chunkVerts + srcVerts > MAX_CHUNK_VERTS) emit()
    chunkSources.push(src)
    chunkMaps.push(vMap)
    chunkVerts += srcVerts
    chunkIndices += src.count
  }
  emit()
  return { verts, tris }
}

const _mat4 = new Matrix4()
const _box3 = new Box3()
const _mirrorScale = new Matrix4().makeScale(-1, 1, 1)

export type MaterialExt = Material & {
  transmission?: number
  transmissionNode?: unknown
  backdropNode?: unknown
  displacementMap?: unknown
  displacementScale?: number
  displacementBias?: number
  positionNode?: unknown
  vertexNode?: unknown
  isShaderMaterial?: boolean
}

export function displacementPad(mat: Material): number {
  const m = mat as MaterialExt
  if (!m.displacementMap) return 0
  return Math.abs(m.displacementScale ?? 1) + Math.abs(m.displacementBias ?? 0)
}

/** Displacement moves vertices along the local normal, so it must run before any world bake. */
export function isDisplaced(mat: Material): boolean {
  const m = mat as MaterialExt
  return (
    Boolean(m.displacementMap) && ((m.displacementScale ?? 1) !== 0 || Boolean(m.displacementBias))
  )
}

export function hasUniformUnitScale(matrix: Matrix4): boolean {
  const e = matrix.elements
  const sx = Math.hypot(e[0]!, e[1]!, e[2]!)
  const sy = Math.hypot(e[4]!, e[5]!, e[6]!)
  const sz = Math.hypot(e[8]!, e[9]!, e[10]!)
  return Math.abs(sx - 1) < 1e-3 && Math.abs(sy - 1) < 1e-3 && Math.abs(sz - 1) < 1e-3
}

/** Shares every GPU buffer of `geo` and narrows only the draw range. */
export function rangeProxyGeometry(
  geo: BufferGeometry,
  start: number,
  count: number,
  proxyGeometries?: BufferGeometry[],
): BufferGeometry {
  const subGeo = new BufferGeometry()
  subGeo.attributes = geo.attributes
  subGeo.index = geo.index
  subGeo.drawRange.start = start
  subGeo.drawRange.count = count
  subGeo.boundingBox = geo.boundingBox
  subGeo.boundingSphere = geo.boundingSphere
  proxyGeometries?.push(subGeo)
  return subGeo
}

export function makeSubGroupProxy(
  mesh: Mesh,
  liveGroups: BufferGeometry['groups'],
  proxyGeometries: BufferGeometry[],
): Mesh {
  const range = mesh.geometry.drawRange
  const subGeo = rangeProxyGeometry(mesh.geometry, range.start, range.count, proxyGeometries)
  subGeo.groups = liveGroups
  const proxy = new Mesh(subGeo, mesh.material)
  proxy.name = 'static-scene-multimat-live'
  proxy.matrixAutoUpdate = false
  proxy.matrixWorldAutoUpdate = false
  proxy.matrixWorld.copy(mesh.matrixWorld)
  proxy.matrix.copy(mesh.matrixWorld)
  proxy.castShadow = mesh.castShadow
  proxy.receiveShadow = mesh.receiveShadow
  proxy.layers.mask = mesh.layers.mask
  proxy.renderOrder = mesh.renderOrder
  proxy.frustumCulled = mesh.frustumCulled
  proxy.userData.pascalExport = 'strip'
  bindSurfaceDepth(proxy, mesh.material)
  return proxy
}

export function computeStaticWorldBounds(mesh: Mesh, mat?: Material | Material[]): Box3 | null {
  const geo = mesh.geometry
  if (!geo || !geo.attributes.position) return null
  if (!geo.boundingBox) geo.computeBoundingBox()
  if (!geo.boundingBox || geo.boundingBox.isEmpty()) return null
  const box = geo.boundingBox.clone().applyMatrix4(mesh.matrixWorld)
  let pad = 0
  if (Array.isArray(mat)) {
    for (let i = 0; i < mat.length; i++) pad = Math.max(pad, displacementPad(mat[i]!))
  } else if (mat) {
    pad = displacementPad(mat)
  }
  if (pad > 0) box.expandByScalar(pad)
  return box
}

export function buildInstancedGroup(
  geo: BufferGeometry,
  mat: Material,
  matrices: readonly Matrix4[],
  flags: {
    castShadow: boolean
    receiveShadow: boolean
    layerMask: number
    renderOrder: number
    mirrored: boolean
  },
  range?: { start: number; count: number },
  proxyGeometries?: BufferGeometry[],
): CullableMesh {
  const targetGeo = range ? rangeProxyGeometry(geo, range.start, range.count, proxyGeometries) : geo
  const inst = new InstancedMesh(targetGeo, mat, matrices.length)
  inst.name = 'static-scene-instanced'
  inst.instanceMatrix.setUsage(StaticDrawUsage)
  if (flags.mirrored) {
    inst.scale.x = -1
    inst.updateMatrix()
    inst.matrixWorld.copy(inst.matrix)
  }
  inst.matrixAutoUpdate = false
  inst.matrixWorldAutoUpdate = false
  inst.castShadow = flags.castShadow
  inst.receiveShadow = flags.receiveShadow
  inst.layers.mask = flags.layerMask
  inst.renderOrder = flags.renderOrder
  inst.frustumCulled = true
  inst.userData.pascalExport = 'strip'
  bindSurfaceDepth(inst, mat)

  if (!geo.boundingBox) geo.computeBoundingBox()
  const worldBounds = new Box3()
  for (let k = 0; k < matrices.length; k++) {
    const world = matrices[k]!
    if (flags.mirrored) {
      _mat4.multiplyMatrices(_mirrorScale, world)
      inst.setMatrixAt(k, _mat4)
    } else {
      inst.setMatrixAt(k, world)
    }
    if (geo.boundingBox) {
      _box3.copy(geo.boundingBox).applyMatrix4(world)
      worldBounds.union(_box3)
    }
  }
  const pad = displacementPad(mat)
  if (pad > 0) worldBounds.expandByScalar(pad)
  inst.instanceMatrix.needsUpdate = true
  inst.computeBoundingBox()
  inst.computeBoundingSphere()
  return { mesh: inst, worldBounds, gate: null }
}

export function classifyMaterial(
  mat: Material | undefined,
  allowDisplacement: boolean,
): 'ok' | 'transparent' | 'glass' | 'disp' | 'posNode' | 'other' {
  if (!mat || mat.visible === false) return 'other'
  const m = mat as MaterialExt
  if (
    mat.transparent ||
    mat.opacity < 1 ||
    (m.transmission ?? 0) > 0 ||
    m.transmissionNode ||
    m.backdropNode
  ) {
    return 'transparent'
  }
  if (mat.userData?.isGlass || mat.userData?.isOpeningGlass) return 'glass'
  if (m.positionNode || m.vertexNode) return 'posNode'
  if (m.displacementMap && !allowDisplacement) return 'disp'
  if (
    mat.clippingPlanes?.length ||
    m.isShaderMaterial ||
    mat.onBeforeCompile !== Material.prototype.onBeforeCompile ||
    mat.onBeforeRender !== Material.prototype.onBeforeRender ||
    mat.userData?.isWaterReflector ||
    mat.userData?.editorHighlight
  ) {
    return 'other'
  }
  return 'ok'
}
