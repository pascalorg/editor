// Only one index may observe a scene, and observed objects must own their Layers.
// Insertions without childadded are not observed: call register(subtree) afterward.
// Observe Layers replacement directly so preparing an empty layer never scans another layer. A plain
// container draws nothing, so replacing its Layers is only noticed by register(container).
import { type Camera, Color, type Material, Object3D, type Scene, Vector2 } from 'three'
import { type NodeFrame, PassNode } from 'three/webgpu'

// A culling hook only filters existing draws. Unlike general scene callbacks,
// it cannot populate an empty layer. Check both identities on every pass so
// installing even one application callback restores the ordinary render path.
const cullingHooks = new WeakMap<Scene, Pick<Scene, 'onBeforeRender' | 'onAfterRender'>>()

/** Whether every callback installed on `scene` now only filters draws. True without callbacks. */
export function onlyCullingHooks(scene: Scene): boolean {
  const hooks = cullingHooks.get(scene) ?? Object3D.prototype
  return (
    hooks.onBeforeRender === scene.onBeforeRender && hooks.onAfterRender === scene.onAfterRender
  )
}

/**
 * Declares the callbacks just installed on `scene` to be draw filters. Valid only over callbacks
 * {@link onlyCullingHooks} held for: a filter around an application callback still runs it. The
 * returned function gives back the declaration this one covered.
 */
export function trackCullingHooks(scene: Scene): () => void {
  const covered = cullingHooks.get(scene)
  const { onBeforeRender, onAfterRender } = scene
  cullingHooks.set(scene, { onBeforeRender, onAfterRender })
  return () => {
    if (covered) cullingHooks.set(scene, covered)
    else cullingHooks.delete(scene)
  }
}

export function hasRenderCallbacks(source: Scene) {
  return (
    source.onBeforeRender !== Object3D.prototype.onBeforeRender ||
    source.onAfterRender !== Object3D.prototype.onAfterRender
  )
}

/**
 * Bumped on every observed mask change and child insertion or removal, so a per-frame walk can
 * tell when what is drawable may have changed (scene-matrices.ts). Only meaningful for scenes
 * with a live index ({@link isLayoutObserved}).
 */
let layoutRevision = 0
let layoutRevisionSuppressDepth = 0
const observedScenes = new WeakSet<Object3D>()
const liveOverlaysByScene = new WeakMap<Object3D, Set<Object3D>>()

/** Live `staticRenderLive` controls tracked under `scene` by `LayerPassIndex`, if observed. */
export function getLiveOverlays(scene: Object3D): ReadonlySet<Object3D> | undefined {
  return liveOverlaysByScene.get(scene)
}
/** The revision of the last change under each tracked root, and of the last one outside them all. */
const scopeRevisions = new WeakMap<Object3D, number>()
let unscopedRevision = 0

export function getLayoutRevision(): number {
  return layoutRevision
}

/** From now on, changes under `root` count for it alone in {@link getScopedLayoutRevision}. */
export function trackLayoutScope(root: Object3D): void {
  if (!scopeRevisions.has(root)) scopeRevisions.set(root, layoutRevision)
}

/**
 * The last layout revision that changed something under one of `roots`, or outside every tracked
 * root. A change to a root itself is outside it. An untracked root answers with the latest one.
 */
export function getScopedLayoutRevision(roots: readonly Object3D[]): number {
  let latest = unscopedRevision
  for (const root of roots) latest = Math.max(latest, scopeRevisions.get(root) ?? layoutRevision)
  return latest
}

/** `container` is the parent of what changed: a removed child no longer knows its own. */
function bumpLayout(container: Object3D | null): void {
  if (layoutRevisionSuppressDepth > 0) return
  layoutRevision++
  for (let node = container; node; node = node.parent) {
    if (!scopeRevisions.has(node)) continue
    scopeRevisions.set(node, layoutRevision)
    return
  }
  unscopedRevision = layoutRevision
}

/**
 * Prevents temporary pass-scoped visibility/layer toggles from bumping `layoutRevision`,
 * while keeping `LayerPassIndex` membership sets synchronized for the active pass.
 */
