import { getDoorOpeningSize } from '../lib/door-opening'
import { getDoorHeadroom } from '../lib/door-sliding'
import { openingHostFacing } from '../lib/opening-casing'
import {
  supportSegmentAt,
  upperOpeningFloor,
  wallBottomUnderOpening,
  wallSupportForNodes,
} from '../lib/opening-floor-datum'
import type { OpeningRoom } from '../registry/types'
import type { WallRect } from '../registry/wall-opening'
import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  getScaledDimensions,
  type WallNode,
} from '../schema'
import { hasNativeTrait, isNativeDoor } from '../schema/element-base-kinds'
import { getCurtainWallConfig } from '../schema/nodes/curtain-wall'
import { getWallTop, getWallTopLine, getWallTopOver } from '../services/storey'
import { getWallCurveLength } from '../systems/wall/wall-curve'
import {
  highestWallTop,
  lowestWallTop,
  type WallTopLine,
  wallOpeningCentres,
} from '../systems/wall/wall-top'
import { NEW_DOOR_FRAME_THICKNESS } from './door-types'
import { wallOpeningFaceBand, wallOpeningOf } from './wall-opening-of'

type Nodes = Readonly<Record<string, AnyNode>>

/** 1 µm: below any buildable difference, above floating-point noise. */
export const TOUCHING = 1e-6

export const metres = (value: number) => `${value.toFixed(2)} m`

/**
 * Available wall-local Y span for an opening hosted on `wall` at chord fraction `t` (0 start,
 * 1 end; see `getWallChordFractionAt`): the wall's resolved top (storey plane for plane-bound walls, stored height for explicit
 * ones, sloped by `endHeightOffset`) minus the wall's elected slab base, the ceiling an opening's
 * top edge must stay under.
 */
export function resolveWallOpeningCeiling(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  t: number,
): number {
  const support = wallSupportForNodes(wall, nodes)
  return (
    getWallTop(wall, wall.parentId ?? '', nodes as Record<string, AnyNode>, support.elevation, t) -
    support.elevation
  )
}

/** The lowest opening ceiling over arc-length stations `[left, right]` (see `getWallTopOver`). */
export function wallOpeningCeilingOver(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  left: number,
  right: number,
): number {
  const support = wallSupportForNodes(wall, nodes)
  return (
    getWallTopOver(
      wall,
      wall.parentId ?? '',
      nodes as Record<string, AnyNode>,
      support.elevation,
      left,
      right,
    ) - support.elevation
  )
}

/** The wall's top along its line, over the base its openings are measured from. */
export function wallOpeningTopLine(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
): WallTopLine {
  const { elevation } = wallSupportForNodes(wall, nodes)
  return getWallTopLine(wall, wall.parentId ?? '', nodes as Record<string, AnyNode>, elevation)
}

const isLevel = (line: WallTopLine) => highestWallTop(line) - lowestWallTop(line) < 1e-6

/**
 * Whether a wall's top slopes or is raked. Only then can an opening too tall for it be told so with
 * the slope (`refuseOpeningAboveSlope`); on a flat top it is too tall for the wall's height.
 */
export function wallTopSlopes(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
): boolean {
  return !isLevel(wallOpeningTopLine(wall, nodes))
}

/**
 * The centres in `[min, max]` nearest `x` where every part, `bottom` up, stays under a top that is
 * not flat, or null when there are none. A flat top keeps the whole range: there the editor clamps
 * and the agent path refuses an opening that is too tall, exactly as before tops could slope.
 */
function centresUnderCeiling(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  parts: readonly Pick<WallRect, 'left' | 'right' | 'top'>[],
  bottom: number,
  min: number,
  max: number,
  x: number,
): [number, number] | null {
  const line = wallOpeningTopLine(wall, nodes)
  if (isLevel(line)) return [min, max]
  let ranges: [number, number][] = [[min, max]]
  for (const { left, right, top } of parts) {
    const middle = (left + right) / 2
    ranges = ranges.flatMap(([from, to]) =>
      wallOpeningCentres(wall, line, right - left, bottom + top, from + middle, to + middle).map(
        ([lo, hi]): [number, number] => [lo - middle, hi - middle],
      ),
    )
  }
  const away = ([lo, hi]: [number, number]) => Math.max(lo - x, x - hi, 0)
  return ranges.reduce<[number, number] | null>(
    (best, centres) => (best && away(best) <= away(centres) ? best : centres),
    null,
  )
}

/** A curtain wall keeps its perimeter frame clear of openings. */
export const wallOpeningMargin = (wall: WallNode) =>
  wall.wallType === 'curtain' ? getCurtainWallConfig(wall).perimeterWidth : 0

