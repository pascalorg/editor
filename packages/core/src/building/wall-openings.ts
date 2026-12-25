import { refuseParamsWithoutScript } from '../agent-operations/add-object'
import { refuse } from '../agent-tools/refusal'
import { doorPositionForFacing, getDoorOpeningSize } from '../lib/door-opening'
import { getDoorHeadroom } from '../lib/door-sliding'
import {
  matchScriptSlotsToLibrary,
  requireMeasured,
  scriptedSize,
  scriptSource,
} from '../lib/geometry-script-node'
import { openingHostFacing } from '../lib/opening-casing'
import {
  supportSegmentAt,
  wallBottomUnderOpening,
  wallSupportForNodes,
} from '../lib/opening-floor-datum'
import type { WallRect } from '../registry/wall-opening'
import {
  type AnyNode,
  type AnyNodeId,
  type CompiledGeometryScript,
  DoorNode,
  type GeometryScriptParamValue,
  getScaledDimensions,
  type ItemNode,
  type WallNode,
  WindowNode,
} from '../schema'
import { isNativeDoor, isNativeWall, isNativeWindow } from '../schema/element-base-kinds'
import { getCurtainWallConfig } from '../schema/nodes/curtain-wall'
import type { DoorType, WindowType } from '../schema/nodes/opening-types'
import { isRailingWall, railingOpeningFields } from '../schema/nodes/railing-wall'
import { getWallTop, getWallTopOver } from '../services/storey'
import { resolveWallExteriorSide } from '../systems/wall/wall-assembly'
import {
  getWallCurveLength,
  getWallStationAtChordFraction,
  isCurvedWall,
} from '../systems/wall/wall-curve'
import { doorTypeFields, NEW_DOOR_FRAME_THICKNESS } from './door-types'
import {
  type DoorStyle,
  doorStyleLook,
  getWindowStyleOverrides,
  type WindowStyle,
} from './opening-style-presets'
import { wallOpeningFaceBand, wallOpeningOf } from './wall-opening-of'
import { NEW_WINDOW_FRAME_THICKNESS, windowTakesStyle, windowTypeFields } from './window-types'

// The placement rules of wall openings, shared by the editor's door and window tools and by
// every agent surface: what the editor lets a person do by hand is what an agent may do.

type Nodes = Readonly<Record<string, AnyNode>>

/** 1 µm: below any buildable difference, above floating-point noise. */
const TOUCHING = 1e-6

const lengthOf = (wall: Pick<WallNode, 'start' | 'end'>) =>
  Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])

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

/** How much a wall's top rises from its start to its end: 0 on a flat top. */
const wallTopRise = (wall: WallNode, nodes: Readonly<Record<AnyNodeId, AnyNode>>) =>
  resolveWallOpeningCeiling(wall, nodes, 1) - resolveWallOpeningCeiling(wall, nodes, 0)

/**
 * Whether a wall's top slopes. Only then can an opening too tall for it be told so with the slope
 * (`refuseOpeningAboveSlope`); on a flat top it is too tall for the wall's height.
 */
export function wallTopSlopes(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
): boolean {
  return Math.abs(wallTopRise(wall, nodes)) >= 1e-6
}

/**
 * The centres in `[min, max]` where a span from `left` to `right` of the centre stays under a
 * sloped top at `need`, or null when there are none. A flat top keeps the whole range: there the
 * editor clamps and the agent path refuses an opening that is too tall, exactly as before tops
 * could slope.
 */
