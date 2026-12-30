import {
  type AnyNodeId,
  type GridEvent,
  getWallEffectiveHeightForNodes,
  isNativeWall,
  sceneRegistry,
  TUNING,
  useScene,
} from '@pascal-app/core'
import { Vector3 } from 'three'
import { clearPlacementSurface, publishPlacementSurface } from '../active-placement-surface'
import type {
  RunPoint,
  RunSurfaceBounds,
  RunSurfaceFrame,
  RunSurfaceTarget,
} from './distribution-run-contract'
import type { RunBodyHit, ScenePort } from './ports'
import { intersectRunPlane } from './run-cursor'
import {
  run3DDirectionCandidates,
  runHorizontalDirectionCandidates,
} from './run-direction-feedback'
import { chooseScreenDirection, onScreenGuide, screenDirectionScore } from './run-screen-direction'

export type { RunPoint, RunSurfaceFrame } from './distribution-run-contract'

export type RunConnection = {
  port: ScenePort | null
  body: RunBodyHit | null
}

export type RunCursorRay = {
  origin: RunPoint
  direction: RunPoint
}

export type CameraDirectionProjection = {
  point: RunPoint
  direction: RunPoint
}

type RunWallSurfaceTarget = Extract<RunSurfaceTarget, { kind: 'wall' }>

export function shouldLockRunWallSurface(
  target: RunSurfaceTarget | null | undefined,
  connection: RunConnection,
): target is RunWallSurfaceTarget {
  return target?.kind === 'wall' && !connection.port && !connection.body
}

export function isSameRunWallSurface(
  target: RunWallSurfaceTarget,
  hit:
    | {
        kind?: string
        hostId?: string
        face?: string
        side?: string
      }
    | undefined,
): boolean {
  return (
    hit?.kind === 'wall' &&
    hit.hostId === target.hostId &&
    hit.face === 'side' &&
    hit.side === target.side
  )
}

const UP: RunPoint = [0, 1, 0]
const vector = (point: readonly number[]) => new Vector3().fromArray(point)
const offset = (a: readonly number[], b: readonly number[]) => vector(a).sub(vector(b)).toArray()
const along = (from: readonly number[], axis: readonly number[], distance: number) =>
  vector(from).addScaledVector(vector(axis), distance).toArray()

function dotRun(a: readonly number[], b: readonly number[]): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!
}

/** Walls use the building vertical. Floors and ceilings stay aligned to the grid. */
export function createRunSurfaceFrame(
  origin: readonly number[],
  surfaceNormal: readonly number[] = UP,
): RunSurfaceFrame {
  const normal = normalizedRunVector(surfaceNormal) ?? [...UP]
  const horizontal = Math.abs(normal[1]) > 0.98
  const tangent: RunPoint = horizontal
    ? [1, 0, 0]
    : vector(UP).cross(vector(normal)).normalize().toArray()
  const bitangent: RunPoint = horizontal
    ? [0, 0, 1]
    : vector(normal).cross(vector(tangent)).normalize().toArray()
  return { origin: vector(origin).toArray(), normal, tangent, bitangent }
}

export function projectRunPointToSurface(
  point: readonly number[],
  { origin, normal }: RunSurfaceFrame,
): RunPoint {
  return along(point, normal, -dotRun(offset(point, origin), normal))
}

export function snapRunPointToSurface(
  point: readonly number[],
  frame: RunSurfaceFrame,
  step: number,
): RunPoint {
  const projected = projectRunPointToSurface(point, frame)
  if (step <= 0) return projected
  const { origin, tangent, bitangent } = frame
  const delta = offset(projected, origin)
  const u = snapRunValue(dotRun(delta, tangent), step),
    v = snapRunValue(dotRun(delta, bitangent), step)
  return along(along(origin, tangent, u), bitangent, v)
}

