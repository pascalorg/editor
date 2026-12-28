import { queryWalls } from '../runtime/node-queries'
import type {
  AnyNode,
  CompiledGeometryScript,
  DoorNode,
  WallFaceScript,
  WallNode,
  WindowNode,
} from '../schema'
import { hasNativeTrait, isNativeWall } from '../schema/element-base-kinds'
import type { WallFace } from '../schema/nodes/wall'
import { getWallTopOver } from '../services/storey'
import type { WallSlabSupport } from '../systems/slab/slab-support'
import { getWallCurveLength, isCurvedWall } from '../systems/wall/wall-curve'
import { parseWallPaintRole } from '../systems/wall/wall-finish'
import { calculateWallMiters, getWallThickness } from '../systems/wall/wall-footprint'
import { getWallLocalFaceZ } from '../systems/wall/wall-frame'
import { getWallMiterBoundaryPoints, type WallMiterData } from '../systems/wall/wall-mitering'
import { isFloorAnchoredOpening } from './floor-opening-footprints'
import { scriptSource } from './geometry-script-node'
import { getOpeningFloorDatum, wallSupportForNodes } from './opening-floor-datum'
import { scriptInputsKey } from './script-inputs-key'

type SceneNodes = Readonly<Record<string, AnyNode>>

/** A rectangle on a wall face, in the face's frame and metres. */
export type WallFaceRect = { x0: number; y0: number; x1: number; y1: number }

/**
 * What a wall face's script is built for, in the face's frame and metres: x along the wall from
 * its start, y up from the face's base (its lowest floor), z out of the face. `outline` is the
 * face's rectangle (its mitred ends, up to the wall's top or the script's `toHeight`); `holes` the
 * doors and windows cutting it, clipped to it (a door from the floor under it, a window from its
 * sill); `base` the face's floor from end to end as `[x, y]` points (one level run on a flat floor,
 * a jump where a raised room meets it); `thickness` the wall's. The build stays in this frame.
 */
export type WallFaceScriptInputs = {
  outline: WallFaceRect
  holes: WallFaceRect[]
  base: [number, number][]
  thickness: number
}

/** The part of a face a script builds: `u0`–`u1` along the wall, up to `toHeight` (each absent: to that edge). */
export type WallFaceScriptExtent = { toHeight?: number; u0?: number; u1?: number }

const EPS = 1e-6
const round = (value: number) => Math.round(value * 1e4) / 1e4

/** How far the face's frame stands above the wall's own origin: its lowest floor, wall-local. */
export function wallFaceBaseOffset(support: WallSlabSupport, face: WallFace): number {
  const runs = support.faceDatum[face]
  if (!runs.length) return 0
  const lowest = Math.min(
    ...runs.map((run) => Math.min(run.elevation, run.endElevation ?? run.elevation)),
  )
  return lowest - support.elevation
}

const mitersByNodes = new WeakMap<SceneNodes, Map<string, WallMiterData>>()

function levelMiters(nodes: SceneNodes, levelId: string): WallMiterData {
  let levels = mitersByNodes.get(nodes)
  if (!levels) {
    levels = new Map()
    mitersByNodes.set(nodes, levels)
  }
  let miters = levels.get(levelId)
  if (!miters) {
    const walls = queryWalls(nodes, levelId).sort((a, b) => a.id.localeCompare(b.id))
    miters = calculateWallMiters(walls)
    levels.set(levelId, miters)
  }
  return miters
}

type FaceFrame = {
  wall: WallNode
  length: number
  support: WallSlabSupport
  /** The frame's origin above the wall's own, wall-local metres. */
  offset: number
  /** The face's mitred ends along the wall. */
  x0: number
  x1: number
  /** The wall's top in the face's frame. */
  top: number
}

/**
 * A wall whose faces a script can build on: straight, not a curtain wall or a railing (neither has
 * faces), standing on a level.
 */
function scriptableWall(nodes: SceneNodes, wallId: string): WallNode | null {
  const wall = nodes[wallId]
  if (!isNativeWall(wall) || !wall.parentId) return null
  if (wall.wallType === 'curtain' || wall.wallType === 'railing' || isCurvedWall(wall)) return null
  return Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]) < EPS ? null : wall
}