function openingFloor(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  clampedX: number,
  width: number,
  rail?: { left: number; right: number },
): number {
  const support = wallSupportForNodes(wall, nodes)
  // A leaf that parks outside the cutout must clear every step along its travel.
  if (rail) {
    const length = getWallCurveLength(wall)
    let bottom = support.baseElevation
    for (const segment of support.baseSegments) {
      const start = Math.max(segment.start, (clampedX + rail.left) / length)
      const end = Math.min(segment.end, (clampedX + rail.right) / length)
      if (end > start)
        bottom = Math.max(bottom, supportSegmentAt(segment, start), supportSegmentAt(segment, end))
    }
    return bottom - support.elevation
  }
  return Math.min(
    0,
    wallBottomUnderOpening(wall, { position: [clampedX, 0, 0], width }, support) -
      support.elevation,
  )
}

// The head and the bottom share the same datum, including doors beside a lower floor.
function doorSillAt(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  centre: number,
  width: number,
  rail: WallRect | undefined,
  requested: number,
) {
  if (!rail && requested >= 0) return requested
  // The perimeter frame bounds the sides and head. A door can meet the floor.
  return Math.max(requested, openingFloor(wall, nodes, centre, width, rail))
}

/** The sill of a door whose place is on the floor of a storey over that of its wall. */
function upperDoorSill(
  wall: WallNode,
  door: Pick<DoorNode, 'position' | 'width' | 'height'>,
  nodes: Nodes,
): number | undefined {
  const upper = upperOpeningFloor(wall, { ...door, verticalAnchor: 'floor' }, nodes)
  return upper && upper.floor - wallSupportForNodes(wall, nodes).elevation
}

/**
 * A door's centre: slid along the wall to stay on it, standing on the floor, and under a sloped
 * top. The transom shrinks to what the wall leaves above the door; an automatic door's operator
 * box does not (in the cutout's head), nor on the wall face what laps the head (leaves, rail, box).
 * `fits` is false when no position along the wall clears the door, or when the wall is too low for
 * its leaves and what they carry.
 * With `keepTransom` the transom is part of what must clear, as a door moved whole needs. A door
 * on a sill (`sill` above the floor) is held to the same envelope from its sill up, and one that
 * stands on the floor of a storey further up to what the wall leaves above that floor.
 */
