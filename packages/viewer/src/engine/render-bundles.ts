import { type Camera, Frustum, Matrix4, type Mesh, type Object3D, type Scene } from 'three'
import { BundleGroup, type MeshPhysicalNodeMaterial, type WebGPURenderer } from 'three/webgpu'
import { isLeftOut } from '../lib/deferred-programs'
import { cellFor, interactive, MIN_DRAWS, ownerOf, PendingPages } from '../lib/linked-visual'
import { isSupportedThreeRevision } from '../lib/three-internals'
import { type Bucket, frontToBack, type Member } from './render-bundles-bucket'
import { BundleCache, emptyBundleDiagnostics } from './render-bundles-cache'
import { sameRange } from './render-bundles-draw-ranges'
import { eligible, usesDrawVariant } from './render-bundles-eligibility'
import { GlassBundles } from './render-bundles-glass'
import { installBundleHooks } from './render-bundles-hooks'
import { passInputs } from './render-bundles-inputs'
import { BucketPlacement } from './render-bundles-placement'
import { Recording } from './render-bundles-recording'
import {
  LARGE_SCENE_OPAQUE_THRESHOLD,
  movingRecordingBudget,
  selectMovingAdmissions,
  shouldKeepWarmOnMinorityEdit,
} from './render-bundles-stability'
import type { Backend, Item, List, ReplayRenderer } from './render-bundles-types'
import type { EngineRenderResources, RenderBundleStats } from './types'

// The host owns global edit/capture vetoes. Hover outlines render into their
// own targets and need no scene-wide veto. Per-object edits are checked below.
const blockers = new WeakMap<Scene, () => boolean>()
export function registerBundleBlocker(scene: Scene, blocked: () => boolean) {
  blockers.set(scene, blocked)
  return () => {
    if (blockers.get(scene) === blocked) blockers.delete(scene)
  }
}

const IDLE_RECORDINGS = 32

/**
 * Use the projected opaque list so Three still culls each storey, cell and mesh for the
 * actual jittered camera. Cached commands can also include proven frustum misses.
 * No reparenting, scene events, changes to raycasting or extra shadow/probe children.
 */
export class RenderBundles {
  private readonly cache: BundleCache
  private readonly placement: BucketPlacement
  private readonly glass: GlassBundles
  private readonly view = new Matrix4()
  private readonly projection = new Matrix4()
  private readonly frustum = new Frustum()
  private frame = 0
  private readonly ready: Bucket[] = []
  private admitted = 0
  private reason: RenderBundleStats['skippedReason'] = 'no-beauty-pass'
  private restore?: () => void

  private constructor(drawGuard: ReturnType<WebGPURenderer['getRenderObjectFunction']>) {
    this.cache = new BundleCache(drawGuard)
    this.placement = new BucketPlacement(this.cache)
    this.glass = new GlassBundles(this.cache)
  }

  get diagnostics() {
    return { ...this.cache.counts, ...this.cache.passes }
  }

  get stats(): RenderBundleStats {
    const { cache } = this
    return {
      groups: cache.groups,
      bundledDraws: cache.draws,
      replayedGroups: cache.replayed,
      ...(cache.groups ? {} : { skippedReason: this.reason }),
    }
  }

  static create(
    renderer: WebGPURenderer,
    drawGuard: ReturnType<WebGPURenderer['getRenderObjectFunction']> = null,
  ) {
    const backend = renderer.backend as unknown as Backend
    if (
      !isSupportedThreeRevision('render-bundles') ||
      typeof backend?.beginBundle !== 'function' ||
      typeof backend.addBundle !== 'function' ||
      typeof backend.get !== 'function' ||
      !renderer.drawingPipeline?.finishRenderList
    )
      return
    return new RenderBundles(backend.__pascalDrawGuard ? drawGuard : null)
  }

  private reset() {
    this.glass.reset()
    this.placement.reset()
    this.cache.recordings.clear()
  }

