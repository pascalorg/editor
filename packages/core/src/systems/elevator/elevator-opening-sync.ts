import { resolveLevelId } from '../../lib/node-ancestry'
import { area, intersection } from '../../lib/polygon-boolean'
import { polygonContainsPolygon } from '../../lib/polygon-relations'
import { queryNodes } from '../../runtime/node-queries'
import type {
  AnyNode,
  AnyNodeId,
  CeilingNode,
  ElevatorNode,
  SlabNode,
  SurfaceHoleMetadata,
} from '../../schema'
import { hasNativeTrait } from '../../schema/element-base-kinds'
import { resolveElevatorServiceLevels } from './elevator-service'

type Point2D = [number, number]

const ELEVATOR_OPENING_PADDING = 0.08
const DEFAULT_ELEVATOR_SHAFT_WALL_THICKNESS = 0.09
const DEFAULT_ELEVATOR_SIZE = 1.84
/** A corner of the shaft that only grazes a surface leaves it whole. */
const MIN_CUT_AREA = 0.01

function pointsEqual(a: Point2D, b: Point2D, tolerance = 1e-5) {
  const dx = a[0] - b[0]
  const dz = a[1] - b[1]
  return dx * dx + dz * dz <= tolerance * tolerance
}

function polygonsEqual(left: Point2D[][], right: Point2D[][]) {
  if (left.length !== right.length) return false
  return left.every((polygon, polygonIndex) => {
    const other = right[polygonIndex]
    if (!(other && polygon.length === other.length)) return false
    return polygon.every((point, pointIndex) => {
      const otherPoint = other[pointIndex]
      if (!otherPoint) return false
      return pointsEqual(point, otherPoint)
    })
  })
}

function metadataEqual(left: SurfaceHoleMetadata[], right: SurfaceHoleMetadata[]) {
  if (left.length !== right.length) return false
  return left.every(
    (entry, index) =>
      entry.source === right[index]?.source &&
      (entry.elevatorId ?? null) === (right[index]?.elevatorId ?? null) &&
      (entry.stairId ?? null) === (right[index]?.stairId ?? null),
  )
}

function normalizeExistingMetadata(
  holes: Point2D[][],
  metadata: SurfaceHoleMetadata[] | undefined,
): SurfaceHoleMetadata[] {
  return holes.map((_, index) => metadata?.[index] ?? { source: 'manual' })
}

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

function shouldApplyElevatorToSlab(
  elevator: ElevatorNode,
  slabLevelId: string,
  nodes: Record<string, AnyNode>,
) {
  return (
    resolveElevatorServiceLevels(elevator, nodes).findIndex((level) => level.id === slabLevelId) > 0
  )
}

function shouldApplyElevatorToCeiling(
  elevator: ElevatorNode,
  ceilingLevelId: string,
  nodes: Record<string, AnyNode>,
) {
  const levels = resolveElevatorServiceLevels(elevator, nodes)
  const index = levels.findIndex((level) => level.id === ceilingLevelId)
  return index >= 0 && index < levels.length - 1
}

function getElevatorOpeningPolygon(elevator: ElevatorNode): Point2D[] {
  const wallThickness = Math.max(
    elevator.shaftWallThickness ?? DEFAULT_ELEVATOR_SHAFT_WALL_THICKNESS,
    0.04,
  )
  // A load works on nodes as they were stored, which may leave out a size that is the default.
  const { width = DEFAULT_ELEVATOR_SIZE, depth = DEFAULT_ELEVATOR_SIZE } = elevator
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
    return [elevator.position[0] + rotatedX, elevator.position[2] + rotatedZ]
  })
}

