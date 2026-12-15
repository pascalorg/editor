import type { Camera, Layers, Material, Mesh, Object3D, Scene, SpotLight, ToneMapping } from 'three'
import type { ContextNode, Lighting, MRTNode, RenderTarget, WebGPURenderer } from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { isLiveFrameHeld } from '../live-frame-hold'
import { pendingPerfWork } from '../perf-pending-work'

export type BeautyLightingProfile = 'exterior' | 'indoor'

export type BeautyLiveRenderState = {
  rendered: boolean
  callDepth: number
  toneMapping: ToneMapping | null
  outputColorSpace: string | null
}

export type BeautyScenePass = {
  renderTarget: RenderTarget
  getMRT(): MRTNode | null
  lighting: Lighting | null
  hasDualRoomLighting(): boolean
  getLightingProfile(profile: BeautyLightingProfile): Lighting | null
  getPassContextNode(renderer: WebGPURenderer): ContextNode<unknown> | null
  getLiveRenderState(): BeautyLiveRenderState
  isDisposed?(): boolean
}

type EventTargetLike = {
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

type InternalPrecompileItem = {
  object?: Object3D
  material?: Material
  lightsNode?: EventTargetLike | null
  scene?: Scene
}

type InternalPrecompileState = {
  renderTarget?: RenderTarget | null
  mrt?: MRTNode | null
  item?: InternalPrecompileItem | null
}

type InternalRenderObject = {
  _nodeBuilderState?: unknown | null
  attributes?: unknown | null
  _bindings?: unknown | null
  object?: Object3D
  scene?: Scene
  geometry?: EventTargetLike | null
  material?: Material
  lightsNode?: EventTargetLike | null
}

type InternalGeometries = {
  deleteNodeAttributes?: (renderObject: InternalRenderObject) => void
}

type InternalBindings = {
  deleteForRender?: (renderObject: InternalRenderObject) => void
  delete?: (object: unknown) => void
}

type InternalNodes = {
  nodeFrame?: { renderId: number }
  getForRenderAsync?: (
    renderObject: InternalRenderObject,
    yieldFn?: () => Promise<void>,
  ) => Promise<unknown>
  _createNodeBuilder?: (renderObject: InternalRenderObject, material: unknown) => unknown
}

type InternalRenderer = WebGPURenderer & {
  lighting: Lighting
  contextNode: ContextNode<unknown>
  toneMapping: ToneMapping
  outputColorSpace: string
  _callDepth?: number
  _currentRenderContext?: unknown
  _currentRenderObjectFunction?: unknown
  _handleObjectFunction?: unknown
  _compilationPromises?: unknown
  _precompilationState?: InternalPrecompileState | null
  _beginPreCompile?: (state: InternalPrecompileState) => void
  _finishPreCompile?: () => void
  _geometries?: InternalGeometries | null
  _bindings?: InternalBindings | null
  _nodes?: InternalNodes | null
}

class BeautyPrecompileAbortError extends Error {
  readonly code: 'aborted' | 'item-disposed'

  constructor(code: 'aborted' | 'item-disposed') {
    super(
      code === 'aborted'
        ? 'Beauty precompile aborted.'
        : 'Beauty precompile item disposed during yield.',
    )
    this.name = 'BeautyPrecompileAbortError'
    this.code = code
  }
}

const SINGLE_SWEEP_THRESHOLD = 12
const RETRY_DELAY_MS = 250
const PRECOMPILE_ABORTED = new BeautyPrecompileAbortError('aborted')
const PRECOMPILE_ITEM_DISPOSED = new BeautyPrecompileAbortError('item-disposed')

const registeredSpots = new WeakMap<Scene, SpotLight[]>()
const spotListeners = new WeakMap<Scene, Set<() => void>>()
const activeCompileByRenderer = new WeakMap<object, Promise<unknown>>()
const guardedGeometries = new WeakSet<object>()
const guardedBindings = new WeakSet<object>()
let activeBeautyCompileCount = 0
const deferredBeautyDisposes: Array<() => void> = []

function flushDeferredBeautyDisposes(): void {
  if (activeBeautyCompileCount > 0 || deferredBeautyDisposes.length === 0) return
  const callbacks = deferredBeautyDisposes.splice(0, deferredBeautyDisposes.length)
  for (const callback of callbacks) callback()
}

/**
 * Defers resource disposal while a beauty `compileAsync` sweep is mid-yield so Three does not
 * inspect unbuilt `RenderObject`s (`_nodeBuilderState === null`) while render target / MRT are null.
 */
export function deferDuringBeautyCompile(callback: () => void): void {
  if (activeBeautyCompileCount === 0) {
    callback()
    return
  }
  deferredBeautyDisposes.push(callback)
}

/**
 * Guards `Geometries.deleteNodeAttributes` so disposing a geometry whose `RenderObject` has not
 * built its node shader yet skips lazy `getAttributes()` / `getNodeBuilderState()` compilation.
 */
export function installGeometriesDisposeGuard(
  geometries: InternalGeometries | null | undefined,
): void {
  if (!geometries || guardedGeometries.has(geometries)) return
  const origDelete = geometries.deleteNodeAttributes
  if (typeof origDelete !== 'function') return
  guardedGeometries.add(geometries)
  geometries.deleteNodeAttributes = function (renderObject: InternalRenderObject) {
    if (renderObject && renderObject._nodeBuilderState == null && renderObject.attributes == null) {
      return
    }
    return origDelete.call(this, renderObject)
  }
}

/**
 * Guards `Bindings.deleteForRender` so disposing an object, material, or lighting node whose
 * `RenderObject` has not built its node shader or bindings yet skips lazy `getBindings()`
 * shader compilation while preserving normal cleanup for built render objects.
 */
export function installBindingsDisposeGuard(bindings: InternalBindings | null | undefined): void {
  if (!bindings || guardedBindings.has(bindings)) return
  const origDelete = bindings.deleteForRender
  if (typeof origDelete !== 'function') return
  guardedBindings.add(bindings)
  bindings.deleteForRender = function (this: InternalBindings, renderObject: InternalRenderObject) {
    if (renderObject && renderObject._nodeBuilderState == null && renderObject._bindings == null) {
      this.delete?.(renderObject)
      return
    }
    return origDelete.call(this, renderObject)
  }
}

function isAttachedToScene(object: Object3D | undefined, root: Scene): boolean {
  if (!object) return true
  let current: Object3D | null = object
  while (current) {
    if (current === root) return true
    current = current.parent
  }
  return false
}

function notifySpotListeners(scene: Scene): void {
  const listeners = spotListeners.get(scene)
  if (!listeners) return
  for (const listener of [...listeners]) listener()
}

/** Registers a scene's room shadow spot slots so the beauty pass and prewarmer track them. */
export function registerRoomShadowSpots(
  scene: Scene,
  spots: readonly (SpotLight | null | undefined)[],
): () => void {
  const entry = spots.filter((spot): spot is SpotLight => Boolean(spot))
  registeredSpots.set(scene, entry)
  notifySpotListeners(scene)
  return () => {
    if (registeredSpots.get(scene) !== entry) return
    registeredSpots.delete(scene)
    notifySpotListeners(scene)
  }
}

export function getRoomShadowSpots(scene: Scene): readonly SpotLight[] {
  return registeredSpots.get(scene) ?? []
}

export function hasVisibleRoomShadowSpots(scene: Scene | null | undefined): boolean {
  if (!scene) return false
  return getRoomShadowSpots(scene).some((spot) => spot.visible && spot.castShadow)
}

export function setRoomShadowSpotsVisible(scene: Scene, visible: boolean): boolean[] {
  const spots = getRoomShadowSpots(scene)
  const previous = spots.map((spot) => spot.visible)
  for (const spot of spots) spot.visible = visible
  return previous
}

export function restoreRoomShadowSpotsVisible(scene: Scene, previous: readonly boolean[]): void {
  const spots = getRoomShadowSpots(scene)
  const count = Math.min(spots.length, previous.length)
  for (let i = 0; i < count; i++) {
    spots[i]!.visible = previous[i]!
  }
}

export function subscribeRoomShadowSpots(scene: Scene, listener: () => void): () => void {
  let listeners = spotListeners.get(scene)
  if (!listeners) {
    listeners = new Set()
    spotListeners.set(scene, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) spotListeners.delete(scene)
  }
}

function meshWarmSignature(object: Object3D): string | null {
  const mesh = object as Mesh
  if (!mesh.isMesh || !mesh.geometry || !mesh.material) return null
  const materials = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) as Material[]
  if (!materials.some((material) => material.visible)) return null
  const matSig = materials
    .map((material) => `${material.id}:${material.version}:${material.side}:${+material.visible}`)
    .join(',')
  const instanced = (mesh as Mesh & { isInstancedMesh?: boolean }).isInstancedMesh ? 1 : 0
  return `${mesh.geometry.id}:${mesh.receiveShadow ? 1 : 0}:${instanced}|${matSig}`
}

