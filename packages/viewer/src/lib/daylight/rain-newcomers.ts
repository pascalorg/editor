import { BufferGeometry, type Camera, Material, Matrix4, Object3D, type Scene } from 'three'

import { LiveMaterials } from './live-materials'
import { splitAfter } from './rain-prewarm-view'

type Loose = Record<string, any>
type RenderObject = Loose

/** How often those that wait are looked at, in frames, and how many of them, in turns. */
const CHECK_EVERY = 4
const CHECK_AT_ONCE = 32
/** The same once all have been looked at from where the camera stands: only they can still move. */
const CHECK_STILL_EVERY = 60
/** And once the view has all it may change: some of it may have been taken away. */
const CHECK_FULL_EVERY = 300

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
  /** The view has all the materials that it may change. */
  private full = false
  /** Those that it has taken. The place of one that is disposed of is free again. */
  private readonly taken = new LiveMaterials(() => this.lookAgain())

  constructor(
    private readonly objects: Loose,
    private readonly nodeFrame: { frameId: number },
    private readonly scene: Scene,
    private readonly pass: { renderTarget: unknown },
    /** The materials that the rain has come to. */
    private readonly done: WeakSet<Material>,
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
    if (scene !== this.scene || context.renderTarget !== this.pass.renderTarget) return
    const { frameId } = this.nodeFrame
    const first = this.drawnIn.get(object) ?? frameId
    this.drawnIn.set(object, first)
    if (this.done.has(material)) return
    if (material.id <= this.since.material) {
      if (this.listed.has(material)) return
      // The others of its age only come into view.
      const { since } = this
      if (object.id <= since.object && geometry.id <= since.geometry && first === frameId) return
    }
    this.waiting.add(draw)
    this.lookAgain()
  }

  private lookAgain() {
    // A shader may take some frames.
    this.unseen = this.waiting.size + 4 * CHECK_AT_ONCE
    this.full = false
  }

  /** The rain has looked at the view with these draws, which may be `another` one. */
  list(draws: readonly RenderObject[], another: boolean) {
    for (const { material } of draws) this.listed.add(material)
    if (another) this.taken.clear()
    this.full = false
  }

  /** The material has been disposed of. If it is drawn again, it is as a new one. */
  forget(material: Material) {
    this.listed.delete(material)
  }

  /** Once per frame. True when one of those that wait `isReady`; null is for one that never is. */
  isDue({ matrixWorld }: Camera, isReady: () => (draw: RenderObject) => boolean | null): boolean {
    if (!this.waiting.size) return false
    if (!this.eye.equals(matrixWorld)) {
      this.eye.copy(matrixWorld)
      this.unseen = this.waiting.size
    }
    const every = this.unseen > 0 ? CHECK_EVERY : CHECK_STILL_EVERY
    if (++this.sinceCheck < (this.full ? CHECK_FULL_EVERY : every)) return false
    this.sinceCheck = 0
    this.unseen -= CHECK_AT_ONCE
    const ready = isReady()
    for (const draw of [...this.waiting].slice(0, CHECK_AT_ONCE)) {
      const gone = !this.objects._renderObjects.has(draw) || this.done.has(draw.material)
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

  /** Those that the view still has room for, which holds `max` materials beside what it had. */
  pick<T extends { material: Material }>(
    candidates: T[],
    draws: readonly RenderObject[],
    max: number,
  ): T[] {
    const waiting = this.materials()
    const drawn = new Set(draws.map(({ material }) => material as Material))
    const held = [...this.taken].filter((one) => drawn.has(one) && !waiting.has(one)).length
    const [chosen, later] = splitAfter(candidates, Math.max(0, max - held))
    this.full = later.length > 0
    for (const { material } of chosen) this.taken.add(material)
    return chosen
  }

  /** Of those picked only these can be compiled. They wait on if the camera goes from them. */
  settle(compiling: readonly { material: Material }[]) {
    const kept = new Set(compiling.map(({ material }) => material))
    for (const draw of this.waiting)
      if (this.taken.has(draw.material) && !kept.has(draw.material)) this.waiting.delete(draw)
  }

  release() {
    this.unwatch()
    this.waiting.clear()
    this.taken.clear()
  }
}
