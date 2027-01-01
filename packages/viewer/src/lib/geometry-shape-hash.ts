import type { BufferAttribute, BufferGeometry, InterleavedBufferAttribute } from 'three'

const FNV_OFFSET_A = 0x811c9dc5
const FNV_PRIME_A = 0x01000193
const FNV_OFFSET_B = 0x9e3779b9
const FNV_PRIME_B = 0x85ebca6b

const floatScratch = new Float32Array(1)
const uint32Scratch = new Uint32Array(floatScratch.buffer)

type CachedShapeHash = {
  version: string
  hash: string
}

const hashCache = new WeakMap<BufferGeometry, CachedShapeHash>()
const bufferObjectIds = new WeakMap<object, number>()
let nextBufferObjectId = 0

function bufferObjectId(obj: object | null | undefined): number {
  if (!obj) return 0
  let id = bufferObjectIds.get(obj)
  if (id === undefined) {
    id = ++nextBufferObjectId
    bufferObjectIds.set(obj, id)
  }
  return id
}

function attributeIdentity(attribute: BufferAttribute | InterleavedBufferAttribute): string {
  const interleaved = attribute as InterleavedBufferAttribute & {
    isInterleavedBufferAttribute?: boolean
  }
  const backing = interleaved.isInterleavedBufferAttribute
    ? bufferObjectId(interleaved.data)
    : bufferObjectId((attribute as BufferAttribute).array)
  return `${bufferObjectId(attribute)}:${backing}`
}

function attributeVersion(attribute: BufferAttribute | InterleavedBufferAttribute): number {
  const interleaved = attribute as InterleavedBufferAttribute & {
    isInterleavedBufferAttribute?: boolean
  }
  if (interleaved.isInterleavedBufferAttribute) return interleaved.data?.version ?? -1
  return (attribute as BufferAttribute).version ?? -1
}

function versionSignature(geometry: BufferGeometry): string {
  const placeholder = geometry.userData?.placeholder === true ? '1' : '0'
  const drawRange = `${geometry.drawRange.start}:${geometry.drawRange.count}`
  const names = Object.keys(geometry.attributes).sort()
  const attrs = names
    .map((name) => {
      const attr = geometry.attributes[name]!
      return `${name}:${attributeIdentity(attr)}:${attributeVersion(attr)}:${attr.count}:${attr.itemSize}:${attr.normalized ? 1 : 0}`
    })
    .join(',')
  const index = geometry.index
    ? `${attributeIdentity(geometry.index)}:${attributeVersion(geometry.index)}:${geometry.index.count}`
    : ''
  const groups = geometry.groups.length
    ? geometry.groups
        .map((group) => `${group.start},${group.count},${group.materialIndex ?? 0}`)
        .join(';')
    : ''
  return `${placeholder}|${drawRange}|${attrs}|${index}|${groups}`
}

/**
 * A product only carries bits upwards: without the shifts the sign of a number would touch the top
 * bit alone, and an even number of changed signs, as in a shape turned halfway round, none at all.
 */
function mix32(state: { a: number; b: number }, value: number): void {
  const a = Math.imul(state.a ^ value, FNV_PRIME_A)
  const b = Math.imul(state.b ^ value, FNV_PRIME_B)
  state.a = a ^ (a >>> 15)
  state.b = b ^ (b >>> 13)
}

function mixString(state: { a: number; b: number }, text: string): void {
  mix32(state, text.length)
  for (let i = 0; i < text.length; i++) mix32(state, text.charCodeAt(i))
}

