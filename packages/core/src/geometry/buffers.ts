import type { GeometryBounds, PlainGeometryResult, PlainMeshPart } from './types'

function attributes(part: PlainMeshPart) {
  return [
    part.positions,
    part.normals,
    part.colors,
    part.uvs,
    part.uvs2,
    part.indices,
    part.localMatrix,
    part.instanceMatrices,
    part.instanceColors,
  ].filter((value) => value !== undefined)
}

/**
 * Collects unique buffers without transferring them. Transfer consumes the result: never
 * transfer a cached result. Clone it first if any consumer still owns its buffers.
 */
export function collectGeometryTransferables(result: PlainGeometryResult): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>()
  for (const part of result.parts) {
    for (const attribute of attributes(part)) {
      if (!(attribute.buffer instanceof ArrayBuffer))
        throw new Error('Geometry buffers must be transferable ArrayBuffers')
      // Constructing a view also rejects already detached buffers (even zero-length ones).
      new Uint8Array(attribute.buffer, 0, 0)
      buffers.add(attribute.buffer)
    }
  }
  return [...buffers]
}

/** Independent buffers and metadata, safe to transfer while the source remains cached. */
export function cloneGeometryResult(result: PlainGeometryResult): PlainGeometryResult {
  validateGeometryResult(result)
  return structuredClone(result)
}

function point(part: PlainMeshPart, offset: number, instance = 0): [number, number, number] {
  let x = part.positions[offset]!,
    y = part.positions[offset + 1]!,
    z = part.positions[offset + 2]!
  const im = part.instanceMatrices
  if (im) {
    const i = instance * 16
    const px = im[i]! * x + im[i + 4]! * y + im[i + 8]! * z + im[i + 12]!
    const py = im[i + 1]! * x + im[i + 5]! * y + im[i + 9]! * z + im[i + 13]!
    z = im[i + 2]! * x + im[i + 6]! * y + im[i + 10]! * z + im[i + 14]!
    x = px
    y = py
  }
  const m = part.localMatrix
  return m
    ? [
        m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
        m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
        m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
      ]
    : [x, y, z]
}

