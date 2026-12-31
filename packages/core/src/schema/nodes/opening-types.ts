import { z } from 'zod'

/** Opening kinds, in a file with no other dependency: facade units and agent tool contracts
 * validate against them without loading the node schemas. */
export const DoorType = z.enum([
  'hinged',
  'double',
  'french',
  'folding',
  'pocket',
  'barn',
  'sliding',
  'garage-sectional',
  'garage-rollup',
  'garage-tiltup',
])
export type DoorType = z.infer<typeof DoorType>

/** A new door's leaf, two raised panels stacked: the Panel style, fresh on every call. */
export const defaultDoorSegments = () => [
  {
    type: 'panel' as const,
    heightRatio: 0.4,
    columnRatios: [1],
    dividerThickness: 0.03,
    panelDepth: 0.01,
    panelInset: 0.04,
  },
  {
    type: 'panel' as const,
    heightRatio: 0.6,
    columnRatios: [1],
    dividerThickness: 0.03,
    panelDepth: 0.01,
    panelInset: 0.04,
  },
]

/** A new door's leaf margin [x, y] (m). */
export const DEFAULT_DOOR_CONTENT_PADDING: [number, number] = [0.11, 0.11]

export const DoorHandleStyle = z.enum(['lever', 'lever-curved', 'knob', 'bar', 'plate'])
export type DoorHandleStyle = z.infer<typeof DoorHandleStyle>

const INCH = 0.0254

/** A door's or window's casing face width when none is given: 2 in boards (m). */
export const DEFAULT_OPENING_CASING_WIDTH = 2 * INCH

/** How far casing stands proud of the finished wall face: 3/4 in stock, like skirting (m). */
export const OPENING_CASING_PROUD = 0.75 * INCH

export const WindowType = z.enum([
  'fixed',
  'sliding',
  'casement',
  'awning',
  'hopper',
  'tilt-turn',
  'single-hung',
  'double-hung',
  'bay',
  'bow',
  'louvered',
  // Fixed slats and no glass; `louvered` above is a glass jalousie that opens.
  'louver',
])
export type WindowType = z.infer<typeof WindowType>
