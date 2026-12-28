import { randomId } from '../../lib/random-id'
import { withIdAllocator } from '../../schema/base'

const planned: string[] = []

/**
 * Plans an edit so that planning it again makes the same nodes: the n-th id it asks for is the
 * n-th of one list, those the scene has already taken left out. What is shown at each step of a
 * drag then has the same rooms, with the same names and colours, as what its release writes.
 * The parts of one plan run through the same planner go on from each other's ids.
 */
export function plannedIds(nodes: Readonly<Record<string, unknown>>): <T>(plan: () => T) => T {
  let next = 0
  return (plan) =>
    withIdAllocator((prefix) => {
      let id: string
      do {
        planned[next] ??= randomId()
        id = `${prefix}_${planned[next++]}`
      } while (id in nodes)
      return id
    }, plan)
}

export const withPlannedIds = <T>(nodes: Readonly<Record<string, unknown>>, plan: () => T): T =>
  plannedIds(nodes)(plan)
