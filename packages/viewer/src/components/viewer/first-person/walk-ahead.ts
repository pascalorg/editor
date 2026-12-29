import { Box3, BoxGeometry, Matrix4, type Mesh, type Object3D, Vector3 } from 'three'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { createColliderMesh } from './collider-geometry'
import { walkCellDependenciesReady } from './collider-invalidation'
import { acquireWalkColliderCells, type WalkCells } from './walk-collider-cells'

/**
 * Indexes what there is to stand on and bump into where the driver will stand, while they are still
 * getting out: nobody can take a step before that is done.
 */
export function prepareWalk(engine: ViewerEngine | null, eye: readonly [number, number, number]) {
  const at = new Vector3(...eye)
  let lease: WalkCells | null = null
  return {
    step() {
      if (!lease && !walkCellDependenciesReady(at)) return
      const { compiler } = engine ?? {}
      // The same cells, whatever streams in elsewhere: the walk brings them up to date.
      const next = acquireWalkColliderCells(compiler?.workers, false)
      lease?.release()
      lease = next
      next.stream.advance(at, false, undefined, true)
    },
    /** The walk that mounts right after finds them where they were left. */
    release: () => lease?.release(),
  }
}

let parked: Mesh | null = null
export const parkedCarColliders = () => (parked ? [parked] : [])

/** A car that was driven is one solid box where it stands: its model has 140,000 triangles. */
export function leaveCarCollider(car: Object3D | null) {
  parked?.geometry.dispose()
  parked = null
  if (!car) return
  car.updateWorldMatrix(true, true)
  const toCar = car.matrixWorld.clone().invert()
  const [bounds, part, inCar] = [new Box3(), new Box3(), new Matrix4()]
  car.traverseVisible((object) => {
    const { geometry } = object as Mesh
    if (!geometry?.getAttribute('position')) return
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    // In one step: a box turned twice, there and back, comes out wider than the car.
    inCar.multiplyMatrices(toCar, object.matrixWorld)
    bounds.union(part.copy(geometry.boundingBox!).applyMatrix4(inCar))
  })
  if (bounds.isEmpty()) return
  const [size, centre] = [bounds.getSize(new Vector3()), bounds.getCenter(new Vector3())]
  const box = new BoxGeometry(...size.toArray()).translate(...centre.toArray())
  parked = createColliderMesh(box.applyMatrix4(car.matrixWorld))
}