export function clampDoorToWall(
  wall: WallNode,
  localX: number,
  width: number,
  height: number,
  door?: Partial<DoorNode>,
  nodes: Readonly<Record<AnyNodeId, AnyNode>> = {},
  keepTransom = false,
  requestedSill?: number,
): { clampedX: number; clampedY: number; fits: boolean; transomHeight?: number } {
  const margin = wallOpeningMargin(wall)
  const length = getWallCurveLength(wall)
  const size = getDoorOpeningSize({ ...door, width, height })
  // What the transom cannot give up: the leaves, and on the face what laps their head.
  const overHead = getDoorHeadroom({ ...door, width, height, transomHeight: 0 })
  // Each part under the top over its own span: a box on the face runs along its rail, past the
  // cutout, where a sloped top may be lower.
  const parts = doorWallEnvelope({ ...door, width, height }, keepTransom)
  const offset = size.leafOffsetX * openingHostFacing(door ?? {})
  // The cutout stays on the wall, and so does what a face-mounted door runs past it (its rail and
  // parked leaves): for any other door, the reach is the cutout.
  const reach = envelopeReach(parts)
  const min = margin - reach.left
  const max = length - margin - reach.right
  // Drag and paste supply an existing leaf. Keep its recessed sill when the host allows it.
  const upperSill =
    door?.position &&
    upperDoorSill(wall, { position: [localX, door.position[1], 0], width, height }, nodes)
  const targetSill =
    requestedSill ??
    upperSill ??
    (door?.position && overHead > height ? Math.min(0, door.position[1] - height / 2) : 0)
  const desired = localX - offset
  const sillAt = (x: number) => doorSillAt(wall, nodes, x, size.width, parts[1], targetSill)
  const place = (bottom: number, start: number, end: number) => {
    const fit = centresUnderCeiling(wall, nodes, parts, bottom + margin, start, end, desired)
    const [lo, hi] = fit ?? [start, end]
    const centre = Math.max(lo, Math.min(hi, desired))
    const sill = sillAt(centre)
    const fits =
      fit !== null &&
      ((overHead === height && upperSill === undefined) ||
        (min <= max + TOUCHING && wallEnvelopeUnderTop(wall, nodes, parts, centre, sill).fits))
    return { centre, sill, fits }
  }
  let placement = place(targetSill, min, max)
  if (!placement.fits && placement.sill > targetSill && min < max) {
    // A step can force the operator above the ceiling at the nearest centre.
    // Partition at each point where the cutout or parked leaves cross a step.
    // Fit the door within each span, keeping the nearest verified placement.
    const support = wallSupportForNodes(wall, nodes)
    const footprint = parts[1] ?? parts[0]!
    const segments = parts[1]
      ? support.baseSegments
      : [...support.baseSegments, ...support.faceBottom.a, ...support.faceBottom.b]
    const boundaries = new Set([min, max])
    for (const segment of segments) {
      for (const station of [segment.start * length, segment.end * length]) {
        for (const x of [station - footprint.left, station - footprint.right]) {
          if (x > min && x < max) boundaries.add(x)
        }
      }
    }
    const sorted = [...boundaries].sort((a, b) => a - b)
    let distance = Number.POSITIVE_INFINITY
    for (let i = 1; i < sorted.length; i++) {
      const start = sorted[i - 1]!
      const end = sorted[i]!
      if (start > desired + distance || end < desired - distance) continue
      const bottom = sillAt((start + end) / 2)
      let candidate = place(bottom, start, end)
      // Touching a step has no overlap. Try just inside the span if the shared edge
      // belongs to the higher floor. The actual envelope is rechecked at the result.
      if (!candidate.fits && end - start > 2 * TOUCHING)
        candidate = place(bottom, start + TOUCHING, end - TOUCHING)
      const delta = Math.abs(candidate.centre - desired)
      if (candidate.fits && delta < distance) {
        placement = candidate
        distance = delta
      }
    }
  }
  const { centre, sill, fits } = placement
  const room =
    wallOpeningCeilingOver(wall, nodes, centre - size.width / 2, centre + size.width / 2) - margin
  const transomHeight =
    door?.transomHeight !== undefined && size.height > height + size.headHeight
      ? Math.min(door.transomHeight, Math.max(0, room - sill - height - size.headHeight))
      : undefined
  return {
    clampedX: centre + offset,
    clampedY: sill + height / 2,
    fits,
    ...(transomHeight === undefined ? {} : { transomHeight }),
  }
}

/**
 * What a door takes on its wall, relative to its cutout's centre and bottom: the cutout (its
 * transom left out unless `withTransom`) and the band a face-mounted automatic door takes over its
 * leaves (their rail, and an exposed operator box), as long as the rail, whatever the operator. The
 * envelope every check of a door against its wall's top reads.
 */
export function doorWallEnvelope(
  door: Partial<DoorNode> & { width: number; height: number },
  withTransom = true,
): WallRect[] {
  const size = getDoorOpeningSize(door)
  const top = withTransom ? size.height : getDoorOpeningSize({ ...door, transomHeight: 0 }).height
  const leafX = size.leafOffsetX * openingHostFacing(door)
  // A draft without a frame is a new door's.
  const band = wallOpeningOf('door')?.faceBand?.({
    ...door,
    frameThickness: door.frameThickness ?? NEW_DOOR_FRAME_THICKNESS,
    position: [leafX, door.height / 2, 0],
  })
  return [{ left: -size.width / 2, right: size.width / 2, bottom: 0, top }, ...(band ? [band] : [])]
}

/** How far an envelope (`doorWallEnvelope`) reaches either side of the cutout's centre. */
export function envelopeReach(parts: readonly WallRect[]): { left: number; right: number } {
  return {
    left: Math.min(...parts.map((part) => part.left)),
    right: Math.max(...parts.map((part) => part.right)),
  }
}

/**
 * The part of an envelope (`doorWallEnvelope`) at cutout centre `centre` and bottom `bottom` that
 * comes closest to the wall's top: how high it reaches and the wall's height over its span.
 * `fits` when no part passes the top.
 */
export function wallEnvelopeUnderTop(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  parts: readonly WallRect[],
  centre: number,
  bottom: number,
): { fits: boolean; height: number; wallHeight: number } {
  const margin = wallOpeningMargin(wall)
  const tightest = parts
    .map((part) => ({
      height: bottom + part.top,
      wallHeight:
        wallOpeningCeilingOver(wall, nodes, centre + part.left, centre + part.right) - margin,
    }))
    .reduce((a, b) => (b.wallHeight - b.height < a.wallHeight - a.height ? b : a))
  return { fits: tightest.height <= tightest.wallHeight + TOUCHING, ...tightest }
}

