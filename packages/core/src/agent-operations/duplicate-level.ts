import { refuse } from '../agent-tools/refusal'
import {
  buildDetachLevelInstanceOps,
  buildLevelDuplicateCreateOps,
  buildLinkedLevelDuplicateOps,
  type LevelDuplicatePreset,
  levelBuildingId,
  remapClonedStairLevels,
} from '../building/level-duplication'
import { inspectLinkedLevelPrototype, type LevelMirrorAxis } from '../lib/level-instance'
import { getLevelDisplayName } from '../lib/level-name'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { isNode, queryNodes } from '../runtime/node-queries'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  generateId,
  type LevelNode,
  type StairNode,
} from '../schema'
import { isRoofLevel, servesAsRoofLevel } from '../services/roof-level'
import { getLevelElevations } from '../services/storey'
import { applySceneChanges } from './apply-changes'
import { requireLevel } from './level-target'
import { refuseRoofHost } from './roof-writes'
import { levelsOf } from './scene-queries'
import type { AgentOperation, SceneChanges } from './types'

const MAX_COPY_DUPLICATE_COUNT = 12
const round3 = (v: number) => Math.round(v * 1000) / 1000

export type DuplicateLevelInput = {
  levelId?: string
  position?: 'above' | 'below'
  name?: string
  preset?: LevelDuplicatePreset
  mode?: 'copy' | 'linked'
  count?: number
  rotationStepDeg?: number
  mirrorAxis?: LevelMirrorAxis
  mirrorAlternating?: boolean
  namePrefix?: string
}

export type DetachLevelInstanceInput = {
  levelId?: string
}

const countByType = (nodes: readonly AnyNode[]) => {
  const counts: Record<string, number> = {}
  for (const node of nodes) counts[node.type] = (counts[node.type] ?? 0) + 1
  return counts
}

function topElevationOf(nodes: Record<AnyNodeId, AnyNode>, levelIds: readonly string[]): number {
  const elevations = getLevelElevations(nodes)
  let top = Number.NEGATIVE_INFINITY
  for (const id of levelIds) {
    const entry = elevations.get(id)
    if (!entry) continue
    top = Math.max(top, entry.baseY + entry.height)
  }
  return Number.isFinite(top) ? round3(top) : 0
}

function resolveLinkedSourceOrRefuse(
  nodes: Readonly<Record<string, AnyNode>>,
  level: LevelNode,
): { prototype: LevelNode; baseRotationDeg: number; baseMirrorAxis: LevelMirrorAxis } {
  if (isRoofLevel(level) || servesAsRoofLevel(nodes, level)) {
    refuse(
      'roof_level_not_linkable',
      `Level ${level.id} is a roof level and cannot be instanced as a linked storey.`,
      { levelId: level.id },
    )
  }
  if (!level.instanceOf) {
    return { prototype: level, baseRotationDeg: 0, baseMirrorAxis: 'none' }
  }
  const inspected = inspectLinkedLevelPrototype(nodes, level)
  if (!inspected?.ok) {
    if (inspected?.reason === 'cross_building') {
      refuse(
        'prototype_cross_building',
        `Linked level ${level.id} references a prototype in another building (${inspected.targetId}).`,
        { levelId: level.id, prototypeLevelId: inspected.targetId },
      )
    }
    if (inspected?.reason === 'cycle') {
      refuse(
        'prototype_cycle',
        `Linked level ${level.id} has a cyclic instanceOf reference (${inspected.targetId}).`,
        { levelId: level.id, prototypeLevelId: inspected.targetId },
      )
    }
    refuse(
      'prototype_not_found',
      `Linked level ${level.id} references a missing or invalid prototype level.`,
      { levelId: level.id, prototypeLevelId: level.instanceOf.prototype.target },
    )
  }
  if (isRoofLevel(inspected.prototype) || servesAsRoofLevel(nodes, inspected.prototype)) {
    refuse(
      'roof_level_not_linkable',
      `Prototype level ${inspected.prototype.id} is a roof level and cannot be instanced as a linked storey.`,
      { levelId: level.id, prototypeLevelId: inspected.prototype.id },
    )
  }
  return {
    prototype: inspected.prototype,
    baseRotationDeg: inspected.rotationDeg,
    baseMirrorAxis: inspected.mirrorAxis,
  }
}

