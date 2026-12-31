import { floorPlateAtGroundContact, supportDerivedFloorHeight } from '../lib/floor-foundation-datum'
import { adjacentLevelId, isDrawnOwnedOpening, openingsOwnedBy } from '../lib/floor-opening-intent'
import type { LevelMirrorAxis } from '../lib/level-instance'
import { type PlanTransformOp, transformClonedNodes } from '../lib/plan-node-transform'
import { queryNodes, roomById } from '../runtime/node-queries'
import { type AnyNode, type AnyNodeId, generateId, type LevelNode, UnitNode } from '../schema'
import { hasNativeTrait, isNativeSlab } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { copyLinks } from '../utils/declared-references'

type Nodes = Record<AnyNodeId, AnyNode>
type NodeUpdate = { id: AnyNodeId; data: Partial<AnyNode> }

/** How a linked storey stands its prototype's content: mirrored first, then turned. */
export function linkedPlanOps({
  rotationDeg,
  mirrorAxis,
}: {
  rotationDeg: number
  mirrorAxis: LevelMirrorAxis
}): PlanTransformOp[] {
  return [
    ...(mirrorAxis === 'none' ? [] : [{ kind: 'mirror' as const, axis: mirrorAxis, axisCoord: 0 }]),
    ...(rotationDeg === 0
      ? []
      : [{ kind: 'rotate' as const, angleDeg: rotationDeg, center: [0, 0] as const }]),
  ]
}

/** The units whose every room was copied, for the copies of those rooms. */
export function copiedUnits(
  nodes: Nodes,
  buildingId: AnyNodeId | undefined,
  levelIds: readonly string[],
  idMap: Map<string, string>,
  keptIds: ReadonlySet<string>,
): UnitNode[] {
  if (!buildingId || nodes[buildingId]?.type !== 'building') return []
  return queryNodes<UnitNode>(nodes, { type: 'unit', parentId: buildingId }).flatMap((unit) => {
    if (
      unit.members.length === 0 ||
      !unit.members.every((id) => {
        const zone = roomById(nodes, id)
        const remapped = idMap.get(id)
        return (
          zone?.parentId && levelIds.includes(zone.parentId) && remapped && keptIds.has(remapped)
        )
      })
    )
      return []
    const copy = UnitNode.parse({
      ...unit,
      id: undefined,
      parentId: buildingId,
      name: `${unit.name} copy`,
    })
    copyLinks(copy, idMap, 'level-duplication')
    return [copy]
  })
}

type Climbing = Extract<AnyNode, { toLevelId: string | null }>

/** A stair that arrives at a storey; one up to a deck rises to that wherever it is copied. */
export const climbs = (node: AnyNode): node is Climbing =>
  hasNativeTrait(node, 'verticalTravel') && hasNativeTrait(node, 'assembly') && !node.deckSlabId

export function sendStairUp(stair: Climbing, levelId: string | null) {
  stair.toLevelId = levelId
  if (!levelId) delete stair.top
  else if (stair.top) stair.top = { ...stair.top, target: levelId }
}

/** The stairs of a storey that went up to `next`, sent up to the one put between. */
export const stairsToInserted = (
  nodes: Nodes,
  { from, next, inserted }: { from: string; next: string; inserted: string },
) =>
  queryNodes(nodes, { parentId: from }).flatMap((node) => {
    const stair = { ...node }
    if (!climbs(stair) || stair.toLevelId !== next) return []
    sendStairUp(stair, inserted)
    return [stair]
  })

/** The openings somebody drew in the floor of a storey for a stair that comes up to it. */
export const drawnArrivals = (nodes: Nodes, stairId: string, levelId: string) =>
  openingsOwnedBy(nodes, stairId).filter(
    (opening) =>
      opening.parentId === levelId && opening.drawnOn === 'floor' && isDrawnOwnedOpening(opening),
  )

