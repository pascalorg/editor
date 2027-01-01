import { beforeEach, expect, jest, test } from 'bun:test'
import Bindings from 'three/src/renderers/common/Bindings.js'
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
import Pipelines from 'three/src/renderers/common/Pipelines.js'
import { holdShaderBuilds, releaseHeldShaderBuilds } from './held-shader-builds'
import { retainPrograms } from './program-retention'

type Loose = Record<string, any>

/** Three's own counts, over a backend that only notes what it is told to free. */
function rendererWith({ objectSpecific = false } = {}) {
  const freed: string[] = []
  let builds = 0
  const data = new WeakMap<object, Loose>()
  const backend: Loose = {
    get: (key: object) => data.get(key) ?? data.set(key, {}).get(key),
    createProgram() {},
    createRenderPipeline() {},
    createBindings() {},
    needsRenderUpdate: () => false,
    getRenderCacheKey: () => 'state',
    destroyProgram: ({ stage }: Loose) => freed.push(stage),
    destroyPipeline: () => freed.push('pipeline'),
    deleteBindGroupData: () => freed.push('group'),
  }
  const info = { createProgram() {}, destroyProgram() {} }
  const nodes = new (NodeManager as any)({ info }, backend) as Loose
  const bindings = new (Bindings as any)(backend, nodes, {}, {}, {}, info) as Loose
  const pipelines = new (Pipelines as any)(backend, nodes, info) as Loose
  bindings.pipelines = pipelines
  const renderer = { _nodes: nodes, _pipelines: pipelines, _bindings: bindings }
  /** As `RenderObjects.createRenderObject`, for a draw whose program is told by its key. */
  const draw = (key: string) => {
    const object: Loose = { isRenderObject: true, initialCacheKey: key, material: { name: key } }
    let state = nodes.nodeBuilderCache.get(key)
    if (!state) {
      builds++
      const group = { name: 'render', bindings: [{ groupNode: { shared: true } }] }
      state = { vertexShader: `v ${key}`, fragmentShader: `f ${key}`, usedTimes: 0, group }
      if (!objectSpecific) nodes.nodeBuilderCache.set(key, state)
    }
    state.usedTimes++
    nodes.get(object).nodeBuilderState = state
    Object.assign(object, {
      _bindings: [state.group],
      getBindings: () => object._bindings,
      getNodeBuilderState: () => state,
    })
    bindings.getForRender(object)
    pipelines.getForRender(object)
    return {
      pipeline: pipelines.get(object).pipeline,
      dispose() {
        pipelines.delete(object)
        bindings.deleteForRender(object)
        nodes.delete(object)
      },
    }
  }
  return { renderer, draw, freed, nodes, pipelines, builds: () => builds }
}

let time = 0
const clock = () => time
beforeEach(() => {
  time = 0
})

test('a mesh baked again draws with the build and the pipeline of the one it replaces', () => {
  const { renderer, draw, freed, builds } = rendererWith()
  const release = retainPrograms(renderer, clock)
  const first = draw('wall')
  first.dispose()
  expect(freed).toEqual([])
  expect(draw('wall').pipeline).toBe(first.pipeline)
  expect(builds()).toBe(1)
  release()
})

test('without it, Three builds the program again', () => {
  const { draw, freed, builds } = rendererWith()
  draw('wall').dispose()
  expect(freed.sort()).toEqual(['fragment', 'group', 'pipeline', 'vertex'])
  draw('wall')
  expect(builds()).toBe(2)
})

test('a build tied to one object is not kept, and its pipeline is', () => {
  const { renderer, draw, builds } = rendererWith({ objectSpecific: true })
  const release = retainPrograms(renderer, clock)
  const first = draw('tree')
  first.dispose()
  expect(draw('tree').pipeline).toBe(first.pipeline)
  expect(builds()).toBe(2)
  release()
})

test('what is let go is freed once, and not under a draw that uses it', () => {
  const { renderer, draw, freed, nodes, pipelines } = rendererWith()
  const release = retainPrograms(renderer, clock)
  draw('wall').dispose()
  draw('roof').dispose()
  const roof = draw('roof')
  release()
  expect(freed.sort()).toEqual(['fragment', 'group', 'pipeline', 'vertex'])
  expect([...nodes.nodeBuilderCache.keys()]).toEqual(['roof'])
  roof.dispose()
  expect(freed).toHaveLength(8)
  expect(pipelines.caches.size + nodes.nodeBuilderCache.size).toBe(0)
})

test('a build that is let go stays with the renderer that holds builds, and nothing else does', () => {
  const { renderer, draw, freed, nodes, pipelines, builds } = rendererWith()
  holdShaderBuilds(renderer)
  const release = retainPrograms(renderer, clock)
  draw('wall').dispose()
  release()
  expect(freed.sort()).toEqual(['fragment', 'group', 'pipeline', 'vertex'])
  expect(pipelines.caches.size).toBe(0)
  // Drawn again, it has its pipeline and its groups made anew, from the same shader.
  const wall = draw('wall')
  expect(builds()).toBe(1)
  expect(pipelines.caches.size).toBe(1)
  releaseHeldShaderBuilds(renderer)
  expect(nodes.nodeBuilderCache.size).toBe(1)
  wall.dispose()
  releaseHeldShaderBuilds(renderer)
  expect(freed).toHaveLength(8)
  expect(pipelines.caches.size + nodes.nodeBuilderCache.size).toBe(0)
})

test('the oldest programs go first once there are too many', () => {
  const { renderer, draw, nodes } = rendererWith()
  const release = retainPrograms(renderer, clock)
  for (let i = 0; i < 257; i++) draw(`p${i}`).dispose()
  // Used again: no longer the oldest.
  draw('p1').dispose()
  draw('p257').dispose()
  expect(nodes.nodeBuilderCache.size).toBe(256)
  expect(nodes.nodeBuilderCache.has('p0')).toBe(false)
  expect(nodes.nodeBuilderCache.has('p1')).toBe(true)
  expect(nodes.nodeBuilderCache.has('p2')).toBe(false)
  release()
})

test('a program that nothing draws with for half a minute is freed', () => {
  jest.useFakeTimers()
  try {
    const { renderer, draw, nodes } = rendererWith()
    const release = retainPrograms(renderer, clock)
    draw('wall').dispose()
    time = 20_000
    draw('roof').dispose()
    time = 30_000
    jest.advanceTimersByTime(30_000)
    expect([...nodes.nodeBuilderCache.keys()]).toEqual(['roof'])
    time = 60_000
    jest.advanceTimersByTime(30_000)
    expect(nodes.nodeBuilderCache.size).toBe(0)
    release()
  } finally {
    jest.useRealTimers()
  }
})
