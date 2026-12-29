import {
  type Camera,
  type Layers,
  type Material,
  Matrix4,
  type Mesh,
  type Object3D,
  Scene,
} from 'three'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import { ABORTED, buildInStages, enterBeauty, supportsTwins, within } from './prewarm-beauty'
import { createProxy, type DrawSource, drawSignature, isSupported } from './prewarm-proxy'
import { DerivedDraws, meshDraws, type SceneMesh, sceneLights, sceneMeshes } from './prewarm-scene'
import { hasMoved, isIndoors, lookAround } from './rain-prewarm-view'
import { type BeautyScenePass, hasVisibleRoomShadowSpots } from './room-shadow-lighting'
import { enterRainProgram, type RainProgram, rainFinish, withRainProgram } from './weather-rain'

// The first drop of rain changes the shader of every surface at once. Compiled by the frame that
// needs them, a dozen of those stop the GPU process for over ten seconds. This compiles them with
// `createRenderPipelineAsync` while the materials stay as they are, in the way of
// `pipeline-profile-prewarm.ts`: each on a render object of its own that no render list ever
// holds. A live draw that is keyed again then finds its build and its pipeline in Three's caches.

type Loose = Record<string, any>
type RenderObject = Loose

const PASS_ID = 'pascal:rain-prewarm'
/**
 * Work on the main thread in one frame, for the first materials of a view and for the others. One
 * step can go over it. Where frames are long anyway it is a share of them: at 3 a second, 4 ms of
 * each would leave the materials dry for minutes.
 */
const SLICE_MS = [12, 4] as const
const SLICE_SHARE = [0.4, 0.15] as const
const MAX_SLICE_MS = [120, 50] as const
/** Pipelines the driver compiles at the same time. */
const MAX_IN_FLIGHT = 4
/** The draws on screen are listed again until none is new, for a view that moves meanwhile. */
const MAX_SCANS = 4
/** Surfaces get wet after so long, with the materials that are done by then, and more as often. */
const READY_LIMIT_MS = 4000
/** So many of the materials that fill most of the view are waited for, after its panes. */
const FIRST_MATERIALS = 6
/** So few materials are done in no time, in the order of their draws, which gives Three's shaders. */
const FEW_MATERIALS = 24
/** Materials of one view that change. A tower shows a thousand, most of them smaller than a hand. */
const MAX_MATERIALS = 48
/** How far a pane shows its drops, in metres. See `applyGlassRain`. */
const PANE_REACH_M = 40
/** How far the room that a pane belongs to may run past it, in the wall that it stands in. */
const PANE_WALL_M = 0.6
/** What is not drawn yet, nearest first, from a turn of the head away, and for how long. */
const UNDRAWN_BUDGET_MS = 2500
const MAX_UNDRAWN = 16
export const UNDRAWN_REACH_M = 30

export type RainPrewarmStats = {
  program: RainProgram
  /** Pipelines created ahead of time. */
  compiled: number
  /** Those of them for a mesh that is not on screen. */
  undrawn: number
  /** The proxy does not get the program key of its draw: nothing would find what it compiles. */
  mismatched: number
  /** Skinned and morphed draws. */
  unsupported: number
  failed: number
  /** Draws that were neither on screen nor close enough to it to be worth a wait. */
  skipped: number
  /** From the start to the moment the materials may change, or null before. */
  readyMs: number | null
}

export type RainPrewarm = {
  readonly stats: RainPrewarmStats
  /**
   * Resolves once the first materials can change program without a compile, or have waited long
   * enough. Out of the rain it is all of them. Never rejects: what is not compiled ahead is
   * compiled by its draw, as it would have been anyway.
   */
  ready: Promise<void>
  /**
   * The materials that can change now, each of them once: the first ones, then all others. To be
   * called in every frame, which also keeps up with a camera that moves on. A tower has a thousand:
   * changed at once, they stop the picture for over a minute, and one by one, each of them has the
   * bundles, the culling and the shadows of the scene start over.
   */
  take(): Material[]
  /** Resolves when nothing is left to compile in the view it started with. */
  done: Promise<void>
  /** Stops, and lets go of the pipelines that no live draw uses. */
  release(): void
}

export type RainScenePass = BeautyScenePass & {
  getLayers(): Layers | null
  /** The fog is added behind the pass, which takes it off the scene while it draws. */
  compositeFog?: boolean
}

const isShown = (object: Object3D | null): boolean =>
  !object || (object.visible && isShown(object.parent))

/**
 * Compiles what the beauty pass will want in `program`. Null where the renderer has no such
 * internals or the pass has drawn nothing yet: there is nothing to wait for.
 */