/** `duplicate_level`: copy or linked-instance level duplication, above or below the original. */
export const duplicateLevel: AgentOperation<DuplicateLevelInput> = (nodes, input, context) => {
  const levelId = input.levelId ?? context.activeLevelId
  if (!levelId) refuse('level_required', 'Say which level to copy: a levelId from list_levels.')
  const level = requireLevel(nodes, levelId)
  const all = nodes as Record<AnyNodeId, AnyNode>
  const buildingId = levelBuildingId(all, level)
  const building = buildingId ? nodes[buildingId] : undefined
  if (building?.type !== 'building')
    refuse('no_building', `Level ${levelId} is not in a building, so it has no floors to join.`, {
      levelId,
    })

  const count = input.count ?? 1
  const mode: 'copy' | 'linked' = input.mode ?? (count > 1 ? 'linked' : 'copy')
  const position = input.position ?? 'above'
  const buildingLevels = levelsOf(nodes).filter(
    (entry) => entry.parentId === building.id || building.children.includes(entry.id),
  )

  if (mode === 'linked') {
    const { prototype, baseRotationDeg, baseMirrorAxis } = resolveLinkedSourceOrRefuse(nodes, level)
    const linked = buildLinkedLevelDuplicateOps({
      level,
      levels: buildingLevels,
      parentBuildingId: building.id as AnyNodeId,
      prototype,
      baseRotationDeg,
      baseMirrorAxis,
      count,
      position,
      rotationStepDeg: input.rotationStepDeg ?? 0,
      mirrorAxis: input.mirrorAxis ?? 'none',
      mirrorAlternating: input.mirrorAlternating ?? false,
      name: input.name,
      namePrefix: input.namePrefix,
    })
    const changes: SceneChanges = {
      create: linked.createOps,
      update: linked.updateOps,
    }
    const after = applySceneChanges(all, changes) as Record<AnyNodeId, AnyNode>
    const createdLevelIds = linked.createdLevels.map((entry) => entry.id)
    const first = linked.createdLevels[0]!
    return {
      result: {
        newLevelId: linked.newLevelId,
        createdLevelIds,
        prototypeLevelId: prototype.id,
        mode: 'linked' as const,
        count,
        topElevationM: topElevationOf(after, createdLevelIds),
        name: getLevelDisplayName(first),
        floorIndex: first.level,
        shiftedLevelIds: linked.shiftedLevels.map((entry) => entry.id),
        copied: { level: count },
        skipped: {},
        newNodeIds: createdLevelIds.slice(0, 40),
        ...(createdLevelIds.length > 40 ? { newNodeIdsOmitted: createdLevelIds.length - 40 } : {}),
        visualNote:
          'Linked levels share the prototype geometry without duplicating child nodes; the current viewer displays detached or copied floor geometry (use detach_level_instance or mode: "copy" to materialize floor geometry now).',
      },
      changes,
    }
  }

  if (count > MAX_COPY_DUPLICATE_COUNT) {
    refuse(
      'copy_count_limit',
      `Duplicating ${count} full independent levels exceeds the copy limit (${MAX_COPY_DUPLICATE_COUNT}). Use mode: "linked" to stack up to 200 instanced floors without duplicating geometry.`,
      { count, maxCopyCount: MAX_COPY_DUPLICATE_COUNT },
    )
  }

  if (level.instanceOf) {
    resolveLinkedSourceOrRefuse(nodes, level)
  }

  if (count === 1) {
    const duplicate = buildLevelDuplicateCreateOps({
      nodes: all,
      level,
      levels: buildingLevels,
      preset: input.preset ?? 'everything',
      position,
    })
    if ('kind' in duplicate) refuseRoofHost(duplicate)
    const { createOps, newLevelId, shiftedLevels, updateOps, skippedNodes, notes } = duplicate
    const create = createOps.map(({ node, parentId }) => ({
      node:
        node.id === newLevelId && input.name ? ({ ...node, name: input.name } as AnyNode) : node,
      parentId,
    }))
    const copy = create.find(({ node }) => node.id === newLevelId)!.node as LevelNode
    const changes: SceneChanges = { create, update: updateOps }
    const after = applySceneChanges(all, changes) as Record<AnyNodeId, AnyNode>

    return {
      result: {
        newLevelId,
        createdLevelIds: [newLevelId],
        mode: 'copy' as const,
        count: 1,
        topElevationM: topElevationOf(after, [newLevelId]),
        name: getLevelDisplayName(copy),
        floorIndex: copy.level,
        shiftedLevelIds: shiftedLevels.map((entry) => entry.id),
        copied: countByType(create.map(({ node }) => node)),
        skipped: countByType(skippedNodes),
        // Counts are in `copied`; a floor copy is hundreds of ids the model reads back every call.
        newNodeIds: create.slice(0, 40).map(({ node }) => node.id),
        ...(create.length > 40 ? { newNodeIdsOmitted: create.length - 40 } : {}),
        ...(notes.length ? { notes } : {}),
      },
      changes,
    }
  }

  // Multi-copy (2 <= count <= 12): apply sequentially on a working graph and emit one atomic diff.
  let working = all
  const createdLevelIds: string[] = []
  const allShifted = new Set<string>()
  const allSkipped: AnyNode[] = []
  const allNotes: string[] = []
  const stairsWithDestination = new Set<string>()
  let anchorId: string = level.id

  for (let i = 0; i < count; i += 1) {
    const stepPosition: 'above' | 'below' = i === 0 ? position : 'above'
    const sourceForClone = working[level.id as AnyNodeId] as LevelNode
    const anchorLevel = working[anchorId as AnyNodeId] as LevelNode
    const workingBuilding = working[building.id as AnyNodeId]
    const currentLevels = levelsOf(working).filter(
      (entry) =>
        entry.parentId === building.id ||
        (isNode(workingBuilding, BuildingNode) && workingBuilding.children.includes(entry.id)),
    )
    const duplicate = buildLevelDuplicateCreateOps({
      nodes: working,
      level: sourceForClone,
      anchorLevel: i === 0 ? sourceForClone : anchorLevel,
      levels: currentLevels,
      preset: input.preset ?? 'everything',
      position: stepPosition,
    })
    if ('kind' in duplicate) refuseRoofHost(duplicate)
    for (const stairId of duplicate.stairsWithDestination) {
      stairsWithDestination.add(stairId)
    }
    const floorName = input.namePrefix
      ? `${input.namePrefix} ${i + 1}`
      : input.name
        ? `${input.name} ${i + 1}`
        : undefined
    const stepCreate = duplicate.createOps.map(({ node, parentId }) => ({
      node:
        node.id === duplicate.newLevelId && floorName
          ? ({ ...node, name: floorName } as AnyNode)
          : node,
      parentId,
    }))
    createdLevelIds.push(duplicate.newLevelId)
    for (const s of duplicate.shiftedLevels) {
      if (all[s.id]) allShifted.add(s.id)
    }
    allSkipped.push(...duplicate.skippedNodes)
    allNotes.push(...duplicate.notes)
    anchorId = duplicate.newLevelId
    working = applySceneChanges(working, {
      create: stepCreate,
      update: duplicate.updateOps,
    }) as Record<AnyNodeId, AnyNode>
  }

  // Re-aim any stairs on created floors against final floor order (e.g. floor N+1 -> N+2).
  const finalBuilding = working[building.id as AnyNodeId]
  const finalLevels = levelsOf(working).filter(
    (entry) =>
      entry.parentId === building.id ||
      (isNode(finalBuilding, BuildingNode) && finalBuilding.children.includes(entry.id)),
  )
  const affectedLevelIds = new Set<string>()
  for (const createdId of createdLevelIds) {
    const createdLevel = working[createdId as AnyNodeId] as LevelNode
    const stairs = queryNodes<StairNode>(working, { type: 'stair', parentId: createdId }).map(
      (s) => ({ ...s }),
    )
    if (stairs.length === 0) continue
    const prevTargets = stairs.map((s) => s.toLevelId)
    remapClonedStairLevels(stairs, finalLevels, createdLevel, {
      forceConnectToAbove: stairsWithDestination,
    })
    for (let idx = 0; idx < stairs.length; idx += 1) {
      const updated = stairs[idx]!
      const prev = working[updated.id as AnyNodeId] as StairNode
      if (prev.fromLevelId !== updated.fromLevelId || prev.toLevelId !== updated.toLevelId) {
        working = { ...working, [updated.id]: updated }
        affectedLevelIds.add(createdId)
        if (prevTargets[idx] && working[prevTargets[idx]! as AnyNodeId]) {
          affectedLevelIds.add(prevTargets[idx]!)
        }
        if (updated.toLevelId && working[updated.toLevelId as AnyNodeId]) {
          affectedLevelIds.add(updated.toLevelId)
        }
      }
    }
  }
  if (affectedLevelIds.size > 0) {
    working = reconcileSceneStructure({
      nodes: working,
      levelIds: [...affectedLevelIds],
      mintId: generateId,
    }).nodes as Record<AnyNodeId, AnyNode>
  }

  const createdNodes: AnyNode[] = []
  const updateOps: { id: string; data: Partial<AnyNode> }[] = []
  for (const [id, node] of Object.entries(working)) {
    const old = all[id as AnyNodeId]
    if (!old) {
      createdNodes.push(node)
      continue
    }
    if (JSON.stringify(old) === JSON.stringify(node)) continue
    const data = Object.fromEntries(
      [...new Set([...Object.keys(old), ...Object.keys(node)])]
        .filter(
          (key) =>
            JSON.stringify((old as Record<string, unknown>)[key]) !==
            JSON.stringify((node as Record<string, unknown>)[key]),
        )
        .map((key) => [key, (node as Record<string, unknown>)[key]]),
    ) as Partial<AnyNode>
    updateOps.push({ id, data })
  }

  const create = createdNodes.map((node) => ({
    node,
    parentId: (node.parentId as AnyNodeId | null) ?? undefined,
  }))
  const firstId = createdLevelIds[0]!
  const firstCopy = working[firstId as AnyNodeId] as LevelNode
  return {
    result: {
      newLevelId: firstId,
      createdLevelIds,
      mode: 'copy' as const,
      count,
      topElevationM: topElevationOf(working, createdLevelIds),
      name: getLevelDisplayName(firstCopy),
      floorIndex: firstCopy.level,
      shiftedLevelIds: [...allShifted],
      copied: countByType(createdNodes),
      skipped: countByType(allSkipped),
      newNodeIds: createdNodes.slice(0, 40).map((node) => node.id),
      ...(createdNodes.length > 40 ? { newNodeIdsOmitted: createdNodes.length - 40 } : {}),
      ...(allNotes.length ? { notes: allNotes } : {}),
    },
    changes: {
      create,
      update: updateOps,
    },
  }
}

