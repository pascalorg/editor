import {
  type BufferGeometry,
  type Camera,
  type Material,
  type Object3D,
  RenderObjectRefreshType,
  type RenderTarget,
} from 'three'
import { isActiveBeautyRenderHook } from '../lib/beauty-pass-hook'
import { extraCommands, type OpenPass } from './static-render-draw-commands'
import type { DrawRecord } from './static-render-draw-record'
import type { RenderImmutabilityController } from './static-render-immutability'
import type { Loose } from './static-render-programs'
import {
  type Clipping,
  type DrawGroup,
  hasCallbacks,
  isOpaque,
  RetainedItem,
  RetainedItems,
} from './static-render-retained-items'

export type DrawObserver = (
  object: Object3D,
  camera: Camera,
  geometry: BufferGeometry,
  material: Material,
  group: DrawGroup | null,
) => void

export type RetainedDrawStats = {
  enabled: boolean
  /** In the last frame, like the next three. */
  replayedDraws: number
  fallbackDraws: number
  fallbackReasons: Record<string, number>
  sharedRefreshes: number
  /** Since the start: frames that kept a draw, and frames that submitted a kept one. */
  captureFrames: number
  replayFrames: number
  lastFallbackReason: string
}

const observers = new WeakMap<object, DrawObserver>()

/**
 * Declares that `hook`, a render object function, only forwards the draw and then runs `observer`.
 * A draw that is submitted without the function still reports to the observer, in the same order.
 */
export function observeRetainedDraws<Hook extends object>(
  hook: Hook,
  observer: DrawObserver,
): Hook {
  observers.set(hook, observer)
  return hook
}

type Hook = (...args: any[]) => void

/** Overrides a method of `owner` until the returned function is called. */
function override(owner: Loose, key: string, make: (stock: Hook) => Hook): () => void {
  const previous = Object.getOwnPropertyDescriptor(owner, key)
  const hook = make(owner[key].bind(owner))
  owner[key] = hook
  return () => {
    // Someone who patched on top restores this hook later: it stays, but only forwards.
    if (owner[key] !== hook) return
    if (previous) Object.defineProperty(owner, key, previous)
    else delete owner[key]
  }
}

const wrapperOf = (owner: Loose, key: string): unknown =>
  Object.hasOwn(owner, key) ? owner[key] : null

function queryEnabled(): boolean {
  return new URLSearchParams(globalThis.location?.search ?? '').get('retainedDraw') !== '0'
}

/** Three's internals that the draws are submitted with. */
function supports(renderer: Loose): boolean {
  const { _bindings: bindings, _pipelines: pipelines, backend } = renderer
  const { drawingPipeline: pipeline } = renderer
  return !!(
    pipelines?.isReady &&
    bindings?.updateSharedForRender &&
    renderer._renderObjects &&
    renderer._renderObjectDirect &&
    pipeline?.project &&
    pipeline.pushRenderItem &&
    backend?.isWebGPUBackend &&
    backend.utils
  )
}

/** Why a draw goes back to Three when the input of its pass at the same place has changed. */
const PASS_REASONS = ['refreshed unseen', ...Array(4).fill('output format')]
PASS_REASONS.push(...Array(3).fill('lighting'))

const changedInput = (inputs: readonly unknown[], others: readonly unknown[]): number =>
  inputs.findIndex((input, i) => input !== others[i])

/**
 * Submits again the opaque draws of the beauty pass that need nothing.
 *
 * For each draw of each frame, Three pushes and sorts an item, looks its render object up, asks
 * whether to refresh it, compares the state of its pipeline and looks up each native object that it
 * binds. A draw that `_renderObjectDirect` has just made is kept here with everything those steps
 * depend on. As long as none of it changes, they can only lead to the same commands, which
 * `DrawCommands` encodes. Anything else takes Three's path, which stores the change, and the draw is
 * kept again after it.
 *
 * Three hooks, each as close to Three as what it replaces allows:
 * - `project` keeps the items of the opaque draws, see `RetainedItems`;
 * - `_renderObjects` goes through these items, without the functions around Three's own;
 * - `_renderObjectDirect` is where a draw that still went through them ends up.
 */