export function withSuppressedLayoutRevision<T>(fn: () => T): T {
  layoutRevisionSuppressDepth++
  try {
    return fn()
  } finally {
    layoutRevisionSuppressDepth--
  }
}

export function isLayoutObserved(scene: Object3D): boolean {
  return observedScenes.has(scene)
}

type ObservedNode = {
  index: LayerPassIndex
  object: Object3D
  layers: Object3D['layers']
  mask: number
  isCamera: boolean
  /** Whether `layers`, and `castShadow`, are accessors on the object itself. */
  observeLayers: boolean
  observeCaster: boolean
  casts: boolean
}

const observedByObject = new WeakMap<Object3D, ObservedNode>()
const observedByLayers = new WeakMap<Object3D['layers'], ObservedNode>()

/**
 * Turning a field into an accessor makes V8 give the object a hash table of its own, some 1.5 KB
 * that every later field read goes through. Half of a tower is groups, so only what draws, lights
 * or looks pays for it.
 */
function drawsItself(object: Object3D): boolean {
  return (
    'isMesh' in object ||
    'isLine' in object ||
    'isPoints' in object ||
    'isSprite' in object ||
    'isLight' in object ||
    'isCamera' in object
  )
}

function maskOwner(layers: Object3D['layers']) {
  return observedByLayers.get(layers)?.object
}

function sharedGetMask(this: Object3D['layers']): number {
  return observedByLayers.get(this)!.mask
}

function sharedSetMask(this: Object3D['layers'], value: number): void {
  const state = observedByLayers.get(this)
  if (!state || state.mask === value) return
  state.mask = value
  state.index.syncNode(state)
}

function sharedGetCastShadow(this: Object3D): boolean {
  return observedByObject.get(this)!.casts
}

function sharedSetCastShadow(this: Object3D, value: boolean): void {
  const state = observedByObject.get(this)
  if (!state) return
  if (value !== state.casts) bumpLayout(state.object.parent)
  state.casts = value
}

function sharedGetLayers(this: Object3D): Object3D['layers'] {
  return observedByObject.get(this)!.layers
}

function sharedSetLayers(this: Object3D, replacement: Object3D['layers']): void {
  const state = observedByObject.get(this)
  if (!state || replacement === state.layers) return
  if (maskOwner(replacement)) {
    throw new Error('LayerPassIndex requires one index per scene and unshared Layers')
  }
  const { index, object } = state
  index.unobserveNode(object)
  object.layers = replacement
  index.attachNode(object)
}

const MASK_ACCESSOR: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  get: sharedGetMask,
  set: sharedSetMask,
}

const CAST_SHADOW_ACCESSOR: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  get: sharedGetCastShadow,
  set: sharedSetCastShadow,
}

const LAYERS_ACCESSOR: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  get: sharedGetLayers,
  set: sharedSetLayers,
}

/** Swaps a field for its accessor or back. Its enumerability stays as its owner made it. */
function redefine(object: object, key: string, descriptor: PropertyDescriptor): void {
  const { enumerable } = Object.getOwnPropertyDescriptor(object, key)!
  const same = enumerable === descriptor.enumerable
  Object.defineProperty(object, key, same ? descriptor : { ...descriptor, enumerable })
}

const field = (value: unknown): PropertyDescriptor => ({
  configurable: true,
  enumerable: true,
  writable: true,
  value,
})

type RenderObject = Object3D & {
  material?: Material | Material[]
  isLight?: boolean
  castShadow: boolean
}

// Observe mask writes as well as child events: R3F's numeric `layers` prop calls
// Layers.set(), while imperative producers also use enable() and direct masks.
// Nothing on Object3D/Layers.prototype is patched, and detach restores the field.
// Accessors and child listeners are shared across all observed nodes to avoid
// allocating per-Object3D closures on large scenes.
export class LayerPassIndex {
  private readonly members = new Map<number, Set<Object3D>>()
  private readonly attached = new Map<Object3D, ObservedNode>()
  private readonly liveOverlays = new Set<Object3D>()

  private readonly onChildAdded = ({ child }: { child: Object3D }) => {
    this.attach(child)
  }

