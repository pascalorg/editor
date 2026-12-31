import { refuse } from '../agent-tools/refusal'
import {
  type COMPASS_SIDES,
  type STREET_SIDES,
  type VIEW_LIGHTING,
  VIEW_MAX_PX,
  type VIEW_SIDES,
} from '../agent-tools/view-scene'
import { levelGradeStanding } from '../lib/grade-standing'
import {
  atGradeBuildingGroundBox,
  levelGroundBox,
  terrainBetweenEyeAndBox,
} from '../lib/ground-window'
import { distanceToSegment } from '../lib/room-topology-index'
import { buildingStreet } from '../lib/site-placement'
import { levelOf } from '../runtime/dependencies'
import { levelById, roomById } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, LevelNode, WallNode } from '../schema'
import { isNativeStair, isNativeWall } from '../schema/element-base-kinds'
import { itemLevelHeightRange, itemPlanAabbInLevel } from '../services/item-space'
import { pointInPolygon } from '../services/plan-geometry'
import { isCeilingGeometry, isRoofGeometry } from '../services/roof-level'
import {
  boxAroundBoxes,
  onSite,
  openingOf,
  type SceneViewBox,
  sceneBounds,
  standingOf,
} from '../services/scene-bounds'
import { getLevelElevations } from '../services/storey'
import { stairFootprintAABB } from '../systems/stair/stair-footprint'
import { resolveWallExteriorSide } from '../systems/wall/wall-assembly'
import { ancestry, isolatedZoneHiddenIds } from './room-isolation'
import { queryNodes } from './scene-queries'

/**
 * Where `view_scene` looks from, the same on every surface; the picture is the host's: the chat's
 * editor renders it, the MCP asks an editor tab open on the project.
 */

export type { SceneViewBox } from '../services/scene-bounds'
export type SceneViewSide = (typeof VIEW_SIDES)[number]
type CompassSide = (typeof COMPASS_SIDES)[number]
type StreetSide = (typeof STREET_SIDES)[number]
/** The light a host renders a view in; the scene's own when absent. */
export type SceneViewLighting = Exclude<(typeof VIEW_LIGHTING)[number], 'current'>

export type SceneViewInput = {
  target?: string
  interior?: SceneViewInteriorInput
  presentation?: SceneViewPresentation
  from?: SceneViewSide
  position?: number[]
  elevation?: number
  eyeHeight?: number
  fov?: number
  projection?: 'perspective' | 'orthographic'
  camera?: 'current' | { position: number[]; target: number[]; fov: number; aspect: number }
  lighting?: (typeof VIEW_LIGHTING)[number]
  maxPx?: number
  photo?: { source: string; region: number[] }
}

/**
 * The person's own view, as the host's editor shows it now: what `camera: 'current'` looks
 * through. A host with no person's view (the MCP) has none.
 */
export type SceneViewCurrentCamera = {
  position: [number, number, number]
  target: [number, number, number]
  projection: 'perspective' | 'orthographic'
  fov?: number
  /** Metres across the view at its target, for an orthographic camera. */
  viewWidth?: number
  /** The canvas' width over its height. */
  aspect: number
}

/** A region of the reference photo the host crops and returns beside the view. */
export type SceneViewCrop = { source: string; region: [number, number, number, number] }

/** A look inside one floor; the host cuts it from its own scene with sceneViewInterior. */
export type SceneViewInterior = {
  levelId: string
  roomId?: string
  isolate?: boolean
  /** Present only as `false`: the floor is left whole, its ceilings and roofs in the picture. */
  cutaway?: boolean
}

/** What the agent asks for: a floor to look into, or a room (zone) to stand inside. */
export type SceneViewInteriorInput = {
  levelId?: string
  zoneId?: string
  isolate?: boolean
  cutaway?: boolean
}

export type SceneViewPresentation =
  | { mode: 'stacked' | 'exploded' }
  | { mode: 'solo'; levelId: string }

/** Validate against the scene being rendered as well as the scene used to request the view. */
export function sceneViewPresentationLevel(
  nodes: Readonly<Record<string, AnyNode>>,
  presentation: SceneViewPresentation | undefined,
): LevelNode | undefined {
  if (presentation?.mode !== 'solo') return undefined
  const level = levelById(nodes, presentation.levelId)
  if (!level)
    refuse('presentation_level_invalid', 'Solo needs an existing level id.', {
      levelId: presentation.levelId,
    })
  if (ancestry(nodes, level).some((node) => node.visible === false && node?.type !== 'site'))
    refuse('presentation_level_hidden', 'Show the level before inspecting it in Solo.', {
      levelId: level.id,
    })
  return level
}

/** Older renderers may ignore new view options; their frames cannot verify those views. */
export function confirmSceneViewPresentation(
  requested: SceneViewPresentation | undefined,
  applied: SceneViewPresentation | undefined,
): void {
  if (
    requested &&
    (applied?.mode !== requested.mode ||
      (requested.mode === 'solo' &&
        (applied?.mode !== 'solo' || applied.levelId !== requested.levelId)))
  )
    refuse(
      'view_presentation_unconfirmed',
      'The renderer did not confirm the requested level view. Refresh the renderer and retry; this picture cannot verify Solo or Exploded behavior.',
      { requested, applied: applied ?? null },
    )
}

