import { groupedGeometryToPlain, plainToGroupedGeometry } from '@pascal-app/viewer/geometry'
import type { BufferGeometry } from 'three'

/** Keep the editing island's mesh while all shape data crosses the same owned-buffer seam. */
export function stairBufferGeometry(geometry: BufferGeometry): BufferGeometry {
  const count = 1 + Math.max(0, ...geometry.groups.map((group) => group.materialIndex ?? 0))
  const result = groupedGeometryToPlain(
    geometry,
    { node: { type: 'stair' }, deps: {}, detail: 'high', depsVersion: 'inline' },
    Array.from({ length: count }, (_, i) => ({ slotId: String(i) })),
  )
  geometry.dispose()
  return plainToGroupedGeometry(result)
}
