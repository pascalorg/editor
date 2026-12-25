import { type CanonicalHandleDescriptor, type PointRole, pointInPolygon2D } from '@pascal-app/core'
import { isWholeMove } from './gizmo-handles'

type Point = readonly number[]
export type SpacedGrip = {
  at: Point
  /** Where it gives way to, when it stands too near one before it. Null for one that marks a point. */
  out: Point | null
  /** How far its hit area reaches, in the units of `at`. */
  reach: number
}
/** The least distance between the middles of two grips, in pixels. */
export const GRIP_GAP = 24
/** Two points nearer than this are drawn over each other: the first alone shows. */
export const POINT_GAP = 13
/** How near the pointer comes to an outline before the points it may gain show, in pixels. */
const OUTLINE_NEAR = 28
/** The part of the two reaches that keeps their drawn tips apart: hit areas are round, arrows are not. */
const CLEAR = 0.85
const STEP = 0.04
const STEPS = 150

/** What a grip is, for the rules that keep the grips of a node apart and show them, in both views. */
export type GripPart = {
  /** A point (a dot), a side of an outline (an arrow clear of it), the whole node, or another arrow. */
  role: PointRole | 'side' | 'whole' | 'arrow'
  /** Which grips keep their place: marks on an outline first, then what resizes, turns and moves. */
  rank: number
  /** The outline it belongs to, so that its corners and what it may gain go together. */
  shape?: string
  /** The one axis it gives way along. */
  axis?: 'x' | 'y' | 'z'
  /** It works in the upright plane of its node. */
  upright?: boolean
}

export function gripPart(handle: CanonicalHandleDescriptor): GripPart {
  const upright = 'plane' in handle && handle.plane === 'node-normal'
  if (handle.kind === 'extent') return { role: 'arrow', rank: 1, axis: handle.axis }
  if (handle.kind === 'angle') return { role: 'arrow', rank: 2 }
  if (handle.kind === 'action') {
    if (handle.shape === 'corner-picker') return { role: handle.role ?? 'corner', rank: 0 }
    const whole = handle.shape === 'move-cross'
    return { role: whole ? 'whole' : 'arrow', rank: whole ? 3 : 1, upright }
  }
  if (isWholeMove(handle)) return { role: 'whole', rank: 0 }
  if (handle.mover) return { role: 'whole', rank: 3, upright }
  const shape = handle.list?.field ?? handle.field
  return handle.axis
    ? { role: 'side', rank: 1, shape, upright }
    : { role: handle.role ?? 'corner', rank: 0, shape }
}

/** A point that is free on its plane: a dot. Everything else says its direction with arrows. */
export const isPoint = ({ role }: GripPart) =>
  role === 'corner' || role === 'add' || role === 'quiet'

/** Which of a node's handles is in hand: taking a point that is added holds the corner it becomes. */
export function heldGrip(
  handles: readonly CanonicalHandleDescriptor[],
  index: number | null,
): number | null {
  const taken = index === null ? undefined : handles[index]
  if (taken?.kind !== 'point' || taken.role !== 'add') return index
  const corner = handles.findIndex(
    (handle) => handle.kind === 'point' && handle.role !== 'add' && handle.field === taken.becomes,
  )
  return corner < 0 ? null : corner
}

/**
 * How far the pointer is from where it counts as at an outline (in it, or beside it), all in
 * pixels: negative while it is. Until it has gone that far nothing changes.
 */
export function pastOutline(
  pointer: readonly [number, number],
  outline: readonly (readonly [number, number])[],
): number {
  let nearest = Number.POSITIVE_INFINITY
  for (const [i, a] of outline.entries()) {
    const b = outline[(i + 1) % outline.length]!
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]]
    const along = Math.max(
      0,
      Math.min(1, ((pointer[0] - a[0]) * dx + (pointer[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)),
    )
    nearest = Math.min(
      nearest,
      Math.hypot(pointer[0] - a[0] - dx * along, pointer[1] - a[1] - dy * along),
    )
  }
  const inside =
    outline.length >= 3 && pointInPolygon2D(pointer as [number, number], outline as never)
  return (inside ? -nearest : nearest) - OUTLINE_NEAR
}