  begin(
    renderer: WebGPURenderer,
    scene: Scene,
    camera: Camera,
    bypass: boolean,
    resources?: EngineRenderResources,
  ) {
    const { cache } = this
    cache.groups = cache.draws = cache.replayed = 0
    this.frame++
    this.admitted = cache.recordMs = 0
    cache.moving = undefined
    cache.updatedShared.clear()
    cache.checkedLeaders.clear()
    this.reason = 'no-beauty-pass'
    cache.counts = emptyBundleDiagnostics()
    cache.passes = {}
    cache.counts.blockerActive = blockers.get(scene)?.() ?? false
    if (bypass || cache.counts.blockerActive || 'isArrayCamera' in camera) {
      this.reason = 'bypassed'
      this.reset()
      return
    }
    this.restore = installBundleHooks(this, cache, this.glass, renderer, scene, camera, resources)
  }

  end(success: boolean) {
    const { cache } = this
    cache.glassList = undefined
    this.ready.length = 0
    cache.ancestors.clear()
    cache.updatedShared.clear()
    cache.checkedLeaders.clear()
    this.restore?.()
    this.restore = undefined
    cache.last = undefined
    // RenderObject.bundle is retained by r187 even on subsequent ordinary draws.
    // Disable its static shortcut outside the engine pass (captures, previews, mutations).
    for (const [group, recording] of cache.recordings) {
      group.static = false
      recording.pending = undefined
    }
    if (!success) {
      this.reset()
      cache.groups = cache.draws = cache.replayed = 0
      this.reason = 'failed'
    }
  }

  // Absence alone could mean a hidden door. Prove a frustum miss on the source.
  private clipped(
    mesh: Mesh,
    member: Member,
    list: List,
    ancestors: Map<Object3D, Object3D | null>,
    resources?: EngineRenderResources,
  ) {
    const run = this.cache.ranges.of(mesh)
    const source = run?.source ?? mesh
    if (
      !source.visible ||
      !source.frustumCulled ||
      !source.layers.test(list.camera.layers) ||
      Array.isArray(mesh.material) ||
      !mesh.material.visible ||
      // Displacement may extend beyond the sphere used for projection.
      (mesh.material as MeshPhysicalNodeMaterial).displacementMap ||
      interactive(source) ||
      this.frustum.intersectsObject(source)
    )
      return false
    // A frustum miss still requires a valid source and unchanged subrange.
    if (
      run &&
      (!sameRange(run.range, run.group) ||
        mesh.geometry !== source.geometry ||
        mesh.receiveShadow !== source.receiveShadow ||
        mesh.layers.mask !== source.layers.mask ||
        !mesh.matrixWorld.equals(source.matrixWorld))
    )
      return false
    if (run) mesh.userData = source.userData
    const root = ownerOf(source.parent, ancestors)
    if (!root || !cellFor(source, root, member.context, member.cell)) return false
    for (let node = source.parent; node; node = node.parent) {
      if (!node.visible || node.renderOrder || 'isClippingGroup' in node) return false
    }
    const item: Item = {
      object: source,
      group: run?.group,
      material: mesh.material,
      groupOrder: 0,
      z: 0,
      clippingContext: member.context,
    }
    if (!eligible(item)) return false
    const material = this.cache.inspect(mesh.material, resources)
    const geometry = this.cache.inspect(mesh.geometry)
    if (!material.allowed || !geometry.allowed || usesDrawVariant(item, list)) return false
    member.check(mesh, geometry, material)
    member.cell.seen = this.cache.stamp
    return true
  }

