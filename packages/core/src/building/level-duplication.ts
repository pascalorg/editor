import { floorPlateAtGroundContact, supportDerivedFloorHeight } from '../lib/floor-foundation-datum'
import { expandFloorIntentChanges } from '../lib/floor-intent-changes'
import { footprintIoU } from '../lib/floor-plates'
import {
  composeLevelInstanceTransform,
  type LevelMirrorAxis,
  normalizeAngleDeg,
  resolveLinkedLevelPrototype,
} from '../lib/level-instance'
import { getDefaultLevelName } from '../lib/level-name'
import { type PlanTransformOp, transformClonedNodes } from '../lib/plan-node-transform'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { roofFaceOf } from '../registry/roofs'
import { isNode, queryNodes } from '../runtime/node-queries'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  generateId,
  LevelNode,
  SlabNode,
  StairNode,
  UnitNode,
  ZoneNode,
} from '../schema'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { isRoofLevel, isStoreyContent } from '../services/roof-level'
import { seatRoofs } from '../services/roof-move'
import { isDerivedNode } from '../store/derived-node-guard'
import { cloneLevelSubtree, remapNodeReferences } from '../utils/clone-scene-graph'

export type LevelDuplicatePreset =
  | 'everything'
  | 'structure'
  | 'structure-materials'
  | 'structure-furniture'

const NON_DUPLICABLE_NODE_TYPES = new Set<AnyNode['type']>(['scan', 'guide', 'spawn'])
const STRUCTURAL_NODE_TYPES = new Set<AnyNode['type']>([
  'level',
  'wall',
  'fence',
  'zone',
  'slab',
  'ceiling',
  'roof',
  'roof-segment',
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
    return STRUCTURAL_NODE_TYPES.has(node.type) || roofFaceOf(node) !== undefined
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

export type ShiftedLevelEntry = {
  id: LevelNode['id']
  level: number
  name?: undefined
}

/**
 * Shift only colliding existing floors upward to make room for `count` new consecutive floors
 * starting at `startFloor`, preserving any gaps past the shifted run.
 */
export function computeLevelShiftOps(
  levels: readonly LevelNode[],
  sourceLevelId: LevelNode['id'],
  startFloor: number,
  count: number,
  position: 'above' | 'below',
): ShiftedLevelEntry[] {
  const shiftedLevels: ShiftedLevelEntry[] = []
  let cursor = startFloor + count
  for (const entry of levels
    .filter(
      (candidate) =>
        (position === 'below' || candidate.id !== sourceLevelId) && candidate.level >= startFloor,
    )
    .sort((a, b) => a.level - b.level)) {
    if (entry.level >= cursor) break
    shiftedLevels.push({
      id: entry.id,
      level: cursor,
      // A stored placeholder would pin the old floor's name; cleared, it reads by its new place.
      ...(entry.name === getDefaultLevelName(entry.level) || entry.name === `Level ${entry.level}`
        ? { name: undefined }
        : {}),
    })
    cursor += 1
  }
  return shiftedLevels
}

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
    const stepMirror: LevelMirrorAxis =
      mirrorAlternating && mirrorAxis !== 'none' ? (i % 2 === 0 ? mirrorAxis : 'none') : mirrorAxis
    const stepRot = normalizeAngleDeg(rotationStepDeg * (i + 1))
    const composed = composeLevelInstanceTransform(
      { rotationDeg: baseRotationDeg, mirrorAxis: baseMirrorAxis },
      { rotationDeg: stepRot, mirrorAxis: stepMirror },
    )
    const floorName =
      count === 1 && name
        ? name
        : namePrefix
          ? `${namePrefix} ${i + 1}`
          : name && count > 1
            ? `${name} ${i + 1}`
            : undefined

    const minted = LevelNode.parse({
      id: generateId('level'),
      parentId: parentBuildingId,
      level: startFloor + i,
      baseElevation: 0,
      ...(prototype.height !== undefined ? { height: prototype.height } : {}),
      children: [],
      instanceOf: {
        prototype: { target: prototype.id },
        rotationDeg: composed.rotationDeg,
        mirrorAxis: composed.mirrorAxis,
      },
      ...(floorName ? { name: floorName } : {}),
    })
    createdLevels.push(minted)
  }

  const createOps = createdLevels.map((node) => ({
    node: node as AnyNode,
    parentId: parentBuildingId,
  }))
  const updateOps = shiftedLevels.map(({ id, ...data }) => ({
    id,
    data: data as Partial<AnyNode>,
  }))

  return {
    createOps,
    updateOps,
    createdLevels,
    newLevelId: createdLevels[0]!.id,
    shiftedLevels,
  }
}