/** `detach_level_instance`: copy-on-write materialization of ONE linked level into an editable storey. */
export const detachLevelInstance: AgentOperation<DetachLevelInstanceInput> = (
  nodes,
  input,
  context,
) => {
  const levelId = input.levelId ?? context.activeLevelId
  if (!levelId) {
    refuse('level_required', 'Say which linked level to detach: a levelId from list_levels.')
  }
  const level = requireLevel(nodes, levelId)
  if (!level.instanceOf) {
    refuse(
      'level_not_linked',
      `Level ${level.id} is already an independent storey (not a linked instance).`,
      { levelId: level.id },
    )
  }

  const inspected = inspectLinkedLevelPrototype(nodes, level)
  if (!inspected?.ok) {
    if (inspected?.reason === 'cross_building') {
      refuse(
        'prototype_cross_building',
        `Linked level ${level.id} references a prototype in another building (${inspected.targetId}).`,
        { levelId: level.id, prototypeLevelId: inspected.targetId },
      )
    }
    if (inspected?.reason === 'cycle') {
      refuse(
        'prototype_cycle',
        `Linked level ${level.id} has a cyclic instanceOf reference (${inspected.targetId}).`,
        { levelId: level.id, prototypeLevelId: inspected.targetId },
      )
    }
    refuse(
      'prototype_not_found',
      `Linked level ${level.id} references a missing prototype level (${level.instanceOf.prototype.target}).`,
      { levelId: level.id, prototypeLevelId: level.instanceOf.prototype.target },
    )
  }

  const all = nodes as Record<AnyNodeId, AnyNode>
  const detached = buildDetachLevelInstanceOps({
    nodes: all,
    level,
    prototype: inspected.prototype,
    rotationDeg: inspected.rotationDeg,
    mirrorAxis: inspected.mirrorAxis,
  })

  return {
    result: {
      ok: true as const,
      levelId: level.id,
      detachedFromPrototypeId: inspected.prototype.id,
      rotationDeg: inspected.rotationDeg,
      mirrorAxis: inspected.mirrorAxis,
      created: countByType(detached.createdNodes),
      totalCreated: detached.createdNodes.length,
      newNodeIds: detached.createdNodes.slice(0, 40).map((node) => node.id),
      ...(detached.createdNodes.length > 40
        ? { newNodeIdsOmitted: detached.createdNodes.length - 40 }
        : {}),
      message: `Detached ${getLevelDisplayName(level)} (${level.id}) from prototype ${inspected.prototype.id} (${detached.createdNodes.length} nodes materialized)`,
    },
    changes: {
      create: detached.createOps,
      update: detached.updateOps,
    },
  }
}
