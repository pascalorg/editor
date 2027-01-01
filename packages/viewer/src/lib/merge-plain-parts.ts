import {
  type GeometryDetail,
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryGroup,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import {
  BackSide,
  type BufferGeometry,
  DoubleSide,
  Matrix3,
  Matrix4,
  type Mesh,
  type Object3D,
  Vector3,
} from 'three'

export interface MergePlainPartSpec {
  slotId: string
  /** Local identity of this mesh within a merged part. Does not split the draw. */
  pickSubId?: string
  /** Optional part name override (e.g. `opening-casing`); also keys merge buckets when set. */
  name?: string
  /** Optional `userData.slotId` override (`null` marks an unpaintable accent/reveal part). */
  paintSlotId?: string | null
  surfaceRole?: string
  ifcRole?: string
  occluder?: boolean
  side?: PlainMeshPart['side']
  metadata?: Record<string, JsonValue>
}

export interface MergePlainTreeOptions {
  builderId: string
  builderVersion?: number
  detail: GeometryDetail
  depsVersion: string
  previewGeneration?: number
  /** Material slot catalog keyed by `slotId`. Only slots used by emitted parts are included. */
  materialSlots: ReadonlyMap<string, MaterialSlotDescriptor>
  /** Return `true` to keep a non-root `Object3D` (non-Mesh) as an independent group (e.g. moving leaf/sash). */
  preserveGroup?: (object: Object3D) => boolean
  /** Classify a draft mesh into its slot + part metadata, or return `null` to skip it. */
  classifyMesh: (mesh: Mesh) => MergePlainPartSpec | null
  /** Optional hash-only inputs that affect topology/semantics beyond buffers & groups. */
  extraHash?: JsonValue
  /** Dispose non-shared draft geometries when done (default `true`). */
  disposeDraft?: boolean
}

const IDENTITY_ELEMENTS = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const

function isIdentityMatrix(matrix: Matrix4): boolean {
  const e = matrix.elements
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs(e[i]! - IDENTITY_ELEMENTS[i]!) > 1e-7) return false
  }
  return true
}

function quantize(value: number): number {
  const rounded = Math.round(value * 1e6)
  return rounded === 0 ? 0 : rounded
}

function quantizeArray(values: ArrayLike<number>): number[] {
  const out = new Array<number>(values.length)
  for (let i = 0; i < values.length; i += 1) out[i] = quantize(values[i]!)
  return out
}

function sideOfMesh(mesh: Mesh, override?: PlainMeshPart['side']): PlainMeshPart['side'] {
  if (override) return override
  const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
  if (material?.side === BackSide) return 'back'
  if (material?.side === DoubleSide) return 'double'
  return 'front'
}

type BucketItem = {
  pickSubId?: string
  mesh: Mesh
  relMatrix: Matrix4
  normalMatrix: Matrix3
  flipped: boolean
}

type MergeBucket = {
  ownerGroupId: string
  ownerWorldMatrix: Matrix4
  spec: MergePlainPartSpec
  side: PlainMeshPart['side']
  castShadow: boolean
  receiveShadow: boolean
  visible: boolean
  renderOrder: number
  items: BucketItem[]
}

function localMatrixRelativeTo(object: Object3D, ancestor: Object3D): Matrix4 {
  if (object.parent === ancestor) return object.matrix.clone()
  const chain: Object3D[] = []
  let current: Object3D | null = object
  while (current && current !== ancestor) {
    chain.push(current)
    current = current.parent
  }
  const result = new Matrix4()
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    result.multiply(chain[i]!.matrix)
  }
  return result
}

const tempPos = new Vector3()
const tempNorm = new Vector3()