/** How high up its storey an interior view cuts a floor: low enough to see every room. */
const INTERIOR_CUT = 0.65
const INTERIOR_CUT_WORDS = `${INTERIOR_CUT}`
/** Degrees above the horizon an interior view looks down from, by default. */
const INTERIOR_ELEVATION = 55

/**
 * What an interior view of a floor shows, from the scene the host renders: the floor's box (its
 * walls' extent, its storey's height), the height its walls are cut at, and what the picture leaves
 * out, every other floor and this floor's roofs and ceilings. When `options.isolate` and
 * `options.roomId` are given, hides all surrounding rooms, distant walls and outside furniture too
 * and tightens `bounds` to the isolated room. With `options.cutaway` false the floor is left whole:
 * no cut (`cutHeight` is null), its own roofs and ceilings shown. The live scene is never changed.
 */
export function sceneViewInterior(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
  options?: Pick<SceneViewInterior, 'roomId' | 'isolate' | 'cutaway'>,
): { bounds: SceneViewBox; cutHeight: number | null; hiddenIds: string[] } {
  const whole = options?.cutaway === false
  const level = levelById(nodes, levelId)
  if (!level)
    refuse('interior_level_invalid', `An interior view needs a level id: ${levelId} is none.`, {
      levelId,
    })
  for (const node of ancestry(nodes, level)) {
    // A hidden site drops only its own ground and lot line: what stands on it still shows.
    if (node.visible === false && node?.type !== 'site')
      refuse('interior_hidden', `${node.type} ${node.id} is hidden: show it to look inside.`, {
        target: node.id,
      })
    // The cut is level: a building tipped off the vertical has no floor to cut across.
    const building = node?.type === 'building' ? node : undefined
    if (building && (building.rotation[0] !== 0 || building.rotation[2] !== 0))
      refuse('interior_transform_unsupported', 'An interior view needs an upright building.', {
        target: node.id,
      })
  }
  // biome-ignore lint/plugin: a view hides every level but its own, and what covers it
  let hiddenIds: string[] = Object.values(nodes)
    .filter((node) =>
      node?.type === 'level'
        ? node.id !== levelId
        : !whole &&
          (isRoofGeometry(node) || isCeilingGeometry(node)) &&
          ancestry(nodes, node).some((at) => at.id === levelId),
    )
    .map((node) => node.id)
  if (level.children.length && level.children.every((id) => hiddenIds.includes(id)))
    refuse(
      'interior_level_invalid',
      `${levelId} holds only roofs and ceilings, which an interior view leaves out: look inside the floor below it.`,
      { levelId },
    )
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const storey = elevations.get(levelId)
  const storeyBaseY = storey?.baseY ?? 0
  const at = standingOf(nodes, levelId)
  const baseY = storeyBaseY + at.y
  const height = storey?.height ?? 3
  const cutHeight = whole ? null : baseY + height * INTERIOR_CUT

  if (options?.isolate && options.roomId) {
    const room = roomById(nodes, options.roomId)
    if (room && room.parentId === levelId && room.polygon.length >= 3) {
      const isolated = isolatedZoneHiddenIds(nodes, levelId, room.id, { keepCovers: whole })
      hiddenIds = [...new Set([...hiddenIds, ...isolated])].sort()
      const hiddenSet = new Set(hiddenIds)
      const roomBounds = roomOnSite(nodes, room, baseY).box
      const furnishings = queryNodes(nodes, { type: 'item' }).flatMap((item) => {
        if (hiddenSet.has(item.id) || levelOf(nodes, item.id) !== levelId) return []
        return sceneBounds(nodes, item) ?? []
      })
      const tight = boxAroundBoxes([roomBounds, ...furnishings])
      return {
        bounds: {
          min: [tight.min[0], Math.min(baseY, tight.min[1]), tight.min[2]],
          max: [tight.max[0], Math.max(baseY + height, tight.max[1]), tight.max[2]],
        },
        cutHeight,
        hiddenIds,
      }
    }
  }

  const box = sceneViewBounds(nodes, levelId)
  return {
    bounds: { min: [box.min[0], baseY, box.min[2]], max: [box.max[0], baseY + height, box.max[2]] },
    cutHeight,
    hiddenIds,
  }
}

function cropOf(photo: SceneViewInput['photo']): SceneViewCrop | undefined {
  if (!photo) return undefined
  const [left, top, right, bottom] = photo.region.map(Math.round) as [
    number,
    number,
    number,
    number,
  ]
  if (!(right > left && bottom > top))
    refuse(
      'photo_region_invalid',
      `The region [${photo.region.join(', ')}] holds nothing: give [left, top, right, bottom] in the photo's pixels, right of left and below top.`,
      { region: photo.region },
    )
  return { source: photo.source, region: [left, top, right, bottom] }
}

export type SceneViewPose =
  | {
      projection: 'perspective'
      position: [number, number, number]
      target: [number, number, number]
      fov: number
    }
  | {
      projection: 'orthographic'
      position: [number, number, number]
      target: [number, number, number]
      viewWidth: number
    }

/**
 * The picture's size, the most of each side: a shelf's books and a door's handles read. Vision
 * models scale a picture down past ~1568 px on its long side, so more costs bytes and nothing seen.
 */