export class RetainedDraws {
  /** `?retainedDraw=0` leaves every draw to Three. */
  readonly enabled = queryEnabled()
  private active = false
  private target: RenderTarget | null = null
  private camera: Camera | null = null
  private renderer: Loose = {}
  private pipeline: Loose | null = null
  private restores: (() => void)[] = []
  private readonly items = new RetainedItems<DrawRecord>()

  /** What was around the draws before the viewer: it drops the empty ones, and names uploads. */
  private guard: object | null = null
  private wrapper: unknown = null
  private backendDraw: unknown = null

  /** The opaque pass being drawn, or null. */
  private context: Loose | null = null
  private scene: Object3D | null = null
  private lights: object | null = null
  /** Where to encode the draws, or null when each has to go through the backend. */
  private open: OpenPass | null = null
  /** The render that `pass` was read in. */
  private call = -1
  /** What Three compares for each draw and all of them share: one list for as long as it holds. */
  private pass: readonly unknown[] = []

  /** The draw on its way to Three, and what the last check of it with a material has found. */
  private item: RetainedItem<DrawRecord> | null = null
  private checked: Material | null = null
  private record: DrawRecord | null = null
  private reason = ''

  private captured = false
  private captureFrames = 0
  private replayFrames = 0
  private lastFallbackReason = ''

  constructor(private readonly controller: RenderImmutabilityController) {}

  attach(renderer: Loose): void {
    this.guard = renderer.getRenderObjectFunction?.() ?? null
    this.wrapper = wrapperOf(renderer, 'renderObject')
    this.backendDraw = renderer.backend?.draw
  }

  begin(renderer: Loose, target: RenderTarget, camera: Camera): void {
    if (!this.enabled || !supports(renderer)) return
    if (this.renderer !== renderer || this.pipeline !== renderer.drawingPipeline)
      this.install(renderer)
    this.target = target
    this.camera = camera
    this.active = !renderer.highPrecision && !(camera as Loose).isArrayCamera
  }

  end(): void {
    if (this.captured) this.captureFrames++
    if (this.active && this.controller.stats.replayedDraws) this.replayFrames++
    this.active = this.captured = false
    this.items.opaque = null
    this.closePass()
  }

  /** For a frame that keeps nothing: the last items would hold on to meshes that may be gone. */
  release(): void {
    this.items.clear()
  }

  dispose(): void {
    this.release()
    this.uninstall()
  }

  report(): RetainedDrawStats {
    const { enabled, captureFrames, replayFrames, lastFallbackReason } = this
    const { replayedDraws, fallbackDraws, fallbackReasons, sharedDraws } = this.controller.stats
    return {
      enabled,
      replayedDraws,
      fallbackDraws,
      fallbackReasons: { ...fallbackReasons },
      sharedRefreshes: sharedDraws,
      captureFrames,
      replayFrames,
      lastFallbackReason,
    }
  }

  /** Once per renderer: V8 slows down an object that gains and loses properties on every frame. */
  private install(renderer: Loose): void {
    this.uninstall()
    const { items } = this
    const { drawingPipeline: pipeline } = renderer
    this.renderer = renderer
    this.pipeline = pipeline
    this.restores = [
      override(pipeline, 'project', (stock) => (object, camera, groupOrder, list, clipping) => {
        if (this.active && object.isScene === true && this.ownsScene(camera))
          items.projectScene(pipeline, stock, object, camera, groupOrder, list, clipping)
        else stock(object, camera, groupOrder, list, clipping)
      }),
      override(renderer, '_renderObjects', (stock) => (list, camera, scene, lights, passId) => {
        // Every pass with this scene and this camera fills the same list.
        if (this.active && list === items.opaque && !passId && this.ownsPass(scene))
          this.renderItems(list, camera, scene, lights)
        else stock(list, camera, scene, lights, passId)
      }),
      override(
        renderer,
        '_renderObjectDirect',
        (stock) => (object, material, scene, camera, lights, group, clipping, passId) => {
          const { context } = this
          // A draw can start a render of its own.
          if (context !== null && context === renderer._currentRenderContext && !passId)
            this.renderDraw(stock, object, material, scene, camera, lights, group, clipping)
          else stock(object, material, scene, camera, lights, group, clipping, passId)
        },
      ),
    ]
  }

