import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { type RootState, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { PostProcessingResources } from '../../lib/post-processing-resources'
import PostProcessingPasses from './post-processing'

const globals = globalThis as {
  navigator?: unknown
  cancelAnimationFrame?: unknown
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
let savedNavigator: unknown
let savedCancel: unknown
let savedAct: boolean | undefined

beforeEach(() => {
  savedNavigator = globals.navigator
  savedCancel = globals.cancelAnimationFrame
  savedAct = globals.IS_REACT_ACT_ENVIRONMENT
  globals.cancelAnimationFrame ??= () => {}
  globals.IS_REACT_ACT_ENVIRONMENT = true
  // The pipeline is only built where WebGPU is available.
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { gpu: {} },
  })
})

afterEach(() => {
  globals.cancelAnimationFrame = savedCancel
  globals.IS_REACT_ACT_ENVIRONMENT = savedAct
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: savedNavigator })
})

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