type WarmCandidate = {
  mesh: Mesh
  signature: string
}

function collectUnwarmedMeshes(
  scene: Scene,
  layers: Layers,
  warmed: WeakMap<Object3D, string> | undefined,
): WarmCandidate[] {
  const out: WarmCandidate[] = []
  scene.traverseVisible((object) => {
    if (!object.layers.test(layers)) return
    const signature = meshWarmSignature(object)
    if (signature === null || warmed?.get(object) === signature) return
    out.push({ mesh: object as Mesh, signature })
  })
  return out
}

function disableFrustumCulling(candidates: readonly WarmCandidate[]): Mesh[] {
  const changed: Mesh[] = []
  for (const { mesh } of candidates) {
    if (!mesh.frustumCulled) continue
    mesh.frustumCulled = false
    changed.push(mesh)
  }
  return changed
}

function restoreFrustumCulling(meshes: readonly Mesh[]): void {
  for (const mesh of meshes) mesh.frustumCulled = true
}

function queueRendererCompile<T>(renderer: object, task: () => Promise<T>): Promise<T> {
  const prior = activeCompileByRenderer.get(renderer) ?? Promise.resolve()
  const run = prior.then(task, task)
  const settled = run.catch(() => {})
  activeCompileByRenderer.set(renderer, settled)
  return run
}