function centresUnderCeiling(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  left: number,
  right: number,
  need: number,
  min: number,
  max: number,
): [number, number] | null {
  if (!wallTopSlopes(wall, nodes)) return [min, max]
  const start = resolveWallOpeningCeiling(wall, nodes, 0)
  const rise = wallTopRise(wall, nodes)
  if (min > max) return null
  // The top is linear along the chord: past this station it is lower than `need`.
  const limit = getWallStationAtChordFraction(wall, (need - start) / rise)
  const lo = rise > 0 ? Math.max(min, limit - left) : min
  const hi = rise > 0 ? max : Math.min(max, limit - right)
  return lo > hi + 1e-4 ? null : [lo, Math.max(lo, hi)]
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

/**
 * A door's centre: slid along the wall to stay on it, standing on the floor, and under a sloped
 * top. The transom shrinks to what the wall leaves above the door; an automatic door's operator
 * box does not (in the cutout's head), nor on the wall face what laps the head (leaves, rail, box).
 * `fits` is false when no position along the wall clears the door, or when the wall is too low for
 * its leaves and what they carry.
 * With `keepTransom` the transom is part of what must clear, as a door moved whole needs. A door
 * on a sill (`sill` above the floor) is held to the same envelope from its sill up.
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
  const targetSill =
    requestedSill ??
    (door?.position && overHead > height ? Math.min(0, door.position[1] - height / 2) : 0)
  const desired = localX - offset
  const sillAt = (x: number) => doorSillAt(wall, nodes, x, size.width, parts[1], targetSill)
  const place = (bottom: number, start: number, end: number) => {
    const fit = parts.reduce<[number, number] | null>(
      (range, part) =>
        range &&
        centresUnderCeiling(
          wall,
          nodes,
          part.left,
          part.right,
          bottom + part.top + margin,
          range[0],
          range[1],
        ),
      [start, end],
    )
    const [lo, hi] = fit ?? [start, end]
    const centre = Math.max(lo, Math.min(hi, desired))
    const sill = sillAt(centre)
    const fits =
      fit !== null &&
      (overHead === height ||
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
  const fit = centresUnderCeiling(wall, nodes, -width / 2, width / 2, height + 2 * margin, min, max)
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
  if (!isNativeWindow(child) && !isNativeDoor(child)) return null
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

export type WallOpeningInput = {
  name?: string
  description?: string
  category?: string
  tags?: string[]
  kind: 'door' | 'window'
  wallId?: string
  t?: number
  position?: number
  width?: number
  height?: number
  sidelightLeft?: number
  sidelightRight?: number
  transomHeight?: number
  leafCount?: DoorNode['leafCount']
  slidingStyle?: DoorNode['slidingStyle']
  slideDirection?: DoorNode['slideDirection']
  operator?: DoorNode['operator']
  operatorHeight?: number
  mounting?: DoorNode['mounting']
  mountingOverlap?: number
  mountingOffset?: number
  floorGuide?: DoorNode['floorGuide']
  sillHeight?: number
  hingesSide?: 'left' | 'right'
  handleStyle?: DoorNode['handleStyle']
  /** Defaults to the side opposite the hinges. */
  handleSide?: 'left' | 'right'
  swingDirection?: 'inward' | 'outward'
  /** A door, or a passage with no leaf (a cased opening, an arch), as the editor's door panel. */
  openingKind?: 'door' | 'opening'
  style?: string
  force?: boolean
  openingShape?: 'rectangle' | 'rounded' | 'arch'
  archHeight?: number
  cornerRadius?: number
  doorType?: DoorType
  windowType?: WindowType
  columns?: number
  rows?: number
  windowHandle?: boolean
  sashGrid?: boolean
  sillInterior?: boolean
  shutters?: WindowNode['shutters']
  shutterWidth?: number
  openingDirection?: WindowNode['openingDirection']
  tiltTurnMode?: WindowNode['tiltTurnMode']
  sillOverhang?: WindowNode['sillOverhang']
  sillInteriorDepth?: WindowNode['sillInteriorDepth']
  sillInteriorThickness?: WindowNode['sillInteriorThickness']
  sillInteriorOverhang?: WindowNode['sillInteriorOverhang']
  shutterOpen?: WindowNode['shutterOpen']
  shutterSides?: WindowNode['shutterSides']
  rollerShutter?: WindowNode['rollerShutter']
  rollerShutterBoxHeight?: WindowNode['rollerShutterBoxHeight']
  rollerShutterOpen?: WindowNode['rollerShutterOpen']
  /** A compiled script the opening is built from; its bounds set width and height. */
  compiled?: CompiledGeometryScript
  code?: string
  params?: Record<string, GeometryScriptParamValue>
}