export const VIEW_SIZE = { w: 1920, h: 1200 } as const
const ASPECT = VIEW_SIZE.w / VIEW_SIZE.h

/** A crop comes back at most this long on either host: the region as the photo has it, never larger than a view. */
export const PHOTO_CROP_LONGEST = VIEW_SIZE.w

/** A crop comes back at least this long, enlarged if smaller, so a small element's detail reads. */
export const PHOTO_CROP_SHORTEST_LONG_SIDE = 512

/** The size a crop of `width` × `height` pixels comes back at. */
export function photoCropSize(width: number, height: number) {
  const longest = Math.max(width, height)
  const scale =
    longest < PHOTO_CROP_SHORTEST_LONG_SIDE
      ? PHOTO_CROP_SHORTEST_LONG_SIDE / longest
      : Math.min(1, PHOTO_CROP_LONGEST / longest)
  return { width: Math.round(width * scale), height: Math.round(height * scale) }
}
const DEFAULT_FOV = 45
const DEFAULT_ELEVATION = 12
const MARGIN = 1.08

type Pt = [number, number]
type V3 = [number, number, number]

/** In plan, x runs east and z south: north is the plan's top edge. */
const COMPASS: Record<CompassSide, Pt> = {
  north: [0, -1],
  'north-east': [Math.SQRT1_2, -Math.SQRT1_2],
  east: [1, 0],
  'south-east': [Math.SQRT1_2, Math.SQRT1_2],
  south: [0, 1],
  'south-west': [-Math.SQRT1_2, Math.SQRT1_2],
  west: [-1, 0],
  'north-west': [-Math.SQRT1_2, -Math.SQRT1_2],
}

/** How far each street side turns from the street toward the street viewer's left, in degrees. */
const STREET_TURN: Record<StreetSide, number> = {
  street: 0,
  'street-left': 45,
  left: 90,
  'back-left': 135,
  back: 180,
  'back-right': -135,
  right: -90,
  'street-right': -45,
}

const isStreetSide = (side: SceneViewSide): side is StreetSide => Object.hasOwn(STREET_TURN, side)

/**
 * Where a street side stands in the plan, from the street of the house it looks at (core's
 * `buildingStreet`: the street its site records, else the house's own front). Standing in the
 * street facing the house you look along -toward, and in this frame (x east, z south, y up) your
 * left hand points along (-toward.z, toward.x): on a lot whose street is north, that is east.
 */
function streetDirection(
  nodes: Readonly<Record<string, AnyNode>>,
  side: StreetSide,
  lookedAt: AnyNode | undefined,
): Pt {
  const [fx, fz] = buildingStreet(nodes, framedBuilding(nodes, lookedAt)?.id)
  const turn = (STREET_TURN[side] * Math.PI) / 180
  // `+ 0` so a vector along an axis reads 0, not -0.
  return [
    fx * Math.cos(turn) - fz * Math.sin(turn) + 0,
    fz * Math.cos(turn) + fx * Math.sin(turn) + 0,
  ]
}

/**
 * The building a view is of: the one holding what it looks at (a target, an interior's floor),
 * else the scene's. Buildings on several sites each face their own street, so a street side then
 * needs the building as target.
 */
function framedBuilding(nodes: Readonly<Record<string, AnyNode>>, lookedAt: AnyNode | undefined) {
  if (lookedAt) return ancestry(nodes, lookedAt).find((node) => node?.type === 'building') ?? null
  const buildings = queryNodes(nodes, { type: 'building' })
  const sites = new Set(buildings.map((building) => building.parentId ?? null))
  if (sites.size > 1)
    refuse(
      'which_building',
      `The scene has buildings on ${sites.size} sites, each facing its own street: give the building as target.`,
      { buildings: buildings.map((building) => building.id) },
    )
  return buildings[0] ?? null
}

/**
 * The side an opening is seen from by default: its outside, when its wall knows it; else the
 * side it faces.
 */
function outsideSide(
  opening: AnyNode & { rotation?: number[] },
  wall: WallNode,
  yaw: number,
): CompassSide {
  const [nx, nz] = outwardOf(opening, wall, yaw)
  return (Object.keys(COMPASS) as (keyof typeof COMPASS)[]).reduce((best, side) =>
    COMPASS[side][0] * nx + COMPASS[side][1] * nz > COMPASS[best][0] * nx + COMPASS[best][1] * nz
      ? side
      : best,
  )
}

/**
 * The way an opening's wall faces outward, a unit vector in the site's plan (x, z), turned with
 * its building. The wall's +normal is perp(end - start) = (-dz, dx).
 */
function outwardOf(opening: AnyNode & { rotation?: number[] }, wall: WallNode, yaw: number): Pt {
  const [dx, dz] = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
  const facing = Math.abs(opening.rotation?.[1] ?? 0) > Math.PI / 2 ? -1 : 1
  const sign = resolveWallExteriorSide(wall) ?? facing
  const length = Math.hypot(dx, dz) || 1
  const [ux, uz] = [(-dz * sign) / length, (dx * sign) / length]
  // `+ 0` so a vector along an axis reads 0, not -0.
  return [ux * Math.cos(yaw) + uz * Math.sin(yaw) + 0, -ux * Math.sin(yaw) + uz * Math.cos(yaw) + 0]
}

