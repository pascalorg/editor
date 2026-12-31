import {
  type AnyNode,
  type AnyNodeId,
  getWallCurveFrameAt,
  isCurvedWall,
  isNativeWall,
} from '@pascal-app/core'
import type { CabinetStretchPreview } from './continuous-placement'
import type { CabinetItem, CabinetPin } from './placement'
import { runLocalToPlan, runWalls } from './run-layout'
import {
  collectCabinetWallSnapNeighbors,
  findClosestCabinetWallInPlan,
  resolveCabinetWallFaceOffset,
} from './wall-snap'

const DIMENSION_Y = 0.035
const DIMENSION_OFFSET = 0.22
const DIMENSION_EPSILON = 1e-4

export type CabinetPlacementDimension = {
  id: string
  start: [number, number, number]
  end: [number, number, number]
  offsetNormal: [number, number]
  offsetDistance: number
  value: number
  renderIn3d?: boolean
  renderInFloorplan?: boolean
}

type CabinetPlacementWallHit = NonNullable<ReturnType<typeof findClosestCabinetWallInPlan>>

export type CabinetPlacementCoordinates = {
  distance: number
  offset: number
}

function cabinetWallFrameAtLocalX(hit: CabinetPlacementWallHit, localX: number) {
  if (isCurvedWall(hit.wall)) {
    return getWallCurveFrameAt(hit.wall, localX / hit.wallLength)
  }
  return {
    point: {
      x: hit.wall.start[0] + hit.dirX * localX,
      y: hit.wall.start[1] + hit.dirY * localX,
    },
    tangent: { x: hit.dirX, y: hit.dirY },
    normal: { x: -hit.dirY, y: hit.dirX },
  }
}

/**
 * Cabinet distance is measured from the wall start to the cabinet's near edge;
 * offset is signed away from the selected wall face.
 */
export function getCabinetPlacementCoordinates({
  depth,
  hit,
  levelId,
  nodes,
  position,
  width,
}: {
  depth: number
  hit: CabinetPlacementWallHit
  levelId: AnyNodeId
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
  position: readonly [number, number, number]
  width: number
}): CabinetPlacementCoordinates {
  const frame = cabinetWallFrameAtLocalX(hit, hit.localX)
  const faceOffset = resolveCabinetWallFaceOffset({
    hit,
    nodes: nodes as Record<AnyNodeId, AnyNode>,
    parentLevelId: levelId,
  })
  const normalScale = hit.side === 'front' ? 1 : -1
  const wallToPosition = [position[0] - frame.point.x, position[2] - frame.point.y] as const
  const actualOffset =
    (wallToPosition[0] * frame.normal.x + wallToPosition[1] * frame.normal.y) * normalScale
  const flushOffset = faceOffset * normalScale + depth / 2

  return {
    distance: Math.max(0, Math.min(hit.wallLength - width, hit.localX - width / 2)),
    offset: actualOffset - flushOffset,
  }
}

export function resolveCabinetTypedPlacementPosition({
  depth,
  distance,
  hit,
  levelId,
  nodes,
  offset,
  position,
  width,
}: {
  depth: number
  distance: number
  hit: CabinetPlacementWallHit
  levelId: AnyNodeId
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
  offset: number
  position: readonly [number, number, number]
  width: number
}): { position: [number, number, number]; wallLocalX: number; yaw: number } | null {
  if (!Number.isFinite(distance) || !Number.isFinite(offset)) return null
  // A cabinet wider than the wall still places (wall snap allows the pose),
  // and wall snap centers it on the wall (empty span → midpoint). Typed
  // distance collapses to that centered pose instead of mapping 0 to
  // width / 2, which would slide the cabinet off the wall center.
  const maxDistance = Math.max(0, hit.wallLength - width)
  if (distance < -DIMENSION_EPSILON || distance > maxDistance + DIMENSION_EPSILON) return null
  const clampedDistance = Math.min(Math.max(distance, 0), maxDistance)
  const localX = hit.wallLength <= width ? hit.wallLength / 2 : clampedDistance + width / 2
  const frame = cabinetWallFrameAtLocalX(hit, localX)
  // Sample the miter at the destination station — the frozen hit's localX is
  // the pre-typing snap, so its face offset is wrong on mitered corners.
  const faceOffset = resolveCabinetWallFaceOffset({
    hit: { ...hit, localX },
    nodes: nodes as Record<AnyNodeId, AnyNode>,
    parentLevelId: levelId,
  })
  const normalScale = hit.side === 'front' ? 1 : -1
  const centerOffset = faceOffset + normalScale * (depth / 2 + offset)
  return {
    position: [
      frame.point.x + frame.normal.x * centerOffset,
      position[1],
      frame.point.y + frame.normal.y * centerOffset,
    ],
    wallLocalX: localX,
    yaw: Math.atan2(frame.normal.x * normalScale, frame.normal.y * normalScale),
  }
}

