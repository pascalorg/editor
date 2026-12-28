import type { EditRule } from '../../registry/edit-rules'
import { hasNodeQueries, queryNodes } from '../../runtime/node-queries'
import { onlyChildListChanged } from '../../runtime/record-edits'
import type { AnyNode, AnyNodeId } from '../../schema'
import { roofsKeptOverStorey, topsOffTheirRoofs } from '../../services/roof-move'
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

/** Whether an edit puts a level in, takes one out or moves one in its stack. */
const restacks = (before: Nodes, after: Nodes, changed: Iterable<string>) => {
  for (const id of changed) {
    const [was, is] = [before[id], after[id]]
    if (was?.type !== 'level' && is?.type !== 'level') continue
    if (was?.type !== 'level' || is?.type !== 'level' || was.level !== is.level) return true
  }
  return false
}

/**
 * Roofs keep to their walls or their storey in the edit that moves those, and what is attached to a
 * roof lets it go in the one that puts another storey under it, whoever writes it. An undo or a redo
 * has what each was attached to with it: nothing is let go a second time.
 */
export const roofElevationRule: EditRule = {
  id: 'pascal:roof-elevation',
  settle({ before, after, changed, restores }) {
    // A draft edited in place would be read through what was cached of it before its last write.
    const nodes = hasNodeQueries(after) ? after : { ...after }
    const update = [
      ...roofElevationsAfter(before, nodes, changed),
      // What the edit makes reaches the roof its writer gave it, whichever storeys are between.
      ...(!restores && restacks(before, nodes, changed)
        ? topsOffTheirRoofs(before, nodes).filter(({ id }) => before[id])
        : []),
    ]
    return update.length ? { update } : null
  },
}
