import { area, intersection } from '../../lib/polygon-boolean'
import { polygonContainsPolygon } from '../../lib/polygon-relations'
import { queryNodes } from '../../runtime/node-queries'
import type { AnyNode, ElevatorNode } from '../../schema'
import { LegacyElevatorNode } from '../../schema/nodes/elevator'
import { automaticOpenings } from '../automatic-openings'
import { resolveElevatorServiceLevels } from './elevator-service'

type Point2D = [number, number]

const ELEVATOR_OPENING_PADDING = 0.08
const defaults = LegacyElevatorNode.shape
/** A corner of the shaft that only grazes a surface leaves it whole. */
const MIN_CUT_AREA = 0.01

function rotateXZ(x: number, z: number, angle: number): [number, number] {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return [x * cos + z * sin, -x * sin + z * cos]
}

/** The parts of a surface a lift's shaft goes through: at an edge, the shaft notches the surface. */
export function shaftCuts(surface: Point2D[], shaft: Point2D[]): Point2D[][] {
  if (polygonContainsPolygon(surface, shaft)) return [shaft]
  return intersection(surface, shaft)
    .filter((part) => area([part]) > MIN_CUT_AREA)
    .map((part) => part.outer)
}

function isCoveredByExistingHole(existingHoles: Point2D[][], autoHole: Point2D[]) {
  return existingHoles.some((existingHole) => polygonContainsPolygon(existingHole, autoHole))
}

function getElevatorOpeningPolygon(elevator: ElevatorNode): Point2D[] {
  // The implicit-opening migration runs before legacy node defaults are materialized.
  const width = elevator.width ?? defaults.width.parse(undefined)
  const depth = elevator.depth ?? defaults.depth.parse(undefined)
  const position = elevator.position ?? defaults.position.parse(undefined)
  const wallThickness = Math.max(
    elevator.shaftWallThickness ?? defaults.shaftWallThickness.parse(undefined),
    0.04,
  )
  const shaftWidth = Math.max(elevator.shaftWidth ?? width, width, 0.8)
  const shaftDepth = Math.max(elevator.shaftDepth ?? depth, depth, 0.8)
  const halfWidth = shaftWidth / 2 + wallThickness + ELEVATOR_OPENING_PADDING
  const halfDepth = shaftDepth / 2 + wallThickness + ELEVATOR_OPENING_PADDING
  const corners: Point2D[] = [
    [-halfWidth, -halfDepth],
    [halfWidth, -halfDepth],
    [halfWidth, halfDepth],
    [-halfWidth, halfDepth],
  ]

  return corners.map(([x, z]) => {
    const [rotatedX, rotatedZ] = rotateXZ(x, z, elevator.rotation ?? 0)
    return [position[0] + rotatedX, position[2] + rotatedZ]
  })
}

/** A load migration supplies its historical resolver; live edits cut whatever the shaft passes. */
export function syncAutoElevatorOpenings(
  nodes: Record<string, AnyNode>,
  cutsFor: typeof shaftCuts = shaftCuts,
) {
  const shafts = queryNodes<ElevatorNode>(nodes, { type: 'elevator' })
    .filter((n) => n.visible !== false && n.slabOpeningMode !== 'none')
    .map((lift) => ({
      id: lift.id,
      stops: resolveElevatorServiceLevels(lift, nodes).map((level) => level.id),
      ring: getElevatorOpeningPolygon(lift),
    }))
  return automaticOpenings(
    nodes,
    'elevator',
    (level, ceiling) =>
      shafts.filter(({ stops }) => {
        const index = stops.findIndex((id) => id === level)
        return ceiling ? index >= 0 && index < stops.length - 1 : index > 0
      }),
    (shaft, host) => cutsFor(host.polygon, shaft.ring),
    isCoveredByExistingHole,
  )
}