/**
 * Whether a door stands under its wall's top where it is: its envelope, on its sill, and what it
 * runs past its cutout on the wall face (rail, parked leaves) between the wall's ends. A door with
 * nothing over its leaves (no operator box, not face-mounted) keeps today's rule and is not held
 * to it here, like the clamp's `fits`.
 */
export function doorStandsUnderWallTop(
  wall: WallNode,
  door: DoorNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
): boolean {
  if (door.source || getDoorHeadroom({ ...door, transomHeight: 0 }) === door.height) return true
  const size = getDoorOpeningSize(door)
  const parts = doorWallEnvelope(door)
  const centre = door.position[0] - size.leafOffsetX * openingHostFacing(door)
  const reach = envelopeReach(parts)
  const margin = wallOpeningMargin(wall)
  if (
    centre + reach.left < margin - TOUCHING ||
    centre + reach.right > getWallCurveLength(wall) - margin + TOUCHING
  )
    return false
  return wallEnvelopeUnderTop(
    wall,
    nodes,
    parts,
    centre,
    doorSillAt(wall, nodes, centre, size.width, parts[1], door.position[1] - door.height / 2),
  ).fits
}

/**
 * A window's centre: slid to stay on the wall, and between the wall's bottom and its ceiling. The
 * bottom is the floor, or lower where the wall fills down beside a sunken floor (a garage). Under
 * a sloped top the window slides to where its span clears; `fits` is false when nowhere does.
 */
export function clampWindowToWall(
  wall: WallNode,
  localX: number,
  localY: number,
  width: number,
  height: number,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
): { clampedX: number; clampedY: number; fits: boolean } {
  const margin = wallOpeningMargin(wall)
  const length = getWallCurveLength(wall)
  const min = margin + width / 2
  const max = length - margin - width / 2
  const fit = centresUnderCeiling(
    wall,
    nodes,
    [{ left: -width / 2, right: width / 2, top: height }],
    2 * margin,
    min,
    max,
    localX,
  )
  const [lo, hi] = fit ?? [min, max]
  const clampedX = Math.max(lo, Math.min(hi, localX))
  const ceiling = wallOpeningCeilingOver(wall, nodes, clampedX - width / 2, clampedX + width / 2)
  const floor = openingFloor(wall, nodes, clampedX, width)
  const clampedY = Math.max(
    floor + margin + height / 2,
    Math.min(ceiling - margin - height / 2, localY),
  )
  return { clampedX, clampedY, fits: fit !== null }
}

// Edges that meet are not an overlap, even when a decimal position lands them a hair apart.
const rectsOverlap = (a: WallRect, b: WallRect) =>
  a.left < b.right - TOUCHING &&
  a.right > b.left + TOUCHING &&
  a.bottom < b.top - TOUCHING &&
  a.top > b.bottom + TOUCHING

/**
 * What a placement hits on its wall: the child, and, when what a face-mounted door carries over
 * its head (its rail, an operator box) is what collides, whose (the child's, or that of the door
 * being placed) and its span along the wall. When a child's band and its cutout both collide, the
 * band is the one quoted: it is the wider.
 */
export type WallChildOverlap = {
  node: AnyNode
  operatorBox?: { of: 'blocking' | 'placed'; left: number; right: number }
}

/**
 * The first child of the wall (door, window, or wall-mounted item) that a rectangle centred on
 * (`clampedX`, `clampedY`) would overlap. Items store their bottom Y; doors and windows their
 * centre Y. The band a kind's `wallOpening.faceBand` gives (a face-mounted door's rail and box)
 * counts with its cutout: a child's, and that of `placed`, the node being placed, at its placement.
 */
export function findWallChildOverlap(
  wallId: string,
  nodes: Nodes,
  clampedX: number,
  clampedY: number,
  width: number,
  height: number,
  ignoreId?: string | readonly string[],
  placed?: AnyNode,
): AnyNode | null {
  return (
    findWallChildCollision(wallId, nodes, clampedX, clampedY, width, height, ignoreId, placed)
      ?.node ?? null
  )
}

/**
 * What a wall's child takes of it, as rectangles in the wall's own frame: its cutout or its body,
 * then the band it carries over that on the face, if any. Null for what takes nothing.
 */
