import { Box3, type Intersection, Matrix4, type Mesh, type Raycaster, type Vector3 } from 'three'
import { acceleratedRaycast } from 'three-mesh-bvh'

type Placement<T> = { source: T; matrix: Matrix4 }
type Tree<T> = { bounds: Box3 } & (
  | { left: Tree<T>; right: Tree<T> }
  | Placement<T>
  | { template: CollisionIndex<T>; matrix: Matrix4; inverse: Matrix4 }
)

/**
 * Incremental AABB tree. Merge equal-height siblings on insertion, so a sorted
 * stack of storeys never degenerates into a linear chain or needs a final sort.
 * Physical copies hold one transform and share their prototype's entire tree.
 */
export class CollisionIndex<T> {
  readonly bounds = new Box3()
  private readonly roots: (Tree<T> | undefined)[] = []

  add(bounds: Box3, source: T, matrix: Matrix4): void {
    this.insert({ bounds, source, matrix })
  }

  place(template: CollisionIndex<T>, matrix: Matrix4): void {
    if (template.bounds.isEmpty() || matrix.determinant() === 0) return
    this.insert({
      bounds: template.bounds.clone().applyMatrix4(matrix),
      template,
      matrix,
      inverse: matrix.clone().invert(),
    })
  }

  private insert(node: Tree<T>): void {
    this.bounds.union(node.bounds)
    let depth = 0
    while (this.roots[depth]) {
      const left = this.roots[depth]!
      this.roots[depth++] = undefined
      node = { bounds: left.bounds.clone().union(node.bounds), left, right: node }
    }
    this.roots[depth] = node
  }

  *query(box: Box3): Generator<Placement<T>> {
    const stack = this.roots.slice()
    while (stack.length) {
      const node = stack.pop()
      if (!node?.bounds.intersectsBox(box)) continue
      if ('left' in node) {
        if (node.left.bounds.max.y > node.right.bounds.max.y) stack.push(node.right, node.left)
        else stack.push(node.left, node.right)
      } else if ('template' in node) {
        const local = box.clone().applyMatrix4(node.inverse)
        for (const hit of node.template.query(local)) {
          yield {
            source: hit.source,
            matrix: new Matrix4().multiplyMatrices(node.matrix, hit.matrix),
          }
        }
      } else yield node
    }
  }
}

// The controller caches its fallback ray list separately from the mutable
// shapecast list. Reject out-of-range storeys before entering their BVHs.
// Arbitrary tilted instances and spawn-column rays keep full support.
export function walkColliderRaycast(this: Mesh, caster: Raycaster, hits: Intersection[]) {
  const box = this.geometry.boundingBox
  const e = this.matrixWorld.elements
  if (box && caster.ray.direction.y === -1 && e[1] === 0 && e[9] === 0 && e[5] > 0) {
    const y = caster.ray.origin.y - e[13]
    if (box.min.y * e[5] > y - caster.near || box.max.y * e[5] < y - caster.far) return
  }
  acceleratedRaycast.call(this, caster, hits)
}

const EYE_BAND = 4
type Candidate = { mesh: Mesh; bounds: Box3; order: number; moving: boolean }

/**
 * The streaming tree also serves spawn columns and arbitrary support requests.
 * This second index covers one published snapshot including all shaft landings.
 * Expand at insertion so a tick only visits one bucket, in solver tie-break order.
 */
export class WalkCollisionIndex {
  readonly meshes: Mesh[]
  private readonly bands = new Map<number, Candidate[]>()
  private readonly unbounded: Candidate[] = []

  /**
   * `source` is the whole snapshot. BVHEcctrl takes its fallback ray list from it on publication, so
   * that a later change of height cannot lose support.
   */
  constructor(readonly source: readonly Mesh[]) {
    this.meshes = source.slice()
    for (let order = 0; order < source.length; order++) {
      const mesh = source[order]!
      const data = mesh.userData
      const moving = !!(data.doorLeafSignature || data.dynamic)
      const bounds = new Box3()
      if (mesh.geometry.boundingBox)
        bounds.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld)
      const entry = { mesh, bounds, order, moving }
      const first = Math.floor((bounds.min.y - EYE_BAND) / EYE_BAND)
      const last = Math.floor((bounds.max.y + EYE_BAND) / EYE_BAND)
      // Landing leaves only slide along local X. A tilted shaft, moving cab,
      // animated opening or very tall mesh goes through the small loose list.
      const fixedY = !moving || (data.levelId && mesh.matrixWorld.elements[1] === 0)
      if (
        !fixedY ||
        bounds.isEmpty() ||
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        last - first > 64
      ) {
        this.unbounded.push(entry)
        continue
      }
      for (let i = first; i <= last; i++) {
        let band = this.bands.get(i)
        if (!band) {
          band = []
          this.bands.set(i, band)
        }
        band.push(entry)
      }
    }
  }

  select(position: Vector3, eyeOffset: number, reach = 2): Mesh[] {
    const { x, z } = position
    const y = position.y + eyeOffset
    const band = this.bands.get(Math.floor(y / EYE_BAND))
    let i = 0
    let j = 0
    let count = 0
    while (i < (band?.length ?? 0) || j < this.unbounded.length) {
      const fixed = band?.[i]
      const loose = this.unbounded[j]
      const entry =
        !loose || (fixed && fixed.order < loose.order) ? band![i++]! : this.unbounded[j++]!
      const { mesh, bounds } = entry
      if (!mesh.visible) continue
      if (entry.moving && mesh.geometry.boundingBox)
        bounds.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld)
      const { min, max } = bounds
      if (
        !bounds.isEmpty() &&
        (max.y < y - EYE_BAND ||
          min.y > y + EYE_BAND ||
          max.x < x - reach ||
          min.x > x + reach ||
          max.z < z - reach ||
          min.z > z + reach)
      )
        continue
      this.meshes[count++] = mesh
    }
    this.meshes.length = count
    return this.meshes
  }
}
