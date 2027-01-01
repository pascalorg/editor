import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { CanvasTarget, WebGPURenderer } from 'three/webgpu'
import { deferredFixture, surfaces } from './__tests__/deferred-frame-fixture'
import { installBackgroundPipelines } from './background-pipelines'
import { subscribeViewerFrameRequests } from './frame-demand'
import { InitialPresentation } from './initial-presentation'
import { LookTransition } from './look-transition'

const own = globalThis.OffscreenCanvas
beforeAll(() => {
  globalThis.OffscreenCanvas = class {
    constructor(
      public width: number,
      public height: number,
    ) {}
  } as unknown as typeof OffscreenCanvas
})
afterAll(() => {
  globalThis.OffscreenCanvas = own
})

/**
 * A viewer that draws on demand, with its camera at rest: a frame is drawn only when one was asked
 * for. Three's own draws, node builds and pipelines; `NAMES` in the picture is a whole one.
 */
const NAMES = ['road', 'gate', 'wall', 'roof', 'path', 'pane']
function viewer() {
  const { renderer, context, builds, compiling, frame, scene } = deferredFixture()
  const shown = { name: 'screen' } as unknown as CanvasTarget
  let target = shown
  let contexts: number = context.id
  Object.assign(renderer, {
    getCanvasTarget: () => target,
    setCanvasTarget: (next: CanvasTarget) => (target = next),
    getSize: () => ({ width: 640, height: 400 }),
    getPixelRatio: () => 1,
  })
  // A tier draws to other formats, so its pipelines are others too.
  renderer.backend.getRenderCacheKey = () => `formats ${contexts}`
  installBackgroundPipelines(renderer)
  const meshes = surfaces(...NAMES)
  const transition = new LookTransition()
  const presentation = new InitialPresentation()
  const pictures: { drawn: string[]; hidden: CanvasTarget | null }[] = []
  let asked = true
  const stop = subscribeViewerFrameRequests(() => (asked = true))
  const draw = () => {
    asked = false
    // As the engine and its post-processing do.
    const lacked = !presentation.complete
    presentation.draw(() => {
      if (transition.running) presentation.startOver()
      transition.draw(renderer as unknown as WebGPURenderer, scene, () => {
        const drawn = frame(...meshes)
        pictures.push({ drawn, hidden: target === shown ? null : target })
      })
    }, false)
    if (lacked || !presentation.complete) asked = true
  }
  return {
    transition,
    builds,
    pictures,
    stop: () => {
      stop()
      presentation.dispose()
    },
    /** Every surface needs a program of the new tier. */
    choose(tier: string) {
      // As its render targets do: three finds draws and builds by the context of the pass.
      renderer._currentRenderContext = {
        ...context,
        id: ++contexts,
        stateKey: `${tier}${contexts}`,
      }
      transition.begin()
      asked = true
    },
    /** Runs until nothing asks for a frame. The device finishes one pipeline after another. */
    async rest() {
      let frames = 0
      for (; asked && frames < 100; frames++) {
        draw()
        compiling.shift()?.()
        for (let turn = 0; turn < 6; turn++) await Promise.resolve()
      }
      return frames
    },
  }
}

for (const [from, to] of [
  ['ultra', 'high'],
  ['high', 'ultra'],
]) {
  test(`${from} to ${to} under a camera at rest ends by itself, on a whole picture`, async () => {
    const { transition, choose, rest, pictures, builds, stop } = viewer()
    choose(from!)
    await rest()
    pictures.length = 0
    const before = builds.length

    choose(to!)
    expect(await rest()).toBeLessThan(20)
    expect(transition.running).toBe(false)
    expect(builds.length - before).toBe(NAMES.length)
    // The old picture stays until the new one is whole, and the last one is of the new tier.
    const seen = pictures.filter(({ hidden }) => !hidden)
    expect(seen.length).toBeGreaterThan(0)
    for (const { drawn } of seen) expect(drawn).toEqual(NAMES)
    expect(pictures.at(-1)!.hidden).toBeNull()

    // Each surface is encoded once for nobody: in the picture that proves the tier whole.
    const unseen = pictures.filter(({ hidden }) => hidden)
    expect(unseen.length).toBeGreaterThan(2)
    expect(unseen.flatMap(({ drawn }) => drawn)).toEqual(NAMES)
    stop()
  })
}

test('the unseen canvas is let go of with the change', async () => {
  const { choose, rest, pictures, stop } = viewer()
  choose('ultra')
  let disposed = 0
  const run = rest()
  pictures[0]!.hidden!.addEventListener('dispose', () => disposed++)
  await run
  expect(new Set(pictures.map(({ hidden }) => hidden)).size).toBe(2)
  expect(disposed).toBe(1)
  stop()
})