const equalRatios = (count: number) => Array.from({ length: count }, () => 1 / count)

/** A window's size when none is given. Its sill is not a number: see `centredWindowSill`. */
export const DEFAULT_WINDOW = { width: 1.5, height: 1.5 } as const

const DEFAULTS = {
  door: { width: 0.9, height: 2.1 },
  window: DEFAULT_WINDOW,
} as const

const metres = (value: number) => `${value.toFixed(2)} m`

/**
 * Refuses an opening that no stretch of a sloped wall can take under its top, which the wall
 * clamps report as `fits: false`. The editor refuses the same placement; a flat wall always fits.
 */
export function refuseOpeningAboveSlope(
  wall: WallNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  kind: 'door' | 'window',
  width: number,
  height: number,
): never {
  const wallHeight = Math.max(
    resolveWallOpeningCeiling(wall, nodes, 0),
    resolveWallOpeningCeiling(wall, nodes, 1),
  )
  refuse(
    'wall_too_low',
    `Wall ${wall.id} slopes to at most ${metres(wallHeight)}, and nowhere along it does a ${metres(width)} wide, ${metres(height)} tall ${kind} fit under its top. Use a smaller ${kind}, or raise the wall's low end.`,
    { wallId: wall.id, wallHeight, height },
  )
}

/**
 * The sill that centres a window of `height` vertically on the lowest of `walls`, or 0 when it is
 * taller than they are. What a window with no sill given takes, on every agent surface.
 */
export function centredWindowSill(
  walls: readonly WallNode[],
  height: number,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
): number {
  const ceiling = Math.min(
    ...walls.map((wall) => wallOpeningCeilingOver(wall, nodes, 0, getWallCurveLength(wall))),
  )
  return Math.max(0, (ceiling - height) / 2)
}

/**
 * Plan a door or window on a wall with the editor's rules, or refuse with a code: the one
 * operation behind `add_door` / `add_window` on every agent surface. The caller creates
 * `node` under `wallId`.
 */
/**
 * Which way a door on `wall` faces: out, when the wall knows its outside. A door's swing and a
 * garage door's track run behind its facing (a garage door's track once ran on the street), so a door facing out opens and rolls inside, whichever way the wall was drawn. A wall
 * that does not know its outside, or an inside wall, keeps its front.
 */
export function doorFacing(wall: Pick<WallNode, 'frontSide' | 'backSide'>): {
  side?: 'front' | 'back'
  rotation: [number, number, number]
} {
  const outside = resolveWallExteriorSide(wall)
  if (outside === -1) return { side: 'back', rotation: [0, Math.PI, 0] }
  if (outside === 1) return { side: 'front', rotation: [0, 0, 0] }
  return { rotation: [0, 0, 0] }
}

/** The face a door placed by hand takes: out on an outside wall, else the face hovered. */
/**
 * Hinges and handle are both measured from the door's own left, so a handle
 * left where it is would hang on the hinge edge of a right-hinged door.
 */
export function doorHardwareSides(input: Pick<WallOpeningInput, 'hingesSide' | 'handleSide'>) {
  const hingesSide = input.hingesSide ?? 'left'
  return {
    hingesSide,
    handleSide: input.handleSide ?? (hingesSide === 'right' ? 'left' : 'right'),
  } as const
}

export const placedDoorFace = (
  wall: Pick<WallNode, 'frontSide' | 'backSide'>,
  hovered: 'front' | 'back',
): 'front' | 'back' => doorFacing(wall).side ?? hovered

