import {
  type BufferGeometry,
  type Camera,
  type InstancedMesh,
  type Layers,
  Line,
  type Material,
  type Matrix4,
  Mesh,
  Object3D,
  type Plane,
  Points,
} from 'three'
import { type ClippingGroup, StandardDrawingPipeline } from 'three/webgpu'
import { getLayoutRevision, isLayoutObserved } from '../lib/layer-pass'
import { runsForeignCallback } from '../lib/surface-depth'
import type { Loose } from './static-render-programs'

export type DrawGroup = BufferGeometry['groups'][number]
export type Clipping = { cacheKey: string; getGroupContext(group: Object3D): Clipping }
/** `StandardDrawingPipeline.project`, already bound to its pipeline. */
export type Project = (
  object: Object3D,
  camera: Camera,
  groupOrder: number,
  list: Loose,
  clipping: Clipping,
) => void

/** One of Three's render items, kept with its object instead of pooled. */
export class RetainedItem<Kept> {
  readonly id: number
  geometry!: BufferGeometry
  material!: Material
  groupOrder = 0
  renderOrder = 0
  z = 0
  group: DrawGroup | null = null
  clippingContext: Clipping | null = null
  /** The projection it was last seen in, and the sort. */
  turn = -1
  sortedTurn = -1

  constructor(
    readonly object: Object3D,
    /** What the owner of the items keeps with the object. */
    readonly kept: Kept[],
  ) {
    this.id = object.id
  }
}

const HOLDER = 0
const GROUP = 1
const DRAWN = 2
/** Lights, sprites, levels of detail, bundles: few enough to leave them to Three, children included. */
const OTHER = 3

/** What Three finds out on every visit by asking for up to nine properties, most of them absent. */
function kindOf(object: Loose): number {
  if (object.isBundleGroup) return OTHER
  if (object.isGroup) return GROUP
  if (object.isLOD || object.isLight || object.isSprite || object.isLineLoop) return OTHER
  return object.isMesh || object.isLine || object.isPoints ? DRAWN : HOLDER
}

/**
 * What is kept of an object from one projection to the next, with the references that a visit
 * follows. The index of the layers gives each object of the scene accessors of its own, and V8 then
 * looks up all its properties in a dictionary: the less is asked of the object, the better.
 */
class Slot<Kept> {
  readonly kind: number
  /** One for each opaque part drawn in one projection. */
  readonly items: RetainedItem<Kept>[] = []
  readonly kept: Kept[] = []
  /** The projection it was last visited in, and the place it had there. */
  turn = -1
  place = 0
  children!: readonly Object3D[]
  geometry!: BufferGeometry
  private matrixWorld: Matrix4 | null = null
  private elements!: readonly number[]
  /** The layout in which `layers` and `children` were read: the index announces another one. */
  layout = -1
  private layers!: Layers
  /** The index gives each mask a getter of its own: V8 calls it faster than it can look it up. */
  private getMask: (() => number) | undefined
  private readonly observed: boolean
  /** An instanced or batched mesh has one for all its instances. */
  private readonly ownSphere: boolean

  constructor(readonly object: Object3D) {
    this.kind = kindOf(object)
    this.observed = Object.getOwnPropertyDescriptor(object, 'layers')?.get !== undefined
    this.ownSphere = (object as Loose).boundingSphere !== undefined
  }

  get mask(): number {
    return this.getMask === undefined ? this.layers.mask : this.getMask.call(this.layers)
  }

  readLayout(revision: number): void {
    const { object } = this
    this.layers = object.layers
    this.children = object.children
    if (!this.observed) return
    this.getMask = Object.getOwnPropertyDescriptor(this.layers, 'mask')!.get
    // Nothing announces the changes of an object that has left the scene.
    this.layout = this.getMask ? revision : -1
  }

  readShape(): void {
    const { geometry, matrixWorld } = this.object as Mesh
    if (this.matrixWorld === matrixWorld && this.geometry === geometry) return
    this.geometry = geometry
    this.matrixWorld = matrixWorld
    this.elements = matrixWorld.elements
  }