  private readonly onChildRemoved = (event: { child: Object3D; target?: Object3D }) => {
    this.detach(event.child, event.target ?? event.child.parent)
  }

  constructor(
    readonly source: Scene,
    layers: number[],
  ) {
    for (const layer of layers) this.members.set(1 << layer, new Set())
    try {
      this.attach(source)
      observedScenes.add(source)
      liveOverlaysByScene.set(source, this.liveOverlays)
    } catch (error) {
      this.dispose()
      throw error
    }
  }

  register(subtree: Object3D) {
    this.detach(subtree)
    for (let object: Object3D | null = subtree; object; object = object.parent) {
      if (object === this.source) {
        this.attach(subtree)
        return
      }
    }
  }

  /** @internal */
  syncNode(state: ObservedNode): void {
    if (!state.isCamera) bumpLayout(state.object.parent)
    const { mask, object } = state
    for (const [bit, members] of this.members) {
      if ((mask & bit) !== 0 && object !== this.source) members.add(object)
      else members.delete(object)
    }
  }

  /** @internal */
  attachNode(object: Object3D): void {
    this.attach(object)
  }

  /** @internal */
  unobserveNode(object: Object3D): void {
    const state = this.attached.get(object)
    if (!state) return
    const { layers, mask, casts } = state
    this.attached.delete(object)
    observedByLayers.delete(layers)
    observedByObject.delete(object)
    if (
      state.observeCaster &&
      Object.getOwnPropertyDescriptor(object, 'castShadow')?.get === sharedGetCastShadow
    ) {
      redefine(object, 'castShadow', field(casts))
    }
    if (
      state.observeLayers &&
      Object.getOwnPropertyDescriptor(object, 'layers')?.get === sharedGetLayers
    ) {
      redefine(object, 'layers', field(layers))
    }
    object.removeEventListener('childadded', this.onChildAdded)
    object.removeEventListener('childremoved', this.onChildRemoved)
    if (Object.getOwnPropertyDescriptor(layers, 'mask')?.get === sharedGetMask) {
      Object.defineProperty(layers, 'mask', field(mask))
    }
    for (const members of this.members.values()) members.delete(object)
    this.liveOverlays.delete(object)
  }

  private attach = (object: Object3D) => {
    if (this.attached.has(object)) return
    const layers = object.layers
    if (maskOwner(layers)) {
      throw new Error('LayerPassIndex requires one index per scene and unshared Layers')
    }
    const caster =
      'isMesh' in object ? Object.getOwnPropertyDescriptor(object, 'castShadow') : undefined
    const state: ObservedNode = {
      index: this,
      object,
      layers,
      mask: layers.mask,
      isCamera: 'isCamera' in object,
      observeLayers: drawsItself(object),
      observeCaster: Boolean(caster?.configurable && caster.writable),
      casts: object.castShadow,
    }
    this.attached.set(object, state)
    observedByLayers.set(layers, state)
    Object.defineProperty(layers, 'mask', MASK_ACCESSOR)
    if (state.observeLayers) {
      observedByObject.set(object, state)
      if (state.observeCaster) redefine(object, 'castShadow', CAST_SHADOW_ACCESSOR)
      redefine(object, 'layers', LAYERS_ACCESSOR)
    }
    object.addEventListener('childadded', this.onChildAdded)
    object.addEventListener('childremoved', this.onChildRemoved)
    this.syncNode(state)
    if (object !== this.source && object.userData.staticRenderLive === true) {
      this.liveOverlays.add(object)
    }
    for (const child of object.children) this.attach(child)
  }

  private detach(object: Object3D, container = object.parent) {
    bumpLayout(container)
    for (const child of object.children) this.detach(child, container)
    this.unobserveNode(object)
  }

  empty(layer: number, camera: Camera) {
    const members = this.members.get(1 << layer)!
    return members.size === 0 || (members.size === 1 && members.has(camera))
  }