export function startRainPipelinePrewarm({
  renderer,
  scene,
  camera,
  scenePass,
  program,
  limitMs = READY_LIMIT_MS,
  requestFrame = (callback) => requestAnimationFrame(callback),
}: {
  renderer: unknown
  scene: Scene
  camera: Camera
  scenePass: RainScenePass | null | undefined
  program: RainProgram
  limitMs?: number
  requestFrame?: (callback: () => void) => unknown
}): RainPrewarm | null {
  const r = renderer as Loose
  if (!scenePass || !supportsTwins(r) || !scenePass.getLiveRenderState().rendered) return null
  const { _objects: objects, _nodes: nodes, _pipelines: pipelines, backend } = r

  const started = performance.now()
  const stats: RainPrewarmStats = {
    program,
    compiled: 0,
    undrawn: 0,
    mismatched: 0,
    unsupported: 0,
    failed: 0,
    skipped: 0,
    readyMs: null,
  }
  /** The pipelines and builds that no live draw uses yet live as long as their render object. */
  const owned = new Set<RenderObject>()
  /** The draws handled, by lights and signature, and the pipelines, by shaders and state. */
  const warmed = new Set<string>()
  const variants = new Map<string, Promise<unknown>>()
  const inFlight = new Set<Promise<unknown>>()
  const derived = new DerivedDraws()
  let released = false

  const stopped = () => released || scenePass.isDisposed?.() === true || r._isDeviceLost === true
  let sliceEnd = 0
  let frameAt = Number.POSITIVE_INFINITY
  /** Before each step of the work. Resolves with false once there is nothing left to work for. */
  const step = async () => {
    if (performance.now() >= sliceEnd) {
      await new Promise<void>((resolve) => requestFrame(resolve))
      const now = performance.now()
      const share = Math.max(0, now - frameAt) * SLICE_SHARE[+firstDone]!
      frameAt = now
      const least = SLICE_MS[+firstDone]!
      sliceEnd = now + Math.min(MAX_SLICE_MS[+firstDone]!, Math.max(least, share))
    }
    return !stopped()
  }

  /** What the pass draws with now. The lights cannot come from a live draw, see `lights`. */
  const openWork = () => {
    const lighting = scenePass.hasDualRoomLighting()
      ? scenePass.getLightingProfile(hasVisibleRoomShadowSpots(scene) ? 'indoor' : 'exterior')
      : scenePass.lighting
    const live = (lighting ?? r.lighting) as Loose
    const { renderTarget } = scenePass
    const mrt = scenePass.getMRT()
    const liveLights = live.getNode(scene)
    const draws = [...(objects._renderObjects as Set<RenderObject>)].filter(
      (draw) =>
        draw.lightsNode === liveLights &&
        draw.scene === scene &&
        draw.context.renderTarget === renderTarget &&
        draw.context.mrt === mrt &&
        draw._sourceMaterial === null &&
        // It has been drawn: its layout is known.
        draw._nodeBuilderState !== null &&
        draw.attributes !== null,
    )
    const context: Loose | undefined = draws[0]?.context
    if (!context) return null
    const world = new Scene()
    const { environment, environmentIntensity, environmentNode, fog } = scene as Loose
    const fogNode = scenePass.compositeFog ? null : (scene as Loose).fogNode
    Object.assign(world, { environment, environmentIntensity, environmentNode, fog, fogNode })
    // `Lighting.finishRender` takes its lights back from the node of the live draws, so between two
    // frames that node is empty and whatever is built with it has no shadows.
    const layers = scenePass.getLayers() ?? camera.layers
    const lights = live.createNode(sceneLights(scene, layers, new Set()))
    const key = within(enterBeauty(r, scenePass, context, live), () => {
      const { id, version } = r.contextNode
      return [nodes.getCacheKey(world, lights), id, version, context.stateKey].join()
    })
    return { draws, context, world, lighting: live, lights, layers, key }
  }
  type Work = NonNullable<ReturnType<typeof openWork>>
  type Candidate = DrawSource & { clippingContext: Loose | null; draw: RenderObject | null }
  type Fresh = Candidate & { signature: string }

  /** The materials handled, which may have changed since: others of their draws may still come. */
  const known = new WeakSet<Material>()
  const rains = (material: Material) =>
    known.has(material) ||
    rainFinish(material as MeshStandardNodeMaterial) !==
      withRainProgram(program, () => rainFinish(material as MeshStandardNodeMaterial))

  /** The candidates that are new, each with a signature of its own. */
  const fresh = (candidates: Iterable<Candidate>, { key }: Work): Fresh[] => {
    const found: Fresh[] = []
    for (const candidate of candidates) {
      if (!rains(candidate.material)) continue
      if (!isSupported(candidate)) {
        stats.unsupported++
        continue
      }
      const signature = `${key}|${drawSignature(candidate)}|${candidate.clippingContext?.id}`
      if (warmed.has(signature)) continue
      warmed.add(signature)
      found.push({ ...candidate, signature })
    }
    return found
  }

  /** For another time: once they are in view, or in view again. */
  const leave = (candidates: Fresh[]) => {
    for (const { signature } of candidates) warmed.delete(signature)
  }

  /**
   * By material, first what matters most: the panes of the facade and then other glass, from the
   * nearest on, and then what fills most of the view, in steps of eight times as much. Three keeps
   * a draw for as long as its mesh lives, and most were last on screen some time ago.
   */
  const drawnCandidates = ({ draws, layers }: Work): Candidate[] => {
    const look = lookAround(camera)
    const groups = new Map<Material, { rank: number; candidates: Candidate[] } | null>()
    for (const draw of draws) {
      const { object, geometry, material, clippingContext } = draw
      const group = groups.get(material) ?? (rains(material) ? { rank: 9, candidates: [] } : null)
      groups.set(material, group)
      if (!group || !object.layers.test(layers)) continue
      const { inView, away, radius } = look(object, geometry)
      if (!inView || (material.transparent && away > PANE_REACH_M)) continue
      if (program && isIndoors(object, geometry, material.transparent ? PANE_WALL_M : 0)) continue
      const filled = Math.round(Math.log2(Math.max(1e-3, radius / Math.max(away, 0.1))) / -3)
      const pane = away - (material.userData.isOpeningGlass ? 2 : 1) * 2 * PANE_REACH_M
      group.rank = Math.min(group.rank, material.transparent ? pane : filled)
      const { mask } = object.layers
      group.candidates.push({ object, geometry, material, mask, clippingContext, draw })
    }
    const found = [...groups.values()].filter((group) => group !== null)
    if (found.length > FEW_MATERIALS) found.sort((a, b) => a.rank - b.rank)
    return found.flatMap(({ candidates }) => candidates)
  }

  /** The meshes that the next moves of the camera bring in, nearest first. */
  const closeMeshes = (layers: Layers): SceneMesh[] => {
    const look = lookAround(camera)
    const found: { entry: SceneMesh; away: number }[] = []
    for (const entry of sceneMeshes(scene, layers.mask)) {
      if (!entry) continue
      const { away } = look(entry.mesh, entry.mesh.geometry)
      if (away < UNDRAWN_REACH_M && isShown(entry.mesh)) found.push({ entry, away })
      else stats.skipped++
    }
    return found.sort((a, b) => a.away - b.away).map(({ entry }) => entry)
  }

  /** The forms in which they are drawn. */
  function* undrawnCandidates({ draws, context, layers }: Work): Generator<Candidate> {
    const baked = draws.some(({ object }) => !object.parent && object.userData.staticBakedMesh)
    for (const entry of closeMeshes(layers)) {
      const root = context.clippingContext
      const { clip } = entry
      const clippingContext = clip ? root?.clippingGroupContexts.get(clip) : root
      if (clippingContext === undefined) continue
      for (const source of meshDraws(entry) ?? [])
        for (const form of isSupported(source) ? [source, ...derived.of(source, baked)] : [])
          yield { ...form, clippingContext, draw: null }
    }
  }

  const createTwin = (
    proxy: Mesh,
    material: Material,
    { world, context, lights }: Work,
    clippingContext: Loose | null,
  ): RenderObject => {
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

  /** Three keeps the key of a material until its version changes, in whatever program it is. */
  const withOwnKey = <T>(material: Material, task: () => T): T => {
    const data = nodes.get(material)
    const { cacheKey, cacheKeyVersion } = data
    data.cacheKeyVersion = undefined
    return within(() => Object.assign(data, { cacheKey, cacheKeyVersion }), task)
  }

  type Twin = { twin: RenderObject; side: Material['side'] }
  /** One, or two for a pane that Three draws in two passes, in the program that is current. */
  const createTwins = (proxy: Mesh, { clippingContext }: Candidate, work: Work): Twin[] =>
    within(enterBeauty(r, scenePass, work.context, work.lighting), () => {
      const twins: Twin[] = []
      // The keys of the materials ask which draw they are for, and only `renderObject` tells them.
      const handle = r._handleObjectFunction
      r._handleObjectFunction = (_: unknown, material: Material) => {
        const twin = withOwnKey(material, () => createTwin(proxy, material, work, clippingContext))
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
          work.lights,
          clippingContext,
        )
      } finally {
        r._handleObjectFunction = handle
      }
      return twins
    })

  /** Sets the state of the draw of a twin in `program`, until what this returns is called. */
  const enterDraw = ({ twin, side }: Twin, { lighting }: Work) => {
    const { material, context } = twin
    const { side: previous } = material
    const leaveProgram = enterRainProgram(program)
    const leaveBeauty = enterBeauty(r, scenePass, context, lighting)
    material.side = side
    return () => {
      material.side = previous
      leaveBeauty()
      leaveProgram()
    }
  }

  /** In the program that `draw` has, its proxy has to get its key: it covers all a build reads. */
  const checkProxy = (proxy: Mesh, candidate: Candidate, work: Work) => {
    const { draw } = candidate
    // A draw that was not drawn since its material changed still has the key of before.
    if (!draw || draw.version !== draw.material.version) return
    const controls = createTwins(proxy, candidate, work)
    if (!controls.some(({ twin }) => twin.initialCacheKey === draw.initialCacheKey))
      stats.mismatched++
    for (const { twin } of controls) twin.dispose()
  }

  /** Returns what it leaves to the driver. */
  const compileTwin = async (target: Twin, work: Work, drawn: boolean) => {
    const { twin } = target
    const { nodeBuilderCache } = nodes
    const key = nodes.getForRenderCacheKey(twin)
    let state = nodeBuilderCache.get(key)
    if (!state) {
      const builder = await buildInStages(
        () => nodes._createNodeBuilder(twin, twin.material),
        () => enterDraw(target, work),
        async () => (await step()) && owned.has(twin),
      )
      if (!owned.has(twin)) throw ABORTED
      // Another draw may have made its own in the meantime.
      state = nodeBuilderCache.get(key) ?? nodes._createNodeBuilderState(builder)
      // The build of a program tied to one object is of no use to its draw. Its pipeline is.
      if (!builder.objectSpecific) nodeBuilderCache.set(key, state)
    }
    state.usedTimes++
    nodes.get(twin).nodeBuilderState = twin._nodeBuilderState = state
    if (!(await step()) || !owned.has(twin)) throw ABORTED

    const promises: Promise<unknown>[] = []
    const built = within(enterDraw(target, work), () => {
      const { vertexShader, fragmentShader } = state
      const variant = `${backend.getRenderCacheKey(twin)}|${vertexShader}|${fragmentShader}`
      const same = variants.get(variant)
      if (same) return { same }
      twin._bindings = state.createBindings(
        { getSharedBindGroup: (group: Loose) => group.clone() },
        twin.context,
      )
      for (const group of twin._bindings) backend.bindingUtils.createBindingsLayout(group)
      return { variant, pipeline: pipelines.getForRender(twin, promises) as Loose }
    })
    if (built.same) return built.same
    const { variant, pipeline } = built
    if (!promises.length) return
    // Three skips the draws whose pipeline is not ready. Out of the cache until it is, a live draw
    // compiles its own as it does today.
    pipelines.caches.delete(pipeline.cacheKey)
    const job = Promise.all(promises).then(() => {
      inFlight.delete(job)
      if (!owned.has(twin)) return
      const works = !!backend.get(pipeline).pipeline
      if (!works) stats.failed++
      else if (!pipelines.caches.has(pipeline.cacheKey)) {
        pipelines.caches.set(pipeline.cacheKey, pipeline)
        stats.compiled++
        if (!drawn) stats.undrawn++
        return works
      }
      twin.dispose()
      return works
    })
    inFlight.add(job)
    variants.set(variant, job)
    if (inFlight.size >= MAX_IN_FLIGHT) await Promise.race(inFlight)
    return job
  }

  /** What it leaves to the driver. */
  const compile = async (candidate: Candidate, work: Work): Promise<unknown[]> => {
    const proxy = createProxy(candidate)
    checkProxy(proxy, candidate, work)
    const twins = withRainProgram(program, () => createTwins(proxy, candidate, work))
    const jobs: unknown[] = []
    for (const target of twins)
      jobs.push(
        await compileTwin(target, work, candidate.draw !== null).catch((error) => {
          if (owned.has(target.twin)) target.twin.dispose()
          throw error
        }),
      )
    return jobs
  }

  /**
   * The materials for `take`, whose draws find their pipelines. One whose rain the driver refuses
   * stays dry: with it, it would not be drawn at all.
   */
  let compiled: Material[] = []
  /**
   * The candidates come one material after the other. Nobody waits for what is left of a view that
   * the camera has gone from: it has its turn once it is seen again.
   */
  const compileAll = async (candidates: Fresh[], work: Work, until = Number.POSITIVE_INFINITY) => {
    const jobs: unknown[] = []
    let own: unknown[] = []
    for (const [i, candidate] of candidates.entries()) {
      if (!(await step())) break
      const { material } = candidate
      const over = performance.now() >= until || (program && hasMoved(camera, listedAt))
      if (over && candidates[i - 1]?.material !== material) {
        leave(candidates.slice(i))
        break
      }
      try {
        own.push(...(await compile(candidate, work)))
      } catch (error) {
        if (error === ABORTED) return
        stats.failed++
        console.warn('[viewer/rain-prewarm] Skipped a pipeline after an error.', error)
      }
      if (candidates[i + 1]?.material === material) continue
      known.add(material)
      jobs.push(
        Promise.all(own).then((works) => {
          if (!program || !works.includes(false)) compiled.push(material)
        }),
      )
      own = []
    }
    await Promise.all(jobs)
  }

  let markReady = () => {}
  const ready = new Promise<void>((resolve) => {
    markReady = () => {
      stats.readyMs ??= Math.round(performance.now() - started)
      resolve()
    }
  })
  /** The first materials of the view are compiled. */
  let firstDone = false
  /** Those that are compiled are given away before the others are. */
  let due = false
  const hand = () => {
    due ||= compiled.length > 0
    markReady()
  }
  /** Where the view was when it was last listed. */
  const listedAt = new Matrix4()
  let left = MAX_MATERIALS
  /** Splits what comes first off a list, after so many materials. */
  const splitAfter = <T extends Candidate>(candidates: T[], materials: number) => {
    const seen = new Set<Material>()
    const end = candidates.findIndex(({ material }) => seen.add(material).size > materials)
    return end < 0 ? [candidates, []] : [candidates.slice(0, end), candidates.slice(end)]
  }
  const compileDrawn = async () => {
    for (let scan = 0; scan < MAX_SCANS && !stopped(); scan++) {
      const work = openWork()
      if (!work) return
      if (hasMoved(camera, listedAt)) [scan, left, firstDone] = [0, MAX_MATERIALS, false]
      listedAt.copy(camera.matrixWorld)
      // Out of the rain nothing is seen to change, and none may be left behind.
      const drawn = drawnCandidates(work)
      const [chosen, later] = program ? splitAfter(drawn, left) : [drawn, []]
      const candidates = fresh(chosen!, work)
      stats.skipped += later!.length
      if (!candidates.length) return
      const panes = new Set(candidates.flatMap((c) => (c.material.transparent ? c.material : [])))
      const [first, others] = splitAfter(candidates, panes.size + FIRST_MATERIALS)
      left -= new Set(candidates.map(({ material }) => material)).size
      await compileAll(first!, work)
      firstDone = true
      if (program) hand()
      await compileAll(others!, work)
    }
  }
  const run = async () => {
    await compileDrawn()
    const work = stopped() ? null : openWork()
    if (!work) return
    const close = fresh(undrawnCandidates(work), work)
    const taken = close.splice(0, MAX_UNDRAWN)
    leave(close)
    stats.skipped += close.length
    // Whatever that leaves, nothing goes on after it: a build takes a whole frame, and a tower has
    // enough of them to take every frame for minutes.
    await compileAll(taken, work, performance.now() + UNDRAWN_BUDGET_MS)
    // The camera may have gone somewhere else meanwhile.
    await compileDrawn()
  }
  let busy = true
  const start = () => {
    busy = true
    const limit = program ? setInterval(hand, limitMs) : undefined
    return run()
      .catch((error) => {
        stats.failed++
        console.warn('[viewer/rain-prewarm] Stopped after an error.', error)
      })
      .finally(() => {
        clearInterval(limit)
        busy = false
      })
  }
  const done = start().finally(markReady)

  const host = globalThis as { __pascalRainPrewarm?: RainPrewarmStats }
  host.__pascalRainPrewarm = stats

  return {
    stats,
    ready,
    done,
    take() {
      if (program && !busy && hasMoved(camera, listedAt) && !stopped()) void start()
      if (busy && !due) return []
      due = false
      const taken = compiled
      compiled = []
      return taken
    },
    release() {
      released = true
      if (host.__pascalRainPrewarm === stats) delete host.__pascalRainPrewarm
      for (const twin of [...owned]) twin.dispose()
    },
  }
}
