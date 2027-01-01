import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { type RootState, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { PostProcessingResources } from '../../lib/post-processing-resources'
import { createTestEngine } from './__tests__/test-engine'
import PostProcessingPasses from './post-processing'
import { ViewerEngineContext } from './viewer-island'

const globals = globalThis as Record<string, unknown>
const names = ['navigator', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
let saved: unknown[] = []
const define = (values: unknown[]) => {
  for (const [i, name] of names.entries())
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: values[i],
    })
}

// Both engines run with navigator.gpu exposed, including the fallback case.
beforeEach(() => {
  saved = names.map((name) => globals[name])
  define([{ gpu: {} }, globals.cancelAnimationFrame ?? (() => {}), true])
})
afterEach(() => define(saved))

type SetSize = RootState['setSize']

test('a canvas resize keeps the post-processing pipeline; only a canvas without area drops it', async () => {
  let setSize: SetSize | null = null
  function SizeHandle() {
    setSize = useThree((state) => state.setSize)
    return null
  }
  const { engine } = await createTestEngine({
    externalLoop: true,
    backend: 'webgpu',
    gpu: { requestAdapter: async () => ({ requestDevice: async () => ({}) }) },
  })
  const builds = spyOn(console, 'log').mockImplementation(() => {})
  const disposals = spyOn(PostProcessingResources.prototype, 'dispose')
  const renderer = await create(
    <ViewerEngineContext.Provider value={engine}>
      <SizeHandle />
      <PostProcessingPasses />
    </ViewerEngineContext.Provider>,
  )
  try {
    const buildCount = () =>
      builds.mock.calls.filter((call) => call[0] === '[viewer/post-processing] Building pipeline')
        .length
    expect(buildCount()).toBe(1)
    const resize = (width: number, height: number) =>
      act(async () => (setSize as unknown as SetSize)(width, height))

    // A window or pane drag: many sizes in a row.
    for (let step = 1; step <= 12; step++) await resize(800 + step * 25, 600 - step * 10)
    expect(buildCount()).toBe(1)
    expect(disposals).not.toHaveBeenCalled()

    // A collapsed pane has nothing to draw into: the pipeline goes, and comes back with the area.
    await resize(0, 600)
    expect(disposals).toHaveBeenCalledTimes(1)
    await resize(640, 480)
    expect(buildCount()).toBe(2)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    builds.mockRestore()
    disposals.mockRestore()
  }
})

test('the WebGL2 fallback draws directly even when navigator.gpu is present', async () => {
  const { engine } = await createTestEngine({
    externalLoop: true,
    backend: 'auto',
    gpu: { requestAdapter: async () => null },
  })
  expect(engine.backend).toBe('webgl')
  let gl!: RootState['gl']
  function Handle() {
    gl = useThree((state) => state.gl)
    return null
  }
  const builds = spyOn(console, 'log').mockImplementation(() => {})
  const renderer = await create(
    <ViewerEngineContext.Provider value={engine}>
      <Handle />
      <PostProcessingPasses />
    </ViewerEngineContext.Provider>,
  )
  const draw = spyOn(gl, 'render').mockImplementation(() => {})
  try {
    engine.step()
    expect(draw).toHaveBeenCalledTimes(1)
    expect(
      builds.mock.calls.some((call) => call[0] === '[viewer/post-processing] Building pipeline'),
    ).toBe(false)
  } finally {
    draw.mockRestore()
    builds.mockRestore()
    await renderer.unmount()
    await engine.dispose()
  }
})