  prepare(layer: number, roots: Object3D[]) {
    roots.length = 0
    const members = this.members.get(1 << layer)!
    let drawable = false
    let shadowLight = false
    for (const object of members) {
      let visible = object.visible
      let nested = false
      let root = object
      for (let parent = object.parent; parent; parent = parent.parent) {
        root = parent
        if (!parent.visible) visible = false
        if (members.has(parent)) nested = true
      }
      if (root !== this.source) {
        this.detach(root)
        continue
      }
      if (!visible) continue
      const { material, isLight, castShadow } = object as RenderObject
      if (material) {
        drawable ||= Array.isArray(material) ? material.some((m) => m.visible) : material.visible
      }
      shadowLight ||= isLight === true && castShadow
      if (!nested) roots.push(object)
    }
    // Keep source traversal order even when a producer switches layers after
    // mounting. Ancestors on this layer remain intact, retaining group order,
    // clipping and LOD behavior; layers do not inherit through other ancestors.
    roots.sort(compareSceneOrder)
    return { drawable, shadowLight }
  }

  dispose() {
    observedScenes.delete(this.source)
    liveOverlaysByScene.delete(this.source)
    for (const object of [...this.attached.keys()]) this.unobserveNode(object)
    this.attached.clear()
    this.liveOverlays.clear()
  }
}

function compareSceneOrder(a: Object3D, b: Object3D): number {
  const pathA: Object3D[] = []
  const pathB: Object3D[] = []
  for (let object: Object3D | null = a; object; object = object.parent) pathA.push(object)
  for (let object: Object3D | null = b; object; object = object.parent) pathB.push(object)
  let i = pathA.length - 1
  let j = pathB.length - 1
  while (i >= 0 && j >= 0 && pathA[i] === pathB[j]) {
    i--
    j--
  }
  const siblings = pathA[i + 1]!.children
  return siblings.indexOf(pathA[i]!) - siblings.indexOf(pathB[j]!)
}

/** Empty frames after which a layer gives its attachments back. A hover that flickers keeps them. */
export const LAYER_RELEASE_FRAMES = 120

/**
 * Draws one layer into a target of its own. The target has the size of the drawing buffer only while
 * the layer has something to draw. Before its first draw, and {@link LAYER_RELEASE_FRAMES} empty
 * frames after its last one, it is one clear pixel: the same samples everywhere as a clear target of
 * the full size, through the same pipelines.
 */
export class LayerPassNode extends PassNode {
  private readonly roots: Object3D[] = []
  private readonly clearColor = new Color()
  private readonly size = new Vector2()
  private needsClear = true
  private emptyFrames = LAYER_RELEASE_FRAMES

  constructor(
    private readonly index: LayerPassIndex,
    camera: Camera,
    private readonly layer: number,
    private readonly mainPass: PassNode,
  ) {
    super(PassNode.COLOR, index.source, camera)
    this.renderTarget.texture.name = 'PascalLayer'
    // A scene view, not cloned meshes: callbacks, environment, fog, materials,
    // skeletons and world matrices retain their original owners and values.
    this.scene = new Proxy(index.source, {
      get: (source, key) => {
        if (key === 'children') return this.roots
        if (key === 'matrixWorldAutoUpdate') return false
        return Reflect.get(source, key, source)
      },
    })
  }

  override dispose() {
    this.roots.length = 0
    super.dispose()
  }

  private get released() {
    return this.emptyFrames >= LAYER_RELEASE_FRAMES
  }

  override setSize(width: number, height: number) {
    // Not through `super`: its resolution scale would round one pixel down to none.
    if (this.released) this.renderTarget.setSize(1, 1)
    else super.setSize(width, height)
  }