/**
 * Schedules off-screen async pipeline warmup for all visible receivers on the beauty pass across
 * both retained lighting states (`exterior` 0-spot and `indoor` 3-spot), yielding via Three's
 * `compileAsync` scheduler without leaking pass render-state across frames.
 */
export function createBeautyLightingPrewarmer({
  renderer,
  scene,
  camera,
  scenePass,
  layers,
  invalidate,
}: {
  renderer: WebGPURenderer
  scene: Scene
  camera: Camera
  scenePass: BeautyScenePass
  layers: Layers
  invalidate: () => void
}): {
  schedule(delayMs?: number): void
  warmNow(): Promise<number>
  dispose(): Promise<number> | null
} {
  const r = renderer as InternalRenderer
  const warmedByLighting = new WeakMap<Lighting, WeakMap<Object3D, string>>()
  const pendingWork = pendingPerfWork('room-lighting-warmup', { frames: false })
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let activeRun: Promise<number> | null = null
  let rerunDelayMs: number | null = null

  const clearTimer = () => {
    if (timer === null) return
    clearTimeout(timer)
    timer = null
  }

  const compileWithBeautyState = (
    targetObject: Object3D,
    targetLighting: Lighting,
    profile: BeautyLightingProfile,
    candidates: readonly WarmCandidate[],
  ): Promise<boolean> =>
    queueRendererCompile(r, async () => {
      if (disposed || scenePass.isDisposed?.()) return false
      const liveState = scenePass.getLiveRenderState()
      if (!liveState.rendered) return false

      installGeometriesDisposeGuard(r._geometries)
      installBindingsDisposeGuard(r._bindings)

      const disposedObjects = new WeakSet<object>()
      const disposedGeometries = new WeakSet<object>()
      const disposedMaterials = new WeakSet<object>()
      const disposedLightsNodes = new WeakSet<object>()
      const watchedByBucket = new WeakMap<WeakSet<object>, WeakSet<object>>()
      const initialGeometryByObject = new WeakMap<object, object | null>()
      const capturedGeometryByItem = new WeakMap<object, object | null>()
      const pendingAbortByRenderObject = new WeakMap<object, Error>()
      let activeBuildRenderObject: InternalRenderObject | null = null
      const cleanupListeners: Array<() => void> = []
      const watchTarget = (target: EventTargetLike | null | undefined, bucket: WeakSet<object>) => {
        if (!target || typeof target.addEventListener !== 'function') return
        let watched = watchedByBucket.get(bucket)
        if (!watched) {
          watched = new WeakSet<object>()
          watchedByBucket.set(bucket, watched)
        }
        if (watched.has(target)) return
        watched.add(target)
        const onDispose = () => {
          bucket.add(target)
        }
        target.addEventListener('dispose', onDispose)
        cleanupListeners.push(() => target.removeEventListener?.('dispose', onDispose))
      }
      type RenderableObject = Object3D & {
        geometry?: EventTargetLike | null
        material?: Material | Material[]
      }
      const watchRenderable = (object: Object3D) => {
        const renderable = object as RenderableObject
        if (renderable.geometry === undefined && renderable.material === undefined) return
        if (renderable.geometry !== undefined && !initialGeometryByObject.has(renderable)) {
          initialGeometryByObject.set(renderable, renderable.geometry ?? null)
        }
        watchTarget(renderable as unknown as EventTargetLike, disposedObjects)
        watchTarget(renderable.geometry, disposedGeometries)
        if (renderable.material) {
          const mats = Array.isArray(renderable.material)
            ? renderable.material
            : [renderable.material]
          for (const mat of mats) watchTarget(mat as unknown as EventTargetLike, disposedMaterials)
        }
      }
      targetObject.traverseVisible(watchRenderable)
      for (const candidate of candidates) watchRenderable(candidate.mesh)

      // Resolve passContextNode before mutating renderer.contextNode so PassNode keeps its cache.
      const passContextNode = scenePass.getPassContextNode(r)
      const prevTarget = r.getRenderTarget()
      const prevCubeFace = r.getActiveCubeFace?.()
      const prevMipmapLevel = r.getActiveMipmapLevel?.()
      const prevMRT = r.getMRT()
      const prevLighting = r.lighting
      const prevContextNode = r.contextNode
      const prevToneMapping = r.toneMapping
      const prevOutputColorSpace = r.outputColorSpace
      const prevCallDepth = r._callDepth
      const prevRenderContext = r._currentRenderContext
      const prevPrecompilationState = r._precompilationState
      const prevCompilationPromises = r._compilationPromises
      const prevRenderObject = r._currentRenderObjectFunction
      const prevHandleObject = r._handleObjectFunction
      const prevRenderId = r._nodes?.nodeFrame?.renderId
      const origBegin = r._beginPreCompile
      const origFinish = r._finishPreCompile
      const nodes = r._nodes
      const origGetForRenderAsync = nodes?.getForRenderAsync
      const origCreateNodeBuilder = nodes?._createNodeBuilder
      let activePrecompileDepth = 0
      let retryOnItemDisposed = false
      let completed = false

      const abortPrecompile = (reason: Error): never => {
        if (activeBuildRenderObject !== null) {
          pendingAbortByRenderObject.set(activeBuildRenderObject, reason)
        }
        throw reason
      }

      const validateTarget = (
        object: Object3D | undefined,
        capturedGeo: object | null | undefined,
        material: Material | undefined,
        lightsNode: EventTargetLike | null | undefined,
        renderObjectGeo?: object | null,
      ) => {
        if (disposed || scenePass.isDisposed?.()) {
          abortPrecompile(PRECOMPILE_ABORTED)
        }
        const currentGeo = ((object as Mesh | undefined)?.geometry ?? null) as
          | (EventTargetLike & object)
          | null
        watchTarget(object as unknown as EventTargetLike, disposedObjects)
        watchTarget(capturedGeo as EventTargetLike | null | undefined, disposedGeometries)
        watchTarget(renderObjectGeo as EventTargetLike | null | undefined, disposedGeometries)
        watchTarget(currentGeo, disposedGeometries)
        watchTarget(material as unknown as EventTargetLike, disposedMaterials)
        watchTarget(lightsNode, disposedLightsNodes)

        const initialGeo = object ? initialGeometryByObject.get(object) : undefined
        // Only the scene traversal above captures initial geometry. Three also queues
        // renderer-owned objects (Background.mesh) that never have a scene parent.
        const detached = initialGeo !== undefined && !isAttachedToScene(object, scene)
        if (
          (object && disposedObjects.has(object)) ||
          (material && disposedMaterials.has(material)) ||
          (lightsNode && disposedLightsNodes.has(lightsNode)) ||
          detached ||
          (capturedGeo && disposedGeometries.has(capturedGeo)) ||
          (renderObjectGeo && disposedGeometries.has(renderObjectGeo)) ||
          (currentGeo && disposedGeometries.has(currentGeo)) ||
          (initialGeo && disposedGeometries.has(initialGeo)) ||
          (capturedGeo !== undefined && capturedGeo !== null && capturedGeo !== currentGeo) ||
          (renderObjectGeo !== undefined &&
            renderObjectGeo !== null &&
            renderObjectGeo !== currentGeo) ||
          (initialGeo !== undefined && initialGeo !== null && initialGeo !== currentGeo)
        ) {
          retryOnItemDisposed = true
          abortPrecompile(PRECOMPILE_ITEM_DISPOSED)
        }
      }

      const restoreBaseState = () => {
        r.setRenderTarget(prevTarget, prevCubeFace, prevMipmapLevel)
        r.setMRT(prevMRT)
        r.lighting = prevLighting
        r.contextNode = prevContextNode
        r.toneMapping = prevToneMapping
        r.outputColorSpace = prevOutputColorSpace
        if (typeof prevCallDepth === 'number') {
          r._callDepth = prevCallDepth
        }
        if (prevRenderContext !== undefined) {
          r._currentRenderContext = prevRenderContext
        }
      }

      let compilePromise: Promise<unknown> | undefined
      let trackingCompile = false
      try {
        if (typeof origBegin === 'function' && typeof origFinish === 'function') {
          r._beginPreCompile = function (state: InternalPrecompileState) {
            if (disposed || scenePass.isDisposed?.()) {
              abortPrecompile(PRECOMPILE_ABORTED)
            }
            const item = state?.item
            if (item) {
              if (!capturedGeometryByItem.has(item)) {
                capturedGeometryByItem.set(
                  item,
                  (item.object as Mesh | undefined)?.geometry ?? null,
                )
              }
              validateTarget(
                item.object,
                capturedGeometryByItem.get(item) ?? null,
                item.material,
                item.lightsNode,
                activeBuildRenderObject !== null && activeBuildRenderObject.object === item.object
                  ? (activeBuildRenderObject.geometry ?? undefined)
                  : undefined,
              )
            }
            if (activePrecompileDepth === 0 && typeof prevCallDepth === 'number') {
              r._callDepth = liveState.callDepth - 1
            }
            if (passContextNode) r.contextNode = passContextNode
            r.lighting = targetLighting
            if (liveState.toneMapping !== null) r.toneMapping = liveState.toneMapping
            if (liveState.outputColorSpace !== null) {
              r.outputColorSpace = liveState.outputColorSpace
            }
            origBegin.call(this, state)
            activePrecompileDepth++
            if (state?.renderTarget !== undefined && r.getRenderTarget() !== state.renderTarget) {
              r.setRenderTarget(state.renderTarget)
            }
            if (passContextNode) r.contextNode = passContextNode
            r.lighting = targetLighting
            if (liveState.toneMapping !== null) r.toneMapping = liveState.toneMapping
            if (liveState.outputColorSpace !== null) {
              r.outputColorSpace = liveState.outputColorSpace
            }
          }
          r._finishPreCompile = function () {
            try {
              origFinish.call(this)
            } finally {
              activePrecompileDepth = Math.max(0, activePrecompileDepth - 1)
              if (activePrecompileDepth === 0) restoreBaseState()
            }
          }
        }
        if (nodes && typeof origCreateNodeBuilder === 'function') {
          nodes._createNodeBuilder = function (
            this: InternalNodes,
            renderObject: InternalRenderObject,
            material: unknown,
          ) {
            const pendingAbort = renderObject ? pendingAbortByRenderObject.get(renderObject) : null
            if (pendingAbort) {
              pendingAbortByRenderObject.delete(renderObject)
              throw pendingAbort
            }
            return origCreateNodeBuilder.call(this, renderObject, material)
          }
        }
        if (nodes && typeof origGetForRenderAsync === 'function') {
          nodes.getForRenderAsync = async function (
            this: InternalNodes,
            renderObject: InternalRenderObject,
            yieldFn?: () => Promise<void>,
          ) {
            if (
              activePrecompileDepth === 0 ||
              (renderObject?.scene && renderObject.scene !== scene)
            ) {
              return origGetForRenderAsync.call(this, renderObject, yieldFn)
            }
            validateTarget(
              renderObject.object,
              renderObject.geometry ?? null,
              renderObject.material,
              renderObject.lightsNode,
              renderObject.geometry ?? null,
            )
            const wrappedYieldFn =
              typeof yieldFn === 'function'
                ? async () => {
                    await yieldFn()
                    validateTarget(
                      renderObject.object,
                      renderObject.geometry ?? null,
                      renderObject.material,
                      renderObject.lightsNode,
                      renderObject.geometry ?? null,
                    )
                  }
                : undefined
            const prevActive = activeBuildRenderObject
            activeBuildRenderObject = renderObject
            try {
              const result = await origGetForRenderAsync.call(this, renderObject, wrappedYieldFn)
              validateTarget(
                renderObject.object,
                renderObject.geometry ?? null,
                renderObject.material,
                renderObject.lightsNode,
                renderObject.geometry ?? null,
              )
              return result
            } finally {
              pendingAbortByRenderObject.delete(renderObject)
              activeBuildRenderObject = prevActive
            }
          }
        }

        const prevMask = camera.layers.mask
        const prevSpots = setRoomShadowSpotsVisible(scene, profile === 'indoor')
        const culled = disableFrustumCulling(candidates)
        try {
          r.setRenderTarget(scenePass.renderTarget)
          r.setMRT(scenePass.getMRT())
          r.lighting = targetLighting
          camera.layers.mask = layers.mask
          if (typeof prevCallDepth === 'number') {
            r._callDepth = liveState.callDepth - 1
          }
          if (passContextNode) r.contextNode = passContextNode
          if (liveState.toneMapping !== null) r.toneMapping = liveState.toneMapping
          if (liveState.outputColorSpace !== null) {
            r.outputColorSpace = liveState.outputColorSpace
          }
          if (!disposed && !scenePass.isDisposed?.()) {
            activeBeautyCompileCount++
            trackingCompile = true
            compilePromise = r.compileAsync(targetObject, camera, scene)
          }
        } finally {
          restoreFrustumCulling(culled)
          restoreRoomShadowSpotsVisible(scene, prevSpots)
          camera.layers.mask = prevMask
          // Only restore renderer state once compileAsync is not holding an active precompile item.
          if (activePrecompileDepth === 0) restoreBaseState()
        }

        if (compilePromise) {
          await compilePromise
          completed = !disposed && !scenePass.isDisposed?.()
        }
      } catch (error) {
        if (error !== PRECOMPILE_ABORTED && error !== PRECOMPILE_ITEM_DISPOSED) {
          throw error
        }
      } finally {
        while (activePrecompileDepth > 0 && typeof origFinish === 'function') {
          activePrecompileDepth--
          if (r._precompilationState != null) {
            try {
              origFinish.call(r)
            } catch {
              break
            }
          }
        }
        r._precompilationState = prevPrecompilationState
        // r187 restores the render tree only after collecting its compile queue. An
        // onBeforeRender throw skips that step. Don't roll back live frames after a yield.
        if (r._compilationPromises !== prevCompilationPromises) {
          r._compilationPromises = prevCompilationPromises
          r._currentRenderObjectFunction = prevRenderObject
          r._handleObjectFunction = prevHandleObject
          if (nodes?.nodeFrame && prevRenderId !== undefined)
            nodes.nodeFrame.renderId = prevRenderId
        }
        restoreBaseState()
        if (origBegin !== undefined) r._beginPreCompile = origBegin
        if (origFinish !== undefined) r._finishPreCompile = origFinish
        if (nodes && origGetForRenderAsync !== undefined) {
          nodes.getForRenderAsync = origGetForRenderAsync
        }
        if (nodes && origCreateNodeBuilder !== undefined) {
          nodes._createNodeBuilder = origCreateNodeBuilder
        }
        for (const remove of cleanupListeners) remove()
        if (retryOnItemDisposed && !disposed) {
          rerunDelayMs =
            rerunDelayMs === null ? RETRY_DELAY_MS : Math.min(rerunDelayMs, RETRY_DELAY_MS)
        }
        if (trackingCompile) {
          activeBeautyCompileCount = Math.max(0, activeBeautyCompileCount - 1)
          flushDeferredBeautyDisposes()
        }
      }
      return completed
    })

  const warmProfile = async (profile: BeautyLightingProfile): Promise<number> => {
    if (disposed) return 0
    const targetLighting =
      scenePass.getLightingProfile(profile) ??
      (profile === 'exterior' ? (scenePass.lighting ?? r.lighting) : null)
    if (!targetLighting) return 0

    let warmed = warmedByLighting.get(targetLighting)
    const candidates = collectUnwarmedMeshes(scene, layers, warmed)
    if (candidates.length === 0) return 0

    const compiled: WarmCandidate[] = []
    if (candidates.length > SINGLE_SWEEP_THRESHOLD) {
      if (await compileWithBeautyState(scene, targetLighting, profile, candidates)) {
        compiled.push(...candidates)
      }
    } else {
      if (scene.matrixWorldAutoUpdate === true) scene.updateMatrixWorld()
      for (const candidate of candidates) {
        if (disposed) return compiled.length
        if (await compileWithBeautyState(candidate.mesh, targetLighting, profile, [candidate])) {
          compiled.push(candidate)
        }
      }
    }

    if (disposed || compiled.length === 0) return 0
    if (!warmed) {
      warmed = new WeakMap()
      warmedByLighting.set(targetLighting, warmed)
    }
    for (const candidate of compiled) warmed.set(candidate.mesh, candidate.signature)
    return compiled.length
  }

  const warmNow = async (): Promise<number> => {
    if (disposed || !scenePass.getLiveRenderState().rendered) return 0
    if (activeRun) return activeRun

    let run: Promise<number> | null = null
    run = (async () => {
      pendingWork.set(true)
      let totalCompiled = 0
      try {
        const hasIndoor = scenePass.hasDualRoomLighting() && getRoomShadowSpots(scene).length > 0
        const profiles: BeautyLightingProfile[] = hasIndoor
          ? hasVisibleRoomShadowSpots(scene)
            ? ['indoor', 'exterior']
            : ['exterior', 'indoor']
          : ['exterior']
        for (const profile of profiles) {
          if (disposed) break
          totalCompiled += await warmProfile(profile)
        }
        if (totalCompiled > 0 && !disposed) invalidate()
      } catch (error) {
        if (!disposed) {
          console.warn('[viewer/room-lighting-warmup] Precompile skipped after error.', error)
        }
      } finally {
        pendingWork.set(false)
        if (activeRun === run) activeRun = null
        if (!disposed && rerunDelayMs !== null) {
          const nextDelay = rerunDelayMs
          rerunDelayMs = null
          schedule(nextDelay)
        }
      }
      return totalCompiled
    })()

    activeRun = run
    return run
  }

  const schedule = (delayMs = RETRY_DELAY_MS) => {
    if (disposed || !scenePass.getLiveRenderState().rendered) return
    if (activeRun) {
      rerunDelayMs = rerunDelayMs === null ? delayMs : Math.min(rerunDelayMs, delayMs)
      return
    }
    clearTimer()
    timer = setTimeout(() => {
      timer = null
      if (disposed) return
      if (isLiveFrameHeld() || useViewer.getState().cameraDragging) {
        schedule(RETRY_DELAY_MS)
        return
      }
      void warmNow()
    }, delayMs)
  }

  const dispose = (): Promise<number> | null => {
    disposed = true
    rerunDelayMs = null
    clearTimer()
    pendingWork.set(false)
    return activeRun
  }

  return { schedule, warmNow, dispose }
}