  private uninstall(): void {
    for (const restore of this.restores.reverse()) restore()
    this.restores = []
    this.renderer = {}
    this.pipeline = null
  }

  private ownsScene(camera: Camera): boolean {
    const { renderer } = this
    return (
      camera === this.camera &&
      renderer.getRenderTarget() === this.target &&
      renderer.sortObjects === true &&
      renderer._opaqueSort === null
    )
  }

  /** A bundle being recorded wants its own list of draws, and a compilation draws nothing. */
  private ownsPass(scene: Loose): boolean {
    const { renderer } = this
    return (
      renderer._currentRenderContext.renderTarget === this.target &&
      renderer._currentRenderBundle === null &&
      renderer._handleObjectFunction === renderer._renderObjectDirect &&
      !scene.overrideMaterial
    )
  }

  private openPass(scene: Object3D, lights: object): void {
    const { backend, _currentRenderContext: context } = this.renderer
    this.context = context
    this.scene = scene
    this.lights = lights
    // Occlusion queries start and stop between the draws, and a wrapper wants to see each of them.
    const plain = backend.draw === this.backendDraw && !(context.occlusionQueryCount > 0)
    this.open = plain ? backend.get(context) : null
    this.readPass()
  }

  private closePass(): void {
    this.context = this.scene = this.lights = this.open = null
    this.item = this.checked = this.record = null
  }

  private readPass(): void {
    const { context, controller, lights, scene } = this
    const { backend, contextNode, info, _nodes: nodes } = this.renderer
    const { utils } = backend
    this.call = info.calls
    const inputs = [
      controller.era,
      utils.getSampleCountRenderContext(context),
      utils.getCurrentColorSpace(context),
      utils.getCurrentColorFormat(context),
      utils.getCurrentDepthStencilFormat(context),
      nodes.getCacheKey(scene, lights),
      contextNode.id,
      contextNode.version,
    ]
    if (changedInput(inputs, this.pass) >= 0) this.pass = inputs
  }

  private renderItems(list: Loose[], camera: Camera, scene: Object3D, lights: object): void {
    const { renderer } = this
    const observer = this.observerOf(renderer._currentRenderObjectFunction, scene, camera)
    const { renderObject } = Object.getPrototypeOf(renderer)
    this.openPass(scene, lights)
    this.items.beginOrder()
    const { length } = list
    for (let i = 0; i < length; i++) {
      const item = list[i]!
      const { object, geometry, material, group, clippingContext } = item
      this.item = item instanceof RetainedItem ? item : null
      if (this.item) this.items.order(this.item)
      this.checked = null
      if (
        observer === undefined ||
        this.item === null ||
        this.check(material, camera, clippingContext)
      ) {
        renderer._currentRenderObjectFunction(
          object,
          scene,
          camera,
          geometry,
          material,
          group,
          lights,
          clippingContext,
          null,
        )
        continue
      }
      // Three's own method can still give a mesh another material, for its fade by distance, but
      // never a baked one.
      if (this.record!.fast) this.submit(this.record!, group)
      else
        renderObject.call(
          renderer,
          object,
          scene,
          camera,
          geometry,
          material,
          group,
          lights,
          clippingContext,
          null,
        )
      observer?.(object, camera, geometry, material, group)
    }
    this.items.endOrder()
    this.closePass()
  }

  /**
   * Who has to hear of the draws that skip `hook`: null for nobody, undefined when the hook may do
   * more than forward them.
   */
  private observerOf(hook: object, scene: Object3D, camera: Camera) {
    const { guard, renderer, target } = this
    if (wrapperOf(renderer, 'renderObject') !== this.wrapper) return undefined
    // The backend drops the same empty draws as the guard.
    if (hook === guard || hook === renderer.renderObject) return null
    const active = isActiveBeautyRenderHook(hook, scene, camera, target, guard)
    return active ? observers.get(hook) : undefined
  }

