import { SLIDING_LEAF_LAP } from '../lib/door-sliding'
import type { DoorNode, DoorSegment } from '../schema'
import { type DoorSlidingStyle, isOutboardSlidingStyle } from '../schema/nodes/door'
import { type DoorType, defaultDoorSegments } from '../schema/nodes/opening-types'
import {
  type DoorStyle,
  type DoorStyleLook,
  doorStyleLook,
  doorStylesOf,
  sameDoorLook,
} from './opening-style-presets'

// The schema keeps 0.05 m for saved doors that omit the field (E-003).
export const NEW_DOOR_FRAME_THICKNESS = 0.02

/** A door type's own size: the door panel's Type row sets it, and add_door takes it when none is given. */
export const DOOR_TYPE_SIZES: Record<DoorType, { width: number; height: number }> = {
  hinged: { width: 0.9, height: 2.1 },
  double: { width: 1.5, height: 2.1 },
  french: { width: 1.5, height: 2.1 },
  folding: { width: 1.8, height: 2.1 },
  pocket: { width: 0.9, height: 2.1 },
  barn: { width: 1, height: 2.1 },
  sliding: { width: 1.5, height: 2.1 },
  'garage-sectional': { width: 2.7, height: 2.4 },
  'garage-rollup': { width: 2.7, height: 2.4 },
  'garage-tiltup': { width: 2.7, height: 2.4 },
}

const frenchSegments = (): DoorSegment[] => [
  {
    type: 'glass',
    heightRatio: 0.76,
    columnRatios: [1, 1],
    dividerThickness: 0.025,
    panelDepth: 0.01,
    panelInset: 0.04,
  },
  {
    type: 'panel',
    heightRatio: 0.24,
    columnRatios: [1],
    dividerThickness: 0.03,
    panelDepth: 0.012,
    panelInset: 0.035,
  },
]

const foldingSegments = (): DoorSegment[] => [
  {
    type: 'panel',
    heightRatio: 1,
    columnRatios: [1],
    dividerThickness: 0.02,
    panelDepth: 0.008,
    panelInset: 0.025,
  },
]

const segmentsOf = (type: DoorType): DoorSegment[] =>
  type === 'hinged' || type === 'double'
    ? defaultDoorSegments()
    : type === 'french' || type === 'sliding'
      ? frenchSegments()
      : foldingSegments()

type TypeSource = Partial<Pick<DoorNode, 'operationState' | 'slideDirection' | 'garagePanelCount'>>

/**
 * What a door type writes besides its size, for the door panel's Type row and add_door alike: its
 * leaves, its track and the leaf it comes with (an agent's sliding door had no track, as the agent
 * set doorType alone).
 */
export function doorTypeFields(type: DoorType, door: TypeSource = {}): Partial<DoorNode> {
  const segments = segmentsOf(type)
  const sliding = {
    leafCount: 1 as const,
    openingShape: 'rectangle' as const,
    handle: true,
    handleSide: 'right' as const,
    slideDirection: door.slideDirection ?? 'left',
    operationState: door.operationState ?? 0,
    threshold: false,
    contentPadding: [0.035, 0.045] as [number, number],
  }
  const garage = {
    doorCategory: 'garage' as const,
    leafCount: 1 as const,
    handle: false,
    threshold: false,
    openingShape: 'rectangle' as const,
    trackStyle: 'overhead' as const,
    operationState: 0,
    garagePanelCount: 4,
    contentPadding: [0.04, 0.04] as [number, number],
  }
  switch (type) {
    case 'double':
    case 'french':
      return {
        doorCategory: 'interior',
        doorType: type,
        leafCount: 2,
        handleSide: 'right',
        segments,
        ...(type === 'french' ? { contentPadding: [0.045, 0.055] as [number, number] } : {}),
      }
    case 'folding':
      return {
        doorCategory: 'interior',
        doorType: type,
        leafCount: 4,
        openingShape: 'rectangle',
        handle: true,
        handleSide: 'right',
        trackStyle: 'visible',
        operationState: Math.max(door.operationState ?? 0, 0.65),
        threshold: false,
        contentPadding: [0.03, 0.04],
        segments,
      }
    case 'pocket':
      return {
        doorCategory: 'interior',
        doorType: type,
        ...sliding,
        trackStyle: 'pocket',
        segments,
      }
    case 'barn':
      return {
        doorCategory: 'interior',
        doorType: type,
        ...sliding,
        trackStyle: 'visible',
        segments,
      }
    case 'sliding':
      return {
        doorCategory: 'interior',
        doorType: type,
        ...sliding,
        leafCount: 2,
        trackStyle: 'visible',
        contentPadding: [0.03, 0.04],
        segments,
      }
    case 'garage-sectional':
      return {
        ...garage,
        doorType: type,
        garagePanelCount: Math.max(3, Math.min(8, door.garagePanelCount ?? 4)),
        segments,
      }
    case 'garage-rollup':
    case 'garage-tiltup':
      return { ...garage, doorType: type, segments }
    case 'hinged':
      return { doorCategory: 'interior', doorType: type, leafCount: 1, segments, threshold: true }
  }
}