export function projectRunToSurfaceAngleLock(
  from: readonly number[],
  raw: readonly number[],
  frame: RunSurfaceFrame,
  sourceDirection: readonly number[] | null = null,
): RunPoint {
  const fromOffset = offset(from, frame.origin)
  const rawOffset = offset(raw, from)
  const rawU = dotRun(rawOffset, frame.tangent)
  const rawV = dotRun(rawOffset, frame.bitangent)
  const sourceU = sourceDirection ? dotRun(sourceDirection, frame.tangent) : 0
  const sourceV = sourceDirection ? dotRun(sourceDirection, frame.bitangent) : 0
  const sourceAngle =
    sourceDirection && Math.hypot(sourceU, sourceV) > 1e-6
      ? Math.atan2(sourceV, sourceU)
      : Math.atan2(rawV, rawU)
  const angle = Math.round(sourceAngle / TUNING.turn.step) * TUNING.turn.step
  const distance = Math.max(0, rawU * Math.cos(angle) + rawV * Math.sin(angle))
  const u = dotRun(fromOffset, frame.tangent) + Math.cos(angle) * distance
  const v = dotRun(fromOffset, frame.bitangent) + Math.sin(angle) * distance
  return along(along(frame.origin, frame.tangent, u), frame.bitangent, v)
}

export const RUN_PREVIEW_OPACITY = 0.55
export const RUN_SNAP_CURSOR_COLOR = '#22c55e'

export function snapRunValue(value: number, step: number): number {
  if (step <= 0) return value
  return Math.round(value / step) * step
}

export function runDistanceSquared(a: readonly number[], b: readonly number[]): number {
  return vector(a).distanceToSquared(vector(b))
}

export function projectRunToAngleLock(
  from: RunPoint,
  raw: RunPoint,
  sourceDirection: readonly [number, number, number] | null = null,
): RunPoint {
  if (!sourceDirection) return projectRunToSurfaceAngleLock(from, raw, createRunSurfaceFrame(from))
  const delta = offset(raw, from)
  const dirs = runHorizontalDirectionCandidates(sourceDirection)
  const best = dirs.reduce((a, b) => (dotRun(a, delta) >= dotRun(b, delta) ? a : b))
  return projectRunToDirection(from, raw, best)
}

function normalizedRunVector(vector: readonly number[]): RunPoint | null {
  const length = Math.hypot(vector[0]!, vector[1]!, vector[2]!)
  return length < 1e-9 ? null : [vector[0]! / length, vector[1]! / length, vector[2]! / length]
}

export function snapRunLength(from: RunPoint, point: RunPoint, step: number): RunPoint {
  const delta = offset(point, from)
  const length = Math.hypot(...delta)
  return step <= 0 || length < 1e-9
    ? point
    : along(from, delta, snapRunValue(length, step) / length)
}

export function projectRunToDirection(
  from: RunPoint,
  raw: RunPoint,
  direction: readonly [number, number, number],
): RunPoint {
  return along(from, direction, Math.max(0, dotRun(offset(raw, from), direction)))
}

