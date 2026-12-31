import type { Camera, Scene } from 'three'
import type { BundleGroup, WebGPURenderer } from 'three/webgpu'
import { isActiveBeautyRenderHook, projectedBeautyTracker } from '../lib/beauty-pass-hook'
import { SCENE_LAYER } from '../lib/layers'
import { nativeOrder } from './render-bundles-bucket'
import type { BundleCache } from './render-bundles-cache'
import type { GlassBundles } from './render-bundles-glass'
import type { FastEnv } from './render-bundles-recording'
import type { Backend, Item, List, ReplayRenderer } from './render-bundles-types'
import type { EngineRenderResources } from './types'

function restoreHook<T, K extends keyof T>(target: T, key: K, value: T[K], owned: boolean) {
  if (owned) target[key] = value
  else delete target[key]
}

interface ListProjector {
  /** Takes the draws a recording covers out of the opaque list that Three is about to submit. */
  project(
    renderer: WebGPURenderer,
    list: List,
    resources?: EngineRenderResources,
    trackProjected?: (mesh: object) => void,
  ): void
}

/** Hooks one engine frame into the internals of Three r187. The result puts them back. */
export function installBundleHooks(
  projector: ListProjector,
  cache: BundleCache,
  glass: GlassBundles,
  renderer: WebGPURenderer,
  scene: Scene,
  camera: Camera,
  resources?: EngineRenderResources,
): () => void {
  const pipeline = renderer.drawingPipeline
  const backend = renderer.backend as unknown as Backend
  const finish = pipeline.finishRenderList
  const add = backend.addBundle
  const push = pipeline.pushRenderItem
  const ownsFinish = Object.hasOwn(pipeline, 'finishRenderList')
  const ownsPush = Object.hasOwn(pipeline, 'pushRenderItem')
  const ownsAdd = Object.hasOwn(backend, 'addBundle')
  const internal = renderer as unknown as ReplayRenderer
  const nodes = internal._nodes
  const refresh = nodes?.needsRefresh
  const ownsRefresh = !!nodes && Object.hasOwn(nodes, 'needsRefresh')
  if (nodes && refresh) {
    nodes.needsRefresh = function (draw) {
      if (cache.last && internal._currentRenderBundle === null && draw.bundle?.static) {
        const recording = cache.recordings.get(draw.bundle)
        if (!recording) return refresh.call(this, draw)
        return recording.refresh(draw, this, backend, cache.stamp, internal._textures)
      }
      return refresh.call(this, draw)
    }
  }
  // r187 projects single-material leaves with a null range. Restore the exact
  // sub-draw before RenderObject intersects it with the live geometry drawRange.
  if (push)
    pipeline.pushRenderItem = function (list, obj, geo, mat, order, z, group, ctx) {
      const run = group ?? cache.ranges.of(obj)?.range ?? null
      push.call(this, list, obj, geo, mat, order, z, run, ctx)
    }
  pipeline.finishRenderList = function (raw) {
    finish.call(this, raw)
    const list = raw as List
    if (list === cache.glassList) cache.glassList = undefined
    if (
      internal._opaqueSort ||
      list.scene !== scene ||
      list.camera !== camera ||
      scene.overrideMaterial ||
      !renderer.opaque ||
      renderer.transparent === false ||
      !camera.layers.isEnabled(SCENE_LAYER) ||
      list.occlusionQueryCount ||
      list.bundles.length
    )
      return
    const mrt = renderer.getMRT()
    if (mrt && !mrt.has('output')) return
    // Only a registered beauty producer may bypass the guard after hook swaps.
    const target = renderer.getRenderTarget()
    const hook = renderer.getRenderObjectFunction()
    if (hook === cache.drawGuard && (!target || 'isPostProcessingRenderTarget' in target)) {
      projector.project(renderer, list, resources)
    } else if (isActiveBeautyRenderHook(hook, scene, camera, target, cache.drawGuard)) {
      projector.project(renderer, list, resources, projectedBeautyTracker())
    } else if (
      hook === cache.drawGuard &&
      target?.texture.name === 'output' &&
      (target.depthTexture?.name === 'depth' || target.depthTexture?.name === 'Pass / Depth')
    ) {
      projector.project(renderer, list, resources)
    }
  }
  const flush = (context: object, group: BundleGroup) => {
    if (group !== cache.last) return
    const data = backend.get(context)
    if (data.renderBundles.length) data.currentPass.executeBundles(data.renderBundles)
    data.renderBundles.length = 0
    cache.last = undefined
  }
  // Include encoding time in the budget. A single recording cannot be interrupted.
  const renderBundle = internal._renderBundle
  const ownsRenderBundle = Object.hasOwn(internal, '_renderBundle')
  const fast: FastEnv | null =
    nodes?.updateBefore &&
    nodes.updateForRender &&
    internal._bundles &&
    internal._bindings?.updateSharedForRender
      ? { nodes, backend, internal, shared: cache.updatedShared, leaders: cache.checkedLeaders }
      : null
  if (renderBundle) {
    let encoded = false
    internal._renderBundle = function (bundle, sceneRef, lights) {
      const recording = cache.recordings.get(bundle.bundleGroup)
      const list = recording?.pending
      if (!recording) return renderBundle.call(this, bundle, sceneRef, lights)
      if (!list) {
        const rb =
          !recording.glass && bundle.camera && fast
            ? internal._bundles!.get(bundle.bundleGroup, bundle.camera, this._currentRenderContext)
            : undefined
        const data = rb && backend.get(rb)
        if (
          fast &&
          rb &&
          data?.bundleGPU &&
          data.renderObjects &&
          !this._bundleNeedsUpdate(bundle.bundleGroup, data)
        ) {
          if (recording.tryFastReplay(fast, cache.stamp, Boolean(cache.moving))) {
            backend.addBundle(this._currentRenderContext, rb)
            cache.passes.fastReplayedGroups = (cache.passes.fastReplayedGroups ?? 0) + 1
            return
          }
          renderBundle.call(this, bundle, sceneRef, lights)
          recording.syncFastPlan()
          return
        }
        return renderBundle.call(this, bundle, sceneRef, lights)
      }
      if (!cache.moving) return renderBundle.call(this, bundle, sceneRef, lights)
      recording.pending = undefined
      if (encoded && cache.recordMs >= cache.movingRecordMs) {
        for (const item of recording.bucket.items) {
          const original = item.original ?? item
          if (cache.selected[recording.bucket.members.get(item.object)!.index])
            list.opaque.push(original)
        }
        if (renderer.sortObjects) list.opaque.sort(nativeOrder)
        cache.counts.warming += recording.visible
        bundle.bundleGroup.static = false
        bundle.bundleGroup.needsUpdate = true
        flush(this._currentRenderContext, bundle.bundleGroup)
        return
      }
      const start = performance.now()
      renderBundle.call(this, bundle, sceneRef, lights)
      cache.recordMs += performance.now() - start
      encoded = true
    }
  }
  // Execute bundles before native opaque draws with pristine state. r187 normally
  // defers them until after glass. Never drain another pass's bundles.
  backend.addBundle = function (context, bundle) {
    const recording = cache.recordings.get(bundle.bundleGroup)
    if (recording) {
      cache.groups++
      cache.draws += recording.visible
      const copies = cache.instanceLeaders
      const kind = recording.reuse(
        this,
        context,
        bundle,
        renderer,
        cache.leaders,
        copies,
        Boolean(cache.moving),
        cache.direction,
      )
      if (kind === 'replay') cache.replayed++
      else
        cache.passes[kind] =
          (cache.passes[kind] ?? 0) + (recording.bucket.leaves.length || recording.visible)
    }
    add.call(this, context, bundle)
    flush(context, bundle.bundleGroup)
  }
  // Three sorts after finishRenderList. Intercept only this beauty list, after
  // transmission's back pass. Never move a pane across a native draw.
  const draw = internal._renderObjects
  const ownsDraw = Object.hasOwn(internal, '_renderObjects')
  if (draw && renderBundle && internal._bundles)
    internal._renderObjects = function (items, eye, world, lights, pass) {
      if (items !== cache.glassList?.transparent || pass || eye !== camera || world !== scene)
        return draw.call(this, items, eye, world, lights, pass)
      const native = (run: Item[]) => draw.call(this, run, eye, world, lights)
      glass.draw(items, this, backend, native, eye, world, lights, resources)
    }
  return () => {
    restoreHook(internal, '_renderObjects', draw, ownsDraw)
    restoreHook(internal, '_renderBundle', renderBundle, ownsRenderBundle)
    if (nodes && refresh) restoreHook(nodes, 'needsRefresh', refresh, ownsRefresh)
    restoreHook(backend, 'addBundle', add, ownsAdd)
    restoreHook(pipeline, 'pushRenderItem', push, ownsPush)
    restoreHook(pipeline, 'finishRenderList', finish, ownsFinish)
  }
}
