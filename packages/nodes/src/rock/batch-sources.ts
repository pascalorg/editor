import type { RockNode } from '@pascal-app/core'
import { type LOD, type Matrix4, type Mesh, type Object3D, Vector3 } from 'three'
import {
  type BatchView,
  BatchWatch,
  isEligibleVisibility,
  isObjectVisibleChain,
  type SceneSource,
} from '../shared/batch-watch'

type RockSource = {
  id: string
  node: RockNode
  host: Object3D
  lod: LOD
  nearMesh: Mesh
  farMesh: Mesh
  shadowMesh: Object3D | null
}

type WatchedRock = RockSource & {
  near: Mesh['geometry']
  far: Mesh['geometry']
  world: Matrix4
  center: Vector3
  lodDistance: number
}

export function rockLodDistance(rock: RockNode): number {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const [x, z] of rock.polygon) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return Math.max(12, 6 * Math.max(rock.height, maxX - minX, maxZ - minZ))
}

export function nextRockFarState(
  dist: number,
  lodDistance: number,
  wasFar: boolean,
  isOrtho: boolean,
): boolean {
  if (isOrtho) return false
  return wasFar ? dist >= lodDistance * 0.9 : dist >= lodDistance * 1.1
}

/** Its host composed, a rock is the one that was batched, in place. */
function rockUnchanged(rock: WatchedRock): boolean {
  const { host, lod, nearMesh, farMesh, shadowMesh } = rock
  if (
    lod.parent !== host ||
    nearMesh.parent !== lod ||
    farMesh.parent !== lod ||
    (shadowMesh && shadowMesh.parent !== host) ||
    nearMesh.geometry !== rock.near ||
    farMesh.geometry !== rock.far ||
    ![host, lod, nearMesh, farMesh].every(isEligibleVisibility)
  )
    return false
  lod.updateWorldMatrix(false, false)
  nearMesh.updateWorldMatrix(false, false)
  return rock.world.equals(nearMesh.matrixWorld)
}

/** A settled rock batch: nothing to pack, upload or switch until one of these answers changes. */
export class RockSources {
  private readonly watch: BatchWatch<WatchedRock>
  private rocks: WatchedRock[] = []
  private hidden: readonly Object3D[] = []

  constructor(scene: SceneSource) {
    this.watch = new BatchWatch(scene, rockUnchanged)
  }

  remember(root: Object3D, rocks: Iterable<RockSource>, hidden: readonly Object3D[]) {
    this.rocks = [...rocks].map((rock) => ({
      ...rock,
      near: rock.nearMesh.geometry,
      far: rock.farMesh.geometry,
      world: rock.nearMesh.matrixWorld.clone(),
      center: new Vector3().setFromMatrixPosition(rock.lod.matrixWorld),
      lodDistance: rockLodDistance(rock.node),
    }))
    this.hidden = hidden
    this.watch.remember(root, this.rocks)
  }

  forget() {
    this.rocks = []
    this.hidden = []
    this.watch.forget()
  }

  stands(
    root: Object3D,
    eye: Vector3,
    isOrtho: boolean,
    farState: ReadonlyMap<string, boolean>,
    view?: BatchView,
  ): boolean {
    if (!this.watch.stands(root, eye, view) || this.hidden.some(isObjectVisibleChain)) return false
    for (const { id, center, lodDistance } of this.rocks) {
      const wasFar = farState.get(id) ?? false
      if (nextRockFarState(eye.distanceTo(center), lodDistance, wasFar, isOrtho) !== wasFar)
        return false
    }
    return true
  }
}