export function projectRunToCameraDirection(
  from: RunPoint,
  ray: RunCursorRay,
  sourceDirection: readonly [number, number, number],
  minimumDistance: number,
  gridStep: number,
  candidates = run3DDirectionCandidates(sourceDirection),
  surfaceFrame?: RunSurfaceFrame,
  screen?: {
    project: (point: RunPoint) => [number, number] | null
    pointer: [number, number]
    previous: RunPoint | null
  },
): CameraDirectionProjection | null {
  const rayDirection = normalizedRunVector(ray.direction)
  if (!rayDirection) return null
  const fromRayOrigin = offset(ray.origin, from)
  const origin = screen?.project(from)
  let winner: CameraDirectionProjection | null = null
  let winningAim = Number.NEGATIVE_INFINITY
  const projectedCandidates: CameraDirectionProjection[] = []
  const scores: number[] = []

  for (const direction of candidates) {
    const parallel = dotRun(rayDirection, direction)
    const denominator = 1 - parallel * parallel
    const projectedDistance =
      Math.abs(denominator) < 1e-9
        ? minimumDistance
        : (dotRun(fromRayOrigin, direction) - parallel * dotRun(fromRayOrigin, rayDirection)) /
          denominator
    const distance = Math.max(
      minimumDistance,
      snapRunValue(Math.max(projectedDistance, minimumDistance), gridStep),
    )
    const point = along(from, direction, distance)
    if (
      surfaceFrame &&
      runDistanceSquared(point, projectRunPointToSurface(point, surfaceFrame)) > 1e-8
    ) {
      continue
    }
    if (screen) {
      const tip = screen.project(along(from, direction, 1))
      const followed = !!screen.previous && dotRun(direction, screen.previous) > 0.9999
      const pointedAt =
        !!origin &&
        !!tip &&
        (!!surfaceFrame ||
          Math.abs(direction[1]) < 1e-6 ||
          onScreenGuide(origin, tip, screen.pointer, followed))
      scores.push(pointedAt ? screenDirectionScore(origin, tip, screen.pointer) : Infinity)
      projectedCandidates.push({ point, direction })
      continue
    }
    const aim = normalizedRunVector(offset(point, ray.origin))
    if (!aim) continue
    const aimDot = dotRun(rayDirection, aim)
    if (aimDot > winningAim) {
      winningAim = aimDot
      winner = { point, direction }
    }
  }
  if (screen) {
    // Where a level guide runs under a climbing one, the floor is what is pointed at.
    const level = Math.min(
      Infinity,
      ...scores.filter((_, i) => Math.abs(projectedCandidates[i]!.direction[1]) < 1e-6),
    )
    for (const [i, { direction }] of projectedCandidates.entries())
      if (!surfaceFrame && Math.abs(direction[1]) >= 1e-6 && scores[i]! + 4 >= level)
        scores[i] = Infinity
    const previous = projectedCandidates.findIndex(
      (candidate) => screen.previous && dotRun(candidate.direction, screen.previous) > 0.9999,
    )
    return projectedCandidates[chooseScreenDirection(scores, previous)] ?? null
  }
  return winner
}

export function stepNominalRunSize(
  sizes: readonly number[],
  current: number,
  direction: 1 | -1,
): number {
  let nearest = 0
  for (let index = 1; index < sizes.length; index++) {
    if (Math.abs(sizes[index]! - current) < Math.abs(sizes[nearest]! - current)) nearest = index
  }
  return sizes[Math.min(sizes.length - 1, Math.max(0, nearest + direction))] ?? current
}

/** The wall's face in its own frame: from its start along the face, and from the floor up. */
function wallSurfaceBounds(hostId: AnyNodeId, frame: RunSurfaceFrame): RunSurfaceBounds {
  const { nodes } = useScene.getState()
  const wall = nodes[hostId]
  if (!isNativeWall(wall)) {
    return { minU: 0, maxU: 0, minV: 0, maxV: 0 }
  }
  const along =
    (wall.end[0] - wall.start[0]) * frame.tangent[0] +
    (wall.end[1] - wall.start[1]) * frame.tangent[2]
  return {
    minU: Math.min(0, along),
    maxU: Math.max(0, along),
    minV: 0,
    maxV: getWallEffectiveHeightForNodes(wall, nodes),
  }
}

/** Whether the pointer is over the wall's face, through whatever stands in front of it. */
export function pointsAtWallFace(
  { frame, bounds }: RunWallSurfaceTarget,
  ray: RunCursorRay,
): boolean {
  const point = intersectRunPlane(ray, frame)
  if (!point) return false
  const delta = offset(point, frame.origin)
  const u = dotRun(delta, frame.tangent)
  const v = dotRun(delta, frame.bitangent)
  return (
    u >= bounds.minU - TUNING.run.wallEdge &&
    u <= bounds.maxU + TUNING.run.wallEdge &&
    v >= bounds.minV - TUNING.run.wallEdge &&
    v <= bounds.maxV + TUNING.run.wallEdge
  )
}