export function buildCabinetPlacementSizeDimensions({
  depth,
  height,
  position,
  rotation,
  width,
}: {
  depth: number
  height: number
  position: readonly [number, number, number]
  rotation: number
  width: number
}): CabinetPlacementDimension[] {
  const run = {
    position: [position[0], position[1], position[2]] as [number, number, number],
    rotation,
  }
  return [
    {
      id: 'cabinet-width',
      start: runLocalToPlan(run, [-width / 2, 0, depth / 2]),
      end: runLocalToPlan(run, [width / 2, 0, depth / 2]),
      offsetNormal: [0, 1],
      offsetDistance: 0.18,
      value: width,
      renderIn3d: false,
    },
    {
      id: 'cabinet-depth',
      start: runLocalToPlan(run, [width / 2, 0, -depth / 2]),
      end: runLocalToPlan(run, [width / 2, 0, depth / 2]),
      offsetNormal: [1, 0],
      offsetDistance: 0.18,
      value: depth,
      renderIn3d: false,
    },
    {
      id: 'cabinet-height',
      start: runLocalToPlan(run, [-width / 2, 0, -depth / 2]),
      end: runLocalToPlan(run, [-width / 2, height, -depth / 2]),
      offsetNormal: [0, 0],
      offsetDistance: 0,
      value: height,
      renderIn3d: false,
      renderInFloorplan: false,
    },
  ]
}

function pointOnWall(
  wall: {
    start: [number, number]
  },
  dir: readonly [number, number],
  localX: number,
): [number, number, number] {
  return [wall.start[0] + dir[0] * localX, DIMENSION_Y, wall.start[1] + dir[1] * localX]
}

function createWallDimension({
  endLocalX,
  hit,
  id,
  startLocalX,
  value,
}: {
  endLocalX: number
  hit: NonNullable<ReturnType<typeof findClosestCabinetWallInPlan>>
  id: string
  startLocalX: number
  value: number
}): CabinetPlacementDimension {
  const frontNormal: [number, number] = [-hit.dirY, hit.dirX]
  const normalScale = hit.side === 'front' ? 1 : -1
  return {
    id,
    start: pointOnWall(hit.wall, [hit.dirX, hit.dirY], startLocalX),
    end: pointOnWall(hit.wall, [hit.dirX, hit.dirY], endLocalX),
    offsetNormal: [frontNormal[0] * -normalScale, frontNormal[1] * -normalScale],
    offsetDistance: DIMENSION_OFFSET,
    value,
  }
}

export function findPlacementWallHit({
  maxDistance,
  levelId,
  nodes,
  position,
  rotation,
  wallId,
}: {
  levelId: AnyNodeId
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
  position: readonly [number, number, number]
  rotation?: number
  maxDistance?: number
  wallId?: AnyNodeId
}) {
  const selectedWall = wallId ? nodes[wallId] : undefined
  if (wallId && !isNativeWall(selectedWall)) return null
  const excludedWallIds = isNativeWall(selectedWall)
    ? runWalls(nodes, levelId)
        .direct.filter((node) => node.id !== selectedWall.id)
        .map((node) => node.id as AnyNodeId)
    : []
  const hit = findClosestCabinetWallInPlan({
    excludeIds: excludedWallIds,
    maxDistance,
    nodes: nodes as Record<AnyNodeId, AnyNode>,
    parentLevelId: levelId,
    planPoint: [position[0], position[2]],
    yaw: rotation,
  })
  return isNativeWall(selectedWall) && hit?.wall.id !== selectedWall.id ? null : hit
}

