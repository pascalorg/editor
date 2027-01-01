import { expect, test } from 'bun:test'
import { PerspectiveCamera } from 'three'
import { depthProvesOcclusion, reduceOcclusionDepth } from '../lib/daylight/occlusion-depth'
import {
  type Aperture,
  buildPortalGraph,
  EXTERIOR,
  type PortalCell,
  type StructuralRecord,
} from './portal-graph'
import { planVisibility, type VisibilityView } from './visibility-plan'

const room = (id: string, x: number, y = 0): PortalCell => ({
  kind: 'cell',
  id,
  complete: true,
  bounds: [x, y, -2, x + 2, y + 2, 2],
})
const view: VisibilityView = { epoch: 1, viewKey: 'eye', frame: 1, pose: [1, 1, 0], pass: 'beauty' }
const prop = { handle: 7, bounds: [6.25, 0.2, -1, 7.5, 1.5, 1] as const }

test('directed and overlapping portal graphs agree with exhaustive transitive closure', () => {
  let seed = 0x7aff97
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  for (let trial = 0; trial < 100; trial++) {
    const n = 2 + Math.floor(next() * 10)
    const cells = Array.from({ length: n }, (_, i) => room(String(i), 3 * i))
    const edges: Aperture[] = []
    const closure = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (_, j) => i === j),
    )
    for (let draw = 0; draw < n * 2; draw++) {
      const i = Math.floor(next() * n),
        j = Math.floor(next() * n)
      const directed = next() < 0.5
      const closedOpaque = next() < 0.25
      edges.push({
        from: String(i),
        to: String(j),
        kind: closedOpaque ? 'door' : next() < 0.4 ? 'glass' : 'opening',
        directed,
        closedOpaque,
      })
      if (!closedOpaque) {
        closure[i]![j] = true
        if (!directed) closure[j]![i] = true
      }
    }
    for (let k = 0; k < n; k++)
      for (let i = 0; i < n; i++)
        for (let j = 0; j < n; j++) if (closure[i]![k] && closure[k]![j]) closure[i]![j] = true
    const graph = buildPortalGraph(1, [...cells, ...edges])
    for (let i = 0; i < n; i++) {
      const result = planVisibility({ ...view, pose: [3 * i + 1, 1, 0] }, [], graph)
      expect([...result.reachable].sort()).toEqual(
        cells
          .filter((_, j) => closure[i]![j])
          .map((c) => c.id)
          .sort(),
      )
    }
  }
})

test('cross-atrium glazing reaches the opposite gallery, the offset upper storey and the skyline at every mirror distance', () => {
  const graph = buildPortalGraph(1, [
    room('left', 0),
    room('right', 6),
    room('upper', 6, 11.75),
    { kind: 'shaft', bounds: [2, 0, -1, 6, 12, 1] },
    { kind: 'glass', from: 'right', to: EXTERIOR },
  ])
  expect(planVisibility(view, [prop], graph).reachable).toEqual(
    new Set(['left', 'right', 'upper', EXTERIOR]),
  )
  for (const z of [44, 45, 55, 69, 70, 72, 78, 100, 78, 72, 70, 69, 55, 45, 44]) {
    const outside = { ...view, pose: [1, 1, z] as const }
    const previous = planVisibility(outside, [prop], graph)
    const result = planVisibility({ ...outside, previous, frame: 2 }, [prop], graph)
    expect(result.visible.has(prop.handle)).toBe(true)
    expect(result.reachable.has('upper')).toBe(true)
  }
})

