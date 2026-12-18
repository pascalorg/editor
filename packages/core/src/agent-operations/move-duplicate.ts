import { refuse } from '../agent-tools/refusal'
import { type PlanTransformOp, transformClonedNodes } from '../lib/plan-node-transform'
import { cloneNodesInto, collectSubtree } from '../registry/subtree'
import { isNode } from '../runtime/node-queries'
import {
  type AnyNode,
  type AnyNodeId,
  CeilingNode,
  DoorNode,
  ItemNode,
  LevelNode,
  SiteNode,
  StairNode,
  WallNode,
  WindowNode,
} from '../schema'
import { generateId } from '../schema/base'
import { isDerivedNode } from '../store/derived-node-guard'
import { remapWallDressRegionIds } from '../utils/clone-scene-graph'
import { achievedChanges } from './achieved'
import { levelIdOf, levelsOf } from './scene-queries'
import type { AgentOperation, SceneChanges, SceneNodes } from './types'

export type MirrorNodesInput = {
  ids: string[]
  axis: 'x' | 'z'
  axisCoord?: number
  targetLevelId?: string
}

export type ArrayNodesInput = {
  ids: string[]
  pattern: 'linear' | 'polar'
  count: number
  step?: number[]
  center?: number[]
  angleStepDeg?: number
  targetLevelId?: string
}

const NON_TRANSFORMABLE_ROOT_TYPES = new Set([
  'site',
  'building',
  'level',
  'unit',
  'guide',
  'scan',
  'spawn',
  'stair-segment',
  'roof-segment',
])

const DEDICATED_TRANSFORM_TOOL: Record<string, string> = {
  level: 'duplicate_level',
}

const LEVEL_OR_SITE_PARENTS = new Set<string>([
  LevelNode.shape.type.unwrap().value,
  SiteNode.shape.type.unwrap().value,
])

const HOSTED_ROOTS_BY_PARENT: Record<string, ReadonlySet<string>> = {
  [WallNode.shape.type.unwrap().value]: new Set([
    DoorNode.shape.type.unwrap().value,
    WindowNode.shape.type.unwrap().value,
    ItemNode.shape.type.unwrap().value,
  ]),
  [CeilingNode.shape.type.unwrap().value]: new Set([ItemNode.shape.type.unwrap().value]),
}

function requireTransformableRoot(nodes: SceneNodes, node: AnyNode): AnyNode | undefined {
  if (isDerivedNode(node) || NON_TRANSFORMABLE_ROOT_TYPES.has(node.type)) {
    const dedicated = DEDICATED_TRANSFORM_TOOL[node.type]
    refuse(
      'duplicate_not_supported',
      `A ${node.type} cannot be mirrored or arrayed node by node${dedicated ? `; use ${dedicated}` : ''}.`,
      { id: node.id, type: node.type },
    )
  }
  const parent = node.parentId ? nodes[node.parentId] : undefined
  const hostedRoot =
    parent !== undefined && HOSTED_ROOTS_BY_PARENT[parent.type]?.has(node.type) === true
  if ((!parent || !LEVEL_OR_SITE_PARENTS.has(parent.type)) && !hostedRoot) {
    refuse(
      'duplicate_root_invalid',
      `${node.type} ${node.id} is transformed as part of its parent${parent ? ` (${parent.type} ${parent.id})` : ''}; name the parent instead.`,
      { id: node.id, type: node.type, parentId: node.parentId ?? null },
    )
  }
  return parent
}

function isDescendantOf(nodes: SceneNodes, id: string, rootIds: ReadonlySet<string>): boolean {
  let parentId = nodes[id]?.parentId
  while (parentId) {
    if (rootIds.has(parentId)) return true
    parentId = nodes[parentId]?.parentId
  }
  return false
}

function withoutDerived(subtree: AnyNode[]): AnyNode[] {
  const pruned = new Set<string>()
  return subtree.filter((node, index) => {
    if (index > 0 && (isDerivedNode(node) || (node.parentId && pruned.has(node.parentId)))) {
      pruned.add(node.id)
      return false
    }
    return true
  })
}

