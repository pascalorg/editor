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
/** The area of the top of `node` as built among `slabs`, in the order they were drawn. */
const topArea = (node: SlabNode, slabs: SlabNode[]) => {
  const part = buildPlainSlabGeometry({
    node,
    deps: { nodes: scene(...slabs) },
    detail: 'high',
    depsVersion: 'test',
  }).parts.find((p) => p.partId.startsWith('surface:'))
  if (!part) return 0
  const at = (i: number) => {
    const v = part.indices ? part.indices[i]! : i
    return [part.positions[v * 3]!, part.positions[v * 3 + 2]!] as const
  }
  let twice = 0
  for (let i = 0; i < (part.indices?.length ?? part.positions.length / 3); i += 3) {
    const [a, b, c] = [at(i), at(i + 1), at(i + 2)]
    twice += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]))
  }
  return twice / 2
}
test('a painted inlay leaves the slab around it whole for isolation, whichever came first', () => {
  for (const drawn of [
    [patch, inlay],
    [inlay, patch],
  ]) {
    expect(topArea(patch, drawn)).toBeCloseTo(16)
    expect(topArea(inlay, drawn)).toBeCloseTo(4)
  }
})
test('a later slab nothing draws in front still hides the top under it', () => {
  // Without a finish of its own nothing lifts it over the earlier top.
  expect(topArea(patch, [patch, { ...inlay, slots: {} }])).toBeCloseTo(12)
  // Both are drawn in front of the largest, equally far, so only one may have a top there.
  const largest = slab('largest', 6)
  const drawn = [largest, patch, inlay]
  expect(drawn.map((s) => topArea(s, drawn))).toEqual([36, 12, 4].map((n) => expect.closeTo(n)))
})
