import type { Camera, Group, Material, Object3D, Scene } from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import { onlyCullingHooks, trackCullingHooks } from '../lib/layer-pass'
import {
  type ActiveFarPomPass,
  type FarPomController,
  isPomMaterial,
  type SwappedPomEntry,
} from '../lib/pbr-pom-far'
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
  farPom: FarPomController
  bundlesBypassed: boolean
  customRenderPass: EngineRenderPass | null
  resources?: EngineRenderResources
  dt: number
}

/** Something submitted beside the scene for its pipelines alone, in one synchronous frame. */
type SubmittedAhead = {
  render<T>(renderer: unknown, scene: Scene, render: () => T): T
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

/**
 * A mesh far away is swapped as it is pushed. The controller also follows those of earlier frames,
 * for the bundles, which read a material before that. Without them, every mesh that the bake has
 * replaced would still be measured and swapped on each frame. The last position of the camera is
 * noted again: while it moves, a mesh has to be further away.
 */
function forgetFarMeshes(farPom: FarPomController, scene: Scene, camera: Camera): void {
  farPom.dispose()
  farPom.beginTrackedPass(scene, camera)
  farPom.suspendPass()
}

/** Draws the scene with per-camera cell culling, particle culling and far parallax swaps. */
export function renderWithFrameHooks(
  { ahead, ...hooked }: HookedRender & { ahead: SubmittedAhead | null },
  lights: SceneLights,
): void {
  const draw = () => drawWithFrameHooks(hooked, lights)
  if (ahead) ahead.render(hooked.renderer, hooked.scene, draw)
  else draw()
}

function drawWithFrameHooks(
  {
    renderer,
    scene,
    activeCamera,
    compiler,
    farPom,
    bundlesBypassed,
    customRenderPass,
    resources,
    dt,
  }: HookedRender,
  lights: SceneLights,
): void {
  // A custom pipeline may render several cameras; hook each pass per camera via a
  // re-entrant stack so nested shadow/probe passes see all authored cells outside their frustum.
  const filtersOnly = onlyCullingHooks(scene)
  const prevBefore = scene.onBeforeRender
  const prevAfter = scene.onAfterRender
  const hiddenStack: Group[][] = []
  const hiddenParticlesStack: Object3D[][] = []
  const swappedPomStack: Array<{
    entries: SwappedPomEntry[]
    pass: ActiveFarPomPass | null
  }> = []
  const pipeline = (
    renderer as unknown as {
      drawingPipeline?: {
        pushRenderItem?: (
          list: { camera?: Camera },
          obj: Object3D,
          geo: unknown,
          mat: Material,
          order: number,
          z: number,
          group: { materialIndex?: number } | null,
          ctx: unknown,
        ) => void
      }
    }
  ).drawingPipeline
  const hasPushHook = typeof pipeline?.pushRenderItem === 'function'
  const prevPush = pipeline?.pushRenderItem
  const ownsPush = pipeline ? Object.hasOwn(pipeline, 'pushRenderItem') : false
  if (pipeline && prevPush) {
    pipeline.pushRenderItem = function (list, obj, geo, mat, order, z, group, ctx) {
      // It gives any other material back, after two lookups for each draw of the scene.
      const resolved = isPomMaterial(mat)
        ? farPom.interceptPushRenderItem(list, obj, mat, group)
        : mat
      prevPush.call(this, list, obj, geo, resolved, order, z, group, ctx)
    }
  }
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
    if (swappedPomStack.length > 0) {
      farPom.restore(swappedPomStack[swappedPomStack.length - 1]!.entries)
      farPom.suspendPass()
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
    if (passCamera === activeCamera) {
      if (hasPushHook) {
        const pass = farPom.beginTrackedPass(scene, passCamera)
        swappedPomStack.push({ entries: pass?.entries ?? [], pass })
      } else {
        swappedPomStack.push({
          entries: farPom.applyForCamera(scene, passCamera),
          pass: null,
        })
      }
    } else {
      swappedPomStack.push({ entries: [], pass: null })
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
      }
      const poppedPom = swappedPomStack.pop()
      farPom.suspendPass()
      if (poppedPom) farPom.restore(poppedPom.entries)
      if (customRenderPass) {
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
      if (swappedPomStack.length > 0) {
        const outerPom = swappedPomStack[swappedPomStack.length - 1]!
        farPom.reapply(outerPom.entries)
        farPom.resumePass(outerPom.pass)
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
    if (pipeline && prevPush) {
      if (ownsPush) pipeline.pushRenderItem = prevPush
      else delete (pipeline as Partial<typeof pipeline>).pushRenderItem
    }
    farPom.suspendPass()
    while (hiddenStack.length > 0) {
      compiler.restoreCells(hiddenStack.pop()!)
    }
    while (hiddenParticlesStack.length > 0) {
      const particles = hiddenParticlesStack.pop()!
      resources?.restoreCulledTransmissiveParticles(particles)
    }
    while (swappedPomStack.length > 0) {
      farPom.restore(swappedPomStack.pop()!.entries)
    }
    if (bundlesBypassed) forgetFarMeshes(farPom, scene, activeCamera)
    if (!customRenderPass) {
      resources?.restoreCulledTransmissiveParticles(hiddenParticles)
    }
  }
}
