import { BufferAttribute, type BufferGeometry, Mesh, type Vector3 } from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { CompilerPrimitive } from './types'

export type MergedRange = { start: number; count: number }

// Three requires the same attributes on every input. Keep authored channels on mixed
// pages and fill only missing ones on the temporary copies, never the cached shapes.
function alignOptionalAttributes(geometries: BufferGeometry[]) {
  if (geometries.length < 2) return
  const uv = geometries.some((geometry) => geometry.hasAttribute('uv'))
  const uv2 = geometries.some((geometry) => geometry.hasAttribute('uv2'))
  const color = geometries.some((geometry) => geometry.hasAttribute('color'))
  for (const geometry of geometries) {
    const count = geometry.getAttribute('position').count
    if (uv && !geometry.hasAttribute('uv')) {
      geometry.setAttribute('uv', new BufferAttribute(new Float32Array(count * 2), 2))
    }
    if (uv2 && !geometry.hasAttribute('uv2')) {
      // A mesh with no separate bake layout samples the primary coordinates.
      geometry.setAttribute(
        'uv2',
        geometry.getAttribute('uv') ?? new BufferAttribute(new Float32Array(count * 2), 2),
      )
    }
    if (color && !geometry.hasAttribute('color')) {
      geometry.setAttribute('color', new BufferAttribute(new Float32Array(count * 3).fill(1), 3))
    }
  }
}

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
    alignOptionalAttributes(geometries)
    const geometry = mergeGeometries(geometries)
    if (!geometry) throw new Error('Compiler page has incompatible vertex layouts')
    return { mesh: new Mesh(geometry, entries.values().next().value!.material), ranges }
  } finally {
    for (const geometry of geometries) geometry.dispose()
  }
}
