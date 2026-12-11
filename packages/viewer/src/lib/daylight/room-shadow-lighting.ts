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
}

type InternalPrecompileState = {
  renderTarget?: RenderTarget | null
  mrt?: MRTNode | null
}

type InternalRenderer = WebGPURenderer & {
  lighting: Lighting
  contextNode: ContextNode<unknown>
  toneMapping: ToneMapping
  outputColorSpace: string
  _callDepth?: number
  _beginPreCompile?: (state: InternalPrecompileState) => void
  _finishPreCompile?: () => void
}

const SINGLE_SWEEP_THRESHOLD = 12
const RETRY_DELAY_MS = 250

const registeredSpots = new WeakMap<Scene, SpotLight[]>()
const spotListeners = new WeakMap<Scene, Set<() => void>>()
const activeCompileByRenderer = new WeakMap<object, Promise<void>>()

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
  const matSig = materials
    .map((material) => `${material.id}:${material.version}:${material.side}`)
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

function queueRendererCompile(renderer: object, task: () => Promise<void>): Promise<void> {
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
  dispose(): void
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
  ): Promise<void> =>
    queueRendererCompile(r, async () => {
      if (disposed) return
      const liveState = scenePass.getLiveRenderState()
      if (!liveState.rendered) return

      // Resolve passContextNode before mutating renderer.contextNode so PassNode keeps its cache.
      const passContextNode = scenePass.getPassContextNode(r)
      const prevTarget = r.getRenderTarget()
      const prevMRT = r.getMRT()
      const prevLighting = r.lighting
      const prevContextNode = r.contextNode
      const prevToneMapping = r.toneMapping
      const prevOutputColorSpace = r.outputColorSpace
      const prevCallDepth = r._callDepth
      const origBegin = r._beginPreCompile
      const origFinish = r._finishPreCompile

      const restoreBaseState = () => {
        r.setRenderTarget(prevTarget)
        r.setMRT(prevMRT)
        r.lighting = prevLighting
        r.contextNode = prevContextNode
        r.toneMapping = prevToneMapping
        r.outputColorSpace = prevOutputColorSpace
      }

      if (typeof origBegin === 'function' && typeof origFinish === 'function') {
        r._beginPreCompile = function (state: InternalPrecompileState) {
          if (passContextNode) r.contextNode = passContextNode
          r.lighting = targetLighting
          if (liveState.toneMapping !== null) r.toneMapping = liveState.toneMapping
          if (liveState.outputColorSpace !== null) {
            r.outputColorSpace = liveState.outputColorSpace
          }
          origBegin.call(this, state)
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
            restoreBaseState()
          }
        }
      }

      const prevMask = camera.layers.mask
      const prevSpots = setRoomShadowSpotsVisible(scene, profile === 'indoor')
      const culled = disableFrustumCulling(candidates)
      let compilePromise: Promise<unknown> | undefined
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
        compilePromise = r.compileAsync(targetObject, camera, scene)
      } finally {
        restoreFrustumCulling(culled)
        restoreRoomShadowSpotsVisible(scene, prevSpots)
        camera.layers.mask = prevMask
        if (typeof prevCallDepth === 'number') {
          r._callDepth = prevCallDepth
        }
        restoreBaseState()
      }

      try {
        if (compilePromise) await compilePromise
      } finally {
        if (origBegin !== undefined) r._beginPreCompile = origBegin
        if (origFinish !== undefined) r._finishPreCompile = origFinish
      }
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

    if (candidates.length > SINGLE_SWEEP_THRESHOLD) {
      await compileWithBeautyState(scene, targetLighting, profile, candidates)
    } else {
      if (scene.matrixWorldAutoUpdate === true) scene.updateMatrixWorld()
      for (const candidate of candidates) {
        if (disposed) return 0
        await compileWithBeautyState(candidate.mesh, targetLighting, profile, [candidate])
      }
    }

    if (disposed) return 0
    if (!warmed) {
      warmed = new WeakMap()
      warmedByLighting.set(targetLighting, warmed)
    }
    for (const candidate of candidates) warmed.set(candidate.mesh, candidate.signature)
    return candidates.length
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

  const dispose = () => {
    disposed = true
    rerunDelayMs = null
    clearTimer()
    pendingWork.set(false)
  }

  return { schedule, warmNow, dispose }
}
