import { afterAll, beforeAll, expect, test } from 'bun:test'
import { type AnyNode, nodeRegistry, RoofNode, RoofSegmentNode } from '@pascal-app/core'
import { viewerContribution } from '@pascal-app/viewer'
import { builtinPlugin } from '../index'

let restoreKinds = () => {}
beforeAll(() => {
  restoreKinds = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes!) nodeRegistry._register(definition)
})
afterAll(() => restoreKinds())

/** The highest that a segment covers over a point of its level, or null beside it. */
function coverAt(shape: object, x: number, z: number, held = true) {
  const roof = RoofNode.parse({
    ...{ id: 'roof_a', position: [-4, 3, 7], rotation: Math.PI / 2, children: ['rseg_a'] },
  })
  const segment = RoofSegmentNode.parse({
    ...{ id: 'rseg_a', parentId: 'roof_a', position: [6, 0.5, -3] },
    ...{ width: 24, depth: 14, wallHeight: 1, overhang: 0.3, roofType: 'gable', pitch: 45 },
    ...shape,
  })
  const nodes = { ...(held && { roof_a: roof }), rseg_a: segment } as Record<string, AnyNode>
  const corners = viewerContribution(segment)!.rainCover!(segment, nodes)
  expect(corners.length % 3).toBe(0)
  let top: number | null = null
  for (let i = 0; i < corners.length; i += 3) {
    const [a, b, c] = [corners[i]!, corners[i + 1]!, corners[i + 2]!]
    const area = (b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2])
    const u = ((x - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (z - a[2])) / area
    const v = ((b[0] - a[0]) * (z - a[2]) - (x - a[0]) * (b[2] - a[2])) / area
    if (!(u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6)) continue
    top = Math.max(top ?? Number.NEGATIVE_INFINITY, a[1] + u * (b[1] - a[1]) + v * (c[1] - a[1]))
  }
  return top
}

// A quarter turn puts (x, z) of the roof at (z, -x) of its level: the middle of the segment is at
// (-4 - 3, 7 - 6), its ridge runs along z and its slopes fall along x.
const [X, Z] = [-7, 1]

test('a roof segment covers what is under it, where its roof puts it, up to its slopes', () => {
  const ridge = coverAt({}, X + 0.01, Z)!
  // The wall, half the depth at 45 degrees, the roof and the segment lift it, and then its deck.
  expect(ridge).toBeGreaterThan(3 + 0.5 + 1 + 7)
  expect(ridge).toBeLessThan(3 + 0.5 + 1 + 7 + 0.5)
  expect(ridge - coverAt({}, X + 4.01, Z)!).toBeCloseTo(4, 5)
  expect(coverAt({}, X + 0.01, Z + 11)).toBeCloseTo(ridge, 5)
  expect(coverAt({}, X + 0.01, Z + 13)).toBeNull()
  expect(coverAt({}, X + 8.5, Z)).toBeNull()
})

test('not where it is trimmed off, and nothing without a roof to hold it', () => {
  expect(coverAt({ trim: { right: 8 } }, X + 0.01, Z)).not.toBeNull()
  // Its right is +x, which the quarter turn points down z.
  expect(coverAt({ trim: { right: 8 } }, X + 0.01, Z - 6)).toBeNull()
  expect(coverAt({}, X + 0.01, Z, false)).toBeNull()
})
