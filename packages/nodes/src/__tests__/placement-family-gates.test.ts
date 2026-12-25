import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { DRAWING_OUTLINE_EXTENSION_KEY, type DrawingOutlineExtension } from '@pascal-app/editor'
import { builtinPlugin } from '../index'
import { shelfDefinition } from '../shelf/definition'
import { windowDefinition } from '../window/definition'
import { placementContractCounts } from './placement-contract-counts'
import { computeUniformity } from './uniformity-counts'

test('pilots use shared placement and input, within thirteen options and thirty-four values', async () => {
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
  // Twelve and thirty-three again once the plan gives a height to hang at and `hungIn3d` goes.
  expect(counts.options).toBe(13)
  expect(counts.values).toBe(34)
  expect(counts.hooks).toHaveLength(12)
}, 120_000)

// The outlines sit beside the placement contract, so its counts do not see them: they stay data.
test('drawing outlines are plain data over five outlines and six fields', () => {
  const declared = builtinPlugin.nodes.flatMap((definition) => {
    const outlines = definition.extensions?.[DRAWING_OUTLINE_EXTENSION_KEY]
    return outlines ? [[definition.kind, outlines as DrawingOutlineExtension] as const] : []
  })
  expect(declared.map(([kind]) => kind).sort()).toEqual(['roof', 'slab', 'wall'])
  for (const [, extension] of declared) {
    expect(JSON.parse(JSON.stringify(extension))).toEqual(extension)
    expect(['below', 'continues', 'joins', 'outlines', 'tab', 'turns']).toEqual(
      expect.arrayContaining(Object.keys(extension)),
    )
    expect(['arc', 'line', 'polygon', 'rectangle', 'room']).toEqual(
      expect.arrayContaining(extension.outlines.map(({ source }) => source)),
    )
  }
})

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
