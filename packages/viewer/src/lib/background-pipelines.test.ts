import { afterEach, expect, spyOn, test } from 'bun:test'
import { DirectionalLight, Scene } from 'three'
import {
  buildPipelinesAhead,
  disposeBackgroundPipelines,
  drawWithPipelines,
  installBackgroundPipelines,
  warmRenderPipelines,
} from './background-pipelines'
import { subscribeViewerFrameRequests } from './frame-demand'

type FakeObject = { name: string; object: { name: string }; pipeline: object }

/**
 * A renderer that keeps Three 0.187's contract for pipelines. One is built the first time an
 * object is drawn: at once when no list is passed (the blocking build), later through the list
 * when one is (`createRenderPipelineAsync`). A failed background build resolves like a finished
 * one and only marks the pipeline. Before every draw the renderer asks `_pipelines.isReady` and
 * leaves the object out on a no (`Renderer._renderObjectDirect`), so `backend.draw` never sees a
 * pipeline that is not built.
 */
function fakeRenderer({ webgpu = true, readiness = true } = {}) {
  const data = new Map<object, { pipeline?: unknown; error?: boolean }>()
  const finish = new Map<string, (failed: boolean) => void>()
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
    createRenderPipeline(renderObject: FakeObject, promises: Promise<void>[] | null) {
      const entry = this.get(renderObject.pipeline)
      if (!promises) {
        blocking.push(renderObject.name)
        entry.pipeline = `gpu:${renderObject.name}`
        return
      }
      promises.push(
        new Promise<void>((resolve) =>
          finish.set(renderObject.name, (failed) => {
            if (failed) entry.error = true
            else entry.pipeline = `gpu:${renderObject.name}`
            resolve()
          }),
        ),
      )
    },
    draw(renderObject: FakeObject) {
      const pipeline = this.get(renderObject.pipeline).pipeline
      if (pipeline === undefined) throw new TypeError('setPipeline(undefined)')
      drawn.push(renderObject.name)
    },
  }
  const pipelines: {
    isReady?: (renderObject: FakeObject) => boolean
    _releasePipeline: (pipeline: { name: string }) => void
    _releaseProgram: (program: { name: string }) => void
  } = {
    _releasePipeline(pipeline) {
      released.push(pipeline.name)
    },
    _releaseProgram(program) {
      released.push(program.name)
    },
  }
  if (readiness)
    pipelines.isReady = (renderObject) => {
      const built = backend.get(renderObject.pipeline).pipeline
      return built !== undefined && built !== null
    }
  const renderer = { backend, _pipelines: pipelines }
  const objects = new Map<string, FakeObject>()
  const asked = new Set<string>()
  const object = (name: string) => {
    let known = objects.get(name)
    if (!known) {
      known = { name, object: { name }, pipeline: { name } }
      objects.set(name, known)
    }
    return known
  }
  /** One frame: each object asks for its pipeline the first time, then is drawn if it is ready. */
  const frame = (...names: string[]) => {
    for (const name of names) {
      const first = !asked.has(name)
      asked.add(name)
      const renderObject = object(name)
      if (first) backend.createRenderPipeline(renderObject, null)
      const ready = pipelines.isReady ? pipelines.isReady(renderObject) : true
      if (ready) backend.draw(renderObject)
    }
  }
  const settle = (failed: boolean, names: string[]) => {
    for (const name of names.length ? names : [...finish.keys()]) {
      finish.get(name)?.(failed)
      finish.delete(name)
    }
  }
  return {
    renderer,
    pipelines,
    frame,
    drawn,
    blocking,
    released,
    drawOf: (name: string) => object(name).object,
    pipelineOf: (name: string) => object(name).pipeline as { name: string; usedTimes: number },
    finishBuilds: (...names: string[]) => settle(false, names),
    failBuilds: (...names: string[]) => settle(true, names),
  }
}

