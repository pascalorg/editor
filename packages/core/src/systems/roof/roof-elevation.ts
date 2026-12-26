import { findLevelAncestorId, resolveLevelId } from '../../lib/node-ancestry'
import { isSpatialContainer } from '../../registry/element-host'
import { roofFaceOf } from '../../registry/roofs'
import { levelById, queryNodes } from '../../runtime/node-queries'
import type { AnyNode, AnyNodeId, RoofNode } from '../../schema'
import {
  isNativeRoof,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeWall,
} from '../../schema/element-base-kinds'
import { coveredStoreyId, servesAsRoofLevel, storeyCarryingRoof } from '../../services/roof-level'
import { findLevelBelowId, getLevelElevations, isStackInput } from '../../services/storey'
import { roofPlateOf } from './roof-plate'

/**
 * The height (m) a roof that follows walls takes over the floor of the level holding it, from the
 * walls of the storey it covers (`coveredStoreyId`); its own where none carries it. `on`: the storey
 * it covered before an edit, after which its height, left behind, no longer tells.
 */
export function resolveRoofElevation(
  roof: RoofNode,
  nodes: Readonly<Record<string, AnyNode>>,
  on?: string | null,
): number {
  if (roof.support?.kind !== 'walls') return roof.position[1]
  const levelId = resolveLevelId(roof, nodes)
  const level = levelById(nodes, levelId)
  if (!level) return roof.position[1]
  const belowId = storeyCarryingRoof(nodes, level)
  const below = belowId ? [belowId] : []
  // A roof level's own walls, where it has some, carry the roof too. Between two storeys it stands
  // on one of them: a lower wing's roof on the storey above would otherwise be lifted onto that
  // storey's own walls along its edge.
  const levelIds = servesAsRoofLevel(nodes, level)
    ? [levelId, ...below]
    : (on ?? coveredStoreyId(nodes, roof)) === levelId
      ? [levelId]
      : below
  return roofPlateOf(roof, nodes, levelIds) ?? roof.position[1]
}

const ROOF_ELEVATION_EPSILON = 1e-4

/**
 * Nodes whose change can move a wall-supported roof: what moves a storey (`isStackInput`: the walls
 * and floors it stands on, and the rooms and ceilings a raised floor lifts, are among them), and the
 * roof's own parts, its segments and its faces (`capabilities.roofs`), whose footprints find its walls.
 */
export const isRoofElevationInput = (node: AnyNode | undefined): boolean =>
  isStackInput(node) || roofFaceOf(node) !== undefined

/**
 * Wall-supported roofs whose stored Y no longer sits on their walls, and where it should. An edit
 * passes the scene it started from: a roof it did not itself lift stays on the storey it stood on
 * there, wherever the edit takes that storey's walls.
 */
export function planRoofElevationUpdates(
  nodes: Readonly<Record<string, AnyNode>>,
  only?: ReadonlySet<string> | null,
  before?: Readonly<Record<string, AnyNode>>,
): Array<{ id: AnyNodeId; data: Partial<AnyNode> }> {
  const updates: Array<{ id: AnyNodeId; data: Partial<AnyNode> }> = []
  for (const node of queryNodes<RoofNode>(nodes, { type: 'roof' })) {
    if (node.support?.kind !== 'walls' || (only && !only.has(node.id))) continue
    const was = before?.[node.id]
    const stayed =
      isNativeRoof(was) &&
      was.support?.kind === 'walls' &&
      was.parentId === node.parentId &&
      was.position[1] === node.position[1]
    const elevation = resolveRoofElevation(
      node,
      nodes,
      stayed ? coveredStoreyId(before!, was) : undefined,
    )
    if (Math.abs(node.position[1] - elevation) <= ROOF_ELEVATION_EPSILON) continue
    updates.push({
      id: node.id,
      data: { position: [node.position[0], elevation, node.position[2]] },
    })
  }
  return updates
}

/**
 * The roofs an edit can move, from the nodes it changed. A roof rests on the walls of its own level
 * or of the storey below it (`storeyCarryingRoof`), so: a changed roof (or segment, or face); the roofs
 * over a changed wall's or slab's level and the level below it (a slab carries its own level's walls
 * and caps those below); and those on or over a level the edit lifted. Null, for every roof, when a
 * level, building or site changed.
 */
export function roofsAffectedBy(
  before: Readonly<Record<string, AnyNode>>,
  after: Readonly<Record<string, AnyNode>>,
  changedIds: Iterable<string>,
): Set<string> | null {
  const roofs = new Set<string>()
  const levels = new Set<string>()
  let lifts = false
  for (const id of changedIds)
    for (const nodes of [before, after] as const) {
      const node = nodes[id]
      if (!node) continue
      if (isSpatialContainer(node)) return null
      if (isNativeRoof(node)) roofs.add(id)
      else if (
        node.parentId &&
        (isNativeRoofSegment(node) || (roofFaceOf(node) && isNativeRoof(nodes[node.parentId])))
      )
        roofs.add(node.parentId)
      else if (isRoofElevationInput(node)) {
        lifts = true
        if (!isNativeWall(node) && !isNativeSlab(node)) continue
        const levelId = findLevelAncestorId(id as AnyNodeId, nodes as Record<string, AnyNode>)
        if (!levelId) return null
        const below = findLevelBelowId(
          levelId,
          getLevelElevations(nodes as Record<string, AnyNode>),
        )
        levels.add(levelId)
        if (below) levels.add(below)
      }
    }
  if (lifts) {
    const was = getLevelElevations(before as Record<string, AnyNode>)
    const now = getLevelElevations(after as Record<string, AnyNode>)
    for (const [levelId, { baseY, height }] of now) {
      const old = was.get(levelId)
      if (old && old.baseY === baseY && old.height === height) continue
      levels.add(levelId)
    }
  }
  if (levels.size)
    for (const roof of queryNodes<RoofNode>(after as Record<string, AnyNode>, { type: 'roof' })) {
      const levelId = findLevelAncestorId(roof.id, after as Record<string, AnyNode>)
      const level = levelById(after, levelId)
      if (!level) continue
      const below = levels.has(level.id) ? null : storeyCarryingRoof(after, level)
      if (levels.has(level.id) || (below && levels.has(below))) roofs.add(roof.id)
    }
  return roofs
}
