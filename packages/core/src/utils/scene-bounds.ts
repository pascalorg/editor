import { turnPlanPoint, yawOf } from '../lib/building-footprint'
import { resolveLinkedLevelPrototype, transformLinkedLevelPoint } from '../lib/level-instance'
import type { TerrainField } from '../lib/terrain-field'
import { terrainFieldOf } from '../lib/terrain-source'
import { isImmutableNodeRecord } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, LevelNode } from '../schema'
import { isElementNode } from '../schema/element-classes'
import { getLevelElevations } from '../services/storey'

export type SceneBoundsXZ = {
  /** Min [x, z] in world units (meters). */
  min: [number, number]
  /** Max [x, z] in world units (meters). */
  max: [number, number]
  /** Center [x, z] = (min + max) / 2. */
  center: [number, number]
  /** Size [w, d] = max - min. */
  size: [number, number]
}

export type SceneBounds3D = {
  min: [number, number, number]
  max: [number, number, number]
  center: [number, number, number]
  size: [number, number, number]
  diameter: number
  hasSculptedTerrain: boolean
}

const terrainVerticalRangeCache = new WeakMap<TerrainField, { minY: number; maxY: number }>()
const sceneBounds3DCache = new WeakMap<
  object,
  { field: TerrainField | null; bounds: SceneBounds3D | null }
>()

function cloneSceneBounds3D(bounds: SceneBounds3D): SceneBounds3D {
  return {
    min: [...bounds.min],
    max: [...bounds.max],
    center: [...bounds.center],
    size: [...bounds.size],
    diameter: bounds.diameter,
    hasSculptedTerrain: bounds.hasSculptedTerrain,
  }
}

function terrainVerticalRange(field: TerrainField): { minY: number; maxY: number } {
  const cached = terrainVerticalRangeCache.get(field)
  if (cached) return cached
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const height of field.heights) {
    if (height < min) min = height
    if (height > max) max = height
  }
  const range =
    min <= max ? { minY: min * field.step, maxY: max * field.step } : { minY: 0, maxY: 0 }
  terrainVerticalRangeCache.set(field, range)
  return range
}

const DEFAULT_MAX_ORBIT_DISTANCE = 100
const REPLACED_GROUND_MAX_ORBIT_DISTANCE = 1500
const HARD_MAX_ORBIT_DISTANCE = 4000
const ORBIT_DIAMETER_MULTIPLIER = 3.5

// A very small guard against degenerate bounds (e.g. a single wall of zero length).
const MIN_BOUNDS_EXTENT = 0.0001

/** A node's plan frame in world XZ: local (x, z) → origin + turnPlanPoint(x, z, yaw). */
type PlanFrame = { x: number; z: number; yaw: number }

const WORLD_FRAME: PlanFrame = { x: 0, z: 0, yaw: 0 }

type BoundsAcc = { minX: number; minZ: number; maxX: number; maxZ: number; hasPoint: boolean }

function extendPoint(acc: BoundsAcc, frame: PlanFrame, localX: unknown, localZ: unknown): void {
  if (typeof localX !== 'number' || typeof localZ !== 'number') return
  if (!(Number.isFinite(localX) && Number.isFinite(localZ))) return
  const [tx, tz] = frame.yaw === 0 ? [localX, localZ] : turnPlanPoint(localX, localZ, frame.yaw)
  const x = frame.x + tx
  const z = frame.z + tz
  if (x < acc.minX) acc.minX = x
  if (x > acc.maxX) acc.maxX = x
  if (z < acc.minZ) acc.minZ = z
  if (z > acc.maxZ) acc.maxZ = z
  acc.hasPoint = true
}

/**
 * Compute the axis-aligned XZ bounds of a scene.
 *
 * Walks every node and extracts 2D footprint points from the fields most
 * nodes carry:
 *   - `start`/`end`  → wall and fence endpoints in level coordinates.
 *   - `polygon`      → zone, slab, site-boundary polygons.
 *   - `position`     → building/item/door/window position; uses [x, z] only.
 *
 * Each point is in its parent's frame, so it is carried to world XZ through
 * the ancestors' `position` and `rotation` yaw (a moved or turned building).
 *
 * Site-node polygons are intentionally excluded when they are the default
 * 30×30 bootstrap polygon — otherwise a brand-new empty scene would frame
 * an empty square around the origin. We still include site polygons that
 * look intentional (> 4 points, or any point outside the ±15 m default).
 *
 * Returns `null` if no usable geometry was found.
 */