function faceFrame(nodes: SceneNodes, wallId: string, face: WallFace): FaceFrame | null {
  const wall = scriptableWall(nodes, wallId)
  if (!wall?.parentId) return null
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz)
  const support = wallSupportForNodes(wall, nodes)
  const offset = wallFaceBaseOffset(support, face)
  const top =
    getWallTopOver(
      wall,
      wall.parentId,
      nodes as Record<string, AnyNode>,
      support.elevation,
      0,
      getWallCurveLength(wall),
    ) -
    support.elevation -
    offset
  const station = (point: { x: number; y: number }) =>
    ((point.x - wall.start[0]) * dx + (point.y - wall.start[1]) * dz) / length
  const ends = getWallMiterBoundaryPoints(wall, levelMiters(nodes, wall.parentId))
  const x0 = ends ? station(face === 'a' ? ends.startLeft : ends.startRight) : 0
  const x1 = ends ? station(face === 'a' ? ends.endLeft : ends.endRight) : length
  if (top <= EPS || x1 - x0 <= EPS) return null
  return { wall, length, support, offset, x0, x1, top }
}

/** The face's floor as `[x, y]` points from `x0` to `x1`, in the face's frame. */
function faceBase(frame: FaceFrame, face: WallFace): [number, number][] {
  const { support, length, offset, x0, x1 } = frame
  const runs = [...support.faceDatum[face]].sort((a, b) => a.start - b.start)
  const points: [number, number][] = runs.length
    ? runs.flatMap((run): [number, number][] => [
        [run.start * length, run.elevation - support.elevation - offset],
        [run.end * length, (run.endElevation ?? run.elevation) - support.elevation - offset],
      ])
    : [
        [0, 0],
        [length, 0],
      ]
  const yAt = (x: number) => {
    if (x <= points[0]![0]) return points[0]![1]
    for (let index = 1; index < points.length; index += 1) {
      const [ax, ay] = points[index - 1]!
      const [bx, by] = points[index]!
      if (x <= bx) return bx - ax < EPS ? by : ay + ((x - ax) / (bx - ax)) * (by - ay)
    }
    return points[points.length - 1]![1]
  }
  const kept: [number, number][] = [
    [x0, yAt(x0)],
    ...points.filter(([x]) => x > x0 + EPS && x < x1 - EPS),
    [x1, yAt(x1)],
  ]
  const base = kept.map(([x, y]): [number, number] => [round(x), round(y)])
  // A point on the straight line between its neighbours (a run's end where the next runs on
  // level) says nothing; a jump (two points at one x) or a bend stays.
  const simplified: [number, number][] = []
  for (const point of base) {
    const previous = simplified[simplified.length - 1]
    if (previous && previous[0] === point[0] && previous[1] === point[1]) continue
    const before = simplified[simplified.length - 2]
    if (
      before &&
      previous &&
      before[0] < previous[0] &&
      previous[0] < point[0] &&
      Math.abs(
        (previous[0] - before[0]) * (point[1] - before[1]) -
          (previous[1] - before[1]) * (point[0] - before[0]),
      ) < EPS
    )
      simplified.pop()
    simplified.push(point)
  }
  return simplified
}

/** The lowest point of `base` over `[x0, x1]`. */
function baseLowUnder(base: [number, number][], x0: number, x1: number): number {
  let low = Number.POSITIVE_INFINITY
  for (let index = 1; index < base.length; index += 1) {
    const [ax, ay] = base[index - 1]!
    const [bx, by] = base[index]!
    if (bx < x0 || ax > x1) continue
    const at = (x: number) =>
      bx - ax < EPS ? Math.min(ay, by) : ay + ((x - ax) / (bx - ax)) * (by - ay)
    low = Math.min(low, at(Math.max(ax, x0)), at(Math.min(bx, x1)))
  }
  return Number.isFinite(low) ? low : 0
}

/**
 * The face a script builds on, or null when it has none: a curved or curtain wall, a wall with no
 * level, or a face with no height above its floor.
 */
