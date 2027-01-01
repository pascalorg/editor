import type { Object3D } from 'three'
import { heldReasons } from '../lib/scene-visibility'
import { COLOR_LAYERS } from './static-render-types'

/** Where `released-registry.ts` of the nodes package lists what its batches have handed back. */
const RELEASED_BATCH_SOURCES = '__releasedBatchSources'

/** Absent until a batch hands back its first source. */
export function releasedBatchSources(scene: Object3D): Set<Object3D> | undefined {
  return scene.userData[RELEASED_BATCH_SOURCES] as Set<Object3D> | undefined
}

const words = new Float32Array(10)
const bits = new Uint32Array(words.buffer)
function poseOf(object: Object3D): number {
  const { position, quaternion, scale } = object
  position.toArray(words, 0)
  quaternion.toArray(words, 3)
  scale.toArray(words, 7)
  let hash = 0
  for (let i = 0; i < bits.length; i++) hash = Math.imul(hash ^ bits[i]!, 0x01000193)
  return hash
}

type ModelGroup = {
  object: Object3D
  children: Object3D[]
  /** The `children` whose geometry the bake merged or pooled. */
  baked: Object3D[]
}

/**
 * What a bake must remember about meshes that change without a document edit. An item replaces its
 * model when its detail level switches, and leaves its batch until the camera rests: the bake holds
 * neither the new mesh nor, for a batched item, the old one.
 */
export class SliceSources {
  private readonly held: Object3D[] = []
  private readonly baked: Object3D[] = []
  private readonly groups: ModelGroup[] = []
  /** Every object the bake looked into, and where it stood. */
  private readonly placed: Object3D[] = []
  private readonly poses: number[] = []
  private itemDepth = 0

  /**
   * `followed` are the sources a batch has handed back and will take again. `followItems` adds
   * every item model, and `changedOnce` says that an item has had the storey baked again before.
   */
  constructor(
    private readonly followed?: ReadonlySet<Object3D>,
    private readonly followItems = false,
    private readonly changedOnce = false,
  ) {}

  /**
   * What the next bake of the same storey starts from. Items are batched, handed back and switched
   * in detail as the camera moves, and each time a merged one changed the storey was baked again.
   * Once a batch has taken one, or a second one has changed, the storey keeps them apart.
   */
  successor(followed?: ReadonlySet<Object3D>): SliceSources {
    const stale = this.isStale()
    const churns = stale && (this.changedOnce || this.lostToBatch())
    return new SliceSources(followed, this.followItems || churns, this.changedOnce || stale)
  }

  /** Whether `obj` must be baked so that its own state still shows and hides it. */
  follows(obj: Object3D): boolean {
    return (this.followItems && this.insideItem) || this.followed?.has(obj) === true
  }

  get insideItem(): boolean {
    return this.itemDepth > 0
  }

  /** Visits the children of `obj`. Below an item, notes which ones its next model would replace. */
  visitChildren(obj: Object3D, visit: (child: Object3D) => void): void {
    const isItem = obj.userData.itemModelSettled !== undefined
    if (isItem) this.itemDepth++
    this.placed.push(obj)
    this.poses.push(poseOf(obj))
    const group: ModelGroup | null =
      this.insideItem && !('isMesh' in obj)
        ? { object: obj, children: [...obj.children], baked: [] }
        : null
    if (group) this.groups.push(group)
    for (let i = 0; i < obj.children.length; i++) {
      const before = this.baked.length
      visit(obj.children[i]!)
      if (this.baked.length > before) group?.baked.push(obj.children[i]!)
    }
    if (isItem) this.itemDepth--
  }

  /** `obj` is off the color layers: a batch draws it, or a view hides it. */
  addHeld(obj: Object3D): void {
    if (heldReasons(obj)?.size) this.held.push(obj)
  }

  addBaked(obj: Object3D): void {
    if (this.insideItem && !heldReasons(obj)?.has('batched')) this.baked.push(obj)
  }

  /**
   * Whether baked geometry stands for a mesh that was replaced, or that a batch now draws too.
   * `allowReplaced` ignores the first: the old model stands where the new one is drawn.
   */
  isStale(allowReplaced = false): boolean {
    for (let i = 0; !allowReplaced && i < this.groups.length; i++) {
      const { object, baked } = this.groups[i]!
      for (let k = 0; k < baked.length; k++) if (baked[k]!.parent !== object) return true
    }
    return this.lostToBatch()
  }

  /** Whether anything baked stands elsewhere now. Reads them all: ask it only about an edited storey. */
  hasMoved(): boolean {
    return this.placed.some((object, i) => poseOf(object) !== this.poses[i])
  }

  private lostToBatch(): boolean {
    for (let i = 0; i < this.baked.length; i++) {
      if (heldReasons(this.baked[i]!)?.has('batched')) return true
    }
    return false
  }

  /**
   * Visits the objects that may now hold meshes to draw that the bake never captured. Those that
   * were only held are left out when their batch lists what it hands back.
   */
  forEachReleased(listed: boolean, visit: (root: Object3D) => void): void {
    for (let i = 0; !listed && i < this.held.length; i++) {
      if ((this.held[i]!.layers.mask & COLOR_LAYERS) !== 0) visit(this.held[i]!)
    }
    for (let i = 0; i < this.groups.length; i++) {
      const { object, children } = this.groups[i]!
      if (
        object.children.length !== children.length ||
        children.some((child, k) => object.children[k] !== child)
      ) {
        visit(object)
      }
    }
  }
}
