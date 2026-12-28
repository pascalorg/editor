import { verticalLevelIndexes } from '../intent/level-index'
import { isShaft, verticalMembership } from '../intent/vertical-levels'
import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, FloorOpeningNode } from '../schema'
import { hasNativeTrait } from '../schema/element-base-kinds'
import { area, difference, intersection, type Polygon, type Ring, union } from './polygon-boolean'
import { roomVolumes, simpleRings } from './room-volume'

export type FloorOpeningSurface = 'floor' | 'ceiling'
type Target = { levelId: string; surface: FloorOpeningSurface }
export type FloorOpeningIndex = {
  targets: Map<string, Target[]>
  surfaces: Map<string, FloorOpeningNode[]>
}

/** What an opening keeps following: the stair or the lift that cut it. */
export function openingOwner(opening: FloorOpeningNode, resolve: (id: string) => unknown) {
  const owner = opening.ownerId && (resolve(opening.ownerId) as AnyNode | undefined)
  return owner && owner.type === opening.source && hasNativeTrait(owner, 'verticalTravel')
    ? owner
    : undefined
}

/** The openings a stair or a lift cut, among `content` (a storey's nodes) or in the whole scene. */
export const openingsOwnedBy = (
  nodes: Readonly<Record<string, AnyNode>>,
  ownerId: string,
  content: readonly AnyNode[] = queryNodes(nodes, { type: 'floor-opening' }),
) =>
  // Only an opening names an owner along with the kind it is of.
  (content as readonly FloorOpeningNode[]).filter(
    (node) => node.ownerId === ownerId && openingOwner(node, (id) => nodes[id]),
  )

/**
 * Whether a person reshaped the opening of a stair or a lift. It has the pose of its owner from then
 * on: one that lost the surface it was cut in is still the owner's own.
 */
export const isDrawnOwnedOpening = (opening: FloorOpeningNode) => !!opening.metadata?.ownerPose

/** The surfaces an opening that follows its owner still cuts: one per storey, floor and ceiling. */
export function derivedSides(opening: FloorOpeningNode): FloorOpeningSurface[] {
  const sides: FloorOpeningSurface[] = []
  if (Object.keys(opening.legacyPlateCuts ?? {}).length) sides.push('floor')
  if (Object.keys(opening.legacyCeilingCuts ?? {}).length) sides.push('ceiling')
  return sides.length ? sides : [opening.drawnOn]
}

function levelOrder(nodes: Readonly<Record<string, AnyNode>>) {
  const buildings = new Map<string | null | undefined, Array<Extract<AnyNode, { type: 'level' }>>>()
  for (const node of queryNodes<Extract<AnyNode, { type: 'level' }>>(nodes, { type: 'level' })) {
    const levels = buildings.get(node.parentId) ?? []
    levels.push(node)
    buildings.set(node.parentId, levels)
  }
  const neighbors = new Map<string, { below?: string; above?: string }>()
  for (const levels of buildings.values()) {
    levels.sort((a, b) => a.level - b.level || a.id.localeCompare(b.id))
    for (const [index, level] of levels.entries())
      neighbors.set(level.id, { below: levels[index - 1]?.id, above: levels[index + 1]?.id })
  }
  return neighbors
}

const ROOM_CUT = 'floor-opening_room_'
/** Whether a cut is a room's, which no opening in the document stands for. */
export const isRoomCut = (openingId: string | undefined) => !!openingId?.startsWith(ROOM_CUT)

function targetsFor(
  nodes: Readonly<Record<string, AnyNode>>,
  opening: FloorOpeningNode,
  neighbors: Map<string, { below?: string; above?: string }>,
): Target[] {
  const levelId = opening.parentId
  if (!levelId || !neighbors.has(levelId)) return []
  if (isShaft(opening)) {
    const span =
      nodes[opening.id] === opening
        ? verticalLevelIndexes(nodes).reach.get(opening.id)
        : verticalMembership(opening, nodes)
    return (
      span?.crossed.flatMap((levelId) => [
        { levelId, surface: 'floor' as const },
        { levelId, surface: 'ceiling' as const },
      ]) ?? []
    )
  }
  if (opening.hostZoneId) {
    const host = nodes[opening.hostZoneId]
    return host?.type === 'zone' && host.parentId === levelId && host.floor?.support === 'open'
      ? [{ levelId, surface: 'floor' }]
      : []
  }
  const primary = opening.drawnOn
  const adjacent =
    opening.cutsAdjacent && neighbors.get(levelId)?.[primary === 'floor' ? 'below' : 'above']
  const targets: Target[] = [
    ...(opening.cutsPrimary ? [{ levelId, surface: primary }] : []),
    ...(adjacent
      ? [{ levelId: adjacent, surface: primary === 'floor' ? 'ceiling' : 'floor' } as Target]
      : []),
  ]
  for (const [surface, cuts] of [
    ['floor', opening.legacyPlateCuts],
    ['ceiling', opening.legacyCeilingCuts],
  ] as const)
    for (const surfaceId of Object.keys(cuts ?? {})) {
      const host = nodes[surfaceId]
      if (!host?.parentId || !neighbors.has(host.parentId)) continue
      if (!targets.some((target) => target.levelId === host.parentId && target.surface === surface))
        targets.push({ levelId: host.parentId, surface })
    }
  return targets
}

