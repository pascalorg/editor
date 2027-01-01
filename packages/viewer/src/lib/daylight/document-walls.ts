import {
  type AnyNode,
  type DoorNode,
  usesDocumentRoomGeometry as documentRoomGeometrySupported,
  type ItemNode,
  isNativeWall,
  type RoomWallInput,
  resolveCutterHost,
  roomWallStation,
  sceneRegistry,
  useScene,
  type WallNode,
  type WindowNode,
} from '@pascal-app/core'
import {
  Box3,
  type Matrix4,
  type Object3D,
  type Raycaster,
  ShapeUtils,
  Vector2,
  Vector3,
} from 'three'
import type { CompilerStandIn } from '../../engine/compiler/stand-in'
import { subscribeRoomGeometryInvalidations } from '../../systems/geometry/geometry-rebuild-notifications'
import { subscribeWallRebuilds } from '../../systems/wall/wall-rebuild-notifications'
import type { MapWalls } from './room-map'

export type DocumentRoomWall = RoomWallInput & { levelIndex: number; toPrototype?: Matrix4 }
export type DocumentFootprints = Map<
  string,
  { revision: string; mapFootprints: [number, number][][]; value: MapWalls[] }
>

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

// A finish on just one side of an opaque wall does not transmit daylight. Keep
// glazed guards and interior partitions out of the exterior mirror/culling path.
export function glazedFacade(wall: AnyNode | undefined): wall is WallNode {
  if (!isNativeWall(wall)) return false
  const glass = (ref?: string) => /^library:preset-glass(?:-tinted|-frosted)?$/.test(ref ?? '')
  return (
    wall.visible !== false &&
    (!wall.wallType || wall.wallType === 'standard') &&
    (wall.frontSide === 'exterior' || wall.backSide === 'exterior') &&
    glass(wall.slots?.a) &&
    glass(wall.slots?.b)
  )
}

/** Keep the original curve and station domain, including for mirrored cuts and sloping tops. */
export function placeRoomWall(
  wall: DocumentRoomWall,
  levelIndex: number,
  id: string,
  transform: Matrix4,
): DocumentRoomWall {
  const offset = transform.elements[13]!
  const point = new Vector3()
  const ring = (points: [number, number][]) =>
    points.map(([x, z]): [number, number] => {
      point.set(x, 0, z).applyMatrix4(transform)
      return [point.x, point.z]
    })
  return {
    ...wall,
    id: `${id}:${wall.id}`,
    levelIndex,
    revision: JSON.stringify([wall.revision, transform.elements]),
    footprint: ring(wall.footprint),
    mapFootprints: wall.mapFootprints.map(ring),
    baseSpans: wall.baseSpans.map((span) => ({ ...span, elevation: span.elevation + offset })),
    bodySections: wall.bodySections.map((section) => ({
      bottom: section.bottom + offset,
      footprints: section.footprints.map(ring),
    })),
    openings: wall.openings.map((cut) => ({
      ...cut,
      band: ring(cut.band),
      sill: cut.sill + offset,
      head: cut.head + offset,
    })),
    bottom: wall.bottom + offset,
    top: [wall.top[0] + offset, wall.top[1] + offset],
    toPrototype: transform.clone().invert(),
  }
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
  const node = useScene.document.retainedView().nodes[id]
  for (const child of isNativeWall(node) ? (node.children ?? []) : [id]) {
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
    if (root.userData.compilerStandIn) {
      const frame = root as CompilerStandIn
      const key = frame.compiler.identity.nodes.get(frame.nodeId)?.values().next().value
      const model = key ? frame.compiler.identity.slots.get(key)?.primitive.cutterModel : undefined
      model?.traverse((object) => {
        const name = object.userData.name ?? object.name
        if (name === 'cutout' || name === 'cut:wall') names.add(name)
      })
      frame.compiler.forEachGeometry(frame.nodeId, (_geometry, _matrix, part) => {
        const name = part.name
        if (name === 'cutout' || name === 'cut:wall') names.add(name)
      })
    } else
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

// Retain exactly one build's walls. A fixed FIFO smaller than the scene evicts
// every triangle array before the next pass can reuse its room-map tiles.
export function documentWallFootprints(
  walls: DocumentRoomWall[],
  next: DocumentFootprints,
  previous?: DocumentFootprints,
): MapWalls[] {
  return walls.flatMap((wall) => {
    const cacheKey = `${wall.levelIndex}|${wall.id}`
    const revision = wall.revision
    const cached = previous?.get(cacheKey)
    if (cached?.revision === revision) {
      next.set(cacheKey, cached)
      return cached.value
    }
    // A height edit changes the revision but can leave the plan intact.
    if (cached && sameMapFootprints(cached.mapFootprints, wall.mapFootprints)) {
      next.set(cacheKey, { revision, mapFootprints: wall.mapFootprints, value: cached.value })
      return cached.value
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
    next.set(cacheKey, { revision, mapFootprints: wall.mapFootprints, value })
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
  const local = new Vector3()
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
        const source = wall.toPrototype ? local.copy(point).applyMatrix4(wall.toPrototype) : point
        const station = roomWallStation(wall, source.x, source.z)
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

export function documentWallWorldBox(wall: DocumentRoomWall): Box3 {
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of wall.footprint) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  let maxY = Number.NEGATIVE_INFINITY
  for (let i = 0; i < wall.top.length; i++) {
    if (wall.top[i]! > maxY) maxY = wall.top[i]!
  }
  return new Box3(new Vector3(minX, wall.bottom, minZ), new Vector3(maxX, maxY, maxZ))
}

/** Opening probes need walls and doors at the probe's height, including
 * geometry spanning multiple floors. Keep oversized bounds out of the grid. */
export class RoomBoundsGrid<T> {
  private readonly cells = new Map<string, number[]>()
  private readonly entries: { value: T; box: Box3 }[] = []
  private readonly overflow: number[] = []

  add(value: T, box: Box3) {
    const index = this.entries.push({ value, box }) - 1
    const keys = this.keys(box)
    if (!keys) {
      this.overflow.push(index)
      return
    }
    for (const key of keys) {
      const bucket = this.cells.get(key)
      if (bucket) bucket.push(index)
      else this.cells.set(key, [index])
    }
  }

  private keys(box: Box3): string[] | undefined {
    if (box.isEmpty()) return []
    const x0 = Math.floor(box.min.x / 3),
      x1 = Math.floor(box.max.x / 3)
    const y0 = Math.floor(box.min.y / 3),
      y1 = Math.floor(box.max.y / 3)
    const z0 = Math.floor(box.min.z / 3),
      z1 = Math.floor(box.max.z / 3)
    if (
      ![x0, x1, y0, y1, z0, z1].every(Number.isSafeInteger) ||
      (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > 4096
    )
      return
    const keys: string[] = []
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) keys.push(`${x},${y},${z}`)
    return keys
  }

  near(box: Box3): T[] {
    const keys = this.keys(box)
    if (!keys) return this.entries.filter((e) => e.box.intersectsBox(box)).map((e) => e.value)
    const candidates = new Set(this.overflow)
    for (const key of keys) {
      const bucket = this.cells.get(key)
      if (bucket) for (const index of bucket) candidates.add(index)
    }
    // Door matching takes the first hit in document order, even across cells.
    const matches: number[] = []
    for (const index of candidates)
      if (this.entries[index]!.box.intersectsBox(box)) matches.push(index)
    return matches.sort((a, b) => a - b).map((index) => this.entries[index]!.value)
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
