import type { EditRule } from '../../registry/edit-rules'
import { hasNodeQueries, queryNodes } from '../../runtime/node-queries'
import { onlyChildListChanged } from '../../runtime/record-edits'
import type { AnyNode, AnyNodeId } from '../../schema'
import { roofsKeptOverStorey } from '../../services/roof-move'
import { isRoofElevationInput, planRoofElevationUpdates, roofsAffectedBy } from './roof-elevation'

type Nodes = Readonly<Record<string, AnyNode>>

/**
 * The roofs an edit moves up or down: those standing on walls (`support` walls) onto their walls,
 * and those at a height of their own over a storey (`roofsKeptOverStorey`) with their level's floor.
 */
export function roofElevationsAfter(
  before: Nodes,
  after: Nodes,
  changed: Iterable<string>,
  /** What the planners read `after` through: a detached scene records their reads. */
  read: Nodes = after,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const ids: string[] = []
  let moves = false
  for (const id of changed) {
    const [was, is] = [before[id], after[id]]
    // A child list is bookkeeping: the child that joined or left is changed itself.
    if (was === is || onlyChildListChanged(was, is)) continue
    ids.push(id)
    moves ||= isRoofElevationInput(was) || isRoofElevationInput(is)
  }
  if (!(moves && queryNodes(read, { type: 'roof' }).length)) return []
  return [
    ...roofsKeptOverStorey(before, read),
    ...planRoofElevationUpdates(read, roofsAffectedBy(before, after, ids), before),
  ]
}

/** Roofs keep to their walls or their storey in the edit that moves those, whoever writes it. */
export const roofElevationRule: EditRule = {
  id: 'pascal:roof-elevation',
  settle({ before, after, changed }) {
    // A draft edited in place would be read through what was cached of it before its last write.
    const nodes = hasNodeQueries(after) ? after : { ...after }
    const update = roofElevationsAfter(before, nodes, changed)
    return update.length ? { update } : null
  },
}
