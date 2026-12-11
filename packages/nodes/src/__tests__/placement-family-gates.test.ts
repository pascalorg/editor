import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { shelfDefinition } from '../shelf/definition'
import { windowDefinition } from '../window/definition'
import { placementContractCounts } from './placement-contract-counts'
import { computeUniformity } from './uniformity-counts'

test('pilots use shared placement and input, within twelve options and thirty-three values', async () => {
  const current = await computeUniformity()
  for (const kind of ['shelf', 'window', 'beam', 'slab']) {
    expect(current.placementTool).not.toContain(kind)
    expect(current.ownInputHandling).not.toContain(kind)
  }
  expect(shelfDefinition.placement?.family).toBe('place-on-surface')
  expect(windowDefinition.placement?.family).toBe('hosted-opening')
  const counts = placementContractCounts(
    readFileSync(new URL('../../../core/src/registry/placement.ts', import.meta.url), 'utf8'),
  )
  expect(counts.options).toBe(12)
  expect(counts.values).toBe(33)
  expect(counts.hooks).toHaveLength(11)
}, 30_000)

test('new placement options, values and hooks are counted from the type', () => {
  const source = readFileSync(
    new URL('../../../core/src/registry/placement.ts', import.meta.url),
    'utf8',
  )
  const before = placementContractCounts(source)
  expect(
    placementContractCounts(
      source.replace(
        'surfaces: readonly PlacementSurface[]',
        'extra: boolean; surfaces: readonly PlacementSurface[]',
      ),
    ),
  ).toMatchObject({ options: before.options + 1, values: before.values + 2 })
  expect(
    placementContractCounts(source.replace('ready?:', 'extra?: () => void; ready?:')).hooks.length,
  ).toBe(before.hooks.length + 1)
})

test('skylight Type selection survives resize and opening', async () => {
  const { matchActivePreset } = await import('@pascal-app/core')
  const { skylightDefinition } = await import('../skylight/definition')
  const field = skylightDefinition.parametrics!.groups![0]!.fields[0]!
  expect(field).toMatchObject({ kind: 'preset', key: 'skylightType', match: 'key' })
  if (field.kind !== 'preset') throw new Error('Missing Type preset')
  const type = field.presets.find((preset) => preset.id === 'opening')!
  const node = skylightDefinition.schema.parse({
    ...skylightDefinition.defaults(),
    ...type.patch,
    width: 3.7,
    operationState: 0.8,
  })
  expect(
    matchActivePreset(node, field.presets, field.match === 'key' ? field.key : undefined),
  ).toBe('opening')
})