  project(
    renderer: WebGPURenderer,
    list: List,
    resources?: EngineRenderResources,
    trackProjected?: (mesh: object) => void,
  ) {
    this.reason = 'no-stable-cell'
    const { scene, camera, opaque } = list
    const { cache, placement } = this
    const { pass } = cache
    passInputs(renderer, list, pass)
    for (const light of list.lightsArray) pass.light(light)
    const counts = cache.counts
    counts.totalOpaque += opaque.length
    cache.glassList = list
    const extra = (list.transparent?.length ?? 0) + (list.transparentDoublePass?.length ?? 0)
    if (extra) cache.passes.transparentDraws = (cache.passes.transparentDraws ?? 0) + extra
    counts.passReady = pass.finish()
    cache.stamp++
    cache.updatedShared.clear()
    cache.checkedLeaders.clear()
    for (const bucket of placement.owners.values()) {
      if (bucket.group) bucket.group.static = false
      bucket.complete = bucket.passVersion === pass.version && !!bucket.group
      bucket.items.length = 0
    }
    if (cache.selected.length < opaque.length) cache.selected = new Uint8Array(opaque.length)
    else cache.selected.fill(0, 0, opaque.length)
    const { ready } = this
    const { ancestors } = cache
    ancestors.clear()
    ancestors.set(scene, interactive(scene) ? null : scene)
    let needsAssignment = false
    for (let i = 0; i < opaque.length; i++) {
      const item = opaque[i]!
      if (!eligible(item) || (item.group && !renderer.drawingPipeline.pushRenderItem)) {
        counts.geometryRejected++
        continue
      }
      const material = cache.inspect(item.material, resources)
      if (!material.allowed) {
        counts.materialRejected++
        continue
      }
      const geometry = cache.inspect(item.object.geometry)
      if (!geometry.allowed) {
        counts.geometryRejected++
        continue
      }
      const root = interactive(item.object) ? null : ownerOf(item.object.parent, ancestors)
      if (!root) {
        counts.ownerRejected++
        continue
      }
      if (usesDrawVariant(item, list)) {
        counts.variantRejected++
        continue
      }
      counts.eligibleCount++
      const leaf = item.group ? cache.ranges.groupItem(item, item.group, !!trackProjected) : item
      // Keep AO identity and order identical during native warmup, anchor draws and replay.
      if (trackProjected) {
        trackProjected(leaf.object)
        opaque[i] = leaf
      }
      // Drawn on its own until its program is there: every replay would lack it.
      if (isLeftOut(opaque[i]!.object)) {
        counts.warming++
        continue
      }
      const prior = placement.assignments.get(leaf.object)
      const cell = cellFor(item.object, root, item.clippingContext, prior?.cell, placement.cells)!
      cell.seen = cache.stamp
      if (prior?.cell === cell) {
        // Preserve the assignment even for a clipped sliver.
        prior.item = leaf
        prior.seen = cache.stamp
        prior.index = i
        prior.check(leaf.object, geometry, material)
        prior.bucket.items.push(leaf)
        if (!prior.unchanged || !prior.recorded) prior.bucket.complete = false
      } else {
        cell.pending.push(leaf)
        needsAssignment = true
      }
    }
    if (cache.moving === undefined) {
      cache.moving = !this.view.equals(camera.matrixWorldInverse)
      this.view.copy(camera.matrixWorldInverse)
    }
    cache.direction.setFromMatrixColumn(camera.matrixWorld, 2).normalize()
    ready.length = 0
    let pendingPages: PendingPages | undefined
    const internal = renderer as unknown as ReplayRenderer
    const backend = renderer.backend as unknown as Backend
    const trackDraws = renderer.getMRT() || renderer.getRenderObjectFunction() !== cache.drawGuard
    if (needsAssignment) placement.assignNewMembers()
    let pruneCells = needsAssignment
    this.frustum.setFromProjectionMatrix(
      this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    )
    for (const [owner, bucket] of placement.owners) {
      const { items, members } = bucket
      // Only partial or changed buckets need the full membership walk.
      bucket.growing = false
      if (
        bucket.complete &&
        items.length === members.size &&
        bucket.group!.version === bucket.recordedVersion &&
        bucket.holdThrough < this.frame
      ) {
        ready.push(bucket)
        continue
      }
      const samePassVersion = bucket.passVersion === pass.version
      let stable = samePassVersion
      bucket.passVersion = pass.version
      let removed = false
      let edited = !stable
      let editedCount = 0
      let changed = false
      let candidates = 0
      let pending = 0
      for (const [mesh, member] of members) {
        if (member.seen !== cache.stamp) member.item = undefined
        if (
          !member.item &&
          (placement.assignments.get(mesh) !== member ||
            !this.clipped(mesh, member, list, ancestors, resources))
        ) {
          members.delete(mesh)
          if (placement.assignments.get(mesh) === member) placement.assignments.delete(mesh)
          changed = pruneCells = true
          if (member.recorded && member.count) bucket.compact(member.bounds)
          removed ||= member.recorded
          stable &&= !member.recorded
          continue
        }
        if (!member.unchanged) {
          changed = true
          if (member.recorded) {
            // The old recording is already invalid. A repeatedly edited leaf
            // must not restart warmup for its settled neighbours every frame.
            edited = true
            editedCount++
            stable = false
            member.recorded = false
          }
        }
        if (member.item && !member.recorded) {
          if (member.warm >= 2) candidates++
          else pending++
        }
      }
      if (changed) {
        bucket.revision++
        bucket.bounds.makeEmpty()
        for (const member of members.values()) bucket.bounds.union(member.bounds)
      }
      // Wide plates must participate in the depth sort even in a sparse band.
      if (members.size < MIN_DRAWS && ((trackDraws && members.size < 2) || !bucket.hasWideMember)) {
        counts.cellTooSmall += items.length
        if (bucket.group) cache.recordings.delete(bucket.group)
        for (const [mesh, member] of members) {
          if (placement.assignments.get(mesh) === member) placement.assignments.delete(mesh)
        }
        placement.owners.delete(owner)
        continue
      }
      // Record large warm subsets immediately. Debounce only small removals.
      const shrink =
        members.size >= 16 &&
        ((cache.moving && removed && !edited) ||
          (counts.passReady && !!bucket.group && pending > 0 && pending * 4 < items.length))
      const minorityEdit = shouldKeepWarmOnMinorityEdit({
        samePassVersion,
        editedCount,
        itemCount: items.length,
        memberCount: members.size,
      })
      const keepWarm = shrink || minorityEdit
      if (!cache.moving || keepWarm) bucket.holdThrough = -1
      else if (removed) bucket.holdThrough = this.frame + 4
      if (!stable) {
        bucket.warm = keepWarm ? 2 : 0
        if (bucket.group) bucket.group.needsUpdate = true
      } else bucket.warm++
      if (!items.length) continue
      const valid = bucket.group && bucket.group.version === bucket.recordedVersion
      if (
        bucket.warm < 2 ||
        bucket.holdThrough >= this.frame ||
        pending === items.length ||
        (pending && bucket.compacting && bucket.pendingContact())
      ) {
        if (bucket.compacting) {
          pendingPages ??= new PendingPages()
          pendingPages.add(bucket.location, bucket.compacting)
        }
        const reason = bucket.holdThrough >= this.frame ? 'heldDraws' : 'unstableDraws'
        cache.passes[reason] = (cache.passes[reason] ?? 0) + items.length
        counts.warming += items.length
        continue
      }
      // New arrivals can stay native while moving. Never discard a good
      // recording just to absorb a handful of returning edge draws.
      bucket.growing = !!valid && candidates > 0 && (!cache.moving || candidates >= 16)
      ready.push(bucket)
    }
    if (pruneCells) {
      for (const [key, cell] of placement.cells) {
        if (needsAssignment) cell.items.length = 0
        if (cell.seen !== cache.stamp) placement.cells.delete(key)
      }
    }
    // Admit nearer groups first. Equal-depth shapes may span several storeys.
    if (renderer.sortObjects) {
      ready.sort((a, b) => a.compare(b))
      // A comparison sort can miss a touching pair separated by disjoint cells.
      for (let i = 1; i < ready.length; i++) {
        const bucket = ready[i]!
        for (let j = 0; j < i; j++) {
          if (bucket.contactOrder(ready[j]!) >= 0) continue
          ready.splice(i, 1)
          ready.splice(j, 0, bucket)
          break
        }
      }
    }
    // Drain large settled views in two recording submissions after native warmup.
    // Keep the small-scene budget and share the cap with any second beauty pass.
    const movingBudget = movingRecordingBudget(opaque.length)
    cache.movingRecordMs = movingBudget.maxRecordMs
    const limit = cache.moving
      ? movingBudget.maxRecordings
      : Math.min(IDLE_RECORDINGS, Math.max(8, Math.ceil(placement.owners.size / 2)))
    const recordNeeded = new Map<Bucket, boolean>()
    const isRecordNeeded = (bucket: Bucket) => {
      const cached = recordNeeded.get(bucket)
      if (cached !== undefined) return cached
      const existing = bucket.group
      const needed = Boolean(
        !existing ||
          bucket.recordedVersion !== existing.version ||
          (internal._bundles &&
            internal._bundleNeedsUpdate(
              existing,
              backend.get(internal._bundles.get(existing, camera, internal._currentRenderContext)),
            )),
      )
      recordNeeded.set(bucket, needed)
      return needed
    }
    const admitAllowed =
      cache.moving && opaque.length >= LARGE_SCENE_OPAQUE_THRESHOLD && ready.length > limit
        ? selectMovingAdmissions(
            ready,
            (bucket) => !pendingPages?.touches(bucket) && isRecordNeeded(bucket),
            limit,
          )
        : undefined
    for (const bucket of ready) {
      const { items } = bucket
      // Replaying only one compacting page can reverse an equal-depth tie.
      if (pendingPages?.touches(bucket)) {
        cache.passes.pageWaitDraws = (cache.passes.pageWaitDraws ?? 0) + items.length
        counts.warming += items.length
        continue
      }
      // Also budget Three's own retries (e.g. a pipeline wasn't ready).
      const existing = bucket.group
      const record = isRecordNeeded(bucket)
      const available =
        this.admitted < limit &&
        (!cache.moving ||
          (cache.recordMs < cache.movingRecordMs && (!admitAllowed || admitAllowed.has(bucket))))
      if (record && !available) {
        cache.passes.budgetDraws = (cache.passes.budgetDraws ?? 0) + items.length
        counts.warming += items.length
        continue
      }
      const capture = record || (bucket.growing && available)
      const started = capture ? performance.now() : 0
      if (capture) {
        const draws = items.filter((item) => bucket.members.get(item.object)!.warm >= 2)
        if (!draws.length || (trackDraws && draws.length === 1)) {
          counts.warming += items.length
          continue
        }
        this.admitted++
        if (!bucket.group) {
          bucket.group = new BundleGroup()
          cache.recordings.set(bucket.group, new Recording(bucket))
        } else if (!record) bucket.group.needsUpdate = true
        bucket.anchor = trackDraws ? draws.shift()!.object : undefined
        if (existing && record && bucket.recordedVersion === existing.version)
          cache.passes.retryDraws = (cache.passes.retryDraws ?? 0) + draws.length
        if (renderer.sortObjects) draws.sort(frontToBack)
        for (const member of bucket.members.values()) member.recorded = false
        bucket.leaves.length = 0
        for (const { object } of draws) {
          bucket.leaves.push(object)
          bucket.members.get(object)!.recorded = true
        }
        // Keep proven misses on growth so a reversal can reuse the recording.
        if (!record) {
          for (const [mesh, member] of bucket.members) {
            if (member.item || member.warm < 2) continue
            member.recorded = true
            bucket.leaves.push(mesh)
          }
        }
        if (bucket.anchor) bucket.members.get(bucket.anchor)!.recorded = true
        if (renderer.sortObjects) bucket.captureOrder()
        bucket.recordedVersion = bucket.group.version
        bucket.compacting = undefined
      }
      const group = bucket.group!
      let visible = 0
      for (const item of items) {
        const member = bucket.members.get(item.object)!
        if (!member.recorded) counts.warming++
        else if (item.object !== bucket.anchor) {
          cache.selected[member.index] = 1
          visible++
        }
      }
      if (!visible) continue
      const recording = cache.recordings.get(group)!
      recording.visible = visible
      recording.pending = capture ? list : undefined
      group.static = true
      const children = group.children
      group.children = bucket.leaves
      try {
        renderer.drawingPipeline.project(group, camera, 0, list, items[0]!.clippingContext)
      } finally {
        group.children = children
      }
      if (capture) cache.recordMs += performance.now() - started
      cache.last = group
    }
    if (!cache.last) return
    let write = 0
    for (let i = 0; i < opaque.length; i++) {
      if (!cache.selected[i]) opaque[write++] = opaque[i]!
    }
    opaque.length = write
  }
}