/** Sends the copied stairs of a storey up to `arrival`, the storey over the copy. */
export function sendCopiedStairsUp({
  nodes,
  draft,
  copies,
  sourceByCopy,
  arrival,
  opsOf,
}: {
  nodes: Nodes
  draft: Nodes
  copies: readonly AnyNode[]
  sourceByCopy: ReadonlyMap<string, string>
  arrival: LevelNode | undefined
  /** What was done to the plan of the copy of a node. */
  opsOf: (source: AnyNode) => readonly PlanTransformOp[]
}) {
  for (const stair of copies) {
    if (!hasNativeTrait(stair, 'verticalTravel') || !hasNativeTrait(stair, 'assembly')) continue
    // What it stands on is said by its support, which the copy's floors may yet change.
    delete stair.base
    if (!stair.toLevelId || !climbs(stair)) continue
    const source = nodes[sourceByCopy.get(stair.id) as AnyNodeId]
    // It arrives through the opening somebody drew for the one it is a copy of, if that went up
    // one storey as well: over a longer way the outline is of another part of it. A linked storey
    // has no floor of its own to open.
    if (
      source?.parentId &&
      arrival &&
      !arrival.instanceOf &&
      stair.toLevelId === adjacentLevelId(nodes, source.parentId, 1)
    )
      for (const opening of drawnArrivals(nodes, source.id, stair.toLevelId)) {
        const id = generateId('floor-opening')
        const copy = { ...opening, id, ownerId: stair.id, parentId: arrival.id }
        transformClonedNodes([copy], opsOf(source))
        draft[id] = copy
      }
    sendStairUp(stair, arrival?.id ?? null)
  }
}

/**
 * A ground footprint carries its lift into the storey stack. Repeating
 * that lift on its upper copy would add the foundation height a second time.
 */
export function groundPlateRebases(
  nodes: Nodes,
  draft: Nodes,
  sourceByCopy: ReadonlyMap<string, string>,
): NodeUpdate[] {
  return Object.values(draft).flatMap((node) => {
    const source = nodes[(sourceByCopy.get(node.id) ?? node.id) as AnyNodeId]
    if (
      !isNativeSlab(node) ||
      node.plateRole !== 'base' ||
      !isNativeSlab(source) ||
      !(
        floorPlateAtGroundContact(nodes, source) ||
        (sourceByCopy.has(node.id) && source.foundation?.type === 'solid')
      ) ||
      floorPlateAtGroundContact(draft, node)
    )
      return []
    const reference = supportDerivedFloorHeight(draft, node)
    return [
      {
        id: node.id,
        data: {
          floorHeight: undefined,
          referenceFloorElevation: reference,
          elevation: reference - DEFAULT_SLAB_ELEVATION + node.thickness,
          foundation: { type: 'none' as const },
        } as Partial<AnyNode>,
      },
    ]
  })
}

/** Writes updates into a draft; a field set to undefined goes. */
export function writeInto(draft: Nodes, updates: readonly NodeUpdate[]) {
  for (const { id, data } of updates) {
    draft[id] = { ...draft[id], ...data } as AnyNode
    for (const [key, value] of Object.entries(data))
      if (value === undefined) delete (draft[id] as Record<string, unknown>)[key]
  }
}

/** Every created node after the created node it goes in, as a writer that adds one by one needs. */
function parentsFirst(created: readonly AnyNode[]): AnyNode[] {
  const byId = new Map<string, AnyNode>(created.map((node) => [node.id, node]))
  const ordered = new Set<AnyNode>()
  const visiting = new Set<AnyNode>()
  const visit = (node: AnyNode) => {
    if (visiting.has(node)) return
    visiting.add(node)
    const parent = node.parentId && byId.get(node.parentId)
    if (parent) visit(parent)
    ordered.add(node)
  }
  created.forEach(visit)
  return [...ordered]
}

/** What makes `after` of `nodes`; `rebases` are written whole, their cleared fields with them. */
export function changesInto(
  nodes: Nodes,
  after: Record<string, AnyNode>,
  rebases: readonly NodeUpdate[],
): { created: AnyNode[]; updates: NodeUpdate[] } {
  const updates = Object.values(after).flatMap((node) => {
    const old = nodes[node.id]
    if (!old || JSON.stringify(old) === JSON.stringify(node)) return []
    const data = Object.fromEntries(
      [...new Set([...Object.keys(old), ...Object.keys(node)])]
        .filter(
          (key) =>
            JSON.stringify((old as Record<string, unknown>)[key]) !==
            JSON.stringify((node as Record<string, unknown>)[key]),
        )
        .map((key) => [key, (node as Record<string, unknown>)[key]]),
    ) as Partial<AnyNode>
    const rebase = rebases.find((change) => change.id === node.id)
    return [{ id: node.id, data: { ...data, ...rebase?.data } as Partial<AnyNode> }]
  })
  return { created: parentsFirst(Object.values(after).filter((node) => !nodes[node.id])), updates }
}