export function computeSceneBoundsXZ(
  nodes: AnyNode[] | Record<string, AnyNode>,
): SceneBoundsXZ | null {
  const list: AnyNode[] = Array.isArray(nodes) ? nodes : Object.values(nodes)
  if (list.length === 0) return null

  const acc: BoundsAcc = {
    minX: Number.POSITIVE_INFINITY,
    minZ: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxZ: Number.NEGATIVE_INFINITY,
    hasPoint: false,
  }

  const byId = new Map<string, AnyNode>()
  for (const node of list) {
    if (node && typeof node === 'object' && typeof node.id === 'string') byId.set(node.id, node)
  }
  const frameOf = createFrameResolver(byId)

  // Track level-local XZ bounds for prototype levels so linked level instances can project
  // rotated/mirrored footprints into world XZ without duplicating child nodes.
  const linkedLevels: LevelNode[] = []
  for (const node of list) {
    if (node && typeof node === 'object' && node.type === 'level' && node.instanceOf) {
      linkedLevels.push(node)
    }
  }
  const recordForLinks: Readonly<Record<string, AnyNode>> | null =
    linkedLevels.length > 0 ? (Array.isArray(nodes) ? Object.fromEntries(byId) : nodes) : null
  const levelAncestorOf = (node: AnyNode): string | null => {
    const seen = new Set<string>()
    let cursor: AnyNode | undefined = node.parentId ? byId.get(node.parentId) : undefined
    while (cursor && !seen.has(cursor.id)) {
      if (cursor.type === 'level') return cursor.id
      seen.add(cursor.id)
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    }
    return null
  }
  const levelLocalBounds = new Map<string, BoundsAcc>()
  const extendLevelLocal = (levelId: string | null, x: unknown, z: unknown): void => {
    if (!levelId || linkedLevels.length === 0) return
    if (typeof x !== 'number' || typeof z !== 'number') return
    if (!(Number.isFinite(x) && Number.isFinite(z))) return
    let local = levelLocalBounds.get(levelId)
    if (!local) {
      local = {
        minX: Number.POSITIVE_INFINITY,
        minZ: Number.POSITIVE_INFINITY,
        maxX: Number.NEGATIVE_INFINITY,
        maxZ: Number.NEGATIVE_INFINITY,
        hasPoint: false,
      }
      levelLocalBounds.set(levelId, local)
    }
    if (x < local.minX) local.minX = x
    if (x > local.maxX) local.maxX = x
    if (z < local.minZ) local.minZ = z
    if (z > local.maxZ) local.maxZ = z
    local.hasPoint = true
  }

  for (const node of list) {
    if (!node || typeof node !== 'object' || node.type === 'element-type') continue
    const anyNode = node as unknown as Record<string, unknown>
    // A node's own fields live in its parent's frame (a building's walls are
    // building-local), so every point goes through the ancestors' transforms.
    const frame = frameOf(node.parentId ?? null)
    const owningLevelId = linkedLevels.length > 0 ? levelAncestorOf(node) : null
    const parentNode = node.parentId ? byId.get(node.parentId) : undefined
    const directLevelChild = parentNode?.type === 'level' || parentNode?.type === 'ceiling'

    // Wall / fence endpoints in level coordinates.
    const start = anyNode.start as unknown
    const end = anyNode.end as unknown
    if (Array.isArray(start) && start.length >= 2) {
      extendPoint(acc, frame, start[0], start[1])
      if (directLevelChild) extendLevelLocal(owningLevelId, start[0], start[1])
    }
    if (Array.isArray(end) && end.length >= 2) {
      extendPoint(acc, frame, end[0], end[1])
      if (directLevelChild) extendLevelLocal(owningLevelId, end[0], end[1])
    }

    // Zone / slab polygons (and explicit polygon-shaped site boundaries).
    const polygon = anyNode.polygon as unknown
    if (Array.isArray(polygon)) {
      // Zones/slabs expose a plain array of [x,z] tuples. Site nodes nest the
      // points under `polygon.points` (a discriminated PropertyLineData shape).
      for (const point of polygon) {
        if (Array.isArray(point) && point.length >= 2) {
          extendPoint(acc, frame, point[0], point[1])
          if (directLevelChild) extendLevelLocal(owningLevelId, point[0], point[1])
        }
      }
    } else if (
      polygon &&
      typeof polygon === 'object' &&
      Array.isArray((polygon as { points?: unknown }).points)
    ) {
      // Site nodes only: skip the default bootstrap square so a blank scene
      // isn't auto-framed around an empty ±15 m box. Include any other site
      // polygon (more than 4 points, or any coordinate beyond the default).
      const points = (polygon as { points: unknown[] }).points
      if (node.type === 'site' && isDefaultSitePolygon(points)) {
        // Skip — default bootstrap polygon.
      } else {
        for (const point of points) {
          if (Array.isArray(point) && point.length >= 2) {
            extendPoint(acc, frame, point[0], point[1])
          }
        }
      }
    }

    // Position on the XZ plane (3D position = [x, y, z]). A node hosted on a
    // wall (door, window, wall item) has a wall-local position, and the
    // wall's endpoints already bound it.
    // A surface-hosted element's position is [u, v, offset] on its host, which bounds it.
    const position = anyNode.position as unknown
    if (
      Array.isArray(position) &&
      position.length >= 3 &&
      !isWallHosted(node, byId) &&
      !(isElementNode(node) && node.hostedBy)
    ) {
      extendPoint(acc, frame, position[0], position[2])
      if (directLevelChild) extendLevelLocal(owningLevelId, position[0], position[2])
    }

    // The placement rows of a repeated element, each posed in the element's own frame.
    if (isElementNode(node) && node.placements) {
      const own = frameOf(node.id)
      for (const row of node.placements.rows) {
        if (!row.suppressed) extendPoint(acc, own, row.pose[0], row.pose[2])
      }
    }
  }

  if (recordForLinks) {
    for (const linked of linkedLevels) {
      const resolved = resolveLinkedLevelPrototype(recordForLinks, linked)
      if (!resolved) continue
      const protoBounds = levelLocalBounds.get(resolved.prototype.id)
      if (!protoBounds?.hasPoint) continue
      const frame = frameOf(linked.parentId ?? null)
      const corners: [number, number][] = [
        [protoBounds.minX, protoBounds.minZ],
        [protoBounds.maxX, protoBounds.minZ],
        [protoBounds.maxX, protoBounds.maxZ],
        [protoBounds.minX, protoBounds.maxZ],
      ]
      for (const [cx, cz] of corners) {
        const [tx, tz] = transformLinkedLevelPoint(
          cx,
          cz,
          resolved.rotationDeg,
          resolved.mirrorAxis,
        )
        extendPoint(acc, frame, tx, tz)
      }
    }
  }

  if (!acc.hasPoint) return null

  // Ensure a minimum extent so a single-point scene still yields a box.
  let minX = acc.minX
  let minZ = acc.minZ
  let maxX = acc.maxX
  let maxZ = acc.maxZ
  if (maxX - minX < MIN_BOUNDS_EXTENT) {
    const cx = (minX + maxX) / 2
    minX = cx - MIN_BOUNDS_EXTENT / 2
    maxX = cx + MIN_BOUNDS_EXTENT / 2
  }
  if (maxZ - minZ < MIN_BOUNDS_EXTENT) {
    const cz = (minZ + maxZ) / 2
    minZ = cz - MIN_BOUNDS_EXTENT / 2
    maxZ = cz + MIN_BOUNDS_EXTENT / 2
  }

  const centerX = (minX + maxX) / 2
  const centerZ = (minZ + maxZ) / 2
  return {
    min: [minX, minZ],
    max: [maxX, maxZ],
    center: [centerX, centerZ],
    size: [maxX - minX, maxZ - minZ],
  }
}

