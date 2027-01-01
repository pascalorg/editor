import {
  type Camera,
  type InstancedMesh,
  type Object3D,
  RenderObjectRefreshType,
  type RenderTarget,
} from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import { applySurfaceDepth } from '../lib/surface-depth'
import { isSupportedThreeRevision } from '../lib/three-internals'
import { DrawRecord, ineligibleDraw, type KeptInputs } from './static-render-draw-record'
import {
  type Draw,
  dropInputs,
  type Loose,
  type NodeManager,
  Pair,
  ProgramCache,
  READS_VIEW,
  type RenderCounter,
  runUpdates,
  TracedFrame,
} from './static-render-programs'
import { type RetainedDrawStats, RetainedDraws } from './static-render-retained-draw'

export type EpochReason = 'pipeline' | 'pmrem' | 'gi' | 'lut' | 'environment' | 'engine'

let epoch = 0
let epochReason: EpochReason | '' = ''
let beautyTarget: WeakRef<RenderTarget> | null = null

/**
 * Refreshes every draw of the beauty pass once more. For a resource published, swapped or released
 * outside the draw's own state, never for the camera, the sun or an eased value: those are uniforms
 * of the render group (see `main-pass-uniforms.ts`).
 */
export function bumpRenderImmutabilityEpoch(reason: EpochReason): number {
  epochReason = reason
  return ++epoch
}

export function getRenderImmutabilityEpoch(): number {
  return epoch
}

export function setMainBeautyRenderTarget(target: RenderTarget | null): void {
  beautyTarget = target ? new WeakRef(target) : null
}

export function getMainBeautyRenderTarget(): RenderTarget | null {
  return beautyTarget?.deref() ?? null
}

/**
 * full: only the detected changes refresh a draw (the published viewer).
 * hybrid: the same, and what is being edited refreshes on every frame (the editor).
 */
export type ImmutabilityMode = 'full' | 'hybrid' | 'off'
export type ImmutabilityFrame = {
  mode?: ImmutabilityMode
  /** Stock refreshes for this frame (a capture, a frame the caller cannot vouch for). */
  bypass?: boolean
  /** No render bundle is recorded or replayed in this frame. */
  bundlesBypassed?: boolean
  globalLiveEdit?: boolean
  isLive?: (object: Object3D) => boolean
}
export type ImmutabilityStats = ReturnType<typeof emptyStats>

type ProbeWindow = {
  __pascalImmutability?: RenderImmutabilityController
  __pascalRetainedDraw?: () => RetainedDrawStats
}

function queryMode(): ImmutabilityMode | undefined {
  const value = new URLSearchParams(globalThis.location?.search ?? '').get('immutability')
  return value === 'full' || value === 'hybrid' || value === 'off' ? value : undefined
}

function emptyStats(mode: ImmutabilityMode) {
  return {
    mode,
    epoch,
    epochReason,
    noneDraws: 0,
    sharedDraws: 0,
    fullDraws: 0,
    bypassDraws: 0,
    /** Included in `fullDraws`. */
    ineligibleDraws: 0,
    /** Why the last draw refreshed in full, and the number of draws per reason in the frame. */
    lastReason: '',
    reasons: {} as Record<string, number>,
    /** Included in the draws above: submitted again by `RetainedDraws`, or left to Three. */
    replayedDraws: 0,
    fallbackDraws: 0,
    fallbackReasons: {} as Record<string, number>,
  }
}

/**
 * Skips Three's per-draw refresh in the beauty pass for a draw whose inputs have not changed.
 *
 * Three refreshes every node material in full on every frame: it runs the node updates and compares
 * and uploads the uniform buffers and textures of each draw. The camera only changes uniforms of
 * the shared render group, so one draw per group (SHARED) carries them, and the others need nothing
 * (NONE). `RetainedDraws` then spares those the rest of Three's work per draw.
 *
 * `begin` before the frame's render, `end` after it, with `RenderBundles` nested inside.
 */
export class RenderImmutabilityController {
  stats: ImmutabilityStats
  /** Moves when draws have refreshed unseen: no earlier record holds. */
  era = 0
  /** The record of the last draw, or null and why it has none. */
  last: DrawRecord | null = null
  unfit = ''
  private readonly forced = queryMode()
  private readonly frame = new TracedFrame()
  private readonly retained = new RetainedDraws(this)
  private readonly retainedStats = () => this.retained.report()
  private programs = new ProgramCache()
  private records = new WeakMap<Draw, DrawRecord>()
  /** Draws refreshed by these rules at least once. */
  private readonly followed = new WeakSet<Draw>()
  private renderer: object | null = null
  private restore: (() => void) | null = null
  private nodes!: NodeManager
  private edits: ImmutabilityFrame = {}

  constructor(private readonly defaultMode: ImmutabilityMode = 'full') {
    this.stats = emptyStats(this.forced ?? defaultMode)
  }