test('multiple windows preserve disjoint sightlines, near crossings expand the aperture, and exhaustion opens all cells', () => {
  const lens = new PerspectiveCamera(90, 1, 0.1, 100)
  const eye = {
    ...view,
    pose: [0, 0, 0] as const,
    near: lens.near,
    viewProjection: lens.projectionMatrix.elements,
  }
  const records: StructuralRecord[] = [
    room('a', 3),
    room('b', 6),
    { kind: 'glass', from: EXTERIOR, to: 'a', bounds: [-1, -1, -2, -0.5, 1, -2] },
    { kind: 'glass', from: EXTERIOR, to: 'a', bounds: [0.5, -1, -2, 1, 1, -2] },
    { kind: 'door', from: 'a', to: 'b', bounds: [1, -1, -4, 2, 1, -4] },
  ]
  expect(planVisibility(eye, [], buildPortalGraph(1, records)).reachable.has('b')).toBe(true)
  records.splice(3, 1)
  expect(planVisibility(eye, [], buildPortalGraph(1, records)).reachable.has('b')).toBe(false)
  expect(
    planVisibility({ ...eye, traversalBudget: 0 }, [], buildPortalGraph(1, records)).incomplete,
  ).toBe(true)
  records.push({ kind: 'opening', from: EXTERIOR, to: 'b', bounds: [1, 0, -0.5, 2, 1, 0.1] })
  expect(planVisibility(eye, [], buildPortalGraph(1, records)).reachable.has('b')).toBe(true)
})

test('two proofs to hide, immediate reveal on door, cut, capture, incomplete topology, stale epoch or loss of opaque coverage', () => {
  const a = room('a', 0),
    b = room('b', 6)
  const graph = buildPortalGraph(1, [a, b])
  const first = planVisibility(view, [prop], graph)
  const second = planVisibility({ ...view, previous: first, frame: 2 }, [prop], graph)
  expect(first.visible.has(7)).toBe(true)
  expect(second.rejected.get(7)).toBe('unreachable')
  const next = { ...view, previous: second, frame: 3 }
  for (const v of [
    { ...next, reset: true },
    { ...next, frame: 5 },
    { ...next, epoch: 2 },
    { ...next, viewKey: 'probe' },
    { ...next, bypass: true },
    { ...next, pose: [7, 1, 0] as const },
  ]) {
    expect(planVisibility(v, [prop], graph).visible.has(7)).toBe(true)
  }
  expect(planVisibility({ ...next, pass: 'capture' }, [prop], graph).visible.has(7)).toBe(true)
  expect(
    planVisibility(next, [prop], buildPortalGraph(1, [a, { ...b, complete: false }])).visible.has(
      7,
    ),
  ).toBe(true)
  expect(
    planVisibility(
      next,
      [prop],
      buildPortalGraph(1, [a, b, { kind: 'door', from: 'a', to: 'b' }]),
    ).visible.has(7),
  ).toBe(true)
  const both = { ...prop, bounds: [1, 0, -1, 7, 13, 1] as const }
  expect(planVisibility(next, [both], graph).visible.has(7)).toBe(true)
  const boundary = planVisibility(
    { ...view, pose: [2, 1, 0] },
    [],
    buildPortalGraph(1, [a, room('b', 2)]),
  )
  expect(boundary.reachable.has('a') && boundary.reachable.has('b')).toBe(true)
  const all = buildPortalGraph(1, [a, b, { kind: 'opening', from: 'a', to: 'b' }])
  const obscured = { ...view, occluded: new Set([7]) }
  const hidden = planVisibility(
    { ...obscured, frame: 2, previous: planVisibility(obscured, [prop], all) },
    [prop],
    all,
  )
  expect(hidden.rejected.get(7)).toBe('occluded')
  expect(planVisibility({ ...next, previous: hidden }, [prop], all).visible.has(7)).toBe(true)
})

test('opaque depth uses the farthest covered sample including partial boundary texels in both conventions', () => {
  const query = { frame: 1, viewKey: 'main', nearest: 0.5, bias: 0.01, rect: [0, 0, 1, 1] as const }
  for (const reversed of [false, true]) {
    const near = reversed ? 0.8 : 0.2
    const far = reversed ? 0 : 1
    expect(reduceOcclusionDepth(near, near, near, far, reversed)).toBe(far)
    const samples = [near, near, near, near]
    const depth = { frame: 1, viewKey: 'main', width: 2, height: 2, samples, reversed }
    expect(depthProvesOcclusion(depth, query)).toBe(true)
    expect(depthProvesOcclusion(depth, { ...query, frame: 2 })).toBe(false)
    for (const value of [far, 0.5, Number.NaN]) {
      samples[3] = value
      expect(depthProvesOcclusion(depth, query)).toBe(false)
    }
  }
})
