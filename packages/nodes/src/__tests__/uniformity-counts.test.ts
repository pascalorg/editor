import { expect, test } from 'bun:test'
import {
  computeUniformity,
  countCustomRows,
  countKindSwitches,
  GATED_LISTS,
  GATED_MAPS,
  readBaseline,
  type UniformityCounts,
} from './uniformity-counts'

const GUIDANCE: Record<keyof UniformityCounts, string> = {
  placementTool:
    'Place new kinds through the shared tool family instead of shipping a kind-owned `tool`.',
  customInspector:
    'Declare parameters for the generated inspector; a special need is one custom row, not a `customPanel`.',
  handleKinds: 'Use point, extent, angle or action.',
  ownInputHandling:
    'Route pointer and keyboard input through the shared tool family and handles instead of subscribing to raw events in the kind folder.',
  numericInputMechanisms: 'Use the shared `SliderControl` for sliders and number inputs.',
  bespokeNumericInputFiles: 'Use the shared `SliderControl` for sliders and number inputs.',
  customRows:
    'Declare standard generated inspector fields instead of adding `kind: "custom"` rows.',
  kindSwitches:
    'Use registry capabilities/definitions instead of adding `kind ===` / `type ===` node-kind branches in `editor/src` or `core/src`.',
}

const LOWER_BASELINE =
  'run `bun run uniformity --write` in packages/nodes to drop the gone entries from uniformity-baseline.json, and commit it'

test('uniformity counts only go down', async () => {
  const current = await computeUniformity()
  const baseline = readBaseline()
  const problems: string[] = []

  expect(current.handleKinds).toEqual(['action', 'angle', 'extent', 'point'])
  // The historical baseline is lowered by deletion only; its retained labels
  // represent the four budgets, while the contract above pins their new names.
  expect(current.handleKinds.length).toBe(baseline.handleKinds.length)
  expect(current.numericInputMechanisms).toEqual(['SliderControl'])
  expect(current.bespokeNumericInputFiles).toEqual([])
  for (const key of GATED_LISTS) {
    if (key === 'handleKinds') continue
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
  for (const key of GATED_MAPS) {
    const allowedMap = baseline[key] ?? {}
    const currentMap = current[key]
    const entries = new Set([...Object.keys(allowedMap), ...Object.keys(currentMap)])
    for (const entry of [...entries].sort()) {
      const allowed = allowedMap[entry] ?? 0
      const now = currentMap[entry] ?? 0
      if (now > allowed) {
        problems.push(`${key}[${entry}] rose from ${allowed} to ${now}. ${GUIDANCE[key]}`)
      } else if (now < allowed) {
        problems.push(
          `${key}[${entry}] dropped from ${allowed} to ${now}. Good: ${LOWER_BASELINE} so it cannot rise again.`,
        )
      }
    }
  }

  expect(problems, problems.join('\n')).toEqual([])
}, 30_000)

test('countKindSwitches normalizes operand order and bracket access and ignores comments and strings', () => {
  const kinds = new Set(['wall', 'slab', 'roof', 'shelf'])
  const count = (src: string, file = 'sample.tsx') => countKindSwitches(src, file, kinds)

  expect(count("if (node.type === 'wall') {}")).toBe(1)
  expect(count("if ('wall' === node.type) {}")).toBe(1)
  expect(count("if (node['type'] === 'wall') {}")).toBe(1)
  expect(count("if ('wall' === node['type']) {}")).toBe(1)
  expect(count("if (node?.['kind'] !== 'slab') {}")).toBe(1)
  expect(count("if ('roof' !== nodeType) {}")).toBe(1)
  expect(count("if (selectedKind === 'shelf') {}")).toBe(1)
  expect(count('if (node[`type`] === `wall`) {}')).toBe(1)
  expect(count("switch (node.type) { case 'wall': break; case 'slab': break }")).toBe(2)

  // Comments and string literals must not count as branches.
  expect(
    count(`
      // node.type === 'wall'
      /* 'slab' === node['type'] */
      /** node.kind === 'roof' */
      const note = "node.type === 'wall'"
      const other = node.type === 'not-a-kind'
    `),
  ).toBe(0)
})

test('custom rows in dynamic target groups cannot escape the count', () => {
  const base = [{ fields: [{ kind: 'custom' }] }]
  expect(
    countCustomRows({ groups: base, target: { groups: () => [{ fields: [{ kind: 'custom' }] }] } }),
  ).toBe(2)
  expect(countCustomRows({ groups: base, target: { groups: base } })).toBe(2)
})