/** The style a door keeps through a type change: one chosen over the leaf its type came with. */
function chosenStyle(door: DoorNode): DoorStyle | undefined {
  const [style] = doorStylesOf(door)
  if (!style) return undefined
  const own = doorTypeFields(door.doorType, door)
  const ownPadding = own.contentPadding ?? door.contentPadding
  const isOwn = doorStylesOf({ segments: own.segments ?? [], contentPadding: ownPadding }).includes(
    style,
  )
  return isOwn ? undefined : style
}

/**
 * The door panel's Type row: the type's fields and size, the door kept on the floor, and a style
 * the person chose kept (a modern door made sliding stays modern; a plain one made French takes
 * the French glazing). An automatic sliding door's side panels are sized for its parked leaves, so
 * they go with it; a door that had an automatic layout starts as a patio door when made sliding
 * again, the layout its fields are for.
 */
export function doorTypeChange(door: DoorNode, type: DoorType): Partial<DoorNode> {
  const { width, height } = DOOR_TYPE_SIZES[type]
  const kept = chosenStyle(door)
  const outboard = door.doorType === 'sliding' && isOutboardSlidingStyle(door.slidingStyle)
  return {
    ...doorTypeFields(type, door),
    width,
    height,
    position: [door.position[0], height / 2, door.position[2]],
    ...(kept ? doorStyleLook(kept) : {}),
    ...(outboard ? { sidelightLeft: undefined, sidelightRight: undefined, ...NO_OPERATOR } : {}),
    // An automatic layout left on a door of another type does not come back with it; patio and
    // bypass do, as before.
    ...(type === 'sliding' && isOutboardSlidingStyle(door.slidingStyle)
      ? { slidingStyle: undefined }
      : {}),
  }
}

/**
 * What an outboard sliding style writes: its leaves, the leaf opening and the fixed side panels
 * the open leaves park behind, sized so the door clears its whole leaf opening (generic market
 * sizes, not from a standard). A single leaf's panel is its own width (the leaf laps the jamb), as
 * wide as the panel's sidelight row lets it be. A telescopic style has one preset per leaf count,
 * the first being the one a layout change writes.
 */
type OutboardPreset = { leafCount: DoorNode['leafCount']; width: number; sidelight: number }
const OUTBOARD_PRESETS: Record<
  Exclude<DoorSlidingStyle, 'patio' | 'bypass'>,
  { sides: 1 | 2; presets: readonly OutboardPreset[] }
> = {
  single: { sides: 1, presets: [{ leafCount: 1, width: 1, sidelight: 1 + SLIDING_LEAF_LAP }] },
  'bi-parting': { sides: 2, presets: [{ leafCount: 2, width: 1.1, sidelight: 0.6 }] },
  telescopic: {
    sides: 1,
    presets: [
      { leafCount: 3, width: 1.5, sidelight: 0.6 },
      { leafCount: 2, width: 1.2, sidelight: 0.7 },
    ],
  },
  'telescopic-bi-parting': {
    sides: 2,
    presets: [
      { leafCount: 6, width: 2.4, sidelight: 0.5 },
      { leafCount: 4, width: 2, sidelight: 0.6 },
    ],
  },
}

