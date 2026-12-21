import { floorRoomFaces } from '../../lib/floor-room-faces'
import { WALL_JUNCTION_TOLERANCE } from '../../lib/room-graph'
import type { BoundaryNode, BoundarySpan } from '../../lib/room-topology-index'
import type { SceneNodes } from '../../lib/structure-kernel'
import { queryNodes } from '../../runtime/node-queries'
import { nodeRecordVersion } from '../../runtime/record-edits'
import type { WallNode } from '../../schema'
import { getWallArcData, getWallCurveFrameAt } from './wall-curve'

/**
 * Metres along a wall's reference line at a station of its chord, as room spans give them: on a
 * curve the chord's stations crowd toward the ends, where a short stretch of chord is a long one
 * of wall. An arc's point at a station is found by bisection (its stations rise along it, an arc
 * being no wider than a half circle), its length in proportion to its angle.
 */
function metresAlong(wall: WallNode): (t: number) => number {
  const [x0, z0] = wall.start
  const [dx, dz] = [wall.end[0] - x0, wall.end[1] - z0]
  const chord2 = dx * dx + dz * dz
  const arc = getWallArcData(wall)
  if (!arc) return (t) => t * Math.sqrt(chord2)
  const station = (s: number) => {
    const { point } = getWallCurveFrameAt(wall, s)
    return ((point.x - x0) * dx + (point.y - z0) * dz) / chord2
  }
  const length = Math.abs(arc.delta) * arc.radius
  return (t) => {
    let [low, high] = [0, 1]
    for (let step = 0; step < 40; step += 1) {
      const middle = (low + high) / 2
      if (station(middle) < t) low = middle
      else high = middle
    }
    return high * length
  }
}

/** How much of a wall face rooms stand on: none of it, part of it, or all of it. */
export type RoomFaceCover = 'none' | 'part' | 'whole'

const levelSpansMemo = new WeakMap<
  object,
  { version: number; byLevel: Map<string, Map<string, BoundarySpan[]>> }
>()

const NULL_LEVEL_KEY = '__root__'

function spansForLevel(
  nodes: SceneNodes,
  parentId: string | null | undefined,
): Map<string, BoundarySpan[]> {
  const version = nodeRecordVersion(nodes)
  const levelKey = parentId ?? NULL_LEVEL_KEY
  if (version !== undefined) {
    let entry = levelSpansMemo.get(nodes)
    if (!entry || entry.version !== version) {
      entry = { version, byLevel: new Map() }
      levelSpansMemo.set(nodes, entry)
    }
    const cached = entry.byLevel.get(levelKey)
    if (cached) return cached
    const byWall = buildLevelSpans(nodes, parentId)
    entry.byLevel.set(levelKey, byWall)
    return byWall
  }
  return buildLevelSpans(nodes, parentId)
}

function buildLevelSpans(
  nodes: SceneNodes,
  parentId: string | null | undefined,
): Map<string, BoundarySpan[]> {
  const boundaries = queryNodes<BoundaryNode>(nodes, {
    type: ['wall', 'separator'],
    parentId: parentId ?? null,
  })
  const byWall = new Map<string, BoundarySpan[]>()
  for (const room of floorRoomFaces(boundaries)) {
    for (const span of room.spans) {
      if (!(span.t1 > span.t0)) continue
      let list = byWall.get(span.boundaryId)
      if (!list) {
        list = []
        byWall.set(span.boundaryId, list)
      }
      list.push(span)
    }
  }
  return byWall
}

/**
 * How much of each face of a wall its rooms stand on: one face for an outside wall, both for a
 * partition, part of a face where the wall runs on past its rooms (into a garden, say). A gap shorter
 * than the junction tolerance, measured along the wall, is no gap.
 */
export function roomFaceCover(nodes: SceneNodes, wallId: string): Record<'a' | 'b', RoomFaceCover> {
  const wall = nodes[wallId]
  if (wall?.type !== 'wall') throw Error('Select a wall.')
  const spans = spansForLevel(nodes, wall.parentId).get(wallId) ?? []
  const along = metresAlong(wall)
  const gap = (from: number, to: number) => along(to) - along(from) > WALL_JUNCTION_TOLERANCE
  const cover = (face: 'a' | 'b'): RoomFaceCover => {
    const onFace = spans.filter((span) => span.face === face).sort((p, q) => p.t0 - q.t0)
    if (!onFace.length) return 'none'
    let reach = 0
    for (const span of onFace) {
      if (gap(reach, span.t0)) return 'part'
      reach = Math.max(reach, span.t1)
    }
    return gap(reach, 1) ? 'part' : 'whole'
  }
  return { a: cover('a'), b: cover('b') }
}

export function roomSideFaces(
  nodes: SceneNodes,
  wallId: string,
): { inside: 'a' | 'b' | null; outside: 'a' | 'b' | null } {
  const cover = roomFaceCover(nodes, wallId)
  const sides = (['a', 'b'] as const).filter((face) => cover[face] !== 'none')
  if (sides.length !== 1) return { inside: null, outside: null }
  const inside = sides[0]!
  return { inside, outside: inside === 'a' ? 'b' : 'a' }
}
