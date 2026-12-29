import type { AnyNode, ItemNode } from '@pascal-app/core/schema'
import { type Camera, Euler, Frustum, Matrix4, Sphere, Vector3 } from 'three'

/**
 * What one waiting load is: the place itself or something in hand first, then by `sphere`. Loads
 * of one `file` cost one download, so they share a turn.
 */
export type LoadSubject = { first?: boolean; sphere?: Sphere | null; file?: string; id?: string }

const TURN_COS = Math.cos((10 * Math.PI) / 180)
const STEP_SQ = 2.5 ** 2
const projection = new Matrix4()
const eye = new Vector3()

/** Higher loads sooner: first subjects, then what is in view, then the rest, each by footprint. */
export class CameraLoadView {
  private readonly frustum = new Frustum()
  private readonly eye = new Vector3()

  constructor(camera?: Camera) {
    if (camera) this.set(camera)
  }

  set(camera: Camera): this {
    projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    this.frustum.setFromProjectionMatrix(projection, camera.coordinateSystem, camera.reversedDepth)
    this.eye.setFromMatrixPosition(camera.matrixWorld)
    return this
  }

  sees(sphere: Sphere): boolean {
    return this.frustum.intersectsSphere(sphere)
  }

  score({ first, sphere }: LoadSubject): number {
    if (first) return Infinity
    if (!sphere) return 0
    // A footprint never reaches 1000: the largest item is some 100 m and distance stops at 1 m.
    const footprint = Math.min(sphere.radius / Math.max(sphere.center.distanceTo(this.eye), 1), 999)
    return footprint + (this.sees(sphere) ? 1000 : 0)
  }
}

/** Orders a queue for the camera, and only again once the camera or the queue has changed. */
export class CameraLoadOrder<T> {
  private readonly view = new CameraLoadView()
  private readonly pose = new Matrix4().makeScale(0, 0, 0)
  private readonly lens = new Matrix4().makeScale(0, 0, 0)
  private revision = Number.NaN

  /** `undefined` while the order given last still holds. */
  next(
    waiting: Iterable<T>,
    revision: number,
    camera: Camera,
    describe: (entry: T) => LoadSubject,
  ): T[] | undefined {
    if (revision === this.revision && !this.moved(camera)) return
    this.revision = revision
    this.pose.copy(camera.matrixWorld)
    this.lens.copy(camera.projectionMatrix)
    this.view.set(camera)
    return Array.from(waiting, (entry) => ({ entry, score: this.view.score(describe(entry)) }))
      .sort((a, b) => (a.score === b.score ? 0 : b.score - a.score))
      .map(({ entry }) => entry)
  }

  private moved(camera: Camera): boolean {
    const a = this.pose.elements,
      b = camera.matrixWorld.elements
    return (
      (a[12]! - b[12]!) ** 2 + (a[13]! - b[13]!) ** 2 + (a[14]! - b[14]!) ** 2 > STEP_SQ ||
      a[8]! * b[8]! + a[9]! * b[9]! + a[10]! * b[10]! < TURN_COS ||
      !this.lens.equals(camera.projectionMatrix)
    )
  }
}

/**
 * Hands loads their turn, only so many at a time, picking the one the camera needs most each time: a
 * burst of downloads would share the line, and what matters most would land with the last.
 * Few full models start while first meshes are still arriving: those draw the scene.
 */
export class CameraLoadQueue {
  camera?: Camera
  private readonly waiting = new Map<() => void, LoadSubject>()
  /** Every load asked for whose result is not shown yet. */
  private readonly unshown = new Set<LoadSubject>()
  private readonly view = new CameraLoadView()
  private readonly landed: (() => void)[] = []
  /** The turns under way, by file, with how many loads share each. */
  private readonly running = new Map<string | (() => void), number>()
  private silhouettes = 0
  private reveal?: ReturnType<typeof setTimeout>

  constructor(
    private readonly limit = 16,
    private readonly limitWhileFilling = 2,
    private readonly revealMs = 1000,
  ) {}

  /** Counts a silhouette on its way, until the returned function is called. */
  expectSilhouette(): () => void {
    this.silhouettes++
    let done = false
    return () => {
      if (done) return
      done = true
      this.silhouettes--
      this.pump()
    }
  }

