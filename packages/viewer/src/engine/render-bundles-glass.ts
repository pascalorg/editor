import type { Camera, Scene } from 'three'
import { BundleGroup } from 'three/webgpu'
import { projectedBeautyTracker } from '../lib/beauty-pass-hook'
import { isLeftOut } from '../lib/deferred-programs'
import { interactive, MIN_DRAWS, ownerOf } from '../lib/linked-visual'
import { Bucket } from './render-bundles-bucket'
import type { BundleCache } from './render-bundles-cache'
import { eligible, usesDrawVariant } from './render-bundles-eligibility'
import { Inputs } from './render-bundles-inputs'
import { Recording } from './render-bundles-recording'
import type { Backend, Item, List, ReplayRenderer } from './render-bundles-types'
import type { EngineRenderResources } from './types'

/** Records the spans of a sorted transparent list between two draws that must stay native. */
export class GlassBundles {
  private readonly spans: { group: BundleGroup; recording: Recording }[] = []

  constructor(private readonly cache: BundleCache) {}

  reset() {
    this.spans.length = 0
  }

  draw(
    items: Item[],
    renderer: ReplayRenderer,
    backend: Backend,
    native: (span: Item[]) => void,
    camera: Camera,
    scene: Scene,
    lights: List['lightsNode'],
    resources?: EngineRenderResources,
  ) {
    const { cache } = this
    const track = projectedBeautyTracker()
    let start = 0,
      index = 0
    const flush = (end: number) => {
      if (end === start) return
      const span = items.slice(start, end)
      start = end
      if (span.length < MIN_DRAWS) return native(span)
      this.spans[index] ??= {
        group: new BundleGroup(),
        recording: new Recording(new Bucket('glass')),
      }
      const { group, recording } = this.spans[index++]!
      recording.glass ??= { orders: new WeakMap(), stamp: -1, count: 0, resort: false }
      const run = recording.glass
      let stable = run.count === span.length
      run.resort = false
      for (let i = 0; i < span.length; i++) {
        const { object, material, clippingContext } = span[i]!
        let order = run.orders.get(object)
        if (!order) {
          order = new Inputs()
          run.orders.set(object, order)
        }
        run.resort ||= order.order !== i
        order.order = i
        order.add(cache.pass.version)
        order.add(object.geometry)
        order.add(cache.resources.get(object.geometry)!.version)
        order.add(material)
        order.add(cache.resources.get(material)!.version)
        order.add(object.receiveShadow)
        order.add(object.userData.batchVersion)
        order.instances(object)
        order.add(clippingContext.id)
        for (const value of object.matrixWorld.elements) order.add(value)
        if (!order.finish() || order.checked !== run.stamp) stable = false
        order.checked = cache.stamp
      }
      run.count = span.length
      run.stamp = cache.stamp
      const context = renderer._currentRenderContext
      const data = backend.get(renderer._bundles!.get(group, camera, context))
      // Blending is order-sensitive even with depth writes. Reorder only the GPU
      // commands when the exact same leaves merely traded places.
      if (!stable || (run.resort && !data.bundleGPU)) {
        group.needsUpdate = true
        if (!cache.moving || !recording.visible) return native(span)
      }
      if (renderer._bundleNeedsUpdate(group, data)) {
        if (recording.bucket.recordedVersion === group.version)
          cache.passes.retryDraws = (cache.passes.retryDraws ?? 0) + span.length
        recording.bucket.recordedVersion = group.version
        data.renderObjects = []
      }
      group.static = true
      cache.last = group
      recording.visible = span.length
      cache.recordings.set(group, recording)
      try {
        const renderList = { opaque: [], transparent: span, transparentDoublePass: [] }
        renderer._renderBundle!({ bundleGroup: group, camera, renderList }, scene, lights)
        // executeBundles resets WebGPU pass state, including the native pipeline.
        backend.get(context).currentSets = {
          attributes: {},
          bindingGroups: [],
          pipeline: null,
          index: null,
        }
        cache.passes.bundledTransparentDraws =
          (cache.passes.bundledTransparentDraws ?? 0) + span.length
      } finally {
        group.static = false
        cache.recordings.delete(group)
        cache.last = undefined
      }
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const { object, material, group } = item
      if (
        eligible(item, true) &&
        !interactive(object) &&
        ownerOf(object.parent, cache.ancestors) &&
        cache.inspect(material, resources, true).allowed &&
        cache.inspect(object.geometry).allowed &&
        !usesDrawVariant(item, cache.glassList!)
      ) {
        const leaf = group ? cache.ranges.groupItem(item, group, true) : item
        items[i] = leaf
        track?.(leaf.object)
        if (!isLeftOut(leaf.object)) continue
      }
      flush(i)
      native([items[i]!])
      start++
    }
    flush(items.length)
    this.spans.length = index
  }
}