  private renderDraw(
    stock: Hook,
    object: Object3D,
    material: Material,
    scene: Object3D,
    camera: Camera,
    lights: object,
    group: DrawGroup | null,
    clipping: Clipping | null,
  ): void {
    const { controller, item } = this
    let reason = 'not kept'
    if (item?.object === object && lights === this.lights && isOpaque(material)) {
      reason = this.checked === material ? this.reason : this.check(material, camera, clipping)
      if (!reason) {
        this.submit(this.record!, group)
        return
      }
      controller.last = null
      stock(object, material, scene, camera, lights, group, clipping, null)
      reason = this.capture(item, material) || reason
    } else stock(object, material, scene, camera, lights, group, clipping, null)
    const { stats } = controller
    stats.fallbackDraws++
    stats.fallbackReasons[reason] = (stats.fallbackReasons[reason] ?? 0) + 1
    this.lastFallbackReason = reason
  }

  /** Looks for a draw of the item with `material` to submit. Returns why there is none, or nothing. */
  private check(material: Material, camera: Camera, clipping: Clipping | null): string {
    const record = this.find(this.item!.kept, material)
    this.checked = material
    this.record = record
    this.reason = record ? this.refusal(record, camera, clipping) : 'first draw'
    return this.reason
  }

  /** By the keys under which Three finds a render object. */
  private find(kept: readonly DrawRecord[], material: Material): DrawRecord | null {
    const { context, lights } = this
    for (const record of kept) {
      const { draw } = record
      if (draw.material === material && draw.lightsNode === lights && draw.context === context)
        return record
    }
    return null
  }

  /** Keeps the draw that Three has just made. Returns why it cannot be kept, or nothing. */
  private capture({ object, kept }: RetainedItem<DrawRecord>, material: Material): string {
    const { controller, renderer } = this
    const { last } = controller
    if (!last) return controller.unfit
    const { draw } = last
    if (draw.object !== object || this.find([last], material) === null) return 'another draw'
    const extra = extraCommands(draw)
    if (extra) return extra
    if (!renderer._pipelines.isReady(draw)) return 'pipeline not ready'
    if (this.call !== renderer.info.calls) this.readPass()
    last.keep(this.pass, renderer.backend)
    if (!kept.includes(last)) {
      const others = kept.filter((other) => !other.lost && other.draw !== draw)
      kept.splice(0, kept.length, ...others, last)
    }
    this.captured = true
    return ''
  }

  /**
   * Why the draw of `record` cannot be submitted as it is, or nothing. First what makes Three pick
   * another render object or pipeline, then what makes it refresh this one.
   */
  private refusal(record: DrawRecord, camera: Camera, clipping: Clipping | null): string {
    const { controller, renderer } = this
    const { draw, kept } = record
    if (record.lost) return record.lost
    if (kept === null) return 'first draw'
    if (this.call !== renderer.info.calls) this.readPass()
    if (record.pass !== this.pass) {
      const changed = changedInput(this.pass, record.pass)
      if (changed >= 0) return PASS_REASONS[changed]!
      record.pass = this.pass
    }
    if (draw.version !== draw.material.version) return 'material'
    if (hasCallbacks(draw.object)) return 'callbacks'
    if (clipping !== null && clipping.cacheKey !== draw.clippingContextCacheKey) return 'clipping'
    // The updates of the pass read it from the draw that runs them.
    draw.camera = camera
    return controller.stale(record, kept, renderer.info)
  }

  /** The end of `_renderObjectDirect`, with what can differ from one draw of a mesh to the next. */
  private submit(record: DrawRecord, group: DrawGroup | null): void {
    const { controller, open } = this
    const { backend, info, _nodes: nodes, _bindings: bindings } = this.renderer
    const { draw, program } = record
    const { drawRange } = draw.geometry
    draw.drawRange = drawRange
    draw.group = group
    this.checked = null
    controller.stats.replayedDraws++
    const shared = controller.idle(record) === RenderObjectRefreshType.SHARED
    const updates = shared && !program.alike
    if (updates) {
      nodes.updateBefore(draw)
      nodes.updateForRender(draw)
    }
    if (shared) bindings.updateSharedForRender(draw)
    // The guard is around the draws of the backend too.
    if (open === null || drawRange.count === 0) backend.draw(draw, info)
    else record.kept!.commands.encode(open, info)
    if (updates) nodes.updateAfter(draw)
  }
}
