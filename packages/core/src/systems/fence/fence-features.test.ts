import { describe, expect, test } from 'bun:test'
import { FenceNode } from '../../schema'
import {
  canPlaceFenceFeature,
  fenceFeaturePlacementIssue,
  getFenceGateLeaves,
  getFenceGateSlideTravel,
  projectPointToFence,
  resolveFenceFeatures,
} from './fence-features'

const fence = () => FenceNode.parse({ start: [0, 0], end: [10, 0] })
const gate = (center = 4) => ({ id: 'gate-test', kind: 'gate' as const, center, width: 2 })

describe('fence features', () => {
  test('places at the requested distance without choosing a different gap', () => {
    const node = { ...fence(), features: [gate(7)] }
    expect(resolveFenceFeatures(node)[0]?.centerT).toBeCloseTo(0.7)
    expect(canPlaceFenceFeature(node, { ...gate(7.2), id: 'other' })).toBe(false)
    expect(canPlaceFenceFeature(node, gate(0.3))).toBe(false)
  })
  test('explains a rejected placement without changing the placement rule', () => {
    const node = { ...fence(), features: [gate(7)] }
    expect(fenceFeaturePlacementIssue(node, { ...gate(7.2), id: 'other' })).toBe('overlap')
    expect(fenceFeaturePlacementIssue(node, gate(0.3))).toBe('end')
    expect(fenceFeaturePlacementIssue(node, { ...gate(4), width: 0.2 })).toBe('width')
    expect(fenceFeaturePlacementIssue(node, gate(4))).toBeNull()
  })
  test('projects a cursor onto a mixed path by distance along the path', () => {
    const node = {
      ...fence(),
      path: [
        [0, 0],
        [4, 0],
        [4, 6],
      ] as [number, number][],
      spanModes: ['straight', 'straight'] as const,
    }
    const result = projectPointToFence({ ...node, spanModes: [...node.spanModes] }, [4.2, 3])
    expect(result.center).toBeCloseTo(7)
    expect(result.distance).toBeCloseTo(0.2)
  })
  test('double leaves hinge at opposite jambs and preserve their widths while opening', () => {
    const node = fence()
    const feature = {
      ...gate(),
      leafType: 'double' as const,
      leafSplit: 0.6,
      openAngle: 90,
      startT: 0.3,
      endT: 0.5,
      centerT: 0.4,
    }
    const leaves = getFenceGateLeaves(node, feature)
    expect(leaves).toHaveLength(2)
    expect(leaves[0]!.hinge.x).toBeLessThan(leaves[1]!.hinge.x)
    expect(leaves[0]!.width).toBeGreaterThan(leaves[1]!.width)
    for (const leaf of leaves) {
      expect(Math.hypot(leaf.end.x - leaf.hinge.x, leaf.end.y - leaf.hinge.y)).toBeCloseTo(
        leaf.width,
      )
      expect(leaf.end.y).toBeGreaterThan(0)
    }
  })
  test('outward swing reverses the leaf direction', () => {
    const feature = { ...gate(), openAngle: 90, startT: 0.3, endT: 0.5, centerT: 0.4 }
    const inward = getFenceGateLeaves(fence(), feature)[0]!
    const outward = getFenceGateLeaves(fence(), { ...feature, swing: 'outward' })[0]!
    expect(inward.end.y).toBeCloseTo(-outward.end.y)
  })
  test('sliding leaves run along the fence beside it and part in the middle', () => {
    const feature = {
      ...gate(),
      operation: 'slide' as const,
      leafType: 'double' as const,
      startT: 0.3,
      endT: 0.5,
      centerT: 0.4,
    }
    const closed = getFenceGateLeaves(fence(), { ...feature, openAngle: 0 })
    const open = getFenceGateLeaves(fence(), { ...feature, openAngle: 90 })
    for (const [index, leaf] of open.entries()) {
      // Parallel to the fence, on the inward side, clear of the opening.
      expect(leaf.rotation).toBeCloseTo(closed[index]!.rotation)
      expect(leaf.hinge.y).toBeGreaterThan(0.05)
      expect(closed[index]!.hinge.y).toBeCloseTo(0)
    }
    expect(Math.max(open[0]!.hinge.x, open[0]!.end.x)).toBeLessThanOrEqual(3)
    expect(Math.min(open[1]!.hinge.x, open[1]!.end.x)).toBeGreaterThanOrEqual(5)
    const outward = getFenceGateLeaves(fence(), { ...feature, openAngle: 90, swing: 'outward' })
    expect(outward[0]!.hinge.y).toBeCloseTo(-open[0]!.hinge.y)
  })
  test('on an arc, an open sliding leaf runs beside the curve, not across its chord', () => {
    const arc = FenceNode.parse({ start: [0, 0], end: [10, 0], curveOffset: 3 })
    const opening = { ...gate(), operation: 'slide' as const, startT: 0.45, endT: 0.6, centerT: 0.525 }
    const [leaf] = getFenceGateLeaves(arc, { ...opening, openAngle: 90 })
    const beside = arc.postSize / 2 + 0.06
    // Both ends of the parked leaf sit about one step off the curve, on its inward side.
    for (const point of [leaf!.hinge, leaf!.end]) {
      const { distance } = projectPointToFence(arc, [point.x, point.y])
      expect(distance).toBeGreaterThan(beside * 0.5)
      expect(distance).toBeLessThan(beside + 0.08)
    }
    // Closed, it is exactly where a straight-fence leaf would be: the slide starts from there.
    const [closed] = getFenceGateLeaves(arc, { ...opening, openAngle: 0 })
    const [swinging] = getFenceGateLeaves(arc, { ...opening, operation: 'swing', openAngle: 0 })
    expect(closed!.hinge.x).toBeCloseTo(swinging!.hinge.x)
    expect(closed!.hinge.y).toBeCloseTo(swinging!.hinge.y)
  })
  test('a sliding gate near a fence end runs the other way, and swings with no room', () => {
    const straight = fence()
    // Opening from 0.5 m to 2.5 m: the hinge (left) side has 0.5 m, too little for the leaf.
    const nearStart = { ...gate(1.5), operation: 'slide' as const, startT: 0.05, endT: 0.25, centerT: 0.15 }
    const [travel] = getFenceGateSlideTravel(straight, nearStart)!
    expect(travel).toBeGreaterThan(0)
    const [open] = getFenceGateLeaves(straight, { ...nearStart, openAngle: 90 })
    // Fully open, the whole leaf is past the far jamb and still on the fence.
    expect(Math.min(open!.hinge.x, open!.end.x)).toBeGreaterThan(2.5)
    expect(Math.max(open!.hinge.x, open!.end.x)).toBeLessThanOrEqual(10)

    // A double gate may not cross: each leaf needs its own side.
    expect(getFenceGateSlideTravel(straight, { ...nearStart, leafType: 'double' })).toBeNull()

    // A 9.6 m opening in a 10 m fence has no room either side: the gate swings instead.
    const cramped = { ...gate(5), width: 9.6, operation: 'slide' as const, startT: 0.02, endT: 0.98, centerT: 0.5 }
    expect(getFenceGateSlideTravel(straight, cramped)).toBeNull()
    const [swung] = getFenceGateLeaves(straight, { ...cramped, openAngle: 90 })
    const [swinging] = getFenceGateLeaves(straight, { ...cramped, operation: 'swing', openAngle: 90 })
    expect(swung!.rotation).toBeCloseTo(swinging!.rotation)
  })
})
