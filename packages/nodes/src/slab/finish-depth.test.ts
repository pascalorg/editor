import { expect, test } from 'bun:test'
import { LevelNode, SlabNode } from '@pascal-app/core'
import { createSlabDependencyTracker } from './dependency-tracker'
import { buildPlainSlabGeometry } from './plain-geometry'

const rect = (a: number, b: number) => [
  [a, a],
  [b, a],
  [b, b],
  [a, b],
]
const slab = (id: string, size: number) =>
  SlabNode.parse({
    id: `slab_${id}`,
    parentId: 'level_depth',
    polygon: rect(0, size),
    slots: { surface: '#fedabc' },
    elevation: 0.05,
  })
const base = { ...slab('base', 6), plateRole: 'base' as const, boundary: 'auto' as const }
const patch = slab('patch', 4)
const inlay = slab('inlay', 2)
const scene = (...items: SlabNode[]) =>
  Object.fromEntries(
    [LevelNode.parse({ id: 'level_depth', children: items.map((s) => s.id) }), ...items].map(
      (n) => [n.id, n],
    ),
  )
const build = (...slabs: SlabNode[]) =>
  buildPlainSlabGeometry({
    node: slabs[0]!,
    deps: { nodes: scene(...slabs) },
    detail: 'high',
    depsVersion: 'test',
  })
const variant = (...slabs: SlabNode[]) =>
  build(...slabs).materialSlots.find((s) => s.slotId === 'surface')?.variant
test('coincident painted tops have stable priority, sides and geometry stay unchanged', () => {
  expect(variant(patch, inlay, base)).toBe('surface-finish')
  expect(variant(inlay, base, patch)).toBe('surface-inlay')
  expect(variant(inlay, patch, base)).toBe('surface-inlay')
  expect(
    build(inlay, patch).materialSlots.find((s) => s.slotId === 'side')?.variant,
  ).toBeUndefined()
  expect(build(inlay, patch).geometryHash).toBe(build(inlay).geometryHash)
})
test('gaps, holes and touching edges need no bias. Moving the substrate invalidates the finish', () => {
  const raised = { ...patch, elevation: 0.051 }
  expect(variant(inlay, raised)).toBeUndefined()
  expect(variant(inlay, { ...patch, polygon: rect(2, 4) } as SlabNode)).toBeUndefined()
  expect(
    variant(inlay, { ...patch, polygon: rect(-2, 4), holes: [rect(-1, 3)] } as SlabNode),
  ).toBeUndefined()
  const update = createSlabDependencyTracker(scene(inlay, patch))
  expect(update(scene(inlay, raised))).toContain(inlay.id)
})