/**
 * World plan frame of each node, composed down the parent chain the way the
 * renderers nest groups: a node with a `position` (building, item) translates
 * its children and turns them by its `rotation` yaw; nodes without one (site,
 * level) pass their parent's frame through.
 */
function createFrameResolver(byId: Map<string, AnyNode>): (id: string | null) => PlanFrame {
  const cache = new Map<string, PlanFrame>()
  const resolving = new Set<string>()

  const resolve = (id: string | null): PlanFrame => {
    if (!id) return WORLD_FRAME
    const cached = cache.get(id)
    if (cached) return cached
    const node = byId.get(id)
    if (!node || resolving.has(id)) return WORLD_FRAME
    resolving.add(id)
    const parent = resolve(node.parentId ?? null)
    resolving.delete(id)

    const anyNode = node as unknown as Record<string, unknown>
    const position = anyNode.position
    let frame = parent
    if (Array.isArray(position) && position.length >= 3) {
      const px = Number.isFinite(position[0]) ? (position[0] as number) : 0
      const pz = Number.isFinite(position[2]) ? (position[2] as number) : 0
      const [tx, tz] = turnPlanPoint(px, pz, parent.yaw)
      frame = { x: parent.x + tx, z: parent.z + tz, yaw: parent.yaw + yawOf(anyNode.rotation) }
    }
    cache.set(id, frame)
    return frame
  }

  return resolve
}