  /** `requestItem` for something already placed in the world. */
  request(subject: LoadSubject, start: () => void): (show?: () => void) => void {
    const run = () => start()
    const turn = subject.file ?? run
    let done = false
    this.waiting.set(run, subject)
    this.unshown.add(subject)
    // Loads asked for together compete with each other, whatever the order they were asked in.
    queueMicrotask(() => this.pump())
    return (show) => {
      if (!show) this.unshown.delete(subject)
      else
        this.landed.push(() => {
          this.unshown.delete(subject)
          show()
        })
      if (!done) {
        done = true
        if (!this.waiting.delete(run)) {
          const sharing = this.running.get(turn)! - 1
          if (sharing) this.running.set(turn, sharing)
          else this.running.delete(turn)
        }
        this.pump()
      }
      if (!this.running.size) this.showLanded()
      else if (this.landed.length)
        this.reveal ??= setTimeout(() => this.showLanded(), this.revealMs)
    }
  }

  /**
   * Calls `start` when its turn comes. The returned function ends the turn, or leaves the queue;
   * `show` then runs with the other models that landed, since each change to the scene is costly.
   */
  requestItem(node: ItemNode, parent: Matrix4 | undefined, start: () => void, file?: string) {
    return this.request({ sphere: itemLoadSphere(node, parent), file, id: node.id }, start)
  }

  /** The items in view, at least `pixels` tall there, whose load is not shown yet. */
  unshownInView(pixels: number, height: number): string[] {
    const { camera } = this
    if (!camera || !this.unshown.size) return []
    this.view.set(camera)
    return [...this.unshown].flatMap(({ id, sphere }) =>
      id && sphere && this.view.sees(sphere) && spherePixels(sphere, camera, height) >= pixels
        ? [id]
        : [],
    )
  }

  /** How tall an item stands on screen at most, whichever way the camera looks. */
  pixelsOf(node: ItemNode, parent: Matrix4 | undefined, camera: Camera, height: number): number {
    return spherePixels(itemLoadSphere(node, parent), camera, height)
  }

  private showLanded(): void {
    clearTimeout(this.reveal)
    this.reveal = undefined
    for (const show of this.landed.splice(0)) show()
  }

  private pump(): void {
    for (const [run, { file }] of this.waiting) if (this.running.has(file ?? run)) this.start(run)
    if (this.camera) this.view.set(this.camera)
    const limit = this.silhouettes ? this.limitWhileFilling : this.limit
    while (this.running.size < limit && this.waiting.size) {
      let next: (() => void) | undefined
      let best = -1
      for (const [run, subject] of this.waiting) {
        const score = this.camera ? this.view.score(subject) : 0
        if (score > best) {
          best = score
          next = run
        }
      }
      const { file } = this.waiting.get(next!)!
      this.start(next!)
      if (file)
        for (const [run, subject] of this.waiting) if (subject.file === file) this.start(run)
    }
  }

  private start(run: () => void): void {
    const turn = this.waiting.get(run)!.file ?? run
    this.waiting.delete(run)
    this.running.set(turn, (this.running.get(turn) ?? 0) + 1)
    run()
  }
}

function spherePixels({ center, radius }: Sphere, camera: Camera, height: number): number {
  const size = radius * camera.projectionMatrix.elements[5]! * height
  if (!('isPerspectiveCamera' in camera)) return size
  return size / Math.max(center.distanceTo(eye.setFromMatrixPosition(camera.matrixWorld)), 0.1)
}

const extents = new WeakMap<AnyNode, Sphere>()

/** An item's own sphere in its parent's frame, from its measured bounds or its stated size. */
function itemExtent(node: ItemNode): Sphere {
  const known = extents.get(node)
  if (known) return known
  const bounds = node.source?.manifest.bounds ?? node.asset.visualLods?.bounds
  const [width, height, depth] = node.asset.dimensions ?? [1, 1, 1]
  const min = new Vector3(...(bounds?.min ?? [-width / 2, 0, -depth / 2]))
  const max = new Vector3(...(bounds?.max ?? [width / 2, height, depth / 2]))
  const scale = new Vector3(...node.scale).multiply(eye.set(...(node.asset.scale ?? [1, 1, 1])))
  const radius = max.clone().sub(min).multiply(scale).length() / 2
  const center = min.add(max).multiplyScalar(0.5).multiply(scale)
  center.add(new Vector3(...(node.asset.offset ?? [0, 0, 0])))
  center.applyEuler(new Euler(...node.rotation)).add(eye.set(...node.position))
  const sphere = new Sphere(center, radius)
  extents.set(node, sphere)
  return sphere
}

/** Where an item is, near enough to rank its load: `parent` is the frame it stands in. */
export function itemLoadSphere(node: ItemNode, parent?: Matrix4): Sphere {
  const sphere = itemExtent(node).clone()
  return parent ? sphere.applyMatrix4(parent) : sphere
}
