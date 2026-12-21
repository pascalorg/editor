import {
  type DoorNode,
  type DoorSlidingStyle,
  doorFloorGuide,
  doorMounting,
  doorMountingOffset,
  doorMountingOverlap,
  doorOperator,
  doorOperatorHeight,
  doorSlidingStyle,
  isOutboardSlidingStyle,
} from '../schema/nodes/door'
import { OPENING_CASING_PROUD } from '../schema/nodes/opening-types'
import { type DoorOpeningInput, getDoorOpeningSize } from './door-opening'
import { resolveOpeningFrameDepth } from './opening-frame-depth'

/** How far each outboard leaf laps the next one toward its parking side, and the jamb (m). */
export const SLIDING_LEAF_LAP = 0.03
/** Depth of a sliding leaf (m), as the door builder makes it. */
export const SLIDING_LEAF_DEPTH = 0.04
/** Clearance between two neighbouring tracks (m). */
export const SLIDING_TRACK_GAP = 0.01
/** How far an exposed operator box stands in front of the leaves it carries (m). */
export const OPERATOR_BOX_CLEARANCE = 0.04
/** Height of the cover strip a flush operator shows over the leaf tops (m). */
export const OPERATOR_COVER_HEIGHT = 0.1
/** Height of the head rail the leaves hang from (m). */
export const SLIDING_RAIL_HEIGHT = 0.03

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
    Pick<
      DoorNode,
      | 'doorType'
      | 'openingKind'
      | 'slidingStyle'
      | 'mounting'
      | 'mountingOffset'
      | 'mountingOverlap'
    >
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

/**
 * `inside` is the leaf opening between the frame members; `covered`, the span the closed leaves
 * cover: the leaf opening, or on the wall face that plus `mountingOverlap` past each jamb.
 */
