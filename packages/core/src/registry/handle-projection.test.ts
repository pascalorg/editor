import { expect, test } from 'bun:test'
import { frame } from '../procedural-items/spatial'
import { projectHandleToPlan } from './handle-projection'
import type { ExtentHandle, HandleDescriptor } from './handles'
import type { SceneApi } from './types'

const scene = {} as SceneApi
const extent: ExtentHandle<null> = {
  kind: 'extent',
  axis: 'x',
  currentValue: () => 2,
  apply: () => ({}),
  placement: { position: () => [1, 2, 3] },
}
test('plan projection maps placement and direction through the supplied document frame', () => {
  const projected = projectHandleToPlan(
    extent,
    null,
    scene,
    frame([10, 0, 20], [0, Math.PI / 2, 0]),
  )
  expect(projected.position[0]).toBeCloseTo(13)
  expect(projected.position[1]).toBeCloseTo(19)
  expect(projected.axis?.[0]).toBeCloseTo(0)
  expect(projected.axis?.[1]).toBeCloseTo(-1)
  expect(projected.enabled).toBe(true)
})
test('vertical, face-normal, omitted and invisible handles disable themselves in plan', () => {
  for (const patch of [
    { axis: 'y' as const },
    { planProjection: 'omit' as const },
    { visible: () => false },
  ])
    expect(projectHandleToPlan({ ...extent, ...patch }, null, scene).enabled).toBe(false)
})
test('point, angle and action share placements without inventing a linear axis', () => {
  for (const descriptor of [
    { kind: 'point', apply: () => ({}) },
    { kind: 'angle', axis: 'angular', apply: () => ({}) },
    { kind: 'action', onActivate: () => {} },
  ]) {
    const projected = projectHandleToPlan(
      { ...descriptor, placement: extent.placement } as HandleDescriptor<null>,
      null,
      scene,
    )
    expect(projected).toEqual({ position: [1, 3], axis: null, enabled: true })
  }
})

test('a face-normal blade on a horizontal axis still projects; wall-face actions do not', () => {
  expect(projectHandleToPlan({ ...extent, faceNormal: true }, null, scene).enabled).toBe(true)
  const wallAction = {
    kind: 'action',
    plane: 'node-normal',
    placement: extent.placement,
  } as HandleDescriptor<null>
  expect(projectHandleToPlan(wallAction, null, scene).enabled).toBe(false)
})