/** A load migration supplies its historical resolver; live edits cut whatever the shaft passes. */
export function syncAutoElevatorOpenings(
  nodes: Record<string, AnyNode>,
  cutsFor: typeof shaftCuts = shaftCuts,
) {
  const elevators = queryNodes(nodes, { type: 'elevator' }).filter(
    (node): node is ElevatorNode => node.type === 'elevator' && node.visible !== false,
  )
  const slabs = queryNodes(nodes, { type: 'slab' })
    .filter((node) => hasNativeTrait(node, 'polygon'))
    .filter((node): node is SlabNode => hasNativeTrait(node, 'polygon'))
  const ceilings = queryNodes(nodes, { type: 'ceiling' }).filter(
    (node): node is CeilingNode => node.type === 'ceiling',
  )
  const updates: Array<{ id: AnyNodeId; data: Partial<SlabNode | CeilingNode> }> = []

  for (const slab of slabs) {
    const slabLevelId = resolveLevelId(slab, nodes)
    const existingHoles = slab.holes ?? []
    const existingMetadata = normalizeExistingMetadata(existingHoles, slab.holeMetadata)
    const preservedHoles = existingHoles
      .map((polygon, index) => ({ metadata: existingMetadata[index]!, polygon }))
      .filter((entry) => entry.metadata.source !== 'elevator')
    const manualHoles = preservedHoles.filter((entry) => entry.metadata.source !== 'stair')
    const stairHoles = preservedHoles.filter((entry) => entry.metadata.source === 'stair')
    const preservedHolePolygons = preservedHoles.map((entry) => entry.polygon)

    const elevatorHoles = elevators
      .filter((elevator) => shouldApplyElevatorToSlab(elevator, slabLevelId, nodes))
      .flatMap((elevator) =>
        cutsFor(slab.polygon, getElevatorOpeningPolygon(elevator)).map((polygon) => ({
          polygon,
          metadata: {
            elevatorId: elevator.id,
            source: 'elevator' as const,
          },
        })),
      )
      .filter((hole) => !isCoveredByExistingHole(preservedHolePolygons, hole.polygon))

    const nextHoles = [
      ...manualHoles.map((hole) => hole.polygon),
      ...elevatorHoles.map((hole) => hole.polygon),
      ...stairHoles.map((hole) => hole.polygon),
    ]
    const nextMetadata = [
      ...manualHoles.map((hole) => ({ ...hole.metadata })),
      ...elevatorHoles.map((hole) => hole.metadata),
      ...stairHoles.map((hole) => ({ ...hole.metadata })),
    ]

    if (
      !(polygonsEqual(existingHoles, nextHoles) && metadataEqual(existingMetadata, nextMetadata))
    ) {
      updates.push({
        id: slab.id,
        data: {
          holes: nextHoles,
          holeMetadata: nextMetadata,
        },
      })
    }
  }

  for (const ceiling of ceilings) {
    const ceilingLevelId = resolveLevelId(ceiling, nodes)
    const existingHoles = ceiling.holes ?? []
    const existingMetadata = normalizeExistingMetadata(existingHoles, ceiling.holeMetadata)
    const preservedHoles = existingHoles
      .map((polygon, index) => ({ metadata: existingMetadata[index]!, polygon }))
      .filter((entry) => entry.metadata.source !== 'elevator')
    const manualHoles = preservedHoles.filter((entry) => entry.metadata.source !== 'stair')
    const stairHoles = preservedHoles.filter((entry) => entry.metadata.source === 'stair')
    const preservedHolePolygons = preservedHoles.map((entry) => entry.polygon)

    const elevatorHoles = elevators
      .filter((elevator) => shouldApplyElevatorToCeiling(elevator, ceilingLevelId, nodes))
      .flatMap((elevator) =>
        cutsFor(ceiling.polygon, getElevatorOpeningPolygon(elevator)).map((polygon) => ({
          polygon,
          metadata: {
            elevatorId: elevator.id,
            source: 'elevator' as const,
          },
        })),
      )
      .filter((hole) => !isCoveredByExistingHole(preservedHolePolygons, hole.polygon))

    const nextHoles = [
      ...manualHoles.map((hole) => hole.polygon),
      ...elevatorHoles.map((hole) => hole.polygon),
      ...stairHoles.map((hole) => hole.polygon),
    ]
    const nextMetadata = [
      ...manualHoles.map((hole) => ({ ...hole.metadata })),
      ...elevatorHoles.map((hole) => hole.metadata),
      ...stairHoles.map((hole) => ({ ...hole.metadata })),
    ]

    if (
      !(polygonsEqual(existingHoles, nextHoles) && metadataEqual(existingMetadata, nextMetadata))
    ) {
      updates.push({
        id: ceiling.id,
        data: {
          holes: nextHoles,
          holeMetadata: nextMetadata,
        },
      })
    }
  }

  return updates
}
