import { isSupportedThreeRevision } from '@pascal-app/viewer'
import type {
  BufferAttribute,
  BufferGeometry,
  InterleavedBufferAttribute,
  Material,
  Mesh,
} from 'three'
import { AttributeType } from 'three/src/renderers/common/Constants.js'

export type UploadResult = {
  bytes: number
  /** Whether every buffer the mesh reads is up to date on the GPU. */
  done: boolean
}
/** Copies the buffers of a mesh that no draw has asked for yet. */
export type BatchUploads = {
  /** Copies what fits in `room`. `oversized` lets one buffer larger than that go alone. */
  upload(mesh: Mesh, geometry: BufferGeometry, room: number, oversized: boolean): UploadResult
}

type Internals = {
  _attributes: {
    has(attribute: BufferAttribute): boolean
    get(attribute: BufferAttribute): { version?: number }
    update(attribute: BufferAttribute, type: number): void
  }
  _geometries: {
    has(geometry: BufferGeometry): boolean
    initGeometry(geometry: BufferGeometry): void
  }
}

/**
 * Three has no public way to create the buffers of a geometry before its first draw. The viewer's
 * `GeometryUploads` does the same for its own bakes but is not exported to this package. As there,
 * another revision of three turns the copies off, and each draw copies what it needs.
 */
function internals(renderer: unknown): Internals | undefined {
  const r = renderer as Partial<Internals> | null | undefined
  if (
    isSupportedThreeRevision('node-batch-gpu-uploads') &&
    typeof r?._attributes?.has === 'function' &&
    typeof r._attributes.get === 'function' &&
    typeof r._attributes.update === 'function' &&
    typeof r._geometries?.has === 'function' &&
    typeof r._geometries.initGeometry === 'function'
  )
    return r as Internals
}

/** Whether a draw of `material` may read the attribute `name`. */
function reads(material: Material, name: string): boolean {
  if (name === 'position' || name === 'normal') return true
  const values = Object.values(material)
  // A node may read anything.
  if (values.some((value) => value?.isNode === true)) return true
  if (name === 'color') return material.vertexColors
  const maps = values.filter((value) => value?.isTexture === true)
  if (name === 'tangent') return 'normalMap' in material && !!material.normalMap
  const channel = name === 'uv' ? 0 : Number(name.match(/^uv(\d)$/)?.[1] ?? Number.NaN)
  return maps.some((map) => map.channel === channel)
}

/** The buffers that a draw of `mesh` reads. */
function partsOf({ material }: Mesh, { index, attributes }: BufferGeometry) {
  const parts: { attribute: BufferAttribute; type: number }[] = []
  const add = (
    attribute: BufferAttribute | InterleavedBufferAttribute | null | undefined,
    type: number,
  ) => {
    if (attribute && 'isBufferAttribute' in attribute)
      parts.push({ attribute: attribute as BufferAttribute, type })
  }
  add(index, AttributeType.INDEX)
  const materials = [material].flat()
  for (const [name, attribute] of Object.entries(attributes))
    if (materials.some((m) => reads(m, name))) add(attribute, AttributeType.VERTEX)
  return parts
}

/** What the next `update` of `attribute` will copy, once its buffer exists. */
function changedBytes({ array, updateRanges }: BufferAttribute): number {
  if (!updateRanges.length) return array.byteLength
  return updateRanges.reduce((sum, { count }) => sum + count * array.BYTES_PER_ELEMENT, 0)
}

function createUploads({ _attributes, _geometries }: Internals): BatchUploads {
  return {
    upload(mesh, geometry, room, oversized) {
      let bytes = 0
      for (const { attribute, type } of partsOf(mesh, geometry)) {
        const resident = _attributes.has(attribute)
        if (resident && (_attributes.get(attribute).version ?? -1) >= attribute.version) continue
        const size = resident ? changedBytes(attribute) : attribute.array.byteLength
        if (bytes + size > room && !(oversized && !bytes)) return { bytes, done: false }
        // Three frees the buffers of a disposed geometry only once it knows the geometry.
        if (!_geometries.has(geometry)) _geometries.initGeometry(geometry)
        _attributes.update(attribute, type)
        bytes += size
      }
      return { bytes, done: true }
    },
  }
}

const uploads = new WeakMap<object, BatchUploads | null>()

/** The uploads of `renderer`, or null when it cannot copy ahead of a draw. */
export function batchUploads(renderer: unknown): BatchUploads | null {
  if (!renderer || typeof renderer !== 'object') return null
  let entry = uploads.get(renderer)
  if (entry === undefined) {
    const known = internals(renderer)
    entry = known ? createUploads(known) : null
    // A renderer that is still starting has none of its parts yet.
    if (entry) uploads.set(renderer, entry)
  }
  return entry
}
