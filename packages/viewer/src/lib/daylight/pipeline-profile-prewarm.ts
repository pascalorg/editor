import type { Camera, Layers, Material, Mesh, Scene } from 'three'
import { isCameraMoving } from '../../engine/view-motion'
import useViewer from '../../store/use-viewer'
import { isLiveFrameHeld } from '../live-frame-hold'
import { pendingPerfWork } from '../perf-pending-work'
import { ABORTED, buildInStages, enterBeauty, supportsTwins, within } from './prewarm-beauty'
import { createPrewarmPace } from './prewarm-pace'
import { createProxy, type DrawSource, drawSignature, isSupported } from './prewarm-proxy'
import { DerivedDraws, meshDraws, sceneMeshes } from './prewarm-scene'
import {
  createPrewarmStats,
  type FailedDraw,
  type PipelinePrewarmStats,
  recordFailure,
} from './prewarm-stats'
import { openPrewarmWork, type PrewarmWork as Work } from './prewarm-work'
import {
  type BeautyLightingProfile,
  type BeautyScenePass,
  hasVisibleRoomShadowSpots,
} from './room-shadow-lighting'
import { lightingProfiles } from './room-spot-gate'

// `?prewarm=1`: compiles, ahead of time, the pipelines that the beauty pass will want once the
// camera enters or leaves a room and the lights of the pass change, and once a storey that is
// hidden now is shown.
//
// Nothing here goes through `compileAsync`: for each object it runs the node updates and uploads
// the bindings, and with it the uniforms shared by every draw of the pass. `RetainedDraws` submits
// kept draws on the promise that those only change under its eyes. This does the only two steps a
// pipeline needs, the node build and the creation of the pipeline, for a render object that no
// render list ever holds:
// - its mesh is a triangle with the attribute layout of the draw, in a scene of its own;
// - its bind groups are private copies that only provide their layouts: they are never filled;
// - it is made in a pass of its own, so `RenderObjects.get` cannot return it for a live draw.
//
// What a live draw then finds is the build in `nodeBuilderCache`, under the key it computes for
// itself, and the native pipeline in `Pipelines.caches`. Both are published once complete.

type Loose = Record<string, any>
type RenderObject = Loose

const PASS_ID = 'pascal:profile-prewarm'
/** Between two looks at the scene. It doubles, up to the second one, while nothing is new. */
const SCAN_MS = 1000
const MAX_SCAN_MS = 4000
/** After a change of the lights, the draws on screen want their other pipelines first. */
const FLIP_MS = 100
/** The scene is looked at again during a long run: its lights change, and it loads new meshes. */
const RESCAN_MS = 5000
/** Live draws that a proxy is compared with, the last made first, until one has its key. */
const MAX_CONTROLS = 16

export type PipelineProfilePrewarm = {
  readonly stats: PipelinePrewarmStats
  /** Handles every draw known so far. Resolves with the number of pipelines it created. */
  run(): Promise<number>
  /** The work in flight, to wait for before the pass is released, or null. */
  dispose(): Promise<unknown> | null
}

export function pipelinePrewarmRequested(search = globalThis.location?.search ?? ''): boolean {
  return new URLSearchParams(search).get('prewarm') === '1'
}

const isHeld = () => useViewer.getState().cameraDragging || isLiveFrameHeld()

type Candidate = DrawSource & {
  clippingContext: Loose | null
  profiles: readonly BeautyLightingProfile[]
  /** What the candidate stands for is still there. */
  isCurrent: () => boolean
  /** The draw it comes from, under the lighting of `drawn`, or null for a mesh not drawn yet. */
  live: { draw: RenderObject; drawn: BeautyLightingProfile } | null
}
type Twin = { twin: RenderObject; side: Material['side'] }
type Target = Twin & {
  lighting: unknown
  profile: BeautyLightingProfile
  /** What it is for, as in `warmed`. */
  draw: string
  drawn: boolean
}

