import {
  type DoorNode,
  type DoorSlidingStyle,
  doorMounting,
  doorMountingOffset,
  doorSlidingStyle,
  isOutboardSlidingStyle,
} from '../schema/nodes/door'

/** How far each outboard leaf laps the next one toward its parking side, and the jamb (m). */
export const SLIDING_LEAF_LAP = 0.03
/** Depth of a sliding leaf (m), as the door builder makes it. */
export const SLIDING_LEAF_DEPTH = 0.04
/** Clearance between two neighbouring tracks (m). */
export const SLIDING_TRACK_GAP = 0.01

const LEAF_COUNTS: Record<DoorSlidingStyle, readonly DoorNode['leafCount'][]> = {
  patio: [2, 3, 4],
  bypass: [2, 3, 4],
  single: [1],
  'bi-parting': [2],
  // The preset's count first: three leaves on one side, three per side at the centre.
  telescopic: [3, 2],
  'telescopic-bi-parting': [6, 4],
}

type SlidingDoor = Pick<
  DoorNode,
  'width' | 'frameThickness' | 'leafCount' | 'slideDirection' | 'sidelightLeft' | 'sidelightRight'
> &
  Partial<
    Pick<DoorNode, 'doorType' | 'openingKind' | 'slidingStyle' | 'mounting' | 'mountingOffset'>
  >

/** The leaf counts a sliding style allows, the first being the one its preset writes. */
export function slidingStyleLeafCounts(style: DoorSlidingStyle): readonly DoorNode['leafCount'][] {
  return LEAF_COUNTS[style]
}

/** The stored leaf count, or the nearest one the door's sliding style allows (the lower on a tie). */
export function doorSlidingLeafCount(
  door: Pick<DoorNode, 'leafCount' | 'slidingStyle'>,
): DoorNode['leafCount'] {
  const allowed = LEAF_COUNTS[doorSlidingStyle(door)]
  return allowed.reduce((best, count) =>
    Math.abs(count - door.leafCount) < Math.abs(best - door.leafCount) ? count : best,
  )
}

export type SlidingLeaf = {
  side: 'left' | 'right'
  /** 1 is the track nearest the frame plane, carrying the leaf nearest the parking side. */
  track: number
  /** Leaf centre at the closed pose, door-local x from `door.position` (m). */
  x: number
  width: number
  /** Signed x displacement fully open; the leaf sits at `x + travel · operationState`. */
  travel: number
}

type Side = { side: 'left' | 'right'; dir: -1 | 1; room: number }

function outboardSides(
  door: SlidingDoor,
): { style: DoorSlidingStyle; inside: number; sides: Side[] } | null {
  const style = doorSlidingStyle(door)
  if (
    door.doorType !== 'sliding' ||
    door.openingKind === 'opening' ||
    !isOutboardSlidingStyle(style)
  )
    return null
  const face = doorMounting(door) === 'face'
  // In the reveal a leaf parks behind its side panel, inside the panel's frame member.
  const room = (sidelight: number | undefined) =>
    face ? Number.POSITIVE_INFINITY : Math.max(0, (sidelight ?? 0) - door.frameThickness)
  const left: Side = { side: 'left', dir: -1, room: room(door.sidelightLeft) }
  const right: Side = { side: 'right', dir: 1, room: room(door.sidelightRight) }
  const sides =
    style === 'bi-parting' || style === 'telescopic-bi-parting'
      ? [left, right]
      : [door.slideDirection === 'right' ? right : left]
  return { style, inside: door.width - 2 * door.frameThickness, sides }
}

/**
 * The leaves of an outboard sliding door (single, bi-parting, telescopic), closed, with how far
 * each travels. Each side's zone of the leaf opening is split into `n` pitches; leaf `i` (1 nearest
 * the parking side) is a pitch plus a lap wide, rides track `i` and travels `i·p − δ`, `δ` being
 * how far the parked stack still intrudes into the opening once the side panel's room is used. So
 * telescopic leaves move at 1:2:…:n and all of a side's leaves end stacked. Empty for any other door.
 */
export function getSlidingLeaves(door: SlidingDoor): SlidingLeaf[] {
  const layout = outboardSides(door)
  if (!layout) return []
  const perSide =
    doorSlidingLeafCount({ ...door, slidingStyle: layout.style }) / layout.sides.length
  const pitch = layout.inside / layout.sides.length / perSide
  const width = pitch + SLIDING_LEAF_LAP
  return layout.sides.flatMap(({ side, dir, room }) => {
    const intrusion = Math.max(0, width - room)
    const jamb = (dir * layout.inside) / 2
    return Array.from({ length: perSide }, (_, index) => {
      const track = index + 1
      return {
        side,
        track,
        x: jamb - dir * (track * pitch - width / 2),
        width,
        travel: dir * Math.max(0, track * pitch - intrusion),
      }
    })
  })
}

/**
 * Door-local z of an outboard sliding track (m): track `i` stands `i` leaf depths and gaps in front
 * of the frame plane, toward the door's front face, where the operator is. A face-mounted door's
 * tracks also clear the wall face by `mountingOffset`. The frame and fixed panels stay at z = 0.
 */
export function slidingTrackZ(
  door: Pick<DoorNode, 'mounting' | 'mountingOffset'>,
  track: number,
  frameDepth: number,
): number {
  const face = doorMounting(door) === 'face' ? frameDepth / 2 + doorMountingOffset(door) : 0
  return face + track * (SLIDING_LEAF_DEPTH + SLIDING_TRACK_GAP)
}

/**
 * The span a person walks through at `operationState = t`, door-local x from `door.position` (the
 * leaf opening's centre): `right − left` is the clear width. An outboard sliding door clears what
 * its leading leaves have travelled, off-centre for a single leaf or uneven side panels; any other
 * door keeps the width between its frame members (a frameless opening, its width), open or not.
 */
export function getDoorClearSpan(door: SlidingDoor, t = 1): { left: number; right: number } {
  const layout = outboardSides(door)
  if (!layout) {
    const clear = door.openingKind === 'opening' ? door.width : door.width - 2 * door.frameThickness
    return { left: -clear / 2, right: clear / 2 }
  }
  // A one-sided door clears from the far jamb; each moving side, up to its leading leaf's edge.
  const span = { left: -layout.inside / 2, right: layout.inside / 2 }
  const leaves = getSlidingLeaves(door)
  for (const { side, dir } of layout.sides) {
    const lead = leaves.filter((leaf) => leaf.side === side).at(-1)!
    span[side] = lead.x - (dir * lead.width) / 2 + lead.travel * t
  }
  return span
}
