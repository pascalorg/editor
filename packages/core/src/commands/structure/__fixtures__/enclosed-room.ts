import { reconcileLevelStructure } from '../../../lib/structure-kernel'
import { LevelNode } from '../../../schema'
import { createZone } from '../index'
import {
  applyToScratch,
  type StructureNodes,
  type StructurePlan,
  structureChangeBatch,
} from '../shared'

export function fixture() {
  const level = LevelNode.parse({ id: 'level_test' })
  return { [level.id]: level }
}
export function mint() {
  let i = 0
  return (kind: string) => `${kind}_test${++i}`
}
export const polygon: [number, number][] = [
  [0, 0],
  [8, 0],
  [8, 4],
  [0, 4],
]
export function apply(nodes: StructureNodes, plan: StructurePlan) {
  if (plan.conflicts) throw new Error(`Plan has conflicts: ${JSON.stringify(plan.conflicts)}`)
  const next = applyToScratch(nodes, structureChangeBatch(plan.changes))
  let i = 0
  const derived = reconcileLevelStructure({
    levelId: 'level_test',
    nodes: next,
    previousNodes: nodes,
    mintId: (kind) => {
      let id: string
      do {
        id = `${kind}_derived${++i}`
      } while (next[id])
      return id
    },
  })
  return applyToScratch(next, structureChangeBatch(derived.patches))
}
export function enclosed() {
  const initial = fixture()
  const result = createZone(initial, {
    levelId: 'level_test',
    polygon,
    enclose: true,
    mintId: mint(),
    name: 'Kitchen',
  })
  return { nodes: apply(initial, result), zoneId: result.zoneId }
}
