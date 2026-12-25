import { draftOf } from '../runtime/reader'
import type { AnyNode, AnyNodeId } from '../schema'
import { isNativeWall } from '../schema/element-base-kinds'
import { deriveLegacyLevelHeight } from '../services/level-height'
import type { NodeWrite } from './types'

const round = (value: number) => Math.round(value * 100) / 100

/**
 * A level written without a height reads as legacy data: the editor's load derives its storey plane
 * from what it holds and rewrites its walls, stairs and ceilings to match, while a session that
 * wrote it reads 2.5 m. A write that creates a level without one, or clears it, gets the height the
 * editor would derive, from what the level holds once the whole write lands (an empty level: the
 * default storey height), so every reader agrees. Fills the operations in place and returns a note
 * per level filled, for the write's answer.
 */
export function fillLevelHeights(
  ops: NodeWrite[],
  scene: Readonly<Record<string, AnyNode>>,
): string[] {
  // Only a level written without a height reads the scene as the write leaves it.
  if (
    !ops.some((op) =>
      op.op === 'create'
        ? op.node.type === 'level' && (op.node as { height?: unknown }).height == null
        : op.op === 'update' && 'height' in op.data && op.data.height == null,
    )
  )
    return []
  const after = draftOf(scene as Record<string, AnyNode>)
  for (const op of ops) {
    // A create's own parentId wins over its node's, as the write applies it.
    if (op.op === 'create')
      after[op.node.id] = op.parentId ? ({ ...op.node, parentId: op.parentId } as AnyNode) : op.node
    else if (op.op === 'delete') delete after[op.id]
    else if (after[op.id]) after[op.id] = { ...after[op.id], ...op.data } as AnyNode
  }

  const notes: string[] = []
  const derive = (levelId: string) => {
    const level = after[levelId]
    if (level?.type !== 'level') return null
    // The level's own list, and what names it as parent: a create lists no children yet.
    const held = Object.values(after)
      .filter((node) => node.parentId === levelId)
      .map((node) => node.id)
    const children = [...new Set([...(level.children ?? []), ...held])].filter((id) => after[id])
    const height = deriveLegacyLevelHeight(levelId, {
      ...after,
      [levelId]: { ...level, children },
    } as Record<AnyNodeId, AnyNode>)
    const holds = children.some((id) => isNativeWall(after[id]) || after[id]?.type === 'ceiling')
    notes.push(
      holds
        ? `level ${levelId}: height ${round(height)} m derived from its walls and ceilings, as the editor reads a level written without one`
        : `level ${levelId}: height ${round(height)} m, the default storey height, as nothing on it gives one`,
    )
    return height
  }

  for (const op of ops) {
    if (op.op === 'create') {
      if (op.node.type !== 'level' || (op.node as { height?: unknown }).height != null) continue
      const height = derive(op.node.id)
      if (height !== null) (op.node as { height?: number }).height = height
    } else if (op.op === 'update' && 'height' in op.data && op.data.height == null) {
      if (after[op.id]?.type !== 'level') continue
      const height = derive(op.id)
      if (height !== null) op.data.height = height
    }
  }
  return notes
}
