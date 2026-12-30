import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Scene } from 'three'
import type { CanvasTarget, WebGPURenderer } from 'three/webgpu'
import { installBackgroundPipelines } from './background-pipelines'
import { countSkippedDraw, drawsWhole, skippedDraws } from './deferred-programs'
import { LookTransition } from './look-transition'
import { shadowChangeVersions } from './shadow-cache'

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

const wall = { name: 'wall' }
const sky = { name: 'sky', isQuadMesh: true }

/** A renderer whose pipelines are ready once `finish` is called, or as it draws when none is lent. */
function fixture() {
  const data = new Map<object, { pipeline?: unknown; error?: boolean }>()
  const get = (key: object) => data.get(key) ?? data.set(key, {}).get(key)!
  const building: [object, (failed: boolean) => void][] = []
  let blocking = 0
  const screen = { name: 'screen' } as unknown as CanvasTarget
  let target = screen
  const drawn: { object: object; seen: boolean }[] = []
  const size = { width: 640, height: 400 }
  const renderer = {
    backend: {
      isWebGPUBackend: true,
      get,
      createRenderPipeline(draw: { pipeline: object }, builds: Promise<unknown>[] | null) {
        if (!builds) {
          blocking++
          get(draw.pipeline).pipeline = {}
          return
        }
        builds.push(
          new Promise<void>((done) => {
            building.push([
              draw.pipeline,
              (failed) => {
                Object.assign(get(draw.pipeline), failed ? { error: true } : { pipeline: {} })
                done()
              },
            ])
          }),
        )
      },
    },
    _pipelines: {
      isReady: (draw: { pipeline: object }) => get(draw.pipeline).pipeline !== undefined,
    },
    getCanvasTarget: () => target,
    setCanvasTarget: (next: CanvasTarget) => {
      target = next
    },
    getSize: () => size,
    getPixelRatio: () => 1.5,
  }
  installBackgroundPipelines(renderer)
  const draws = new Map<object, { object: object; pipeline: object }>()
  const transition = new LookTransition()
  const scene = new Scene()
  let failure: Error | null = null
  return {
    transition,
    size,
    fail: (error: Error) => {
      failure = error
    },
    target: () => target,
    screen,
    blocking: () => blocking,
    /** One frame that draws `objects`: which made it, and whether anyone saw it. */
    frame(...objects: object[]) {
      drawn.length = 0
      let seen = false
      let hidden: CanvasTarget | null = null
      transition.draw(renderer as unknown as WebGPURenderer, scene, () => {
        seen = target === screen
        if (!seen) hidden = target
        if (failure) throw failure
        for (const object of objects) {
          let draw = draws.get(object)
          if (!draw) {
            draw = { object, pipeline: {} }
            draws.set(object, draw)
            renderer.backend.createRenderPipeline(draw, null)
          }
          if (renderer._pipelines.isReady(draw)) drawn.push({ object, seen })
        }
      })
      return {
        drawn: drawn.map(({ object }) => object),
        seen,
        hidden: hidden as CanvasTarget | null,
      }
    },
    async finish(failed = false) {
      for (const [, done] of building.splice(0)) done(failed)
      for (let turn = 0; turn < 8; turn++) await Promise.resolve()
    },
  }
}

test('a new tier compiles beside the picture of the old one, and is shown once it is whole', async () => {
  const { transition, frame, finish, blocking, target, screen } = fixture()
  expect(frame().seen).toBe(true)
  transition.begin()
  expect(frame(wall, sky)).toMatchObject({ drawn: [], seen: false })
  // Nothing waits: the frame has left its programs to the side, and the canvas is back.
  expect(blocking()).toBe(0)
  expect(target()).toBe(screen)
  expect(frame(wall, sky)).toMatchObject({ drawn: [], seen: false })
  await finish()
  const shadows = shadowChangeVersions().any
  expect(frame(wall, sky)).toMatchObject({ drawn: [wall, sky], seen: false })
  expect(transition.running).toBe(false)
  // The maps were drawn while casters had no program.
  expect(shadowChangeVersions().any).toBeGreaterThan(shadows)
  expect(frame(wall, sky)).toMatchObject({ drawn: [wall, sky], seen: true })
  expect(blocking()).toBe(0)
})

test('a camera that moves sees the new tier fill in, but never without its full-screen passes', async () => {
  const { transition, frame, finish } = fixture()
  transition.begin()
  transition.move()
  frame(sky)
  expect(frame(sky)).toMatchObject({ seen: false })
  await finish()
  // The sky has been drawn whole; a wall that is still on its way does not hide the picture.
  expect(frame(sky, wall)).toMatchObject({ drawn: [sky], seen: false })
  expect(frame(sky, wall)).toMatchObject({ drawn: [sky], seen: true })
  expect(transition.running).toBe(true)
  await finish()
  frame(sky, wall)
  expect(transition.running).toBe(false)
})

test('a frame that leaves a surface out says so to the images that are kept', async () => {
  const { transition, frame, finish } = fixture()
  transition.begin()
  const before = skippedDraws()
  frame(wall, sky)
  expect(skippedDraws() - before).toBe(2)
  await finish()
  expect(drawsWhole(() => frame(wall, sky))).toBe(true)
  expect(drawsWhole(countSkippedDraw)).toBe(false)
})

test('a program that cannot be built ends the wait', async () => {
  const { transition, frame, finish } = fixture()
  transition.begin()
  frame(wall)
  await finish(true)
  expect(transition.running).toBe(false)
  expect(frame(sky)).toMatchObject({ drawn: [sky], seen: true })
})

test('a tier chosen meanwhile starts over, whatever becomes of the first', async () => {
  const { transition, frame, finish } = fixture()
  transition.begin()
  frame(wall)
  transition.begin()
  await finish(true)
  expect(transition.running).toBe(true)
})

test('the unseen canvas has the size of the one on screen, and goes with the change', async () => {
  const { transition, frame, finish, size } = fixture()
  transition.begin()
  const { hidden } = frame(wall)
  const area = () => [
    hidden!.getSize({ copy: (v: unknown) => v, set: (x: number, y: number) => [x, y] } as never),
    hidden!.getPixelRatio(),
  ]
  expect(area()).toEqual([[640, 400], 1.5] as never)
  size.width = 800
  expect(frame(wall).hidden).toBe(hidden)
  expect(area()).toEqual([[800, 400], 1.5] as never)
  let disposed = 0
  hidden!.addEventListener('dispose', () => disposed++)
  await finish()
  frame(wall)
  expect(disposed).toBe(1)
})

test('a frame that throws gives the canvas back', () => {
  const { transition, frame, fail, target, screen } = fixture()
  transition.begin()
  fail(new Error('lost'))
  expect(() => frame(wall)).toThrow('lost')
  expect(target()).toBe(screen)
})

test('a canvas that fails to resize gives the one on screen back, and is replaced', () => {
  const { transition, frame, size, target, screen } = fixture()
  transition.begin()
  const { hidden } = frame(wall)
  let disposed = 0
  hidden!.addEventListener('dispose', () => disposed++)
  hidden!.addEventListener('resize', () => {
    throw new Error('no room')
  })
  size.width = 800
  expect(() => frame(wall)).toThrow('no room')
  expect(target()).toBe(screen)
  expect(disposed).toBe(1)
  // It had taken its size already, so nothing would have resized what listens to it.
  const next = frame(wall)
  expect(next.seen).toBe(false)
  expect(next.hidden).not.toBe(hidden)
  expect(target()).toBe(screen)
})
