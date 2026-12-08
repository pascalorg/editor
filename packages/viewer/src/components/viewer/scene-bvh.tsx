import { useThree } from '@react-three/fiber'
import { forwardRef, type ReactNode, useEffect, useImperativeHandle, useRef } from 'react'
import {
  Box3,
  type BufferGeometry,
  type Group,
  type Intersection,
  Mesh,
  type Raycaster,
  Sphere,
} from 'three'
import {
  acceleratedRaycast,
  computeBoundsTree,
  disposeBoundsTree,
  SAH,
  type SplitStrategy,
} from 'three-mesh-bvh'
import { markPureRaycast } from '../../lib/pointer-events'

const _box = new Box3()
const _sphere = new Sphere()

type BoundsTree = NonNullable<BufferGeometry['boundsTree']>
/**
 * Local bounding sphere per tree. A geometry edit is only seen by `acceleratedRaycast` once its
 * tree is rebuilt, and a rebuilt tree is a new key here. Nothing in the editor calls
 * `boundsTree.refit()`; code that starts refitting in place must drop the tree's entry.
 */
const localSpheres = new WeakMap<BoundsTree, Sphere>()

function localSphereOf(tree: BoundsTree): Sphere {
  let sphere = localSpheres.get(tree)
  if (!sphere) {
    sphere = tree.getBoundingBox(_box).getBoundingSphere(new Sphere())
    localSpheres.set(tree, sphere)
  }
  return sphere
}

/**
 * `acceleratedRaycast` inverts the world matrix and walks the tree for every mesh a ray visits;
 * on architecture most visited meshes are misses, which three's own raycast rejects with a world
 * bounding-sphere test first. Do the same, conservatively, from the tree's bounds, then hand
 * every survivor to `acceleratedRaycast` unchanged.
 */
export const guardedAcceleratedRaycast = markPureRaycast(function guardedAcceleratedRaycast(
  this: Mesh,
  raycaster: Raycaster,
  intersects: Intersection[],
) {
  const tree = this.geometry?.boundsTree
  const e = this.matrixWorld.elements
  // Only plain meshes: lines and points hit within a threshold outside their bounds, and
  // per-instance or deformed positions are not inside the tree's bounds. Projective matrices
  // and unnormalised rays break the sphere test. Leave all of those to the unguarded path.
  const plain =
    this.isMesh === true &&
    (this as { isSkinnedMesh?: boolean }).isSkinnedMesh !== true &&
    (this as { isInstancedMesh?: boolean }).isInstancedMesh !== true &&
    (this as { isBatchedMesh?: boolean }).isBatchedMesh !== true &&
    this.geometry.morphAttributes?.position === undefined &&
    Math.abs(raycaster.ray.direction.lengthSq() - 1) < 1e-6
  if (tree && plain && e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1) {
    const local = localSphereOf(tree)
    // The Frobenius norm of the linear part bounds its largest stretch, shear included.
    const norm2 =
      e[0]! * e[0]! +
      e[1]! * e[1]! +
      e[2]! * e[2]! +
      e[4]! * e[4]! +
      e[5]! * e[5]! +
      e[6]! * e[6]! +
      e[8]! * e[8]! +
      e[9]! * e[9]! +
      e[10]! * e[10]!
    _sphere.center.copy(local.center).applyMatrix4(this.matrixWorld)
    _sphere.radius = local.radius * Math.sqrt(norm2)
    if (Number.isFinite(_sphere.radius) && !raycaster.ray.intersectsSphere(_sphere)) return
  }
  acceleratedRaycast.call(this, raycaster, intersects)
})

type SceneBvhProps = {
  children?: ReactNode
  enabled?: boolean
  firstHitOnly?: boolean
  strategy?: SplitStrategy
  verbose?: boolean
  setBoundingBox?: boolean
  maxDepth?: number
  maxLeafSize?: number
  indirect?: boolean
}

const isMesh = (object: unknown): object is Mesh =>
  !!object && typeof object === 'object' && (object as Mesh).isMesh === true

export const isSceneBvhExcluded = (object: Mesh) => object.userData.excludeFromBvh === true

export function isAcceleratedRaycast(raycast: Mesh['raycast']): boolean {
  return raycast === acceleratedRaycast
}

const hasBvhCompatibleGeometry = (geometry?: BufferGeometry | null) => {
  if (!geometry) return false

  const position = geometry.getAttribute('position')
  if (!position) return false

  const vertexCount = geometry.getIndex()?.count ?? position.count
  return vertexCount >= 3
}

export const SceneBvh = forwardRef<Group, SceneBvhProps>(
  (
    {
      children,
      enabled = true,
      firstHitOnly = false,
      strategy = SAH,
      verbose = false,
      setBoundingBox = true,
      maxDepth = 40,
      maxLeafSize = 10,
      indirect = false,
    },
    forwardedRef,
  ) => {
    const ref = useRef<Group>(null)
    const raycaster = useThree((state) => state.raycaster)

    useImperativeHandle(forwardedRef, () => ref.current!, [])

    useEffect(() => {
      if (!enabled || !ref.current) return

      const options = {
        strategy,
        verbose,
        setBoundingBox,
        maxDepth,
        targetLeafSize: maxLeafSize,
        indirect,
      }
      const group = ref.current
      const acceleratedMeshes = new Set<Mesh>()
      const computedGeometries = new Set<BufferGeometry>()

      ;(raycaster as any).firstHitOnly = firstHitOnly

      group.traverse((child) => {
        if (!isMesh(child)) return
        if (isSceneBvhExcluded(child)) return

        if (child.raycast === Mesh.prototype.raycast) {
          child.raycast = guardedAcceleratedRaycast
          acceleratedMeshes.add(child)
        }

        if (child.raycast !== guardedAcceleratedRaycast && child.raycast !== acceleratedRaycast)
          return

        const geometry = child.geometry
        if (geometry.boundsTree || !hasBvhCompatibleGeometry(geometry)) return

        try {
          // The three-mesh-bvh + @types/three combo doesn't agree on
          // BVH option / class identity (ComputeBVHOptions vs
          // MeshBVHOptions, GeometryBVH vs MeshBVH) — cast through
          // `unknown` to bypass the structural mismatch. Runtime is
          // fine; we're just calling the library's own helpers.
          ;(geometry as { computeBoundsTree?: unknown }).computeBoundsTree =
            computeBoundsTree as unknown as typeof geometry.computeBoundsTree
          ;(geometry as { disposeBoundsTree?: unknown }).disposeBoundsTree =
            disposeBoundsTree as unknown as typeof geometry.disposeBoundsTree
          geometry.computeBoundsTree(options)
          computedGeometries.add(geometry)
        } catch (error) {
          console.warn('[viewer] Skipping BVH for incompatible mesh geometry.', {
            mesh: child.name || child.type,
            error,
          })
        }
      })

      return () => {
        delete (raycaster as any).firstHitOnly

        for (const geometry of computedGeometries) {
          if (geometry.boundsTree) {
            geometry.disposeBoundsTree()
          }
        }

        for (const mesh of acceleratedMeshes) {
          if (mesh.raycast === guardedAcceleratedRaycast) {
            mesh.raycast = Mesh.prototype.raycast
          }
        }
      }
    }, [
      enabled,
      firstHitOnly,
      strategy,
      verbose,
      setBoundingBox,
      maxDepth,
      maxLeafSize,
      indirect,
      raycaster,
    ])

    return <group ref={ref}>{children}</group>
  },
)

SceneBvh.displayName = 'SceneBvh'
