import { RenderCompiler } from '@pascal-app/viewer/engine'
import type { BufferGeometry, GeometryGroup } from 'three'

const ids = new WeakMap<object, number>()
let nextId = 0
function attributeStamp(attribute: ReturnType<BufferGeometry['getAttribute']>) {
  let id = ids.get(attribute)
  if (id === undefined) {
    id = ++nextId
    ids.set(attribute, id)
  }
  const version = 'data' in attribute ? attribute.data.version : attribute.version
  return [id, version, attribute.count, attribute.itemSize, attribute.normalized]
}

/** Version alone misses replacement attributes whose initial version is also zero. */
export function geometryStamp(geometry: BufferGeometry) {
  return JSON.stringify([
    geometry.uuid,
    geometry.drawRange.start,
    geometry.drawRange.count,
    geometry.groups,
    geometry.index && attributeStamp(geometry.index),
    Object.entries(geometry.attributes).map(([name, attribute]) => [
      name,
      ...attributeStamp(attribute),
    ]),
  ])
}

/** Source offsets survive disjoint runs compacted under a single material. */
export const splitRanges = new WeakMap<BufferGeometry, readonly GeometryGroup[]>()

const splits = new WeakMap<
  BufferGeometry,
  { stamp: string; result: Map<number, BufferGeometry>; dispose: () => void }
>()

/** Draw-only splits retain original grouped sources for hits, paint and export. */
export function splitGroupedGeometry(
  source: BufferGeometry,
  ranges: readonly GeometryGroup[],
): Map<number, BufferGeometry> {
  const previous = splits.get(source)
  const stamp = geometryStamp(source)
  if (previous?.stamp === stamp) return previous.result
  const result = new Map<number, BufferGeometry>()
  const byMaterial = new Map<number, GeometryGroup[]>()
  for (const range of ranges) {
    const index = range.materialIndex ?? 0
    const list = byMaterial.get(index) ?? []
    list.push(range)
    byMaterial.set(index, list)
  }
  try {
    for (const [index, group] of byMaterial) {
      const part = RenderCompiler.copyPartRanges(source, group)
      splitRanges.set(part, group)
      result.set(index, part)
    }
  } catch (error) {
    for (const part of result.values()) part.dispose()
    if (error instanceof RangeError) return new Map()
    throw error
  }
  previous?.dispose()
  const dispose = () => {
    source.removeEventListener('dispose', dispose)
    splits.delete(source)
    for (const part of result.values()) part.dispose()
  }
  source.addEventListener('dispose', dispose)
  splits.set(source, { stamp, result, dispose })
  return result
}