export function remapClonedStairLevels(
  cloned: readonly AnyNode[],
  buildingLevels: readonly LevelNode[],
  fromLevel: LevelNode,
  options?: { forceConnectToAbove?: ReadonlySet<string> },
): void {
  const sorted = [...buildingLevels].sort((a, b) => a.level - b.level)
  const nextAbove = sorted.find((candidate) => candidate.level > fromLevel.level) ?? null
  for (const node of cloned) {
    if (!isNode(node, StairNode)) continue
    const stair = node
    if (stair.fromLevelId !== null) stair.fromLevelId = fromLevel.id
    if (stair.toLevelId !== null || options?.forceConnectToAbove?.has(stair.id)) {
      stair.toLevelId = nextAbove?.id ?? null
    }
  }
}

/**
 * Order created nodes topologically so every newly created parent appears before
 * its children (MCP `applyPatch` validates each `create.parentId` sequentially).
 */
function orderCreatedByParent(created: AnyNode[]): AnyNode[] {
  const byId = new Map<string, AnyNode>(created.map((node) => [node.id, node]))
  const ordered: AnyNode[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()

  const visit = (node: AnyNode) => {
    if (visited.has(node.id) || visiting.has(node.id)) return
    visiting.add(node.id)
    if (node.parentId && node.parentId !== node.id) {
      const parent = byId.get(node.parentId)
      if (parent) visit(parent)
    }
    visiting.delete(node.id)
    visited.add(node.id)
    ordered.push(node)
  }

  for (const node of created) {
    visit(node)
  }
  return ordered
}

/**
 * Copy-on-write materialization of a single linked level into an independent editable storey:
 * clones `prototype`'s subtree into `level.id`, transforms geometry by `mirrorAxis` then
 * `rotationDeg` around `(0, 0)`, remaps stairs, clears `instanceOf`, rebases ground foundations,
 * preserves any existing local children, and reconciles derived surfaces on `level.id`.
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
}) {
  const {
    clonedNodes,
    newLevelId: clonedProtoLevelId,
    idMap,
  } = cloneLevelSubtree(nodes, prototype.id)
  // Retarget the cloned root level id to the existing linked `level.id`.
  const targetIdMap = new Map<string, string>([[clonedProtoLevelId, level.id]])
  const parentBuildingId = levelBuildingId(nodes, level)

  const filteredNodes = clonedNodes
    .filter((node) => shouldKeepNode(node, 'everything'))
    .map((node) => remapNodeReferences(node, targetIdMap, false))

  const keptIds = new Set(filteredNodes.map((node) => node.id))
  const cleanedNodes = filteredNodes.map((node) => {
    if (!('children' in node && Array.isArray(node.children))) return node
    return {
      ...node,
      children: node.children.filter((childId) => keptIds.has(childId as AnyNodeId)),
    } as AnyNode
  })

  // Apply mirror first (across origin), then Y rotation (around origin) to match Three.js T*R*S.
  const ops: PlanTransformOp[] = []
  if (mirrorAxis !== 'none') {
    ops.push({ kind: 'mirror', axis: mirrorAxis, axisCoord: 0 })
  }
  if (rotationDeg !== 0) {
    ops.push({ kind: 'rotate', angleDeg: rotationDeg, center: [0, 0] })
  }
  const descendants = cleanedNodes.filter((node) => node.id !== level.id)
  if (ops.length > 0) {
    transformClonedNodes(descendants, ops, { [level.id]: level })
  }
  const parentBuilding = parentBuildingId ? nodes[parentBuildingId] : undefined
  const buildingLevels = isNode(parentBuilding, BuildingNode)
    ? queryNodes<LevelNode>(nodes, { type: 'level' }).filter(
        (candidate) =>
          candidate.parentId === parentBuilding.id ||
          parentBuilding.children.includes(candidate.id),
      )
    : [level]
  remapClonedStairLevels(descendants, buildingLevels, level)

  // Copy units whose rooms all live on the prototype level, remapped to the detached zones.
  const protoToDetached = new Map<string, string>()
  for (const [sourceId, clonedId] of idMap) {
    protoToDetached.set(sourceId, clonedId === clonedProtoLevelId ? level.id : clonedId)
  }
  if (parentBuildingId && isNode(nodes[parentBuildingId], BuildingNode)) {
    for (const unit of queryNodes<UnitNode>(nodes, { type: 'unit', parentId: parentBuildingId })) {
      if (
        unit.members.length === 0 ||
        !unit.members.every((id) => {
          const zone = nodes[id]
          const remapped = protoToDetached.get(id)
          return (
            isNode(zone, ZoneNode) &&
            zone.parentId === prototype.id &&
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
          members: unit.members.map((id) => protoToDetached.get(id)),
        }),
      )
    }
  }

  const clonedChildren =
    (cleanedNodes.find((n) => n.id === level.id) as LevelNode | undefined)?.children ?? []
  const existingLocalChildren = level.children.filter((cid) => Boolean(nodes[cid]))
  const detachedLevel: LevelNode = {
    ...level,
    height: level.height ?? prototype.height,
    children: [...new Set([...existingLocalChildren, ...clonedChildren])],
  }
  delete detachedLevel.instanceOf

  const draft = {
    ...nodes,
    ...Object.fromEntries(
      cleanedNodes.filter((node) => node.id !== level.id).map((node) => [node.id, node]),
    ),
    [level.id]: detachedLevel,
  } as Record<AnyNodeId, AnyNode>

  const sourceByCopy = new Map<string, string>()
  for (const [sourceId, targetId] of protoToDetached) {
    if (targetId !== level.id) sourceByCopy.set(targetId, sourceId)
  }

  const constructionChanges = queryNodes(draft, { type: 'slab' }).flatMap((node) => {
    const source = nodes[(sourceByCopy.get(node.id) ?? node.id) as AnyNodeId]
    if (
      !isNode(node, SlabNode) ||
      node.plateRole !== 'base' ||
      !isNode(source, SlabNode) ||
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

  const surfaces = descendants.filter(isDerivedNode).map((node) => draft[node.id] as typeof node)
  for (const surface of surfaces) delete draft[surface.id]
  draft[level.id] = {
    ...detachedLevel,
    children: detachedLevel.children.filter((id) => !!draft[id]),
  }
  let generated = reconcileSceneStructure({
    nodes: draft,
    levelIds: [level.id],
    mintId: generateId,
  }).nodes as Record<string, AnyNode>

  const surfaceIds = new Map<string, string>()
  for (const surface of surfaces) {
    const linked = isNode(surface, SlabNode)
      ? surface.zoneIds
      : isNode(surface, CeilingNode)
        ? [surface.zoneId]
        : []
    const target = queryNodes(generated, { type: surface.type, parentId: level.id })
      .filter((node) =>
        isNode(node, SlabNode) && isNode(surface, SlabNode)
          ? node.plateRole === surface.plateRole && node.zoneIds?.some((id) => linked?.includes(id))
          : isNode(node, CeilingNode) && linked?.includes(node.zoneId),
      )
      .sort((a, b) => {
        if (a.id === surface.id) return -1
        if (b.id === surface.id) return 1
        if (!isDerivedNode(a) || !isDerivedNode(b)) return 0
        const footprint = { outer: surface.polygon, holes: surface.holes ?? [] }
        return (
          footprintIoU(footprint, { outer: b.polygon, holes: b.holes ?? [] }) -
          footprintIoU(footprint, { outer: a.polygon, holes: a.holes ?? [] })
        )
      })[0]
    if (!target) continue
    surfaceIds.set(surface.id, target.id)
    if (isNode(target, SlabNode) && isNode(surface, SlabNode) && target.plateRole === 'base') {
      const {
        thickness,
        elevation,
        floorHeight,
        referenceFloorElevation,
        foundation,
        material,
        materialPreset,
        slots,
        name,
      } = surface
      generated[target.id] = {
        ...target,
        thickness,
        elevation,
        floorHeight,
        referenceFloorElevation,
        foundation,
        material,
        materialPreset,
        slots,
        name,
      }
    }
    if (isNode(target, CeilingNode) && isNode(surface, CeilingNode)) {
      generated[target.id] = {
        ...target,
        height: surface.height,
        material: surface.material,
        materialPreset: surface.materialPreset,
        slots: surface.slots,
      }
    }
  }
  for (const [id, node] of Object.entries(generated)) {
    if (sourceByCopy.has(id)) generated[id] = remapNodeReferences(node, surfaceIds, false)
  }
  for (const id of surfaceIds.values()) {
    const surface = generated[id]
    if (isNode(surface, CeilingNode)) {
      generated[id] = {
        ...surface,
        children: Object.entries(generated)
          .filter(([, node]) => node.parentId === id)
          .map(([childId]) => childId as CeilingNode['children'][number]),
      }
    }
  }
  generated = reconcileSceneStructure({
    nodes: generated,
    levelIds: [level.id],
    mintId: generateId,
  }).nodes as Record<string, AnyNode>

  const created = orderCreatedByParent(
    Object.entries(generated)
      .filter(([id]) => !nodes[id as AnyNodeId])
      .map(([, node]) => node),
  )
  const updateOps = Object.entries(generated).flatMap(([id, node]) => {
    const old = nodes[id as AnyNodeId]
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
    const rebase = constructionChanges.find((change) => change.id === id)
    return [{ id: id as AnyNodeId, data: { ...data, ...rebase?.data } as Partial<AnyNode> }]
  })

  // Explicitly ensure `instanceOf: undefined` is written on the detached level update.
  const levelUpdate = updateOps.find((op) => op.id === level.id)
  if (levelUpdate) {
    ;(levelUpdate.data as Record<string, unknown>).instanceOf = undefined
  } else {
    updateOps.push({
      id: level.id,
      data: {
        instanceOf: undefined,
        children: (generated[level.id] as LevelNode).children,
      } as Partial<AnyNode>,
    })
  }

  return {
    createOps: created.map((node) => ({
      node,
      parentId: (node.parentId as AnyNodeId | null) ?? undefined,
    })),
    updateOps,
    createdNodes: created,
  }
}

export function buildLevelDuplicateCreateOps({
  nodes,
  level,
  anchorLevel,
  levels,
  preset,
  position = 'above',
}: {
  nodes: Record<AnyNodeId, AnyNode>
  level: LevelNode
  /** Level whose floor index & shifting anchor this insertion; defaults to `level`. */
  anchorLevel?: LevelNode
  levels: LevelNode[]
  preset: LevelDuplicatePreset
  /** Below, the copy takes the original's floor and the original moves up with the rest. */
  position?: 'above' | 'below'
}) {
  const anchor = anchorLevel ?? level
  const resolvedLinked = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
  const sourceLevel = resolvedLinked?.prototype ?? level
  const { clonedNodes, newLevelId, idMap } = cloneLevelSubtree(nodes, sourceLevel.id)
  const parentBuildingId = levelBuildingId(nodes, anchor)
  const nextLevelNumber = position === 'above' ? anchor.level + 1 : anchor.level
  const shiftedLevels = computeLevelShiftOps(levels, anchor.id, nextLevelNumber, 1, position)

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
            zone.parentId === sourceLevel.id &&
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
  if (sourceLevel.id !== level.id) {
    copy.height = level.height ?? sourceLevel.height
  }
  delete copy.instanceOf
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

  if (resolvedLinked) {
    const ops: PlanTransformOp[] = []
    if (resolvedLinked.mirrorAxis !== 'none') {
      ops.push({ kind: 'mirror', axis: resolvedLinked.mirrorAxis, axisCoord: 0 })
    }
    if (resolvedLinked.rotationDeg !== 0) {
      ops.push({ kind: 'rotate', angleDeg: resolvedLinked.rotationDeg, center: [0, 0] })
    }
    if (ops.length > 0) {
      transformClonedNodes(
        cleanedNodes.filter((node) => node.id !== newLevelId),
        ops,
        { [newLevelId]: copy },
      )
    }
  }

  // Also clone any pre-existing local children directly attached to the linked source level
  // without re-applying the prototype mirror/rotation transform (they already live in level space).
  const extraSourceByCopy = new Map<string, string>()
  if (resolvedLinked && level.children.some((cid) => Boolean(nodes[cid]))) {
    const localClone = cloneLevelSubtree(nodes, level.id)
    const localRootMap = new Map<string, string>([[localClone.newLevelId, newLevelId]])
    const remappedLocal = localClone.clonedNodes
      .filter((node) => node.id !== localClone.newLevelId && shouldKeepNode(node, preset))
      .map((node) => {
        const mapped = remapNodeReferences(node, localRootMap, false)
        return preset === 'structure' ? stripMaterials(mapped) : mapped
      })
    const keptLocalIds = new Set(remappedLocal.map((node) => node.id))
    for (const [srcId, clonedId] of localClone.idMap) {
      if (srcId !== level.id && keptLocalIds.has(clonedId as AnyNodeId)) {
        extraSourceByCopy.set(clonedId, srcId)
      }
    }
    const addedTopChildren: AnyNodeId[] = []
    for (const node of remappedLocal) {
      const cleanedLocal =
        'children' in node && Array.isArray(node.children)
          ? ({
              ...node,
              children: node.children.filter((cid) => keptLocalIds.has(cid as AnyNodeId)),
            } as AnyNode)
          : node
      cleanedNodes.push(cleanedLocal)
      if (cleanedLocal.parentId === newLevelId) {
        addedTopChildren.push(cleanedLocal.id as AnyNodeId)
      }
    }
    if (addedTopChildren.length > 0) {
      copy.children = [...new Set([...copy.children, ...addedTopChildren])] as LevelNode['children']
    }
  }

  const shiftedById = new Map(shiftedLevels.map((entry) => [entry.id, entry.level]))
  const postShiftLevels = [
    ...levels.map((entry) =>
      shiftedById.has(entry.id) ? { ...entry, level: shiftedById.get(entry.id)! } : entry,
    ),
    copy,
  ]
  const stairsWithDestination = cleanedNodes
    .filter((node): node is StairNode => isNode(node, StairNode) && node.toLevelId !== null)
    .map((stair) => stair.id)
  remapClonedStairLevels(cleanedNodes, postShiftLevels, copy)
  const draft = {
    ...nodes,
    ...Object.fromEntries(shiftedLevels.map(({ id, ...data }) => [id, { ...nodes[id], ...data }])),
    ...Object.fromEntries(cleanedNodes.map((node) => [node.id, node])),
  } as Record<AnyNodeId, AnyNode>

  // A ground footprint carries its lift into the storey stack. Repeating
  // that lift on its upper copy would add the foundation height a second time.
  const sourceByCopy = new Map([...idMap].map(([source, target]) => [target, source]))
  for (const [copyId, sourceId] of extraSourceByCopy) {
    sourceByCopy.set(copyId, sourceId)
  }
  const constructionChanges = Object.values(draft).flatMap((node) => {
    const source = nodes[(sourceByCopy.get(node.id) ?? node.id) as AnyNodeId]
    if (
      node.type !== 'slab' ||
      node.plateRole !== 'base' ||
      source?.type !== 'slab' ||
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

  const surfaces = cleanedNodes.filter(isDerivedNode).map((node) => draft[node.id] as typeof node)
  for (const surface of surfaces) delete draft[surface.id]
  draft[newLevelId] = { ...copy, children: copy.children.filter((id) => !!draft[id]) }
  let generated = reconcileSceneStructure({
    nodes: draft,
    levelIds: [newLevelId],
    mintId: generateId,
  }).nodes as Record<string, AnyNode>
  const surfaceIds = new Map<string, string>()
  for (const surface of surfaces) {
    const linked =
      surface.type === 'slab' ? surface.zoneIds : surface.type === 'ceiling' ? [surface.zoneId] : []
    const target = Object.values(generated)
      .filter(
        (node) =>
          node.parentId === newLevelId &&
          node.type === surface.type &&
          (node.type === 'slab' && surface.type === 'slab'
            ? node.plateRole === surface.plateRole &&
              node.zoneIds?.some((id) => linked?.includes(id))
            : node.type === 'ceiling' && linked?.includes(node.zoneId)),
      )
      .sort((a, b) => {
        if (a.id === surface.id) return -1
        if (b.id === surface.id) return 1
        if (!isDerivedNode(a) || !isDerivedNode(b)) return 0
        const footprint = { outer: surface.polygon, holes: surface.holes ?? [] }
        return (
          footprintIoU(footprint, { outer: b.polygon, holes: b.holes ?? [] }) -
          footprintIoU(footprint, { outer: a.polygon, holes: a.holes ?? [] })
        )
      })[0]
    if (!target) continue
    surfaceIds.set(surface.id, target.id)
    if (target.type === 'slab' && surface.type === 'slab' && target.plateRole === 'base') {
      const {
        thickness,
        elevation,
        floorHeight,
        referenceFloorElevation,
        foundation,
        material,
        materialPreset,
        slots,
        name,
      } = surface
      generated[target.id] = {
        ...target,
        thickness,
        elevation,
        floorHeight,
        referenceFloorElevation,
        foundation,
        material,
        materialPreset,
        slots,
        name,
      }
    }
    if (target.type === 'ceiling' && surface.type === 'ceiling')
      generated[target.id] = {
        ...target,
        height: surface.height,
        material: surface.material,
        materialPreset: surface.materialPreset,
        slots: surface.slots,
      }
  }
  // Everything hosted on a copied surface (ceiling lights, supports, decks,
  // lean-tos, hangers) follows it to its regenerated id.
  for (const node of Object.values(generated))
    if (sourceByCopy.has(node.id)) generated[node.id] = remapNodeReferences(node, surfaceIds, false)
  for (const id of surfaceIds.values()) {
    const surface = generated[id]
    if (surface?.type === 'ceiling')
      generated[id] = {
        ...surface,
        children: Object.values(generated)
          .filter((node) => node.parentId === id)
          .map((node) => node.id as CeilingNode['children'][number]),
      }
  }
  generated = reconcileSceneStructure({
    nodes: generated,
    levelIds: [newLevelId],
    mintId: generateId,
  }).nodes as Record<string, AnyNode>
  const created = orderCreatedByParent(Object.values(generated).filter((node) => !nodes[node.id]))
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
  if ('kind' in seated) return seated
  return {
    createOps: seated.changes.create,
    newLevelId,
    shiftedLevels,
    updateOps: seated.changes.update,
    skippedNodes: clonedNodes.filter((node) => !keptIds.has(node.id as AnyNodeId)),
    stairsWithDestination,
    notes: seated.notes,
  }
}