/** Whether `promise` has settled by now. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false
  const mark = () => {
    done = true
  }
  promise.then(mark, mark)
  for (let turn = 0; turn < 5; turn++) await Promise.resolve()
  return done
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

  expect(await settled(building!)).toBe(false)
  finishBuilds('roof')
  // One of the two it lacked is not enough.
  expect(await settled(building!)).toBe(false)
  finishBuilds('door')
  await building
  // The viewport may have left the same objects out: it is asked for a frame.
  expect(requests).toEqual(['pipelines-built'])
  stop()

  drawn.length = 0
  expect(warmRenderPipelines(renderer, scene, () => frame('wall', 'roof', 'door'))).toBeNull()
  expect(drawn).toEqual(['wall', 'roof', 'door'])
  expect(blocking).toEqual(['wall'])
})

test('a private draw builds its pipelines in the background without waking the viewport', async () => {
  const { renderer, frame, drawn, blocking, finishBuilds } = fakeRenderer()
  installBackgroundPipelines(renderer)
  const requests: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
  const building = drawWithPipelines(renderer, () => frame('wall', 'roof'))
  expect(blocking).toEqual([])
  expect(drawn).toEqual([])
  finishBuilds()
  await building
  expect(requests).toEqual([])
  stop()
  expect(drawWithPipelines(renderer, () => frame('wall', 'roof'))).toBeNull()
  expect(drawn).toEqual(['wall', 'roof'])
})

test('objects submitted ahead get their pipelines in the background and are never drawn', async () => {
  const { renderer, frame, drawn, blocking, drawOf, finishBuilds } = fakeRenderer()
  installBackgroundPipelines(renderer)
  const submitted: string[] = []
  const render = () => {
    frame('wall')
    for (const name of submitted) frame(name)
    return 'drawn'
  }
  const submit = () => {
    submitted.push('baked')
    return () => submitted.splice(0)
  }
  const ahead = new Set([drawOf('baked')])
  expect(buildPipelinesAhead(renderer, ahead, render, submit)).toBe('drawn')
  // The frame itself is built and drawn as ever.
  expect(blocking).toEqual(['wall'])
  expect(drawn).toEqual(['wall'])
  expect(submitted).toEqual([])

  finishBuilds('baked')
  await Promise.resolve()
  // Ready by now, it would be drawn over the scene it stands for.
  buildPipelinesAhead(renderer, ahead, render, submit)
  expect(drawn).toEqual(['wall', 'wall'])
  frame('baked')
  expect(drawn).toEqual(['wall', 'wall', 'baked'])
  expect(blocking).toEqual(['wall'])
})

test('nothing is submitted ahead on a renderer that would draw it, or after a frame that threw', () => {
  const other = fakeRenderer({ webgpu: false })
  installBackgroundPipelines(other.renderer)
  const submit = () => {
    throw new Error('submitted')
  }
  buildPipelinesAhead(other.renderer, new Set([{}]), () => other.frame('wall'), submit)
  expect(other.drawn).toEqual(['wall'])

  const { renderer, frame, drawn, drawOf } = fakeRenderer()
  installBackgroundPipelines(renderer)
  frame('baked')
  let withdrawn = 0
  expect(() =>
    buildPipelinesAhead(
      renderer,
      new Set([drawOf('baked')]),
      () => {
        throw new Error('frame')
      },
      () => () => withdrawn++,
    ),
  ).toThrow('frame')
  expect(withdrawn).toBe(1)
  frame('baked')
  expect(drawn).toEqual(['baked', 'baked'])
})

test('a pipeline an earlier frame left building keeps a later frame incomplete', async () => {
  const { renderer, frame, drawn, blocking, finishBuilds } = fakeRenderer()
  installBackgroundPipelines(renderer)
  const scene = new Scene()
  const first = warmRenderPipelines(renderer, scene, () => frame('roof'))
  expect(first).not.toBeNull()

  // The same frame again, its build still running: it starts no build of its own, and `roof`
  // is still left out. Not complete.
  drawn.length = 0
  const again = warmRenderPipelines(renderer, scene, () => frame('roof'))
  expect(drawn).toEqual([])
  expect(again).not.toBeNull()

  // Nor is the frame that builds what it is first to ask for as it draws: `door` is built at
  // once, but nothing builds a pipeline a second time, so `roof` is still left out.
  const direct = warmRenderPipelines(renderer, scene, () => frame('roof', 'door'), {
    background: false,
  })
  expect(blocking).toEqual(['door'])
  expect(drawn).toEqual(['door'])
  expect(direct).not.toBeNull()
  expect(await settled(direct!)).toBe(false)

  finishBuilds('roof')
  await Promise.all([first, again, direct])
  drawn.length = 0
  expect(
    warmRenderPipelines(renderer, scene, () => frame('roof', 'door'), { background: false }),
  ).toBeNull()
  expect(drawn).toEqual(['roof', 'door'])
})

test('a build that failed fails the frame, and its pipeline is not kept', async () => {
  const timers: (() => void)[] = []
  const { renderer, pipelines, frame, released, pipelineOf, failBuilds, finishBuilds } =
    fakeRenderer()
  installBackgroundPipelines(renderer)
  const building = warmRenderPipelines(renderer, new Scene(), () => frame('roof', 'door'))
  finishBuilds('door')
  failBuilds('roof')
  await expect(building).rejects.toThrow('1 render pipeline could not be built')

  spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    timers.push(callback)
    return timers.length
  }) as never)
  pipelines._releasePipeline(pipelineOf('roof'))
  pipelines._releasePipeline(pipelineOf('door'))
  // The failed one goes at once; the built one is held.
  expect(released).toEqual(['roof'])
  expect(timers.length).toBe(1)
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

test('shadow maps that are put off are not drawn, and stay owed however whole the frame is', () => {
  const { renderer, frame } = fakeRenderer()
  installBackgroundPipelines(renderer)
  const scene = new Scene()
  const { shadow } = scene.add(new DirectionalLight()).children[0] as DirectionalLight
  shadow.autoUpdate = false
  shadow.needsUpdate = true
  let asked: boolean | null = null
  const render = () => {
    asked = shadow.needsUpdate
  }
  expect(warmRenderPipelines(renderer, scene, render, { putOffShadows: true })).toBeNull()
  expect([asked, shadow.needsUpdate]).toEqual([false, true] as never)
  expect(() =>
    warmRenderPipelines(
      renderer,
      scene,
      () => {
        throw new Error('lost')
      },
      { putOffShadows: true },
    ),
  ).toThrow()
  expect(shadow.needsUpdate).toBe(true)
  warmRenderPipelines(renderer, scene, render)
  expect(asked as unknown).toBe(true)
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

test('the end of a hold leaves another pipeline under the same key in its place', () => {
  const timers: (() => void)[] = []
  spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    timers.push(callback)
    return timers.length
  }) as never)
  const released: string[] = []
  type Pipeline = { cacheKey: string; name: string; usedTimes: number }
  const caches = new Map<string, Pipeline>()
  const pipelines = {
    caches,
    isReady: () => true,
    /** As `Pipelines._releasePipeline`: by the key alone. */
    _releasePipeline(pipeline: Pipeline) {
      released.push(pipeline.name)
      this.caches.delete(pipeline.cacheKey)
    },
  }
  const backend = { isWebGPUBackend: true, get: () => ({}), createRenderPipeline() {} }
  installBackgroundPipelines({ backend, _pipelines: pipelines })
  const of = (cacheKey: string, name: string): Pipeline => ({ cacheKey, name, usedTimes: 0 })
  const live = of('wall', 'live')
  const alone = of('roof', 'alone')

  // The twin of a live draw goes, whose own pipeline has the key.
  pipelines._releasePipeline(of('wall', 'twin'))
  caches.set('wall', live)
  live.usedTimes = 1
  caches.set('roof', alone)
  pipelines._releasePipeline(alone)
  for (const run of timers.splice(0)) run()
  expect(released).toEqual(['twin', 'alone'])
  expect([...caches.values()]).toEqual([live])
})

