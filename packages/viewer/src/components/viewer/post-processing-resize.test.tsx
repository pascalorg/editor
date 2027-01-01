import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { type RootState, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { type PerspectiveCamera, WebGPUCoordinateSystem } from 'three'
import { RenderPipeline } from 'three/webgpu'
import type { ViewerEngine } from '../../engine'
import { historyState } from '../../lib/daylight/frame-history'
import { OVERLAY_LAYER } from '../../lib/layers'
import { PostProcessingResources } from '../../lib/post-processing-resources'
import { createTestEngine } from './__tests__/test-engine'
import PostProcessingPasses, { getViewerSceneSnapshot } from './post-processing'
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

// The pipeline is only built where WebGPU is available.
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
  const builds = spyOn(console, 'log').mockImplementation(() => {})
  const disposals = spyOn(PostProcessingResources.prototype, 'dispose')
  const renderer = await create(
    <>
      <SizeHandle />
      <PostProcessingPasses />
    </>,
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
    builds.mockRestore()
    disposals.mockRestore()
  }
})

test('first WebGPU draw establishes the stable lens for 120 frames, then a zoom invalidates', async () => {
  const phases = new Map<string, (dt: number) => void>()
  const engine = {
    onFrame(phase: string, callback: (dt: number) => void) {
      phases.set(phase, callback)
      return () => phases.delete(phase)
    },
    setRenderPass(callback: () => void) {
      phases.set('draw', callback)
    },
  } as unknown as ViewerEngine
  let camera: PerspectiveCamera
  function Capture() {
    camera = useThree((state) => state.camera) as PerspectiveCamera
    return null
  }
  const render = spyOn(RenderPipeline.prototype, 'render').mockImplementation(() => {
    camera.coordinateSystem = WebGPUCoordinateSystem
    camera.updateProjectionMatrix()
    camera.setViewOffset(1280, 800, 0.25, 0.125, 1280, 800)
    camera.clearViewOffset()
  })
  const renderer = await create(
    <ViewerEngineContext.Provider value={engine}>
      <Capture />
      <PostProcessingPasses />
    </ViewerEngineContext.Provider>,
    { width: 1280, height: 800 },
  )
  const frame = () => {
    for (const phase of ['render', 'draw', 'post']) phases.get(phase)!(1 / 60)
  }
  try {
    frame()
    const before = historyState(camera!)?.depthRevision ?? 0
    for (let i = 0; i < 120; i++) frame()
    expect(render).toHaveBeenCalledTimes(121)
    expect(historyState(camera!)?.depthRevision ?? 0).toBe(before)
    camera!.zoom = 1.2
    camera!.updateProjectionMatrix()
    frame()
    expect(historyState(camera!)).toMatchObject({
      depthRevision: before + 1,
      depthReason: 'projection',
    })
  } finally {
    await renderer.unmount()
    render.mockRestore()
  }
})

test('a WebGL2 backend under navigator.gpu draws the scene and overlays directly', async () => {
  const phases = new Map<string, (dt: number) => void>()
  const engine = {
    onFrame(phase: string, callback: (dt: number) => void) {
      phases.set(phase, callback)
      return () => phases.delete(phase)
    },
    setRenderPass(callback: () => void) {
      phases.set('draw', callback)
    },
  } as unknown as ViewerEngine
  let draws = 0
  let clears = 0
  function WebGLFallback() {
    const gl = useThree((state) => state.gl)
    Object.assign(gl, {
      backend: { isWebGLBackend: true },
      render: () => draws++,
      clearDepth: () => clears++,
    })
    return null
  }
  const render = spyOn(RenderPipeline.prototype, 'render').mockImplementation(() => {})
  const view = await create(
    <ViewerEngineContext.Provider value={engine}>
      <WebGLFallback />
      <mesh layers={OVERLAY_LAYER} />
      <PostProcessingPasses />
    </ViewerEngineContext.Provider>,
  )
  try {
    expect('gpu' in navigator).toBe(true)
    expect(getViewerSceneSnapshot()).toBeNull()
    for (let i = 0; i < 3; i++) {
      for (const phase of ['render', 'draw', 'post']) phases.get(phase)!(1 / 60)
    }
    expect(render).not.toHaveBeenCalled()
    expect(draws).toBe(6)
    expect(clears).toBe(3)
  } finally {
    await view.unmount()
    render.mockRestore()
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
