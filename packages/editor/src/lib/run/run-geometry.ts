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
import { along, between, dot, less } from '../placement-scene'
import { quantize } from '../placement-snap'
import {
  type RunPoint,
  type RunSurfaceFrame,
  type RunSurfaceTarget,
  runPointToSurfaceUV,
} from './distribution-run-contract'
import type { RunBodyHit, ScenePort } from './ports'
import { intersectRunPlane } from './run-cursor'
import { run3DDirectionCandidates } from './run-direction-feedback'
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

export function wallForStart(surface?: RunSurfaceTarget | null, connection?: RunConnection) {
  return surface && 'bounds' in surface && !connection?.port && !connection?.body ? surface : null
}

export function isSameRunWallSurface(
  target: RunWallSurfaceTarget,
  hit: GridEvent['surfaceHit'] | undefined,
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
  return along(point, normal, -dot(less(point, origin), normal))
}

export function snapRunPointToSurface(
  point: readonly number[],
  frame: RunSurfaceFrame,
  step: number,
): RunPoint {
  const projected = projectRunPointToSurface(point, frame)
  if (step <= 0) return projected
  const { origin, tangent, bitangent } = frame
  const delta = less(projected, origin)
  const u = quantize(dot(delta, tangent), step),
    v = quantize(dot(delta, bitangent), step)
  return along(along(origin, tangent, u), bitangent, v)
}

export function projectRunToSurfaceAngleLock(
  from: readonly number[],
  raw: readonly number[],
  frame: RunSurfaceFrame,
): RunPoint {
  const delta = less(raw, from)
  const { tangent, bitangent } = frame
  const angle = quantize(Math.atan2(dot(delta, bitangent), dot(delta, tangent)), TUNING.turn.step)
  const axis = along(
    tangent.map((v) => v * Math.cos(angle)),
    bitangent,
    Math.sin(angle),
  )
  return projectRunToDirection(projectRunPointToSurface(from, frame), raw, axis)
}

export const RUN_PREVIEW_OPACITY = 0.55
export const RUN_SNAP_CURSOR_COLOR = '#22c55e'

export function runDistanceSquared(a: readonly number[], b: readonly number[]): number {
  return vector(a).distanceToSquared(vector(b))
}

function normalizedRunVector(vector: readonly number[]): RunPoint | null {
  const length = Math.hypot(vector[0]!, vector[1]!, vector[2]!)
  return length < 1e-9 ? null : [vector[0]! / length, vector[1]! / length, vector[2]! / length]
}

export function snapRunLength(from: RunPoint, point: RunPoint, step: number): RunPoint {
  const delta = less(point, from)
  const length = Math.hypot(...delta)
  return step <= 0 || length < 1e-9 ? point : along(from, delta, quantize(length, step) / length)
}

export function projectRunToDirection(
  from: RunPoint,
  raw: readonly number[],
  direction: readonly [number, number, number],
): RunPoint {
  return along(from, direction, Math.max(0, dot(less(raw, from), direction)))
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
    clearance?: number
  },
): CameraDirectionProjection | null {
  const rayDirection = normalizedRunVector(ray.direction)
  if (!rayDirection) return null
  const fromRayOrigin = less(ray.origin, from)
  const origin = screen?.project(from)
  // The pointer can be on the supporting plane a half section below the centreline.
  const foot = screen?.clearance ? along(from, [0, -1, 0], screen.clearance) : null
  const base = foot && screen?.project(foot)
  let winner: CameraDirectionProjection | null = null
  let winningAim = Number.NEGATIVE_INFINITY
  const projectedCandidates: CameraDirectionProjection[] = []
  const scores: number[] = []

  for (const direction of candidates) {
    const parallel = dot(rayDirection, direction)
    const denominator = 1 - parallel * parallel
    const projectedDistance =
      Math.abs(denominator) < 1e-9
        ? minimumDistance
        : (dot(fromRayOrigin, direction) - parallel * dot(fromRayOrigin, rayDirection)) /
          denominator
    const distance = Math.max(
      minimumDistance,
      quantize(Math.max(projectedDistance, minimumDistance), gridStep),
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
      const followed = !!screen.previous && dot(direction, screen.previous) > 0.9999
      const pointedAt =
        !!origin &&
        !!tip &&
        (!!surfaceFrame ||
          Math.abs(direction[1]) < 1e-6 ||
          onScreenGuide(origin, tip, screen.pointer, followed))
      let score = pointedAt ? screenDirectionScore(origin, tip, screen.pointer) : Infinity
      if (foot && base && Math.abs(direction[1]) < 1e-6) {
        const end = screen.project(along(foot, direction, 1))
        if (end) score = Math.min(score, screenDirectionScore(base, end, screen.pointer))
      }
      scores.push(score)
      projectedCandidates.push({ point, direction })
      continue
    }
    const aim = normalizedRunVector(less(point, ray.origin))
    if (!aim) continue
    const aimDot = dot(rayDirection, aim)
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
      (candidate) => screen.previous && dot(candidate.direction, screen.previous) > 0.9999,
    )
    return projectedCandidates[chooseScreenDirection(scores, previous)] ?? null
  }
  return winner
}