  override updateBefore(frame: NodeFrame): undefined {
    // NodeFrame deduplicates FRAME updates. Make the dependency explicit rather
    // than relying on which composite expression the TSL builder visits first.
    frame.updateBeforeNode(this.mainPass)
    const { drawable, shadowLight } = this.index.prepare(this.layer, this.roots)
    const renderer = frame.renderer!
    const source = this.index.source
    const hasBackground =
      source.background !== null || ('backgroundNode' in source && source.backgroundNode != null)
    const hasSceneCallbacks = hasRenderCallbacks(source)
    const mayDraw = hasSceneCallbacks && !onlyCullingHooks(source)
    const needed = drawable || hasBackground
    // Without `project` there is no way to hold back what a callback adds, see `draw`.
    if (needed || (mayDraw && !renderer.drawingPipeline?.project)) this.emptyFrames = 0
    else if (!this.released) this.emptyFrames++
    if (needed || mayDraw) {
      this.needsClear = true
      const { released } = this
      if (this.draw(frame, hasSceneCallbacks, shadowLight, !needed)) {
        this.emptyFrames = 0
        if (released) {
          const late = this.index.prepare(this.layer, this.roots)
          this.draw(frame, hasSceneCallbacks, late.shadowLight, false)
        }
      }
      return
    }

    const outputTarget = renderer.getOutputRenderTarget()
    if (outputTarget && 'isXRRenderTarget' in outputTarget && outputTarget.isXRRenderTarget)
      this.size.set(outputTarget.width, outputTarget.height)
    else renderer.getDrawingBufferSize(this.size)
    const width = this.renderTarget.width
    const height = this.renderTarget.height
    this.setSize(this.size.x, this.size.y)
    if (width !== this.renderTarget.width || height !== this.renderTarget.height)
      this.needsClear = true
    if (!this.needsClear) return

    const target = renderer.getRenderTarget()
    const mrt = renderer.getMRT()
    renderer.getClearColor(this.clearColor)
    const alpha = renderer.getClearAlpha()
    try {
      renderer.setRenderTarget(this.renderTarget)
      renderer.setMRT(null)
      renderer.setClearColor(0x000000, 0)
      renderer.clear(true, true, true)
      this.needsClear = false
    } finally {
      renderer.setClearColor(this.clearColor, alpha)
      renderer.setRenderTarget(target)
      renderer.setMRT(mrt)
    }
  }

  /**
   * True when a scene callback gave an `empty` layer something to draw. A released target leaves
   * that out.
   */
  private draw(frame: NodeFrame, hasSceneCallbacks: boolean, shadowLight: boolean, empty: boolean) {
    const renderer = frame.renderer!
    const source = this.index.source
    // Shadows need all source casters; custom callbacks need the original
    // scene receiver and graph, including when they enable an empty layer.
    // When StaticRenderScene owns `source.children`, its scene callbacks only
    // cull `SCENE_LAYER` chunks — keep `this.roots` so overlays and zones stay visible.
    const root = this.scene
    if (shadowLight || (hasSceneCallbacks && !source.userData.__staticRenderActive))
      this.scene = source
    const pipeline = renderer.drawingPipeline
    const project = pipeline?.project
    // Renderer calls project after onBeforeRender. An occlusion callback still gets
    // its original scene and may add draws; check membership after it has returned.
    const skipEmptyTraversal = hasSceneCallbacks && empty && !!project
    const ownedProject = skipEmptyTraversal && Object.hasOwn(pipeline, 'project')
    let added = false
    if (skipEmptyTraversal) {
      pipeline.project = (...args) => {
        if (args[0] === this.scene && renderer.getRenderTarget() === this.renderTarget) {
          added = this.index.prepare(this.layer, []).drawable
          if (this.released) return
          if (args[1] === this.camera && this.index.empty(this.layer, this.camera)) return
        }
        project.apply(pipeline, args)
      }
    }
    try {
      if (this.scene !== source) {
        const updatedAncestors = new Set<Object3D>()
        const updateAncestor = (object: Object3D | null) => {
          if (!object || updatedAncestors.has(object)) return
          updateAncestor(object.parent)
          // Force world refreshes even when a manual local matrix is clean.
          object.matrixWorldNeedsUpdate = true
          object.updateWorldMatrix(false, false)
          updatedAncestors.add(object)
        }
        for (const root of this.roots) {
          updateAncestor(root.parent)
          root.updateMatrixWorld(true)
        }
      }
      super.updateBefore(frame)
    } finally {
      if (skipEmptyTraversal) {
        if (ownedProject) pipeline.project = project
        else Reflect.deleteProperty(pipeline, 'project')
      }
      this.scene = root
    }
    return added
  }
}
