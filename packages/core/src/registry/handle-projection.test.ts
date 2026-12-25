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
    { kind: 'action', shape: 'corner-picker', onActivate: () => {} },
    { kind: 'action', shape: 'move-cross', onActivate: () => {} },
  ]) {
    const projected = projectHandleToPlan(
      { ...descriptor, placement: extent.placement } as HandleDescriptor<null>,
      null,
      scene,
    )
    expect(projected).toEqual({ position: [1, 3], axis: null, enabled: true })
  }
})

test("an action's arrow points where it does in 3D; upright it is a plain point", () => {
  const arrow = (rotationY: number, rotation?: [number, number, number]) =>
    projectHandleToPlan(
      {
        kind: 'action',
        placement: {
          position: () => [1, 2, 3],
          rotationY: () => rotationY,
          ...(rotation && { rotation: () => rotation }),
        },
      } as HandleDescriptor<null>,
      null,
      scene,
    )
  const { axis, enabled } = arrow(-Math.PI / 2)
  expect(axis![0]).toBeCloseTo(0)
  expect(axis![1]).toBeCloseTo(1)
  expect(enabled).toBe(true)
  expect(arrow(0, [0, 0, Math.PI / 2])).toMatchObject({ axis: null, enabled: true })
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
