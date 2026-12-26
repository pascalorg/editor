import { roomBoundaryMode } from '../registry/room-boundaries'
import { untracked } from '../runtime/reader'
import {
  type ExtractedRoom,
  extractRooms,
  pointToTuple,
  sampleWallPointsForRoomDetection,
  WALL_JUNCTION_TOLERANCE,
} from './room-graph'
import { type BoundaryNode, RoomTopologyIndex } from './room-topology-index'

const facesByGeometry = new Map<string, ExtractedRoom[]>()
const incrementalIndexes = new Map<string, RoomTopologyIndex<ExtractedRoom>>()
const MAX_INCREMENTAL_INDEXES = 16
const frozenRingKeyCache = new WeakMap<object, string>()
let bypassCacheDepth = 0

export function withFloorRoomFacesCacheBypassed<T>(fn: () => T): T {
  bypassCacheDepth += 1
  try {
    return fn()
  } finally {
    bypassCacheDepth -= 1
  }
}

function isDeeplyFrozenRing(points: readonly (readonly number[])[]): boolean {
  if (!Object.isFrozen(points)) return false
  for (let i = 0; i < points.length; i += 1) {
    if (!Object.isFrozen(points[i])) return false
  }
  return true
}

function boundaryGeometrySignature(ordered: readonly BoundaryNode[]): string {
  let signature = ''
  for (let i = 0; i < ordered.length; i += 1) {
    const boundary = ordered[i]!
    if (boundary.metadata?.roomBoundary === false) continue
    if (roomBoundaryMode(boundary) === 'body') {
      signature += `${boundary.id},w,${boundary.start?.[0]},${boundary.start?.[1]},${boundary.end?.[0]},${boundary.end?.[1]},${boundary.curveOffset ?? 0},${boundary.thickness ?? ''},${boundary.justification ?? ''};`
    } else {
      signature += `${boundary.id},s,${boundary.start?.[0]},${boundary.start?.[1]},${boundary.end?.[0]},${boundary.end?.[1]};`
    }
  }
  return signature
}

function cacheFaces(signature: string, faces: ExtractedRoom[]) {
  facesByGeometry.set(signature, faces)
  if (facesByGeometry.size > 64) facesByGeometry.delete(facesByGeometry.keys().next().value!)
}

export function seedFloorRoomFaces(
  boundaries: readonly BoundaryNode[],
  rooms: ExtractedRoom[],
): void {
  if (bypassCacheDepth > 0 || boundaries.length === 0) return
  const ordered = [...boundaries].sort((a, b) => a.id.localeCompare(b.id))
  cacheFaces(boundaryGeometrySignature(ordered), rooms)
}

function snapshotBoundary(boundary: BoundaryNode): BoundaryNode {
  const raw = untracked(boundary)
  if (
    Object.isFrozen(raw) &&
    Object.isFrozen(raw.start) &&
    Object.isFrozen(raw.end) &&
    (!raw.metadata || Object.isFrozen(raw.metadata))
  ) {
    return raw
  }
  return {
    ...raw,
    start: [raw.start[0], raw.start[1]],
    end: [raw.end[0], raw.end[1]],
    metadata: raw.metadata ? { ...raw.metadata } : raw.metadata,
  }
}

function primaryIndexKey(ordered: readonly BoundaryNode[]): string | null {
  let levelId: string | null = null
  let hasSeparator = false
  for (let i = 0; i < ordered.length; i += 1) {
    const b = ordered[i]!
    if (roomBoundaryMode(b) === 'line') hasSeparator = true
    if (!levelId && b.parentId) levelId = b.parentId
  }
  return levelId ? `${levelId}:${hasSeparator ? 's' : 'w'}` : null
}

function createFacesTopologyIndex() {
  return new RoomTopologyIndex<ExtractedRoom>({
    detectRooms: extractRooms,
    sampleWall: (wall) => sampleWallPointsForRoomDetection(wall).map(pointToTuple),
    junctionTolerance: WALL_JUNCTION_TOLERANCE,
  })
}

export function floorRoomFaces(boundaries: BoundaryNode[]): ExtractedRoom[] {
  if (boundaries.length === 0) return []
  const ordered = [...boundaries].sort((a, b) => a.id.localeCompare(b.id))
  if (bypassCacheDepth > 0) return extractRooms(ordered, { bypassCache: true })
  const signature = boundaryGeometrySignature(ordered)
  const cached = facesByGeometry.get(signature)
  if (cached) return cached

  // `boundaryGeometrySignature` already read every geometry field on tracked views;
  // unwrap and snapshot mutable inputs before indexing so module-level caches never hold
  // scene-scoped proxies, alias in-place edits, or record extra reads for bucket keys.
  const rawOrdered = ordered.map(snapshotBoundary)
  let faces: ExtractedRoom[]
  const indexKey = rawOrdered.length >= 6 ? primaryIndexKey(rawOrdered) : null
  if (indexKey) {
    let index = incrementalIndexes.get(indexKey)
    if (index) {
      incrementalIndexes.delete(indexKey)
      incrementalIndexes.set(indexKey, index)
      const prevIds = index.getLevelWallIds(indexKey)
      let overlap = 0
      if (prevIds) {
        const nextIdSet = new Set<string>(rawOrdered.map((b) => b.id))
        for (const id of prevIds) {
          if (nextIdSet.has(id)) overlap += 1
        }
      }
      if (overlap < rawOrdered.length * 0.5) {
        index = createFacesTopologyIndex()
        incrementalIndexes.set(indexKey, index)
      }
    } else {
      index = createFacesTopologyIndex()
      incrementalIndexes.set(indexKey, index)
      if (incrementalIndexes.size > MAX_INCREMENTAL_INDEXES) {
        incrementalIndexes.delete(incrementalIndexes.keys().next().value!)
      }
    }
    faces = index.syncBoundaries(indexKey, rawOrdered)
  } else {
    faces = extractRooms(rawOrdered)
  }
  cacheFaces(signature, faces)
  return faces
}

function singleRingKey(points: readonly (readonly number[])[]): string {
  const frozen = isDeeplyFrozenRing(points)
  if (frozen) {
    const hit = frozenRingKeyCache.get(points)
    if (hit !== undefined) return hit
  }
  const key = points
    .map(([x, z]) => `${Math.round(x! * 1e6)},${Math.round(z! * 1e6)}`)
    .sort()
    .join(';')
  if (frozen) frozenRingKeyCache.set(points, key)
  return key
}

export function roomPolygonKey(
  polygon: readonly (readonly number[])[],
  holes: readonly (readonly (readonly number[])[])[] = [],
): string {
  const outer = singleRingKey(polygon)
  if (holes.length === 0) return outer
  return [outer, ...holes.map(singleRingKey).sort()].join('|')
}