export function wallFaceScriptInputs(
  nodes: SceneNodes,
  wallId: string,
  face: WallFace,
  extent: WallFaceScriptExtent = {},
): WallFaceScriptInputs | null {
  const whole = faceFrame(nodes, wallId, face)
  if (!whole) return null
  const { toHeight, u0, u1 } = extent
  const frame = {
    ...whole,
    x0: Math.max(whole.x0, u0 ?? whole.x0),
    x1: Math.min(whole.x1, u1 ?? whole.x1),
  }
  if (frame.x1 - frame.x0 <= EPS) return null
  const { wall, support, offset, x0, x1, top } = frame
  const outline = {
    x0: round(x0),
    y0: 0,
    x1: round(x1),
    y1: round(toHeight === undefined ? top : Math.min(toHeight, top)),
  }
  const base = faceBase(frame, face)
  const holes = (wall.children ?? []).flatMap((childId) => {
    const opening = nodes[childId]
    if (!hasNativeTrait(opening, 'wallCut')) return []
    const { position, width, height } = opening as DoorNode | WindowNode
    const centre =
      getOpeningFloorDatum(wall, opening, nodes, support) - support.elevation - offset + position[1]
    const left = position[0] - width / 2
    const right = position[0] + width / 2
    const bottom = isFloorAnchoredOpening(opening)
      ? Math.min(centre - height / 2, baseLowUnder(base, left, right))
      : centre - height / 2
    const hole = {
      x0: round(Math.max(left, outline.x0)),
      y0: round(Math.max(bottom, outline.y0)),
      x1: round(Math.min(right, outline.x1)),
      y1: round(Math.min(centre + height / 2, outline.y1)),
    }
    return hole.x1 - hole.x0 > EPS && hole.y1 - hole.y0 > EPS ? [hole] : []
  })
  holes.sort((a, b) => a.x0 - b.x0 || a.y0 - b.y0)
  return { outline, holes, base, thickness: round(getWallThickness(wall)) }
}

/** The key a face script keeps of the face it was built for (`WallFaceScript.inputs`). */
export function wallFaceScriptInputsKey(inputs: WallFaceScriptInputs): string {
  return scriptInputsKey(
    JSON.stringify([inputs.outline, inputs.holes, inputs.base, inputs.thickness]),
  )
}

/** A compile as the wall keeps it on a face: its script source, its face's key, its extent. */
export function wallFaceScriptRecord(
  compiled: CompiledGeometryScript,
  inputs: WallFaceScriptInputs,
  { toHeight, u0, u1 }: WallFaceScriptExtent,
  previous?: WallFaceScript,
): WallFaceScript {
  return {
    ...scriptSource(compiled, {}, previous),
    inputs: wallFaceScriptInputsKey(inputs),
    ...(toHeight === undefined ? {} : { toHeight }),
    ...(u0 === undefined ? {} : { u0 }),
    ...(u1 === undefined ? {} : { u1 }),
  }
}

/** Whether a face script builds only part of its face along the wall (a room's stretch). */
export function isPartialWallFaceScript(script: WallFaceScript): boolean {
  return script.u0 !== undefined || script.u1 !== undefined
}

/** Over the face, so the face's own finish never shows through the tiles. */
const WALL_FACE_SCRIPT_PROUD = 0.001

/**
 * Where a face's build goes in the wall's local frame (x along the wall from its start, z toward
 * face a): its frame's origin at the face's base, 1 mm proud of the face. Face b's frame has z out
 * of face b, so the build is mirrored through the wall (`scale` z −1; three.js flips the winding of
 * a mirrored mesh) and its x still runs from the wall's start. Null when the face has no frame.
 */
export function wallFaceScriptPlacement(
  nodes: SceneNodes,
  wallId: string,
  face: WallFace,
): { position: [number, number, number]; scale: [number, number, number] } | null {
  const wall = scriptableWall(nodes, wallId)
  if (!wall) return null
  const out = face === 'a' ? 1 : -1
  return {
    position: [
      0,
      wallFaceBaseOffset(wallSupportForNodes(wall, nodes), face),
      getWallLocalFaceZ(wall, face) + out * WALL_FACE_SCRIPT_PROUD,
    ],
    scale: [1, 1, out],
  }
}

/**
 * Where a face's skirting gives way to its script, as it does at a door: the build's span along
 * the wall when the build comes down into the skirting's band (its bottom below `bandTop`, in the
 * face's frame), else null. The script wins visually where it covers the band; a splashback above
 * the skirting leaves it whole.
 */
export function wallFaceScriptSkirtingGap(
  script: WallFaceScript,
  bandTop: number,
): [number, number] | null {
  const { min, max } = script.manifest.bounds
  if (min[1] >= bandTop - EPS) return null
  return [
    Math.max(min[0], script.u0 ?? Number.NEGATIVE_INFINITY),
    Math.min(max[0], script.u1 ?? Number.POSITIVE_INFINITY),
  ]
}

/**
 * What only the preview of an edit says of a wall, never stored: how many metres along it the start
 * is that its finishes were built from. By the walls the edit changes: a stretch keeps them where
 * they stood, and a wall across those it copies wears them from its own start on.
 */
