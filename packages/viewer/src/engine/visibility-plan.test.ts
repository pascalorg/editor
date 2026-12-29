import { expect, test } from 'bun:test'
import { buildPortalGraph, EXTERIOR } from './portal-graph'
import { planVisibility, smallFeatureMargin, type VisibilityView } from './visibility-plan'

test('Walk only rejects off-floor furniture with two valid beauty proofs, including in the exterior cell', () => {
  const view: VisibilityView = {
    epoch: 1,
    frame: 1,
    pose: [0, 2, 0],
    viewKey: 'walk',
    pass: 'beauty',
  }
  const graph = buildPortalGraph(1, [
    { kind: 'cell', id: 'sealed', complete: true, bounds: [0, 14, -20, 5, 18, -15] },
    { kind: 'cell', id: 'open', complete: true, bounds: [5, 14, -20, 10, 18, -15] },
    { kind: 'door', from: EXTERIOR, to: 'open' },
  ])
  const item = (handle: number, baseY: number, cell: string, outsideFrustum = false) => ({
    handle,
    cells: [cell],
    bounds: [1, 14, -19, 2, 15, -18] as const,
    walkStorey: { baseY, outsideFrustum },
  })
  const props = [
    item(1, 14, 'sealed'),
    item(2, 12, 'sealed'),
    item(3, 14, 'open'),
    item(4, 14, 'open', true),
    { ...item(5, 14, 'sealed'), envelope: true },
  ]
  const first = planVisibility(view, props, graph)
  expect(first.rejected.size).toBe(0)
  const second = planVisibility({ ...view, previous: first, frame: 2 }, props, graph)
  expect([...second.rejected]).toEqual([
    [1, 'unreachable'],
    [4, 'frustum'],
  ])
  expect([...second.visible]).toEqual([2, 3, 5])
  const next = { ...view, previous: second, frame: 3 }
  for (const pass of ['shadow', 'capture', 'reflection', 'xr'] as const) {
    expect(planVisibility({ ...next, pass }, props, graph).proofs.size).toBe(0)
  }
  expect(planVisibility({ ...next, pose: [0, 4, 0] }, props, graph).rejected.size).toBe(0)
  expect(planVisibility(next, [item(4, 14, 'open')], graph).visible.has(4)).toBe(true)
  expect(planVisibility({ ...next, bypass: true }, props, graph).rejected.size).toBe(0)
})

test('an opening admits rays from its outer side only, unless they are parallel', () => {
  const graph = buildPortalGraph(1, [
    { kind: 'cell', id: 'hall', complete: true, bounds: [0, 0, 0, 10, 3, 10] },
    { kind: 'cell', id: 'room', complete: true, bounds: [10, 0, 0, 20, 3, 10] },
    { kind: 'opening', from: 'hall', to: EXTERIOR },
    { kind: 'opening', from: EXTERIOR, to: 'room', directed: true, outward: [1, 0, 0, 20] },
  ])
  const perspective = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0]
  const parallel = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  const reaches = (over: Partial<VisibilityView>) =>
    planVisibility(
      { epoch: 1, frame: 1, viewKey: 'a', pass: 'beauty', pose: [5, 1, 5], ...over },
      [],
      graph,
    ).reachable.has('room')
  expect(reaches({ viewProjection: perspective })).toBe(false)
  expect(reaches({ viewProjection: perspective, pose: [25, 1, 5] })).toBe(true)
  expect(reaches({ viewProjection: parallel })).toBe(true)
  // Half in the wall between them, the eye is in one cell and looks into the other.
  expect(reaches({ viewProjection: perspective, within: ['room'] })).toBe(true)
})

test('an eye within loose bounds may be outdoors', () => {
  const reaches = (loose?: boolean) =>
    planVisibility(
      { epoch: 1, frame: 1, viewKey: 'a', pass: 'beauty', pose: [5, 1, 5] },
      [],
      buildPortalGraph(1, [
        { kind: 'cell', id: 'room', complete: true, bounds: [0, 0, 0, 10, 3, 10], loose },
        { kind: 'cell', id: 'other', complete: true, bounds: [20, 0, 0, 30, 3, 10], open: true },
      ]),
    ).reachable.has('other')
  expect(reaches()).toBe(false)
  expect(reaches(true)).toBe(true)
})

test('the conservative projected diameter accounts for near-side depth, off-axis magnification and invalid inputs', () => {
  // At depth 21 the near side of a 1 m radius sphere is 20 m from the eye.
  expect(smallFeatureMargin(1, 21, 21, 89, false)).toBeGreaterThan(0)
  expect(smallFeatureMargin(1, 21, 21, 90, false)).toBe(0)
  expect(smallFeatureMargin(1, 21, 21, 120, false)).toBeLessThan(0)
  expect(smallFeatureMargin(1, 21, 21, 120, true)).toBeGreaterThan(0)
  expect(smallFeatureMargin(1, 21, 21, 150, true)).toBe(0)
  expect(smallFeatureMargin(1, 21, 21, 151, true)).toBeLessThan(0)
  expect(smallFeatureMargin(1, 35, 21, 89, false)).toBeLessThan(0)
  expect(smallFeatureMargin(1, 18.99, 18.99, 10, true)).toBeLessThan(0)
  for (const z of [0, -5, Infinity, NaN])
    expect(smallFeatureMargin(1, 30, z, 100, false)).toBeLessThan(0)
})
