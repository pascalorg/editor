import { z } from 'zod'
import { DOOR_STYLES, WINDOW_STYLES } from '../building/opening-style-presets'
import { FOUNDATION_BY_REGION_NOTE } from '../lib/foundation-construction'
import { DoorHandleStyle, DoorType, WindowType } from '../schema/nodes/opening-types'
import { levelTarget } from './levels'
import { measurement } from './measurement'
import { doorDetailFields, windowDetailFields } from './wall-openings'

// A list of two, not a tuple: a tuple's list-form schema is refused by some clients.
const point = z.array(z.number()).length(2)

const onEdge = {
  wallIndex: z
    .number()
    .int()
    .min(0)
    .describe('The polygon edge it sits on: edge i runs from corner i to corner i + 1.'),
  t: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Position along that edge: 0 = its start, 1 = its end (default 0.5).'),
}

export const createRoomItemFields = {
  name: z.string().min(1).describe('Room name, e.g. "Bedroom", "Kitchen".'),
  polygon: z.array(point).min(3).describe('The corners in order, as [x, z] in metres.'),
  color: z
    .string()
    .optional()
    .describe(
      'Hex colour of the room zone, e.g. "#22c55e"; omit it and the room gets a palette colour picked from its id.',
    ),
  wallHeight: measurement('length', 'm', {
    positive: true,
    description:
      "Omit to follow the storey and covering-slab underside. Equal to the stored storey height also follows that plane; other values are body heights above the wall's support, including deliberately taller walls.",
  }).optional(),
  wallThickness: measurement('length', 'm', {
    positive: true,
    description:
      'Thickness of the walls it builds. Omitted, a wall against the ground on a level below grade is a foundation wall ' +
      FOUNDATION_BY_REGION_NOTE +
      ', a partition inside the outline is an ordinary wall; a thickness keeps the schema wall.',
  }).optional(),
  rename: z
    .boolean()
    .optional()
    .describe(
      'Only where the walls already enclose a room with a name of its own (not a number the editor gave it): true names that room with `name` instead of the refusal room_named_by_person. Pass it only when the person asked for the rename; otherwise ask them first.',
    ),
  outdoor: z
    .boolean()
    .optional()
    .describe(
      "true for an outdoor room (a terrace): closed with separators (the editor's Separator: a room boundary with no wall) where no wall runs, no walls of its own and no ceiling.",
    ),
  doors: z
    .array(
      z.object({
        ...onEdge,
        ...doorDetailFields,
        doorType: DoorType.optional(),
        width: measurement('length', 'm', {
          positive: true,
          description: 'Door width (default 0.9 m).',
        }).optional(),
        height: measurement('length', 'm', {
          positive: true,
          description: 'Door height (default 2.1 m).',
        }).optional(),
        handleStyle: DoorHandleStyle.optional().describe('Door handle style (default lever).'),
        hingesSide: z.enum(['left', 'right']).optional().describe('Hinge side (default left).'),
        swingDirection: z
          .enum(['inward', 'outward'])
          .optional()
          .describe('Which way the door opens (default inward).'),
        style: z
          .enum(DOOR_STYLES)
          .optional()
          .describe(
            "Visual preset: 'panel' (default raised-panel), 'glass' (mostly glass), 'modern' (flush slab), 'paneled-glass' (glass top, panel bottom — an entry door), 'french' (two narrow glass leaves), 'shaker' (one flat panel), 'six-panel' (3 × 2 traditional grid), 'craftsman' (4 stacked vertical panels), 'half-louvered' (slats on top, panel below — closet, laundry), 'barn' (wide recessed panel), 'all-glass' (full glass, slim rails — an automatic sliding entrance). One style per room type across the home; the entry door may differ.",
          ),
      }),
    )
    .optional()
    .describe('The entry door and the doors to the rooms next to it.'),
  windows: z
    .array(
      z.object({
        ...onEdge,
        ...windowDetailFields,
        windowType: WindowType.optional().describe('How it opens (default fixed).'),
        width: measurement('length', 'm', {
          positive: true,
          description: 'Window width (default 1.5 m).',
        }).optional(),
        height: measurement('length', 'm', {
          positive: true,
          description: 'Window height (default 1.5 m).',
        }).optional(),
        sillHeight: measurement('length', 'm', {
          min: 0,
          description:
            'Height from the floor to the bottom of the window (default: centred vertically on the wall).',
        }).optional(),
        style: z
          .enum(WINDOW_STYLES)
          .optional()
          .describe(
            "Visual preset: 'single' (default single pane), 'double-hung', 'triple-hung' (stacked sashes), 'casement' (two panes side by side), 'sliding' (three side by side — wide), 'grid' (2 × 2), 'tall-grid' (2 × 3), 'wide-grid' (3 × 2), 'horizontal-bands' (4 stacked bands), 'transom' (a small row over a larger pane), 'picture' (an alias of 'single'). One style for all the windows of a room, and per room type across the home.",
          ),
      }),
    )
    .optional()
    .describe('Windows, on exterior edges only: not on an edge shared with another room.'),
}

export const createRoomTool = {
  name: 'create_room',
  title: 'Create room',
  description:
    "Create a room on a level from its polygon: a wall per edge, an edge a wall already runs along reusing that wall (rooms share their boundary with their neighbour), and the room zone that names it. The floor plate and the ceiling are derived from the room — never author a slab or a ceiling for it. Declare the room's doors and windows in the same call by polygon edge (wallIndex) and t along it, no wall ids needed; each is placed with add_door's and add_window's rules, and one that cannot be is skipped and listed in skippedOpenings with its code. Returns zoneId, slabId, ceilingId, wallIds in edge order (null where no wall), doorIds, windowIds. outdoor: true draws a terrace instead: separators where no wall runs, no walls of its own and no ceiling. Where the walls already enclose a room the reconciler numbered, the call names that room instead of adding a second one; where they enclose a room with a name of its own (not a number the editor gave it), it is refused (room_named_by_person) unless rename is true, which you pass only when the person asked for the rename, so a name is never changed silently. Not available in run_batch: the result needs the floor plate and ceiling derived by the host after reconciliation.",
  input: {
    ...levelTarget,
    ...createRoomItemFields,
  },
}

export const createRoomOutput = {
  ok: z.literal(true),
  zoneId: z.string(),
  // The floor plate and the ceiling the host derived; null where it derives none (a terrace).
  slabId: z.string().nullable(),
  ceilingId: z.string().nullable(),
  // One per polygon edge; null where no wall runs along it.
  wallIds: z.array(z.string().nullable()),
  reusedWalls: z.number(),
  areaSqMeters: z.number(),
  doorIds: z.array(z.string()),
  windowIds: z.array(z.string()),
  skippedOpenings: z
    .array(
      z.object({
        kind: z.enum(['door', 'window']),
        index: z.number(),
        code: z.string(),
        message: z.string(),
      }),
    )
    .optional(),
  message: z.string(),
}
