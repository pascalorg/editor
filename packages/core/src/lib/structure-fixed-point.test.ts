import { describe, expect, test } from 'bun:test'
import { planStableStructureWrites } from '../utils/structure-id'
import { randomEdit, randomPlan, settle } from './__fixtures__/random-plan'

// Then one where a floor in two pieces keeps the second one's id.
const seeds = [...Array.from({ length: Number(process.env.PLANS ?? 150) }, (_, i) => i + 1), 2057]
/** Many plans in one test: a busy machine takes its time (ms). */
const LONG = 240_000

describe('one pass is final', () => {
  test(
    'a settled plan is left as it is, however it is asked for',
    () => {
      for (const seed of seeds) {
        const { nodes, random } = randomPlan(seed)
        let settled = settle(nodes)
        expect({ seed, again: planStableStructureWrites({ nodes: settled }).patches }).toEqual({
          seed,
          again: [],
        })
        for (let step = 0; step < 3; step += 1) {
          const edited = randomEdit(settled, random)
          const next = settle(edited, settled)
          const where = { seed, step }
          expect({
            ...where,
            again: planStableStructureWrites({ nodes: next, previousNodes: next }).patches,
            whole: planStableStructureWrites({ nodes: next }).patches,
          }).toEqual({ ...where, again: [], whole: [] })
          settled = next
        }
      }
    },
    LONG,
  )

  test(
    'what an edit settles to does not hang on knowing what was there before',
    () => {
      for (const seed of seeds) {
        const { nodes, random } = randomPlan(seed)
        const settled = settle(nodes)
        const edited = randomEdit(settled, random)
        expect({ seed, nodes: settle(edited, settled) }).toEqual({ seed, nodes: settle(edited) })
      }
    },
    LONG,
  )
})