/** Remap internal references (wallId, roofSegmentId, unitId, hostZoneId, boundaryWallIds, etc.). */
function remapBatchInternalRefs(cloned: AnyNode[], idMap: ReadonlyMap<AnyNodeId, AnyNodeId>) {
  for (const node of cloned) {
    const record = node as unknown as Record<string, unknown>
    for (const field of [
      'wallId',
      'roofSegmentId',
      'unitId',
      'hostZoneId',
      'zoneId',
      'supportSlabId',
      'deckSlabId',
    ] as const) {
      const value = record[field]
      if (typeof value === 'string') {
        const fresh = idMap.get(value as AnyNodeId)
        if (fresh) record[field] = fresh
      }
    }
    for (const listField of ['boundaryWallIds', 'boundarySeparatorIds', 'zoneIds'] as const) {
      const list = record[listField]
      if (Array.isArray(list)) {
        record[listField] = list.map((id) =>
          typeof id === 'string' ? (idMap.get(id as AnyNodeId) ?? id) : id,
        )
      }
    }
    remapWallDressRegionIds(node, idMap)
  }
}

function reaimStairs(nodes: SceneNodes, cloned: AnyNode[], targetLevelId: string | undefined) {
  if (!targetLevelId) return
  const target = nodes[targetLevelId]
  if (!isNode(target, LevelNode)) return
  const next = levelsOf(nodes).find(
    (level) => level.parentId === target.parentId && level.level > target.level,
  )
  for (const node of cloned) {
    if (!isNode(node, StairNode)) continue
    const stair = node as unknown as Record<string, unknown>
    stair.fromLevelId = targetLevelId
    stair.toLevelId = next?.id ?? null
  }
}

function prepareRoots(nodes: SceneNodes, ids: readonly string[], targetLevelId?: string) {
  const targetLevel = targetLevelId ? nodes[targetLevelId] : undefined
  if (targetLevelId && !isNode(targetLevel, LevelNode)) {
    refuse('level_not_found', `Level not found: ${targetLevelId}.`, { levelId: targetLevelId })
  }
  if (isNode(targetLevel, LevelNode) && targetLevel.instanceOf) {
    refuse(
      'level_is_linked',
      `Target level ${targetLevel.id} is a linked instance (${targetLevel.instanceOf.prototype.target}). Detach it first with detach_level_instance or target the prototype level instead.`,
      {
        targetLevelId: targetLevel.id,
        prototypeLevelId: targetLevel.instanceOf.prototype.target,
      },
    )
  }
  const requested = [...new Set(ids)]
  for (const id of requested) {
    if (!nodes[id]) refuse('node_not_found', `Node not found: ${id}.`, { id })
  }
  const roots: AnyNode[] = []
  const skippedIds: string[] = []
  for (const id of requested) {
    const node = nodes[id] as AnyNode
    const parent = requireTransformableRoot(nodes, node)
    if (isDescendantOf(nodes, id, new Set(requested.filter((other) => other !== id)))) {
      skippedIds.push(id)
      continue
    }
    const sourceLevelId = levelIdOf(nodes, id)
    if (
      targetLevel &&
      (!parent || !LEVEL_OR_SITE_PARENTS.has(parent.type)) &&
      sourceLevelId !== targetLevel.id
    ) {
      refuse(
        'hosted_root_level',
        `${node.type} ${id} is hosted on ${parent?.type} ${parent?.id} on another level; transform its host, or omit targetLevelId.`,
        { id, hostId: parent?.id ?? null, targetLevelId: targetLevel.id },
      )
    }
    const destLevel = targetLevel ?? (sourceLevelId ? nodes[sourceLevelId] : undefined)
    if (isNode(destLevel, LevelNode) && destLevel.instanceOf) {
      refuse(
        'level_is_linked',
        `Level ${destLevel.id} is a linked instance (${destLevel.instanceOf.prototype.target}). Detach it first with detach_level_instance or pass a non-linked targetLevelId.`,
        {
          levelId: destLevel.id,
          prototypeLevelId: destLevel.instanceOf.prototype.target,
        },
      )
    }
    roots.push(node)
  }
  const subtrees = roots.map((root) => {
    const subtree = collectSubtree(nodes as Record<AnyNodeId, AnyNode>, root.id as AnyNodeId)!
    return { root, members: withoutDerived([subtree.root, ...subtree.descendants]) }
  })
  return { targetLevel, subtrees, skippedIds }
}

