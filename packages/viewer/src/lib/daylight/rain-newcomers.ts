import { BufferGeometry, type Camera, Material, Matrix4, Object3D, type Scene } from 'three'

type Loose = Record<string, any>
type RenderObject = Loose

/** How often those that wait are looked at, in frames, and how many of them, in turns. */
const CHECK_EVERY = 4
const CHECK_AT_ONCE = 32
/** The same once all have been looked at from where the camera stands: only they can still move. */
const CHECK_STILL_EVERY = 60

/**
 * The draws that came with something built since the rain began, such as the pane of a door that has
 * swung. Each waits from its first draw until the rain has come to its material, however long it is
 * out of view meanwhile. Three makes a render object for a first draw, so nothing has to be searched
 * for, and a rain in which nothing is built costs nothing here.
 */
export class RainNewcomers {
  /** In the order of their first draws. */
  readonly waiting = new Set<RenderObject>()
  /** What is numbered higher was made since. */
  private readonly since = {
    object: new Object3D().id,
    geometry: new BufferGeometry().id,
    material: new Material().id,
  }
  /** The frame of the first draw of each object: another material later on is a change of it. */
  private readonly drawnIn = new WeakMap<object, number>()
  /** The materials there were when a view was listed. Most of them stay dry. */
  private readonly listed = new WeakSet<Material>()
  private readonly unwatch: () => void
  private sinceCheck = 0
  /** So many are left to look at from here. */
  private unseen = 0
  private readonly eye = new Matrix4()
  /** Nothing more is taken from this view, until something else comes. */
  private full = false

  constructor(
    private readonly objects: Loose,
    private readonly nodeFrame: { frameId: number },
    private readonly scene: Scene,
    private readonly target: () => unknown,
    /** Whether the rain has come to a material. */
    private readonly isDone: (material: Material) => boolean,
  ) {
    for (const { object } of objects._renderObjects as Set<RenderObject>)
      this.drawnIn.set(object, -1)
    const stock = objects.createRenderObject
    const own = Object.hasOwn(objects, 'createRenderObject')
    let watching = true
    const watch = (...args: unknown[]) => {
      const draw = stock.apply(objects, args)
      if (watching) this.meet(draw)
      return draw
    }
    objects.createRenderObject = watch
    this.unwatch = () => {
      watching = false
      // Whoever has wrapped it since still calls it.
      if (objects.createRenderObject !== watch) return
      if (own) objects.createRenderObject = stock
      else delete objects.createRenderObject
    }
  }

  private meet(draw: RenderObject) {
    const { object, geometry, material, scene, context } = draw
    // Shadows and mirrors have their own, and the twins of a prewarm a world of their own.
    if (scene !== this.scene || context.renderTarget !== this.target()) return
    const { frameId } = this.nodeFrame
    const first = this.drawnIn.get(object) ?? frameId
    this.drawnIn.set(object, first)
    if (this.isDone(material)) return
    if (material.id <= this.since.material) {
      if (this.listed.has(material)) return
      // The others of its age only come into view.
      const { since } = this
      if (object.id <= since.object && geometry.id <= since.geometry && first === frameId) return
    }
    this.waiting.add(draw)
    // Its shader may take some frames.
    this.unseen = this.waiting.size + 4 * CHECK_AT_ONCE
    this.full = false
  }

  /** The rain has looked at the view with these draws. */
  list(draws: readonly RenderObject[]) {
    for (const { material } of draws) this.listed.add(material)
    this.full = false
  }

  /** Once per frame. True when one of those that wait `isReady`; null is for one that never is. */
  isDue({ matrixWorld }: Camera, isReady: () => (draw: RenderObject) => boolean | null): boolean {
    if (!this.waiting.size || this.full) return false
    if (!this.eye.equals(matrixWorld)) {
      this.eye.copy(matrixWorld)
      this.unseen = this.waiting.size
    }
    if (++this.sinceCheck < (this.unseen > 0 ? CHECK_EVERY : CHECK_STILL_EVERY)) return false
    this.sinceCheck = 0
    this.unseen -= CHECK_AT_ONCE
    const ready = isReady()
    for (const draw of [...this.waiting].slice(0, CHECK_AT_ONCE)) {
      const gone = !this.objects._renderObjects.has(draw) || this.isDone(draw.material)
      const now = gone ? null : ready(draw)
      if (now) return true
      this.waiting.delete(draw)
      if (now === false) this.waiting.add(draw)
    }
    return false
  }

  materials(): Set<Material> {
    return new Set([...this.waiting].map(({ material }) => material))
  }

  settle(isSettled: (draw: RenderObject) => boolean) {
    for (const draw of this.waiting) if (isSettled(draw)) this.waiting.delete(draw)
  }

  /** The view has all the materials that it may change. */
  stop() {
    this.full = true
  }

  release() {
    this.unwatch()
    this.waiting.clear()
  }
}