/**
 * Which way a door or a window faces, outward, as a unit vector in the site's plan (x, z): what a
 * view of it is taken from, and what a camera that follows the build looks at it along. The same
 * for a wall with an exterior side: the way that side faces. Null for anything else, and for a wall
 * with no exterior side.
 */
export function sceneViewFacing(
  nodes: Readonly<Record<string, AnyNode>>,
  id: string,
): [number, number] | null {
  const opening = openingOf(nodes, nodes[id])
  if (opening)
    return outwardOf(opening.opening, opening.wall, standingOf(nodes, opening.wall.parentId).yaw)
  const wall = nodes[id]
  if (!isNativeWall(wall) || resolveWallExteriorSide(wall) === null) return null
  return outwardOf(wall, wall, standingOf(nodes, wall.parentId).yaw)
}

export function sceneViewBounds(
  nodes: Readonly<Record<string, AnyNode>>,
  targetId?: string,
  presentation?: SceneViewPresentation,
): SceneViewBox {
  const target = targetId ? nodes[targetId] : undefined
  if (targetId && !target) {
    const coordHint = /^\s*\[/.test(targetId)
      ? ' Pass world coordinates under camera: { position: [x, y, z], target: [x, y, z] } instead of top-level target.'
      : ''
    refuse('target_not_found', `Nothing to look at: ${targetId} is not in the scene.${coordHint}`, {
      target: targetId,
    })
  }
  const box = sceneBounds(nodes, target, presentation?.mode === 'exploded')
  if (!box)
    refuse(
      'nothing_to_view',
      target
        ? `${target.type} ${target.id} holds nothing built to look at: give a building, a level, a wall, a zone or what was placed.`
        : 'The scene has nothing built yet.',
      targetId ? { target: targetId } : {},
    )
  return box
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const unit = (a: V3): V3 => {
  const length = Math.hypot(...a) || 1
  return [a[0] / length, a[1] / length, a[2] / length]
}
const round = (value: number) => Math.round(value * 100) / 100

/** A viewpoint of the eye's own, the side it stands on a compass side, above, or a plan direction. */
export type SceneViewPoseInput = Pick<
  SceneViewInput,
  'position' | 'elevation' | 'eyeHeight' | 'fov' | 'projection'
> & { from?: CompassSide | 'above' | Pt }

/**
 * Where the eye stands: on the side asked (south-west by default), a few degrees up, far enough
 * that the whole target is in frame; or at a street-level height; or exactly where it is put.
 * The orthographic view looks square on and is as wide as the target seen from there.
 */
export function sceneViewPose(box: SceneViewBox, input: SceneViewPoseInput): SceneViewPose {
  const centre: V3 = [
    (box.min[0] + box.max[0]) / 2,
    (box.min[1] + box.max[1]) / 2,
    (box.min[2] + box.max[2]) / 2,
  ]
  const radius = Math.hypot(...sub(box.max, box.min)) / 2 || 1
  const side = input.from ?? 'south-west'
  const elevation =
    ((side === 'above' ? 89 : (input.elevation ?? DEFAULT_ELEVATION)) * Math.PI) / 180
  const [dx, dz] =
    side === 'above' ? COMPASS.south : typeof side === 'string' ? COMPASS[side] : side
  const direction: V3 = [Math.cos(elevation) * dx, Math.sin(elevation), Math.cos(elevation) * dz]
  const corners: V3[] = []
  for (const x of [box.min[0], box.max[0]])
    for (const y of [box.min[1], box.max[1]])
      for (const z of [box.min[2], box.max[2]]) corners.push([x, y, z])
  const placed = input.position as V3 | undefined

  if (input.projection === 'orthographic') {
    const position: V3 = placed ?? [
      centre[0] + direction[0] * radius * 4,
      centre[1] + direction[1] * radius * 4,
      centre[2] + direction[2] * radius * 4,
    ]
    const forward = unit(sub(centre, position))
    const right = unit(cross(forward, [0, 1, 0]))
    const up = cross(right, forward)
    let halfWidth = 0
    let halfHeight = 0
    for (const corner of corners) {
      const offset = sub(corner, centre)
      halfWidth = Math.max(halfWidth, Math.abs(dot(offset, right)))
      halfHeight = Math.max(halfHeight, Math.abs(dot(offset, up)))
    }
    return {
      projection: 'orthographic',
      position: position.map(round) as V3,
      target: centre,
      viewWidth: round(Math.max(halfWidth * 2, halfHeight * 2 * ASPECT) * MARGIN + 0.01),
    }
  }

  const fov = input.fov ?? DEFAULT_FOV
  if (placed) return { projection: 'perspective', position: placed, target: centre, fov }
  const vertical = (fov * Math.PI) / 180
  const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * ASPECT)
  const distance = (radius / Math.sin(Math.min(vertical, horizontal) / 2)) * MARGIN
  const position: V3 =
    input.eyeHeight === undefined
      ? [
          centre[0] + direction[0] * distance,
          centre[1] + direction[1] * distance,
          centre[2] + direction[2] * distance,
        ]
      : [centre[0] + dx * distance, input.eyeHeight, centre[2] + dz * distance]
  return {
    projection: 'perspective',
    position: (input.eyeHeight === undefined
      ? position.map(round)
      : [round(position[0]), input.eyeHeight, round(position[2])]) as V3,
    target: centre,
    fov,
  }
}

/** What a picture into a floor below grade shows over it, said so the agent describes it right. */
const BELOW_GRADE_NOTE =
  'The floor lies below grade: the ground over it is drawn as a faint veil, so its rooms show through it.'
const PARTLY_BELOW_GRADE_NOTE =
  'The floor lies partly below grade: the ground stands over part of it.'
const GROUND_IN_THE_WAY_NOTE =
  'Ground stands between this viewpoint and the building: where it would hide it, the ground is drawn as a faint veil; the rest of the ground is solid.'

const ROOM_EYE_NOTE = (name: string, whole: boolean) =>
  `The eye stands inside ${name} at a person's height, looking across it: ${
    whole
      ? 'its floor is whole, nothing cut, and its ceiling is in the picture.'
      : `the walls, openings and furniture of its floor are cut at ${INTERIOR_CUT_WORDS} of the storey's height and its ceiling is left out.`
  }`

/**
 * What a view comes with, on both surfaces: a picture to compare, not a measure; a floor below grade
 * is seen through the veiled ground. With the picture's `pose`, also the fact of ground standing
 * between that viewpoint and the building, veiled where it would hide it.
 */
export function sceneViewNote(
  nodes?: Readonly<Record<string, AnyNode>>,
  interior?: SceneViewInterior,
  pose?: SceneViewPose,
) {
  const notes = [
    'A picture to compare with the reference, not a measure: take sizes and counts from the tools.',
  ]
  if (nodes && interior) {
    const standing = levelGradeStanding(nodes as Record<AnyNodeId, AnyNode>, interior.levelId)
    if (standing === 'below-grade') notes.push(BELOW_GRADE_NOTE)
    if (standing === 'partly-below-grade') notes.push(PARTLY_BELOW_GRADE_NOTE)
  }
  if (nodes && pose) {
    const asNodes = nodes as Record<AnyNodeId, AnyNode>
    const box = interior
      ? levelGroundBox(asNodes, interior.levelId)
      : atGradeBuildingGroundBox(asNodes)
    if (
      box &&
      terrainBetweenEyeAndBox(
        asNodes,
        pose.position,
        box,
        interior ? undefined : { minBuriedFraction: 0.2 },
      )
    )
      notes.push(GROUND_IN_THE_WAY_NOTE)
  }
  const room = roomById(nodes, interior?.roomId)
  if (nodes && pose && room) {
    const { bounds } = sceneViewInterior(nodes, interior!.levelId, interior)
    const { outline, holes } = roomOnSite(nodes, room, bounds.min[1])
    const eye: Pt = [pose.position[0], pose.position[2]]
    if (
      pointInPolygon(eye, outline, false) &&
      !holes.some((hole) => pointInPolygon(eye, hole)) &&
      pose.position[1] >= bounds.min[1] &&
      pose.position[1] <= bounds.max[1]
    )
      notes.push(ROOM_EYE_NOTE(room.name || room.id, interior?.cutaway === false))
  }
  return notes.join(' ')
}

/** A picture of `w` × `h`, made smaller to `maxPx` on its longest side, `VIEW_MAX_PX` at most. */
function sized(w: number, h: number, maxPx = VIEW_MAX_PX): { w: number; h: number } {
  const scale = Math.min(1, maxPx / Math.max(w, h))
  return { w: Math.round(w * scale), h: Math.round(h * scale) }
}

/** The pose of a camera given whole: a photo's, or the person's own. */
function cameraPose(
  camera: Exclude<SceneViewInput['camera'], undefined>,
  current: SceneViewCurrentCamera | null | undefined,
): { pose: SceneViewPose; aspect: number } {
  if (camera !== 'current')
    return {
      pose: {
        projection: 'perspective',
        position: camera.position as V3,
        target: camera.target as V3,
        fov: camera.fov,
      },
      aspect: camera.aspect,
    }
  if (!current)
    refuse(
      'no_current_camera',
      "There is no view of the person's to look through here: give a side (from), a position or a photo's camera.",
    )
  const { position, target, aspect } = current
  return {
    pose:
      current.projection === 'orthographic' && current.viewWidth
        ? { projection: 'orthographic', position, target, viewWidth: current.viewWidth }
        : { projection: 'perspective', position, target, fov: current.fov ?? DEFAULT_FOV },
    aspect,
  }
}

/** How high a person's eyes stand above the floor: the eye of a room view, unless eyeHeight says. */
const ROOM_EYE_HEIGHT = 1.6
/** The field of view of a view from inside a room: wide, as a person takes a room in. */
const ROOM_FOV = 75
/** Height of the point a room view looks at: the middle of what stands in the room. */
const ROOM_AIM_HEIGHT = 1.0

/** What an interior asks for, checked: the floor it looks into, and the room it stands in if any. */
function interiorRequest(
  nodes: Readonly<Record<string, AnyNode>>,
  request: SceneViewInteriorInput,
): { interior: SceneViewInterior; room?: Extract<AnyNode, { type: 'zone' }> } {
  const { levelId, zoneId, isolate } = request
  const whole = request.cutaway === false ? { cutaway: false } : {}
  if (Boolean(levelId) === Boolean(zoneId))
    refuse(
      'interior_one_of',
      'interior takes a levelId (look into a floor) or a zoneId (stand inside a room), one of them.',
    )
  if (levelId) return { interior: { levelId, ...whole } }
  const zone = roomById(nodes, zoneId!)
  if (!zone)
    refuse(
      'interior_room_invalid',
      `An interior view of a room needs a zone id (get_zones lists them): ${zoneId} is none.`,
      { zoneId },
    )
  const level = levelById(nodes, zone.parentId)
  if (!level || zone.polygon.length < 3)
    refuse(
      'interior_room_invalid',
      `${zoneId} has no outline on a floor to stand in: give another room, or a levelId.`,
      { zoneId },
    )
  return {
    interior: {
      levelId: level.id,
      roomId: zone.id,
      ...(isolate ? { isolate: true } : {}),
      ...whole,
    },
    room: zone,
  }
}

/** A room's outline and holes on the site, and the box of its floor's height over its outline. */
function roomOnSite(
  nodes: Readonly<Record<string, AnyNode>>,
  room: Extract<AnyNode, { type: 'zone' }>,
  floorY: number,
) {
  const at = standingOf(nodes, room.parentId)
  const outline = (room.polygon as Pt[]).map((point) => onSite(point, at))
  const holes = (room.holes as Pt[][]).map((hole) => hole.map((point) => onSite(point, at)))
  const storey = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(room.parentId ?? '')
  const xs = outline.map((point) => point[0])
  const zs = outline.map((point) => point[1])
  const box: SceneViewBox = {
    min: [Math.min(...xs), floorY, Math.min(...zs)],
    max: [Math.max(...xs), floorY + (storey?.height ?? 3), Math.max(...zs)],
  }
  return { outline, holes, box }
}

/** How far a point stands from the nearest wall of an outline. */
function clearanceOf(outline: Pt[], point: Pt): number {
  return Math.min(
    ...outline.map((corner, i) =>
      distanceToSegment(point, corner, outline[(i + 1) % outline.length]!),
    ),
  )
}

/**
 * The point of a room farthest from its walls: the middle of an L as well as of a square, which
 * the corners' average is not.
 */
function roomMiddle(outline: Pt[], inRoom: (point: Pt) => boolean): Pt {
  const xs = outline.map((point) => point[0])
  const zs = outline.map((point) => point[1])
  const [minX, maxX] = [Math.min(...xs), Math.max(...xs)]
  const [minZ, maxZ] = [Math.min(...zs), Math.max(...zs)]
  let best: Pt = [(minX + maxX) / 2, (minZ + maxZ) / 2]
  let bestClearance = inRoom(best) ? clearanceOf(outline, best) : -1
  const steps = 24
  for (let i = 0; i <= steps; i++)
    for (let j = 0; j <= steps; j++) {
      const point: Pt = [minX + ((maxX - minX) * i) / steps, minZ + ((maxZ - minZ) * j) / steps]
      if (!inRoom(point)) continue
      const room = clearanceOf(outline, point)
      if (room > bestClearance) [best, bestClearance] = [point, room]
    }
  return best
}

/** How far the eye keeps from a tall piece, so it never stands inside one or against its face. */
const EYE_ITEM_CLEARANCE = 0.3

/**
 * The footprints, on the site and grown by EYE_ITEM_CLEARANCE, of what stands on a floor through a
 * person's eye height (a wardrobe, a fridge, a bookcase, a stair): an eye inside one, or just behind
 * one, sees a single flat panel. A bed or a counter under the eye does not block it. Pieces hosted
 * by a wall or hung from a ceiling keep their own frames and are not read.
 */
function eyeObstacles(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
  eyeHeight: number,
): Pt[][] {
  const items = queryNodes(nodes, { type: 'item' })
  const level = nodes[levelId as AnyNodeId]
  // An item stands on the level through other items only: what the walk below can reach.
  const byId = new Map<string, AnyNode>(
    [...items, ...(level ? [level] : [])].map((node) => [node.id, node]),
  )
  const at = standingOf(nodes, levelId)
  const m = EYE_ITEM_CLEARANCE
  return [...queryNodes(nodes, { type: 'stair', parentId: levelId }), ...items].flatMap((node) => {
    let box: { minX: number; maxX: number; minZ: number; maxZ: number } | null = null
    if (isNativeStair(node)) box = stairFootprintAABB(node, nodes)
    else if (node.type === 'item') {
      const seen = new Set<string>([node.id])
      let parent = byId.get(node.parentId ?? '')
      while (parent?.type === 'item' && !seen.has(parent.id)) {
        seen.add(parent.id)
        parent = byId.get(parent.parentId ?? '')
      }
      if (parent?.id !== levelId) return []
      const height = itemLevelHeightRange(node, byId)
      if (!height || height.max < eyeHeight - 0.4 || height.min > eyeHeight + 0.2) return []
      box = itemPlanAabbInLevel(node, byId)
    }
    if (!box) return []
    return [
      (
        [
          [box.minX - m, box.minZ - m],
          [box.maxX + m, box.minZ - m],
          [box.maxX + m, box.maxZ + m],
          [box.minX - m, box.maxZ + m],
        ] as Pt[]
      ).map((corner) => onSite(corner, at)),
    ]
  })
}

/** How far ahead the eye's line toward what it looks at must clear every tall piece. */
const EYE_SIGHT_REACH = 2

/**
 * A person standing in a room, looking across it: the eye a step in from the corner farthest from
 * what it looks at (or, given a side, from the corner on that side), at eye height, aimed at the
 * room's middle or at the target. A step that lands in a tall piece (`blocked`) goes further in,
 * else another corner is taken; a corner whose first EYE_SIGHT_REACH metres toward what it looks at
 * cross one is taken only when no other sees past them. Everything is on the site, in metres.
 */
function roomEyeView(
  outline: Pt[],
  holes: Pt[][],
  floorY: number,
  {
    aim,
    side,
    eyeHeight = ROOM_EYE_HEIGHT,
    fov = ROOM_FOV,
    blocked = [],
  }: { aim?: V3; side?: Pt; eyeHeight?: number; fov?: number; blocked?: Pt[][] },
): SceneViewPose {
  const inRoom = (point: Pt) =>
    pointInPolygon(point, outline, false) && !holes.some((hole) => pointInPolygon(point, hole))
  const clear = (point: Pt) => !blocked.some((footprint) => pointInPolygon(point, footprint))
  const distance = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1])
  const middle = roomMiddle(outline, inRoom)
  const looksAt: Pt = aim ? [aim[0], aim[2]] : middle
  const seesPast = (point: Pt) => {
    const reach = Math.min(EYE_SIGHT_REACH, distance(point, looksAt))
    const length = distance(point, looksAt) || 1
    for (let r = 0.1; r <= reach; r += 0.1) {
      const t = r / length
      if (!clear([point[0] + (looksAt[0] - point[0]) * t, point[1] + (looksAt[1] - point[1]) * t]))
        return false
    }
    return true
  }
  const stand = (sighted: boolean) => {
    let found: Pt | undefined
    let bestScore = Number.NEGATIVE_INFINITY
    for (const corner of outline) {
      const toMiddle = distance(corner, middle) || 1
      const inward: Pt = [(middle[0] - corner[0]) / toMiddle, (middle[1] - corner[1]) / toMiddle]
      // A step in from the corner, further in a room too narrow to hold the first.
      const standing = [0.6, 1, 1.6, 2.2, 3]
        .filter((step) => step <= toMiddle * 0.8)
        .map((step): Pt => [corner[0] + inward[0] * step, corner[1] + inward[1] * step])
        .find(
          (point) =>
            inRoom(point) &&
            clearanceOf(outline, point) >= 0.25 &&
            clear(point) &&
            (!sighted || seesPast(point)),
        )
      if (!standing) continue
      const score = side
        ? ((corner[0] - middle[0]) * side[0] + (corner[1] - middle[1]) * side[1]) / toMiddle
        : distance(standing, looksAt)
      if (score > bestScore) [found, bestScore] = [standing, score]
    }
    return found
  }
  const eye = stand(true) ?? stand(false)
  if (!eye) {
    // A room too small for a corner to stand in: from its middle, toward its farthest corner.
    const far = outline.reduce((a, b) => (distance(b, middle) > distance(a, middle) ? b : a))
    return {
      projection: 'perspective',
      position: [round(middle[0]), round(floorY + eyeHeight), round(middle[1])],
      target: [round(far[0]), round(floorY + ROOM_AIM_HEIGHT), round(far[1])],
      fov,
    }
  }
  if (aim)
    return {
      projection: 'perspective',
      position: [round(eye[0]), round(floorY + eyeHeight), round(eye[1])],
      target: [round(aim[0]), round(aim[1]), round(aim[2])],
      fov,
    }
  // Across the room: the far end of the line from the eye through the room's middle, so the eye
  // looks level at a wall and not down at the floor a step away.
  const length = distance(eye, middle) || 1
  const along: Pt = [(middle[0] - eye[0]) / length, (middle[1] - eye[1]) / length]
  let far: Pt = middle
  for (let reach = length; reach < 100; reach += 0.1) {
    const point: Pt = [eye[0] + along[0] * reach, eye[1] + along[1] * reach]
    if (!inRoom(point)) break
    far = point
  }
  return {
    projection: 'perspective',
    position: [round(eye[0]), round(floorY + eyeHeight), round(eye[1])],
    target: [round(far[0]), round(floorY + ROOM_AIM_HEIGHT), round(far[1])],
    fov,
  }
}

/**
 * A level below grade on all of its footprint is seen from inside: from outside, the ground
 * covers it. One only partly below grade keeps its outside view — the ground in the way is
 * veiled in the picture instead.
 */
function belowGradeInterior(
  nodes: Readonly<Record<string, AnyNode>>,
  target: AnyNode | undefined,
): SceneViewInterior | undefined {
  return target?.type === 'level' &&
    levelGradeStanding(nodes as Record<AnyNodeId, AnyNode>, target.id) === 'below-grade'
    ? { levelId: target.id }
    : undefined
}

/**
 * The view to render, its size and its light: through a camera given whole (a photo's, at the
 * photo's aspect so the two lay one beside the other, or the person's own, which the host passes
 * as `currentCamera`); else framing the target at the standard size, from a compass side or a side
 * of the street the site records.
 */
export function sceneViewPlan(
  nodes: Readonly<Record<string, AnyNode>>,
  input: SceneViewInput,
  { currentCamera }: { currentCamera?: SceneViewCurrentCamera | null } = {},
): {
  pose: SceneViewPose
  size: { w: number; h: number }
  crop?: SceneViewCrop
  interior?: SceneViewInterior
  presentation?: SceneViewPresentation
  lighting?: SceneViewLighting
} {
  const { camera } = input
  const presentation = input.presentation
  if (presentation && input.interior)
    refuse('presentation_and_interior', 'Choose a level presentation or a clipped interior view.')
  const solo = sceneViewPresentationLevel(nodes, presentation)
  if (solo) {
    if (input.target && !nodes[input.target])
      refuse('target_not_found', 'The target is not in the scene.', { target: input.target })
    if (input.target && !ancestry(nodes, nodes[input.target]!).some((node) => node.id === solo.id))
      refuse('presentation_target_elsewhere', 'The target must belong to the soloed level.', {
        target: input.target,
        levelId: solo.id,
      })
  }
  const crop = cropOf(input.photo)
  const target = input.target ? nodes[input.target] : undefined
  const requested = input.interior ? interiorRequest(nodes, input.interior) : undefined
  const room = requested?.room
  // A level below grade is looked into when none is asked for: from outside, the ground covers it.
  const interior = requested?.interior ?? belowGradeInterior(nodes, target)
  const inside = interior && sceneViewInterior(nodes, interior.levelId, interior)
  const lighting = input.lighting === 'current' ? undefined : input.lighting
  const extras = {
    ...(crop ? { crop } : {}),
    ...(interior ? { interior } : {}),
    ...(presentation ? { presentation } : {}),
    ...(lighting ? { lighting } : {}),
  }
  // An interior view shows this floor alone, without its roofs and ceilings: a target left out of
  // the picture would frame nothing shown.
  if (interior && inside && target) {
    const chain = ancestry(nodes, target)
    const left = chain.find((node) => inside.hiddenIds.includes(node.id))
    if (left || !chain.some((node) => node.id === interior.levelId))
      refuse(
        'interior_target_elsewhere',
        left && left.type !== 'level'
          ? `${target.type} ${target.id} is left out of an interior view, as the floor's roofs and ceilings are: target something on the floor you look inside.`
          : `${target.type} ${target.id} is not on ${interior.levelId}: target something on the floor you look inside.`,
        { target: target.id, levelId: interior.levelId },
      )
  }
  if (camera) {
    const own = (
      ['from', 'position', 'elevation', 'eyeHeight', 'fov', 'projection'] as const
    ).filter((key) => input[key] !== undefined)
    if (own.length)
      refuse(
        'camera_and_viewpoint',
        `Give a camera or a viewpoint of your own, not both (${own.join(', ')}).`,
        { fields: own },
      )
    const { pose, aspect } = cameraPose(camera, currentCamera)
    return { pose, size: sized(VIEW_SIZE.w, VIEW_SIZE.w / aspect, input.maxPx), ...extras }
  }
  const opening = openingOf(nodes, target)
  const side = input.from
  const from = side
    ? isStreetSide(side)
      ? streetDirection(nodes, side, target ?? solo ?? (interior && nodes[interior.levelId]))
      : side
    : opening && !input.position
      ? outsideSide(opening.opening, opening.wall, standingOf(nodes, opening.wall.parentId).yaw)
      : undefined
  // Inside a floor, the eye looks down into it over the cut walls.
  const lookDown = inside && input.elevation === undefined && input.eyeHeight === undefined
  const { position, elevation, eyeHeight, fov, projection } = input
  const placedRoom = room && inside && roomOnSite(nodes, room, inside.bounds.min[1])
  // A room is looked at from inside, a person's height up, unless the eye is put (position) or
  // lifted over it (elevation, from above, orthographic): then it is the cut room from outside.
  if (
    placedRoom &&
    position === undefined &&
    elevation === undefined &&
    side !== 'above' &&
    projection !== 'orthographic'
  ) {
    const aimBox = input.target ? sceneViewBounds(nodes, input.target) : undefined
    return {
      pose: roomEyeView(placedRoom.outline, placedRoom.holes, inside.bounds.min[1], {
        aim: aimBox && [
          (aimBox.min[0] + aimBox.max[0]) / 2,
          (aimBox.min[1] + aimBox.max[1]) / 2,
          (aimBox.min[2] + aimBox.max[2]) / 2,
        ],
        side: typeof from === 'string' ? (from === 'above' ? undefined : COMPASS[from]) : from,
        eyeHeight,
        fov,
        blocked: eyeObstacles(nodes, room.parentId!, eyeHeight ?? ROOM_EYE_HEIGHT),
      }),
      size: sized(VIEW_SIZE.w, VIEW_SIZE.h, input.maxPx),
      ...extras,
    }
  }
  return {
    pose: sceneViewPose(
      input.target || !inside
        ? sceneViewBounds(nodes, input.target ?? solo?.id, presentation)
        : interior?.isolate
          ? inside.bounds
          : placedRoom
            ? placedRoom.box
            : inside.bounds,
      {
        position,
        elevation: lookDown ? INTERIOR_ELEVATION : elevation,
        eyeHeight,
        fov,
        projection,
        from,
      },
    ),
    size: sized(VIEW_SIZE.w, VIEW_SIZE.h, input.maxPx),
    ...extras,
  }
}
