import * as THREE from 'three'
import { copyPartRanges } from '../../../engine/compiler/template-batch'
import type { TemplatePart } from '../../../engine/compiler/types'
import { geometryShapeHash } from '../../../lib/geometry-shape-hash'
import { type Attribute, bufferVersion } from '../linked-snapshot-watch'
import { resourceId } from './resource-ids'

function equalBuffers(a: THREE.BufferGeometry, b: THREE.BufferGeometry): boolean {
  function equal(left: Attribute, right?: Attribute) {
    if (
      !right ||
      left.count !== right.count ||
      left.itemSize !== right.itemSize ||
      left.normalized !== right.normalized ||
      left.array.constructor !== right.array.constructor
    )
      return false
    for (let i = 0; i < left.count; i++)
      for (let c = 0; c < left.itemSize; c++)
        if (left.getComponent(i, c) !== right.getComponent(i, c)) return false
    return true
  }
  return (
    (a.index ? equal(a.index, b.index ?? undefined) : !b.index) &&
    Object.keys(a.attributes).length === Object.keys(b.attributes).length &&
    Object.entries(a.attributes).every(([name, attr]) => equal(attr, b.attributes[name]))
  )
}

// Group splits and the live prefix of a reserved NodeBatch geometry used to
// be rematerialized on every unrelated prototype edit. Keep only the current
// source generation. Replacing an attribute at version zero is an edit too.
const compactParts = new WeakMap<
  THREE.BufferGeometry,
  {
    stamp: string
    parts: Map<string, THREE.BufferGeometry>
  }
>()

export function geometryStamp(geometry: THREE.BufferGeometry) {
  return [
    resourceId(geometry),
    resourceId(geometry.index),
    geometry.index?.version,
    Object.entries(geometry.attributes).map(([name, a]) => [
      name,
      resourceId(a),
      bufferVersion(a),
      a.count,
      a.itemSize,
      a.normalized,
      'data' in a ? resourceId(a.data) : undefined,
    ]),
    geometry.groups,
    geometry.drawRange,
  ]
}

export type Shape = {
  geometry: THREE.BufferGeometry
  stamp: string
  hash?: string
  bounds: TemplatePart['bounds']
  comparisons: WeakMap<Shape, boolean>
}
const shapeCache = new WeakMap<THREE.BufferGeometry, Shape>()

export function shapeFor(geometry: THREE.BufferGeometry, packed: boolean) {
  const stamp = JSON.stringify(geometryStamp(geometry))
  let shape = shapeCache.get(geometry)
  if (shape?.stamp !== stamp) {
    const { min, max } = new THREE.Box3().setFromBufferAttribute(
      geometry.getAttribute('position') as THREE.BufferAttribute,
    )
    shape = {
      geometry,
      stamp,
      bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
      comparisons: new WeakMap(),
    }
    shapeCache.set(geometry, shape)
  }
  // The shared hash's version signature omits attribute identity. A fresh read-only
  // view gives a same-version replacement its own cache entry without cloning buffers.
  if (!packed) shape.hash ??= geometryShapeHash(Object.create(geometry))
  return shape
}

export function sameShape(a: Shape, b: Shape) {
  if (a === b) return true
  const known = a.comparisons.get(b)
  if (known !== undefined) return known
  const equal = equalBuffers(a.geometry, b.geometry)
  a.comparisons.set(b, equal)
  b.comparisons.set(a, equal)
  return equal
}

export function compactPart(
  geometry: THREE.BufferGeometry,
  ranges: readonly { start: number; count: number }[],
) {
  const stamp = JSON.stringify(geometryStamp(geometry))
  let cache = compactParts.get(geometry)
  if (cache?.stamp !== stamp) {
    cache = { stamp, parts: new Map() }
    compactParts.set(geometry, cache)
  }
  const key = JSON.stringify(ranges)
  let part = cache.parts.get(key)
  if (!part) {
    part = copyPartRanges(geometry, ranges)
    cache.parts.set(key, part)
  }
  return part
}