export function planWallOpening(nodes: Nodes, input: WallOpeningInput) {
  refuseParamsWithoutScript(nodes, input)
  const { kind, wallId } = input
  if (!wallId)
    refuse(
      'wall_required',
      `Say which wall the ${kind} goes on (wallId), or pass nodeId to rebuild one.`,
    )
  const host = nodes[wallId]
  if (!host) refuse('wall_not_found', `Wall not found: ${wallId}.`, { wallId })
  if (!isNativeWall(host))
    refuse('not_a_wall', `Node ${wallId} is a ${host.type}, not a wall.`, {
      wallId,
      type: host.type,
    })
  const wall = host as WallNode
  if (isCurvedWall(wall))
    refuse(
      'curved_wall',
      `Wall ${wallId} is curved; doors and windows go on straight walls, as in the editor.`,
      { wallId },
    )
  // A railing's openings are gaps in its guard: a door becomes one, a window has none to fill.
  if (kind === 'window' && isRailingWall(wall))
    refuse(
      'railing_window',
      `Wall ${wallId} is a railing: it takes a door, which becomes a gap in the guard, not a window.`,
      { wallId },
    )
  const railingGap = kind === 'door' && isRailingWall(wall) ? railingOpeningFields(wall) : null

  const { t, position } = input
  if (t !== undefined && position !== undefined && Math.abs(t - position) > 1e-9)
    refuse(
      'conflicting_position',
      `t (${t}) and position (${position}) disagree; they are the same field, pass one.`,
      { t, position },
    )
  const along = t ?? position
  if (along === undefined)
    refuse(
      'position_required',
      'Say where on the wall: t (or position) from 0 at its start to 1 at its end.',
    )

  // The renderer draws a style's panes on a Fixed window only; an operable window draws its own
  // sashes, so a style there would be written and never seen.
  const windowType = input.windowType ?? 'fixed'
  if (kind === 'window' && input.style && !windowTakesStyle(windowType))
    refuse(
      'style_needs_fixed_window',
      `A window style shapes a Fixed window's panes; a ${windowType} window draws its own sashes, so the style would not show. Pass windowType 'fixed' with the style, or drop the style.`,
      { windowType, style: input.style },
    )

  // A configuration with its own leaves (an automatic sliding style): a count it cannot draw would
  // be written unseen.
  const contribution = wallOpeningOf(kind)
  const leafCounts = contribution?.leafCounts?.(input)
  if (leafCounts && input.leafCount !== undefined && !leafCounts.counts.includes(input.leafCount))
    refuse(
      'leaf_count_mismatch',
      `A ${leafCounts.label} has ${[...leafCounts.counts].sort((a, b) => a - b).join(' or ')} leaves, not ${input.leafCount}. Drop leafCount or pass ${leafCounts.counts[0]}.`,
      { slidingStyle: input.slidingStyle, leafCount: input.leafCount },
    )

  const { compiled } = input
  if (compiled && compiled.mount !== 'wall')
    refuse('wrong_mount', `A ${kind}'s script uses mount 'wall'.`, { mount: compiled.mount })
  if (compiled) requireMeasured(compiled, { label: `A ${kind}`, tool: `add_${kind}` })
  const [scriptedWidth, scriptedHeight] = compiled ? scriptedSize(compiled.manifest) : []
  const width = scriptedWidth ?? input.width ?? DEFAULTS[kind].width
  const height = railingGap?.height ?? scriptedHeight ?? input.height ?? DEFAULTS[kind].height
  const size =
    kind === 'door'
      ? getDoorOpeningSize({
          ...input,
          ...(railingGap ? { openingKind: 'opening' } : {}),
          width,
          height,
          ...(compiled ? { source: scriptSource(compiled, input) } : {}),
        })
      : { width, height, leafOffsetX: 0, headHeight: 0 }
  const wallLength = lengthOf(wall)
  if (wallLength < size.width)
    refuse(
      'wall_too_short',
      `Wall ${wallId} is ${metres(wallLength)} long, too short for a ${metres(width)} ${kind}.`,
      { wallId, wallLength, width },
    )

  const rawX = along * wallLength

  // A window with no sill given is centred on its wall, taller than the wall or not: the clamp
  // below stands one that is too tall on the floor and reports it clamped. A door stands on the
  // floor unless given a sill (rare: down to a floor sunk beside the wall); with one it keeps
  // between the wall's bottom and its ceiling, as a window does. A railing's gap is on the floor.
  const sill = railingGap ? undefined : input.sillHeight
  const onFloor = kind === 'door' && sill === undefined
  const rawY =
    sill !== undefined
      ? sill + height / 2
      : kind === 'door'
        ? height / 2
        : wallOpeningCeilingOver(
            wall,
            nodes as Record<AnyNodeId, AnyNode>,
            rawX - size.width / 2,
            rawX + size.width / 2,
          ) / 2
  // A parametric opening is checked with its own fields. A door is clamped by its leaf, as
  // move_node does: the clamp sees its side panels, transom and operator box, and stands the leaf
  // on the floor. The transom is kept whole, so a sloped top slides the full opening rather than
  // shrinking it. The rest of this function works with the cutout's centre.
  const draft =
    !compiled && !railingGap
      ? {
          width,
          height,
          doorType: input.doorType,
          openingKind: input.openingKind,
          sidelightLeft: input.sidelightLeft,
          sidelightRight: input.sidelightRight,
          transomHeight: input.transomHeight,
          slidingStyle: input.slidingStyle,
          operator: input.operator,
          operatorHeight: input.operatorHeight,
          mounting: input.mounting,
          mountingOverlap: input.mountingOverlap,
          // What lays out the leaves, and so the rail an operator box on the face runs along.
          leafCount: input.leafCount,
          slideDirection: input.slideDirection,
          frameThickness: NEW_DOOR_FRAME_THICKNESS,
          rotation: doorFacing(wall).rotation,
        }
      : undefined
  // A part on the wall face over the cutout (leaves lapping the head, rail, box) needs the wall.
  const headroom = (draft && contribution?.headroom?.(draft)) ?? size.height
  // …and a face-mounted door runs its rail and parked leaves along it, past the cutout, between
  // the wall's ends (and a curtain wall's frame).
  // Only a door that has such a band: any other keeps the cutout's length check above.
  const parts = draft && contribution?.faceBand ? doorWallEnvelope(draft) : []
  const reach = parts.length > 1 ? envelopeReach(parts) : undefined
  const margin = wallOpeningMargin(wall)
  if (reach) {
    if (wallLength - 2 * margin < reach.right - reach.left - TOUCHING)
      refuse(
        'wall_too_short',
        `Wall ${wallId} is ${metres(wallLength)} long, too short for a ${metres(width)} door whose leaves park on the wall face, ${metres(reach.right - reach.left)} along it with its rail.`,
        { wallId, wallLength, width },
      )
  }
  // A door that carries parts over its cutout (an operator box, or on the face what laps the
  // head) is clamped whole, on the floor or on its sill; any other door on a sill as a window.
  const wholeDoor =
    draft &&
    (onFloor ||
      (sill !== undefined &&
        (contribution?.headroom?.({ ...draft, transomHeight: 0 }) ?? height) > height))
      ? draft
      : undefined
  const placed = wholeDoor
    ? (() => {
        const leafX = size.leafOffsetX * openingHostFacing(wholeDoor)
        const fit = clampDoorToWall(
          wall,
          rawX + leafX,
          width,
          height,
          wholeDoor,
          nodes as Record<AnyNodeId, AnyNode>,
          true,
          onFloor ? 0 : sill,
        )
        return {
          ...fit,
          clampedX: fit.clampedX - leafX,
          clampedY: fit.clampedY + (size.height - height) / 2,
        }
      })()
    : onFloor
      ? clampDoorToWall(
          wall,
          rawX,
          size.width,
          size.height,
          undefined,
          nodes as Record<AnyNodeId, AnyNode>,
        )
      : clampWindowToWall(
          wall,
          rawX,
          rawY + (size.height - height) / 2,
          size.width,
          size.height,
          nodes as Record<AnyNodeId, AnyNode>,
        )
  const { clampedX, clampedY, fits } = placed
  // Only a sloped top is told it slopes; a flat one too low for the door is told so below.
  if (!fits && wallTopSlopes(wall, nodes))
    // From the floor: a door clamped whole on its sill needs the sill too.
    refuseOpeningAboveSlope(
      wall,
      nodes,
      kind,
      size.width,
      (wholeDoor ? clampedY - size.height / 2 : 0) + headroom,
    )
  // Checked where the clamp put the door, under a sloped top maybe slid to the high end, and on
  // its sill: the whole envelope, cutout and what laps the head on the face along its rail, stands under
  // the top.
  if (kind === 'door') {
    const sill = clampedY - size.height / 2
    const parts = draft
      ? doorWallEnvelope(draft)
      : [{ left: -size.width / 2, right: size.width / 2, bottom: 0, top: size.height }]
    const top = wallEnvelopeUnderTop(wall, nodes, parts, clampedX, sill)
    if (!top.fits) {
      const onSill = sill > TOUCHING ? ` on a ${metres(sill)} sill` : ''
      refuse(
        'wall_too_low',
        top.height > size.height + TOUCHING
          ? `Wall ${wallId} is ${metres(top.wallHeight)} high, too low for a ${metres(size.height)} door${onSill}${headroom > size.height ? ' with what it carries over its head on the wall face' : ''}, ${metres(top.height)} in all.`
          : `Wall ${wallId} is ${metres(top.wallHeight)} high, too low for a ${metres(size.height)} door${size.headHeight > 0 ? ' and its operator box' : ''}.`,
        { wallId, wallHeight: top.wallHeight, height: top.height },
      )
    }
  }

  const levelId = wall.parentId
  const siblings = Object.values(nodes).filter((node) => {
    if (node.type !== kind) return false
    const parent = node.parentId ? nodes[node.parentId] : undefined
    return parent?.parentId === levelId
  }).length
  const base = {
    ...(compiled?.nodeId ? { id: compiled.nodeId } : {}),
    name: input.name ?? `${kind === 'door' ? 'Door' : 'Window'} ${siblings + 1}`,
    position: [clampedX + size.leafOffsetX, clampedY - (size.height - height) / 2, 0] as [
      number,
      number,
      number,
    ],
    rotation: [0, 0, 0] as [number, number, number],
    wallId,
    parentId: wallId,
    width,
    height,
    casingFaceA: true,
    casingFaceB: true,
    ...(input.openingShape ? { openingShape: input.openingShape } : {}),
    ...(input.archHeight === undefined ? {} : { archHeight: Math.min(input.archHeight, height) }),
    ...(input.cornerRadius === undefined ? {} : { cornerRadius: input.cornerRadius }),
    ...(compiled
      ? {
          source: scriptSource(compiled, input),
          slots: matchScriptSlotsToLibrary(compiled.manifest),
        }
      : {}),
  }
  const node =
    kind === 'door'
      ? DoorNode.parse({
          ...base,
          ...(input.doorType ? doorTypeFields(input.doorType) : {}),
          frameThickness: NEW_DOOR_FRAME_THICKNESS,
          ...doorFacing(wall),
          position: doorPositionForFacing(
            { ...input, ...base, ...railingGap },
            doorFacing(wall).rotation,
          ),
          ...doorHardwareSides(input),
          handleStyle: input.handleStyle,
          swingDirection: input.swingDirection ?? 'inward',
          sidelightLeft: input.sidelightLeft,
          sidelightRight: input.sidelightRight,
          transomHeight: input.transomHeight,
          ...(input.leafCount === undefined
            ? leafCounts
              ? { leafCount: leafCounts.counts[0] as DoorNode['leafCount'] }
              : {}
            : { leafCount: input.leafCount }),
          slidingStyle: input.slidingStyle,
          ...(input.slideDirection ? { slideDirection: input.slideDirection } : {}),
          operator: input.operator,
          operatorHeight: input.operatorHeight,
          mounting: input.mounting,
          mountingOverlap: input.mountingOverlap,
          mountingOffset: input.mountingOffset,
          floorGuide: input.floorGuide,
          ...(input.style ? doorStyleLook(input.style as DoorStyle) : {}),
          ...(input.doorType ? { doorType: input.doorType } : {}),
          ...(input.openingKind ? { openingKind: input.openingKind } : {}),
          ...railingGap,
        })
      : WindowNode.parse({
          ...base,
          frameThickness: NEW_WINDOW_FRAME_THICKNESS,
          ...getWindowStyleOverrides(input.style as WindowStyle | undefined),
          ...windowTypeFields(windowType),
          ...(input.hingesSide === undefined ? {} : { hingesSide: input.hingesSide }),
          ...(input.columns ? { columnRatios: equalRatios(input.columns) } : {}),
          ...(input.rows ? { rowRatios: equalRatios(input.rows) } : {}),
          ...(input.windowType &&
          !windowTakesStyle(input.windowType) &&
          (input.columns || input.rows)
            ? { sashGrid: true }
            : input.sashGrid === undefined
              ? {}
              : { sashGrid: input.sashGrid }),
          ...(input.windowHandle === undefined ? {} : { windowHandle: input.windowHandle }),
          ...(input.sillInterior === undefined ? {} : { sillInterior: input.sillInterior }),
          ...(input.shutters === undefined ? {} : { shutters: input.shutters }),
          ...(input.shutterWidth === undefined ? {} : { shutterWidth: input.shutterWidth }),
          ...(input.openingDirection === undefined
            ? {}
            : { openingDirection: input.openingDirection }),
          ...(input.tiltTurnMode === undefined ? {} : { tiltTurnMode: input.tiltTurnMode }),
          ...(input.sillOverhang === undefined ? {} : { sillOverhang: input.sillOverhang }),
          ...(input.sillInteriorDepth === undefined
            ? {}
            : { sillInteriorDepth: input.sillInteriorDepth }),
          ...(input.sillInteriorThickness === undefined
            ? {}
            : { sillInteriorThickness: input.sillInteriorThickness }),
          ...(input.sillInteriorOverhang === undefined
            ? {}
            : { sillInteriorOverhang: input.sillInteriorOverhang }),
          ...(input.shutterOpen === undefined ? {} : { shutterOpen: input.shutterOpen }),
          ...(input.shutterSides === undefined ? {} : { shutterSides: input.shutterSides }),
          ...(input.rollerShutter === undefined ? {} : { rollerShutter: input.rollerShutter }),
          ...(input.rollerShutterBoxHeight === undefined
            ? {}
            : { rollerShutterBoxHeight: input.rollerShutterBoxHeight }),
          ...(input.rollerShutterOpen === undefined
            ? {}
            : { rollerShutterOpen: input.rollerShutterOpen }),
        })

  // Checked once the node is built: a face-mounted door's operator box counts too.
  if (!input.force) {
    const overlap = findWallChildCollision(
      wallId,
      nodes,
      clampedX,
      clampedY,
      size.width,
      size.height,
      undefined,
      node,
    )
    if (overlap) {
      const blocking = overlap.node
      const span =
        blocking.type === 'item'
          ? getScaledDimensions(blocking as ItemNode)[0]
          : (blocking as { width: number }).width
      const center = (blocking as { position: [number, number, number] }).position[0]
      const target = describeWallChildOverlap(
        overlap,
        `(${metres(center - span / 2)}–${metres(center + span / 2)})`,
      )
      refuse(
        'opening_overlap',
        `A ${metres(width)} ${kind} at ${metres(clampedX)} on wall ${wallId} would overlap ${target}. Move it along the wall, or, if the person asked for the overlap, pass force, like holding Alt in the editor.`,
        { wallId, blockingId: blocking.id },
      )
    }
  }

  return {
    // A stored spatial owner can predate typed ids. Strictly parse the new
    // opening and project the host's existing spatial reference afterwards.
    node: { ...node, containedIn: (wall.containedIn ?? wall.parentId) as typeof node.containedIn },
    wallId,
    localX: node.position[0],
    t: along,
    wallLength,
    clamped: Math.abs(clampedX - rawX) > 1e-9 || Math.abs(node.position[1] - rawY) > 1e-9,
    ...(onFloor ? {} : { sillHeight: node.position[1] - height / 2 }),
  }
}
