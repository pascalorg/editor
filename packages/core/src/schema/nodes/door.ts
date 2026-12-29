import dedent from 'dedent'
import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import {
  projectOpeningParent,
  structuralConstruction,
  structuralFields,
} from '../element-construction'
import { GeometryScriptSource } from '../geometry-source'
import { MaterialSchema } from '../material'
import {
  DEFAULT_DOOR_CONTENT_PADDING,
  DoorHandleStyle,
  DoorType,
  defaultDoorSegments,
} from './opening-types'

export { DoorHandleStyle, DoorType } from './opening-types'

export const DoorSegment = z.object({
  type: z.enum(['panel', 'glass', 'empty']),
  heightRatio: z.number(),

  // Each segment controls its own column split
  columnRatios: z.array(z.number()).default([1]),
  dividerThickness: z.number().default(0.03),

  // panel-specific
  panelDepth: z.number().default(0.01), // + raised, - recessed
  panelInset: z.number().default(0.04),
})

export type DoorSegment = z.infer<typeof DoorSegment>

/** Glazed leaves over a low panel: the French door (porte-fenêtre) glazing. */
export const FRENCH_DOOR_SEGMENTS: DoorSegment[] = [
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

export const DoorCategory = z.enum(['interior', 'garage'])
export const OpeningConstructionType = z.enum(['framed', 'masonry'])
export const OpeningDimensionReference = z.enum([
  'nominal',
  'rough-opening',
  'masonry-opening',
  'finish-opening',
])
export const DoorTrackStyle = z.enum(['none', 'visible', 'pocket', 'overhead'])
// patio and bypass keep their leaves inside the leaf opening; the other styles are outboard: their
// leaves park out of it, behind the fixed side panels or on the wall face.
export const DoorSlidingStyle = z.enum([
  'patio',
  'bypass',
  'single',
  'bi-parting',
  'telescopic',
  'telescopic-bi-parting',
])
export const DoorOperator = z.enum(['exposed', 'flush', 'hidden'])
export const DoorMounting = z.enum(['reveal', 'face'])
export const DoorFloorGuide = z.enum(['track', 'pins', 'none'])

export type DoorCategory = z.infer<typeof DoorCategory>
export type OpeningConstructionType = z.infer<typeof OpeningConstructionType>
export type OpeningDimensionReference = z.infer<typeof OpeningDimensionReference>
export type DoorTrackStyle = z.infer<typeof DoorTrackStyle>
export type DoorSlidingStyle = z.infer<typeof DoorSlidingStyle>
export type DoorOperator = z.infer<typeof DoorOperator>
export type DoorMounting = z.infer<typeof DoorMounting>
export type DoorFloorGuide = z.infer<typeof DoorFloorGuide>

export const LegacyDoorNode = BaseNode.extend({
  id: objectId('door'),
  type: nodeType('door'),
  material: MaterialSchema.optional(),
  // Per-slot material overrides on the unified slot model. Keys: `panel` (the
  // door body), `frame`, `casing-a`, `casing-b`, `glass`, `hardware`. Value = a `MaterialRef`
  // (`library:<id>` / `scene:<id>`) or a plain `#rrggbb` colour. Absent = the
  // door-wide `material` on panel and frame, else the slot default. Mirrors
  // `ShelfNode.slots`.
  slots: z.record(z.string(), z.string()).optional(),
  /**
   * A three.js script the door is built from instead of its parametric frame, as on an item:
   * width and height are the compiled bounds and the wall cuts the script's `cutout` mesh.
   */
  source: GeometryScriptSource.optional(),

  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  rotation: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  side: z.enum(['front', 'back']).optional(),
  verticalAnchor: z.enum(['wall', 'floor']).optional(),
  floorThresholdVersion: z.union([z.literal(0), z.literal(1)]).default(1),
  wallId: z.string().optional(),
  // Alternative host: a roof-segment's generated wall face (base wall
  // under the roof or a coplanar gable end). When set, `position` is
  // FACE-LOCAL — [u along the face, v height, z from the wall mid-plane]
  // — exactly the wall-child convention; the renderer mounts the node
  // inside the face frame (`getRoofWallFaceFrame`), which is what makes
  // hosted children track segment resizes live.
  roofSegmentId: z.string().optional(),
  roofFace: z.enum(['front', 'back', 'right', 'left']).optional(),

  // Leaf opening dimensions
  width: z.number().default(0.9),
  height: z.number().default(2.1),
  sidelightLeft: z.number().min(0).optional(),
  sidelightRight: z.number().min(0).optional(),
  transomHeight: z.number().min(0).optional(),
  slidingStyle: DoorSlidingStyle.optional(),

  // Construction-document identity. `mark` overrides the deterministic
  // level fallback (101, 102, ...). Rough-opening dimensions stay optional
  // because they are manufacturer/framing inputs, not safe derivations from
  // the nominal modeled size.
  mark: z.string().trim().max(16).optional(),
  constructionType: OpeningConstructionType.default('framed'),
  dimensionReference: OpeningDimensionReference.default('nominal'),
  roughOpeningWidth: z.number().positive().optional(),
  roughOpeningHeight: z.number().positive().optional(),
  masonryOpeningWidth: z.number().positive().optional(),
  masonryOpeningHeight: z.number().positive().optional(),
  finishOpeningWidth: z.number().positive().optional(),
  finishOpeningHeight: z.number().positive().optional(),

  // Door family
  doorCategory: DoorCategory.default('interior'),
  doorType: DoorType.default('hinged'),
  leafCount: z
    .union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(6), z.literal(8)])
    .default(1),
  operationState: z.number().min(0).max(1).default(0),
  slideDirection: z.enum(['left', 'right']).default('left'),
  trackStyle: DoorTrackStyle.default('none'),
  garagePanelCount: z.number().int().min(1).max(12).default(4),
  // Automatic sliding: read for the outboard sliding styles only. Optional, never defaulted, so a
  // saved door gains no field; the resolvers below give the effective value.
  operator: DoorOperator.optional(),
  operatorHeight: z.number().positive().optional(),
  mounting: DoorMounting.optional(),
  mountingOverlap: z.number().min(0).optional(),
  mountingOffset: z.number().min(0).optional(),
  floorGuide: DoorFloorGuide.optional(),

  // Opening mode
  openingKind: z.enum(['door', 'opening']).default('door'),
  // `circle` fills width × height: a true circle when they are equal, else an ellipse.
  openingShape: z.enum(['rectangle', 'rounded', 'arch', 'circle']).default('rectangle'),
  openingRadiusMode: z.enum(['all', 'individual']).default('all'),
  openingTopRadii: z.tuple([z.number(), z.number()]).default([0.15, 0.15]),
  cornerRadius: z.number().min(0).default(0.15),
  archHeight: z.number().min(0).default(0.45),
  openingRevealRadius: z.number().min(0).default(0.025),

  // Frame
  frameThickness: z.number().default(0.05),
  frameDepth: z
    .number()
    .optional()
    .describe(
      "Frame depth through the wall; left out, the frame is exactly the host wall's thickness.",
    ),
  threshold: z.boolean().default(true),
  thresholdHeight: z.number().default(0.02),

  // Casing: flat boards on the finished faces of the host wall around the
  // opening (head and both legs, none at the floor), never inside it, so the
  // wall cutout includes the leaf opening and any fixed lights. The faces are the host's `a` / `b`
  // (WallFace), not the door's front and back, so flipping the swing leaves
  // the casing where it is. Optional, never defaulted, so loading a saved
  // opening adds no fields: absent faces are uncased, an absent width is 2 in.
  casingFaceA: z.boolean().optional(),
  casingFaceB: z.boolean().optional(),
  casingWidth: z.number().positive().optional(),

  // Swing
  hingesSide: z.enum(['left', 'right']).default('left'),
  swingDirection: z.enum(['inward', 'outward']).default('inward'),
  swingAngle: z
    .number()
    .min(0)
    .max(Math.PI / 2)
    .default(0),

  // Leaf segments — stacked top to bottom, each with its own column split
  segments: z.array(DoorSegment).default(defaultDoorSegments),

  // Handle
  handle: z.boolean().default(true),
  handleStyle: DoorHandleStyle.optional().describe(
    'Handle style; absent means a straight lever on a rose.',
  ),
  handleHeight: z.number().default(1.05),
  handleSide: z.enum(['left', 'right', 'center']).default('right'),

  // Leaf inner margin — space between leaf edge and segment content area [x, y]
  contentPadding: z
    .tuple([z.number(), z.number()])
    .default((): [number, number] => [...DEFAULT_DOOR_CONTENT_PADDING]),

  // Emergency / commercial hardware
  doorCloser: z.boolean().default(false),
  panicBar: z.boolean().default(false),
  panicBarStyle: z.enum(['crossbar', 'touchbar']).default('crossbar'),
  panicBarRods: z.boolean().default(false),
  panicBarHeight: z.number().default(1.0),
}).describe(dedent`Door node - a parametric door placed on a wall
  - position: center of the door in wall-local coordinate system (Y = height/2, always at floor)
  - width/height: leaf opening; swing doors add sidelightLeft + sidelightRight to the cutout width and transomHeight above it (metres)
  - doorCategory/doorType: explicit operation family, defaulting old doors to interior hinged
  - openingKind/openingShape: hinged door or frameless wall opening shape; circle is a full round (width = height) on hinged, double and french doors and on openings, and other door types build a rectangle
  - handleSide: left, right, or center (the middle of the leaf; on a round door a turned knob)
  - segments: rows stacked top to bottom, each defining its own columnRatios
  - type 'empty' = no leaf fill for that segment, 'panel' = raised/recessed panel carved into the leaf (never proud of its faces), 'glass' = glazed
  - contentPadding: leaf margin [x, y] around the segments, the stile and rail width (new doors and the panelled style presets use 0.11 m)
  - hingesSide/swingDirection/swingAngle: which way the door opens and how far it is currently open
  - frameThickness: width of the frame members (new doors use 0.020 m; absent in saved doors keeps 0.05 m)
  - casingFaceA/casingFaceB: casing (head and legs) on the host wall's face a / b, around the cutout (absent means off; new openings enable both)
  - casingWidth: face width of the casing boards (2 in by default)
  - handleStyle: lever (default), lever-curved, knob, bar, or plate; absent means lever
  - doorCloser/panicBar: commercial and emergency hardware options
  - panicBarStyle: crossbar tube (default) or flat touchbar push rail
  - panicBarRods: optional top and bottom latch rods (default off)
  - panicBarHeight: device height above the leaf bottom, in metres
`)

