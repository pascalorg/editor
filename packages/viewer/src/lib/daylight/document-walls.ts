import {
  type AnyNode,
  type DoorNode,
  usesDocumentRoomGeometry as documentRoomGeometrySupported,
  type ItemNode,
  type RoomWallInput,
  resolveCutterHost,
  roomWallStation,
  sceneRegistry,
  useScene,
  type WallNode,
  type WindowNode,
} from '@pascal-app/core'
import { type Box3, type Object3D, type Raycaster, ShapeUtils, Vector2, Vector3 } from 'three'
import { subscribeRoomGeometryInvalidations } from '../../systems/geometry/geometry-rebuild-notifications'
import { subscribeWallRebuilds } from '../../systems/wall/wall-rebuild-notifications'
import type { MapWalls } from './room-map'

export type DocumentRoomWall = RoomWallInput & { levelIndex: number }
const footprints = new Map<
  string,
  { revision: string; mapFootprints: [number, number][][]; value: MapWalls[] }
>()

function sameMapFootprints(a: [number, number][][], b: [number, number][][]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ra = a[i]!
    const rb = b[i]!
    if (ra === rb) continue
    if (ra.length !== rb.length) return false
    for (let j = 0; j < ra.length; j++) {
      if (ra[j]![0] !== rb[j]![0] || ra[j]![1] !== rb[j]![1]) return false
    }
  }
  return true
}

const itemCutters = new WeakMap<
  Object3D,
  {
    item: ItemNode
    children: Object3D[]
    settled: unknown
    names: string[]
  }
>()

// Asset swaps can retain the registered root. Producer notices invalidate only
// the affected host's items, including in-place edits to nested cutter names.
function invalidateWallItems(id: string) {
  const node = useScene.document.view().nodes[id]
  for (const child of node?.type === 'wall' ? (node.children ?? []) : [id]) {
    const root = sceneRegistry.nodes.get(child)
    if (root) itemCutters.delete(root)
  }
}
subscribeWallRebuilds(invalidateWallItems)
subscribeRoomGeometryInvalidations(invalidateWallItems)

/** Catalog GLBs can carry cutters without a document manifest. Inspect names, never geometry. */
export function usesDocumentRoomGeometry(
  node: WallNode | DoorNode | WindowNode,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  return documentRoomGeometrySupported(node, nodes, (item, wall) => itemCutsWall(item, wall, nodes))
}

function itemCutsWall(
  item: ItemNode,
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  const root = sceneRegistry.nodes.get(item.id)
  if (!root) return false
  let cached = itemCutters.get(root)
  if (
    !cached ||
    cached.item !== item ||
    cached.settled !== root.userData.itemModelSettled ||
    cached.children.length !== root.children.length ||
    cached.children.some((child, index) => child !== root.children[index])
  ) {
    const names = new Set<string>()
    root.traverse((object) => {
      if ((object as Object3D & { isMesh?: boolean }).isMesh) {
        const name = typeof object.userData.name === 'string' ? object.userData.name : object.name
        if (name === 'cutout' || name === 'cut:wall') names.add(name)
      }
    })
    cached = {
      item,
      children: [...root.children],
      settled: root.userData.itemModelSettled,
      names: [...names],
    }
    itemCutters.set(root, cached)
  }
  return cached.names.some((name) => resolveCutterHost(item, name, nodes)?.id === wall.id)
}

/** Cached document walls have already passed the support and manifest checks. */
export function hasWallItemCutters(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  return (wall.children ?? []).some((id) => {
    const child = nodes[id]
    return child?.type === 'item' && itemCutsWall(child, wall, nodes)
  })
}

export function documentWallFootprints(walls: DocumentRoomWall[]): MapWalls[] {
  return walls.flatMap((wall) => {
    const cacheKey = `${wall.levelIndex}|${wall.id}`
    const revision = wall.revision
    const cached = footprints.get(cacheKey)
    if (cached) {
      if (cached.revision === revision) return cached.value
      // Height-only edits change wall.revision while keeping the 2D plan footprints identical;
      // retain the triangulated array identity so RoomMap reuses unaffected tiles.
      if (sameMapFootprints(cached.mapFootprints, wall.mapFootprints)) {
        cached.revision = revision
        cached.mapFootprints = wall.mapFootprints
        return cached.value
      }
    }
    const value = wall.mapFootprints.map((footprint) => {
      const points = footprint.map(([x, z]) => new Vector2(x, z))
      return {
        level: wall.levelIndex,
        triangles: ShapeUtils.triangulateShape(points, []).flatMap((triangle) =>
          triangle.flatMap((index) => footprint[index]!),
        ),
      }
    })
    footprints.set(cacheKey, { revision, mapFootprints: wall.mapFootprints, value })
    if (footprints.size > 4096) footprints.delete(footprints.keys().next().value!)
    return value
  })
}