function isWallHosted(node: AnyNode, byId: Map<string, AnyNode>): boolean {
  const parent = node.parentId ? byId.get(node.parentId) : undefined
  if (!parent) return false
  const anyParent = parent as unknown as Record<string, unknown>
  return Array.isArray(anyParent.start) && Array.isArray(anyParent.end)
}

/**
 * Matches the `SiteNode` bootstrap polygon defined in
 * `packages/core/src/schema/nodes/site.ts` (a 30×30 square at the origin).
 * We ignore it so the default scene doesn't "auto-frame" onto an empty box.
 */
function isDefaultSitePolygon(points: unknown[]): boolean {
  if (points.length !== 4) return false
  const expected: [number, number][] = [
    [-15, -15],
    [15, -15],
    [15, 15],
    [-15, 15],
  ]
  for (let i = 0; i < 4; i++) {
    const p = points[i]
    const e = expected[i]!
    if (!Array.isArray(p) || p.length < 2) return false
    if (p[0] !== e[0] || p[1] !== e[1]) return false
  }
  return true
}

/**
 * Compute the 3D world-space bounding box of a scene, including sculpted terrain,
 * building levels, and site water elevation.
 * Returns `null` for an empty flat scene.
 */
export function computeSceneBounds3D(
  nodes: AnyNode[] | Record<string, AnyNode>,
): SceneBounds3D | null {
  const canCache = !Array.isArray(nodes) && isImmutableNodeRecord(nodes)
  const list: AnyNode[] = Array.isArray(nodes) ? nodes : Object.values(nodes)
  if (list.length === 0) {
    if (!Array.isArray(nodes) && canCache) {
      sceneBounds3DCache.set(nodes, { field: null, bounds: null })
    }
    return null
  }

  const record: Record<AnyNodeId, AnyNode> = Array.isArray(nodes)
    ? Object.fromEntries(list.map((n) => [n.id, n]))
    : (nodes as Record<AnyNodeId, AnyNode>)

  const site = list.find((n) => n.type === 'site')
  const field = site ? terrainFieldOf(site) : null
  if (!Array.isArray(nodes) && canCache) {
    const cached = sceneBounds3DCache.get(nodes)
    if (cached && cached.field === field) {
      return cached.bounds ? cloneSceneBounds3D(cached.bounds) : null
    }
  }

  const xz = computeSceneBoundsXZ(list)
  let minX = xz ? xz.min[0] : Number.POSITIVE_INFINITY
  let maxX = xz ? xz.max[0] : Number.NEGATIVE_INFINITY
  let minZ = xz ? xz.min[1] : Number.POSITIVE_INFINITY
  let maxZ = xz ? xz.max[1] : Number.NEGATIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let hasPoint = xz !== null
  let hasSculptedTerrain = false

  if (field) {
    hasSculptedTerrain = true
    const [x, z] = field.origin
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x + (field.cols - 1) * field.spacing)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z + (field.rows - 1) * field.spacing)
    const { minY: tMin, maxY: tMax } = terrainVerticalRange(field)
    minY = Math.min(minY, tMin)
    maxY = Math.max(maxY, tMax)
    hasPoint = true
  }

  if (site?.type === 'site' && site.water && Number.isFinite(site.water.levelM)) {
    minY = Math.min(minY, site.water.levelM)
    maxY = Math.max(maxY, site.water.levelM)
  }
  if (site?.type === 'site' && site.waters?.length) {
    for (const body of site.waters) {
      if (Number.isFinite(body.levelM)) {
        minY = Math.min(minY, body.levelM)
        maxY = Math.max(maxY, body.levelM)
      }
    }
  }

  const elevations = getLevelElevations(record)
  for (const node of list) {
    if (node.type === 'level') {
      const info = elevations.get(node.id)
      if (!info) continue
      const building = info.buildingId ? record[info.buildingId as AnyNodeId] : undefined
      const seatY = building?.type === 'building' ? building.position[1] : 0
      const base = seatY + info.baseY
      const resolvedProto = node.instanceOf ? resolveLinkedLevelPrototype(record, node) : null
      const effectiveHeight = node.height ?? resolvedProto?.prototype.height
      const top =
        base +
        (typeof effectiveHeight === 'number' && Number.isFinite(effectiveHeight)
          ? effectiveHeight
          : 3)
      const hasLinkedContent = resolvedProto !== null && resolvedProto.prototype.children.length > 0
      if (node.children.length > 0 || seatY !== 0 || hasLinkedContent) {
        minY = Math.min(minY, base)
        maxY = Math.max(maxY, top)
      }
    } else if (node.type === 'tree' && Array.isArray(node.position)) {
      const base = node.position[1] ?? 0
      const h = typeof node.heightM === 'number' && Number.isFinite(node.heightM) ? node.heightM : 6
      minY = Math.min(minY, base)
      maxY = Math.max(maxY, base + h)
    }
  }

  if (!hasPoint) {
    if (!Array.isArray(nodes) && canCache) {
      sceneBounds3DCache.set(nodes, { field, bounds: null })
    }
    return null
  }
  if (!Number.isFinite(minY)) minY = 0
  if (!Number.isFinite(maxY)) maxY = 3
  if (maxY - minY < MIN_BOUNDS_EXTENT) maxY = minY + MIN_BOUNDS_EXTENT

  const sizeX = Math.max(MIN_BOUNDS_EXTENT, maxX - minX)
  const sizeY = Math.max(MIN_BOUNDS_EXTENT, maxY - minY)
  const sizeZ = Math.max(MIN_BOUNDS_EXTENT, maxZ - minZ)
  const result: SceneBounds3D = {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2],
    size: [sizeX, sizeY, sizeZ],
    diameter: Math.hypot(sizeX, sizeY, sizeZ),
    hasSculptedTerrain,
  }
  if (!Array.isArray(nodes) && canCache) {
    sceneBounds3DCache.set(nodes, { field, bounds: result })
  }
  return cloneSceneBounds3D(result)
}

/**
 * Dynamic maximum orbit distance scaled to the scene's 3D bounding box so large
 * lots, coastal cliffs, and tall hillsides can always be zoomed out cleanly,
 * while ordinary residential lots preserve the 100 m default.
 */
export function sceneMaxOrbitDistance(
  nodes: AnyNode[] | Record<string, AnyNode>,
  groundReplaced = false,
): number {
  const floor = groundReplaced ? REPLACED_GROUND_MAX_ORBIT_DISTANCE : DEFAULT_MAX_ORBIT_DISTANCE
  const bounds = computeSceneBounds3D(nodes)
  if (!bounds) return floor
  const scaled = Math.ceil(bounds.diameter * ORBIT_DIAMETER_MULTIPLIER)
  return Math.max(floor, Math.min(HARD_MAX_ORBIT_DISTANCE, scaled))
}