  /**
   * `Frustum.intersectsObject`, down to the order of its operations. False as well when the
   * pipeline has to compute the sphere first.
   */
  isOutside(planes: Float64Array): boolean {
    const { geometry, elements: e } = this
    const sphere = this.ownSphere
      ? (this.object as InstancedMesh).boundingSphere
      : geometry.boundingSphere
    if (!sphere) return false
    const { x, y, z } = sphere.center
    const w = 1 / (e[3]! * x + e[7]! * y + e[11]! * z + e[15]!)
    const cx = (e[0]! * x + e[4]! * y + e[8]! * z + e[12]!) * w
    const cy = (e[1]! * x + e[5]! * y + e[9]! * z + e[13]!) * w
    const cz = (e[2]! * x + e[6]! * y + e[10]! * z + e[14]!) * w
    const scaleX = e[0]! * e[0]! + e[1]! * e[1]! + e[2]! * e[2]!
    const scaleY = e[4]! * e[4]! + e[5]! * e[5]! + e[6]! * e[6]!
    const scaleZ = e[8]! * e[8]! + e[9]! * e[9]! + e[10]! * e[10]!
    const reach = -(sphere.radius * Math.sqrt(Math.max(scaleX, scaleY, scaleZ)))
    for (let i = 0; i < planes.length; i += 4)
      if (planes[i]! * cx + planes[i + 1]! * cy + planes[i + 2]! * cz + planes[i + 3]! < reach)
        return true
    return false
  }

  /** The depth by which Three sorts the draws, from the center of the geometry in clip space. */
  depth(projection: readonly number[]): number {
    const { geometry, elements: e } = this
    if (geometry.boundingSphere === null) geometry.computeBoundingSphere()
    const { x, y, z } = geometry.boundingSphere!.center
    const cx = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!
    const cy = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!
    const cz = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!
    const cw = e[3]! * x + e[7]! * y + e[11]! * z + e[15]!
    return projection[2]! * cx + projection[6]! * cy + projection[10]! * cz + projection[14]! * cw
  }
}

/** Three's own rule for the opaque list. */
export function isOpaque(material: Loose): boolean {
  return !(
    material.transparent === true ||
    material.transmission > 0 ||
    material.transmissionNode?.isNode ||
    material.backdropNode?.isNode
  )
}

const { onAfterRender } = Object3D.prototype

/** Whether something else than the depth bias of a finish runs around the draw. */
export function hasCallbacks(object: Object3D): boolean {
  return object.onAfterRender !== onAfterRender || runsForeignCallback(object)
}

const { isCulled } = StandardDrawingPipeline.prototype
/** One and the same test: `Frustum.intersectsObject`. */
const SPHERE_TESTS = new Set([Mesh, Line, Points].map((type) => type.prototype.intersectsFrustum))

/** Whether the bounding sphere decides if the object is culled. It can have a test of its own. */
const isSphereTested = (object: Object3D): boolean =>
  object.frustumCulled && SPHERE_TESTS.has(object.intersectsFrustum)

/**
 * Projects a scene as Three does, with what it finds out about each object and the items of the
 * opaque draws kept from frame to frame.
 *
 * The culling test and the push of the pipeline still run, hooks included. Only an object that is
 * out of the view skips them: a hook on the test can hide more, not less. Three still sorts the
 * list, so the draws come in the same order. It gets them in the order of the last frame, which
 * leaves it almost nothing to do. Only the parts of one object can be equal for its sort, and these
 * always come one after the other.
 */
export class RetainedItems<Kept> {
  /** The opaque list of the last scene projected. */
  opaque: unknown[] | null = null
  /** Read by the hooks on the push, which take this for the render list. */
  camera!: Camera
  private readonly slots = new WeakMap<Object3D, Slot<Kept>>()
  /** The objects of the last projection, in the order of their visits, then those of this one. */
  private last: Slot<Kept>[] = []
  private visited: Slot<Kept>[] = []
  private cursor = 0
  private count = 0
  private turn = 0
  private layout = -1
  private mask = 0
  /** Those of the view, or none for a pipeline that culls in another way. */
  private planes = new Float64Array(0)
  private projection!: readonly number[]
  private pipeline: Loose | null = null
  private project!: Project
  private list!: Loose
  /** The object being drawn, or null when Three has to keep its items. */
  private slot: Slot<Kept> | null = null
  private used = 0
  private sortedTurn = 0
  private sortedCount = 0
  private readonly sorted: RetainedItem<Kept>[] = []
  /** Pushed in this turn, and not in the last sort. */
  private readonly fresh: RetainedItem<Kept>[] = []

  projectScene(
    pipeline: Loose,
    project: Project,
    scene: Object3D,
    camera: Camera,
    groupOrder: number,
    list: Loose,
    clipping: Clipping,
  ): void {
    if (this.pipeline !== pipeline) {
      this.pipeline = pipeline
      this.planes = new Float64Array(Object.getPrototypeOf(pipeline).isCulled === isCulled ? 24 : 0)
    }
    this.project = project
    this.list = list
    this.camera = camera
    this.mask = camera.layers.mask
    // An index that is taken down announces nothing, not even that: no layout is known then.
    this.layout = isLayoutObserved(scene) ? getLayoutRevision() : Number.NaN
    this.projection = pipeline._projScreenMatrix.elements
    const { sorted, fresh, last, visited, planes } = this
    if (planes.length)
      pipeline._frustum.planes.forEach(({ normal, constant }: Plane, i: number) => {
        planes.set([normal.x, normal.y, normal.z, constant], i * 4)
      })
    const opaque: unknown[] = list.opaque
    this.opaque = opaque
    this.cursor = this.count = 0
    fresh.length = 0
    const turn = ++this.turn
    if (scene.visible !== false) this.visit(scene.children, groupOrder, clipping)
    visited.length = this.count
    this.last = visited
    this.visited = last
    for (let i = 0; i < this.sortedCount; i++) if (sorted[i]!.turn === turn) opaque.push(sorted[i])
    for (const item of fresh) opaque.push(item)
  }

