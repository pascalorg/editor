import { Box3, type Intersection, Mesh, type Object3D, type Raycaster, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import type { MapWalls } from './room-map'
import type { RoomSceneInput } from './rooms'

/** Bounds of one snapshot mesh, kept while its revision holds. */
export type CachedMeshBox = {
  local: Box3
  world: Box3
  kind?: string
}

/**
 * The walls' footprints per level: every triangle that has an area seen from above (tops,
 * bottoms, lintels, sills), in world XZ. Read from the vertices as they are now, like `MeshGrid`.
 */
export function* wallFootprints(
  walls: RoomSceneInput['walls'],
  cache: Map<number, number[]>,
  previous?: ReadonlyMap<number, number[]>,
): Generator<void, { footprints: MapWalls[]; rebuilt: number }> {
  const footprints: MapWalls[] = []
  let rebuilt = 0
  const a = new Vector3()
  const b = new Vector3()
  const c = new Vector3()
  const meshes: { object: Object3D; levelIndex: number }[] = []
  for (const wall of walls) {
    wall.object.traverse((object) => {
      if ((object as Mesh).isMesh) meshes.push({ object, levelIndex: wall.levelIndex })
    })
    yield
  }
  for (const { object, levelIndex } of meshes) {
    yield
    const mesh = object as Mesh
    const position = mesh.isMesh ? mesh.geometry?.getAttribute('position') : undefined
    if (!position || position.count === 0) continue
    const revision = mesh.userData.roomRevision as number
    const cached = previous?.get(revision)
    if (cached) {
      cache.set(revision, cached)
      footprints.push({ level: levelIndex, triangles: cached })
      continue
    }
    const triangles: number[] = []
    rebuilt++
    cache.set(revision, triangles)
    footprints.push({ level: levelIndex, triangles })
    const index = mesh.geometry.getIndex()
    const start = mesh.geometry.drawRange.start
    const count = Math.min(
      index ? index.count : position.count,
      start + mesh.geometry.drawRange.count,
    )
    for (let k = start; k + 2 < count; k += 3) {
      if (k % 192 === 0) yield
      a.fromBufferAttribute(position, index ? index.getX(k) : k).applyMatrix4(mesh.matrixWorld)
      b.fromBufferAttribute(position, index ? index.getX(k + 1) : k + 1).applyMatrix4(
        mesh.matrixWorld,
      )
      c.fromBufferAttribute(position, index ? index.getX(k + 2) : k + 2).applyMatrix4(
        mesh.matrixWorld,
      )
      // Faces seen edge-on from above (the wall's sides) add nothing to its footprint.
      if (Math.abs((b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z)) < 1e-6) continue
      triangles.push(a.x, a.z, b.x, b.z, c.x, c.z)
    }
  }
  return { footprints, rebuilt }
}

export function intersectSnapshot(mesh: Mesh, ray: Raycaster, hits: Intersection[]) {
  const geometry = mesh.geometry
  // Only the private, immutable ray snapshot is indexed. Keep group and
  // sparse range semantics on Three's own path and bound synchronous work.
  const count = geometry.index?.count ?? geometry.attributes.position!.count
  if (
    count >= 768 &&
    count <= 49152 &&
    geometry.groups.length === 0 &&
    !Array.isArray(mesh.material) &&
    geometry.drawRange.start === 0 &&
    geometry.drawRange.count >= count
  ) {
    geometry.boundsTree ??= new MeshBVH(geometry, { indirect: true })
    geometry.boundsTree.raycastObject3D(mesh, ray, hits)
  } else Mesh.prototype.raycast.call(mesh, ray, hits)
}

/**
 * A vertical enclosure probe needs the closest ceiling and the highest cover.
 * Test the two extreme bounds first, then skip only boxes strictly inside two
 * real hits. A hole in either end still lets the ray reach the next floor.
 */
export function* coverExtentSteps(ray: Raycaster, meshes: Mesh[], grid: MeshGrid) {
  let low = 0
  let high = 0
  let bottom = Infinity
  let upper = -Infinity
  for (let i = 0; i < meshes.length; i++) {
    const box = grid.boundsOf(meshes[i]!)
    if (box.min.y < bottom) {
      bottom = box.min.y
      low = i
    }
    if (box.max.y > upper) {
      upper = box.max.y
      high = i
    }
  }
  const hits: Intersection[] = []
  let ceilingY = Infinity
  let ceiling = meshes[low]!
  let top: Intersection | undefined
  let topIndex = -1
  const probe = (index: number) => {
    const mesh = meshes[index]!
    const box = grid.boundsOf(mesh)
    if (top && box.min.y > ceilingY + 1e-6 && box.max.y < top.point.y - 1e-6) return false
    hits.length = 0
    // Bypass live picking overrides, including cutaway and batched originals.
    intersectSnapshot(mesh, ray, hits)
    for (const hit of hits) {
      if (hit.point.y < ceilingY) {
        ceilingY = hit.point.y
        ceiling = mesh
      }
      // Preserve the last equal-distance hit in the original stable ray order.
      if (
        !top ||
        hit.distance > top.distance ||
        (hit.distance === top.distance && index >= topIndex)
      ) {
        top = hit
        topIndex = index
      }
    }
    return true
  }
  probe(low)
  yield
  if (high !== low && probe(high)) yield
  for (let i = 0; i < meshes.length; i++) {
    if (i !== low && i !== high && probe(i)) yield
  }
  return top && { ceilingY, ceiling, top }
}

/** Occlusion is a yes/no query: stop at the first solid face, without sorting all hits. */
export function blocksOpening(ray: Raycaster, objects: Mesh[], doorHoles: Box3[]) {
  const hits: Intersection[] = []
  for (const mesh of objects) {
    hits.length = 0
    intersectSnapshot(mesh, ray, hits)
    if (hits.some((hit) => !doorHoles.some((hole) => hole.containsPoint(hit.point)))) return true
  }
  return false
}

/**
 * Meshes (and the meshes under them) bucketed by their world XZ bounds, so a short doorway ray or
 * a vertical cover ray tests its neighbours, not every wall and slab of the scene.
 */
export class MeshGrid {
  private static readonly SIZE = 2
  top = -Infinity
  private readonly cells = new Map<number, Mesh[]>()
  private readonly seen = new Set<Mesh>()
  private readonly bounds = new Map<Mesh, Box3>()

  boundsOf(mesh: Mesh) {
    return this.bounds.get(mesh)!
  }

  /**
   * Meshes keep their revision while nothing about them changes, so their boxes are read from the
   * previous build. Returns the boxes that appeared, went or changed kind since then.
   */
  *build(
    roots: Object3D[],
    previousBoxes?: ReadonlyMap<number, CachedMeshBox>,
    nextBoxes?: Map<number, CachedMeshBox>,
    kindOf?: (o: Object3D) => string,
  ): Generator<void, Box3[]> {
    const point = new Vector3()
    const bounds = new Map<Mesh['geometry'], Box3>()
    const changedBoxes: Box3[] = []
    const stack = [...roots]
    let work = 0
    while (stack.length) {
      const object = stack.pop()!
      stack.push(...object.children)
      const mesh = object as Mesh
      const position = mesh.geometry?.getAttribute('position')
      if (!mesh.isMesh || !position?.count) {
        if (++work % 256 === 0) yield
        continue
      }
      const rev = mesh.userData.roomRevision as number | undefined
      const cached = rev !== undefined ? previousBoxes?.get(rev) : undefined
      let worldBox: Box3
      if (cached) {
        mesh.geometry.boundingBox = cached.local
        worldBox = cached.world
        const kind = kindOf?.(mesh)
        if (kindOf && cached.kind !== kind) {
          changedBoxes.push(worldBox)
          nextBoxes?.set(rev!, { local: cached.local, world: worldBox, kind })
        } else {
          nextBoxes?.set(rev!, cached)
        }
      } else {
        let local = bounds.get(mesh.geometry)
        if (!local) {
          local = new Box3()
          const index = mesh.geometry.index
          const { start, count } = mesh.geometry.drawRange
          const end = Math.min(start + count, index?.count ?? position.count)
          for (let i = start; i < end; i++) {
            local.expandByPoint(point.fromBufferAttribute(position, index ? index.getX(i) : i))
            if (++work % 256 === 0) yield
          }
          bounds.set(mesh.geometry, local)
        }
        // The draw range can occupy a tiny part of a large batch buffer.
        mesh.geometry.boundingBox = local
        worldBox = local.clone().applyMatrix4(mesh.matrixWorld)
        if (rev !== undefined) {
          nextBoxes?.set(rev, { local, world: worldBox, kind: kindOf?.(mesh) })
        }
        if (previousBoxes && !worldBox.isEmpty()) changedBoxes.push(worldBox)
      }
      this.bounds.set(mesh, worldBox)
      this.top = Math.max(this.top, worldBox.max.y)
      if (worldBox.isEmpty()) continue
      const size = MeshGrid.SIZE
      for (
        let iz = Math.floor(worldBox.min.z / size);
        iz <= Math.floor(worldBox.max.z / size);
        iz++
      )
        for (
          let ix = Math.floor(worldBox.min.x / size);
          ix <= Math.floor(worldBox.max.x / size);
          ix++
        ) {
          const key = cellKey(ix, iz)
          const list = this.cells.get(key)
          if (list) list.push(mesh)
          else this.cells.set(key, [mesh])
          if (++work % 256 === 0) yield
        }
      if (!cached && ++work % 64 === 0) yield
    }
    if (previousBoxes && nextBoxes) {
      for (const [rev, prev] of previousBoxes) {
        if (!nextBoxes.has(rev) && !prev.world.isEmpty()) changedBoxes.push(prev.world)
      }
    }
    return changedBoxes
  }

  /** Meshes whose bounds may reach the XZ rect. */
  near(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    minY = -Infinity,
    maxY = Infinity,
  ): Mesh[] {
    const s = MeshGrid.SIZE
    const out: Mesh[] = []
    this.seen.clear()
    for (let iz = Math.floor(minZ / s); iz <= Math.floor(maxZ / s); iz++)
      for (let ix = Math.floor(minX / s); ix <= Math.floor(maxX / s); ix++)
        for (const mesh of this.cells.get(cellKey(ix, iz)) ?? [])
          if (!this.seen.has(mesh)) {
            this.seen.add(mesh)
            const box = this.bounds.get(mesh)!
            if (
              box.max.x >= minX &&
              box.min.x <= maxX &&
              box.max.z >= minZ &&
              box.min.z <= maxZ &&
              box.max.y >= minY &&
              box.min.y <= maxY
            )
              out.push(mesh)
          }
    return out
  }
}

const cellKey = (ix: number, iz: number) => (ix + 1_000_000) * 2_000_003 + (iz + 1_000_000)
