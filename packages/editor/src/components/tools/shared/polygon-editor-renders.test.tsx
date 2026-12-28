import { afterAll, beforeAll, expect, test } from 'bun:test'
import { emitter } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { act, Profiler } from 'react'

import { PolygonEditor } from './polygon-editor'

const before = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
beforeAll(() => Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true))
afterAll(() => Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', before))

// The site's boundary keeps one mounted whenever the select tool is out.
test('the pointer passing over the ground renders no handle again', async () => {
  let renders = 0
  const renderer = await create(
    <Profiler id="outline" onRender={() => renders++}>
      <PolygonEditor
        onPolygonChange={() => {}}
        polygon={[
          [0, 0],
          [10, 0],
          [10, 10],
        ]}
      />
    </Profiler>,
  )
  try {
    const mounted = renders
    expect(mounted).toBeGreaterThan(0)
    for (let step = 1; step <= 20; step++)
      await act(async () => {
        emitter.emit('grid:move', {
          position: [step, 0, step],
          localPosition: [step, 0, step],
          nativeEvent: { pointerId: 1 },
        } as never)
      })
    expect(renders - mounted).toBe(0)
  } finally {
    await act(async () => renderer.unmount())
  }
})