export const DoorNode = BaseNode.extend({
  ...structuralFields('door'),
  ...LegacyDoorNode.shape,
})
  .overwrite(projectOpeningParent)
  .describe(LegacyDoorNode.description!)
export const DoorConstruction = structuralConstruction('door', DoorNode)
export type DoorNode = z.infer<typeof DoorNode>

/** Resolve saved doors without adding a field to their data. */
export function doorHandleStyle(door: Pick<DoorNode, 'handleStyle'>): DoorHandleStyle {
  return door.handleStyle ?? 'lever'
}

export function doorSlidingStyle(door: Pick<DoorNode, 'slidingStyle'>): DoorSlidingStyle {
  return door.slidingStyle ?? 'patio'
}

/** A sliding style whose leaves leave the leaf opening when open. */
export function isOutboardSlidingStyle(style: DoorSlidingStyle | undefined): boolean {
  return style !== undefined && style !== 'patio' && style !== 'bypass'
}

export function doorMounting(door: Pick<DoorNode, 'mounting'>): DoorMounting {
  return door.mounting ?? 'reveal'
}

export function doorMountingOffset(door: Pick<DoorNode, 'mountingOffset'>): number {
  return door.mountingOffset ?? 0.02
}

export function doorMountingOverlap(door: Pick<DoorNode, 'mountingOverlap'>): number {
  return door.mountingOverlap ?? 0.05
}

export function doorOperatorHeight(door: Pick<DoorNode, 'operatorHeight'>): number {
  return door.operatorHeight ?? 0.15
}

/**
 * The operator an automatic sliding door has, or none: the field is read for the outboard sliding
 * styles only, so a patio door or a swing door keeps no housing whatever it stores.
 */
export function doorOperator(door: {
  doorType?: string
  openingKind?: string
  slidingStyle?: DoorSlidingStyle
  operator?: DoorOperator
}): DoorOperator | undefined {
  return door.doorType === 'sliding' &&
    door.openingKind !== 'opening' &&
    isOutboardSlidingStyle(door.slidingStyle)
    ? door.operator
    : undefined
}

/** Floor guide: today's floor track for patio and bypass, guide pins for the outboard styles. */
export function doorFloorGuide(
  door: Pick<DoorNode, 'floorGuide' | 'slidingStyle'>,
): DoorFloorGuide {
  return door.floorGuide ?? (isOutboardSlidingStyle(door.slidingStyle) ? 'pins' : 'track')
}