function mixTypedArray(
  state: { a: number; b: number },
  array: ArrayLike<number> & {
    buffer?: ArrayBufferLike
    byteOffset?: number
    byteLength?: number
    BYTES_PER_ELEMENT?: number
  },
): void {
  const ctorName = array.constructor?.name ?? 'Array'
  mixString(state, ctorName)
  mix32(state, array.length)
  if (
    array.buffer instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && array.buffer instanceof SharedArrayBuffer)
  ) {
    const byteOffset = array.byteOffset ?? 0
    const byteLength = array.byteLength ?? array.length * (array.BYTES_PER_ELEMENT ?? 4)
    mix32(state, byteLength)
    const isFloat32 = array instanceof Float32Array
    if (isFloat32 && (byteOffset & 3) === 0 && (byteLength & 3) === 0) {
      const words = new Uint32Array(array.buffer, byteOffset, byteLength >>> 2)
      for (let i = 0; i < words.length; i++) {
        let word = words[i]!
        // Canonicalize -0.0 to +0.0 so numerically equal vertices hash identically.
        if (word === 0x80000000) word = 0
        mix32(state, word)
      }
      return
    }
    if ((byteOffset & 3) === 0) {
      const wordCount = byteLength >>> 2
      const words = new Uint32Array(array.buffer, byteOffset, wordCount)
      for (let i = 0; i < wordCount; i++) mix32(state, words[i]!)
      const tailStart = wordCount << 2
      if (tailStart < byteLength) {
        const bytes = new Uint8Array(array.buffer, byteOffset + tailStart, byteLength - tailStart)
        for (let i = 0; i < bytes.length; i++) mix32(state, bytes[i]!)
      }
      return
    }
    const bytes = new Uint8Array(array.buffer, byteOffset, byteLength)
    for (let i = 0; i < bytes.length; i++) mix32(state, bytes[i]!)
    return
  }
  for (let i = 0; i < array.length; i++) {
    floatScratch[0] = array[i]!
    let word = uint32Scratch[0]!
    if (word === 0x80000000) word = 0
    mix32(state, word)
  }
}

function mixAttribute(
  state: { a: number; b: number },
  name: string,
  attribute: BufferAttribute | InterleavedBufferAttribute,
): void {
  mixString(state, name)
  mix32(state, attribute.itemSize)
  mix32(state, attribute.normalized ? 1 : 0)
  mix32(state, attribute.count)
  const interleaved = attribute as InterleavedBufferAttribute & {
    isInterleavedBufferAttribute?: boolean
  }
  if (interleaved.isInterleavedBufferAttribute) {
    mix32(state, 1)
    for (let i = 0; i < attribute.count; i++) {
      for (let c = 0; c < attribute.itemSize; c++) {
        floatScratch[0] = attribute.getComponent(i, c)
        let word = uint32Scratch[0]!
        if (word === 0x80000000) word = 0
        mix32(state, word)
      }
    }
    return
  }
  mix32(state, 0)
  mixTypedArray(state, (attribute as BufferAttribute).array)
}

/**
 * Content hash of a BufferGeometry's attributes, index, groups, draw range, and
 * placeholder flag. Cached per geometry and invalidated when any attribute or
 * index identity, backing buffer, or version changes.
 */
export function geometryShapeHash(geometry: BufferGeometry): string {
  if (geometry.userData?.placeholder === true) return 'placeholder'
  const version = versionSignature(geometry)
  const cached = hashCache.get(geometry)
  if (cached && cached.version === version) return cached.hash

  const state = { a: FNV_OFFSET_A, b: FNV_OFFSET_B }
  const names = Object.keys(geometry.attributes).sort()
  mix32(state, names.length)
  for (const name of names) {
    mixAttribute(state, name, geometry.attributes[name]!)
  }
  if (geometry.index) {
    mix32(state, 1)
    mixAttribute(state, '__index__', geometry.index)
  } else {
    mix32(state, 0)
  }
  mix32(state, geometry.groups.length)
  for (const group of geometry.groups) {
    mix32(state, group.start)
    mix32(state, group.count)
    mix32(state, group.materialIndex ?? 0)
  }
  const drawCount = Number.isFinite(geometry.drawRange.count) ? geometry.drawRange.count : -1
  mix32(state, geometry.drawRange.start)
  mix32(state, drawCount)

  const hash = `${state.a >>> 0}:${state.b >>> 0}:${geometry.attributes.position?.count ?? 0}:${geometry.index?.count ?? 0}`
  hashCache.set(geometry, { version, hash })
  return hash
}

/** Whether two BufferGeometries carry identical rendered shape, groups and draw range. */
export function sameGeometryShape(
  a: BufferGeometry | null | undefined,
  b: BufferGeometry | null | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aPlaceholder = a.userData?.placeholder === true
  const bPlaceholder = b.userData?.placeholder === true
  if (aPlaceholder || bPlaceholder) return aPlaceholder && bPlaceholder
  if ((a.attributes.position?.count ?? 0) !== (b.attributes.position?.count ?? 0)) return false
  if ((a.index?.count ?? 0) !== (b.index?.count ?? 0)) return false
  if (a.groups.length !== b.groups.length) return false
  if (a.drawRange.start !== b.drawRange.start || a.drawRange.count !== b.drawRange.count)
    return false
  return geometryShapeHash(a) === geometryShapeHash(b)
}
