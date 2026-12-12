import { afterEach, expect, spyOn, test } from 'bun:test'
import { DirectionalLight, Scene } from 'three'
import {
  disposeBackgroundPipelines,
  installBackgroundPipelines,
  warmRenderPipelines,
} from './background-pipelines'
import { subscribeViewerFrameRequests } from './frame-demand'

/**
 * A renderer that keeps Three's contract for pipelines: one is built the first time an object is
 * drawn, at once when no list is passed (the blocking build), later through the list when one is
 * (`createRenderPipelineAsync`), and a draw hands the built pipeline to the pass.
 */
function fakeRenderer({ webgpu = true } = {}) {
  const data = new Map<object, { pipeline?: unknown }>()
  const finish: (() => void)[] = []
  const drawn: string[] = []
  const blocking: string[] = []
  const released: string[] = []
  const backend = {
    isWebGPUBackend: webgpu,
    get(key: object) {
      const known = data.get(key)
      if (known) return known
      const entry = {}
      data.set(key, entry)
      return entry
    },
    createRenderPipeline(
      renderObject: { name: string; pipeline: object },
      promises: Promise<void>[] | null,
    ) {
      const entry = this.get(renderObject.pipeline)
      if (!promises) {
        blocking.push(renderObject.name)
        entry.pipeline = `gpu:${renderObject.name}`
        return
      }
      promises.push(
        new Promise<void>((resolve) =>
          finish.push(() => {
            entry.pipeline = `gpu:${renderObject.name}`
            resolve()
          }),
        ),
      )
    },
    draw(renderObject: { name: string; pipeline: object }) {
      const pipeline = this.get(renderObject.pipeline).pipeline
      if (pipeline === undefined) throw new TypeError('setPipeline(undefined)')
      drawn.push(renderObject.name)
    },
  }
  const pipelines = {
    _releasePipeline(pipeline: { name: string }) {
      released.push(pipeline.name)
    },
    _releaseProgram(program: { name: string }) {
      released.push(program.name)
    },
  }
  const renderer = { backend, _pipelines: pipelines }
  const objects = new Map<string, { name: string; pipeline: object }>()
  /** One frame: each object asks for its pipeline the first time, then is drawn. */
  const frame = (...names: string[]) => {
    for (const name of names) {
      let object = objects.get(name)
      if (!object) {
        object = { name, pipeline: {} }
        objects.set(name, object)
        backend.createRenderPipeline(object, null)
      }
      backend.draw(object)
    }
  }
  return {
    renderer,
    pipelines,
    frame,
    drawn,
    blocking,
    released,
    finishBuilds: () => {
      for (const done of finish.splice(0)) done()
    },
  }
}

afterEach(() => {
  spyOn(globalThis, 'setTimeout').mockRestore()
})

test('a warm frame builds its pipelines in the background and leaves unready objects out', async () => {
  const { renderer, frame, drawn, blocking, finishBuilds } = fakeRenderer()
  installBackgroundPipelines(renderer)
  const scene = new Scene()
  frame('wall')
  expect(blocking).toEqual(['wall'])

  const requests: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
  drawn.length = 0
  const building = warmRenderPipelines(renderer, scene, () => frame('wall', 'roof', 'door'))
  // Nothing new blocked, and what was ready is still drawn.
  expect(blocking).toEqual(['wall'])
  expect(drawn).toEqual(['wall'])
  expect(building).not.toBeNull()

  let built = false
  void building!.then(() => {
    built = true
  })
  await Promise.resolve()
  expect(built).toBe(false)
  finishBuilds()
  await building
  // The viewport may have left the same objects out: it is asked for a frame.
  expect(requests).toEqual(['pipelines-built'])
  stop()

  drawn.length = 0
  expect(warmRenderPipelines(renderer, scene, () => frame('wall', 'roof', 'door'))).toBeNull()
  expect(drawn).toEqual(['wall', 'roof', 'door'])
  expect(blocking).toEqual(['wall'])
})

test('outside a warm frame a pipeline is built as it was, and one still building is not drawn', () => {
  const { renderer, frame, drawn, blocking } = fakeRenderer()
  installBackgroundPipelines(renderer)
  warmRenderPipelines(renderer, new Scene(), () => frame('roof'))
  drawn.length = 0
  // The viewport's next frame: `roof` is still building, `wall` is new to it.
  frame('roof', 'wall')
  expect(drawn).toEqual(['wall'])
  expect(blocking).toEqual(['wall'])
})

test('an incomplete warm frame leaves the cached shadow maps their redraw', () => {
  const { renderer, frame } = fakeRenderer()
  installBackgroundPipelines(renderer)
  const scene = new Scene()
  const owed = new DirectionalLight()
  owed.shadow.autoUpdate = false
  owed.shadow.needsUpdate = true
  const current = new DirectionalLight()
  current.shadow.autoUpdate = false
  scene.add(owed, current)
  // Three draws an owed map in the frame and clears the flag.
  const drawShadows = () => {
    owed.shadow.needsUpdate = false
  }

  warmRenderPipelines(renderer, scene, () => {
    drawShadows()
    frame('caster')
  })
  expect(owed.shadow.needsUpdate).toBe(true)
  expect(current.shadow.needsUpdate).toBe(false)
})

test('a released pipeline is kept until nothing has asked for it again', () => {
  const timers: (() => void)[] = []
  spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    timers.push(callback)
    return timers.length
  }) as never)
  const { renderer, pipelines, released } = fakeRenderer()
  installBackgroundPipelines(renderer)
  const reused = { name: 'reused', usedTimes: 0 }
  const dropped = { name: 'dropped', usedTimes: 0 }
  const program = { name: 'program', usedTimes: 0 }

  pipelines._releasePipeline(reused)
  pipelines._releasePipeline(dropped)
  pipelines._releaseProgram(program)
  expect(released).toEqual([])

  // The viewport asks for one of them again before the hold runs out.
  reused.usedTimes = 1
  for (const run of timers.splice(0)) run()
  expect(released).toEqual(['dropped', 'program'])
})

test('a disposed renderer releases nothing later', () => {
  const cleared: unknown[] = []
  spyOn(globalThis, 'setTimeout').mockImplementation((() => 7) as never)
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((id: unknown) => {
    cleared.push(id)
  }) as never)
  const { renderer, pipelines } = fakeRenderer()
  installBackgroundPipelines(renderer)
  pipelines._releasePipeline({ name: 'held', usedTimes: 0 })
  disposeBackgroundPipelines(renderer)
  clear.mockRestore()
  expect(cleared).toEqual([7])
})

test('a renderer on another backend draws its frame as ever', () => {
  const { renderer, frame, drawn, blocking } = fakeRenderer({ webgpu: false })
  installBackgroundPipelines(renderer)
  expect(warmRenderPipelines(renderer, new Scene(), () => frame('wall'))).toBeNull()
  expect(drawn).toEqual(['wall'])
  expect(blocking).toEqual(['wall'])
})
