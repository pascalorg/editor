import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { acquirePlainGeometryBuffers } from '@pascal-app/viewer'
import type { BufferGeometry } from 'three'

const splits = new WeakMap<BufferGeometry, Map<number, BufferGeometry>>()

/** Draw-only splits retain the original grouped source for hits, paint and export. */
export function splitGroupedGeometry(source: BufferGeometry): Map<number, BufferGeometry> {
  const previous = splits.get(source)
  if (previous) return previous
  const result = new Map<number, BufferGeometry>()
  const position = source.getAttribute('position')
  if (source.userData?.placeholder === true || !position || position.count === 0) {
    splits.set(source, result)
    return result
  }
  if (!source.getAttribute('normal')) source.computeVertexNormals()
  const groups = source.groups.length
    ? source.groups
    : [{ start: 0, count: source.index?.count ?? position.count, materialIndex: 0 }]
  const byMaterial = new Map<number, Array<{ start: number; count: number }>>()
  for (const group of groups) {
    if (!group.count) continue
    const materialIndex = group.materialIndex ?? 0
    const list = byMaterial.get(materialIndex)
    if (list) list.push(group)
    else byMaterial.set(materialIndex, [group])
  }
  const releases: (() => void)[] = []
  for (const [materialIndex, ranges] of byMaterial) {
    const vertices = new Map<number, number>()
    const indices: number[] = []
    for (const range of ranges) {
      for (let j = range.start; j < range.start + range.count; j++) {
        const vertex = source.index?.getX(j) ?? j
        let mapped = vertices.get(vertex)
        if (mapped === undefined) {
          mapped = vertices.size
          vertices.set(vertex, mapped)
        }
        indices.push(mapped)
      }
    }
    if (vertices.size === 0) continue
    const copyAttribute = (name: string, size: number) => {
      const attr = source.getAttribute(name)
      if (!attr) return undefined
      const data = new Float32Array(vertices.size * size)
      let offset = 0
      for (const vertex of vertices.keys()) {
        for (let component = 0; component < size; component++) {
          data[offset++] = attr.getComponent(vertex, component)
        }
      }
      return data
    }
    const positions = copyAttribute('position', 3)!
    const bounds: [number, number, number, number, number, number] = [
      Infinity,
      Infinity,
      Infinity,
      -Infinity,
      -Infinity,
      -Infinity,
    ]
    for (let j = 0; j < positions.length; j++) {
      const axis = j % 3
      const value = positions[j]!
      if (value < bounds[axis]!) bounds[axis] = value
      if (value > bounds[axis + 3]!) bounds[axis + 3] = value
    }
    const part: PlainMeshPart = {
      partId: `slot-${materialIndex}`,
      materialSlot: String(materialIndex),
      positions,
      normals: copyAttribute('normal', 3)!,
      uvs: copyAttribute('uv', 2),
      uvs2: copyAttribute('uv2', 2),
      colors: copyAttribute('color', 3),
      indices: source.index
        ? vertices.size > 65535
          ? new Uint32Array(indices)
          : new Uint16Array(indices)
        : undefined,
      bounds,
      castShadow: true,
      receiveShadow: true,
    }
    const lease = acquirePlainGeometryBuffers(part)
    releases.push(lease.release)
    result.set(materialIndex, lease.geometry)
  }
  const dispose = () => {
    source.removeEventListener('dispose', dispose)
    splits.delete(source)
    for (const release of releases) release()
  }
  source.addEventListener('dispose', dispose)
  splits.set(source, result)
  return result
}
