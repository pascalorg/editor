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

type Nodes = Readonly<Record<string, AnyNode>>
type Ring = Array<[number, number]>

function bottomOf(id: string): number | null {
  const root = sceneRegistry.nodes.get(id)
  if (!root) return null
  root.updateWorldMatrix(true, true)
  const { min } = ownBounds(root)
  return Number.isFinite(min.y) ? min.y : null
}

/**
 * The rings of what is dug into the ground, as the kinds tell it: the Site is drawn open over them,
 * and a sheet of ground across one would hold the walker at its brim. The ground stays closed
 * wherever no floor lies under it to land on.
 */
export function dugGroundOpenings(nodes: Nodes, field: TerrainField | null): Ring[] {
  const rings: Ring[] = []
  let context: GroundOpeningContext | undefined
  for (const [node, openingsOf] of contributingNodes(nodes, 'groundOpenings')) {
    if (!context) {
      const elevations = getLevelElevations(nodes as Parameters<typeof getLevelElevations>[0])
      const levelY = (id: string | null) => elevations.get(id ?? '')?.baseY ?? 0
      context = { nodes, levelY, bottomOf }
    }
    for (const { outline, floor } of openingsOf(node, context)) {
      if (outline.length < 3) continue
      const ground = field ? Math.min(...outline.map(([x, z]) => heightAt(field, x, z))) : 0
      if (floor < ground) rings.push(outline.map(([x, z]) => [x, z]))
    }
  }
  return rings
}
