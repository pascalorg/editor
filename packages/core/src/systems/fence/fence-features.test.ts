import { describe, expect, test } from 'bun:test'
import { FenceNode } from '../../schema'
import {
  canPlaceFenceFeature,
  fenceFeaturePlacementIssue,
  getFenceGateLeaves,
  getFenceGateMotion,
  getFenceGateSlideRefusal,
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

  test('a gate that just fits stands, whatever the last digit of the length says', () => {
    for (const [length, width] of [
      [1.1, 1],
      [3.1, 3],
      [2.3, 2.2],
    ] as const) {
      const fence = FenceNode.parse({ start: [0, 0], end: [length, 0], postSize: 0.1 })
      const fitted = { ...gate(length - 0.05 - width / 2), width }
      expect(resolveFenceFeatures({ ...fence, features: [fitted] })).toHaveLength(1)
      const short = { ...fence, end: [length - 0.001, 0] as [number, number] }
      expect(resolveFenceFeatures({ ...short, features: [fitted] })).toHaveLength(0)
    }
  })
  test('two gates that overlap both stand, from the one that starts first', () => {
    const wide = { ...gate(4.2), id: 'wide', width: 4 }
    const narrow = { ...gate(4), id: 'narrow', width: 1 }
    const spans = (features: (typeof wide)[]) =>
      resolveFenceFeatures({ ...fence(), features }).map(({ id, startT, endT }) => [
        id,
        Number(startT.toFixed(3)),
        Number(endT.toFixed(3)),
      ])
    const both = [
      ['wide', 0.22, 0.62],
      ['narrow', 0.35, 0.45],
    ]
    expect(spans([wide, narrow])).toEqual(both)
    expect(spans([narrow, wide])).toEqual(both)
    expect(spans([narrow, { ...wide, center: 9 }])).toEqual([['narrow', 0.35, 0.45]])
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
  test('on an arc, an open sliding leaf runs beside the curve at its stand-off', () => {
    const arc = FenceNode.parse({ start: [0, 0], end: [10, 0], curveOffset: 3 })
    const opening = {
      ...gate(),
      operation: 'slide' as const,
      startT: 0.45,
      endT: 0.6,
      centerT: 0.525,
    }
    const clearance = 0.3
    for (const swing of ['inward', 'outward'] as const) {
      const [leaf] = getFenceGateLeaves(arc, { ...opening, swing, openAngle: 90 }, clearance)
      // Both ends of the parked leaf stand off the curve by at least the clearance, and by no
      // more than the curve's sagitta under the leaf past it.
      for (const point of [leaf!.hinge, leaf!.end]) {
        const { distance } = projectPointToFence(arc, [point.x, point.y])
        expect(distance).toBeGreaterThan(clearance - 1e-3)
        expect(distance).toBeLessThan(clearance + 0.12)
      }
    }
    // Closed, it is exactly where a straight-fence leaf would be: the slide starts from there.
    const [closed] = getFenceGateLeaves(arc, { ...opening, openAngle: 0 })
    const [swinging] = getFenceGateLeaves(arc, { ...opening, operation: 'swing', openAngle: 0 })
    expect(closed!.hinge.x).toBeCloseTo(swinging!.hinge.x)
    expect(closed!.hinge.y).toBeCloseTo(swinging!.hinge.y)
  })
  test('a sliding leaf steps fully off the fence before it runs along it, at an even speed', () => {
    const feature = { ...gate(), operation: 'slide' as const, startT: 0.3, endT: 0.5, centerT: 0.4 }
    const clearance = 0.3
    const motion = getFenceGateMotion(fence(), feature, clearance)
    const [closed] = motion.at(0)
    const [open] = motion.at(90)
    const run = Math.abs(open!.hinge.x - closed!.hinge.x)
    // The step-off takes its share of the opening by distance: clearance / (clearance + run).
    const stepEnd = clearance / (clearance + run)
    for (let index = 1; index <= 40; index += 1) {
      const time = index / 40
      const [leaf] = motion.at(time * 90)
      const moved = time * (clearance + run)
      expect(leaf!.hinge.y).toBeCloseTo(Math.min(moved, clearance))
      expect(closed!.hinge.x - leaf!.hinge.x).toBeCloseTo(Math.max(moved - clearance, 0))
      // Nothing runs along the fence until the leaf stands fully off it.
      if (leaf!.hinge.x !== closed!.hinge.x) expect(leaf!.hinge.y).toBeCloseTo(clearance)
    }
    const times = motion.slideTimes()
    expect(times).toHaveLength(3)
    expect(times[1]).toBeCloseTo(stepEnd)
  })
  test('a rigid leaf that cannot pass the fence curving toward it swings instead', () => {
    // A half circle of radius 2: a 1.9 m leaf on the outside of it would stand 0.22 m off at its
    // middle to clear the curve, too far to hang on it. On the inside the curve bends away.
    const arc = FenceNode.parse({ start: [0, 0], end: [4, 0], curveOffset: 2 })
    const node = (swing: 'inward' | 'outward') => ({
      ...arc,
      features: [{ ...gate(Math.PI), operation: 'slide' as const, swing }],
    })
    const resolved = (swing: 'inward' | 'outward') => resolveFenceFeatures(node(swing))[0]!
    expect(getFenceGateSlideTravel(node('inward'), resolved('inward'))).not.toBeNull()
    expect(getFenceGateSlideTravel(node('outward'), resolved('outward'))).toBeNull()
    expect(getFenceGateMotion(node('outward'), resolved('outward')).sliding).toBe(false)
    // The refusal names the curve, not the room, and is asked as if the gate were set to slide.
    expect(getFenceGateSlideRefusal(node('outward'), resolved('outward'))).toBe('curve')
    expect(getFenceGateSlideRefusal(node('inward'), resolved('inward'))).toBeNull()
    const swinging = { ...resolved('outward'), operation: 'swing' as const }
    expect(getFenceGateSlideRefusal(node('outward'), swinging)).toBe('curve')
  })
  test('gates share the fence between them: the first along it parks there first', () => {
    // Gates at 2–4 and 6–8 on a 10.5 m fence, each hinged toward the 2 m run between them.
    const first = { ...gate(3), id: 'first', operation: 'slide' as const, hinge: 'right' as const }
    const second = { ...gate(7), id: 'second', operation: 'slide' as const, hinge: 'left' as const }
    const long = { ...fence(), end: [10.5, 0] as [number, number] }
    const node = { ...long, features: [second, first] }
    const [resolvedFirst, resolvedSecond] = resolveFenceFeatures(node)
    const travel = (feature: typeof resolvedFirst) => getFenceGateSlideTravel(node, feature!)![0]!
    expect(travel(resolvedFirst)).toBeGreaterThan(0)
    expect(travel(resolvedFirst)).toBeLessThan(2)
    // The second runs across its own opening and parks past its far jamb instead.
    const parkedX = (fenceNode: typeof node, feature: typeof resolvedSecond) => {
      const [leaf] = getFenceGateLeaves(fenceNode, { ...feature!, openAngle: 90 })
      return Math.min(leaf!.hinge.x, leaf!.end.x)
    }
    expect(travel(resolvedSecond)).toBeGreaterThan(0)
    expect(parkedX(node, resolvedSecond)).toBeGreaterThanOrEqual(8)
    // On the other side of the fence the run is free for both.
    const facing = { ...node, features: [{ ...second, swing: 'outward' as const }, first] }
    const [, otherSide] = resolveFenceFeatures(facing)
    expect(getFenceGateSlideTravel(facing, otherSide!)![0]!).toBeLessThan(0)
    // Listed only as a neighbour (a gate built on its own), the other gate still counts.
    const alone = { ...long, features: [second], neighborFeatures: [first] }
    expect(parkedX(alone, resolveFenceFeatures(alone)[0]!)).toBeGreaterThanOrEqual(8)
    // On a 10 m fence its leaf would park flush against the fence's end, where a fence joined at a
    // corner stands across its path: there is no room, so it swings.
    const short = { ...fence(), features: [second, first] }
    expect(getFenceGateSlideTravel(short, resolveFenceFeatures(short)[1]!)).toBeNull()
  })
  test('a sliding leaf does not park where a neighbour swung past 90° folds back', () => {
    // A sliding gate at 1–3 hinged right, parking toward a swing gate at 6–8 hinged left.
    const sliding = {
      ...gate(2),
      id: 'sliding',
      operation: 'slide' as const,
      hinge: 'right' as const,
    }
    const swinging = { ...gate(7), id: 'swinging', hinge: 'left' as const }
    const plan = (openAngle: number, swing?: 'outward') => {
      const node = { ...fence(), features: [sliding, { ...swinging, openAngle, swing }] }
      const resolved = resolveFenceFeatures(node).find((feature) => feature.id === 'sliding')!
      return getFenceGateSlideTravel(node, resolved)?.[0] ?? null
    }
    // Open to 90° it stays in its own opening: the 3 m run to its jamb holds the 2 m leaf.
    expect(plan(90)).toBeGreaterThan(0)
    // Folded back to 160° it covers ~1.8 m of that run, on the same side: the leaf runs the other
    // way (1 m before the slider's left jamb is too short, so it has no room and swings).
    expect(plan(160)).toBeNull()
    // Swung to the fence's other side, it is clear of this leaf.
    expect(plan(160, 'outward')).toBeGreaterThan(0)
  })
  test('a gate set to slide with no room swings, and folds back like any swinging gate', () => {
    // A sliding gate at 1–3 hinged right parks toward a 3.6 m-wide gate at 6.2–9.8 set to slide,
    // which has no room either way, so swings; opened to 160° it folds back over the slider's run.
    const sliding = {
      ...gate(2),
      id: 'sliding',
      operation: 'slide' as const,
      hinge: 'right' as const,
    }
    const wide = {
      id: 'wide',
      kind: 'gate' as const,
      center: 8,
      width: 3.6,
      hinge: 'left' as const,
    }
    const plan = (openAngle: number) => {
      const node = {
        ...fence(),
        features: [sliding, { ...wide, operation: 'slide' as const, openAngle }],
      }
      const resolved = resolveFenceFeatures(node)
      expect(getFenceGateSlideTravel(node, resolved.find((f) => f.id === 'wide')!)).toBeNull()
      return getFenceGateSlideTravel(node, resolved.find((f) => f.id === 'sliding')!)?.[0] ?? null
    }
    expect(plan(90)).toBeGreaterThan(0)
    expect(plan(160)).toBeNull()
  })
  test('a later gate that loses its room to an earlier slider swings, and its fold-back counts', () => {
    // A slides first (1–3, parking toward 3–5). B (5.2–7.4) would park there too, and has no room
    // past its far jamb (an opening at 7.6–9): it swings. Opened to 160° it folds back over A's
    // parking, so A swings as well, whichever gate is asked.
    const a = { ...gate(2), id: 'a', operation: 'slide' as const, hinge: 'right' as const }
    const b = {
      id: 'b',
      kind: 'gate' as const,
      center: 6.3,
      width: 2.2,
      hinge: 'left' as const,
      operation: 'slide' as const,
      openAngle: 160,
    }
    const opening = { id: 'opening', kind: 'opening' as const, center: 8.3, width: 1.4 }
    const node = { ...fence(), features: [a, b, opening] }
    const resolved = resolveFenceFeatures(node)
    const travel = (id: string) =>
      getFenceGateSlideTravel(node, resolved.find((feature) => feature.id === id)!)
    expect(travel('b')).toBeNull()
    expect(travel('a')).toBeNull()
    // Opened only to 90°, B folds back over nothing: A keeps its parking.
    const square = { ...node, features: [a, { ...b, openAngle: 90 }, opening] }
    const squareA = resolveFenceFeatures(square).find((feature) => feature.id === 'a')!
    expect(getFenceGateSlideTravel(square, squareA)?.[0]).toBeGreaterThan(0)
  })
  test('a sliding leaf does not park across a neighbouring opening', () => {
    const opening = { id: 'opening', kind: 'opening' as const, center: 3, width: 1.6 }
    const sliding = { ...gate(5), operation: 'slide' as const }
    const node = { ...fence(), features: [sliding, opening] }
    const resolved = resolveFenceFeatures(node).find((feature) => feature.id === sliding.id)!
    // 0.2 m of fence between the opening and the hinge jamb: the leaf runs the other way.
    expect(getFenceGateSlideTravel(node, resolved)![0]!).toBeGreaterThan(0)
  })
  test('a sliding gate near a fence end runs the other way, and swings with no room', () => {
    const straight = fence()
    // Opening from 0.5 m to 2.5 m: the hinge (left) side has 0.5 m, too little for the leaf.
    const nearStart = {
      ...gate(1.5),
      operation: 'slide' as const,
      startT: 0.05,
      endT: 0.25,
      centerT: 0.15,
    }
    const [travel] = getFenceGateSlideTravel(straight, nearStart)!
    expect(travel).toBeGreaterThan(0)
    const [open] = getFenceGateLeaves(straight, { ...nearStart, openAngle: 90 })
    // Fully open, the whole leaf is past the far jamb and still on the fence.
    expect(Math.min(open!.hinge.x, open!.end.x)).toBeGreaterThan(2.5)
    expect(Math.max(open!.hinge.x, open!.end.x)).toBeLessThanOrEqual(10)

    // A double gate may not cross: each leaf needs its own side.
    expect(getFenceGateSlideTravel(straight, { ...nearStart, leafType: 'double' })).toBeNull()
    expect(getFenceGateSlideRefusal(straight, { ...nearStart, leafType: 'double' })).toBe('room')
    expect(getFenceGateSlideRefusal(straight, nearStart)).toBeNull()

    // A 9.6 m opening in a 10 m fence has no room either side: the gate swings instead.
    const cramped = {
      ...gate(5),
      width: 9.6,
      operation: 'slide' as const,
      startT: 0.02,
      endT: 0.98,
      centerT: 0.5,
    }
    expect(getFenceGateSlideTravel(straight, cramped)).toBeNull()
    expect(getFenceGateSlideRefusal(straight, cramped)).toBe('room')
    const [swung] = getFenceGateLeaves(straight, { ...cramped, openAngle: 90 })
    const [swinging] = getFenceGateLeaves(straight, {
      ...cramped,
      operation: 'swing',
      openAngle: 90,
    })
    expect(swung!.rotation).toBeCloseTo(swinging!.rotation)
  })
})
