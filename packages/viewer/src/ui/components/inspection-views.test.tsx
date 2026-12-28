import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNodeId, sceneRegistry } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { Object3D } from 'three'
import { ViewerEngineContext } from '../../components/viewer/viewer-island'
import type { ViewerEngine } from '../../engine'
import { ExplodeAssemblies } from './inspection-views'

const names = ['cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
beforeEach(() => {
  for (const key of names) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  globalThis.cancelAnimationFrame ??= () => {}
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})
afterEach(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

test('ordinary objects and compiled parts move together and release their lifts on reversal and exit', async () => {
  const id = 'item_motion_fixture' as AnyNodeId
  const compiled = 'item_motion_compiled' as AnyNodeId
  const local = new Object3D()
  local.position.y = 2
  sceneRegistry.nodes.set(id, local)
  const offsets = new Map([
    [id, 6],
    [compiled, 12],
  ])
  const frames: (ReadonlyMap<string, number> | undefined)[] = []
  const engine = {
    compiler: { setPresentationLifts: (m?: ReadonlyMap<string, number>) => frames.push(m) },
  } as unknown as ViewerEngine
  let settled = 0
  const render = (expanded: boolean) => (
    <ViewerEngineContext.Provider value={engine}>
      <ExplodeAssemblies
        offsets={offsets}
        expanded={expanded}
        onStacked={() => {
          settled++
        }}
      />
    </ViewerEngineContext.Provider>
  )
  const renderer = await create(render(true))
  try {
    await renderer.advanceFrames(12, 1 / 60)
    const first = local.position.y
    expect(first).toBeGreaterThan(2)
    expect(first).toBeLessThan(8)
    expect(frames.at(-1)?.get(compiled)).toBeCloseTo((first - 2) * 2)
    await renderer.update(render(false))
    await renderer.advanceFrames(6, 1 / 60)
    expect(local.position.y).toBeLessThan(first)
    await renderer.update(render(true))
    await renderer.advanceFrames(6, 1 / 60)
    expect(local.position.y).toBeCloseTo(first)
    await renderer.advanceFrames(60, 1 / 60)
    expect(local.position.y).toBe(8)
    expect(frames.at(-1)?.get(compiled)).toBe(12)
    const count = frames.length
    await renderer.advanceFrames(3, 1 / 60)
    expect(frames).toHaveLength(count)
    // A document edit during inspection replaces the base pose.
    local.position.y = 5
    await renderer.advanceFrames(1, 1 / 60)
    expect(local.position.y).toBe(11)
    await renderer.update(render(false))
    await renderer.advanceFrames(65, 1 / 60)
    expect(local.position.y).toBe(5)
    expect(frames.at(-1)).toBeUndefined()
    expect(settled).toBe(1)
    await renderer.update(render(true))
    await renderer.advanceFrames(10, 1 / 60)
    expect(local.position.y).toBeGreaterThan(5)
  } finally {
    await renderer.unmount()
    sceneRegistry.nodes.delete(id)
  }
  expect(local.position.y).toBe(5)
  expect(frames.at(-1)).toBeUndefined()
})
