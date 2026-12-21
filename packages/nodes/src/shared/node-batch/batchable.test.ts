import { expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeDefinition, itemClipRegistry } from '@pascal-app/core'
import { builtinPlugin } from '../../index'
import {
  columnBatchable,
  doorBatchable,
  fenceGateBatchable,
  itemBatchable,
  robotBatchable,
  staticBatchable,
  surfaceBatchable,
  turbineVentBatchable,
  windowBatchable,
} from './batchable'

test('built-in kinds declare the batch behaviour that replaced BATCH_KINDS', () => {
  const batchable = Object.fromEntries(
    (builtinPlugin.nodes as AnyNodeDefinition[]).flatMap((definition) =>
      definition.capabilities?.batchable
        ? [[definition.kind, definition.capabilities.batchable]]
        : [],
    ),
  )
  const kinds = [
    'beam block box-vent cabinet cabinet-module ceiling chimney column cupola door ',
    'dormer downspout duct-fitting duct-segment duct-terminal element eyebrow-vent fence ',
    'fence-gate fence-opening gutter hvac-equipment imported-mesh item lineset ',
    'liquid-line pipe-fitting pipe-segment pipe-trap procedural-item ridge-vent robot ',
    'roof roof-segment shelf slab solar-panel stair stair-segment turbine-vent window ',
  ]
    .join('')
    .trim()
    .split(' ')
  expect(Object.keys(batchable).sort()).toEqual(kinds)
  expect(batchable.item).toBe(itemBatchable)
  expect(batchable.column).toBe(columnBatchable)
  expect(batchable.ceiling).toBe(surfaceBatchable)
  expect(batchable.slab).toBe(surfaceBatchable)
  expect(batchable.door).toBe(doorBatchable)
  expect(batchable.window).toBe(windowBatchable)
  expect(batchable.block).toBe(staticBatchable)
  expect(batchable['imported-mesh']).toBe(staticBatchable)
  expect(batchable['procedural-item']?.scope).toBe('level')
  expect(batchable.shelf).toBe(staticBatchable)
  expect(batchable.robot).toBe(robotBatchable)
  expect(batchable.cabinet).toBe(batchable['cabinet-module'])
  expect(batchable['turbine-vent']).toBe(turbineVentBatchable)
  expect(batchable['fence-gate']).toBe(fenceGateBatchable)
  for (const kind of ['solar-panel', 'beam', 'fence', 'fence-opening'])
    expect(batchable[kind]).toBe(staticBatchable)
})

test('spinning turbine vents draw themselves while paused ones join the batch', () => {
  const vent = (spinSpeed: number) => ({ id: 'tv', type: 'turbine-vent', spinSpeed }) as AnyNode
  expect(turbineVentBatchable.excluded?.(vent(0))).toBe(false)
  expect(turbineVentBatchable.excluded?.(vent(1.5))).toBe(true)
})

// A door or window built from a script animates its own subtree (its leaves slide), which a static
// batch instance would not follow: the source meshes move hidden and the closed pose stays drawn.
test('a door or window whose script registered clips draws itself', () => {
  for (const [kind, batchable] of [
    ['door', doorBatchable],
    ['window', windowBatchable],
  ] as const) {
    const node = { id: `${kind}_clips`, type: kind } as unknown as AnyNode
    expect(batchable.excluded?.(node)).toBe(false)
    itemClipRegistry.set(node.id, [] as never)
    try {
      expect(batchable.excluded?.(node)).toBe(true)
    } finally {
      itemClipRegistry.delete(node.id)
    }
  }
})