export function heldFinishFrom(
  wall: WallNode,
  changed: readonly WallNode[],
): { finishFrom?: number } {
  const run = ({ start, end }: WallNode) => {
    const [x, z] = [end[0] - start[0], end[1] - start[1]]
    const length = Math.hypot(x, z)
    return { length, x: x / length, z: z / length }
  }
  const script = wall.finishScripts?.a ?? wall.finishScripts?.b
  if (!script) return {}
  const now = run(wall)
  const own = changed.find(({ id }) => id === wall.id)
  if (own && Math.abs(run(own).length - now.length) < EPS) return {}
  const wore = ({ finishScripts }: WallNode) =>
    (finishScripts?.a ?? finishScripts?.b)?.artifact === script.artifact
  for (const was of changed.filter(wore)) {
    const { length, x, z } = run(was)
    const from = (was.start[0] - wall.start[0]) * now.x + (was.start[1] - wall.start[1]) * now.z
    if (now.x * x + now.z * z > 1 - EPS && from < now.length - EPS && from + length > EPS)
      return Math.abs(from) > EPS ? { finishFrom: from } : {}
  }
  if (own || !changed.some(wore)) return {}
  return { finishFrom: -script.manifest.bounds.min[0] - getWallThickness(wall) }
}

/**
 * Where a face's build is drawn, in the face's frame: once the face is no longer the one it was
 * built for, only `on` what is left of that face, until the script runs again. `shift` is how far
 * along the wall the start is that it was built from, where an edit in hand says so (`from`).
 */
export function wallFaceScriptStretch(
  nodes: SceneNodes,
  wallId: string,
  face: WallFace,
  from = 0,
): { shift: number; on?: WallFaceRect[] } | null {
  const wall = scriptableWall(nodes, wallId)
  const script = wall?.finishScripts?.[face]
  const inputs = script && wallFaceScriptInputs(nodes, wallId, face, script)
  if (!inputs) return null
  if (wallFaceScriptInputsKey(inputs) === script.inputs) return { shift: 0 }
  // A stretch is stored by its distance from the wall's start, and goes with that.
  const shift = isPartialWallFaceScript(script) ? 0 : from
  const { outline, holes } = inputs
  const edges = [outline, ...holes].flatMap(({ x0, x1 }) => [x0, x1]).sort((a, b) => a - b)
  const on = edges.slice(1).flatMap((x1, index) => {
    const x0 = edges[index]!
    if (x1 - x0 <= EPS) return []
    const free: WallFaceRect[] = []
    let from = outline.y0
    for (const hole of holes
      .filter((hole) => hole.x0 < x1 - EPS && hole.x1 > x0 + EPS)
      .sort((a, b) => a.y0 - b.y0)) {
      if (hole.y0 - from > EPS) free.push({ x0, x1, y0: from, y1: hole.y0 })
      from = Math.max(from, hole.y1)
    }
    if (outline.y1 - from > EPS) free.push({ x0, x1, y0: from, y1: outline.y1 })
    return free
  })
  return { shift, on }
}

export type WallFacePaintRefusal = {
  status: 'refused'
  code: 'wall-face-built-by-script'
  message: string
}

/**
 * Why a paint on a wall's `role` is refused: it lands on a face (the face itself, a region of it,
 * the room's finish on it) that a script builds to the top, and the script owns its colours. A
 * script stopping at `toHeight`, or building one stretch of its face, leaves the face paintable:
 * the paint shows above it or beside it.
 */
export function wallFaceScriptPaintRefusal(
  wall: AnyNode | undefined,
  role: string,
): WallFacePaintRefusal | undefined {
  if (!isNativeWall(wall)) return
  const parsed = parseWallPaintRole(role, (slotId) => slotId === 'a' || slotId === 'b')
  const face =
    parsed?.kind === 'slot'
      ? (parsed.slotId as WallFace)
      : parsed?.kind === 'room-face'
        ? parsed.face
        : parsed?.kind === 'region'
          ? wall.faceRegions?.find((region) => region.id === parsed.regionId)?.face
          : undefined
  const script = face && wall.finishScripts?.[face]
  if (!face || !script || script.toHeight !== undefined || isPartialWallFaceScript(script)) return
  return {
    status: 'refused',
    code: 'wall-face-built-by-script',
    message: `${wall.name?.trim() || 'This wall'}'s side ${face.toUpperCase()} is built by a script, which owns its colours. Remove the script to paint that side.`,
  }
}