/** Short horizontal probes cross the same mitered body and aperture spans as wall extrusion. */
export function documentWallBlocks(
  ray: Raycaster,
  walls: DocumentRoomWall[],
  doorHoles: Box3[],
): boolean {
  const { origin, direction } = ray.ray
  const point = new Vector3()
  for (const wall of walls) {
    if (origin.y < wall.bottom || origin.y > Math.max(...wall.top)) continue
    const body = wall.bodySections.find((section) => section.bottom <= origin.y)?.footprints ?? []
    const sections = [
      ...body.map((footprint) => ({ footprint, opening: undefined })),
      ...wall.openings
        .filter((opening) => opening.sill <= origin.y && origin.y <= opening.head)
        .map((opening) => ({ footprint: opening.band, opening })),
    ]
    for (const { footprint, opening: cut } of sections) {
      const winding = footprint.reduce((area, a, index) => {
        const b = footprint[(index + 1) % footprint.length]!
        return area + a[0] * b[1] - b[0] * a[1]
      }, 0)
      for (const [index, a] of footprint.entries()) {
        const b = footprint[(index + 1) % footprint.length]!
        const dx = b[0] - a[0],
          dz = b[1] - a[1]
        const cross = direction.x * dz - direction.z * dx
        // The wall's render material is front-sided: an exit face is not a ray hit.
        if (Math.abs(cross) < 1e-12 || cross * winding * (cut ? -1 : 1) >= 0) continue
        const ax = a[0] - origin.x,
          az = a[1] - origin.z
        const distance = (ax * dz - az * dx) / cross
        const along = (ax * direction.z - az * direction.x) / cross
        if (distance < ray.near || distance > ray.far || along < 0 || along > 1) continue
        point.copy(origin).addScaledVector(direction, distance)
        if (cut && !body.some((footprint) => insideFootprint(point.x, point.z, footprint))) continue
        const station = roomWallStation(wall, point.x, point.z)
        if (point.y > wall.top[0] + (wall.top[1] - wall.top[0]) * station) continue
        if (
          wall.openings.some(
            (opening) =>
              opening !== cut &&
              station >= opening.t0 &&
              station <= opening.t1 &&
              point.y >= opening.sill &&
              point.y <= opening.head,
          )
        )
          continue
        if (!doorHoles.some((hole) => hole.containsPoint(point))) return true
      }
    }
  }
  return false
}

/** Built once per snapshot, queried per tile; long walls stay in a bounded overflow bucket. */
export class DocumentWallGrid {
  private readonly cells = new Map<string, DocumentRoomWall[]>()
  private readonly bounds = new Map<DocumentRoomWall, number[]>()
  private readonly overflow: DocumentRoomWall[] = []

  constructor(walls: DocumentRoomWall[]) {
    for (const wall of walls) {
      const xs = wall.footprint.map(([x]) => x),
        zs = wall.footprint.map(([, z]) => z)
      const bounds = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)]
      this.bounds.set(wall, bounds)
      const keys = this.keys(...(bounds as [number, number, number, number]))
      if (!keys) {
        this.overflow.push(wall)
        continue
      }
      for (const key of keys) {
        const bucket = this.cells.get(key) ?? []
        bucket.push(wall)
        this.cells.set(key, bucket)
      }
    }
  }

  private keys(x0: number, z0: number, x1: number, z1: number): string[] | undefined {
    const minX = Math.floor(x0 / 2),
      minZ = Math.floor(z0 / 2),
      maxX = Math.floor(x1 / 2),
      maxZ = Math.floor(z1 / 2)
    if (
      ![minX, minZ, maxX, maxZ].every(Number.isSafeInteger) ||
      (maxX - minX + 1) * (maxZ - minZ + 1) > 4096
    )
      return
    const keys: string[] = []
    for (let x = minX; x <= maxX; x++) for (let z = minZ; z <= maxZ; z++) keys.push(`${x},${z}`)
    return keys
  }

  near(box: Box3): DocumentRoomWall[] {
    const keys = this.keys(box.min.x, box.min.z, box.max.x, box.max.z)
    const candidates = keys
      ? new Set([...this.overflow, ...keys.flatMap((key) => this.cells.get(key) ?? [])])
      : this.bounds.keys()
    return [...candidates].filter((wall) => {
      const [x0, z0, x1, z1] = this.bounds.get(wall)!
      return (
        wall.bottom <= box.max.y &&
        Math.max(...wall.top) >= box.min.y &&
        x0! <= box.max.x &&
        x1! >= box.min.x &&
        z0! <= box.max.z &&
        z1! >= box.min.z
      )
    })
  }
}

function insideFootprint(x: number, z: number, footprint: [number, number][]): boolean {
  let inside = false
  for (const [index, a] of footprint.entries()) {
    const b = footprint[(index + 1) % footprint.length]!
    if (a[1] > z !== b[1] > z && x < a[0] + ((b[0] - a[0]) * (z - a[1])) / (b[1] - a[1]))
      inside = !inside
  }
  return inside
}
