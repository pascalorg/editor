import { BufferAttribute, BufferGeometry, Matrix4 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { mirroredGeometry, partBox } from './page-mesh'
import type { PageWorkerOutput, PageWorkerRequest } from './page-worker'
import type { CompilerPrimitive } from './types'

export type PageWorkers = {
  readonly available?: boolean
  readonly ready?: boolean
  run(input: PageWorkerRequest, options?: { acrossAppends?: boolean }): Promise<PageWorkerOutput>
}

export type Shape = {
  geometry: BufferGeometry
  mirrored?: BufferGeometry
  users: number
  bvh: boolean
}

/** The shapes parts are drawn from, by content. One lives for as long as a page uses it. */
export class ShapeCache {
  readonly unusedShapes = new Set<string>()
  readonly shapes = new Map<string, Shape>()

  constructor(private readonly host: { readonly workers?: PageWorkers }) {}

  shape(entry: CompilerPrimitive): Shape {
    let shape = this.shapes.get(entry.geometryHash)
    if (shape) return shape
    const p = entry.part
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(p.positions.slice(), 3))
    geometry.setAttribute('normal', new BufferAttribute(p.normals.slice(), 3))
    if (p.uvs) geometry.setAttribute('uv', new BufferAttribute(p.uvs.slice(), 2))
    if (p.uvs2) geometry.setAttribute('uv2', new BufferAttribute(p.uvs2.slice(), 2))
    if (p.colors) geometry.setAttribute('color', new BufferAttribute(p.colors.slice(), 3))
    if (p.indices) geometry.setIndex(new BufferAttribute(p.indices.slice(), 1))
    geometry.boundingBox = partBox(p, new Matrix4())
    geometry.computeBoundingSphere()
    geometry.userData = { ...p.geometryMetadata, pickRanges: p.pickRanges }
    shape = { geometry, users: 0, bvh: false }
    this.shapes.set(entry.geometryHash, shape)
    this.unusedShapes.add(entry.geometryHash)
    return shape
  }

  /** Mirrored where `matrix` is, for draws that take their pose from an instance: Three turns
   * the winding of a mesh by its own matrix, and never by that of an instance. */
  posedShape(entry: CompilerPrimitive, matrix: Matrix4) {
    const shape = this.shape(entry)
    if (matrix.determinant() >= 0) return { key: entry.geometryHash, geometry: shape.geometry }
    shape.mirrored ??= mirroredGeometry(shape.geometry)
    return { key: `${entry.geometryHash}:m`, geometry: shape.mirrored }
  }

  /**
   * Picking BVHs build in workers after publication: waiting for them first held every load
   * behind a job per new shape. A pick before one lands builds it on demand, as before.
   */
  prefetchBvhs(shapes: Map<string, CompilerPrimitive>, attempts = 3): void {
    const workers = this.host.workers
    if (!workers || workers.available === false) return
    for (const [hash, entry] of shapes) {
      const shape = this.shapes.get(hash)
      if (!shape || shape.bvh) continue
      workers.run({ kind: 'bvh', part: entry.part }, { acrossAppends: true }).then(
        ({ bvh }) => {
          if (!bvh || this.shapes.get(hash) !== shape || shape.bvh) return
          shape.geometry.boundsTree = MeshBVH.deserialize(bvh, shape.geometry, {
            setIndex: bvh.index !== null,
          })
          shape.bvh = true
        },
        (error) => {
          // A document edit can stale a queued job; retry only while its shape is still live.
          if (attempts > 1 && error instanceof Error && error.name === 'StaleWorkerResultError') {
            if (this.shapes.get(hash) === shape && !shape.bvh)
              this.prefetchBvhs(new Map([[hash, entry]]), attempts - 1)
          }
        },
      )
    }
  }

  collectShapes(): void {
    for (const hash of this.unusedShapes) {
      const shape = this.shapes.get(hash)
      if (shape && !shape.users) {
        this.disposeShape(shape)
        this.shapes.delete(hash)
      }
    }
    this.unusedShapes.clear()
  }

  disposeShape({ geometry, mirrored }: Shape) {
    geometry.boundsTree = undefined
    geometry.dispose()
    mirrored?.dispose()
  }
}