export function resolveCabinetPlacementDimensions({
  depth,
  levelId,
  nodes,
  position,
  providedWallHit,
  rotation,
  wallId,
  width,
}: {
  depth: number
  levelId: AnyNodeId
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
  position: readonly [number, number, number]
  providedWallHit?: CabinetPlacementWallHit
  rotation: number
  wallId?: AnyNodeId
  width: number
}): CabinetPlacementDimension[] {
  const wallHit =
    providedWallHit ?? findPlacementWallHit({ levelId, nodes, position, rotation, wallId })
  if (!wallHit) return []

  const minLocalX = wallHit.localX - width / 2
  const maxLocalX = wallHit.localX + width / 2
  const dimensions: CabinetPlacementDimension[] = []
  if (minLocalX > DIMENSION_EPSILON) {
    dimensions.push(
      createWallDimension({
        endLocalX: minLocalX,
        hit: wallHit,
        id: 'wall-start',
        startLocalX: 0,
        value: minLocalX,
      }),
    )
  }

  const neighbors = collectCabinetWallSnapNeighbors({
    hit: wallHit,
    nodes: nodes as Record<AnyNodeId, AnyNode>,
    parentLevelId: levelId,
    width,
  })
  const leftNeighbor = neighbors
    .filter((neighbor) => neighbor.maxX <= minLocalX + DIMENSION_EPSILON)
    .sort((a, b) => b.maxX - a.maxX)[0]
  const rightNeighbor = neighbors
    .filter((neighbor) => neighbor.minX >= maxLocalX - DIMENSION_EPSILON)
    .sort((a, b) => a.minX - b.minX)[0]
  const neighborGap = leftNeighbor
    ? { end: minLocalX, start: leftNeighbor.maxX }
    : rightNeighbor
      ? { end: rightNeighbor.minX, start: maxLocalX }
      : null
  if (neighborGap && neighborGap.end - neighborGap.start >= -DIMENSION_EPSILON) {
    dimensions.push(
      createWallDimension({
        endLocalX: neighborGap.end,
        hit: wallHit,
        id: 'neighbor-gap',
        startLocalX: neighborGap.start,
        value: Math.max(0, neighborGap.end - neighborGap.start),
      }),
    )
  }

  if (dimensions.length > 0) return dimensions

  const faceOffset = resolveCabinetWallFaceOffset({
    hit: wallHit,
    nodes: nodes as Record<AnyNodeId, AnyNode>,
    parentLevelId: levelId,
  })
  const normalScale = wallHit.side === 'front' ? 1 : -1
  const expectedPerpendicular = faceOffset + normalScale * (depth / 2)
  const wallGap = Math.abs(wallHit.perpDistance - expectedPerpendicular)
  if (wallGap <= DIMENSION_EPSILON) return []

  const wallPoint = pointOnWall(wallHit.wall, [wallHit.dirX, wallHit.dirY], wallHit.localX)
  const frontNormal: [number, number] = [-wallHit.dirY, wallHit.dirX]
  const facePoint: [number, number, number] = [
    wallPoint[0] + frontNormal[0] * wallHit.perpDistance,
    DIMENSION_Y,
    wallPoint[2] + frontNormal[1] * wallHit.perpDistance,
  ]
  const backPoint: [number, number, number] = [
    facePoint[0] + Math.sin(rotation) * depth,
    DIMENSION_Y,
    facePoint[2] + Math.cos(rotation) * depth,
  ]
  return [
    {
      id: 'wall-clearance',
      start: facePoint,
      end: backPoint,
      offsetNormal: [0, 0],
      offsetDistance: 0,
      value: wallGap,
    },
  ]
}

