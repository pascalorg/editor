import {
  type AnyNode,
  groundOverFloor,
  heightAt,
  levelPlaneWorldY,
  type Ring,
  sceneRegistry,
  type TerrainField,
} from '@pascal-app/core'
import type { GroundOpening, GroundOpeningContext } from '../../../lib/viewer-contribution'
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

/** What each kind tells of where it is dug into the ground, node by node. */
function* toldOpenings(nodes: Nodes): Generator<[AnyNode, GroundOpening]> {
  let context: GroundOpeningContext | undefined
  for (const [node, openingsOf] of contributingNodes(nodes, 'groundOpenings')) {
    if (!context) {
      const levelY = (id: string | null) =>
        levelPlaneWorldY(nodes as Parameters<typeof levelPlaneWorldY>[0], id ?? '') ?? 0
      context = { nodes, levelY, bottomOf }
    }
    for (const opening of openingsOf(node, context))
      if (opening.outline.length >= 3) yield [node, opening]
  }
}

/** A hole in the ground of a Site, and the height of the floor in it. */
export type DugOpening = { ring: Ring; floor: GroundOpening['floor'] }

/**
 * What is dug into the ground, as the kinds tell it, and as far as the ground stands over the floor
 * in it (`groundOverFloor`): where no floor lies under it to land on it stays closed. `nodes` are
 * those of the one Site whose ground it is (`nodesOfSite`).
 */
export function* openedGround(
  nodes: Nodes,
  field: TerrainField | null,
): Generator<[AnyNode, DugOpening]> {
  for (const [node, { outline, floor }] of toldOpenings(nodes)) {
    const ring = outline.map(([x, z]): [number, number] => [x, z])
    if (typeof floor === 'number')
      for (const open of groundOverFloor(ring, floor, field)) yield [node, { ring: open, floor }]
    else if (ring.some(([x, z]) => floor(x, z) < (field ? heightAt(field, x, z) : 0)))
      yield [node, { ring, floor }]
  }
}

/**
 * {@link openedGround} as holes to cut: the Site is drawn open over them, and a sheet of ground across
 * one would hold the walker at its brim.
 */
export const dugGroundOpenings = (nodes: Nodes, field: TerrainField | null): GroundHole[] =>
  [...openedGround(nodes, field)].map(([, { ring, floor }]) =>
    typeof floor === 'number' ? { ring } : { ring, floorAt: floor },
  )
