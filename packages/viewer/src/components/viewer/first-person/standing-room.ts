import type { PlainMeshPart } from '@pascal-app/core/geometry'
import * as THREE from 'three'
import { ExtendedTriangle } from 'three-mesh-bvh'
import { copyBounds } from '../../../engine/compiler/compiled-bounds'
import type { RenderCompiler } from '../../../engine/compiler/render-compiler'
import { asBatch, isOnlyDrawn, type Solid, treeOf } from './drive-solids'

const V = () => new THREE.Vector3()

/** The capsule of somebody who stands, and whether a triangle of the world is in it. */
export function createStandingCapsule() {
  const axis = new THREE.Line3()
  const box = new THREE.Box3()
  const local = new THREE.Box3()
  const inverse = new THREE.Matrix4()
  const tri = new ExtendedTriangle()
  const [low, high, onTri, onAxis] = [V(), V(), V(), V()]
  const [partBox, partMatrix] = [new THREE.Box3(), new THREE.Matrix4()]
  let radius = 0

  /** Whether the corners of `tri`, put into the world, have a part in the capsule. */
  function meets(matrix: THREE.Matrix4) {
    const { a, b, c } = tri
    a.applyMatrix4(matrix)
    b.applyMatrix4(matrix)
    c.applyMatrix4(matrix)
    low.copy(a).min(b).min(c)
    high.copy(a).max(b).max(c)
    const { min, max } = box
    if (low.x > max.x || low.y > max.y || low.z > max.z) return false
    if (high.x < min.x || high.y < min.y || high.z < min.z) return false
    tri.needsUpdate = true
    return tri.closestPointToSegment(axis, onTri, onAxis) < radius
  }

  function meetsSolid(solid: Solid) {
    const { mesh, shape, world } = solid
    const batch = solid.one && asBatch(mesh)
    if (batch ? solid.one!.count < 3 : shape.triangles === 0) return false
    const tree = treeOf(solid)
    if (tree && world.determinant() !== 0) {
      local.copy(box).applyMatrix4(inverse.copy(world).invert())
      return tree.shapecast({
        intersectsBounds: (bounds) => bounds.intersectsBox(local),
        intersectsTriangle({ a, b, c }) {
          tri.a.copy(a)
          tri.b.copy(b)
          tri.c.copy(c)
          return meets(world)
        },
      })
    }
    const { index, attributes } = mesh.geometry
    const position = attributes.position!
    const total = (index ?? position).count
    const ranges = batch ? [{ start: solid.one!.start, count: solid.one!.count }] : shape.ranges
    const at = (i: number) => index?.getX(i) ?? i
    for (const { start, count } of ranges) {
      const end = Math.min(total, start + count)
      for (let i = start; i + 2 < end; i += 3) {
        tri.a.fromBufferAttribute(position, at(i))
        tri.b.fromBufferAttribute(position, at(i + 1))
        tri.c.fromBufferAttribute(position, at(i + 2))
        if (meets(world)) return true
      }
    }
    return false
  }

  function meetsPart({ positions, indices }: PlainMeshPart, matrix: THREE.Matrix4) {
    const count = indices ? indices.length : positions.length / 3
    const at = (i: number) => (indices ? indices[i]! : i) * 3
    for (let i = 0; i + 2 < count; i += 3) {
      tri.a.fromArray(positions, at(i))
      tri.b.fromArray(positions, at(i + 1))
      tri.c.fromArray(positions, at(i + 2))
      if (meets(matrix)) return true
    }
    return false
  }

  return {
    box,
    /** Puts it between the middles of its two ends. */
    set(bottom: THREE.Vector3, top: THREE.Vector3, r: number) {
      axis.set(bottom, top)
      radius = r
      box.makeEmpty().expandByPoint(bottom).expandByPoint(top).expandByScalar(r)
    },

    /** Whether a live mesh is in it, or the one of its instances that a solid stands for. */
    isIn: (solid: Solid) =>
      solid.box.intersectsBox(box) && !isOnlyDrawn(solid.mesh, solid) && meetsSolid(solid),

    /** Whether any of the compiled scene is in it, of the nodes that `counts` says stop a body. */
    hasCompiled(compiler: RenderCompiler, layers: THREE.Layers, counts: (id: string) => boolean) {
      compiler.root.updateWorldMatrix(true, false, true)
      for (const storey of compiler.storeys.values()) storey.updateWorldMatrix(false, false, true)
      for (const cell of compiler.cells.values()) {
        const storey = cell.group.parent
        if (!storey?.visible) continue
        const { matrixWorld } = storey
        if (!partBox.copy(cell.bounds).applyMatrix4(matrixWorld).intersectsBox(box)) continue
        for (const pageId of cell.pages) {
          const page = compiler.pages.get(pageId)!
          if (!partBox.copy(page.bounds).applyMatrix4(matrixWorld).intersectsBox(box)) continue
          for (const entry of page.entries.values()) {
            if (
              entry.pickOnly ||
              entry.swingOpen ||
              entry.part.pickable === false ||
              entry.part.visible === false ||
              compiler.shown.nodeVisibility.get(entry.nodeId)?.visible === false ||
              !(compiler.shown.mask(entry) & layers.mask) ||
              !counts(entry.nodeId)
            )
              continue
            partMatrix.multiplyMatrices(matrixWorld, compiler.shown.pose(entry))
            if (!copyBounds(partBox, entry.part, partMatrix).intersectsBox(box)) continue
            if (meetsPart(entry.part, partMatrix)) return true
          }
        }
      }
      return false
    },
  }
}
