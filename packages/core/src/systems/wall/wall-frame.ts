import type { SceneNodes } from '../../lib/structure-kernel'
import { isNativeWall } from '../../schema/element-base-kinds'
import type { ItemNode } from '../../schema/nodes/item'
import type { WallNode, WallTrimConfig } from '../../schema/nodes/wall'
import type { AnyNode } from '../../schema/types'
import { getWallArcData, isCurvedWall } from './wall-curve'
import type { Point2D } from './wall-mitering'
import { getWallBodyCenterOffset, getWallFaceOffsets, type WallJustification } from './wall-offsets'
import { reverseWallTop } from './wall-top'

export {
  getWallBodyCenterOffset,
  getWallFaceOffsets,
  type WallFaceOffsets,
  type WallJustification,
} from './wall-offsets'

type WallFrame = Pick<WallNode, 'thickness' | 'justification'>
type WallLine = WallFrame & Pick<WallNode, 'start' | 'end'>

function offsetLine(wall: WallLine, offset: number): { start: Point2D; end: Point2D } {
  const start = { x: wall.start[0], y: wall.start[1] }
  const end = { x: wall.end[0], y: wall.end[1] }
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.hypot(dx, dy)
  if (offset === 0 || length < 1e-9) return { start, end }
  const nx = (-dy / length) * offset
  const ny = (dx / length) * offset
  return {
    start: { x: start.x + nx, y: start.y + ny },
    end: { x: end.x + nx, y: end.y + ny },
  }
}

export function getWallBodyLine(wall: WallLine): { start: Point2D; end: Point2D } {
  return offsetLine(wall, getWallBodyCenterOffset(wall))
}

export function getWallFaceLine(
  wall: WallLine,
  face: WallJustification,
): { start: Point2D; end: Point2D } {
  return offsetLine(wall, getWallFaceOffsets(wall)[face])
}

export function getWallLocalFaceZ(wall: WallFrame, face: WallJustification): number {
  // The viewer rotates XZ by -atan2(dy, dx), mapping the left normal to +z.
  return getWallFaceOffsets(wall)[face]
}

/**
 * The local z the viewer seats a wall-mounted item at in its host's frame, or null when the host
 * leaves the stored `position[2]` alone. A wall item stands that far off the wall body's mid-plane;
 * a wall-side item sits on the face it hangs from (`side`), of a wall or a roof segment's wall,
 * whose face frame shares the wall's mid-plane convention.
 */
export function getWallMountedItemZ(
  item: Pick<ItemNode, 'asset' | 'position' | 'side' | 'surfaceBinding'>,
  host: AnyNode | null | undefined,
): number | null {
  if (item.asset.attachTo === 'wall') {
    return isNativeWall(host) ? item.position[2] + getWallBodyCenterOffset(host) : null
  }
  if (item.asset.attachTo !== 'wall-side') return null
  const face = item.side === 'front' ? 'a' : 'b'
  if (isNativeWall(host))
    // The face of a curved wall is at another place in its frame all along it; a binding knows where.
    return item.surfaceBinding && isCurvedWall(host) ? null : getWallLocalFaceZ(host, face)
  if (host?.type === 'roof-segment') {
    return getWallLocalFaceZ({ thickness: host.wallThickness }, face)
  }
  return null
}

/**
 * Which physical face a point on the wall mesh lies on, from wall-local
 * coordinates (x along the chord, z toward its left) — never from the material
 * a face happens to draw with. Curved walls use the arc's own frame, so a point
 * near an arc end is judged against the curve, not the chord. Returns null for
 * caps and tops (the surface normal is not across the wall) and for points too
 * close to the body centre to call.
 */
export function getWallFaceAtLocalPoint(
  wall: WallLine & Pick<WallNode, 'curveOffset'>,
  localPosition: readonly [number, number, number],
  localNormal?: readonly [number, number, number],
): WallJustification | null {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz)
  if (length < 1e-9) return null
  const tangent = { x: dx / length, y: dz / length }
  const left = { x: -tangent.y, y: tangent.x }
  const toWorld = (x: number, z: number) => ({
    x: tangent.x * x + left.x * z,
    y: tangent.y * x + left.y * z,
  })
  const [localX, , localZ] = localPosition
  let across = localZ
  let faceNormal = left
  const arc = getWallArcData(wall)
  if (arc) {
    const offset = toWorld(localX, localZ)
    const px = wall.start[0] + offset.x - arc.center.x
    const py = wall.start[1] + offset.y - arc.center.y
    const radius = Math.hypot(px, py)
    if (radius < 1e-9) return null
    // Left of a counter-clockwise arc points at its centre.
    const inward = arc.direction > 0
    across = inward ? arc.radius - radius : radius - arc.radius
    faceNormal = inward ? { x: -px / radius, y: -py / radius } : { x: px / radius, y: py / radius }
  }
  if (localNormal) {
    const normal = toWorld(localNormal[0], localNormal[2])
    if (Math.abs(normal.x * faceNormal.x + normal.y * faceNormal.y) < 0.65) return null
  }
  const fromCentre = across - getWallBodyCenterOffset(wall)
  const thickness = wall.thickness ?? 0.1
  if (Math.abs(fromCentre) < Math.max(thickness * 0.2, 0.01)) return null
  return fromCentre >= 0 ? 'a' : 'b'
}

