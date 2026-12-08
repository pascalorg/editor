import { expect, test } from 'bun:test'
import {
  computeUniformity,
  GATED_LISTS,
  readBaseline,
  type UniformityCounts,
} from './uniformity-counts'

const GUIDANCE: Record<keyof UniformityCounts, string> = {
  placementTool:
    'Place new kinds through the shared tool family instead of shipping a kind-owned `tool`.',
  customInspector:
    'Declare parameters for the generated inspector; a special need is one custom row, not a `customPanel`.',
  handleKinds:
    'Reuse existing handle kinds (such as `linear-resize`) instead of introducing new handle kinds.',
  ownInputHandling:
    'Route pointer and keyboard input through the shared tool family and handles instead of subscribing to raw events in the kind folder.',
  numericInputMechanisms: 'Use the shared `SliderControl` for sliders and number inputs.',
  bespokeNumericInputFiles: 'Use the shared `SliderControl` for sliders and number inputs.',
}

const LOWER_BASELINE =
  'run `bun run uniformity --write` in packages/nodes to drop the gone entries from uniformity-baseline.json, and commit it'

test('uniformity counts only go down', async () => {
  const current = await computeUniformity()
  const baseline = readBaseline()
  const problems: string[] = []

  for (const key of GATED_LISTS) {
    const allowed = new Set(baseline[key])
    const now = new Set(current[key])
    const added = current[key].filter((entry) => !allowed.has(entry))
    const gone = baseline[key].filter((entry) => !now.has(entry))
    if (added.length > 0) {
      problems.push(
        `${key} rose from ${allowed.size} to ${now.size}; new: ${added.join(', ')}. ${GUIDANCE[key]}`,
      )
    }
    if (gone.length > 0) {
      problems.push(
        `${key} dropped (${gone.join(', ')}). Good: ${LOWER_BASELINE} so it cannot rise again.`,
      )
    }
  }

  expect(problems, problems.join('\n')).toEqual([])
})