/** Null without `?prewarm=1`, and where the pass has a single lighting or no WebGPU device. */
export function startPipelineProfilePrewarm({
  renderer,
  scene,
  camera,
  scenePass,
  layers,
  search,
  isIdle = () => !(isCameraMoving() || isHeld()),
  requestFrame = (callback) => requestAnimationFrame(callback),
}: {
  renderer: unknown
  scene: Scene
  camera: Camera
  scenePass: BeautyScenePass
  layers: Layers
  search?: string
  isIdle?: () => boolean
  requestFrame?: (callback: (time: number) => void) => unknown
}): PipelineProfilePrewarm | null {
  if (!pipelinePrewarmRequested(search)) return null
  const r = renderer as Loose
  if (!supportsTwins(r) || !scenePass.hasDualRoomLighting()) return null
  const { _objects: objects, _nodes: nodes, _pipelines: pipelines, backend } = r
  const profiles = lightingProfiles(scenePass)

  const stats = createPrewarmStats()
  const pendingWork = pendingPerfWork('pipeline-profile-prewarm', { frames: false })
  /** The pipelines and builds that no live draw uses yet live as long as their render object. */
  const owned = new Set<RenderObject>()
  /** The variant that each published twin keeps compiled. */
  const variants = new WeakMap<RenderObject, string>()
  /** Every variant handled, with the draws that want it. Lights that come back find theirs. */
  const done = new Map<string, Set<string>>()
  /** The draws handled, by lights and signature. */
  const warmed = new Set<string>()
  /** The lights for which a proxy got the key of a live draw. */
  const proven = new Set<string>()
  /** What is left to compile, by signature: draws on screen, meshes to come, forms to come. */
  const queues = [0, 1, 2].map(() => new Map<string, Candidate>())
  const [drawnQueue, undrawnQueue, derivedQueue] = queues as [
    Map<string, Candidate>,
    Map<string, Candidate>,
    Map<string, Candidate>,
  ]
  const derived = new DerivedDraws()
  /** Goes up when a mesh that was looked at has to be looked at again. */
  let era = 0
  let lightsKey = ''
  /** The lighting that the work in progress was planned under. */
  let workIndoor: boolean | null = null
  const seen = new WeakMap<object, unknown[]>()
  let disposed = false
  let activeRun: Promise<number> | null = null
  /** The pipeline that the driver compiles, until it is published. */
  let driver: Promise<void> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | null = null
  let scanMs = SCAN_MS

  const stopped = () => disposed || scenePass.isDisposed?.() === true || r._isDeviceLost === true
  /** The draws on screen changed their lights: what they want now comes before the rest. */
  const turned = () => workIndoor !== null && hasVisibleRoomShadowSpots(scene) !== workIndoor
  const pace = createPrewarmPace({
    isIdle,
    isHeld,
    isStopped: () => stopped() || turned(),
    onWork(stepMs, sliceMs) {
      stats.longestStepMs = Math.max(stats.longestStepMs, stepMs)
      stats.longestSliceMs = Math.max(stats.longestSliceMs, sliceMs)
    },
    requestFrame,
  })

  /** Runs `task` with the state the pass renders in. No other code runs before it is put back. */
  const inBeautyState = <T>(context: Loose, lighting: unknown, task: () => T): T =>
    within(enterBeauty(r, scenePass, context, lighting), task)

  /** Its draws have to be compiled again, once they are found again. */
  const forget = (variant: string) => {
    for (const draw of done.get(variant) ?? []) warmed.delete(draw)
    done.delete(variant)
    era++
  }

  const createTwin = (
    proxy: Mesh,
    material: Material,
    { world, context }: Work,
    lights: object,
    clippingContext: Loose | null,
  ) => {
    const twin: RenderObject = objects.createRenderObject(
      nodes,
      r._geometries,
      r,
      proxy,
      material,
      world,
      camera,
      lights,
      context,
      clippingContext,
      PASS_ID,
    )
    owned.add(twin)
    // Three's own would build the shader of a twin that has none yet, to find its bindings, and
    // forget the pipeline of a live draw that has taken the place of this one in the cache.
    twin.onDispose = () => {
      owned.delete(twin)
      const variant = variants.get(twin)
      if (variant !== undefined) forget(variant)
      objects._renderObjects.delete(twin)
      for (const group of twin._bindings ?? []) backend.deleteBindGroupData(group)
      const { pipeline } = twin
      const current = pipeline && pipelines.caches.get(pipeline.cacheKey)
      pipelines.delete(twin)
      if (current && current !== pipeline) pipelines.caches.set(current.cacheKey, current)
      nodes.delete(twin)
    }
    return twin
  }

  /** The twins of `source` for a lighting: one, or two for a pane that Three draws in two passes. */
  const createTwins = (
    source: Candidate,
    proxy: Mesh,
    work: Work,
    profile: BeautyLightingProfile,
  ) => {
    const { lighting, lights } = work.targets[profile]
    const twins: Twin[] = []
    return inBeautyState(work.context, lighting, () => {
      // The keys of the materials ask which draw they are for, and only `renderObject` tells them.
      const handle = r._handleObjectFunction
      r._handleObjectFunction = (_: unknown, material: Material) => {
        const twin = createTwin(proxy, material, work, lights, source.clippingContext)
        twins.push({ twin, side: material.side })
      }
      try {
        const { geometry, material } = proxy
        r.renderObject(
          proxy,
          work.world,
          camera,
          geometry,
          material,
          null,
          lights,
          source.clippingContext,
        )
      } finally {
        r._handleObjectFunction = handle
      }
      return twins
    })
  }

  /** Sets the state of the draw of `twin`, whose material may show one of its sides at a time. */
  const enterDraw = ({ twin, side, lighting }: Target) => {
    const { material, context } = twin
    const { side: previous } = material
    const leave = enterBeauty(r, scenePass, context, lighting)
    material.side = side
    return () => {
      material.side = previous
      leave()
    }
  }
  const asDraw = <T>(target: Target, task: () => T): T => within(enterDraw(target), task)

  /**
   * Gives `twin` its build, like `NodeManager.getForRender`, which would publish an empty material
   * after an error. Resolves with false for a program tied to one object.
   */
  const buildTwin = async (target: Target): Promise<boolean> => {
    const { twin } = target
    const { nodeBuilderCache } = nodes
    const key = nodes.getForRenderCacheKey(twin)
    if (!nodeBuilderCache.has(key)) {
      const builder = await buildInStages(
        () => nodes._createNodeBuilder(twin, twin.material),
        () => enterDraw(target),
        async () => (await pace.step()) && owned.has(twin),
      )
      if (builder.objectSpecific) return false
      if (!owned.has(twin)) throw ABORTED
      // A live draw may have made its own in the meantime.
      if (!nodeBuilderCache.has(key))
        nodeBuilderCache.set(key, nodes._createNodeBuilderState(builder))
    }
    const state = nodeBuilderCache.get(key)
    state.usedTimes++
    nodes.get(twin).nodeBuilderState = twin._nodeBuilderState = state
    return true
  }

  const bindTwin = (twin: RenderObject) => {
    twin._bindings = twin._nodeBuilderState.createBindings(
      { getSharedBindGroup: (group: Loose) => group.clone() },
      twin.context,
    )
    for (const group of twin._bindings) backend.bindingUtils.createBindingsLayout(group)
  }

  const enqueue = (queue: Map<string, Candidate>, candidate: Candidate, { targets }: Work) => {
    if (!isSupported(candidate)) {
      stats.unsupported++
      return
    }
    const signature = `${drawSignature(candidate)}|${candidate.clippingContext?.id}`
    if (candidate.live) warmed.add(`${targets[candidate.live.drawn].key}|${signature}`)
    if (queues.some((other) => other.has(signature))) return
    if (candidate.profiles.every((profile) => warmed.has(`${targets[profile].key}|${signature}`)))
      return
    queue.set(signature, candidate)
  }

  /** Whether `object` looks as it did when it was last handled. Remembers how it looks now. */
  const isKnown = (object: object, ...look: unknown[]): boolean => {
    const now = [era, ...look]
    const before = seen.get(object)
    if (before?.every((value, i) => value === now[i])) return true
    seen.set(object, now)
    return false
  }

  const isMounted = (mesh: Mesh) => {
    let top = mesh as Mesh['parent']
    while (top?.parent) top = top.parent
    return top === scene
  }

  /** Queues what is new in the scene. Resolves with false when it was stopped. */
  const scan = async (work: Work): Promise<boolean> => {
    const { drawn, context } = work
    if (!(await pace.step())) return false
    const other = profiles.filter((profile) => profile !== drawn)
    let baked = false
    for (const draw of work.draws) {
      const { object, geometry, material, clippingContext } = draw
      baked ||= object.parent === null && object.userData.staticBakedMesh === true
      if (isKnown(draw)) continue
      if (!(await pace.breathe())) {
        seen.delete(draw)
        return false
      }
      const live = { draw, drawn }
      const isCurrent = () => objects._renderObjects.has(draw)
      const { mask } = object.layers
      const source = { object, geometry, material, mask, clippingContext }
      enqueue(drawnQueue, { ...source, profiles: other, isCurrent, live }, work)
    }
    const both = [drawn, ...other]
    let steps = 0
    stats.deferred = 0
    for (const entry of sceneMeshes(scene, layers.mask)) {
      // The clock costs more than a step.
      if (++steps % 64 === 0 && !(await pace.breathe())) return false
      if (!entry) continue
      const { mesh, clip } = entry
      const versions = [mesh.material].flat().reduce((sum, material) => sum + material.version, 0)
      const { geometry, material, receiveShadow } = mesh
      if (isKnown(mesh, geometry, material, versions, receiveShadow, clip, baked)) continue
      const root = context.clippingContext
      // Three gives each clipping group a program of its own once it has drawn it.
      const clippingContext = clip ? root?.clippingGroupContexts.get(clip) : root
      const draws = clippingContext === undefined ? null : meshDraws(entry)
      if (!draws) {
        seen.delete(mesh)
        stats.deferred++
        continue
      }
      const isCurrent = () => isMounted(mesh)
      const common = { clippingContext, profiles: both, isCurrent, live: null }
      for (const draw of draws) {
        enqueue(undrawnQueue, { ...draw, ...common }, work)
        if (isSupported(draw))
          for (const form of derived.of(draw, baked))
            enqueue(derivedQueue, { ...form, ...common }, work)
      }
    }
    return !stopped()
  }

  const fail = (error: unknown, draw: FailedDraw) => recordFailure(stats, error, draw)

  /** Waits for the driver, then lets the live draws find `pipeline`. */
  const publish = async (
    { twin, profile, drawn }: Target,
    pipeline: Loose,
    variant: string,
    compiled: Promise<unknown>,
  ) => {
    let published = false
    try {
      await compiled
      if (stopped() || !owned.has(twin)) forget(variant)
      else if (!backend.get(pipeline).pipeline) fail('the driver refused it', twin as FailedDraw)
      else if (pipelines.caches.has(pipeline.cacheKey)) stats.superseded++
      else {
        pipelines.caches.set(pipeline.cacheKey, pipeline)
        variants.set(twin, variant)
        stats.compiled[profile]++
        if (!drawn) stats.undrawn++
        published = true
      }
    } catch (error) {
      fail(error, twin as FailedDraw)
    } finally {
      if (!published && owned.has(twin)) twin.dispose()
    }
  }

  /** Asks the driver for the pipeline of `target`, unless there is one. */
  const compileTwin = async (target: Target): Promise<void> => {
    const { twin, draw } = target
    let handedOver = false
    try {
      if (!(await buildTwin(target))) {
        stats.unsupported++
        return
      }
      // Three's own keys: the program with its lights, then the pipeline and its layout. The second
      // one asks for the build.
      const variant = asDraw(
        target,
        () => `${nodes.getForRenderCacheKey(twin)}|${backend.getRenderCacheKey(twin)}`,
      )
      const draws = done.get(variant)
      if (draws) {
        draws.add(draw)
        return
      }
      // One at a time: the driver has the pipelines of the live draws to compile too. The next
      // build does not wait for it.
      await pace.outside(driver)
      if (!(await pace.step()) || !owned.has(twin)) throw ABORTED
      const promises: Promise<unknown>[] = []
      const pipeline = asDraw(target, () => {
        bindTwin(twin)
        return pipelines.getForRender(twin, promises)
      })
      done.set(variant, new Set([draw]))
      if (!promises.length) {
        stats.cached++
        return
      }
      // Three skips the draws whose pipeline is not ready. Out of the cache until it is, a live
      // draw compiles its own as it does today.
      pipelines.caches.delete(pipeline.cacheKey)
      driver = publish(target, pipeline, variant, Promise.all(promises))
      handedOver = true
    } catch (error) {
      if (error === ABORTED) warmed.delete(draw)
      else fail(error, twin as FailedDraw)
    } finally {
      if (!handedOver && owned.has(twin)) twin.dispose()
    }
  }

  /**
   * Under the lighting of the draw, the proxy has to get the key of the draw. This covers all that
   * the key reads: material, layout, context, environment, and the lights in their order.
   */
  const matchesDraw = (candidate: Candidate, proxy: Mesh, work: Work): boolean => {
    const { live } = candidate
    if (!live) return true
    const programKey = nodes.getForRenderCacheKey(live.draw)
    const controls = createTwins(candidate, proxy, work, live.drawn)
    const same = controls.some(({ twin }) => nodes.getForRenderCacheKey(twin) === programKey)
    for (const { twin } of controls) twin.dispose()
    return same
  }

  /**
   * Whether live draws would find what is compiled for `work`: the proxy of one of them gets its
   * key. With a single lighting no live draw is compiled again, so nothing else would tell.
   */
  const isFound = (work: Work): boolean | null => {
    const { draws, drawn } = work
    let controls = 0
    for (let i = draws.length - 1; i >= 0 && controls < MAX_CONTROLS; i--) {
      const draw = draws[i]!
      const { object, geometry, material, clippingContext } = draw
      const source = { object, geometry, material, mask: object.layers.mask, clippingContext }
      // A draw that was not drawn since its material changed still has the key of before.
      if (draw.version !== material.version || !isSupported(source)) continue
      controls++
      const control = { ...source, profiles: [], isCurrent: () => true, live: { draw, drawn } }
      if (matchesDraw(control, createProxy(source), work)) return true
    }
    return controls === 0 ? null : false
  }

  const compileCandidate = async (signature: string, candidate: Candidate, work: Work) => {
    const proxy = createProxy(candidate)
    if (!matchesDraw(candidate, proxy, work)) return void stats.mismatched++
    for (const profile of candidate.profiles) {
      const { key, lighting } = work.targets[profile]
      const draw = `${key}|${signature}`
      if (warmed.has(draw)) continue
      if (!(await pace.step())) return
      warmed.add(draw)
      const drawn = candidate.live !== null
      for (const twin of createTwins(candidate, proxy, work, profile)) {
        await compileTwin({ ...twin, lighting, profile, draw, drawn })
        if (stopped() || turned()) return
      }
    }
  }

  const countQueued = () => {
    stats.queued = drawnQueue.size + undrawnQueue.size + derivedQueue.size
  }

  /** Looks at the scene and queues what is new. Null when there is nothing to work with. */
  const prepare = async (): Promise<Work | null> => {
    const work = openPrewarmWork({ renderer: r, scene, scenePass, layers, profiles })
    if (!work) return null
    if (work.key !== lightsKey) {
      if (lightsKey) stats.relit++
      lightsKey = work.key
      era++
      // What waits for lights that are gone would be compiled for nothing.
      for (const queue of queues) queue.clear()
    }
    workIndoor = work.indoor
    if (!proven.has(work.key)) {
      const verified = isFound(work)
      if (verified === true) proven.add(work.key)
      else if (verified === false) {
        stats.mismatched++
        return null
      } else return null
    }
    if (!(await scan(work))) return null
    countQueued()
    pendingWork.set(stats.queued > 0)
    return work
  }

  const compileQueues = async () => {
    workIndoor = null
    scanMs = Math.min(scanMs * 2, MAX_SCAN_MS)
    if (!(await pace.nextFrame())) return
    let work = await prepare()
    let scanned = performance.now()
    while (work) {
      if (performance.now() - scanned > RESCAN_MS) {
        work = await prepare()
        scanned = performance.now()
        continue
      }
      const queue = queues.find(({ size }) => size > 0)
      if (!queue || !(await pace.step())) return
      const [signature, candidate] = queue.entries().next().value!
      scanMs = SCAN_MS
      // Another mesh may have the same signature.
      if (!candidate.isCurrent()) era++
      else
        await compileCandidate(signature, candidate, work).catch((error) => fail(error, candidate))
      // What is left stays queued for the next scan, this one too if it was cut short.
      if (turned()) return
      queue.delete(signature)
      countQueued()
    }
  }

  const compileAll = async (): Promise<number> => {
    const { compiled } = stats
    const before = compiled.exterior + compiled.indoor
    await compileQueues()
    await driver
    return compiled.exterior + compiled.indoor - before
  }

  const releaseTwins = () => {
    for (const twin of [...owned]) twin.dispose()
  }

  const run = (): Promise<number> => {
    if (disposed) return Promise.resolve(0)
    activeRun ??= compileAll().finally(() => {
      activeRun = null
      pendingWork.set(false)
      if (disposed) releaseTwins()
      else schedule()
    })
    return activeRun
  }

  const schedule = () => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => void run(), turned() ? FLIP_MS : scanMs)
  }
  schedule()

  const host = globalThis as { __pascalPipelinePrewarm?: PipelinePrewarmStats }
  host.__pascalPipelinePrewarm = stats

  return {
    stats,
    run,
    dispose() {
      disposed = true
      if (timer !== null) clearTimeout(timer)
      pendingWork.set(false)
      if (host.__pascalPipelinePrewarm === stats) delete host.__pascalPipelinePrewarm
      pace.wake()
      if (!activeRun) releaseTwins()
      return activeRun
    },
  }
}
