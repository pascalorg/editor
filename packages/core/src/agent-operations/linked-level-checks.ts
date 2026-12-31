import { hiddenContent } from './linked-level-guard'
import type { SceneNodes } from './types'
import { registerSceneCheck } from './verify-scene'

export type LinkedLevelIssue = {
  type: 'linked_level_own_content'
  message: string
  levelId: string
  prototypeLevelId: string
  nodeIds: string[]
}

/** Ids named in one message; the finding lists them all. */
const NAMED = 8

/**
 * Content a linked level holds of its own: no view draws it and no level read lists it, and a
 * detach puts the prototype's copy on top of it. One finding a level.
 */
export function linkedLevelIssues(nodes: SceneNodes): LinkedLevelIssue[] {
  return hiddenContent(nodes).map(({ level, own }) => {
    const { prototypeLevelId } = level.instanceOf!
    const nodeIds = own.map((node) => node.id)
    const named = own.slice(0, NAMED).map((node) => `${node.type} ${node.id}`)
    return {
      type: 'linked_level_own_content' as const,
      message: `${level.name || level.id} is a linked instance of ${prototypeLevelId} and hides ${own.length} node${own.length === 1 ? '' : 's'} of its own: ${named.join(', ')}${own.length > NAMED ? ` and ${own.length - NAMED} more` : ''}. Detaching it would lay the prototype's content over them: delete them with delete_node, or, if they are wanted, detach the level (detach_level_instance) and remove what doubles.`,
      levelId: level.id,
      prototypeLevelId,
      nodeIds,
    }
  })
}

registerSceneCheck({ name: 'linked-level-content', order: 45, run: linkedLevelIssues })