export function faceOnLine(wall: Pick<WallNode, 'justification'>): 'a' | 'b' | 'center' {
  return wall.justification === 'a' ? 'b' : wall.justification === 'b' ? 'a' : 'center'
}

export function justificationForFaceOnLine(
  face: 'a' | 'b' | 'center',
): WallJustification | undefined {
  return face === 'a' ? 'b' : face === 'b' ? 'a' : undefined
}

export function buildWallJustificationPatch(
  justification: WallJustification | undefined,
): Pick<WallNode, 'justification'> {
  return { justification }
}

const swapFace = (face: 'a' | 'b'): 'a' | 'b' => (face === 'a' ? 'b' : 'a')

function swapFaceSlotKey(key: string): string {
  if (key === 'a' || key === 'b') return swapFace(key)
  const match = /^([ab])([A-Z].*)$/.exec(key)
  return match ? `${swapFace(match[1] as 'a' | 'b')}${match[2]}` : key
}

// Legacy semantic sides draw on their canonical face (interior → a), so they turn too.
const TRIM_FACE: Record<string, 'a' | 'b'> = { a: 'a', interior: 'a', b: 'b', exterior: 'b' }

function reverseTrim(trim: WallTrimConfig, length: number): WallTrimConfig {
  const face = trim?.sides ? TRIM_FACE[trim.sides] : undefined
  return {
    ...trim,
    ...(face ? { sides: swapFace(face) } : {}),
    ...(trim.spans === undefined
      ? {}
      : {
          spans: trim.spans.map(({ face, u0, u1 }) => ({
            face: swapFace(face),
            ...(u1 === undefined ? {} : { u0: Math.max(0, length - u1) }),
            ...(u0 === undefined ? {} : { u1: Math.max(0, length - u0) }),
          })),
        }),
  }
}

/**
 * Turns a wall around. Face `a` becomes `b`, so everything keyed by face swaps
 * with it, and region stations are re-measured from the new start. Zone
 * `wallOverrides` live on zones; callers reversing a wall swap those too.
 */
export function reverseWallDirection(wall: WallNode): Partial<WallNode> {
  const length = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
  const legacy = wall.legacyFaceMaterials
  return {
    start: wall.end,
    end: wall.start,
    frontSide: wall.backSide,
    backSide: wall.frontSide,
    ...(wall.justification === undefined
      ? {}
      : { justification: wall.justification === 'a' ? 'b' : 'a' }),
    ...(wall.curveOffset === undefined ? {} : { curveOffset: -wall.curveOffset }),
    // The old end's top becomes the start. A storey-bound start has no stored height to lift, so
    // only the slope turns; readers that need its heights resolve them (`mergedWallTop`).
    ...(wall.endHeightOffset
      ? {
          endHeightOffset: -wall.endHeightOffset,
          ...(wall.height === undefined ? {} : { height: wall.height + wall.endHeightOffset }),
        }
      : {}),
    ...(wall.topProfile ? { topProfile: reverseWallTop(wall.topProfile) } : {}),
    ...(wall.slots === undefined
      ? {}
      : {
          slots: Object.fromEntries(
            Object.entries(wall.slots).map(([key, value]) => [swapFaceSlotKey(key), value]),
          ),
        }),
    ...(legacy === undefined
      ? {}
      : {
          legacyFaceMaterials: {
            ...(legacy.b === undefined ? {} : { a: legacy.b }),
            ...(legacy.a === undefined ? {} : { b: legacy.a }),
          },
        }),
    ...(wall.faceRegions === undefined
      ? {}
      : {
          faceRegions: wall.faceRegions.map(({ u0, u1, ...region }) => ({
            ...region,
            face: swapFace(region.face),
            ...(u1 === undefined ? {} : { u0: length - u1 }),
            ...(u0 === undefined ? {} : { u1: length - u0 }),
          })),
        }),
    ...(wall.finishScripts === undefined
      ? {}
      : {
          finishScripts: {
            ...(wall.finishScripts.b === undefined ? {} : { a: wall.finishScripts.b }),
            ...(wall.finishScripts.a === undefined ? {} : { b: wall.finishScripts.a }),
          },
        }),
    ...(wall.skirting === undefined ? {} : { skirting: reverseTrim(wall.skirting, length) }),
    ...(wall.crown === undefined ? {} : { crown: reverseTrim(wall.crown, length) }),
    ...(wall.chairRail === undefined ? {} : { chairRail: reverseTrim(wall.chairRail, length) }),
  }
}

export function planWallJustification(
  nodes: SceneNodes,
  wallId: string,
  justification: WallJustification | undefined,
): Array<{ id: WallNode['id']; data: Pick<WallNode, 'justification'> }> {
  const wall = nodes[wallId]
  if (!isNativeWall(wall)) throw Error('Select a wall.')
  if (wall.justification === justification) return []
  return [{ id: wall.id, data: buildWallJustificationPatch(justification) }]
}