function stableWallFrame(
  frame: RunSurfaceFrame,
  hostId: AnyNodeId,
  activeLevelId: AnyNodeId | null,
): RunSurfaceFrame {
  const wall = useScene.getState().nodes[hostId]
  if (!isNativeWall(wall)) return frame
  const origin = new Vector3(wall.start[0], 0, wall.start[1])
  const ownerLevel = wall.parentId ? sceneRegistry.nodes.get(wall.parentId as AnyNodeId) : null
  const activeLevel = activeLevelId ? sceneRegistry.nodes.get(activeLevelId) : null
  if (ownerLevel) ownerLevel.localToWorld(origin)
  if (activeLevel) activeLevel.worldToLocal(origin)
  return {
    ...frame,
    origin: projectRunPointToSurface(origin.toArray(), frame),
  }
}

export function publishRunSurface(
  target: RunSurfaceTarget | null,
  point: RunPoint,
  activeLevelId: AnyNodeId | null,
): void {
  if (!target) {
    clearPlacementSurface()
    return
  }
  const building = activeLevelId ? sceneRegistry.nodes.get(activeLevelId) : null
  const worldPoint = vector(point),
    worldAnchor = vector(target.frame.origin),
    worldNormal = vector(target.frame.normal)
  if (building) {
    building.localToWorld(worldPoint)
    building.localToWorld(worldAnchor)
    worldNormal.transformDirection(building.matrixWorld)
  }
  publishPlacementSurface(worldPoint, worldNormal, 'fixed-plane', worldAnchor)
}

export function surfacePointFromEvent(
  event: GridEvent,
  activeLevelId: AnyNodeId | null,
): {
  point: RunPoint
  frame: RunSurfaceFrame
  isHorizontal: boolean
  target: RunSurfaceTarget | null
} {
  const source = event.surfaceLocalPosition ?? event.localPosition
  const point: RunPoint = [source[0], source[1], source[2]]
  const frame = createRunSurfaceFrame(point, event.surfaceNormal ?? UP)
  const planeDistance = dotRun(point, frame.normal)
  frame.origin = frame.normal.map((value) => value * planeDistance) as RunPoint
  const floorLevelId = event.surfaceHit?.levelId ?? activeLevelId
  const wallNode = event.surfaceHit?.hostId
    ? useScene.getState().nodes[event.surfaceHit.hostId]
    : undefined
  // The selected level can legitimately remain on the ground floor while the
  // cursor is over a wall on another storey. Resolve the wall's owning level
  // from the hit node so the wall target cannot be downgraded to a floor target.
  const wallLevelId = isNativeWall(wallNode) ? (wallNode.parentId as AnyNodeId) : undefined
  const target =
    event.surfaceHit?.kind === 'wall' && event.surfaceHit.face === 'side' && wallLevelId
      ? {
          kind: 'wall' as const,
          levelId: wallLevelId,
          hostId: event.surfaceHit.hostId,
          side: event.surfaceHit.side ?? 'front',
          frame: stableWallFrame(frame, event.surfaceHit.hostId, activeLevelId),
          bounds: wallSurfaceBounds(event.surfaceHit.hostId, frame),
        }
      : floorLevelId
        ? {
            kind:
              event.surfaceHit?.kind === 'ceiling' || frame.normal[1] < -0.98
                ? ('ceiling' as const)
                : Math.abs(frame.normal[1]) > 0.98
                  ? ('floor' as const)
                  : ('surface' as const),
            hostId: event.surfaceHit?.hostId,
            levelId: floorLevelId,
            frame,
          }
        : null
  return {
    point,
    frame: target?.frame ?? frame,
    isHorizontal: event.surfaceNormal == null || Math.abs(frame.normal[1]) > 0.98,
    target,
  }
}