function cloneAndTransformStep(
  nodes: SceneNodes,
  subtrees: ReadonlyArray<{ root: AnyNode; members: AnyNode[] }>,
  targetLevel: AnyNode | undefined,
  op: PlanTransformOp,
) {
  const clonedStep: AnyNode[] = []
  const idMap = new Map<AnyNodeId, AnyNodeId>()
  for (const { members } of subtrees) {
    for (const node of members) {
      idMap.set(node.id, generateId(node.id.split('_')[0]!) as AnyNodeId)
    }
  }
  const copies: { sourceId: string; copyId: string; type: string; descendantCount: number }[] = []
  for (const { root, members } of subtrees) {
    const parentId = (
      targetLevel && isNode(nodes[root.parentId ?? ''], LevelNode) ? targetLevel.id : root.parentId
    ) as AnyNodeId
    const cloned = cloneNodesInto(
      members,
      { rootId: root.id as AnyNodeId, parentId, idMap },
      (id) => nodes[id],
    )
    for (const [source, fresh] of cloned.idMap) idMap.set(source, fresh)
    clonedStep.push(...cloned.nodes)
    copies.push({
      sourceId: root.id,
      copyId: cloned.rootId,
      type: root.type,
      descendantCount: cloned.nodes.length - 1,
    })
  }
  remapBatchInternalRefs(clonedStep, idMap)
  reaimStairs(nodes, clonedStep, targetLevel?.id)
  transformClonedNodes(clonedStep, [op], nodes)
  return { clonedStep, copies }
}

/** `mirror_nodes`: clone and reflect node subtrees across `x = axisCoord` or `z = axisCoord`. */
export const mirrorNodes: AgentOperation<MirrorNodesInput> = (nodes, input) => {
  const axisCoord = input.axisCoord ?? 0
  const { targetLevel, subtrees, skippedIds } = prepareRoots(nodes, input.ids, input.targetLevelId)
  const { clonedStep, copies } = cloneAndTransformStep(nodes, subtrees, targetLevel, {
    kind: 'mirror',
    axis: input.axis,
    axisCoord,
  })
  const changes: SceneChanges = {
    create: clonedStep.map((node) => ({ node, parentId: node.parentId ?? undefined })),
  }
  return {
    result: {
      ok: true as const,
      axis: input.axis,
      axisCoord,
      copies,
      totalCreated: clonedStep.length,
      skippedIds,
      message: `Mirrored ${copies.length} node${copies.length === 1 ? '' : 's'} across ${input.axis} = ${axisCoord} (${clonedStep.length} created)`,
      achieved: achievedChanges(nodes, changes),
    },
    changes,
  }
}

/** `array_nodes`: clone node subtrees in a linear or polar pattern (`i = 1..count`). */
export const arrayNodes: AgentOperation<ArrayNodesInput> = (nodes, input) => {
  if (input.pattern === 'linear') {
    if (input.step?.length !== 2) {
      refuse(
        'array_step_required',
        'Linear array requires step: [dx, dz] in metres (e.g. step: [4, 0]).',
      )
    }
  } else if (input.angleStepDeg === undefined) {
    refuse(
      'array_angle_required',
      'Polar array requires angleStepDeg in degrees (e.g. angleStepDeg: 45).',
    )
  }

  const { targetLevel, subtrees, skippedIds } = prepareRoots(nodes, input.ids, input.targetLevelId)
  const center: readonly [number, number] =
    input.center && input.center.length === 2 ? [input.center[0]!, input.center[1]!] : [0, 0]

  const allCloned: AnyNode[] = []
  const allCopies: {
    sourceId: string
    copyId: string
    type: string
    descendantCount: number
    stepIndex: number
  }[] = []

  for (let stepIndex = 1; stepIndex <= input.count; stepIndex += 1) {
    const op: PlanTransformOp =
      input.pattern === 'linear'
        ? {
            kind: 'translate',
            dx: input.step![0]! * stepIndex,
            dz: input.step![1]! * stepIndex,
          }
        : {
            kind: 'rotate',
            angleDeg: input.angleStepDeg! * stepIndex,
            center,
          }
    const { clonedStep, copies } = cloneAndTransformStep(nodes, subtrees, targetLevel, op)
    allCloned.push(...clonedStep)
    for (const copy of copies) {
      allCopies.push({ ...copy, stepIndex })
    }
  }

  const changes: SceneChanges = {
    create: allCloned.map((node) => ({ node, parentId: node.parentId ?? undefined })),
  }
  return {
    result: {
      ok: true as const,
      pattern: input.pattern,
      count: input.count,
      copies: allCopies,
      totalCreated: allCloned.length,
      skippedIds,
      message: `Arrayed ${subtrees.length} root${subtrees.length === 1 ? '' : 's'} × ${input.count} (${input.pattern}, ${allCloned.length} created)`,
      achieved: achievedChanges(nodes, changes),
    },
    changes,
  }
}
