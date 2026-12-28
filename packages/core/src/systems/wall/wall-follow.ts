import { hasNativeTrait } from '../../schema/element-base-kinds'
import type { WallNode } from '../../schema/nodes/wall'
import type { AnyNode } from '../../schema/types'
import { areSemanticValuesEqual } from '../../utils/semantic-equal'
import { getWallCurveFrameAt, getWallCurveLength, getWallCurveStationAtPoint } from './wall-curve'
import { applyWallJoinPatch, planWallJoinEdit } from './wall-join-edit'
import { readWallJoins } from './wall-joins'
import { pointOnWallSegment } from './wall-mitering'

type Point = WallNode['start']
type Read = (id: string) => unknown
const same = (p: Point, q: Point) => p[0] === q[0] && p[1] === q[1]
function read(get: Read, id: string) {
  const w = get(id) as WallNode | undefined
  return hasNativeTrait(w, 'joins') && Array.isArray(w.links) ? w : undefined
}

/**
 * Where an end standing on `old` goes when that wall becomes `current`. Null when it is still on
 * the wall, however it was stretched: only a host that leaves its end carries it, or one that moves
 * as a whole.
 */
export function tapOnMovedWall(old: WallNode, current: WallNode, [x, y]: Point): Point | null {
  const dx = old.end[0] - old.start[0],
    dy = old.end[1] - old.start[1]
  const whole =
    Math.hypot(current.end[0] - current.start[0] - dx, current.end[1] - current.start[1] - dy) <
    1e-9
  if (!whole && pointOnWallSegment({ x, y }, current)) return null
  const t = ((x - old.start[0]) * dx + (y - old.start[1]) * dy) / (dx * dx + dy * dy)
  const to: Point = [
    current.start[0] + (current.end[0] - current.start[0]) * t,
    current.start[1] + (current.end[1] - current.start[1]) * t,
  ]
  // Rounding alone moves nothing, or every wall that ends along it would be written again.
  return Math.hypot(to[0] - x, to[1] - y) < 1e-9 ? null : to
}

/** Expand a local move before validation. Only read the moved rows and their direct
 * neighbours. The authority receives the completed edit and validates it independently. */
export function followWallEdits(
  before: Read,
  after: Read,
  changed: Iterable<string>,
  write: (id: string, data: Record<string, unknown>) => void,
) {
  const queue = new Set(changed)
  const stretched = new Set<string>()
  const reversed = new Set<string>()
  for (const id of queue) {
    const old = read(before, id),
      current = read(after, id)
    if (
      !old ||
      !current ||
      !old.links.length ||
      current.parentId !== old.parentId ||
      !areSemanticValuesEqual(current.links, old.links) ||
      (same(old.start, current.start) && same(old.end, current.end))
    )
      continue
    if (same(old.start, current.end) && same(old.end, current.start)) {
      reversed.add(id)
      continue
    }
    for (const link of old.links) {
      if (link.targetPort !== 'start' && link.targetPort !== 'end') continue
      if (
        (link.port === 'start' || link.port === 'end') &&
        same(old[link.port], current[link.port])
      )
        continue
      const peer = read(after, link.target),
        prev = read(before, link.target)
      if (
        !peer ||
        !prev ||
        !same(peer[link.targetPort], prev[link.targetPort]) ||
        !peer.links.some(
          (l) => l.target === id && l.targetPort === link.port && l.port === link.targetPort,
        )
      )
        continue
      let point: Point
      if (link.port === 'through') {
        const at = tapOnMovedWall(old, current, prev[link.targetPort])
        if (!at) continue
        point = at
      } else if (link.port === 'start' || link.port === 'end') {
        point = current[link.port]
      } else continue
      if (!same(peer[link.targetPort], point)) {
        write(peer.id, { [link.targetPort]: point })
        queue.add(peer.id)
        stretched.add(peer.id)
      }
    }
  }
  // A stretched start changes the chart origin. An opening whose own
  // station was not edited stays the same distance from the fixed end.
  for (const id of stretched) {
    const old = read(before, id),
      next = read(after, id)
    if (
      !old ||
      !next ||
      !same(old.end, next.end) ||
      same(old.start, next.start) ||
      !next.children?.length
    )
      continue
    const length = getWallCurveLength(next)
    const delta = length - getWallCurveLength(old)
    if (Math.abs(delta) < 1e-9) continue
    for (const key of next.children) {
      const prior = before(key) as AnyNode | undefined
      const child = after(key) as AnyNode | undefined
      if (
        !prior ||
        !child ||
        !(hasNativeTrait(child, 'wallCut') || ('wallId' in child && child.wallId === id)) ||
        prior.parentId !== id ||
        child.parentId !== id ||
        !('position' in prior) ||
        !('position' in child) ||
        !Array.isArray(child.position) ||
        !areSemanticValuesEqual(prior.position, child.position)
      )
        continue
      const x = child.position[0] + delta
      if ('surfaceBinding' in child && child.surfaceBinding) {
        if (
          'surfaceBinding' in prior &&
          areSemanticValuesEqual(child.surfaceBinding, prior.surfaceBinding)
        )
          write(key, {
            surfaceBinding: { ...child.surfaceBinding, u: child.surfaceBinding.u + delta },
          })
      } else
        write(key, {
          position: [x, child.position[1], child.position[2]],
          ...('wallT' in child && length > 0 ? { wallT: x / length } : {}),
        })
    }
  }
  if (!reversed.size) return
  const levels = new Set([...reversed].map((id) => read(before, id)?.parentId))
  for (const parentId of levels) {
    if (!parentId) continue
    const level = before(parentId) as { children: string[] }
    const walls = level.children.flatMap((id) => read(before, id) ?? [])
    let index = readWallJoins(walls, new Map(walls.map((w) => [w.id, w.links])))
    for (const id of reversed) {
      if (read(before, id)?.parentId !== parentId) continue
      const next = index.walls.map((w) => (w.id === id ? read(after, id)! : w))
      index = applyWallJoinPatch(
        index,
        planWallJoinEdit(index, next, { change: { kind: 'reverse', id } }).forward,
      )
    }
    for (const w of walls) {
      const row = index.links.get(w.id)!
      if (!areSemanticValuesEqual(row, w.links)) write(w.id, { links: [...row] })
    }
  }
}

