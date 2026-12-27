import { floorPlateAtGroundContact, supportDerivedFloorHeight } from '../lib/floor-foundation-datum'
import { expandFloorIntentChanges } from '../lib/floor-intent-changes'
import { adjacentLevelId, isDrawnOwnedOpening, openingsOwnedBy } from '../lib/floor-opening-intent'
import { getDefaultLevelName } from '../lib/level-name'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { capabilityOf, nodeRegistry } from '../registry/registry'
import { roofFaceOf } from '../registry/roofs'
import { queryNodes, roomById } from '../runtime/node-queries'
import type { BuildingNode } from '../schema'
import { type AnyNode, type AnyNodeId, generateId, type LevelNode, UnitNode } from '../schema'
import { hasNativeTrait, isNativeSlab } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { isRoofLevel, isStoreyContent } from '../services/roof-level'
import { seatRoofs, topsOffTheirRoofs, topsOffTheirRoofsNote } from '../services/roof-move'
import { cloneLevelSubtree } from '../utils/clone-scene-graph'
import { copyLinks } from '../utils/declared-references'

export type LevelDuplicatePreset =
  | 'everything'
  | 'structure'
  | 'structure-materials'
  | 'structure-furniture'

function shouldKeepNode(node: AnyNode, preset: LevelDuplicatePreset) {
  const rule = capabilityOf(node, 'levelCopy')
  if (rule === false) return false
  return (
    preset === 'everything' ||
    preset === 'structure-furniture' ||
    rule?.structure ||
    nodeRegistry.forNode(node)?.category === 'structure' ||
    roofFaceOf(node) !== undefined
  )
}

function stripMaterials(node: AnyNode): AnyNode {
  const rule = capabilityOf(node, 'levelCopy')
  if (rule === false || !rule?.materials) return node
  const next = { ...node } as Record<string, unknown>
  for (const field of rule.materials) {
    delete next[field]
    delete next[`${field}Preset`]
  }
  return next as AnyNode
}

function findLevelBuildingId(nodes: Record<AnyNodeId, AnyNode>, levelId: AnyNodeId) {
  for (const node of queryNodes<BuildingNode>(nodes, { type: 'building' })) {
    if (!Array.isArray(node.children)) {
      continue
    }

    if ((node.children as AnyNodeId[]).includes(levelId)) {
      return node.id as AnyNodeId
    }
  }

  return undefined
}

/** The building a level belongs to; a bootstrap level may only be listed in its children. */
export function levelBuildingId(nodes: Record<AnyNodeId, AnyNode>, level: LevelNode) {
  return (level.parentId as AnyNodeId | null) ?? findLevelBuildingId(nodes, level.id)
}

