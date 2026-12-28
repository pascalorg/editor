import { expect, test } from 'bun:test'
import {
  type CanonicalHandleDescriptor as HandleDescriptor,
  normalizeRoofSegmentTrim,
  RoofSegmentNode,
  type RoofSegmentTrim,
  type SceneApi,
} from '@pascal-app/core'
import { roofSegmentTrimHandles, TRIM_GROUP } from './trim-handles'

type Extent = Extract<HandleDescriptor<RoofSegmentNode>, { kind: 'extent' }>
const scene = {} as SceneApi
const handles = roofSegmentTrimHandles as Extent[]
const [left, right, front, back] = handles as [Extent, Extent, Extent, Extent]
const [cornerCut, legX, legZ] = handles.slice(4, 7) as [Extent, Extent, Extent]

const plane = (trim: Partial<RoofSegmentTrim> = {}) =>
  RoofSegmentNode.parse({ width: 8, depth: 6, trim })
const drag = (handle: Extent, node: RoofSegmentNode, value: number): RoofSegmentNode => {
  const bound = (limit: Extent['max']) =>
    typeof limit === 'function' ? limit(node, scene) : (limit ?? Number.POSITIVE_INFINITY)
  const held = Math.max(0, Math.min(bound(handle.max), value))
  return { ...node, ...handle.apply(node, held, scene) }
}
const at = (handle: Extent, node: RoofSegmentNode) => handle.placement.position(node, scene)

test('every trim arrow belongs to the group its inspector row opens', () => {
  expect(handles).toHaveLength(16)
  expect(handles.every((handle) => handle.latchGroup === TRIM_GROUP)).toBe(true)
})

test('a side comes in by what its arrow is dragged, and stands where it was left', () => {
  for (const [handle, side, place] of [
    [left, 'left', [-4 + 1.5, 0]],
    [right, 'right', [4 - 1.5, 0]],
    [front, 'front', [0, 3 - 1.5]],
    [back, 'back', [0, -3 + 1.5]],
  ] as const) {
    const trimmed = drag(handle, plane(), 1.5)
    expect(normalizeRoofSegmentTrim(trimmed)).toMatchObject({ [side]: 1.5 })
    const [x, , z] = at(handle, trimmed)
    expect([x, z]).toEqual([...place])
    expect(handle.currentValue(trimmed)).toBe(1.5)
  }
})

test('opposite sides never meet', () => {
  const trimmed = drag(right, drag(left, plane(), 5), 100)
  const { left: a, right: b } = normalizeRoofSegmentTrim(trimmed)
  expect(a).toBe(5)
  expect(a + b).toBeLessThan(8)
})

test('a corner is cut by equal legs, each then set on its own', () => {
  // 1 m in from the corner, square to a 45° cut: legs of √2.
  const cut = drag(cornerCut, plane(), 1)
  const trim = normalizeRoofSegmentTrim(cut)
  expect(trim.frontLeftX).toBeCloseTo(Math.SQRT2, 6)
  expect(trim.frontLeftZ).toBeCloseTo(Math.SQRT2, 6)
  // The arrow stays in the middle of the cut.
  const [x, , z] = at(cornerCut, cut)
  expect(x).toBeCloseTo(-4 + Math.SQRT1_2, 6)
  expect(z).toBeCloseTo(3 - Math.SQRT1_2, 6)

  expect(legX.visible!(plane(), scene)).toBe(false)
  expect(legX.visible!(cut, scene)).toBe(true)
  const longer = drag(legX, cut, 3)
  expect(normalizeRoofSegmentTrim(longer)).toMatchObject({ frontLeftX: 3 })
  expect(normalizeRoofSegmentTrim(longer).frontLeftZ).toBeCloseTo(Math.SQRT2, 6)

  // Moving an uneven cut keeps the difference between its legs.
  const deeper = drag(cornerCut, longer, cornerCut.currentValue(longer) + 0.5)
  const moved = normalizeRoofSegmentTrim(deeper)
  expect(moved.frontLeftX - moved.frontLeftZ).toBeCloseTo(3 - Math.SQRT2, 6)
})

test('a corner dragged back, or either leg taken to nothing, is whole again', () => {
  const cut = drag(cornerCut, plane(), 1)
  // An uneven cut goes with its shorter leg: what is left of the longer one cuts nothing.
  expect(normalizeRoofSegmentTrim(drag(cornerCut, drag(legX, cut, 3), 0))).toMatchObject({
    frontLeft: 0,
    frontLeftX: 0,
    frontLeftZ: 0,
  })
  for (const [handle, value] of [
    [cornerCut, 0],
    [legX, 0],
    [legZ, 0],
  ] as const)
    expect(normalizeRoofSegmentTrim(drag(handle, cut, value))).toMatchObject({
      frontLeft: 0,
      frontLeftX: 0,
      frontLeftZ: 0,
    })
})