type WallAnchor = {
  id: string
  parentId?: string
  wallId?: string | null
  wallT?: number | null
  along?: number
}

/** A storey may own devices that reference, but are not children of, a wall.
 * Project their station onto its replacement or release the missing mount.
 * Only a removed run requires reading its storey's children. */
export function followWallReplacements(
  before: Read,
  after: Read,
  changed: Iterable<string>,
  write: (id: string, data: Record<string, unknown>) => void,
) {
  const removed = new Map<string, WallNode>()
  const replacements: WallNode[] = []
  for (const id of changed) {
    const old = read(before, id)
    if (old && !after(id)) removed.set(id, old)
    else {
      const wall = read(after, id)
      if (wall && (!old || !same(wall.start, old.start) || !same(wall.end, old.end)))
        replacements.push(wall)
    }
  }
  if (!removed.size) return
  for (const level of new Set([...removed.values()].map((wall) => wall.parentId))) {
    if (!level) continue
    const parent = after(level) as { children?: string[] } | undefined
    for (const id of parent?.children ?? []) {
      const node = after(id) as WallAnchor | undefined
      if (!node?.wallId || node.parentId !== level) continue
      if (after(node.wallId)) continue
      // A split and rejoin may have projected this device onto a temporary
      // piece. Its original station is the only one in the old wall's chart.
      const prior = before(id) as WallAnchor | undefined
      const old = prior?.wallId && removed.get(prior.wallId)
      if (!old || !prior) continue
      const anchor = node.wallId === old.id ? node : prior
      const t =
        anchor.wallT ?? (anchor.along != null ? anchor.along / getWallCurveLength(old) : 0.5)
      const { point } = getWallCurveFrameAt(old, t)
      const mount = replacements.find((wall) => {
        if (wall.parentId !== level) return false
        const station = getWallCurveStationAtPoint(wall, [point.x, point.y])
        const projected = getWallCurveFrameAt(wall, station).point
        return Math.hypot(point.x - projected.x, point.y - projected.y) <= 1e-6
      })
      const station = mount && getWallCurveStationAtPoint(mount, [point.x, point.y])
      write(id, {
        wallId: mount?.id,
        ...(node.wallT != null ? { wallT: station } : {}),
        ...(node.along != null && mount && station != null
          ? { along: station * getWallCurveLength(mount) }
          : {}),
      })
    }
  }
}
