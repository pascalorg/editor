import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  DRAWING_LEG_EXTENSION_KEY,
  DRAWING_OUTLINE_EXTENSION_KEY,
  type DrawingLegExtension,
  type DrawingOutlineExtension,
} from '@pascal-app/editor'
import { builtinPlugin } from '../index'
import { placementContractCounts } from './placement-contract-counts'
import { computeUniformity } from './uniformity-counts'

test('pilots use shared placement and input, within nine options and twenty values', async () => {
  const current = await computeUniformity()
  for (const kind of ['shelf', 'window', 'beam', 'slab']) {
    expect(current.placementTool).not.toContain(kind)
    expect(current.ownInputHandling).not.toContain(kind)
  }
  const counts = placementContractCounts(
    readFileSync(new URL('../../../core/src/registry/placement.ts', import.meta.url), 'utf8'),
  )
  expect(counts.options).toBe(9)
  expect(counts.values).toBe(20)
  expect(counts.hooks).toHaveLength(7)
}, 120_000)

// The outlines sit beside the placement contract, so its counts do not see them: they stay data.
test('drawing outlines are plain data over six outlines and six fields', () => {
  const declared = builtinPlugin.nodes.flatMap((definition) => {
    const outlines = definition.extensions?.[DRAWING_OUTLINE_EXTENSION_KEY]
    return outlines ? [[definition.kind, outlines as DrawingOutlineExtension] as const] : []
  })
  const recipes = builtinPlugin.nodes.flatMap(({ kind, extensions }) => {
    const leg = extensions?.[DRAWING_LEG_EXTENSION_KEY] as DrawingLegExtension | undefined
    return leg ? [[kind, leg] as const] : []
  })
  expect(recipes.map(([kind]) => kind)).toEqual([
    'lean-to-extension',
    'duct-segment',
    'pipe-segment',
  ])
  for (const [kind, leg] of recipes) {
    if (kind !== 'lean-to-extension') {
      expect(Object.keys(leg).sort()).toEqual(['Preview', 'recipe'])
      expect(typeof leg.recipe.plan).toBe('function')
      expect(leg.recipe.takesLength).toBe(true)
      expect(leg.recipe.section).toBeDefined()
      expect(typeof leg.Preview).toBe('function')
      continue
    }
    expect(Object.keys(leg).sort()).toEqual(['move', 'recipe'])
    expect(typeof leg.recipe.plan).toBe('function')
    expect(leg.recipe.takesLength).toBe(false)
    expect(typeof leg.move!.fit).toBe('function')
  }
  const outlines = declared
  expect(outlines.map(([kind]) => kind).sort()).toEqual([
    'fence',
    'lean-to-extension',
    'roof',
    'slab',
    'wall',
  ])
  expect(outlines.find(([kind]) => kind === 'lean-to-extension')?.[1]).toEqual({
    outlines: [],
    turns: true,
    continues: 'canopy',
  })
  for (const [, extension] of outlines) {
    expect(JSON.parse(JSON.stringify(extension))).toEqual(extension)
    expect(['below', 'continues', 'joins', 'outlines', 'tab', 'turns']).toEqual(
      expect.arrayContaining(Object.keys(extension)),
    )
    expect(['arc', 'curve', 'line', 'polygon', 'rectangle', 'room']).toEqual(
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
        "pose?: 'normal' | 'vertical'",
        "extra?: boolean; pose?: 'normal' | 'vertical'",
      ),
    ),
  ).toMatchObject({ options: before.options + 1, values: before.values + 2 })
  expect(
    placementContractCounts(source.replace('seed?:', 'extra?: () => void; seed?:')).hooks.length,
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
