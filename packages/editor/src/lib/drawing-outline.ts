import {
  type AnyNode,
  type DrawnOutline,
  getLevelBelow,
  getWallCurveFrameAt,
  getWallCurveStationAtPoint,
  defaultI18n as i18n,
  isCurvedWall,
  type LevelNode,
  type MessageDescriptor,
  nodeRegistry,
  queryWalls,
  type RoofFootprintTarget,
  resolveRoomRoofFootprint,
  type ToolOption,
  TUNING,
  type WallNode,
} from '@pascal-app/core'
import { create } from 'zustand'
import useEditor from '../store/use-editor'
import { CONTINUATION_PROFILES, continuationContextOf } from './continuation'
import type { DrawingRecipe } from './drawing-recipe'

export type OutlineSource = DrawnOutline['source']

/**
 * The outlines a draw-area kind takes besides the point by point polygon, as data: the shared
 * family owns every pick and snap. The first one that applies is the default.
 */
export type DrawingOutlineExtension = {
  outlines: readonly {
    source: OutlineSource
    /** Tool defaults that force this outline (a cone always follows a curved wall). */
    when?: Readonly<Record<string, unknown>>
    /** What to say over what this outline follows, while another one is being drawn. */
    otherwise?: MessageDescriptor
  }[]
  /** Snaps to, and picks from, the level below as well: what is drawn stands on its walls. */
  below?: boolean
  /** R turns the form over the outline by a quarter. */
  turns?: boolean
  /** The next one can join what was drawn: the tool stays, with it selected. */
  continues?: boolean
  /**
   * Its ends join what they land on: they catch corners and bodies, the whole drawing is planned
   * once when it is placed, and the tool stays in hand for the next one.
   */
  joins?: boolean
  /** What Tab does before anything is typed: opens the angle, or steps the next leg by 15° (default). */
  tab?: 'angle' | 'ray'
  /** Drawn by one held stroke instead, while the kind's `toolReady` says no to an outline. */
  recipe?: DrawingRecipe<any>
  /** The recipe paints what is stored under this brush; without one it draws a new node. */
  brush?: { radius: () => number; color: () => string }
}
export const DRAWING_OUTLINE_EXTENSION_KEY = 'pascal:editor/drawing-outline'

type DrawingOutlineState = {
  /** The outline last picked for a kind; kept across armings. */
  choice: Readonly<Record<string, OutlineSource>>
  turned: boolean
  choose: (kind: string, source: OutlineSource) => void
  turn: () => void
  /** Each arming starts unturned. */
  reset: () => void
}
export const useDrawingOutline = create<DrawingOutlineState>((set) => ({
  choice: {},
  turned: false,
  choose: (kind, source) => set((state) => ({ choice: { ...state.choice, [kind]: source } })),
  turn: () => set((state) => ({ turned: !state.turned })),
  reset: () => set((state) => (state.turned ? { turned: false } : state)),
}))

export function outlineExtension(kind: string): DrawingOutlineExtension | undefined {
  return nodeRegistry.get(kind)?.extensions?.[DRAWING_OUTLINE_EXTENSION_KEY] as
    | DrawingOutlineExtension
    | undefined
}

const forced = (when: Readonly<Record<string, unknown>>, defaults: Record<string, unknown>) =>
  Object.entries(when).every(([field, value]) => defaults[field] === value)

/** The outlines a person can choose between now; one the tool's defaults force stands alone. */
function outlineChoices(kind: string): OutlineSource[] {
  const outlines = outlineExtension(kind)?.outlines ?? []
  const defaults = useEditor.getState().toolDefaults[kind] ?? {}
  const only = outlines.find(({ when }) => when && forced(when, defaults))
  return only ? [only.source] : outlines.filter(({ when }) => !when).map(({ source }) => source)
}

/** The outline a kind's drawing mode names, where the Build panel picks one. */
function modeOutline(kind: string): OutlineSource | undefined {
  const context = continuationContextOf(kind)
  const outlines = context && CONTINUATION_PROFILES[context].outlines
  return outlines ? outlines[useEditor.getState().getContinuation(context)] : undefined
}

/** Whether it is drawn point by point: each leg has a length and a direction to type. */
export const drawsByPoints = (source: OutlineSource) =>
  source === 'polygon' || source === 'line' || source === 'curve'

/** How the armed kind's outline is drawn. */
export function drawingOutlineSource(kind: string): OutlineSource {
  const choices = outlineChoices(kind)
  const chosen = [useDrawingOutline.getState().choice[kind], modeOutline(kind)]
  return chosen.find((source) => source && choices.includes(source)) ?? choices[0] ?? 'polygon'
}

export const drawingOutlineReachesBelow = (kind: string) => !!outlineExtension(kind)?.below

export const drawingOutlineJoins = (kind: string) => !!outlineExtension(kind)?.joins

export const drawingOutlineTab = (kind: string) => outlineExtension(kind)?.tab ?? 'ray'

export const drawingOutlineContinues = (kind: string) => !!outlineExtension(kind)?.continues

/** Why the rectangle being started will not follow what is under it: a wall another form takes. */
export function drawingOutlineAdvice(
  kind: string,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  point: readonly [number, number],
): string | undefined {
  for (const { source, otherwise } of outlineExtension(kind)?.outlines ?? [])
    if (
      otherwise &&
      source === 'arc' &&
      pickCurvedWall(levelId, nodes, point, drawingOutlineReachesBelow(kind))
    )
      return i18n._(otherwise)
}