  /** Takes note of the order that Three has sorted the list in, item by item, until `endOrder`. */
  beginOrder(): void {
    this.sortedTurn++
    this.sortedCount = 0
  }

  order(item: RetainedItem<Kept>): void {
    item.sortedTurn = this.sortedTurn
    this.sorted[this.sortedCount++] = item
  }

  /** Lets go of what the list no longer has. */
  endOrder(): void {
    this.sorted.length = this.sortedCount
  }

  clear(): void {
    this.opaque = null
    this.last.length = this.visited.length = this.fresh.length = 0
    this.beginOrder()
    this.endOrder()
  }

  /** `StandardDrawingPipeline.project` for each of `children`. */
  private visit(children: readonly Object3D[], groupOrder: number, clipping: Clipping): void {
    const { turn, camera, layout, mask, planes, last, visited } = this
    const { length } = children
    for (let i = 0; i < length; i++) {
      const object = children[i]!
      if (object.visible === false) continue
      // Most of the scene is visited in the same order as in the last frame.
      let slot = last[this.cursor]
      if (slot !== undefined && slot.object === object) this.cursor++
      else slot = this.seek(object)
      if (slot.layout !== layout) slot.readLayout(layout)
      const again = slot.turn === turn
      slot.turn = turn
      slot.place = this.count
      visited[this.count++] = slot
      const { kind } = slot
      if (kind === OTHER) {
        this.project(object, camera, groupOrder, this.list, clipping)
        continue
      }
      let order = groupOrder
      let clips = clipping
      if (kind !== HOLDER && (slot.mask & mask) !== 0) {
        if (kind === GROUP) {
          order = object.renderOrder
          const { isClippingGroup, enabled } = object as ClippingGroup
          if (isClippingGroup && enabled) clips = clipping.getGroupContext(object)
        } else {
          slot.readShape()
          if (!(slot.isOutside(planes) && isSphereTested(object))) {
            this.slot = again ? null : slot
            this.draw(slot, object as Mesh, groupOrder, clipping)
          }
        }
      }
      if (slot.children.length !== 0) this.visit(slot.children, order, clips)
    }
  }

  private seek(object: Object3D): Slot<Kept> {
    let slot = this.slots.get(object)
    if (!slot) {
      slot = new Slot(object)
      this.slots.set(object, slot)
    } else if (slot.turn === this.turn - 1) this.cursor = slot.place + 1
    return slot
  }

  /** The part of `project` for what has a geometry. */
  private draw(slot: Slot<Kept>, object: Mesh, groupOrder: number, clipping: Clipping): void {
    const pipeline = this.pipeline!
    if (pipeline.isCulled(object, this.camera) !== false) return
    const { geometry } = slot
    const { material } = object
    const z = slot.depth(this.projection)
    this.used = 0
    if (!Array.isArray(material)) {
      if (material.visible)
        pipeline.pushRenderItem(this, object, geometry, material, groupOrder, z, null, clipping)
      return
    }
    for (const group of geometry.groups) {
      const part = material[group.materialIndex!]
      if (part?.visible)
        pipeline.pushRenderItem(this, object, geometry, part, groupOrder, z, group, clipping)
    }
  }

  /** Receives the push of a draw in the place of the render list. */
  push(
    object: Object3D,
    geometry: BufferGeometry,
    material: Material,
    groupOrder: number,
    z: number,
    group: DrawGroup | null,
    clipping: Clipping,
  ): void {
    const { slot } = this
    // Three counts the objects to test for occlusion as it takes their items.
    if (slot === null || !isOpaque(material) || (object as Loose).occlusionTest === true) {
      this.list.push(object, geometry, material, groupOrder, z, group, clipping)
      return
    }
    const { items } = slot
    let item = items[this.used]
    if (!item) items[this.used] = item = new RetainedItem(object, slot.kept)
    this.used++
    item.geometry = geometry
    item.material = material
    item.groupOrder = groupOrder
    item.renderOrder = object.renderOrder
    item.z = (this.camera as Loose).reversedDepth === true ? -z : z
    item.group = group
    item.clippingContext = clipping
    item.turn = this.turn
    if (item.sortedTurn !== this.sortedTurn) this.fresh.push(item)
  }
}