export function wallChildSpace(child: AnyNode): [WallRect, WallRect?] | null {
  if (child.type === 'item') {
    if (child.asset.attachTo !== 'wall' && child.asset.attachTo !== 'wall-side') return null
    const [w, h] = getScaledDimensions(child)
    const [x, bottom] = child.position
    return [{ left: x - w / 2, right: x + w / 2, bottom, top: bottom + h }]
  }
  if (!hasNativeTrait(child, 'wallCut')) return null
  const size = isNativeDoor(child) ? getDoorOpeningSize(child) : { ...child, leafOffsetX: 0 }
  const centre = child.position[0] - size.leafOffsetX * openingHostFacing(child)
  const bottom = child.position[1] - child.height / 2
  const cutout = {
    left: centre - size.width / 2,
    right: centre + size.width / 2,
    bottom,
    top: bottom + size.height,
  }
  const band = wallOpeningFaceBand(child)
  return band ? [cutout, band] : [cutout]
}

/** `findWallChildOverlap`, saying whether a face band (`faceBand`) is what collides, for a refusal. */
export function findWallChildCollision(
  wallId: string,
  nodes: Nodes,
  clampedX: number,
  clampedY: number,
  width: number,
  height: number,
  ignoreId?: string | readonly string[],
  placed?: AnyNode,
): WallChildOverlap | null {
  const wallNode = nodes[wallId] as WallNode | undefined
  if (!wallNode) return null
  const cutout: WallRect = {
    left: clampedX - width / 2,
    right: clampedX + width / 2,
    bottom: clampedY - height / 2,
    top: clampedY + height / 2,
  }
  const band = placed ? wallOpeningFaceBand(placed) : null
  const rects = band ? [cutout, band] : [cutout]

  for (const childId of Array.isArray(wallNode.children) ? wallNode.children : []) {
    if (typeof ignoreId === 'string' ? childId === ignoreId : ignoreId?.includes(childId)) continue
    const child = nodes[childId]
    if (!child || child.metadata.isTransient) continue

    const own = wallChildSpace(child)
    if (!own) continue
    const [taken, childBand] = own
    if (childBand && rects.some((rect) => rectsOverlap(rect, childBand)))
      return { node: child, operatorBox: { of: 'blocking', ...alongWall(childBand) } }
    if (rectsOverlap(cutout, taken)) return { node: child }
    if (band && rectsOverlap(band, taken))
      return { node: child, operatorBox: { of: 'placed', ...alongWall(band) } }
  }
  return null
}

const alongWall = (rect: WallRect) => ({ left: rect.left, right: rect.right })

/**
 * What an `opening_overlap` refusal says the placement hits: the child, with `childSpan` (its
 * span along the wall) when given, or what a door carries over its head on the face that collides.
 */
export function describeWallChildOverlap(
  { node, operatorBox: box }: WallChildOverlap,
  childSpan = '',
) {
  const child = `${node.type} ${node.id}${childSpan && ` ${childSpan}`}`
  if (!box) return child
  const boxSpan = `(${metres(box.left)}–${metres(box.right)}), on the wall face along the rail its leaves run`
  return box.of === 'blocking'
    ? `what ${node.type} ${node.id} carries over its head ${boxSpan}`
    : `${child} with what it carries over its head ${boxSpan}`
}

/** Whether a placement collides; a missing wall counts as blocked, as in the editor's tools. */
export function hasWallChildOverlap(
  wallId: string,
  nodes: Nodes,
  clampedX: number,
  clampedY: number,
  width: number,
  height: number,
  ignoreId?: string | readonly string[],
  placed?: AnyNode,
): boolean {
  if (!nodes[wallId]) return true
  return (
    findWallChildOverlap(wallId, nodes, clampedX, clampedY, width, height, ignoreId, placed) !==
    null
  )
}

/** Where an opening goes in a wall nearest to a point: whole, under its top and off its neighbours. */
export function wallOpeningRoom(
  wall: WallNode,
  _face: string,
  { node, at, stands }: Parameters<OpeningRoom>[2],
  nodes: Nodes,
): ReturnType<OpeningRoom> {
  const { width, height } = node
  const held = stands
    ? clampDoorToWall(
        wall,
        at[0],
        width,
        height,
        { ...node, position: [...at, 0] } as DoorNode,
        nodes,
      )
    : clampWindowToWall(wall, at[0], at[1], width, height, nodes)
  const { clampedX, clampedY, fits } = held
  const size = getDoorOpeningSize(node)
  const middle = clampedX - size.leafOffsetX * openingHostFacing(node)
  return {
    at: [clampedX, clampedY],
    fits:
      fits &&
      !findWallChildOverlap(wall.id, nodes, middle, clampedY, size.width, size.height, node.id, {
        ...node,
        position: [clampedX, clampedY, 0],
      } as AnyNode),
    ...('transomHeight' in held && {
      data: { transomHeight: held.transomHeight } as Partial<AnyNode>,
    }),
  }
}