/** Whether R turns what is being drawn. */
export const drawingOutlineTurns = (kind: string) =>
  !!outlineExtension(kind)?.turns && ['rectangle', 'room'].includes(drawingOutlineSource(kind))

/** Follows both the picked outline and the tool defaults that can force one. */
export function subscribeToDrawingOutline(onChange: () => void) {
  const stops = [useDrawingOutline.subscribe(onChange), useEditor.subscribe(onChange)]
  return () => {
    for (const stop of stops) stop()
  }
}

const OUTLINE_CHOICES: Record<
  Exclude<OutlineSource, 'arc' | 'line' | 'curve'>,
  { label: MessageDescriptor; description: MessageDescriptor }
> = {
  polygon: {
    label: /* i18n */ { id: 'editor.drawing.outline.polygon', message: 'Polygon' },
    description: /* i18n */ {
      id: 'editor.drawing.outline.polygonHint',
      message: 'Click each corner, then the first one again to close.',
    },
  },
  rectangle: {
    label: /* i18n */ { id: 'editor.drawing.outline.rectangle', message: 'Rectangle' },
    description: /* i18n */ {
      id: 'editor.drawing.outline.rectangleHint',
      message: 'Click two opposite corners.',
    },
  },
  room: {
    label: /* i18n */ { id: 'editor.drawing.outline.room', message: 'Room' },
    description: /* i18n */ {
      id: 'editor.drawing.outline.roomHint',
      message: 'Hover a room to preview its boundary, then click to place.',
    },
  },
}

/** The "Create from" row every kind with several outlines shows in the Build panel. */
export function drawingOutlineOption(
  kind: string,
  sources: readonly Exclude<OutlineSource, 'arc' | 'line' | 'curve'>[],
): ToolOption {
  return {
    id: 'outline',
    label: /* i18n */ { id: 'editor.drawing.outline.createFrom', message: 'Create from' },
    choices: sources.map((source) => ({ value: source, ...OUTLINE_CHOICES[source] })),
    subscribe: subscribeToDrawingOutline,
    value: () => drawingOutlineSource(kind),
    set: (value) => {
      const source = sources.find((entry) => entry === value)
      if (source) useDrawingOutline.getState().choose(kind, source)
    },
    // A forced outline leaves nothing to choose.
    visible: {
      subscribe: subscribeToDrawingOutline,
      value: () => outlineChoices(kind).length > 1,
    },
  }
}

/** The ring of the axis-aligned rectangle between two corners. */
export const rectangleRing = (
  a: readonly [number, number],
  b: readonly [number, number],
): [number, number][] => [
  [a[0], a[1]],
  [b[0], a[1]],
  [b[0], b[1]],
  [a[0], b[1]],
]

const ARC_PREVIEW_STEPS = 24

/** The nearest curved wall in reach of a plan point, on the level or (`below`) the level under it. */
function pickCurvedWall(
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  point: readonly [number, number],
  below: boolean,
): WallNode | null {
  const under = below
    ? getLevelBelow(levelId as LevelNode['id'], nodes as Record<string, AnyNode>)
    : null
  let picked: WallNode | null = null
  let nearest = TUNING.wall.openingPick
  for (const parentId of under ? [levelId, under.id] : [levelId]) {
    for (const wall of queryWalls(nodes, parentId)) {
      if (wall.visible === false || !isCurvedWall(wall)) continue
      const at = getWallCurveFrameAt(
        wall,
        getWallCurveStationAtPoint(wall, [point[0], point[1]]),
      ).point
      const distance = Math.hypot(point[0] - at.x, point[1] - at.y)
      if (distance > nearest) continue
      picked = wall
      nearest = distance
    }
  }
  return picked
}

export type OutlinePick = Omit<DrawnOutline, 'turned'> & { targetIds: string[] }

const roomTargets = (room: RoofFootprintTarget) => [...room.wallIds, ...(room.edgeIds ?? [])]

/** The boundary under a plan point, or why there is none. */
export function pickDrawingOutline(
  source: 'room' | 'arc',
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  point: readonly [number, number],
  below: boolean,
): { pick: OutlinePick } | { reason: string } {
  if (source === 'arc') {
    const wall = pickCurvedWall(levelId, nodes, point, below)
    if (!wall)
      return {
        reason: i18n._({
          id: 'editor.drawing.outline.pointAtCurvedWall',
          message: 'Point at a curved wall',
        }),
      }
    return {
      pick: {
        source,
        polygon: Array.from({ length: ARC_PREVIEW_STEPS + 1 }, (_, i) => {
          const { point: at } = getWallCurveFrameAt(wall, i / ARC_PREVIEW_STEPS)
          return [at.x, at.y] as const
        }),
        wallId: wall.id,
        targetIds: [wall.id],
      },
    }
  }
  const room = resolveRoomRoofFootprint(levelId as LevelNode['id'], nodes, [point[0], point[1]], {
    ownLevelOnly: !below,
  })
  if (!room)
    return {
      reason: i18n._({
        id: 'editor.toolHint.pointInsideARoomPorchOr.58w64l',
        message: 'Point inside a room, porch or deck',
      }),
    }
  return { pick: { source, polygon: room.polygon, room, targetIds: roomTargets(room) } }
}
