import { expandFloorIntentChanges } from '../lib/floor-intent-changes'
import {
  composeLevelInstanceTransform,
  type LevelMirrorAxis,
  normalizeAngleDeg,
  resolveLinkedLevelPrototype,
} from '../lib/level-instance'
import { getDefaultLevelName } from '../lib/level-name'
import { transformClonedNodes } from '../lib/plan-node-transform'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { capabilityOf, nodeRegistry } from '../registry/registry'
import { roofFaceOf } from '../registry/roofs'
import { queryNodes } from '../runtime/node-queries'
import { type AnyNode, type AnyNodeId, type BuildingNode, generateId, LevelNode } from '../schema'
import { isRoofLevel, isStoreyContent, type RoofHostRefusal } from '../services/roof-level'
import { seatRoofs, topsOffTheirRoofs, topsOffTheirRoofsNote } from '../services/roof-move'
import { cloneLevelSubtree } from '../utils/clone-scene-graph'
import {
  changesInto,
  climbs,
  copiedUnits,
  drawnArrivals,
  groundPlateRebases,
  linkedPlanOps,
  sendCopiedStairsUp,
  sendStairUp,
  stairsToInserted,
  writeInto,
} from './level-copy'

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

/** The clones a preset copies, none of them a draft, each naming only children copied with it. */
function keptCopies(clonedNodes: readonly AnyNode[], preset: LevelDuplicatePreset) {
  const kept = clonedNodes
    .filter((node) => shouldKeepNode(node, preset))
    .map((node) => (preset === 'structure' ? stripMaterials(node) : node))
  for (const node of kept)
    if (node.metadata?.isNew) {
      // Kept, a saved placement flag would make the copy a draft, which is never saved.
      const { isNew: _isNew, ...metadata } = node.metadata
      node.metadata = metadata
    }
  const keptIds = new Set<string>(kept.map((node) => node.id))
  const copies = kept.map((node) =>
    'children' in node && Array.isArray(node.children)
      ? ({ ...node, children: node.children.filter((id) => keptIds.has(id)) } as AnyNode)
      : node,
  )
  return { copies, keptIds }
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

export type ShiftedLevelEntry = { id: LevelNode['id']; level: number; name?: undefined }

/**
 * Makes room for `count` floors from `startFloor` up. Only the floors in the way move: a free floor
 * index above the new ones (floors deleted before copying, as the agents' build guide does) is
 * filled, not carried up. Pushing every floor above sent a tall build's floor 8 from index 7 to 10.
 */
export function computeLevelShiftOps(
  levels: readonly LevelNode[],
  sourceLevelId: LevelNode['id'],
  startFloor: number,
  count: number,
  position: 'above' | 'below',
): ShiftedLevelEntry[] {
  const shiftedLevels: ShiftedLevelEntry[] = []
  let lift = count
  let below = startFloor - 1
  for (const entry of levels
    .filter(
      (candidate) =>
        (position === 'below' || candidate.id !== sourceLevelId) && candidate.level >= startFloor,
    )
    .sort((a, b) => a.level - b.level)) {
    lift -= Math.max(0, entry.level - below - 1)
    if (lift <= 0) break
    shiftedLevels.push({
      id: entry.id,
      level: entry.level + lift,
      // A stored placeholder would pin the old floor's name; cleared, it reads by its new place.
      ...(entry.name === getDefaultLevelName(entry.level) || entry.name === `Level ${entry.level}`
        ? { name: undefined }
        : {}),
    })
    below = entry.level
  }
  return shiftedLevels
}

/** Stacks `count` storeys that show `prototype`'s content, each mirrored and turned a step on. */
export function buildLinkedLevelDuplicateOps({
  level,
  levels,
  parentBuildingId,
  prototype,
  baseRotationDeg,
  baseMirrorAxis,
  count,
  position = 'above',
  rotationStepDeg = 0,
  mirrorAxis = 'none',
  mirrorAlternating = false,
  name,
  namePrefix,
}: {
  level: LevelNode
  levels: readonly LevelNode[]
  parentBuildingId: AnyNodeId
  prototype: LevelNode
  baseRotationDeg: number
  baseMirrorAxis: LevelMirrorAxis
  count: number
  position?: 'above' | 'below'
  rotationStepDeg?: number
  mirrorAxis?: LevelMirrorAxis
  mirrorAlternating?: boolean
  name?: string
  namePrefix?: string
}) {
  const startFloor = position === 'above' ? level.level + 1 : level.level
  const shiftedLevels = computeLevelShiftOps(levels, level.id, startFloor, count, position)
  const createdLevels: LevelNode[] = []

  for (let i = 0; i < count; i += 1) {
    const composed = composeLevelInstanceTransform(
      { rotationDeg: baseRotationDeg, mirrorAxis: baseMirrorAxis },
      {
        rotationDeg: normalizeAngleDeg(rotationStepDeg * (i + 1)),
        mirrorAxis: mirrorAlternating && i % 2 === 1 ? 'none' : mirrorAxis,
      },
    )
    const floorName = namePrefix || (count > 1 && name)
    createdLevels.push(
      LevelNode.parse({
        id: generateId('level'),
        parentId: parentBuildingId,
        level: startFloor + i,
        baseElevation: 0,
        ...(prototype.height !== undefined ? { height: prototype.height } : {}),
        children: [],
        instanceOf: { prototypeLevelId: prototype.id, ...composed },
        ...(count === 1 && name ? { name } : floorName ? { name: `${floorName} ${i + 1}` } : {}),
      }),
    )
  }

  return {
    createOps: createdLevels.map((node) => ({
      node: node as AnyNode,
      parentId: parentBuildingId,
    })),
    updateOps: shiftedLevels.map(({ id, ...data }) => ({ id, data: data as Partial<AnyNode> })),
    createdLevels,
    newLevelId: createdLevels[0]!.id,
    shiftedLevels,
  }
}

/**
 * What linked storeys put over a level change below them: its stairs that went up to the next
 * storey go up to the first of them, and what was attached to a roof that stands over them now is
 * back at the top of its own storey.
 */
export function buildUnderLinkedLevelsOps(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
  { createdLevels, shiftedLevels }: ReturnType<typeof buildLinkedLevelDuplicateOps>,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const draft = { ...nodes }
  for (const { id, ...data } of shiftedLevels) draft[id] = { ...nodes[id], ...data } as LevelNode
  for (const created of createdLevels) draft[created.id] = created
  const [first] = createdLevels
  const next = levelOver(
    queryNodes<LevelNode>(nodes, { type: 'level' }).filter(
      (candidate) => candidate.id !== level.id && candidate.parentId === level.parentId,
    ),
    level.level,
  )
  const stairs =
    first && next && first.level > level.level
      ? stairsToInserted(nodes, { from: level.id, next: next.id, inserted: first.id })
      : []
  return [
    ...stairs.map(({ id, toLevelId, top }) => ({
      id,
      data: { toLevelId, ...(top ? { top } : {}) } as Partial<AnyNode>,
    })),
    ...topsOffTheirRoofs(nodes, draft),
  ]
}

/** The lowest level over the floor `index` of a building. */
const levelOver = (levels: readonly LevelNode[], index: number) =>
  levels.reduce<LevelNode | undefined>(
    (over, level) => (level.level > index && (!over || level.level < over.level) ? level : over),
    undefined,
  )

/**
 * Sends the stairs of `fromLevel` up to the level over it: those that arrive somewhere, and those
 * of `forceConnectToAbove`, which had nowhere to go when they were copied.
 */
export function remapClonedStairLevels(
  cloned: readonly AnyNode[],
  buildingLevels: readonly LevelNode[],
  fromLevel: LevelNode,
  options?: { forceConnectToAbove?: ReadonlySet<string> },
): void {
  const above = levelOver(buildingLevels, fromLevel.level)?.id ?? null
  for (const stair of cloned) {
    if (!climbs(stair)) continue
    if (stair.fromLevelId !== null) stair.fromLevelId = fromLevel.id
    if (stair.toLevelId || options?.forceConnectToAbove?.has(stair.id)) sendStairUp(stair, above)
  }
}

/**
 * Gives a linked storey content of its own: a copy of its prototype's, mirrored and turned as the
 * storey stands it, next to what was already put on the storey.
 */
export function buildDetachLevelInstanceOps({
  nodes,
  level,
  prototype,
  rotationDeg,
  mirrorAxis,
}: {
  nodes: Record<AnyNodeId, AnyNode>
  level: LevelNode
  prototype: LevelNode
  rotationDeg: number
  mirrorAxis: LevelMirrorAxis
}): {
  createOps: { node: AnyNode; parentId: AnyNodeId | undefined }[]
  updateOps: { id: AnyNodeId; data: Partial<AnyNode> }[]
  createdNodes: AnyNode[]
} {
  const { clonedNodes, idMap } = cloneLevelSubtree(nodes, prototype.id, level.id)
  const parentBuildingId = levelBuildingId(nodes, level)
  const { copies, keptIds } = keptCopies(clonedNodes, 'everything')
  const ops = linkedPlanOps({ rotationDeg, mirrorAxis })
  const content = copies.filter((node) => node.id !== level.id)
  transformClonedNodes(content, ops, nodes)
  content.push(...copiedUnits(nodes, parentBuildingId, [prototype.id], idMap, keptIds))

  const copiedLevel = copies.find((node) => node.id === level.id) as LevelNode
  const detached: LevelNode = {
    ...level,
    height: level.height ?? prototype.height,
    children: [...new Set([...level.children.filter((id) => nodes[id]), ...copiedLevel.children])],
  }
  delete detached.instanceOf
  const draft = {
    ...nodes,
    ...Object.fromEntries(content.map((node) => [node.id, node])),
    [level.id]: detached,
  } as Record<AnyNodeId, AnyNode>

  const sourceByCopy = new Map([...idMap].map(([source, target]) => [target, source]))
  const siblings = queryNodes<LevelNode>(nodes, { type: 'level' }).filter(
    (candidate) => levelBuildingId(nodes, candidate) === parentBuildingId,
  )
  sendCopiedStairsUp({
    ...{ nodes, draft, sourceByCopy, copies: content },
    arrival: levelOver(siblings, level.level),
    opsOf: () => ops,
  })
  const rebases = groundPlateRebases(nodes, draft, sourceByCopy)
  // Read as a storey put there now: its walls and rooms are copies, and hold on to the roof their
  // originals follow only where that stands over this storey.
  const { [level.id]: _linked, ...before } = nodes
  const off = topsOffTheirRoofs(before as Record<AnyNodeId, AnyNode>, draft)
  writeInto(draft, [
    ...expandFloorIntentChanges(draft, rebases),
    ...off.filter(({ id }) => !nodes[id]),
  ])

  const after = reconcileSceneStructure({
    nodes: draft,
    levelIds: [level.id],
    mintId: generateId,
  }).nodes as Record<string, AnyNode>
  const { created, updates } = changesInto(nodes, after, rebases)
  return {
    createOps: created.map((node) => ({
      node,
      parentId: (node.parentId as AnyNodeId | null) ?? undefined,
    })),
    updateOps: updates,
    createdNodes: created,
  }
}

export function buildLevelDuplicateCreateOps({
  nodes,
  level,
  anchorLevel = level,
  levels,
  preset,
  position = 'above',
}: {
  nodes: Record<AnyNodeId, AnyNode>
  /** The level copied. A linked storey is copied as it looks, content of its own and all. */
  level: LevelNode
  /** The level the copy goes above or below, when not the one it is a copy of. */
  anchorLevel?: LevelNode
  levels: LevelNode[]
  preset: LevelDuplicatePreset
  /** Below, the copy takes the anchor's floor and the anchor moves up with the rest. */
  position?: 'above' | 'below'
}):
  | RoofHostRefusal
  | {
      createOps: { node: AnyNode; parentId: AnyNodeId | undefined }[]
      newLevelId: AnyNodeId
      shiftedLevels: ShiftedLevelEntry[]
      updateOps: { id: AnyNodeId; data: Partial<AnyNode> }[]
      skippedNodes: AnyNode[]
      /** The copied stairs that arrived at a level where they were copied from. */
      stairsWithDestination: string[]
      notes: string[]
    } {
  const linked = resolveLinkedLevelPrototype(nodes, level)
  const source = linked?.prototype ?? level
  const { clonedNodes, newLevelId, idMap } = cloneLevelSubtree(nodes, source.id)
  const ops = linked ? linkedPlanOps(linked) : []
  if (linked) {
    const root = clonedNodes.find((node) => node.id === newLevelId) as LevelNode
    transformClonedNodes(
      clonedNodes.filter((node) => node !== root),
      ops,
      { ...nodes, [newLevelId]: root },
    )
    // What was put on the linked storey itself stands there already.
    const own = cloneLevelSubtree(nodes, level.id, newLevelId)
    for (const node of own.clonedNodes)
      if (node.id !== newLevelId) clonedNodes.push(node)
      else root.children.push(...(node as LevelNode).children)
    for (const [id, target] of own.idMap) idMap.set(id, target)
    root.height = level.height ?? source.height
  }
  const parentBuildingId = levelBuildingId(nodes, anchorLevel)
  const nextLevelNumber = position === 'above' ? anchorLevel.level + 1 : anchorLevel.level
  const shiftedLevels = computeLevelShiftOps(levels, anchorLevel.id, nextLevelNumber, 1, position)

  const { copies, keptIds } = keptCopies(clonedNodes, preset)
  copies.push(...copiedUnits(nodes, parentBuildingId, [source.id, level.id], idMap, keptIds))

  const copy = copies.find((node) => node.id === newLevelId) as LevelNode
  copy.level = nextLevelNumber
  delete copy.instanceOf
  // A walled level someone declared the roof level is a storey once copied: the copy is one.
  if (
    isRoofLevel(copy) &&
    copies.some((node) => node.parentId === newLevelId && isStoreyContent(node.type, node.metadata))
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
    ...Object.fromEntries(copies.map((node) => [node.id, node])),
  } as Record<AnyNodeId, AnyNode>

  const sourceByCopy = new Map([...idMap].map(([from, target]) => [target, from]))
  const stairsWithDestination = copies.flatMap((node) =>
    climbs(node) && node.toLevelId ? [node.id] : [],
  )
  sendCopiedStairsUp({
    ...{ nodes, draft, sourceByCopy, copies },
    arrival: levelOver(
      levels.map(({ id }) => draft[id] as LevelNode).filter((n) => n.parentId === copy.parentId),
      copy.level,
    ),
    opsOf: (node) => (node.parentId === source.id ? ops : []),
  })
  // One that went up to the next storey goes up to the copy put between.
  const next = position === 'above' && shiftedLevels.find((n) => n.level === nextLevelNumber + 1)
  if (next) {
    const between = { from: anchorLevel.id, next: next.id, inserted: copy.id }
    for (const stair of stairsToInserted(nodes, between)) {
      draft[stair.id] = stair
      // What somebody drew in the floor it came up to is drawn in the one it comes up to now.
      for (const opening of drawnArrivals(nodes, stair.id, next.id))
        draft[opening.id] = { ...opening, parentId: copy.id }
    }
  }
  const rebases = groundPlateRebases(nodes, draft, sourceByCopy)
  // What the roof no longer stands over lets it go before the rooms are worked out: one still
  // reaching for it would take the floor of the storey put between them.
  const off = topsOffTheirRoofs(nodes, draft)
  writeInto(draft, [...expandFloorIntentChanges(draft, rebases), ...off])

  // The floors and ceilings are copied with all that was done to them, and settle where they are.
  const after = reconcileSceneStructure({
    nodes: draft,
    levelIds: [newLevelId],
    mintId: generateId,
  }).nodes as Record<string, AnyNode>
  const { created, updates } = changesInto(nodes, after, rebases)
  // The copy's roofs on its walls go to the level above it, as every roof writer seats them.
  const seated = seatRoofs(nodes, {
    create: created.map((node) => ({
      node,
      parentId:
        node.id === newLevelId
          ? (parentBuildingId ?? undefined)
          : ((node.parentId as AnyNodeId | null) ?? undefined),
    })),
    update: updates,
  })
  if ('kind' in seated) return seated
  const left = (kind: string) => off.filter(({ id }) => nodes[id]?.type === kind).length
  return {
    createOps: seated.changes.create,
    newLevelId,
    shiftedLevels,
    updateOps: seated.changes.update,
    skippedNodes: clonedNodes.filter((node) => !keptIds.has(node.id)),
    stairsWithDestination,
    notes: [
      ...seated.notes,
      ...(left('wall') + left('zone') ? [topsOffTheirRoofsNote(left('wall'), left('zone'))] : []),
    ],
  }
}
