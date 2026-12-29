import { Mesh, type Object3D } from 'three'
import { bindSurfaceDepth } from '../lib/surface-depth'
import type { BorrowedRun, DrawGroup, Item } from './render-bundles-types'

export function sameRange(a: DrawGroup, b: DrawGroup) {
  return a.start === b.start && a.count === b.count && a.materialIndex === b.materialIndex
}

/** Gives each material range of a mesh an object of its own, so it can be recorded like a mesh. */
export class DrawRanges {
  // One detached draw per range avoids aliasing RenderObjects across repeated materials.
  private readonly leaves = new WeakMap<Mesh, WeakMap<DrawGroup, BorrowedRun>>()
  private readonly ranges = new WeakMap<Object3D, BorrowedRun>()

  groupItem(item: Item, group: DrawGroup, tracked: boolean): Item {
    const { object, material } = item
    let leaves = this.leaves.get(object)
    if (!leaves) {
      leaves = new WeakMap()
      this.leaves.set(object, leaves)
    }
    let draw = leaves.get(group)
    if (!draw || !sameRange(draw.range, group)) {
      const leaf = new Mesh(object.geometry, material)
      leaf.frustumCulled = leaf.matrixAutoUpdate = false
      draw = { ...item, object: leaf, source: object, group, range: { ...group } }
      leaves.set(group, draw)
      this.ranges.set(leaf, draw)
    }
    const leaf = draw.object
    leaf.geometry = object.geometry
    leaf.material = material
    if (leaf.onBeforeRender === Mesh.prototype.onBeforeRender) bindSurfaceDepth(leaf, material)
    leaf.matrixWorld.copy(object.matrixWorld)
    leaf.layers.mask = object.layers.mask
    leaf.userData = object.userData
    leaf.receiveShadow = object.receiveShadow
    leaf.castShadow = object.castShadow
    draw.geometry = object.geometry
    draw.material = material
    draw.z = item.z
    draw.clippingContext = item.clippingContext
    draw.original = tracked ? undefined : item
    return draw
  }

  of(leaf: Object3D) {
    return this.ranges.get(leaf)
  }
}
