import { refuse } from '../agent-tools/refusal'
import {
  isOpening,
  type OpeningEdit,
  type OpeningReview,
  openingSill,
  prepareOpeningEdits,
} from '../building/opening-review'
import { requireLevel } from './level-target'
import { levelIdOf } from './scene-queries'
import type { AgentOperation, SceneNodes } from './types'

type ReviewInput = Omit<OpeningEdit, 'id'> & { levelId: string; openingIds: string[] }

function dimensions(node: OpeningReview['rows'][number]['before'], nodes: SceneNodes) {
  if (!node) return null
  const sill = openingSill(node, nodes)
  const { width, height } = node
  if (![width, height, sill, sill + height].every(Number.isFinite)) return null
  return {
    width,
    height,
    sill,
    head: sill + height,
    ...('handleHeight' in node && Number.isFinite(node.handleHeight)
      ? { handleHeight: node.handleHeight }
      : {}),
  }
}

/** A read-only proposal. Never return raw nodes, the retained snapshot or executable changes. */
export const reviewOpenings: AgentOperation<ReviewInput> = (
  nodes,
  { levelId, openingIds, width, height, sill },
) => {
  requireLevel(nodes, levelId)
  const count = [width, height, sill].filter((value) => value !== undefined).length
  if (count > 1)
    refuse('multiple_opening_dimensions', 'Review one dimension at a time, as in Data.')
  if (!count) refuse('opening_dimension_required', 'Supply a nominal width, height or window sill.')
  if (new Set(openingIds).size !== openingIds.length)
    refuse('duplicate_opening', 'Each opening may appear only once.')
  for (const id of openingIds) {
    const node = nodes[id]
    if (node?.id !== id || levelIdOf(nodes, id) !== levelId)
      refuse(
        'opening_out_of_scope',
        `Opening ${id} is missing or outside ${levelId}. Review the current IDs.`,
        { id, levelId },
      )
    if (!isOpening(node)) refuse('not_an_opening', 'Choose a door or window.', { id })
  }
  const review = prepareOpeningEdits(
    nodes,
    openingIds.map((id) => ({ id, width, height, sill })),
  )
  const rows = review.rows.map(({ id, wallId, before, after, issue }) => ({
    id,
    wallId,
    issue,
    before: wallId ? dimensions(before, nodes) : null,
    after: dimensions(after, nodes),
  }))
  const proposedIds = review.canApply ? review.updates.map((entry) => entry.id) : []
  const affectedWallIds = review.canApply
    ? [...new Set(rows.flatMap((row) => (!row.issue && row.wallId ? [row.wallId] : [])))]
    : []
  return {
    result: { levelId, unit: 'm', ready: review.canApply, rows, proposedIds, affectedWallIds },
  }
}
