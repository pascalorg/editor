import { refuseParamsWithoutScript } from '../agent-operations/add-object'
import { refuse } from '../agent-tools/refusal'
import { doorPositionForFacing, getDoorOpeningSize } from '../lib/door-opening'
import {
  matchScriptSlotsToLibrary,
  requireMeasured,
  scriptedSize,
  scriptSource,
} from '../lib/geometry-script-node'
import { openingHostFacing } from '../lib/opening-casing'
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
import { isNativeWall } from '../schema/element-base-kinds'
import type { DoorType, WindowType } from '../schema/nodes/opening-types'
import { isRailingWall, railingOpeningFields } from '../schema/nodes/railing-wall'
import { resolveWallExteriorSide } from '../systems/wall/wall-assembly'
import { getWallCurveLength, isCurvedWall } from '../systems/wall/wall-curve'
import { highestWallTop } from '../systems/wall/wall-top'
import { doorTypeFields, NEW_DOOR_FRAME_THICKNESS } from './door-types'
import { openingFormSize, windowFormFields } from './opening-form'
import {
  type DoorStyle,
  doorStyleLook,
  getWindowStyleOverrides,
  type WindowStyle,
} from './opening-style-presets'
import { wallOpeningOf } from './wall-opening-of'
import {
  clampDoorToWall,
  clampWindowToWall,
  describeWallChildOverlap,
  doorWallEnvelope,
  envelopeReach,
  findWallChildCollision,
  metres,
  TOUCHING,
  wallEnvelopeUnderTop,
  wallOpeningCeilingOver,
  wallOpeningMargin,
  wallOpeningTopLine,
  wallTopSlopes,
} from './wall-opening-room'
import { NEW_WINDOW_FRAME_THICKNESS, windowTakesStyle, windowTypeFields } from './window-types'

// The placement rules of wall openings, shared by the editor's door and window tools and by
// every agent surface: what the editor lets a person do by hand is what an agent may do.

type Nodes = Readonly<Record<string, AnyNode>>

const lengthOf = (wall: Pick<WallNode, 'start' | 'end'>) =>
  Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])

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
  handleSide?: DoorNode['handleSide']
  swingDirection?: 'inward' | 'outward'
  /** A door or a window, or a hole with no leaf or glass, as the editor's panels offer. */
  openingKind?: 'door' | 'window' | 'opening'
  style?: string
  force?: boolean
  openingShape?: DoorNode['openingShape']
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
  louverAngleDeg?: WindowNode['louverAngleDeg']
  louverPitch?: WindowNode['louverPitch']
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
  const wallHeight = highestWallTop(wallOpeningTopLine(wall, nodes))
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
  const drawn = openingFormSize(input, DEFAULTS[kind])
  const width = scriptedWidth ?? drawn.width
  const height = railingGap?.height ?? scriptedHeight ?? drawn.height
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
          openingKind: input.openingKind === 'window' ? undefined : input.openingKind,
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
          ...windowFormFields(windowType, input),
          ...(input.hingesSide === undefined ? {} : { hingesSide: input.hingesSide }),
          ...(input.columns ? { columnRatios: equalRatios(input.columns) } : {}),
          ...(input.rows ? { rowRatios: equalRatios(input.rows) } : {}),
          ...(input.windowType &&
          !windowTakesStyle(input.windowType) &&
          input.windowType !== 'louver' &&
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
