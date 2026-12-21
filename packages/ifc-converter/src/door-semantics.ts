import { type DoorNode, isOutboardSlidingStyle } from '@pascal-app/core'

type DoorStyle = Partial<DoorNode>

const glazedSegments: DoorNode['segments'] = [
  {
    type: 'glass',
    heightRatio: 1,
    columnRatios: [1],
    dividerThickness: 0.025,
    panelDepth: 0.008,
    panelInset: 0.035,
  },
]

/** The user-defined operations the exporter writes for automatic sliding doors. */
const AUTOMATIC_SLIDING: Record<string, DoorStyle> = {
  AUTOMATIC_SLIDING_TO_LEFT: { slidingStyle: 'single', leafCount: 1, slideDirection: 'left' },
  AUTOMATIC_SLIDING_TO_RIGHT: { slidingStyle: 'single', leafCount: 1, slideDirection: 'right' },
  AUTOMATIC_BI_PARTING_SLIDING: {
    slidingStyle: 'bi-parting',
    leafCount: 2,
    slideDirection: 'left',
  },
  // IFC has no leaf count: the exporter writes a telescopic door's in its operation.
  AUTOMATIC_TELESCOPIC_2_LEAF_SLIDING_TO_LEFT: {
    slidingStyle: 'telescopic',
    leafCount: 2,
    slideDirection: 'left',
  },
  AUTOMATIC_TELESCOPIC_2_LEAF_SLIDING_TO_RIGHT: {
    slidingStyle: 'telescopic',
    leafCount: 2,
    slideDirection: 'right',
  },
  AUTOMATIC_TELESCOPIC_3_LEAF_SLIDING_TO_LEFT: {
    slidingStyle: 'telescopic',
    leafCount: 3,
    slideDirection: 'left',
  },
  AUTOMATIC_TELESCOPIC_3_LEAF_SLIDING_TO_RIGHT: {
    slidingStyle: 'telescopic',
    leafCount: 3,
    slideDirection: 'right',
  },
  AUTOMATIC_TELESCOPIC_4_LEAF_BI_PARTING_SLIDING: {
    slidingStyle: 'telescopic-bi-parting',
    leafCount: 4,
    slideDirection: 'left',
  },
  AUTOMATIC_TELESCOPIC_6_LEAF_BI_PARTING_SLIDING: {
    slidingStyle: 'telescopic-bi-parting',
    leafCount: 6,
    slideDirection: 'left',
  },
}

/**
 * Map standardized IfcDoor operation values to Pascal door families, and the user-defined
 * operations Pascal writes for automatic sliding doors.
 */
export function doorStyleFromIfcOperation(
  operationType: unknown,
  userDefinedOperationType?: unknown,
): DoorStyle {
  const operation = String(operationType ?? '').toUpperCase()
  const userDefined = String(userDefinedOperationType ?? '').toUpperCase()
  const automatic = Object.hasOwn(AUTOMATIC_SLIDING, userDefined)
    ? AUTOMATIC_SLIDING[userDefined]
    : undefined
  if (operation === 'USERDEFINED' && automatic) {
    return {
      doorType: 'sliding',
      ...automatic,
      trackStyle: 'visible',
      threshold: false,
    }
  }

  const leafCount = operation.startsWith('DOUBLE_DOOR') ? 2 : 1
  if (operation.includes('SLIDING')) {
    return {
      doorType: 'sliding',
      leafCount,
      slideDirection: operation.includes('RIGHT') ? 'right' : 'left',
      trackStyle: 'visible',
      threshold: false,
    }
  }

  if (operation.includes('FOLDING')) {
    return {
      doorType: 'folding',
      leafCount,
    }
  }

  if (operation === 'ROLLINGUP') {
    return {
      doorCategory: 'garage',
      doorType: 'garage-rollup',
      trackStyle: 'overhead',
    }
  }

  if (operation.startsWith('DOUBLE_DOOR')) {
    return { doorType: 'double', leafCount: 2 }
  }

  if (operation.includes('SWING_RIGHT')) return { hingesSide: 'right' }
  if (operation.includes('SWING_LEFT')) return { hingesSide: 'left' }
  return {}
}

export const DOOR_PARKING_LENGTHS = [
  'sidelightLeft',
  'sidelightRight',
  'frameThickness',
  'mountingOverlap',
  'mountingOffset',
] as const

export function doorParkingStyle(
  door: DoorNode,
  properties: Record<string, unknown> | undefined,
  unitFactor: number,
): DoorStyle {
  if (
    door.doorType !== 'sliding' ||
    !isOutboardSlidingStyle(door.slidingStyle) ||
    properties?.NodeType !== 'door'
  )
    return {}
  const style: DoorStyle = {}
  const mounting = properties.Mounting
  if (mounting === 'face' || mounting === 'reveal') style.mounting = mounting
  for (const key of DOOR_PARKING_LENGTHS) {
    const raw = properties[key]
    if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.trim() === '')) continue
    const value = Number(raw) * unitFactor
    if (Number.isFinite(value) && value >= 0) style[key] = value
  }
  return style
}

/** Apply the standardized Pset_DoorCommon glazing fraction after psets load. */
export function doorGlazingStyle(door: DoorNode, glazingAreaFraction: unknown): DoorStyle {
  const fraction = Number(glazingAreaFraction)
  if (!Number.isFinite(fraction) || fraction <= 0) return {}

  return {
    doorType: door.doorType === 'double' ? 'french' : door.doorType,
    segments: glazedSegments,
    contentPadding: [0.04, 0.05],
  }
}

/**
 * An automatic sliding door read back with Pset_DoorCommon.HasDrive gets the exposed operator the
 * door panel gives it: IFC says the door is powered, not how its operator is housed. Where its
 * wall has no room for that box over the leaves (`hasRoom` false), it gets a hidden one, which
 * adds nothing over them, rather than a door taller than its wall.
 */
export function doorDriveStyle(
  door: DoorNode,
  hasDrive: unknown,
  hasRoom: (door: DoorNode) => boolean = () => true,
): DoorStyle {
  const powered = hasDrive === true || String(hasDrive).toUpperCase() === 'T'
  if (!powered || door.doorType !== 'sliding' || !isOutboardSlidingStyle(door.slidingStyle))
    return {}
  return hasRoom({ ...door, operator: 'exposed' })
    ? { operator: 'exposed' }
    : { operator: 'hidden' }
}