function mergeBucketToPart(bucket: MergeBucket, partId: string): PlainMeshPart | null {
  let totalVertices = 0
  let totalIndices = 0
  let hasUv = false
  let hasUv2 = false
  let hasColor = false

  const prepared: Array<{
    item: BucketItem
    geometry: BufferGeometry
    vertexCount: number
    indexCount: number
  }> = []

  for (const item of bucket.items) {
    const geometry = item.mesh.geometry
    const pos = geometry?.getAttribute('position')
    if (!pos || pos.count === 0) continue
    const idx = geometry.getIndex()
    const indexCount = idx ? idx.count : pos.count
    if (indexCount < 3 || indexCount % 3 !== 0) continue
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
    if (geometry.getAttribute('uv')) hasUv = true
    if (geometry.getAttribute('uv2')) hasUv2 = true
    if (geometry.getAttribute('color')) hasColor = true
    prepared.push({ item, geometry, vertexCount: pos.count, indexCount })
    totalVertices += pos.count
    totalIndices += indexCount
  }

  if (totalVertices === 0 || totalIndices === 0) return null

  const positions = new Float32Array(totalVertices * 3)
  const normals = new Float32Array(totalVertices * 3)
  const uvs = hasUv ? new Float32Array(totalVertices * 2) : undefined
  const uvs2 = hasUv2 ? new Float32Array(totalVertices * 2) : undefined
  const colors = hasColor ? new Float32Array(totalVertices * 3) : undefined
  const indices =
    totalVertices > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices)

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY

  const pickRanges: { start: number; count: number; subId: string }[] = []
  let vertexCursor = 0
  let indexCursor = 0

  for (const { item, geometry, vertexCount, indexCount } of prepared) {
    if (item.pickSubId)
      pickRanges.push({ start: indexCursor, count: indexCount, subId: item.pickSubId })
    const posAttr = geometry.getAttribute('position')!
    const normAttr = geometry.getAttribute('normal')!
    const uvAttr = geometry.getAttribute('uv')
    const uv2Attr = geometry.getAttribute('uv2')
    const colorAttr = geometry.getAttribute('color')
    const idxAttr = geometry.getIndex()

    for (let v = 0; v < vertexCount; v += 1) {
      tempPos.fromBufferAttribute(posAttr, v).applyMatrix4(item.relMatrix)
      const px = tempPos.x === 0 ? 0 : tempPos.x
      const py = tempPos.y === 0 ? 0 : tempPos.y
      const pz = tempPos.z === 0 ? 0 : tempPos.z
      const out3 = (vertexCursor + v) * 3
      positions[out3] = px
      positions[out3 + 1] = py
      positions[out3 + 2] = pz
      if (px < minX) minX = px
      if (py < minY) minY = py
      if (pz < minZ) minZ = pz
      if (px > maxX) maxX = px
      if (py > maxY) maxY = py
      if (pz > maxZ) maxZ = pz

      tempNorm.fromBufferAttribute(normAttr, v).applyMatrix3(item.normalMatrix)
      const nLen = tempNorm.length()
      if (nLen > 1e-12) {
        tempNorm.divideScalar(nLen)
      } else {
        tempNorm.set(0, 1, 0)
      }
      normals[out3] = tempNorm.x === 0 ? 0 : tempNorm.x
      normals[out3 + 1] = tempNorm.y === 0 ? 0 : tempNorm.y
      normals[out3 + 2] = tempNorm.z === 0 ? 0 : tempNorm.z

      if (uvs) {
        const out2 = (vertexCursor + v) * 2
        if (uvAttr) {
          const u = uvAttr.getX(v)
          const w = uvAttr.getY(v)
          uvs[out2] = u === 0 ? 0 : u
          uvs[out2 + 1] = w === 0 ? 0 : w
        }
      }
      if (uvs2) {
        const out2 = (vertexCursor + v) * 2
        if (uv2Attr) {
          const u = uv2Attr.getX(v)
          const w = uv2Attr.getY(v)
          uvs2[out2] = u === 0 ? 0 : u
          uvs2[out2 + 1] = w === 0 ? 0 : w
        } else if (uvAttr) {
          const u = uvAttr.getX(v)
          const w = uvAttr.getY(v)
          uvs2[out2] = u === 0 ? 0 : u
          uvs2[out2 + 1] = w === 0 ? 0 : w
        }
      }
      if (colors && colorAttr) {
        colors[out3] = colorAttr.getX(v)
        colors[out3 + 1] = colorAttr.getY(v)
        colors[out3 + 2] = colorAttr.getZ(v)
      }
    }

    if (idxAttr) {
      for (let i = 0; i < indexCount; i += 3) {
        const a = vertexCursor + idxAttr.getX(i)
        const b = vertexCursor + idxAttr.getX(i + 1)
        const c = vertexCursor + idxAttr.getX(i + 2)
        if (item.flipped) {
          indices[indexCursor++] = a
          indices[indexCursor++] = c
          indices[indexCursor++] = b
        } else {
          indices[indexCursor++] = a
          indices[indexCursor++] = b
          indices[indexCursor++] = c
        }
      }
    } else {
      for (let i = 0; i < indexCount; i += 3) {
        const a = vertexCursor + i
        const b = vertexCursor + i + 1
        const c = vertexCursor + i + 2
        if (item.flipped) {
          indices[indexCursor++] = a
          indices[indexCursor++] = c
          indices[indexCursor++] = b
        } else {
          indices[indexCursor++] = a
          indices[indexCursor++] = b
          indices[indexCursor++] = c
        }
      }
    }

    vertexCursor += vertexCount
  }

  const metadata: Record<string, JsonValue> = {
    ...(bucket.spec.metadata ?? {}),
  }
  if (bucket.spec.paintSlotId !== undefined) {
    metadata.slotId = bucket.spec.paintSlotId
  }

  const localMatrix = isIdentityMatrix(bucket.ownerWorldMatrix)
    ? undefined
    : new Float64Array(bucket.ownerWorldMatrix.elements)

  const part: PlainMeshPart = {
    partId,
    name: bucket.spec.name ?? partId,
    parentId: bucket.ownerGroupId,
    materialSlot: bucket.spec.slotId,
    surfaceRole: bucket.spec.surfaceRole,
    ifcRole: bucket.spec.ifcRole,
    positions,
    normals,
    uvs,
    uvs2,
    colors,
    indices,
    localMatrix,
    bounds: [minX, minY, minZ, maxX, maxY, maxZ],
    metadata,
    visible: bucket.visible,
    renderOrder: bucket.renderOrder,
    castShadow: bucket.castShadow,
    receiveShadow: bucket.receiveShadow,
    occluder: bucket.spec.occluder,
    side: bucket.side,
  }
  if (pickRanges.length) part.pickRanges = pickRanges
  part.bufferHash = geometryBufferHash(part)
  return part
}