/** What an automatic door's operator, mounting and floor guide write when it stops being one. */
const NO_OPERATOR = {
  operator: undefined,
  operatorHeight: undefined,
  mounting: undefined,
  mountingOverlap: undefined,
  mountingOffset: undefined,
  floorGuide: undefined,
} satisfies Partial<DoorNode>

/** The look a sliding style comes with: all glass outboard, the sliding glazing otherwise. */
function slidingStyleOwnLook(style: DoorSlidingStyle): DoorStyleLook {
  if (isOutboardSlidingStyle(style)) return doorStyleLook('all-glass')
  const { segments, contentPadding } = doorTypeFields('sliding')
  return { segments: segments!, contentPadding: contentPadding! }
}

/**
 * The door panel's Layout row for a sliding door: the style's leaves, written both ways (a door
 * made patio from an outboard style gets back a count `slidingPanels` draws; between patio and
 * bypass only the style changes, as before), an outboard style's size and side
 * panels (patio and bypass have none), and its own look unless the person chose one (a style or
 * custom segments). A telescopic style takes the preset of `leafCount` when it has one, its first
 * otherwise. An outboard style writes an exposed operator unless the door already had one; a door
 * made patio or bypass drops its operator, mounting and floor guide.
 */
export function slidingStyleChange(
  door: DoorNode,
  style: DoorSlidingStyle,
  leafCount?: DoorNode['leafCount'],
): Partial<DoorNode> {
  const current = { segments: door.segments, contentPadding: door.contentPadding }
  const [chosen] = doorStylesOf(current)
  const own = slidingStyleOwnLook(door.slidingStyle ?? 'patio')
  const isOwn = sameDoorLook(current, own) || (!!chosen && doorStylesOf(own).includes(chosen))
  const look = isOwn ? slidingStyleOwnLook(style) : chosen ? doorStyleLook(chosen) : current
  if (style === 'patio' || style === 'bypass') {
    // Between patio and bypass only the style changes, as before.
    if (!isOutboardSlidingStyle(door.slidingStyle)) return { slidingStyle: style }
    return {
      slidingStyle: style,
      leafCount: 2,
      sidelightLeft: undefined,
      sidelightRight: undefined,
      width: DOOR_TYPE_SIZES.sliding.width,
      handle: true,
      ...look,
      ...NO_OPERATOR,
    }
  }
  const { sides, presets } = OUTBOARD_PRESETS[style]
  const preset = presets.find((p) => p.leafCount === leafCount) ?? presets[0]!
  const parkRight = sides === 1 && door.slideDirection === 'right'
  return {
    slidingStyle: style,
    leafCount: preset.leafCount,
    width: preset.width,
    sidelightLeft: sides === 2 || !parkRight ? preset.sidelight : undefined,
    sidelightRight: sides === 2 || parkRight ? preset.sidelight : undefined,
    handle: false,
    operator: (isOutboardSlidingStyle(door.slidingStyle) && door.operator) || 'exposed',
    ...look,
  }
}

/**
 * The sliding door panel's Panel row: which way the leaf opens. A one-sided automatic door's
 * leaves park behind its side panel, so the panel swaps sides with them; otherwise a door made
 * single and then turned right would keep its panel on the left and not open. Patio, bypass and
 * bi-parting doors only take the direction.
 */
export function slideDirectionChange(
  door: DoorNode,
  direction: DoorNode['slideDirection'],
): Partial<DoorNode> {
  const style = door.doorType === 'sliding' ? door.slidingStyle : undefined
  const oneSided =
    style !== undefined && style !== 'patio' && style !== 'bypass'
      ? OUTBOARD_PRESETS[style].sides === 1
      : false
  if (!oneSided || direction === door.slideDirection) return { slideDirection: direction }
  return {
    slideDirection: direction,
    sidelightLeft: door.sidelightRight,
    sidelightRight: door.sidelightLeft,
  }
}
