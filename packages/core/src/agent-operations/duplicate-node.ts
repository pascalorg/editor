import { refuse } from '../agent-tools/refusal'
import { positionCopiedNode } from '../intent/copy'
import { capabilityOf, isNodeDuplicable } from '../registry/registry'
import { cloneNodesInto, collectSubtree } from '../registry/subtree'
import { levelById } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId } from '../schema'
import { isGeneralElement } from '../schema/element-classes'
import { isDerivedNode } from '../store/derived-node-guard'
import { freshCopyId } from '../utils/clone-scene-graph'
import { achievedChanges } from './achieved'
import { hostedSeat, planNodeMove } from './move-plan'
import { levelIdOf } from './scene-queries'
import type { AgentOperation, SceneChanges, SceneNodes } from './types'

type DuplicateNodeInput = {
  ids: string[]
  offset?: number[]
  targetLevelId?: string
}

/** The parent classes the editor copies a root from, as its clipboard roots are decided. */
function requireCopyableRoot(nodes: SceneNodes, node: AnyNode) {
  const dedicated = capabilityOf(node, 'duplicateWith')
  if (dedicated || !isNodeDuplicable(node) || isDerivedNode(node)) {
    refuse(
      'duplicate_not_supported',
      `A ${node.type} is not copied node by node${dedicated ? `; use ${dedicated}` : ''}.`,
      { id: node.id, type: node.type },
    )
  }
  const parent = node.parentId ? nodes[node.parentId] : undefined
  const hostedRoot = hostedSeat(parent, node)
  if (parent?.type !== 'level' && !hostedRoot)
    refuse(
      'duplicate_root_invalid',
      `${node.type} ${node.id} is copied as part of its parent${parent ? ` (${parent.type} ${parent.id})` : ''}; name the parent instead.`,
      { id: node.id, type: node.type, parentId: node.parentId ?? null },
    )
  return parent
}

function isDescendantOf(nodes: SceneNodes, id: string, rootIds: ReadonlySet<string>): boolean {
  let parentId = nodes[id]?.parentId
  // A loaded scene can keep a parent cycle, so stop at the first repeated ancestor.
  const visited = new Set<string>()
  while (parentId && !visited.has(parentId)) {
    if (rootIds.has(parentId)) return true
    visited.add(parentId)
    parentId = nodes[parentId]?.parentId
  }
  return false
}

/**
 * `duplicate_node`: the editor's Duplicate — the same clone its duplicate-without-move path
 * makes (`collectSubtree` + `cloneNodesInto`), its clipboard's root rules, and its paste's
 * host-reference remap, with the offset seated by the same plan as `move_node`.
 */
export const duplicateNode: AgentOperation<DuplicateNodeInput> = (nodes, input) => {
  const targetLevel = levelById(nodes, input.targetLevelId)
  if (input.targetLevelId && !targetLevel)
    refuse('level_not_found', `Level not found: ${input.targetLevelId}.`, {
      levelId: input.targetLevelId,
    })

  const requested = [...new Set(input.ids)]
  for (const id of requested) {
    if (!nodes[id]) refuse('node_not_found', `Node not found: ${id}.`, { id })
  }
  const roots: AnyNode[] = []
  const skippedIds: string[] = []
  for (const id of requested) {
    const node = nodes[id] as AnyNode
    const parent = requireCopyableRoot(nodes, node)
    if (isDescendantOf(nodes, id, new Set(requested.filter((other) => other !== id)))) {
      skippedIds.push(id)
      continue
    }
    if (targetLevel && parent?.type !== 'level' && levelIdOf(nodes, id) !== targetLevel.id)
      refuse(
        'hosted_root_level',
        `${node.type} ${id} is hosted on ${parent?.type} ${parent?.id} on another level; copy its host, or copy it without targetLevelId.`,
        { id, hostId: parent?.id ?? null, targetLevelId: targetLevel.id },
      )
    roots.push(node)
  }

  const clonedAll: AnyNode[] = []
  const idMap = new Map<AnyNodeId, AnyNodeId>()
  const subtrees = roots.map((root) => {
    const subtree = collectSubtree(
      nodes as Record<AnyNodeId, AnyNode>,
      root.id as AnyNodeId,
      (node) => !isDerivedNode(node),
    )!
    return { root, members: [subtree.root, ...subtree.descendants] }
  })
  for (const { members } of subtrees)
    for (const node of members) idMap.set(node.id, freshCopyId(node))
  const copies: { sourceId: string; copyId: string; type: string; descendantCount: number }[] = []
  for (const { root, members } of subtrees) {
    const parentId = (
      targetLevel && levelById(nodes, root.parentId) ? targetLevel.id : root.parentId
    ) as AnyNodeId
    const cloned = cloneNodesInto(
      members,
      { rootId: root.id as AnyNodeId, parentId, idMap },
      (id) => nodes[id],
    )
    for (const [source, fresh] of cloned.idMap) idMap.set(source, fresh)
    clonedAll.push(...cloned.nodes)
    copies.push({
      sourceId: root.id,
      copyId: cloned.rootId,
      type: root.type,
      descendantCount: cloned.nodes.length - 1,
    })
  }

  const offset = input.offset ?? [0, 0]
  if (offset[0] || offset[1]) {
    const withClones: Record<string, AnyNode> = { ...nodes }
    for (const node of clonedAll) withClones[node.id] = node
    const placements: { node: AnyNode; position: [number, number, number] }[] = []
    for (const copy of copies) {
      const clone = withClones[copy.copyId] as AnyNode
      if (isGeneralElement(clone)) {
        placements.push({
          node: clone,
          position: [
            clone.position[0] + offset[0]!,
            clone.position[1],
            clone.position[2] + offset[1]!,
          ],
        })
        continue
      }
      const plan = planNodeMove(withClones, clone, { by: offset }, { checkOverlap: false })
      if ('position' in plan.data && plan.data.position) {
        const { position, ...data } = plan.data
        Object.assign(clone, data)
        placements.push({ node: clone, position })
      } else Object.assign(clone, plan.data)
    }
    for (const { node, position } of placements)
      positionCopiedNode(node, position, (id) => withClones[id])
  }

  const changes: SceneChanges = {
    create: clonedAll.map((node) => ({ node, parentId: node.parentId ?? undefined })),
  }
  return {
    result: {
      ok: true as const,
      copies,
      totalCreated: clonedAll.length,
      skippedIds,
      message: `Duplicated ${copies.length} node${copies.length === 1 ? '' : 's'} (${clonedAll.length} created)`,
      achieved: achievedChanges(nodes, changes),
    },
    changes,
  }
}