/** The way out of the middle of the others, along the plane or the line the grip works in. */
export function gripWay(
  { rank, axis: line, upright }: GripPart,
  at: Point,
  middle: Point,
): Point | null {
  if (rank === 0) return null
  const off = at.map((value, axis) => value - middle[axis]!)
  if (line) {
    const own = { x: 0, y: 1, z: 2 }[line]
    return off.map((value, axis) => (axis === own ? Math.sign(value) || 1 : 0))
  }
  const across = upright ? 1 : 2
  const along = Math.abs(off[0]!) > Math.abs(off[across]!)
  return along
    ? [Math.sign(off[0]!), 0, 0]
    : off.map((value, axis) => (axis === across ? Math.sign(value) || (upright ? -1 : 1) : 0))
}

/** What stands on the screen, found by where it is: looking around one costs the same among many. */
export class ScreenPlaces<T extends { x: number; y: number }> {
  private readonly cells = new Map<string, T[]>()
  private readonly all: T[] = []
  constructor(private readonly cell: number) {}
  add(place: T) {
    this.all.push(place)
    const key = `${Math.floor(place.x / this.cell)} ${Math.floor(place.y / this.cell)}`
    const cell = this.cells.get(key)
    if (cell) cell.push(place)
    else this.cells.set(key, [place])
  }
  /** At least all that are nearer than `within`. */
  near({ x, y }: { x: number; y: number }, within: number): readonly T[] {
    const reach = Math.ceil(within / this.cell)
    if (!((2 * reach + 1) ** 2 < this.all.length)) return this.all
    const [column, row] = [Math.floor(x / this.cell), Math.floor(y / this.cell)]
    const found: T[] = []
    for (let i = column - reach; i <= column + reach; i++)
      for (let j = row - reach; j <= row + reach; j++)
        found.push(...(this.cells.get(`${i} ${j}`) ?? []))
    return found
  }
}

/**
 * How far each grip gives way so that no two come nearer on the screen than `GRIP_GAP`, nor
 * touch each other. `project` gives a point's pixels and how many a unit takes there.
 */
export function spaceGrips(
  grips: readonly SpacedGrip[],
  project: (at: Point) => { x: number; y: number; scale: number } | null,
): number[] {
  const kept = new ScreenPlaces<{ x: number; y: number; reach: number }>(2 * GRIP_GAP)
  let widest = 0
  return grips.map(({ at, out, reach }) => {
    let best = 0
    let room = Number.NEGATIVE_INFINITY
    let place: { x: number; y: number; reach: number } | null = null
    for (let step = 0; step <= (out ? STEPS : 0); step++) {
      const moved = step * Math.max(STEP, reach / 4)
      const seen = project(at.map((value, axis) => value + moved * (out?.[axis] ?? 0)))
      if (!seen) break
      const own = { x: seen.x, y: seen.y, reach: reach * seen.scale }
      if (!out) {
        place = own
        break
      }
      let spare = Number.POSITIVE_INFINITY
      for (const other of kept.near(own, Math.max(GRIP_GAP, CLEAR * (widest + own.reach))))
        spare = Math.min(
          spare,
          Math.hypot(own.x - other.x, own.y - other.y) -
            Math.max(GRIP_GAP, CLEAR * (other.reach + own.reach)),
        )
      // Looked at along its way it gains nothing: it stays where it has most room.
      if (spare > room + 1e-3) [best, room, place] = [moved, spare, own]
      if (spare >= 0) break
    }
    if (place) {
      kept.add(place)
      widest = Math.max(widest, place.reach)
    }
    return best
  })
}