export function resolveCabinetPlacementDimensionPosition({
  depth,
  dimensionId,
  levelId,
  nodes,
  position,
  rotation,
  wallId,
  width,
  value,
}: {
  depth: number
  dimensionId: string
  levelId: AnyNodeId
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
  position: readonly [number, number, number]
  rotation: number
  wallId?: AnyNodeId
  width: number
  value: number
}): { position: [number, number, number]; wallLocalX: number } | null {
  if (!Number.isFinite(value) || value < 0) return null
  const hit = findPlacementWallHit({ levelId, nodes, position, rotation, wallId })
  if (!hit) return null

  const neighbors = collectCabinetWallSnapNeighbors({
    hit,
    nodes: nodes as Record<AnyNodeId, AnyNode>,
    parentLevelId: levelId,
    width,
  })
  const currentMinLocalX = hit.localX - width / 2
  const currentMaxLocalX = hit.localX + width / 2
  let localX: number
  if (dimensionId === 'wall-start') {
    localX = value + width / 2
  } else if (dimensionId === 'neighbor-gap') {
    const leftNeighbor = neighbors
      .filter((neighbor) => neighbor.maxX <= currentMinLocalX + DIMENSION_EPSILON)
      .sort((a, b) => b.maxX - a.maxX)[0]
    const rightNeighbor = neighbors
      .filter((neighbor) => neighbor.minX >= currentMaxLocalX - DIMENSION_EPSILON)
      .sort((a, b) => a.minX - b.minX)[0]
    if (leftNeighbor) localX = leftNeighbor.maxX + value + width / 2
    else if (rightNeighbor) localX = rightNeighbor.minX - value - width / 2
    else return null
  } else if (dimensionId === 'wall-clearance') {
    const faceOffset = resolveCabinetWallFaceOffset({
      hit,
      nodes: nodes as Record<AnyNodeId, AnyNode>,
      parentLevelId: levelId,
    })
    const normalScale = hit.side === 'front' ? 1 : -1
    const expectedPerpendicular = faceOffset + normalScale * (depth / 2)
    const targetPerpendicular = expectedPerpendicular + normalScale * value
    const frontNormal: [number, number] = [-hit.dirY, hit.dirX]
    const wallPoint = pointOnWall(hit.wall, [hit.dirX, hit.dirY], hit.localX)
    return {
      position: [
        wallPoint[0] + frontNormal[0] * targetPerpendicular,
        position[1],
        wallPoint[2] + frontNormal[1] * targetPerpendicular,
      ],
      wallLocalX: hit.localX,
    }
  } else {
    return null
  }

  if (
    localX < width / 2 - DIMENSION_EPSILON ||
    localX > hit.wallLength - width / 2 + DIMENSION_EPSILON
  ) {
    return null
  }
  const clampedLocalX = Math.min(hit.wallLength - width / 2, Math.max(width / 2, localX))
  const faceOffset = resolveCabinetWallFaceOffset({
    hit,
    nodes: nodes as Record<AnyNodeId, AnyNode>,
    parentLevelId: levelId,
  })
  const normalScale = hit.side === 'front' ? 1 : -1
  const frontNormal: [number, number] = [-hit.dirY, hit.dirX]
  const wallPoint = pointOnWall(hit.wall, [hit.dirX, hit.dirY], clampedLocalX)
  const centerOffset = faceOffset + normalScale * (depth / 2)
  return {
    position: [
      wallPoint[0] + frontNormal[0] * centerOffset,
      position[1],
      wallPoint[2] + frontNormal[1] * centerOffset,
    ],
    wallLocalX: clampedLocalX,
  }
}

export function cabinetSpanCenter({ position, yaw }: CabinetPin, stretch?: CabinetStretchPreview) {
  return stretch
    ? runLocalToPlan({ position, rotation: yaw }, [stretch.centerLocalX, 0, 0])
    : position
}

type Size = NonNullable<CabinetItem['size']>

function resizedCabinet({ width, depth, carcassHeight }: Size, id: string, value: number) {
  const size = { width, depth, carcassHeight }
  if (id === 'cabinet-width') size.width = Math.min(3, Math.max(0.3, value))
  else if (id === 'cabinet-depth') size.depth = Math.min(1.2, Math.max(0.3, value))
  else if (id === 'cabinet-height') size.carcassHeight = Math.min(1.4, Math.max(0.4, value))
  else return null
  return size
}

export function resolveCabinetDimension({
  current,
  dimensionId,
  levelId,
  module,
  nodes,
  pin,
  value,
}: {
  current: CabinetPin & { stretch?: CabinetStretchPreview }
  dimensionId: string
  levelId: AnyNodeId
  module: Size
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
  pin?: CabinetPin | null
  value: number
}): { size: Size; pin?: CabinetPin | null } | Pick<CabinetPin, 'position' | 'wallLocalX'> | null {
  const { stretch, yaw, wallId, wallLocalX } = current
  const size = !stretch && resizedCabinet(module, dimensionId, value)
  if (size) {
    // A pinned cabinet stays back-flush after resizing. Otherwise the pointer holds it.
    const seated =
      pin?.wallId &&
      resolveCabinetPlacementDimensionPosition({
        depth: size.depth,
        dimensionId: 'wall-clearance',
        levelId,
        nodes,
        position: pin.position,
        rotation: pin.yaw,
        wallId: pin.wallId,
        value: 0,
        width: size.width,
      })
    return { size, pin: pin && { ...pin, ...seated } }
  }

  // Dimensions measure from the span's centre, but the run is held at its first module.
  const resolved = resolveCabinetPlacementDimensionPosition({
    depth: module.depth,
    dimensionId,
    levelId,
    nodes,
    position: cabinetSpanCenter(current, stretch),
    rotation: yaw,
    wallId,
    value,
    width: stretch?.length ?? module.width,
  })
  if (!resolved || !stretch) return resolved
  return {
    position: runLocalToPlan({ position: resolved.position, rotation: yaw }, [
      -stretch.centerLocalX,
      0,
      0,
    ]),
    ...(wallId && wallLocalX != null
      ? { wallLocalX: resolved.wallLocalX - stretch.centerLocalX }
      : {}),
  }
}