function outboardSides(
  door: SlidingDoor,
): { style: DoorSlidingStyle; inside: number; covered: number; sides: Side[] } | null {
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
  const inside = door.width - 2 * door.frameThickness
  return { style, inside, covered: face ? inside + 2 * doorMountingOverlap(door) : inside, sides }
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
  const pitch = layout.covered / layout.sides.length / perSide
  const width = pitch + SLIDING_LEAF_LAP
  return layout.sides.flatMap(({ side, dir, room }) => {
    const intrusion = Math.max(0, width - room)
    const jamb = (dir * layout.covered) / 2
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
 * How deep a door stands in its host (m): its frame's resolved depth, and the wall's thickness.
 * The frame may be shallower than the wall (or deeper, standing proud of it), so the wall's faces
 * are read from the wall, not from the frame.
 */
export type DoorDepth = { frame: number; wall: number }

/**
 * A door's depth in a wall `wallThickness` thick: its frame's resolved depth (the wall's, unless
 * it has its own) and the wall's. The one source the 3D door, the plan and the usage field read.
 */
export function getDoorDepth(door: Pick<DoorNode, 'frameDepth'>, wallThickness: number): DoorDepth {
  return { frame: resolveOpeningFrameDepth(door, wallThickness), wall: wallThickness }
}

/**
 * How far in front of a door's centre plane its host wall's faces stand, door-local z (m): `front`
 * on the door's front face, `back` behind it, each the farther of the wall face and the frame's
 * face, so a frame standing proud of the wall is cleared too. A door set off the wall's centre
 * plane (`position[2]`) has one face nearer than the other.
 */
export function doorWallFaces(
  door: Partial<Pick<DoorNode, 'position' | 'rotation'>>,
  depth: DoorDepth,
): { front: number; back: number } {
  const shift = (door.position?.[2] ?? 0) * Math.cos(door.rotation?.[1] ?? 0)
  return {
    front: Math.max(depth.frame / 2, depth.wall / 2 - shift),
    back: Math.max(depth.frame / 2, depth.wall / 2 + shift),
  }
}

/**
 * Door-local z of an outboard sliding track (m): track `i` stands `i` leaf depths and gaps toward
 * the door's front face, where the operator is. The jambs and fixed panels run the whole frame
 * depth, so in the reveal track 1 clears the frame's front face by one gap; a face-mounted door's
 * tracks also clear the wall's front face (or a frame standing proud of it) by `mountingOffset`.
 */
export function slidingTrackZ(
  door: Partial<Pick<DoorNode, 'mounting' | 'mountingOffset' | 'position' | 'rotation'>>,
  track: number,
  depth: DoorDepth,
): number {
  const face =
    doorMounting(door) === 'face'
      ? doorWallFaces(door, depth).front + doorMountingOffset(door)
      : depth.frame / 2 - SLIDING_LEAF_DEPTH / 2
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
  // A face-mounted leaf laps past the jambs: the passage stays within the leaf opening.
  const half = layout.inside / 2
  for (const { side, dir } of layout.sides) {
    const lead = leaves.filter((leaf) => leaf.side === side).at(-1)!
    span[side] = Math.max(-half, Math.min(half, lead.x - (dir * lead.width) / 2 + lead.travel * t))
  }
  return span
}

/** A box in door-local metres: x from `door.position`, y up from the leaf opening's bottom, z. */
export type DoorLocalBox = {
  left: number
  right: number
  bottom: number
  top: number
  back: number
  front: number
}

/** The span the rail runs: every leaf, closed and fully open. */
function railSpan(leaves: SlidingLeaf[]): { left: number; right: number } {
  const edges = leaves.flatMap((leaf) => [
    leaf.x - leaf.width / 2,
    leaf.x + leaf.width / 2,
    leaf.x + leaf.travel - leaf.width / 2,
    leaf.x + leaf.travel + leaf.width / 2,
  ])
  return { left: Math.min(...edges), right: Math.max(...edges) }
}

/**
 * Where an automatic sliding door's leaves stand: their top above the leaf opening's bottom (a
 * face-mounted leaf laps the head by `mountingOverlap`), and the front of the track stack.
 */
export function getSlidingLeafStack(
  door: SlidingDoor & Pick<DoorNode, 'height'> & Partial<Pick<DoorNode, 'position' | 'rotation'>>,
  depth: DoorDepth,
): { top: number; front: number; back: number } | null {
  const leaves = getSlidingLeaves(door)
  if (!leaves.length) return null
  const tracks = Math.max(...leaves.map((leaf) => leaf.track))
  return {
    top: door.height + (doorMounting(door) === 'face' ? doorMountingOverlap(door) : 0),
    front: slidingTrackZ(door, tracks, depth) + SLIDING_LEAF_DEPTH / 2,
    back: slidingTrackZ(door, 1, depth) - SLIDING_LEAF_DEPTH / 2,
  }
}

/**
 * The head rail an automatic sliding door's leaves hang from, whatever its operator: as long as
 * the leaves run closed and open, as deep as their stack. On the wall face it sits on the leaf
 * tops, which lap the head; in the reveal it hangs under the frame's head, inside the cutout. Null
 * for any other door.
 */
export function getSlidingRail(
  door: SlidingDoor & Pick<DoorNode, 'height'> & Partial<Pick<DoorNode, 'position' | 'rotation'>>,
  depth: DoorDepth,
): DoorLocalBox | null {
  const stack = getSlidingLeafStack(door, depth)
  if (!stack) return null
  const span = railSpan(getSlidingLeaves(door))
  const across = { back: stack.back, front: stack.front }
  if (doorMounting(door) === 'face')
    return { ...span, bottom: stack.top, top: stack.top + SLIDING_RAIL_HEIGHT, ...across }
  const bottom = door.height - door.frameThickness
  return { ...span, bottom, top: Math.min(door.height, bottom + SLIDING_RAIL_HEIGHT), ...across }
}

/**
 * The visible part of an automatic sliding door's operator, or null (no operator, or a hidden one).
 * - exposed, in the reveal: a box filling the cutout's head, across the whole cutout and the wall
 *   depth, standing proud of the front face far enough to cover the track stack;
 * - exposed, on the wall face: a box on the face right over the leaves, as long as the rail, its
 *   back off the face by a casing's projection so it clears the casing there;
 * - flush: the operator is in the structure; a cover strip shows over the leaf tops, in front of
 *   the stack, as long as the rail.
 */
export function getDoorOperatorBox(
  door: SlidingDoor &
    Pick<DoorNode, 'height'> &
    Partial<
      Pick<
        DoorNode,
        'operator' | 'operatorHeight' | 'transomHeight' | 'source' | 'position' | 'rotation'
      >
    >,
  depth: DoorDepth,
): (DoorLocalBox & { kind: 'exposed' | 'flush' }) | null {
  const operator = doorOperator(door)
  const stack = getSlidingLeafStack(door, depth)
  if (door.source || !stack || (operator !== 'exposed' && operator !== 'flush')) return null
  const rail = railSpan(getSlidingLeaves(door))
  if (operator === 'flush')
    return {
      kind: 'flush',
      ...rail,
      bottom: stack.top - OPERATOR_COVER_HEIGHT,
      top: stack.top,
      back: stack.front,
      front: stack.front + 0.01,
    }
  // An exposed box reaches the wall's face: it stands on it, clear of a casing there, or fills
  // the cutout's head through it.
  const walls = doorWallFaces(door, depth)
  const front = Math.max(walls.front, stack.front + OPERATOR_BOX_CLEARANCE)
  if (doorMounting(door) === 'face')
    return {
      kind: 'exposed',
      ...rail,
      bottom: stack.top,
      top: stack.top + doorOperatorHeight(door),
      back: walls.front + OPENING_CASING_PROUD,
      front: Math.max(front, walls.front + OPENING_CASING_PROUD),
    }
  const size = getDoorOpeningSize(door)
  return {
    kind: 'exposed',
    left: -size.leafOffsetX - size.width / 2,
    right: -size.leafOffsetX + size.width / 2,
    bottom: door.height,
    top: door.height + size.headHeight,
    back: -walls.back,
    front,
  }
}

/**
 * The floor guides of an automatic sliding door, door-local boxes on the floor: a floor track
 * under the whole rail, or one guide pin per moving side by the jamb its leaves pass, under every
 * track. None for `floorGuide: 'none'` or any other door.
 */
export function getDoorFloorGuides(
  door: SlidingDoor &
    Pick<DoorNode, 'height'> &
    Partial<Pick<DoorNode, 'floorGuide' | 'position' | 'rotation'>>,
  depth: DoorDepth,
): DoorLocalBox[] {
  const layout = outboardSides(door)
  const stack = getSlidingLeafStack(door, depth)
  if (!layout || !stack) return []
  const guide = doorFloorGuide(door)
  if (guide === 'none') return []
  const across = { back: stack.back - 0.005, front: stack.front + 0.005 }
  if (guide === 'track')
    return [{ ...railSpan(getSlidingLeaves(door)), bottom: 0, top: 0.01, ...across }]
  return layout.sides.map(({ dir }) => {
    const x = (dir * layout.inside) / 2 + dir * 0.03
    return { left: x - 0.02, right: x + 0.02, bottom: 0, top: 0.015, ...across }
  })
}

/**
 * How high above its bottom a door reaches: its cutout, or higher where an automatic sliding door
 * on the wall face carries parts over its head there, outside the cutout but needing the wall
 * above it: the leaves lapping the head by `mountingOverlap`, the rail they hang from and, for an
 * exposed operator, the box over them. Every operator counts, none included.
 */
export function getDoorHeadroom(
  door: DoorOpeningInput &
    Partial<
      Pick<
        DoorNode,
        | 'mountingOverlap'
        | 'frameThickness'
        | 'leafCount'
        | 'slideDirection'
        | 'position'
        | 'rotation'
      >
    >,
): number {
  const { height } = getDoorOpeningSize(door)
  if (door.source || doorMounting(door) !== 'face') return height
  // Only heights are read here: the depth across the wall does not matter.
  const sliding = {
    ...door,
    frameThickness: door.frameThickness ?? 0,
    leafCount: door.leafCount ?? 1,
    slideDirection: door.slideDirection ?? 'left',
  } as SlidingDoor & Pick<DoorNode, 'height'>
  const flat = { frame: 0, wall: 0 }
  const parts = [getSlidingRail(sliding, flat), getDoorOperatorBox(sliding, flat)]
  return Math.max(height, ...parts.map((part) => part?.top ?? 0))
}