const indexes = new WeakMap<object, { version: number; index: FloorOpeningIndex }>()
export function createFloorOpeningIndex(
  nodes: Readonly<Record<string, AnyNode>>,
): FloorOpeningIndex {
  const version = nodeRecordVersion(nodes)
  if (version === undefined) return indexFloorOpenings(nodes)
  let entry = indexes.get(nodes)
  if (entry?.version !== version) {
    entry = { version, index: indexFloorOpenings(nodes) }
    indexes.set(nodes, entry)
  }
  return entry.index
}

function indexFloorOpenings(nodes: Readonly<Record<string, AnyNode>>): FloorOpeningIndex {
  const neighbors = levelOrder(nodes)
  const targets = new Map<string, Target[]>()
  const surfaces = new Map<string, FloorOpeningNode[]>()
  for (const node of queryNodes<FloorOpeningNode>(nodes, { type: 'floor-opening' })) {
    if (
      (node.source === 'stair' || node.source === 'elevator') &&
      node.ownerId &&
      nodes[node.ownerId]?.type !== node.source
    )
      continue
    const resolved = targetsFor(nodes, node, neighbors)
    targets.set(node.id, resolved)
    for (const target of resolved) {
      // Shafts are clipped against each finished host, including overlapping plates.
      if (isShaft(node)) continue
      const key = `${target.levelId}:${target.surface}`
      const openings = surfaces.get(key) ?? []
      openings.push(node)
      surfaces.set(key, openings)
    }
  }
  for (const openings of surfaces.values()) openings.sort((a, b) => a.id.localeCompare(b.id))
  return { targets, surfaces }
}

export function adjacentLevelId(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
  direction: -1 | 1,
): string | undefined {
  const neighbor = levelOrder(nodes).get(levelId)
  return direction < 0 ? neighbor?.below : neighbor?.above
}

export function floorOpeningTargets(
  nodes: Readonly<Record<string, AnyNode>>,
  opening: FloorOpeningNode,
  index?: FloorOpeningIndex,
): Target[] {
  if (!index && nodes[opening.id] === opening && nodeRecordVersion(nodes) !== undefined)
    index = createFloorOpeningIndex(nodes)
  return index?.targets.get(opening.id) ?? targetsFor(nodes, opening, levelOrder(nodes))
}

export function openingsForSurface(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
  surface: FloorOpeningSurface,
  index?: FloorOpeningIndex,
  outline?: Polygon,
): FloorOpeningNode[] {
  const drawn =
    (index ?? createFloorOpeningIndex(nodes)).surfaces.get(`${levelId}:${surface}`) ?? []
  if (surface !== 'floor') return drawn
  const cuts = [...roomOpenings(nodes, levelId, outline)]
  return cuts.length ? [...drawn, ...cuts].sort((a, b) => a.id.localeCompare(b.id)) : drawn
}

/** Derived sections only. No document opening owns a room's cut. */
export function* roomOpenings(
  nodes: Readonly<Record<string, AnyNode>>,
  onlyLevel?: string,
  outline?: Polygon,
): Generator<FloorOpeningNode> {
  const index = roomVolumes(nodes)
  for (const [levelId, rings] of index.sections()) {
    if (onlyLevel && levelId !== onlyLevel) continue
    // A plate takes the union. In a room, attribute disjoint pieces only within its outline.
    const contributors = (within: Polygon | Ring) =>
      index.open
        .flatMap((room) => {
          const section = index.shape(room)?.section(levelId)
          if (!section?.length) return []
          const part = intersection(within, union(section))
          return part.length ? [{ ownerId: room.id, part, size: area(part) }] : []
        })
        .sort((a, b) => b.size - a.size || a.ownerId.localeCompare(b.ownerId))
    let remaining = outline ? [outline] : []
    const parts = outline
      ? contributors(outline).flatMap(({ ownerId, part }) => {
          const cut = intersection(remaining, part)
          remaining = difference(remaining, part)
          return simpleRings(cut).map((polygon) => ({ polygon, ownerId }))
        })
      : rings.map((polygon) => ({ polygon, ownerId: undefined }))
    for (const [i, { polygon, ownerId }] of parts.entries())
      yield {
        object: 'node',
        type: 'floor-opening',
        id: `${ROOM_CUT}${levelId}_${i}`,
        parentId: levelId,
        visible: true,
        metadata: {},
        polygon,
        source: 'room',
        get ownerId() {
          return ownerId ?? contributors(polygon)[0]?.ownerId
        },
        drawnOn: 'floor',
        cutsPrimary: true,
        cutsAdjacent: false,
      }
  }
}