test('a renderer being disposed releases at once and holds nothing', () => {
  const cleared: unknown[] = []
  let started = 0
  spyOn(globalThis, 'setTimeout').mockImplementation((() => {
    started++
    return 7
  }) as never)
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((id: unknown) => {
    cleared.push(id)
  }) as never)
  const { renderer, pipelines, frame, drawn, blocking, released } = fakeRenderer()
  installBackgroundPipelines(renderer)
  pipelines._releasePipeline({ name: 'held', usedTimes: 0 })
  expect(started).toBe(1)

  disposeBackgroundPipelines(renderer)
  clear.mockRestore()
  expect(cleared).toEqual([7])
  // The disposal's own releases (three releases every live render object) start no new hold.
  pipelines._releasePipeline({ name: 'pipeline', usedTimes: 0 })
  pipelines._releaseProgram({ name: 'program', usedTimes: 0 })
  expect(released).toEqual(['pipeline', 'program'])
  expect(started).toBe(1)
  // And the renderer builds as it did before the install.
  expect(warmRenderPipelines(renderer, new Scene(), () => frame('wall'))).toBeNull()
  expect(blocking).toEqual(['wall'])
  expect(drawn).toEqual(['wall'])
})

test('a renderer on another backend draws its frame as ever', () => {
  const { renderer, frame, drawn, blocking } = fakeRenderer({ webgpu: false })
  installBackgroundPipelines(renderer)
  expect(warmRenderPipelines(renderer, new Scene(), () => frame('wall'))).toBeNull()
  expect(drawn).toEqual(['wall'])
  expect(blocking).toEqual(['wall'])
})

test('a renderer that cannot say whether a pipeline is ready is left alone', () => {
  const { renderer, pipelines, frame, drawn, blocking, released } = fakeRenderer({
    readiness: false,
  })
  installBackgroundPipelines(renderer)
  expect(warmRenderPipelines(renderer, new Scene(), () => frame('wall'))).toBeNull()
  expect(drawn).toEqual(['wall'])
  expect(blocking).toEqual(['wall'])
  pipelines._releasePipeline({ name: 'pipeline' })
  expect(released).toEqual(['pipeline'])
})