export function stepRunProfile(
  sizes: readonly number[],
  current: Record<string, unknown>,
  defaults: Record<string, unknown>,
  step: 1 | -1,
) {
  return {
    diameter: stepNominalRunSize(sizes, Number(current.diameter ?? defaults.diameter), step),
  }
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

/** Whether the pointer is over the wall's face, through whatever stands in front of it. */
export function pointsAtWallFace(wall: RunWallSurfaceTarget, ray: RunCursorRay): boolean {
  const point = intersectRunPlane(ray, wall.frame)
  if (!point) return false
  const { bounds } = wall
  const [u, v] = runPointToSurfaceUV(point, wall)
  return (
    u >= bounds.minU - TUNING.run.wallEdge &&
    u <= bounds.maxU + TUNING.run.wallEdge &&
    v >= bounds.minV - TUNING.run.wallEdge &&
    v <= bounds.maxV + TUNING.run.wallEdge
  )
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
  // The grid shows the centreline. Projecting the next hit onto it would add clearance again.
  publishPlacementSurface(worldPoint, worldNormal, 'surface', worldAnchor)
}

export function surfacePointFromEvent(event: GridEvent, activeLevelId: AnyNodeId) {
  const source = event.surfaceLocalPosition ?? event.localPosition
  const point: RunPoint = [source[0], source[1], source[2]]
  const frame = createRunSurfaceFrame(point, event.surfaceNormal ?? UP)
  const planeDistance = dot(point, frame.normal)
  frame.origin = frame.normal.map((value) => value * planeDistance) as RunPoint
  const hit = event.surfaceHit
  const { nodes } = useScene.getState()
  const wall = hit?.hostId ? nodes[hit.hostId] : undefined
  let target: RunSurfaceTarget
  if (hit?.kind === 'wall' && hit.face === 'side' && isNativeWall(wall)) {
    const [x, z] = wall.start
    frame.origin = projectRunPointToSurface(
      between([x, 0, z], wall.parentId, activeLevelId, nodes),
      frame,
    )
    const length = dot([wall.end[0] - x, 0, wall.end[1] - z], frame.tangent)
    target = {
      kind: 'wall',
      hostId: wall.id,
      levelId: wall.parentId as AnyNodeId,
      side: hit.side ?? 'front',
      frame,
      bounds: {
        minU: Math.min(0, length),
        maxU: Math.max(0, length),
        minV: 0,
        maxV: getWallEffectiveHeightForNodes(wall, nodes),
      },
    }
  } else
    target = {
      kind:
        hit?.kind === 'ceiling' || frame.normal[1] < -0.98
          ? 'ceiling'
          : Math.abs(frame.normal[1]) > 0.98
            ? 'floor'
            : 'surface',
      hostId: hit?.hostId,
      levelId: hit?.levelId ?? activeLevelId,
      frame,
    }
  return {
    point,
    frame,
    target,
  }
}