/**
 * Merges a draft Three.js hierarchy into compact, indexed `PlainMeshPart`s grouped by
 * preserved semantic ancestor groups (e.g. animated door leaves / window sashes) and
 * material slots. All transient non-shared draft geometries are disposed before returning.
 */
export function mergePlainTree(
  root: Object3D,
  options: MergePlainTreeOptions,
): PlainGeometryResult {
  const disposeDraft = options.disposeDraft ?? true
  const transientGeometries = new Set<BufferGeometry>()
  const groups: PlainGeometryGroup[] = [
    {
      id: 'root',
      name: root.name || '',
      matrix: [...IDENTITY_ELEMENTS],
      rotation: [0, 0, 0],
      visible: root.visible,
      metadata: {},
    },
  ]
  const buckets = new Map<string, MergeBucket>()
  const usedSlots = new Set<string>()

  root.position.set(0, 0, 0)
  root.rotation.set(0, 0, 0)
  root.scale.set(1, 1, 1)
  root.updateMatrixWorld(true)

  let nextGroupIndex = 0

  const walk = (
    object: Object3D,
    ownerGroupId: string,
    ownerGroup: Object3D,
    ancestorVisible: boolean,
  ) => {
    const isMesh = (object as Mesh).isMesh === true
    if (isMesh) {
      const mesh = object as Mesh
      if (mesh.geometry && !mesh.geometry.userData?.shared) {
        transientGeometries.add(mesh.geometry)
      }
      const spec = options.classifyMesh(mesh)
      if (spec) {
        const side = sideOfMesh(mesh, spec.side)
        const visible = ancestorVisible && mesh.visible !== false
        const bucketKey = [
          ownerGroupId,
          spec.slotId,
          spec.name ?? '',
          spec.paintSlotId === undefined ? '' : String(spec.paintSlotId),
          side ?? 'front',
          mesh.castShadow ? '1' : '0',
          mesh.receiveShadow ? '1' : '0',
          visible ? '1' : '0',
          mesh.renderOrder,
          spec.metadata ? JSON.stringify(spec.metadata) : '',
        ].join('|')
        let bucket = buckets.get(bucketKey)
        if (!bucket) {
          bucket = {
            ownerGroupId,
            ownerWorldMatrix: ownerGroup.matrixWorld.clone(),
            spec,
            side,
            castShadow: mesh.castShadow,
            receiveShadow: mesh.receiveShadow,
            visible,
            renderOrder: mesh.renderOrder,
            items: [],
          }
          buckets.set(bucketKey, bucket)
        }
        const relMatrix = localMatrixRelativeTo(mesh, ownerGroup)
        const normalMatrix = new Matrix3().getNormalMatrix(relMatrix)
        bucket.items.push({
          pickSubId: spec.pickSubId,
          mesh,
          relMatrix,
          normalMatrix,
          flipped: relMatrix.determinant() < 0,
        })
      }
      for (const child of mesh.children) {
        walk(child, ownerGroupId, ownerGroup, ancestorVisible && mesh.visible !== false)
      }
      return
    }

    let nextOwnerId = ownerGroupId
    let nextOwner = ownerGroup
    let nextVisible = ancestorVisible && object.visible !== false

    if (object !== root && options.preserveGroup?.(object)) {
      const id = object.name
        ? `group:${object.name}:${nextGroupIndex++}`
        : `group:${nextGroupIndex++}`
      const relMatrix = localMatrixRelativeTo(object, ownerGroup)
      const directChild = object.parent === ownerGroup
      const metadata = structuredClone(object.userData ?? {}) as Record<string, JsonValue>
      groups.push({
        id,
        parentId: ownerGroupId,
        name: object.name || '',
        matrix: [...relMatrix.elements],
        rotation:
          directChild && object.rotation.order === 'XYZ'
            ? [object.rotation.x, object.rotation.y, object.rotation.z]
            : undefined,
        metadata,
        visible: object.visible,
      })
      nextOwnerId = id
      nextOwner = object
      nextVisible = true
    }

    for (const child of object.children) {
      walk(child, nextOwnerId, nextOwner, nextVisible)
    }
  }

  try {
    for (const child of root.children) {
      walk(child, 'root', root, root.visible !== false)
    }

    const parts: PlainMeshPart[] = []
    let partIndex = 0
    for (const bucket of buckets.values()) {
      const partId = `${bucket.ownerGroupId}:${bucket.spec.slotId}:${partIndex++}`
      const part = mergeBucketToPart(bucket, partId)
      if (!part) continue
      parts.push(part)
      usedSlots.add(part.materialSlot)
    }

    const materialSlots: MaterialSlotDescriptor[] = []
    for (const slotId of usedSlots) {
      const descriptor = options.materialSlots.get(slotId)
      if (!descriptor) {
        throw new Error(`mergePlainTree(${options.builderId}): missing material slot "${slotId}"`)
      }
      materialSlots.push(structuredClone(descriptor))
    }

    const shapeHashPayload = {
      groups: groups.map((group) => ({
        id: group.id,
        parentId: group.parentId ?? null,
        name: group.name,
        visible: group.visible ?? true,
        matrix: quantizeArray(group.matrix),
        rotation: group.rotation ? quantizeArray(group.rotation) : null,
        metadata: group.metadata ?? null,
      })),
      parts: parts.map((part) => ({
        buffers: part.bufferHash!,
        ...(part.pickRanges ? { pickRanges: part.pickRanges } : {}),
        materialSlot: part.materialSlot,
        parentId: part.parentId ?? null,
        name: part.name ?? null,
        visible: part.visible ?? true,
        side: part.side ?? 'front',
        castShadow: part.castShadow ?? false,
        receiveShadow: part.receiveShadow ?? false,
        matrix: part.localMatrix ? quantizeArray(part.localMatrix) : null,
      })),
      ...(options.extraHash !== undefined ? { extra: options.extraHash } : {}),
    }

    return {
      parts,
      groups,
      materialSlots,
      bounds: geometryBounds(parts),
      geometryHash: geometryHash({
        builderId: options.builderId,
        builderVersion: options.builderVersion ?? 1,
        detail: options.detail,
        geometry: shapeHashPayload,
      }),
      detail: options.detail,
      depsVersion: options.depsVersion,
      previewGeneration: options.previewGeneration,
    }
  } finally {
    if (disposeDraft) {
      for (const geometry of transientGeometries) geometry.dispose()
    }
  }
}
