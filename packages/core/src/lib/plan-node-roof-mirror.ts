import type { Vec3 } from '../procedural-items/recipe'
import { isNativeRoofSegment } from '../schema/element-base-kinds'
import type { GutterNode } from '../schema/nodes/gutter'
import type { RoofSegmentNode, RoofSegmentTrim } from '../schema/nodes/roof-segment'
import type { AnyNode } from '../schema/types'
import { cleanZero, flipLeftRight, mirroredRotation, normalizeAngleRad } from './plan-node-rotation'

function flipTrim(trim: RoofSegmentTrim): RoofSegmentTrim {
  return {
    ...trim,
    left: trim.right ?? 0,
    right: trim.left ?? 0,
    frontLeft: trim.frontRight ?? 0,
    frontRight: trim.frontLeft ?? 0,
    backLeft: trim.backRight ?? 0,
    backRight: trim.backLeft ?? 0,
    frontLeftX: trim.frontRightX ?? 0,
    frontRightX: trim.frontLeftX ?? 0,
    frontLeftZ: trim.frontRightZ ?? 0,
    frontRightZ: trim.frontLeftZ ?? 0,
    backLeftX: trim.backRightX ?? 0,
    backRightX: trim.backLeftX ?? 0,
    backLeftZ: trim.backRightZ ?? 0,
    backRightZ: trim.backLeftZ ?? 0,
  }
}

type Sheet = NonNullable<RoofSegmentNode['fittedSurface']>
type Placed = {
  position?: Vec3
  rotation?: number | Vec3
  scale?: Vec3
  surfaceNormal?: Vec3
  roofFace?: 'front' | 'back' | 'left' | 'right'
}

const mirrorArc = <A extends { centerX: number }>(arc: A): A => ({
  ...arc,
  centerX: cleanZero(-arc.centerX),
})

/** The same sheet seen from its other side: each triangle turns the other way to keep facing up. */
function mirrorSheet(sheet: Sheet): Sheet {
  return {
    ...sheet,
    positions: sheet.positions.map((n, i) => (i % 3 === 0 ? cleanZero(-n) : n)),
    indices: sheet.indices.map((_, i, all) => all[i % 3 === 0 ? i : i % 3 === 1 ? i + 1 : i - 1]!),
  }
}

/** The place of a part or a piece on its mirrored host, which turns over across its own X. */
function mirrorPlace(node: AnyNode): void {
  const placed = node as unknown as Placed
  if (placed.position)
    placed.position = [cleanZero(-placed.position[0]), placed.position[1], placed.position[2]]
  if (typeof placed.rotation === 'number') placed.rotation = cleanZero(-placed.rotation)
  else if (placed.rotation) placed.rotation = mirroredRotation(placed.rotation, 'x')
}

/** A part of a mirrored roof: its place on the roof, and every shape of its own that has a side. */
export function mirrorRoofPart(node: AnyNode): void {
  mirrorPlace(node)
  if (!isNativeRoofSegment(node)) return
  const part: RoofSegmentNode = node
  if (part.trim) part.trim = flipTrim(part.trim)
  if (part.conicalSweepAngle !== undefined)
    part.conicalSweepAngle = cleanZero(-part.conicalSweepAngle)
  if (part.conicalStartAngle !== undefined)
    part.conicalStartAngle = normalizeAngleRad(Math.PI - part.conicalStartAngle)
  if (part.fittedSurface) part.fittedSurface = mirrorSheet(part.fittedSurface)
  if (part.arc) part.arc = mirrorArc(part.arc)
  const { shedSideInfillMinX: from, shedSideInfillMaxX: to } = part
  if (from !== undefined || to !== undefined) {
    part.shedSideInfillMinX = to === undefined ? undefined : cleanZero(-to)
    part.shedSideInfillMaxX = from === undefined ? undefined : cleanZero(-from)
  }
  if (part.shedFootprintPieces)
    part.shedFootprintPieces = part.shedFootprintPieces.map((piece) =>
      piece.map(([x, z]): [number, number] => [cleanZero(-x), z]).reverse(),
    )
  if (part.shedOpenEndSides) part.shedOpenEndSides = part.shedOpenEndSides.map(flipLeftRight)
}

/** What stands on a mirrored roof part, in that part's coordinates. */
export function mirrorRoofPiece(node: AnyNode): void {
  mirrorPlace(node)
  const piece = node as unknown as Placed
  if (piece.roofFace === 'left' || piece.roofFace === 'right')
    piece.roofFace = flipLeftRight(piece.roofFace)
  if (piece.scale) piece.scale = [cleanZero(-piece.scale[0]), piece.scale[1], piece.scale[2]]
  if (piece.surfaceNormal) {
    const [x, y, z] = piece.surfaceNormal
    piece.surfaceNormal = [cleanZero(-x), y, z]
  }
  if (node.type === 'gutter') mirrorGutter(node as GutterNode)
}

/** Its back stays on the eave, so its two ends change places, with the outlets along it. */
function mirrorGutter(run: GutterNode): void {
  const { endCapLeft, endCapRight } = run
  run.endCapLeft = endCapRight
  run.endCapRight = endCapLeft
  run.outlets = run.outlets?.map((outlet) => ({ ...outlet, offset: cleanZero(-outlet.offset) }))
  if (run.arc) run.arc = mirrorArc(run.arc)
}
