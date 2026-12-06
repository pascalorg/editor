import { BufferAttribute, type BufferGeometry, Mesh, type Vector3 } from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { CompilerPrimitive } from './types'

export type MergedRange = { start: number; count: number }

/** Unique opaque shapes share one draw while retaining triangle and vertex identity. */
export function mergePage(
  entries: Map<string, CompilerPrimitive>,
  geometryFor: (entry: CompilerPrimitive) => BufferGeometry,
  origin?: Vector3,
) {
  const geometries: BufferGeometry[] = []
  const ranges = new Map<string, MergedRange>()
  let start = 0,
    entity = 0
  try {
    for (const [key, entry] of entries) {
      const matrix = entry.matrix.clone()
      if (origin) {
        matrix.elements[12]! -= origin.x
        matrix.elements[14]! -= origin.z
      }
      const geometry = geometryFor(entry).clone().applyMatrix4(matrix)
      const count = geometry.getAttribute('position').count
      if (!geometry.index) geometry.setIndex(Array.from({ length: count }, (_, index) => index))
      if (entry.matrix.determinant() < 0) {
        const index = geometry.index!
        for (let i = 0; i < index.count; i += 3) {
          const value = index.getX(i)
          index.setX(i, index.getX(i + 2))
          index.setX(i + 2, value)
        }
      }
      geometry.setAttribute(
        'pascalEntity',
        new BufferAttribute(new Float32Array(count).fill(entity++), 1),
      )
      ranges.set(key, { start, count: geometry.index!.count })
      start += geometry.index!.count
      if (entry.part.visible === false) geometry.index!.array.fill(0)
      geometries.push(geometry)
    }
    const geometry = mergeGeometries(geometries)
    if (!geometry) throw new Error('Compiler page has incompatible vertex layouts')
    return { mesh: new Mesh(geometry, entries.values().next().value!.material), ranges }
  } finally {
    for (const geometry of geometries) geometry.dispose()
  }
}
