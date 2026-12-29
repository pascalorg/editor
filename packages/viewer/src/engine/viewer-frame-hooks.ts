import type { Camera, Group, Object3D, Scene } from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import { onlyCullingHooks, trackCullingHooks } from '../lib/layer-pass'
import type { renderWithSceneMatrices } from '../lib/scene-matrices'
import type { RenderCompiler } from './compiler/render-compiler'
import type { ImmutabilityFrame, ImmutabilityMode } from './static-render-immutability'
import type { EngineRenderPass, EngineRenderResources, StaticSceneGuard } from './types'

type SceneLights = Parameters<Parameters<typeof renderWithSceneMatrices>[1]>[0]

type HookedRender = {
  renderer: WebGPURenderer
  scene: Scene
  activeCamera: Camera
  compiler: RenderCompiler
  customRenderPass: EngineRenderPass | null
  resources?: EngineRenderResources
  dt: number
}

/**
 * Tests a draw against what is being edited, dragged, selected or hovered. Built once per frame.
 * Compiled draws hang under the compiler's own storey groups, not under the level objects.
 */
function liveObjectTest(
  storeys: RenderCompiler['storeys'],
  guard?: StaticSceneGuard,
): ImmutabilityFrame['isLive'] {
  const levels = guard?.liveLevelIds
  if (!guard || (!levels?.size && !guard.interactiveObjects?.length)) return
  const known = new Map<Object3D, boolean>()
  for (const object of guard.interactiveObjects ?? []) known.set(object, true)
  for (const id of levels ?? []) {
    const storey = storeys.get(id)
    if (storey) known.set(storey, true)
  }
  const isLive = (object: Object3D): boolean => {
    const cached = known.get(object)
    if (cached !== undefined) return cached
    const levelId = guard.levelIdByObject?.get(object)
    const live =
      (levelId !== undefined && !!levels?.has(levelId)) ||
      (object.parent !== null && isLive(object.parent))
    known.set(object, live)
    return live
  }
  return isLive
}

/** Nothing is edited from inside a walk or a drone flight, whatever the host is. */
export function immutabilityFrame(
  hostMode: ImmutabilityMode,
  walkActive: boolean,
  bypass: boolean,
  bundlesBypassed: boolean,
  storeys: RenderCompiler['storeys'],
  guard?: StaticSceneGuard,
): ImmutabilityFrame {
  const mode = walkActive || guard?.walkthroughMode ? 'full' : hostMode
  if (mode !== 'hybrid') return { mode, bypass, bundlesBypassed }
  const isLive = liveObjectTest(storeys, guard)
  const globalLiveEdit = guard?.hasGlobalLiveEdit
  return { mode, bypass, bundlesBypassed, globalLiveEdit, isLive }
}

/** Draws the scene with per-camera cell culling and particle culling. */
export function renderWithFrameHooks(
  { renderer, scene, activeCamera, compiler, customRenderPass, resources, dt }: HookedRender,
  lights: SceneLights,
): void {
  // A custom pipeline may render several cameras; hook each pass per camera via a
  // re-entrant stack so nested shadow/probe passes see all authored cells outside their frustum.
  const filtersOnly = onlyCullingHooks(scene)
  const prevBefore = scene.onBeforeRender
  const prevAfter = scene.onAfterRender
  const hiddenStack: Group[][] = []
  const hiddenParticlesStack: Object3D[][] = []
  scene.onBeforeRender = function (...args) {
    if (customRenderPass) {
      if (hiddenStack.length > 0) {
        compiler.restoreCells(hiddenStack[hiddenStack.length - 1]!)
      }
      if (hiddenParticlesStack.length > 0) {
        resources?.restoreCulledTransmissiveParticles(
          hiddenParticlesStack[hiddenParticlesStack.length - 1]!,
        )
      }
    }
    const passCamera = args[2]
    if (customRenderPass) {
      hiddenStack.push(passCamera ? compiler.cullCellsForCamera(passCamera) : [])
      hiddenParticlesStack.push(
        passCamera && resources
          ? resources.cullDistantTransmissiveParticles(scene, passCamera)
          : [],
      )
    }
    prevBefore.apply(this, args)
  }
  scene.onAfterRender = function (...args) {
    try {
      prevAfter.apply(this, args)
    } finally {
      if (customRenderPass) {
        const popped = hiddenStack.pop()
        if (popped) compiler.restoreCells(popped)
        const poppedParticles = hiddenParticlesStack.pop()
        if (poppedParticles) resources?.restoreCulledTransmissiveParticles(poppedParticles)
        if (hiddenStack.length > 0) {
          const outer = hiddenStack[hiddenStack.length - 1]!
          for (let i = 0; i < outer.length; i++) outer[i]!.visible = false
        }
        if (hiddenParticlesStack.length > 0) {
          const outerParticles = hiddenParticlesStack[hiddenParticlesStack.length - 1]!
          for (let i = 0; i < outerParticles.length; i++) {
            outerParticles[i]!.visible = false
          }
        }
      }
    }
  }
  const forgetHooks = filtersOnly ? trackCullingHooks(scene) : undefined
  const hiddenParticles = customRenderPass
    ? []
    : (resources?.cullDistantTransmissiveParticles(scene, activeCamera) ?? [])
  try {
    if (customRenderPass) {
      customRenderPass(renderer, scene, activeCamera, dt)
    } else {
      compiler.renderCulled(activeCamera, lights, () => renderer.render(scene, activeCamera))
    }
  } finally {
    forgetHooks?.()
    scene.onBeforeRender = prevBefore
    scene.onAfterRender = prevAfter
    while (hiddenStack.length > 0) {
      compiler.restoreCells(hiddenStack.pop()!)
    }
    while (hiddenParticlesStack.length > 0) {
      const particles = hiddenParticlesStack.pop()!
      resources?.restoreCulledTransmissiveParticles(particles)
    }
    if (!customRenderPass) {
      resources?.restoreCulledTransmissiveParticles(hiddenParticles)
    }
  }
}
