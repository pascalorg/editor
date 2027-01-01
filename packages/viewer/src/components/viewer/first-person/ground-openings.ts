import {
  type AnyNode,
  getLevelElevations,
  heightAt,
  sceneRegistry,
  type TerrainField,
} from '@pascal-app/core'
import type { GroundOpeningContext } from '../../../lib/viewer-contribution'
import { ownBounds } from './compiled-parts'
import { contributingNodes } from './contributing-nodes'
import type { GroundHole } from './ground-hole-rims'

type Nodes = Readonly<Record<string, AnyNode>>

function bottomOf(id: string): number | null {
  const root = sceneRegistry.nodes.get(id)
  if (!root) return null
  root.updateWorldMatrix(true, true)
  const { min } = ownBounds(root)
  return Number.isFinite(min.y) ? min.y : null
}

/**
 * What is dug into the ground, as the kinds tell it: the Site is drawn open over it, and a sheet of
 * ground across it would hold the walker at its brim. The ground stays closed wherever no floor lies
 * under it to land on.
 */
export function dugGroundOpenings(nodes: Nodes, field: TerrainField | null): GroundHole[] {
  const holes: GroundHole[] = []
  let context: GroundOpeningContext | undefined
  for (const [node, openingsOf] of contributingNodes(nodes, 'groundOpenings')) {
    if (!context) {
      const elevations = getLevelElevations(nodes as Parameters<typeof getLevelElevations>[0])
      const levelY = (id: string | null) => elevations.get(id ?? '')?.baseY ?? 0
      context = { nodes, levelY, bottomOf }
    }
    for (const { outline, floor } of openingsOf(node, context)) {
      if (outline.length < 3) continue
      const ring = outline.map(([x, z]): [number, number] => [x, z])
      const heights = ring.map(([x, z]) => (field ? heightAt(field, x, z) : 0))
      if (typeof floor === 'number') {
        if (floor < Math.min(...heights)) holes.push({ ring })
      } else if (ring.some(([x, z], i) => floor(x, z) < heights[i]!))
        holes.push({ ring, floorAt: floor })
    }
  }
  return holes
}
