import type { AnyNode } from '@pascal-app/core'
import { type SolidPlate, viewerContribution } from '../viewer-contribution'
import type { KindReadings, SdfPlate } from './ultra-sdf-extract'
import { foliageIds } from './ultra-sdf-foliage'
import { CELL_NEAR } from './ultra-sdf-scene'

/** The field is sampled once a cell: a thinner plate is one cell thick, away from who looks at it. */
function sampled({ low, high, face }: SolidPlate): Pick<SdfPlate, 'low' | 'high'> {
  if (high - low >= CELL_NEAR) return { low, high }
  return face === 'top' ? { low: high - CELL_NEAR, high } : { low, high: low + CELL_NEAR }
}

/** What kinds say of the nodes of a scene, for a worker, where none is registered. */
export function readKinds(nodes: Readonly<Record<string, AnyNode>>): KindReadings {
  const plates: SdfPlate[] = []
  for (const node of Object.values(nodes)) {
    if (!node.parentId || node.visible === false) continue
    const plate = viewerContribution(node)?.solidPlate?.(node, nodes)
    if (!plate) continue
    plates.push({
      id: node.id,
      levelId: node.parentId,
      outer: plate.outline,
      holes: plate.holes ?? [],
      ...sampled(plate),
      floor: plate.floor ?? false,
      pool: plate.pool ?? false,
    })
  }
  return { foliage: foliageIds(nodes), plates }
}