export function geometryBounds(parts: readonly PlainMeshPart[]): GeometryBounds {
  const bounds: [number, number, number, number, number, number] = [
    Infinity,
    Infinity,
    Infinity,
    -Infinity,
    -Infinity,
    -Infinity,
  ]
  let count = 0
  for (const part of parts) {
    for (
      let instance = 0;
      instance < (part.instanceMatrices ? part.instanceMatrices.length / 16 : 1);
      instance++
    )
      for (let offset = 0; offset < part.positions.length; offset += 3) {
        const position = point(part, offset, instance)
        for (let axis = 0; axis < 3; axis++) {
          bounds[axis] = Math.min(bounds[axis]!, position[axis]!)
          bounds[axis + 3] = Math.max(bounds[axis + 3]!, position[axis]!)
        }
        count++
      }
  }
  return count ? bounds : [0, 0, 0, 0, 0, 0]
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Invalid plain geometry: ${message}`)
}
function finite(values: ArrayLike<number>) {
  for (let i = 0; i < values.length; i++) check(Number.isFinite(values[i]), 'non-finite number')
}
function boundsValid(bounds: GeometryBounds) {
  check(bounds.length === 6, 'bounds need six coordinates')
  finite(bounds)
  for (let axis = 0; axis < 3; axis++) check(bounds[axis]! <= bounds[axis + 3]!, 'inverted bounds')
}
function contains(bounds: GeometryBounds, position: ArrayLike<number>) {
  for (let axis = 0; axis < 3; axis++) {
    const value = position[axis]!
    const tolerance = 1e-6 * Math.max(1, Math.abs(value))
    check(
      Number.isFinite(value) &&
        value >= bounds[axis]! - tolerance &&
        value <= bounds[axis + 3]! + tolerance,
      'bounds do not contain positions',
    )
  }
}

/** Throws on malformed buffers, ranges or bounds; accepts indexed and non-indexed triangles. */
export function validateGeometryResult(result: PlainGeometryResult): void {
  check(['low', 'medium', 'high'].includes(result.detail), 'unknown detail')
  check(
    typeof result.geometryHash === 'string' && result.geometryHash.length > 0,
    'missing geometry hash',
  )
  check(typeof result.depsVersion === 'string', 'missing dependency version')
  check(
    result.previewGeneration === undefined ||
      (Number.isSafeInteger(result.previewGeneration) && result.previewGeneration >= 0),
    'invalid preview generation',
  )
  boundsValid(result.bounds)
  const slots = new Set<string>()
  for (const slot of result.materialSlots) {
    check(
      typeof slot.slotId === 'string' && slot.slotId.length > 0 && !slots.has(slot.slotId),
      'duplicate or empty material slot',
    )
    slots.add(slot.slotId)
    check(
      slot.mutable === undefined || typeof slot.mutable === 'boolean',
      'invalid material mutable flag',
    )
    if (slot.default) {
      check(typeof slot.default.color === 'string', 'invalid material color')
      for (const value of [
        slot.default.metalness,
        slot.default.roughness,
        slot.default.opacity ?? 1,
      ]) {
        check(Number.isFinite(value) && value >= 0 && value <= 1, 'invalid material parameter')
      }
    }
  }
  const ids = new Set<string>()
  const parents = new Map<string, string | undefined>()
  for (const group of result.groups ?? []) {
    check(
      typeof group.id === 'string' && group.id.length > 0 && !ids.has(group.id),
      'duplicate or empty group ID',
    )
    ids.add(group.id)
    parents.set(group.id, group.parentId)
    check(group.matrix.length === 16, 'group matrix must have 16 entries')
    finite(group.matrix)
    check(
      group.matrix[3] === 0 &&
        group.matrix[7] === 0 &&
        group.matrix[11] === 0 &&
        group.matrix[15] === 1,
      'group matrix must be affine',
    )
    if (group.rotation) {
      check(group.rotation.length === 3, 'group rotation must have three entries')
      finite(group.rotation)
    }
  }
  for (const part of result.parts) parents.set(part.partId, part.parentId)
  for (const id of parents.keys()) {
    const seen = new Set([id])
    let parent = parents.get(id)
    while (parent !== undefined) {
      check(parents.has(parent), 'unknown parent')
      check(!seen.has(parent), 'cyclic hierarchy')
      seen.add(parent)
      parent = parents.get(parent)
    }
  }
  for (const part of result.parts) {
    check(
      typeof part.partId === 'string' && part.partId.length > 0 && !ids.has(part.partId),
      'duplicate or empty part ID',
    )
    ids.add(part.partId)
    check(slots.has(part.materialSlot), 'undeclared material slot')
    check(
      part.positions instanceof Float32Array && part.positions.length % 3 === 0,
      'positions must be XYZ Float32Array',
    )
    check(
      part.normals instanceof Float32Array && part.normals.length === part.positions.length,
      'normal count must match positions',
    )
    const vertices = part.positions.length / 3
    check(
      part.colors === undefined ||
        (part.colors instanceof Float32Array && part.colors.length === part.positions.length),
      'color count must match positions',
    )
    for (const uv of [part.uvs, part.uvs2])
      check(
        uv === undefined || (uv instanceof Float32Array && uv.length === vertices * 2),
        'UV count must match positions',
      )
    if (part.indices !== undefined) {
      check(
        part.indices instanceof Uint16Array || part.indices instanceof Uint32Array,
        'invalid index type',
      )
      for (const index of part.indices) check(index < vertices, 'index outside positions')
    }
    const drawCount = part.indices?.length ?? vertices
    check(drawCount % 3 === 0, 'incomplete triangle')
    for (const range of part.pickRanges ?? []) {
      check(
        Number.isSafeInteger(range.start) &&
          Number.isSafeInteger(range.count) &&
          range.start >= 0 &&
          range.count > 0 &&
          range.start % 3 === 0 &&
          range.count % 3 === 0 &&
          range.start + range.count <= drawCount,
        'pick range outside triangles',
      )
      check(typeof range.subId === 'string' && range.subId.length > 0, 'missing pick sub-ID')
    }
    if (part.instanceMatrices) {
      check(
        (part.instanceMatrices instanceof Float32Array ||
          part.instanceMatrices instanceof Float64Array) &&
          part.instanceMatrices.length % 16 === 0,
        'invalid instance matrices',
      )
      for (let i = 0; i < part.instanceMatrices.length; i += 16)
        check(
          part.instanceMatrices[i + 3] === 0 &&
            part.instanceMatrices[i + 7] === 0 &&
            part.instanceMatrices[i + 11] === 0 &&
            part.instanceMatrices[i + 15] === 1,
          'instance matrix must be affine',
        )
    }
    if (part.instanceKeys)
      check(
        !!part.instanceMatrices &&
          part.instanceKeys.length === part.instanceMatrices.length / 16 &&
          part.instanceKeys.every((key) => typeof key === 'string' && key.length > 0),
        'invalid instance keys',
      )
    if (part.instanceColors)
      check(
        part.instanceColors instanceof Float32Array &&
          part.instanceColors.length === ((part.instanceMatrices?.length ?? 0) / 16) * 3,
        'invalid instance colors',
      )
    if (part.localMatrix) {
      check(
        part.localMatrix instanceof Float64Array && part.localMatrix.length === 16,
        'matrix must have 16 Float64 entries',
      )
      check(
        part.localMatrix[3] === 0 &&
          part.localMatrix[7] === 0 &&
          part.localMatrix[11] === 0 &&
          part.localMatrix[15] === 1,
        'matrix must be affine',
      )
    }
    check(
      part.bufferHash === undefined ||
        (typeof part.bufferHash === 'string' && part.bufferHash.length > 0),
      'invalid buffer hash',
    )
    check(
      part.side === undefined ||
        part.side === 'front' ||
        part.side === 'back' ||
        part.side === 'double',
      'invalid side',
    )
    for (const flag of [
      part.castShadow,
      part.receiveShadow,
      part.occluder,
      part.visible,
      part.mutable,
    ])
      check(flag === undefined || typeof flag === 'boolean', 'invalid mesh flag')
    check(
      part.renderOrder === undefined || Number.isFinite(part.renderOrder),
      'invalid render order',
    )
    for (const attribute of attributes(part)) finite(attribute)
    boundsValid(part.bounds)
    for (let offset = 0; offset < part.positions.length; offset += 3) {
      contains(part.bounds, part.positions.subarray(offset, offset + 3))
      for (
        let instance = 0;
        instance < (part.instanceMatrices ? part.instanceMatrices.length / 16 : 1);
        instance++
      )
        contains(result.bounds, point(part, offset, instance))
    }
  }
  collectGeometryTransferables(result)
}

export function geometryBufferHash(part: PlainMeshPart): string {
  // Two independent 32-bit streams avoid allocating JSON for large imported buffers.
  let a = 0x811c9dc5,
    b = 0x9e3779b9
  for (const array of [
    part.positions,
    part.normals,
    part.colors,
    part.uvs,
    part.uvs2,
    part.indices,
  ]) {
    const tag = array ? (array.BYTES_PER_ELEMENT << 1) | 1 : 0
    a = Math.imul(a ^ tag, 0x01000193)
    b = Math.imul(b ^ tag, 0x85ebca6b)
    const byteLength = array?.byteLength ?? 0
    a = Math.imul(a ^ byteLength, 0x01000193)
    b = Math.imul(b ^ byteLength, 0x85ebca6b)
    if (!array) continue
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
    for (const value of bytes) {
      a = Math.imul(a ^ value, 0x01000193)
      b = Math.imul(b ^ value, 0x85ebca6b)
    }
  }
  return `${a >>> 0}:${b >>> 0}`
}
