import { expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeDefinition, itemClipRegistry } from '@pascal-app/core'
import { builtinPlugin } from '../../index'
import {
  columnBatchable,
  doorBatchable,
  itemBatchable,
  robotBatchable,
  staticBatchable,
  surfaceBatchable,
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
  expect(Object.keys(batchable).sort()).toEqual([
    'block',
    'cabinet',
    'cabinet-module',
    'ceiling',
    'column',
    'door',
    'duct-fitting',
    'duct-segment',
    'duct-terminal',
    'hvac-equipment',
    'imported-mesh',
    'item',
    'lineset',
    'liquid-line',
    'pipe-fitting',
    'pipe-segment',
    'pipe-trap',
    'procedural-item',
    'robot',
    'roof',
    'roof-segment',
    'shelf',
    'slab',
    'stair',
    'stair-segment',
    'window',
  ])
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