export function buildLevelDuplicateCreateOps({
  nodes,
  level,
  levels,
  preset,
  position = 'above',
}: {
  nodes: Record<AnyNodeId, AnyNode>
  level: LevelNode
  levels: LevelNode[]
  preset: LevelDuplicatePreset
  /** Below, the copy takes the original's floor and the original moves up with the rest. */
  position?: 'above' | 'below'
}): {
  createOps: { node: AnyNode; parentId: AnyNodeId | undefined }[]
  newLevelId: AnyNodeId
  shiftedLevels: { id: LevelNode['id']; level: number; name?: undefined }[]
  updateOps: { id: AnyNodeId; data: Partial<AnyNode> }[]
  skippedNodes: AnyNode[]
  notes: string[]
} {
  const { clonedNodes, newLevelId, idMap } = cloneLevelSubtree(nodes, level.id)
  const parentBuildingId = levelBuildingId(nodes, level)
  const nextLevelNumber = position === 'above' ? level.level + 1 : level.level
  // Only the floors in the way move up: a free floor index above the copy (floors deleted before
  // copying, as the agents' build guide does) is filled, not carried up. Pushing every floor above
  // sent a tall build's floor 8 from index 7 to 10.
  const shiftedLevels: { id: LevelNode['id']; level: number; name?: undefined }[] = []
  let free = nextLevelNumber
  for (const entry of levels
    .filter(
      (candidate) =>
        (position === 'below' || candidate.id !== level.id) && candidate.level >= nextLevelNumber,
    )
    .sort((a, b) => a.level - b.level)) {
    if (entry.level > free) break
    shiftedLevels.push({
      id: entry.id,
      level: entry.level + 1,
      // A stored placeholder would pin the old floor's name; cleared, it reads by its new place.
      ...(entry.name === getDefaultLevelName(entry.level) || entry.name === `Level ${entry.level}`
        ? { name: undefined }
        : {}),
    })
    free = entry.level + 1
  }

  const filteredNodes = clonedNodes
    .filter((node) => shouldKeepNode(node, preset))
    .map((node) => (preset === 'structure' ? stripMaterials(node) : node))

  for (const node of filteredNodes)
    if (node.metadata?.isNew) {
      // Kept, a saved placement flag would make the copy a draft, which is never saved.
      const { isNew: _isNew, ...metadata } = node.metadata
      node.metadata = metadata
    }

  const keptIds = new Set(filteredNodes.map((node) => node.id))

  const cleanedNodes = filteredNodes.map((node) => {
    if (!('children' in node && Array.isArray(node.children))) {
      return node
    }

    return {
      ...node,
      children: node.children.filter((childId) => keptIds.has(childId as AnyNodeId)),
    } as AnyNode
  })

  if (
    parentBuildingId &&
    (nodes[parentBuildingId]?.type === 'building' ? nodes[parentBuildingId] : undefined)
  ) {
    for (const unit of queryNodes<UnitNode>(nodes, { type: 'unit', parentId: parentBuildingId })) {
      if (
        unit.members.length === 0 ||
        !unit.members.every((id) => {
          const zone = roomById(nodes, id)
          const remapped = idMap.get(id)
          return (
            zone &&
            zone.parentId === level.id &&
            remapped !== undefined &&
            keptIds.has(remapped as AnyNodeId)
          )
        })
      )
        continue
      const copy = UnitNode.parse({
        ...unit,
        id: undefined,
        parentId: parentBuildingId,
        name: `${unit.name} copy`,
      })
      copyLinks(copy, idMap, 'level-duplication')
      cleanedNodes.push(copy)
    }
  }

  const copy = cleanedNodes.find((node) => node.id === newLevelId) as LevelNode
  copy.level = nextLevelNumber
  // A walled level someone declared the roof level is a storey once copied: the copy is one.
  if (
    isRoofLevel(copy) &&
    cleanedNodes.some(
      (node) => node.parentId === newLevelId && isStoreyContent(node.type, node.metadata),
    )
  ) {
    const { role: _role, ...metadata } = copy.metadata
    copy.metadata = metadata
  }
  // Unnamed like a level from the add buttons, so it reads by its place in the building.
  delete copy.name
  copy.baseElevation = 0
  copy.parentId = parentBuildingId ?? null
  const draft = {
    ...nodes,
    ...Object.fromEntries(shiftedLevels.map(({ id, ...data }) => [id, { ...nodes[id], ...data }])),
    ...Object.fromEntries(cleanedNodes.map((node) => [node.id, node])),
  } as Record<AnyNodeId, AnyNode>

  const arrival = levels
    .map(({ id }) => draft[id] as LevelNode)
    .filter((n) => n.parentId === copy.parentId && n.level > copy.level)
    .sort((a, b) => a.level - b.level)[0]
  const sourceByCopy = new Map([...idMap].map(([source, target]) => [target, source]))
  const drawnArrival = (stairId: string, levelId: string) =>
    openingsOwnedBy(nodes, stairId).filter(
      (o) => o.parentId === levelId && o.drawnOn === 'floor' && isDrawnOwnedOpening(o),
    )
  const over = adjacentLevelId(nodes, level.id, 1)
  for (const stair of cleanedNodes) {
    if (!hasNativeTrait(stair, 'verticalTravel') || !hasNativeTrait(stair, 'assembly')) continue
    // What it stands on is said by its support, which the copy's floors may yet change.
    delete stair.base
    if (!stair.toLevelId || stair.deckSlabId) continue
    // It arrives through the opening somebody drew for the one it is a copy of, if that went up
    // one storey as well: over a longer way the outline is of another part of it.
    for (const opening of arrival && stair.toLevelId === over
      ? drawnArrival(sourceByCopy.get(stair.id)!, stair.toLevelId)
      : []) {
      const id = generateId('floor-opening')
      draft[id] = { ...opening, id, ownerId: stair.id, parentId: arrival!.id }
    }
    stair.toLevelId = arrival?.id ?? null
    if (stair.top && arrival) stair.top = { ...stair.top, target: arrival.id }
    else if (!arrival) delete stair.top
  }
  // One that went up to the next storey goes up to the copy put between.
  const next = position === 'above' && shiftedLevels.find((n) => n.level === nextLevelNumber + 1)
  for (const { id } of next ? queryNodes(nodes, { parentId: level.id }) : []) {
    const stair = draft[id]!
    if (!hasNativeTrait(stair, 'verticalTravel') || !hasNativeTrait(stair, 'assembly')) continue
    if (!next || stair.toLevelId !== next.id || stair.deckSlabId) continue
    draft[id] = {
      ...stair,
      toLevelId: copy.id,
      ...(stair.top && { top: { ...stair.top, target: copy.id } }),
    }
    // What somebody drew in the floor it came up to is drawn in the one it comes up to now.
    for (const opening of drawnArrival(id, next.id))
      draft[opening.id] = { ...opening, parentId: copy.id }
  }
  // A ground footprint carries its lift into the storey stack. Repeating
  // that lift on its upper copy would add the foundation height a second time.
  const constructionChanges = Object.values(draft).flatMap((node) => {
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
  // What the roof no longer stands over lets it go before the rooms are worked out: one still
  // reaching for it would take the floor of the storey put between them.
  const off = topsOffTheirRoofs(nodes, draft)
  for (const { id, data } of [...expandFloorIntentChanges(draft, constructionChanges), ...off]) {
    draft[id] = { ...draft[id], ...data } as AnyNode
    for (const [key, value] of Object.entries(data))
      if (value === undefined) delete (draft[id] as Record<string, unknown>)[key]
  }

  // The floors and ceilings are copied with all that was done to them, and settle where they are.
  const generated = reconcileSceneStructure({
    nodes: draft,
    levelIds: [newLevelId],
    mintId: generateId,
  }).nodes as Record<string, AnyNode>
  const created = Object.values(generated).filter((node) => !nodes[node.id])
  const updateOps = Object.values(generated).flatMap((node) => {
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
    const rebase = constructionChanges.find((change) => change.id === node.id)
    return [{ id: node.id, data: { ...data, ...rebase?.data } as Partial<AnyNode> }]
  })
  // The copy's roofs on its walls go to the level above it, as every roof writer seats them.
  const seated = seatRoofs(nodes, {
    create: created.map((node) => ({
      node,
      parentId:
        node.id === newLevelId
          ? (parentBuildingId ?? undefined)
          : ((node.parentId as AnyNodeId | null) ?? undefined),
    })),
    update: updateOps,
  })
  const left = (kind: string) => off.filter(({ id }) => nodes[id]?.type === kind).length
  return {
    createOps: seated.changes.create,
    newLevelId,
    shiftedLevels,
    updateOps: seated.changes.update,
    skippedNodes: clonedNodes.filter((node) => !keptIds.has(node.id as AnyNodeId)),
    notes: [
      ...seated.notes,
      ...(left('wall') + left('zone') ? [topsOffTheirRoofsNote(left('wall'), left('zone'))] : []),
    ],
  }
}