  /** Before anything else wraps the draws of `renderer`: what already does is known to only guard. */
  attach(renderer: WebGPURenderer): void {
    this.retained.attach(renderer)
    if (typeof window === 'undefined') return
    const host = window as ProbeWindow
    host.__pascalImmutability = this
    host.__pascalRetainedDraw = this.retainedStats
  }

  dispose(): void {
    this.end()
    this.retained.dispose()
    if (typeof window === 'undefined') return
    const host = window as ProbeWindow
    if (host.__pascalImmutability === this) delete host.__pascalImmutability
    if (host.__pascalRetainedDraw === this.retainedStats) delete host.__pascalRetainedDraw
  }

  begin(renderer: WebGPURenderer, inputs: ImmutabilityFrame = {}, camera?: Camera): void {
    this.end()
    const mode = this.forced ?? inputs.mode ?? this.defaultMode
    this.stats = emptyStats(mode)
    const internal = renderer as unknown as Loose
    const nodes: NodeManager | undefined = internal._nodes
    if (!nodes?.needsRefresh) return
    const stock =
      mode === 'off' ||
      inputs.bypass === true ||
      !isSupportedThreeRevision('static-render-immutability')
    // A stock frame refreshes behind the records' back.
    if (stock || this.renderer !== renderer) {
      this.records = new WeakMap()
      this.era++
      if (this.renderer !== renderer) this.programs = new ProgramCache()
      this.renderer = renderer
    }
    const previous = Object.getOwnPropertyDescriptor(nodes, 'needsRefresh')
    const original = nodes.needsRefresh
    const target = getMainBeautyRenderTarget()
    this.nodes = nodes
    this.edits = mode === 'hybrid' ? inputs : {}
    let active = true
    const hook = (draw: Draw): number => {
      if (!active) return original.call(nodes, draw)
      // Three sets it on recording and never clears it: without bundles, it is a leftover that
      // would also mislead Three's own observer. A new recording sets it again.
      if (inputs.bundlesBypassed && draw.bundle && !internal._currentRenderBundle)
        draw.bundle = null
      if (
        stock ||
        // Fails closed: without a declared beauty pass, no draw is known to use the twins.
        !target ||
        draw.context.renderTarget !== target ||
        draw.bundle != null ||
        internal._currentRenderBundle != null ||
        draw.camera?.isArrayCamera ||
        draw.scene?.overrideMaterial ||
        internal.highPrecision
      ) {
        this.forget(draw, 'bypass')
        this.stats.bypassDraws++
        // The observer has not followed the draw. A value that is back to what it remembers would
        // look unchanged: it starts over.
        if (this.followed.has(draw)) draw.getMonitor?.().renderObjects.delete(draw)
        return original.call(nodes, draw)
      }
      return this.decide(draw, internal)
    }
    Object.defineProperty(nodes, 'needsRefresh', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: hook,
    })
    this.restore = () => {
      active = false
      // Someone who patched on top restores this hook later: it stays, but only forwards.
      if (nodes.needsRefresh !== hook) return
      if (previous) Object.defineProperty(nodes, 'needsRefresh', previous)
      else delete (nodes as Partial<NodeManager>).needsRefresh
    }
    if (!stock && target && camera && inputs.bundlesBypassed)
      this.retained.begin(internal, target, camera)
    else this.retained.release()
  }

  end(): void {
    this.retained.end()
    this.restore?.()
    this.restore = null
    this.last = null
  }

  /** Three refreshes `draw` by its own rules this time. */
  private forget(draw: Draw, reason: string): void {
    this.last = null
    this.unfit = reason
    const record = this.records.get(draw)
    if (!record) return
    record.lost = reason
    this.records.delete(draw)
  }

  private follow(draw: Draw): void {
    if (this.followed.has(draw)) return
    this.followed.add(draw)
    const { onDispose } = draw
    draw.onDispose = () => {
      this.forget(draw, 'disposed')
      onDispose?.()
    }
  }

  private full(reason: string): number {
    const { stats } = this
    stats.fullDraws++
    stats.lastReason = reason
    stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1
    return RenderObjectRefreshType.FULL
  }

  private reject(draw: Draw, reason: string): number {
    this.forget(draw, reason)
    this.stats.ineligibleDraws++
    return this.full(reason)
  }

  private decide(draw: Draw, internal: Loose): number {
    const { nodes, edits, frame } = this
    const { object, material } = draw
    const known = this.records.get(draw)
    if (!known) this.follow(draw)
    const unfit = known?.fast ? '' : ineligibleDraw(draw)
    if (unfit) return this.reject(draw, unfit)

    const { renderId } = nodes.nodeFrame
    const state = draw.getNodeBuilderState()
    const same = known?.state === state
    let program = same ? known.program : null
    if (!program) {
      frame.frame = nodes.getNodeFrameForRender(draw)
      program = this.programs.of(state, draw, frame)
    }
    if (program.ineligible) return this.reject(draw, program.ineligible)
    if (program.renderId !== renderId) program.prepare(nodes, draw, renderId, internal.info)

    const pair = same ? known.pair : (program.pairs.get(material) ?? new Pair())
    if (pair.renderId < 0) program.pairs.set(material, pair)
    if (pair.renderId !== renderId) {
      this.applyBias(draw)
      frame.frame = nodes.getNodeFrameForRender(draw)
      pair.prepare(program, material, frame, renderId)
    }
    if (pair.live) return this.reject(draw, 'live texture')
    const live = !!(edits.globalLiveEdit || edits.isLive?.(object))
    let stale = known ? known.changed(epoch, program, pair) : 'first draw'
    // `demote` bumps the version of the program, so a fast draw still has no input of its own.
    if (known?.fast && !stale && !live) {
      this.last = known
      return this.idle(known)
    }

    frame.frame = nodes.getNodeFrameForRender(draw)
    if (runUpdates(program.byObject, frame) & READS_VIEW) program.demote(READS_VIEW)
    if (program.ineligible) {
      dropInputs()
      return this.reject(draw, program.ineligible)
    }

    const record = known ?? new DrawRecord(draw)
    if (!known) this.records.set(draw, record)
    // Every check runs, even once one has failed: each also stores the new value.
    record.store(epoch, state, program, pair)
    if (record.inputs.take()) stale ||= 'object inputs'
    const buffersChanged = record.takeBuffers()
    if (buffersChanged) stale ||= 'geometry'
    const moved = record.takeMatrix(object.matrixWorld.elements)

    // The velocity target compares with the previous transform, which only a refresh rolls over:
    // one more after the last move, or a stopped object keeps its last motion vector. A new record
    // may follow a move it did not see.
    const settling = record.settle
    const instances =
      (buffersChanged || stale === 'geometry') && (object as InstancedMesh).isInstancedMesh === true
    record.settle = live || (known ? moved || instances : !!internal.getMRT()?.has('velocity'))
    stale ||= moved ? 'moved' : live ? 'live edit' : settling ? 'settle' : ''
    const promised = object.userData.staticBakedMesh === true && !program.byObject.run.length
    record.fast = promised && !stale
    this.last = record
    if (!stale) return this.idle(record)
    record.kept = null
    this.sharerOf(record).sharedId = renderId
    return this.full(stale)
  }

  /**
   * Why the draw of `record` cannot be submitted as it was kept, or nothing. Stores no input: the
   * stock path that follows a refusal has to find the change too.
   */
  stale(record: DrawRecord, kept: KeptInputs, counter: RenderCounter): string {
    const { nodes, edits, frame } = this
    const { draw, program, pair } = record
    const { renderId } = nodes.nodeFrame
    if (program.renderId !== renderId) program.prepare(nodes, draw, renderId, counter)
    if (pair.renderId !== renderId) {
      this.applyBias(draw)
      frame.frame = nodes.getNodeFrameForRender(draw)
      pair.prepare(program, draw.material, frame, renderId)
    }
    if (edits.globalLiveEdit || edits.isLive?.(draw.object)) return 'live edit'
    // A program or a pair that these draws may no longer rely on has another version.
    const change = record.changed(epoch, program, pair) || record.differs(kept)
    if (change || !program.byObject.run.length) return change
    frame.frame = nodes.getNodeFrameForRender(draw)
    const reads = runUpdates(program.byObject, frame)
    return record.inputs.matches() && !(reads & READS_VIEW) ? '' : 'object inputs'
  }

  /**
   * What the callback of a finish does before each draw. A kept draw skips the callback, and other
   * cameras leave their own bias on the material: `Pair` compares it, so another kind of camera has
   * the pipeline replaced, and the same one finds what the draw was kept with.
   */
  private applyBias({ material, camera }: Draw): void {
    applySurfaceDepth(material, this.renderer!, camera)
  }

  /** The one for which the shared uniforms of a draw are refreshed once per render. */
  private sharerOf({ program, pair }: DrawRecord): { sharedId: number } {
    return this.retained.enabled && program.alike ? program : pair
  }

  /** The refresh of a draw with unchanged inputs: the shared uniforms, if it is their first draw. */
  idle(record: DrawRecord): number {
    const { nodes, stats } = this
    const { draw, program } = record
    const sharer = this.sharerOf(record)
    const { renderId } = nodes.nodeFrame
    if (sharer.sharedId !== renderId) {
      sharer.sharedId = renderId
      if (sharer !== program || program.sharePending(nodes, draw)) {
        stats.sharedDraws++
        return RenderObjectRefreshType.SHARED
      }
    }
    stats.noneDraws++
    return RenderObjectRefreshType.NONE
  }
}
