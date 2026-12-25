import { floorPlateAtGroundContact, supportDerivedFloorHeight } from '../lib/floor-foundation-datum'
import { expandFloorIntentChanges } from '../lib/floor-intent-changes'
import { getDefaultLevelName } from '../lib/level-name'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { nodeRegistry } from '../registry/registry'
import { roofFaceOf } from '../registry/roofs'
import { type AnyNode, type AnyNodeId, generateId, type LevelNode, UnitNode } from '../schema'
import { hasNativeTrait, isNativeSlab } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { isRoofLevel, isStoreyContent } from '../services/roof-level'
import { seatRoofs } from '../services/roof-move'
import { cloneLevelSubtree } from '../utils/clone-scene-graph'

export type LevelDuplicatePreset =
  | 'everything'
  | 'structure'
  | 'structure-materials'
  | 'structure-furniture'

const NON_DUPLICABLE_NODE_TYPES = new Set<AnyNode['type']>(['scan', 'guide', 'spawn'])
/** Kept whatever is registered; every other kind that says it is structure is kept with them. */
const STRUCTURAL_NODE_TYPES = new Set<AnyNode['type']>([
  'level',
  'wall',
  'fence',
  'zone',
  'slab',
  'ceiling',
  'roof',
  'roof-segment',
  'dormer',
  'stair',
  'stair-segment',
  'window',
  'door',
])

function shouldKeepNode(node: AnyNode, preset: LevelDuplicatePreset) {
  if (NON_DUPLICABLE_NODE_TYPES.has(node.type)) return false
  if (preset === 'everything') return true
  if (preset === 'structure-furniture') return true
  if (preset === 'structure' || preset === 'structure-materials') {
    // A roof's faces of other kinds (`capabilities.roofs`) are the roof, as its segments are.
    return (
      STRUCTURAL_NODE_TYPES.has(node.type) ||
      nodeRegistry.forNode(node)?.category === 'structure' ||
      roofFaceOf(node) !== undefined
    )
  }
  return true
}

/**
 * Material field keys per kind, used by the `structure` duplicate preset
 * to strip materials from the cloned subtree. Lookup table replaces the
 * legacy per-kind switch — the Phase 6 grep gate flagged `case '<kind>':`
 * in this file as the remaining per-kind dispatch outside the registry.
 *
 * Future: move this to a `capabilities.materialFields` declaration on
 * each kind's `NodeDefinition` so adding a new kind with materials is a
 * registry-only edit. Today the registry doesn't surface material fields
 * in a uniform way (each kind's panel reads / writes them directly), so
 * this map mirrors the legacy behavior 1:1.
 */
const MATERIAL_FIELDS_BY_KIND: Record<string, ReadonlyArray<string>> = {
  wall: [
    'material',
    'materialPreset',
    'interiorMaterial',
    'interiorMaterialPreset',
    'exteriorMaterial',
    'exteriorMaterialPreset',
  ],
  slab: ['material', 'materialPreset'],
  ceiling: ['material', 'materialPreset'],
  fence: ['material', 'materialPreset'],
  column: ['material', 'materialPreset'],
  shelf: ['material', 'materialPreset'],
  'roof-segment': ['material', 'materialPreset'],
  'stair-segment': ['material', 'materialPreset'],
  window: ['material', 'materialPreset'],
  door: ['material', 'materialPreset'],
  roof: [
    'material',
    'materialPreset',
    'topMaterial',
    'topMaterialPreset',
    'edgeMaterial',
    'edgeMaterialPreset',
    'wallMaterial',
    'wallMaterialPreset',
  ],
  stair: [
    'material',
    'materialPreset',
    'railingMaterial',
    'railingMaterialPreset',
    'treadMaterial',
    'treadMaterialPreset',
    'sideMaterial',
    'sideMaterialPreset',
  ],
}

function stripMaterials(node: AnyNode): AnyNode {
  const fields = MATERIAL_FIELDS_BY_KIND[node.type]
  if (!fields) return node
  const next = { ...node } as Record<string, unknown>
  for (const field of fields) delete next[field]
  return next as AnyNode
}

function findLevelBuildingId(nodes: Record<AnyNodeId, AnyNode>, levelId: AnyNodeId) {
  for (const node of Object.values(nodes)) {
    if (node.type !== 'building' || !('children' in node) || !Array.isArray(node.children)) {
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

  if (parentBuildingId && nodes[parentBuildingId]?.type === 'building') {
    for (const unit of Object.values(nodes)) {
      if (
        unit.type !== 'unit' ||
        unit.parentId !== parentBuildingId ||
        unit.members.length === 0 ||
        !unit.members.every((id) => {
          const zone = nodes[id]
          const remapped = idMap.get(id)
          return (
            zone?.type === 'zone' &&
            zone.parentId === level.id &&
            remapped !== undefined &&
            keptIds.has(remapped as AnyNodeId)
          )
        })
      )
        continue
      cleanedNodes.push(
        UnitNode.parse({
          ...unit,
          id: undefined,
          parentId: parentBuildingId,
          name: `${unit.name} copy`,
          members: unit.members.map((id) => idMap.get(id)),
        }),
      )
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
  for (const stair of cleanedNodes) {
    if (
      !hasNativeTrait(stair, 'verticalTravel') ||
      !hasNativeTrait(stair, 'assembly') ||
      !stair.toLevelId ||
      stair.deckSlabId
    )
      continue
    stair.toLevelId = arrival?.id ?? null
    if (stair.top && arrival) stair.top = { ...stair.top, target: arrival.id }
    else if (!arrival) delete stair.top
  }
  // A ground footprint carries its lift into the storey stack. Repeating
  // that lift on its upper copy would add the foundation height a second time.
  const sourceByCopy = new Map([...idMap].map(([source, target]) => [target, source]))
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
  for (const { id, data } of expandFloorIntentChanges(draft, constructionChanges)) {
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
  return {
    createOps: seated.changes.create,
    newLevelId,
    shiftedLevels,
    updateOps: seated.changes.update,
    skippedNodes: clonedNodes.filter((node) => !keptIds.has(node.id as AnyNodeId)),
    notes: seated.notes,
  }
}
