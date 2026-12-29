'use client'

import {
  type AnyNodeId,
  emitter,
  formatFixed,
  type GridEvent,
  getWallEffectiveHeightForNodes,
  isNativeWall,
  isToolKey,
  linkPorts,
  mayJoin,
  sceneRegistry,
  TUNING,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import {
  CursorSphere,
  clearPlacementSurface,
  DimensionPill,
  type DimensionPillPart,
  getGridEventScreenProjection,
  isAngleSnapActive,
  isGridSnapActive,
  isSnappingOff,
  isTypingTarget,
  isViewVisible,
  markToolCancelConsumed,
  publishPlacementSurface,
  storeyPointer,
  triggerSFX,
  useEditor,
  useFloorplanDraftPreview,
  useInteractionScope,
} from '@pascal-app/editor'
import { LocalizedHtml as Html } from '@pascal-app/viewer/ui'
import { useThree } from '@react-three/fiber'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { type Group, Vector3 } from 'three'
import { messageWithSlot } from '../../../i18n/message-slot'
import type { RunSurfaceBounds, RunSurfaceTarget } from './distribution-run-contract'
import { clearDrawAlignment } from './draw-alignment'
import type { RunBodyHit, ScenePort } from './ports'
import { intersectRunPlane, resolveRunCursorPlane } from './run-cursor'
import {
  RunDirectionFeedback,
  type RunDirectionMode,
  run3DDirectionCandidates,
  runHorizontalDirectionCandidates,
  runPointedDirectionCandidates,
} from './run-direction-feedback'
import { findScreenPort, type PortScreenPoint } from './run-port-snap'
import { chooseScreenDirection, onScreenGuide, screenDirectionScore } from './run-screen-direction'

export type { RunPoint, RunSurfaceFrame } from './distribution-run-contract'

import type { RunPoint, RunSurfaceFrame } from './distribution-run-contract'

type RunPointerEvent = GridEvent

export type RunConnection = {
  port: ScenePort | null
  body: RunBodyHit | null
}

export type RunCommitResult = {
  nextStart: RunPoint | null
  nextConnection: RunConnection
}

export type RunCursorRay = {
  origin: RunPoint
  direction: RunPoint
}

export type CameraDirectionProjection = {
  point: RunPoint
  direction: RunPoint
}

type ResolvedRunPoint = RunConnection & {
  point: RunPoint
  frame?: RunSurfaceFrame
  surfaceTarget?: RunSurfaceTarget | null
  snapped: RunPoint | null
  snapScreen?: PortScreenPoint
  directionMode: RunDirectionMode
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
const X_AXIS: RunPoint = [1, 0, 0]
const Z_AXIS: RunPoint = [0, 0, 1]

function dotRun(a: readonly number[], b: readonly number[]): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!
}

function crossRun(a: readonly number[], b: readonly number[]): RunPoint {
  return [
    a[1]! * b[2]! - a[2]! * b[1]!,
    a[2]! * b[0]! - a[0]! * b[2]!,
    a[0]! * b[1]! - a[1]! * b[0]!,
  ]
}

function normalizeRun(vector: readonly number[], fallback: RunPoint): RunPoint {
  const length = Math.hypot(vector[0]!, vector[1]!, vector[2]!)
  return length < 1e-9
    ? [...fallback]
    : [vector[0]! / length, vector[1]! / length, vector[2]! / length]
}

/** Build a stable 2D drawing frame for a floor, wall, ceiling, or sloped face. */
export function createRunSurfaceFrame(
  origin: readonly number[],
  surfaceNormal: readonly number[] = UP,
): RunSurfaceFrame {
  const normal = normalizeRun(surfaceNormal, UP)
  // Prefer the building's vertical axis for walls and sloped surfaces. For a
  // horizontal floor/ceiling this deliberately falls back to world X so the
  // frame remains stable and matches the existing floor grid orientation.
  const horizontal = Math.abs(dotRun(normal, UP)) > 0.98
  const tangent = horizontal
    ? ([...X_AXIS] as RunPoint)
    : normalizeRun(crossRun(UP, normal), X_AXIS)
  const bitangent = horizontal
    ? ([...Z_AXIS] as RunPoint)
    : normalizeRun(crossRun(normal, tangent), Z_AXIS)
  return {
    origin: [origin[0]!, origin[1]!, origin[2]!],
    normal,
    tangent,
    bitangent,
  }
}

export function projectRunPointToSurface(
  point: readonly number[],
  frame: RunSurfaceFrame,
): RunPoint {
  const offset: RunPoint = [
    point[0]! - frame.origin[0],
    point[1]! - frame.origin[1],
    point[2]! - frame.origin[2],
  ]
  const distance = dotRun(offset, frame.normal)
  return [
    point[0]! - frame.normal[0] * distance,
    point[1]! - frame.normal[1] * distance,
    point[2]! - frame.normal[2] * distance,
  ]
}

export function snapRunPointToSurface(
  point: readonly number[],
  frame: RunSurfaceFrame,
  step: number,
): RunPoint {
  const projected = projectRunPointToSurface(point, frame)
  if (step <= 0) return projected
  const offset: RunPoint = [
    projected[0] - frame.origin[0],
    projected[1] - frame.origin[1],
    projected[2] - frame.origin[2],
  ]
  const u = snapRunValue(dotRun(offset, frame.tangent), step)
  const v = snapRunValue(dotRun(offset, frame.bitangent), step)
  return [
    frame.origin[0] + frame.tangent[0] * u + frame.bitangent[0] * v,
    frame.origin[1] + frame.tangent[1] * u + frame.bitangent[1] * v,
    frame.origin[2] + frame.tangent[2] * u + frame.bitangent[2] * v,
  ]
}

export function projectRunToSurfaceAngleLock(
  from: readonly number[],
  raw: readonly number[],
  frame: RunSurfaceFrame,
  sourceDirection: readonly number[] | null = null,
): RunPoint {
  const fromOffset: RunPoint = [
    from[0]! - frame.origin[0],
    from[1]! - frame.origin[1],
    from[2]! - frame.origin[2],
  ]
  const rawOffset: RunPoint = [raw[0]! - from[0]!, raw[1]! - from[1]!, raw[2]! - from[2]!]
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
  return [
    frame.origin[0] + frame.tangent[0] * u + frame.bitangent[0] * v,
    frame.origin[1] + frame.tangent[1] * u + frame.bitangent[1] * v,
    frame.origin[2] + frame.tangent[2] * u + frame.bitangent[2] * v,
  ]
}

export type DistributionRunToolConfig = {
  active: boolean
  levelId: AnyNodeId | null
  toolName: string
  routingMode?: 'surface' | 'horizontal' | 'vertical'
  /** Level-local centreline elevation, or the target height for a vertical leg. */
  elevation?: number
  targetElevation?: number
  connectCrossings?: boolean
  initialStart?: RunPoint | null
  initialConnection?: RunConnection | null
  getPorts: () => ScenePort[]
  findBody: (point: RunPoint, surface: RunSurfaceTarget | null) => RunBodyHit | null
  surfaceClearance?: (surface: RunSurfaceTarget | null) => number
  resolveFreeEnd?: (start: RunPoint, end: RunPoint, startConnection: RunConnection) => RunPoint
  /** Minimum drawable centerline length, including fitting clearance. */
  minimumSegmentLength?: number
  inheritFromConnection?: (connection: RunConnection) => void
  commit: (args: {
    start: RunPoint
    end: RunPoint
    startConnection: RunConnection
    endConnection: RunConnection
    surfaceTarget: RunSurfaceTarget | null
  }) => RunCommitResult | null
  onShortcut?: (event: KeyboardEvent, start: RunPoint | null) => void
}

export const RUN_PREVIEW_OPACITY = 0.55
export const RUN_SNAP_CURSOR_COLOR = '#22c55e'

export function snapRunValue(value: number, step: number): number {
  if (step <= 0) return value
  return Math.round(value / step) * step
}

export function runDistanceSquared(a: readonly number[], b: readonly number[]): number {
  const dx = a[0]! - b[0]!
  const dy = a[1]! - b[1]!
  const dz = a[2]! - b[2]!
  return dx * dx + dy * dy + dz * dz
}

export function projectRunToAngleLock(
  from: RunPoint,
  raw: RunPoint,
  sourceDirection: readonly [number, number, number] | null = null,
): RunPoint {
  const dx = raw[0] - from[0]
  const dz = raw[2] - from[2]
  const length = Math.hypot(dx, dz)
  if (length < 1e-4) return [...from]
  if (!sourceDirection) {
    const angle = Math.round(Math.atan2(dz, dx) / TUNING.turn.step) * TUNING.turn.step
    const distance = Math.max(0, dx * Math.cos(angle) + dz * Math.sin(angle))
    return [from[0] + Math.cos(angle) * distance, from[1], from[2] + Math.sin(angle) * distance]
  }
  const candidates = runHorizontalDirectionCandidates(sourceDirection)
  let winner = candidates[0]!
  let winningProjection = Number.NEGATIVE_INFINITY
  for (const candidate of candidates) {
    const projection = dx * candidate[0] + dz * candidate[2]
    if (projection > winningProjection) {
      winner = candidate
      winningProjection = projection
    }
  }
  const distance = Math.max(0, winningProjection)
  return [from[0] + winner[0] * distance, from[1], from[2] + winner[2] * distance]
}

function dotRunVector(a: readonly number[], b: readonly number[]): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!
}

function normalizedRunVector(vector: readonly number[]): RunPoint | null {
  const length = Math.hypot(vector[0]!, vector[1]!, vector[2]!)
  return length < 1e-9 ? null : [vector[0]! / length, vector[1]! / length, vector[2]! / length]
}

export function snapRunLength(from: RunPoint, point: RunPoint, step: number): RunPoint {
  const delta: RunPoint = [point[0] - from[0], point[1] - from[1], point[2] - from[2]]
  const length = Math.hypot(...delta)
  if (step <= 0 || length < 1e-9) return point
  const scale = snapRunValue(length, step) / length
  return [from[0] + delta[0] * scale, from[1] + delta[1] * scale, from[2] + delta[2] * scale]
}

export function projectRunToDirection(
  from: RunPoint,
  raw: RunPoint,
  direction: readonly [number, number, number],
): RunPoint {
  const distance = Math.max(
    0,
    dotRun([raw[0] - from[0], raw[1] - from[1], raw[2] - from[2]], direction),
  )
  return [
    from[0] + direction[0] * distance,
    from[1] + direction[1] * distance,
    from[2] + direction[2] * distance,
  ]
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
  const fromRayOrigin: RunPoint = [
    ray.origin[0] - from[0],
    ray.origin[1] - from[1],
    ray.origin[2] - from[2],
  ]
  let winner: CameraDirectionProjection | null = null
  let winningAim = Number.NEGATIVE_INFINITY
  const projectedCandidates: CameraDirectionProjection[] = []
  const scores: number[] = []

  for (const direction of candidates) {
    const parallel = dotRunVector(rayDirection, direction)
    const denominator = 1 - parallel * parallel
    const projectedDistance =
      Math.abs(denominator) < 1e-9
        ? minimumDistance
        : (dotRunVector(fromRayOrigin, direction) -
            parallel * dotRunVector(fromRayOrigin, rayDirection)) /
          denominator
    const distance = Math.max(
      minimumDistance,
      snapRunValue(Math.max(projectedDistance, minimumDistance), gridStep),
    )
    const point: RunPoint = [
      from[0] + direction[0] * distance,
      from[1] + direction[1] * distance,
      from[2] + direction[2] * distance,
    ]
    if (
      surfaceFrame &&
      runDistanceSquared(point, projectRunPointToSurface(point, surfaceFrame)) > 1e-8
    ) {
      continue
    }
    const aim = normalizedRunVector([
      point[0] - ray.origin[0],
      point[1] - ray.origin[1],
      point[2] - ray.origin[2],
    ])
    if (!aim) continue
    if (screen) {
      const origin = screen.project(from)
      const tip = screen.project(from.map((value, i) => value + direction[i]!) as RunPoint)
      const followed = !!screen.previous && dotRunVector(direction, screen.previous) > 0.9999
      const pointedAt =
        !!origin &&
        !!tip &&
        (!!surfaceFrame ||
          Math.abs(direction[1]) < 1e-6 ||
          onScreenGuide(origin, tip, screen.pointer, followed))
      scores.push(pointedAt ? screenDirectionScore(origin, tip, screen.pointer) : Infinity)
      projectedCandidates.push({ point, direction })
    }
    const aimDot = dotRunVector(rayDirection, aim)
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
      (candidate) => screen.previous && dotRunVector(candidate.direction, screen.previous) > 0.9999,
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
function pointsAtWallFace({ frame, bounds }: RunWallSurfaceTarget, ray: RunCursorRay): boolean {
  const point = intersectRunPlane(ray, frame)
  if (!point) return false
  const offset = point.map((value, i) => value - frame.origin[i]!)
  const u = dotRunVector(offset, frame.tangent)
  const v = dotRunVector(offset, frame.bitangent)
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

function publishRunSurface(
  target: RunSurfaceTarget | null,
  point: RunPoint,
  activeLevelId: AnyNodeId | null,
): void {
  if (!target) {
    clearPlacementSurface()
    return
  }
  const building = activeLevelId ? sceneRegistry.nodes.get(activeLevelId) : null
  const worldPoint = new Vector3(...point)
  const worldAnchor = new Vector3(...target.frame.origin)
  const worldNormalPoint = new Vector3(
    target.frame.origin[0] + target.frame.normal[0],
    target.frame.origin[1] + target.frame.normal[1],
    target.frame.origin[2] + target.frame.normal[2],
  )
  if (building) {
    building.localToWorld(worldPoint)
    building.localToWorld(worldAnchor)
    building.localToWorld(worldNormalPoint)
  }
  const worldNormal = worldNormalPoint.sub(worldAnchor).normalize()
  publishPlacementSurface(worldPoint, worldNormal, 'fixed-plane', worldAnchor)
}

function surfacePointFromEvent(
  event: RunPointerEvent,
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

export function useDistributionRunTool(config: DistributionRunToolConfig) {
  const { camera, gl } = useThree()
  const planVisible = useEditor((state) => isViewVisible(state, '2d'))
  const initialStartRef = useRef<RunPoint | null>(
    config.initialStart ? [...config.initialStart] : null,
  )
  const initialConnectionRef = useRef<RunConnection>(
    config.initialConnection ?? { port: null, body: null },
  )
  const [start, setStart] = useState<RunPoint | null>(initialStartRef.current)
  const [cursor, setCursor] = useState<RunPoint | null>(initialStartRef.current)
  const [snapTarget, setSnapTarget] = useState<RunPoint | null>(null)
  const [snapScreen, setSnapScreen] = useState<PortScreenPoint | null>(null)
  const [cursorScreen, setCursorScreen] = useState<PortScreenPoint | null>(null)
  const [endConnection, setEndConnection] = useState<RunConnection>({
    port: null,
    body: null,
  })
  const [verticalActive, setVerticalActive] = useState(false)
  const [directionMode, setDirectionMode] = useState<RunDirectionMode>('free')
  const [lengthInput, setLengthInput] = useState('')
  const [validationMessage, setValidationMessage] = useState<string | null>(null)

  const configRef = useRef(config)
  configRef.current = config
  const startRef = useRef(start)
  startRef.current = start
  const startConnectionRef = useRef<RunConnection>(initialConnectionRef.current)
  const verticalAnchorRef = useRef<{ clientY: number | null; baseY: number } | null>(null)
  const lastPointerRef = useRef<GridEvent | null>(null)
  const refreshCursorRef = useRef<() => void>(() => {})
  const lastClientYRef = useRef<number | null>(null)
  const lastResolvedRef = useRef<ResolvedRunPoint | null>(null)
  const lockedWallTargetRef = useRef<RunWallSurfaceTarget | null>(null)
  const forcedDirectionRef = useRef<RunPoint | null>(null)
  const hoveredDirectionRef = useRef<RunPoint | null>(null)
  const lengthInputRef = useRef('')

  useEffect(() => {
    if (!config.active) return
    const toolName = config.toolName
    useInteractionScope.getState().begin({ kind: 'drafting', tool: toolName })
    return () => {
      useInteractionScope
        .getState()
        .endIf((scope) => scope.kind === 'drafting' && scope.tool === toolName)
      clearPlacementSurface()
    }
  }, [config.active, config.toolName])

  const refreshCursor = useCallback(() => refreshCursorRef.current(), [])

  const updateLengthInput = useCallback((value: string) => {
    const normalized = value.replace(',', '.').replace(/[^0-9.]/g, '')
    const firstDot = normalized.indexOf('.')
    const cleaned =
      firstDot < 0
        ? normalized
        : `${normalized.slice(0, firstDot + 1)}${normalized.slice(firstDot + 1).replace(/\./g, '')}`
    lengthInputRef.current = cleaned.slice(0, 12)
    setLengthInput(lengthInputRef.current)
    refreshCursorRef.current()
  }, [])

  useEffect(() => {
    if (!config.active) return

    const applyTypedLength = (resolved: ResolvedRunPoint): ResolvedRunPoint => {
      const currentStart = startRef.current
      const typed = Number.parseFloat(lengthInputRef.current)
      if (
        !currentStart ||
        configRef.current.routingMode === 'vertical' ||
        !Number.isFinite(typed) ||
        typed <= 0 ||
        resolved.port ||
        resolved.body
      ) {
        return resolved
      }
      const direction = normalizedRunVector([
        resolved.point[0] - currentStart[0],
        resolved.point[1] - currentStart[1],
        resolved.point[2] - currentStart[2],
      ])
      if (!direction) return resolved
      return {
        ...resolved,
        point: [
          currentStart[0] + direction[0] * typed,
          currentStart[1] + direction[1] * typed,
          currentStart[2] + direction[2] * typed,
        ],
        snapped: null,
        directionMode: resolved.directionMode,
      }
    }

    // A vertical route rises from its start to the target elevation wherever the
    // pointer is, so it resolves without a pointer event.
    const verticalTarget = (currentStart: RunPoint): ResolvedRunPoint => ({
      point: [
        currentStart[0],
        configRef.current.targetElevation ?? currentStart[1],
        currentStart[2],
      ],
      frame: createRunSurfaceFrame(currentStart),
      surfaceTarget: null,
      snapped: null,
      directionMode: 'vertical',
      port: null,
      body: null,
    })

    const resolvePoint = (event: GridEvent): ResolvedRunPoint => {
      const adapter = configRef.current
      const hit = surfacePointFromEvent(event, adapter.levelId)
      const currentStart = startRef.current
      const previous = lastResolvedRef.current
      const explicitRoute = adapter.routingMode && adapter.routingMode !== 'surface'
      const startedOnWall = currentStart && !explicitRoute ? lockedWallTargetRef.current : null
      const onStartWall = startedOnWall && isSameRunWallSurface(startedOnWall, event.surfaceHit)
      // Pointing off the wall takes the run off it, level at the height it has reached. Held to the
      // wall's plane there, it would climb past the top or sink under the floor.
      const leavesWall =
        !!startedOnWall &&
        !onStartWall &&
        !!event.localRay &&
        !pointsAtWallFace(startedOnWall, event.localRay)
      const lockedWallTarget = leavesWall ? null : startedOnWall
      const lockedWallHit = !!lockedWallTarget && onStartWall
      const working = explicitRoute
        ? createRunSurfaceFrame([0, currentStart?.[1] ?? adapter.elevation ?? 0, 0])
        : lockedWallTarget
          ? {
              ...lockedWallTarget.frame,
              origin: lockedWallTarget.frame.origin.map(
                (value, index) =>
                  value +
                  lockedWallTarget.frame.normal[index]! *
                    (adapter.surfaceClearance?.(lockedWallTarget) ?? 0),
              ) as RunPoint,
            }
          : currentStart &&
              (leavesWall || (!event.surfaceHit && previous?.surfaceTarget?.kind === 'wall'))
            ? createRunSurfaceFrame(currentStart, UP)
            : (previous?.frame ?? (currentStart ? createRunSurfaceFrame(currentStart) : null))
      const hasSurface =
        !explicitRoute && !leavesWall && (!!event.surfaceHit || !working || !event.localRay)
      const target = lockedWallTarget ?? (hasSurface ? hit.target : null)
      const hitForCursor = lockedWallTarget
        ? lockedWallHit
          ? { point: hit.point, frame: lockedWallTarget.frame }
          : null
        : hasSurface
          ? { point: hit.point, frame: hit.frame }
          : null
      const resolved = resolveRunCursorPlane({
        hit: hitForCursor,
        working,
        ray: event.localRay,
        fallback: explicitRoute ? [...hit.point] : (previous?.point ?? currentStart ?? hit.point),
        clearance: adapter.surfaceClearance?.(target) ?? 0,
      })
      const routeElevation = currentStart?.[1] ?? adapter.elevation ?? 0
      if (explicitRoute) {
        resolved.point[1] = routeElevation
        if (currentStart && adapter.routingMode === 'vertical') return verticalTarget(currentStart)
      }
      const bypass = event.nativeEvent?.altKey === true
      const gridStep = !bypass && isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
      const angleLocked = !bypass && (isAngleSnapActive() || isGridSnapActive())
      let point = currentStart
        ? resolved.point
        : snapRunPointToSurface(resolved.point, resolved.frame, gridStep)
      const selectedDirection = forcedDirectionRef.current
      const forcedDirection =
        explicitRoute && selectedDirection && Math.abs(selectedDirection[1]) > 1e-6
          ? null
          : selectedDirection
      if (currentStart && forcedDirection) {
        point = projectRunToDirection(currentStart, point, forcedDirection)
      }
      if (currentStart && angleLocked && !forcedDirection) {
        const from = projectRunPointToSurface(currentStart, resolved.frame)
        if (runDistanceSquared(from, currentStart) < 1e-6) {
          point = projectRunToSurfaceAngleLock(currentStart, point, resolved.frame)
        }
      }
      if (currentStart && gridStep > 0) {
        point = snapRunLength(currentStart, point, gridStep)
      }
      const drawingTarget: RunSurfaceTarget | null =
        explicitRoute && adapter.levelId
          ? { kind: 'surface', levelId: adapter.levelId, frame: resolved.frame }
          : target
      const sample = { frame: resolved.frame, surfaceTarget: drawingTarget }
      const native = (event.nativeEvent ?? {}) as {
        clientX?: number
        clientY?: number
      }
      const screenProjection = getGridEventScreenProjection(event)
      const pointer = screenProjection?.pointer ?? [native.clientX ?? NaN, native.clientY ?? NaN]
      const rect = gl.domElement.getBoundingClientRect()
      const level = adapter.levelId ? sceneRegistry.nodes.get(adapter.levelId) : null
      const origin = camera.getWorldPosition(new Vector3())
      const projectConnection = (
        candidate: readonly [number, number, number],
      ): PortScreenPoint | null => {
        if (screenProjection) {
          const [a, b, c, d, e, f] = screenProjection.localToScreen
          return {
            x: a * candidate[0] + c * candidate[2] + e,
            y: b * candidate[0] + d * candidate[2] + f,
            // Seen from above.
            depth: -candidate[1],
          }
        }
        const world = new Vector3(...candidate)
        if (level) level.localToWorld(world)
        const projected = world.clone().project(camera)
        if (projected.z < -1 || projected.z > 1) return null
        if (
          event.surfaceHit &&
          world.distanceTo(origin) > new Vector3(...event.position).distanceTo(origin) + 0.03
        )
          return null
        return {
          x: rect.left + ((projected.x + 1) * rect.width) / 2,
          y: rect.top + ((1 - projected.y) * rect.height) / 2,
          depth: world.distanceTo(origin),
        }
      }
      const acceptsConnection = (candidate: RunPoint): boolean => {
        const screen = projectConnection(candidate)
        return (
          !!screen &&
          Math.hypot(screen.x - pointer[0], screen.y - pointer[1]) <= TUNING.run.joinedPx
        )
      }
      // An explicit route may only connect at the height its free end reaches above that
      // plan point, which includes the adapter's fall.
      const routeHeightAt = (candidate: readonly number[]): number => {
        const level: RunPoint = [candidate[0]!, routeElevation, candidate[2]!]
        return currentStart
          ? (adapter.resolveFreeEnd?.(currentStart, level, startConnectionRef.current) ?? level)[1]
          : routeElevation
      }
      const onRoute = (candidate: readonly number[]) =>
        !explicitRoute || Math.abs(candidate[1]! - routeHeightAt(candidate)) < 1e-4
      const resolveConnection = (candidate: RunPoint): ResolvedRunPoint | null => {
        if (bypass) return null
        const off = isSnappingOff()
        const source = startConnectionRef.current.port
        const aim = off
          ? storeyPointer(event, adapter.levelId!, useScene.getState().nodes, !!screenProjection)
          : null
        const ports = adapter
          .getPorts()
          .filter(
            ({ position }) =>
              onRoute(position) &&
              (!aim ||
                mayJoin(
                  { end: { position: candidate } },
                  { end: { position } },
                  { nodes: {}, within: TUNING.wall.touch, pointer: aim },
                )),
          )
        const hit = findScreenPort(ports, pointer, projectConnection, source)
        if (hit) {
          return {
            frame: createRunSurfaceFrame([...hit.port.position]),
            surfaceTarget: null,
            point: [...hit.port.position],
            snapped: [...hit.port.position],
            snapScreen: hit.screen,
            directionMode: 'snap',
            port: hit.port,
            body: null,
          }
        }
        const body =
          off || adapter.connectCrossings === false
            ? null
            : adapter.findBody(
                explicitRoute ? [candidate[0], routeHeightAt(candidate), candidate[2]] : candidate,
                drawingTarget,
              )
        if (
          body &&
          onRoute(body.point) &&
          acceptsConnection(body.point) &&
          body.nodeId !== source?.nodeId
        ) {
          return {
            ...sample,
            point: body.point,
            snapped: body.point,
            directionMode: 'snap',
            port: null,
            body,
          }
        }
        return null
      }
      const connection = resolveConnection(resolved.point)
      if (connection) return connection
      // Rank displayed directions before a surface projection discards height.
      if (currentStart && event.localRay && !bypass && (forcedDirection || angleLocked)) {
        const source = explicitRoute ? null : (startConnectionRef.current.port?.direction ?? null)
        const onWall = target?.kind === 'wall'
        const candidates = forcedDirection
          ? [forcedDirection]
          : source && (onWall || event.nativeEvent)
            ? run3DDirectionCandidates(source)
            : runPointedDirectionCandidates(source)
        const directionHit = projectRunToCameraDirection(
          currentStart,
          event.localRay,
          source ?? X_AXIS,
          adapter.minimumSegmentLength ?? 0.05,
          gridStep,
          candidates,
          (onWall || target?.kind === 'ceiling') && !forcedDirection ? resolved.frame : undefined,
          !forcedDirection && event.nativeEvent
            ? {
                project: (candidate) => {
                  const level = adapter.levelId ? sceneRegistry.nodes.get(adapter.levelId) : null
                  const world = new Vector3(...candidate)
                  if (level) level.localToWorld(world)
                  world.project(camera)
                  if (world.z < -1 || world.z > 1) return null
                  const rect = gl.domElement.getBoundingClientRect()
                  return [
                    rect.left + ((world.x + 1) * rect.width) / 2,
                    rect.top + ((1 - world.y) * rect.height) / 2,
                  ]
                },
                pointer: [event.nativeEvent.clientX, event.nativeEvent.clientY],
                previous: hoveredDirectionRef.current,
              }
            : undefined,
        )
        if (directionHit) {
          hoveredDirectionRef.current = directionHit.direction
          const directionConnection = resolveConnection(directionHit.point)
          if (directionConnection) return directionConnection
          return {
            point:
              Math.abs(directionHit.direction[1]) < 1e-6 && target?.kind !== 'ceiling'
                ? (adapter.resolveFreeEnd?.(
                    currentStart,
                    directionHit.point,
                    startConnectionRef.current,
                  ) ?? directionHit.point)
                : directionHit.point,
            frame:
              event.surfaceHit && !forcedDirection
                ? resolved.frame
                : createRunSurfaceFrame(currentStart),
            surfaceTarget:
              forcedDirection ||
              (Math.abs(directionHit.direction[1]) > 1e-6 && target?.kind === 'floor')
                ? null
                : drawingTarget,
            snapped: null,
            directionMode: 'angle',
            port: null,
            body: null,
          }
        }
      }
      if (currentStart && target?.kind !== 'ceiling' && Math.abs(resolved.frame.normal[1]) > 0.98) {
        point = adapter.resolveFreeEnd?.(currentStart, point, startConnectionRef.current) ?? point
      }
      return {
        ...sample,
        point,
        snapped: null,
        directionMode: angleLocked ? 'angle' : 'free',
        port: null,
        body: null,
      }
    }

    const resolveVerticalPoint = (clientY: number | null): RunPoint | null => {
      const anchor = verticalAnchorRef.current
      const currentStart = startRef.current
      if (!anchor || !currentStart) return null
      if (clientY === null || anchor.clientY === null || anchor.clientY === clientY)
        return verticalTarget(currentStart).point
      const step = isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
      const delta = snapRunValue((anchor.clientY - clientY) / TUNING.run.risePxPerMetre, step)
      const y = anchor.baseY + delta
      return [currentStart[0], y, currentStart[2]]
    }

    const updateCursor = (resolved: ResolvedRunPoint) => {
      if (!resolved.frame && lastResolvedRef.current?.frame)
        resolved = {
          ...resolved,
          frame: { ...lastResolvedRef.current.frame, origin: resolved.point },
          surfaceTarget: lockedWallTargetRef.current,
        }
      lastResolvedRef.current = resolved
      const currentStart = startRef.current
      const minimumLength = configRef.current.minimumSegmentLength ?? 0.05
      const length = currentStart
        ? Math.hypot(
            resolved.point[0] - currentStart[0],
            resolved.point[1] - currentStart[1],
            resolved.point[2] - currentStart[2],
          )
        : 0
      const typed = lengthInputRef.current
      setValidationMessage(
        currentStart &&
          typed &&
          (!Number.isFinite(Number.parseFloat(typed)) || Number.parseFloat(typed) <= 0)
          ? 'Enter a positive length'
          : currentStart && length < minimumLength
            ? `Run must be at least ${minimumLength.toFixed(2)} m`
            : null,
      )
      setCursor(resolved.point)
      setSnapTarget(resolved.snapped)
      setSnapScreen(resolved.snapScreen ?? null)
      setEndConnection({
        port: resolved.port,
        body: resolved.port ? null : resolved.body,
      })
      setDirectionMode(resolved.directionMode)
      if (resolved.frame)
        publishRunSurface(
          {
            kind: 'surface',
            levelId: configRef.current.levelId as AnyNodeId,
            frame: resolved.frame,
          },
          resolved.point,
          configRef.current.levelId,
        )
    }

    let writing = false
    let changedStart = false
    const commit = (end: RunPoint, connection: RunConnection) => {
      const currentStart = startRef.current
      if (!currentStart || writing) return
      if (changedStart) {
        changedStart = false
        return
      }
      if (lengthInputRef.current && !(Number(lengthInputRef.current) > 0)) return
      const minimumLength = configRef.current.minimumSegmentLength ?? 0.05
      const length = Math.hypot(
        end[0] - currentStart[0],
        end[1] - currentStart[1],
        end[2] - currentStart[2],
      )
      if (length < minimumLength) {
        return
      }
      const capturedTarget = lastResolvedRef.current?.surfaceTarget ?? null
      const clearance = configRef.current.surfaceClearance?.(capturedTarget) ?? 0
      const surfaceTarget =
        capturedTarget?.kind === 'wall' &&
        [currentStart, end].some((point) => {
          const projected = projectRunPointToSurface(point, capturedTarget.frame)
          return Math.abs(Math.sqrt(runDistanceSquared(point, projected)) - clearance) > 1e-4
        })
          ? null
          : capturedTarget
      let result: RunCommitResult | null
      writing = true
      try {
        result = configRef.current.commit({
          start: currentStart,
          end,
          startConnection: startConnectionRef.current,
          endConnection: connection,
          surfaceTarget,
        })
      } finally {
        writing = false
      }
      if (!result) {
        setValidationMessage('Fitting clearance is too small for this connection')
        return
      }
      triggerSFX('sfx:item-place')
      if (!result.nextStart) {
        reset()
        return
      }
      const lockedWallTarget = lockedWallTargetRef.current
      if (lockedWallTarget) {
        const offset = result.nextStart.map(
          (value, index) => value - lockedWallTarget.frame.origin[index]!,
        )
        const clearance = configRef.current.surfaceClearance?.(lockedWallTarget) ?? 0
        if (Math.abs(dotRun(offset, lockedWallTarget.frame.normal) - clearance) > 1e-4) {
          lockedWallTargetRef.current = null
          lastResolvedRef.current = {
            point: result.nextStart,
            frame: createRunSurfaceFrame(result.nextStart),
            surfaceTarget: null,
            snapped: null,
            directionMode: 'free',
            port: null,
            body: null,
          }
          clearPlacementSurface()
        }
      }
      startRef.current = result.nextStart
      setStart(result.nextStart)
      setSnapTarget(null)
      setSnapScreen(null)
      setEndConnection({ port: null, body: null })
      lengthInputRef.current = ''
      setLengthInput('')
      setValidationMessage(null)
      startConnectionRef.current = result.nextConnection
      forcedDirectionRef.current = null
      hoveredDirectionRef.current = null
      verticalAnchorRef.current = null
      setVerticalActive(false)
    }

    const updateCursorScreen = (event: GridEvent) => {
      const pointer = getGridEventScreenProjection(event)?.pointer
      setCursorScreen(pointer ? { x: pointer[0], y: pointer[1], depth: 0 } : null)
    }
    const onMove = (event: RunPointerEvent) => {
      updateCursorScreen(event)
      lastPointerRef.current = event
      const clientY = (event.nativeEvent as { clientY?: number } | undefined)?.clientY
      if (typeof clientY === 'number') lastClientYRef.current = clientY
      if (verticalAnchorRef.current && !event.nativeEvent?.altKey) {
        const point = resolveVerticalPoint(clientY ?? null)
        if (point) {
          clearDrawAlignment()
          updateCursor({
            point,
            snapped: null,
            port: null,
            body: null,
            directionMode: 'vertical',
          })
          return
        }
      }
      updateCursor(applyTypedLength(resolvePoint(event)))
    }

    const onClick = (event: GridEvent) => {
      updateCursorScreen(event)
      event.nativeEvent?.stopPropagation?.()
      const currentStart = startRef.current
      if (verticalAnchorRef.current && currentStart && !event.nativeEvent?.altKey) {
        const clientY =
          (event.nativeEvent as { clientY?: number } | undefined)?.clientY ?? lastClientYRef.current
        const point = resolveVerticalPoint(clientY)
        if (point)
          commit(applyTypedLength({ ...verticalTarget(currentStart), point }).point, {
            port: null,
            body: null,
          })
        return
      }
      const resolved = applyTypedLength(resolvePoint(event))
      updateCursor(resolved)
      if (!currentStart) {
        const connection = {
          port: resolved.port,
          body: resolved.port ? null : resolved.body,
        }
        if (!configRef.current.routingMode || configRef.current.routingMode === 'surface') {
          if (shouldLockRunWallSurface(resolved.surfaceTarget, connection)) {
            lockedWallTargetRef.current = resolved.surfaceTarget
          }
        }
        triggerSFX('sfx:grid-snap')
        startConnectionRef.current = connection
        configRef.current.inheritFromConnection?.(connection)
        lastClientYRef.current = event.nativeEvent?.clientY ?? lastClientYRef.current
        startRef.current = resolved.point
        setStart(resolved.point)
        setCursor(resolved.point)
        setSnapTarget(resolved.snapped)
        setSnapScreen(resolved.snapScreen ?? null)
        setEndConnection({ port: null, body: null })
        // A vertical route ends at the target, not under the pointer: show that
        // riser now so the next click or Enter places what the preview shows.
        if (configRef.current.routingMode === 'vertical')
          updateCursor(verticalTarget(resolved.point))
        return
      }
      const typedResolved = applyTypedLength(resolved)
      commit(typedResolved.point, {
        port: resolved.port,
        body: resolved.port ? null : resolved.body,
      })
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const isLengthField = !!target?.closest?.('[data-run-length-input]')
      if ((isTypingTarget(target) || target?.tagName === 'BUTTON') && !isLengthField) return
      if (event.key === 'Escape' && startRef.current) {
        event.preventDefault()
        event.stopImmediatePropagation()
        onCancel()
        return
      }
      if (isToolKey(event.key, 'vertical') && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const currentStart = startRef.current
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!currentStart || event.repeat) return
        verticalAnchorRef.current = verticalAnchorRef.current
          ? null
          : {
              clientY: lastClientYRef.current,
              baseY: currentStart[1],
            }
        setVerticalActive(Boolean(verticalAnchorRef.current))
        if (verticalAnchorRef.current) updateCursor(verticalTarget(currentStart))
        else refreshCursorRef.current()
        return
      }
      if (
        configRef.current.routingMode === 'vertical' &&
        (event.key === 'Tab' || /^[0-9.,]$/.test(event.key))
      )
        return
      if (
        event.key === 'Tab' &&
        startRef.current &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        const source =
          configRef.current.routingMode === 'horizontal'
            ? null
            : startConnectionRef.current.port?.direction
        const candidates = source
          ? run3DDirectionCandidates(source)
          : runHorizontalDirectionCandidates(null)
        const current = forcedDirectionRef.current ?? hoveredDirectionRef.current
        const index = candidates.findIndex(
          (direction) => current && dotRunVector(direction, current) > 0.9999,
        )
        forcedDirectionRef.current =
          candidates[(index + (event.shiftKey ? candidates.length - 1 : 1)) % candidates.length]!
        refreshCursorRef.current()
        return
      }
      if (startRef.current && isLengthField && /^[0-9.,]$/.test(event.key)) {
        event.stopImmediatePropagation()
        return
      }
      if (startRef.current && !isLengthField && /^[0-9.,]$/.test(event.key)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        updateLengthInput(`${lengthInputRef.current}${event.key}`)
        return
      }
      if (startRef.current && event.key === 'Enter') {
        event.preventDefault()
        event.stopImmediatePropagation()
        const resolved = lastResolvedRef.current
        if (resolved) {
          const typedResolved = applyTypedLength(resolved)
          commit(typedResolved.point, {
            port: typedResolved.port,
            body: typedResolved.port ? null : typedResolved.body,
          })
        }
        return
      }
      configRef.current.onShortcut?.(event, startRef.current)
    }

    const onCancel = () => {
      if (startRef.current) markToolCancelConsumed()
      reset()
    }
    const reset = () => {
      changedStart = false
      lockedWallTargetRef.current = null
      clearDrawAlignment()
      if (!startRef.current) return
      startRef.current = null
      setStart(null)
      setCursor(null)
      setSnapTarget(null)
      setSnapScreen(null)
      setEndConnection({ port: null, body: null })
      lengthInputRef.current = ''
      setLengthInput('')
      setValidationMessage(null)
      startConnectionRef.current = { port: null, body: null }
      forcedDirectionRef.current = null
      hoveredDirectionRef.current = null
      lastPointerRef.current = null
      clearPlacementSurface()
      lastResolvedRef.current = null
      verticalAnchorRef.current = null
      setVerticalActive(false)
    }

    refreshCursorRef.current = () => {
      const currentStart = startRef.current
      if (currentStart && configRef.current.routingMode === 'vertical')
        updateCursor(verticalTarget(currentStart))
      else if (lastPointerRef.current)
        updateCursor(applyTypedLength(resolvePoint(lastPointerRef.current)))
      else if (lastResolvedRef.current) updateCursor(applyTypedLength(lastResolvedRef.current))
    }
    const unsubscribeSnapping = useEditor.subscribe((state, previous) => {
      const modeChanged = state.snappingModeByContext !== previous.snappingModeByContext
      if (!modeChanged && state.gridSnapStep === previous.gridSnapStep) return
      if (modeChanged) {
        forcedDirectionRef.current = null
        hoveredDirectionRef.current = null
      }
      refreshCursorRef.current()
    })
    // A continuation names a live port. In particular, never trim its owner from the
    // position captured by the preceding click. Our own write supplies its next start.
    const unsubscribeScene = useScene.subscribe(({ nodes }, previous) => {
      if (writing || !startRef.current || nodes === previous.nodes) return
      const { port, body } = startConnectionRef.current
      const source = port ?? body
      if (!source) return
      const owner = nodes[source.nodeId]
      const before = previous.nodes[source.nodeId]
      if (owner === before) return
      if (!owner || owner.parentId !== before?.parentId) return reset()
      if (body) {
        if (
          !('path' in owner && 'path' in before) ||
          JSON.stringify(owner.path) !== JSON.stringify(before.path)
        )
          reset()
        return
      }
      const live = linkPorts(owner)?.find((p) => p.id === port?.id)
      if (!live || !port) return reset()
      const next = { ...live, nodeId: owner.id }
      if (JSON.stringify(next) === JSON.stringify(port)) return
      changedStart = true
      startConnectionRef.current = { port: next, body: null }
      startRef.current = [...next.position]
      setStart(startRef.current)
      if (verticalAnchorRef.current) {
        verticalAnchorRef.current.baseY = next.position[1]
        updateCursor(verticalTarget(startRef.current))
      } else refreshCursorRef.current()
    })
    emitter.on('grid:click', onClick)
    emitter.on('grid:move', onMove)
    emitter.on('tool:cancel', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      unsubscribeScene()
      unsubscribeSnapping()
      emitter.off('grid:click', onClick)
      emitter.off('grid:move', onMove)
      emitter.off('tool:cancel', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
      verticalAnchorRef.current = null
      lastPointerRef.current = null
      lockedWallTargetRef.current = null
      refreshCursorRef.current = () => {}
      clearPlacementSurface()
      clearDrawAlignment()
    }
  }, [camera, gl, config.active, updateLengthInput])

  // The resolver reads config through a ref; changing these controls must refresh a stationary cursor.
  // biome-ignore lint/correctness/useExhaustiveDependencies: configuration changes invalidate the cursor
  useEffect(() => {
    forcedDirectionRef.current = null
    if (config.routingMode !== 'surface') lockedWallTargetRef.current = null
    refreshCursor()
  }, [
    config.routingMode,
    config.elevation,
    config.targetElevation,
    config.connectCrossings,
    refreshCursor,
  ])

  // The plan draws the open leg itself; the 3D cursor beside it is not shown there.
  useEffect(() => {
    useFloorplanDraftPreview.getState().setRunDraft(
      start && cursor
        ? [
            [start[0], start[2]],
            [cursor[0], cursor[2]],
          ]
        : null,
    )
  }, [start, cursor])
  useEffect(() => () => useFloorplanDraftPreview.getState().setRunDraft(null), [])

  return {
    refreshCursor,
    routingMode: config.routingMode,
    start,
    cursor,
    snapTarget,
    snapScreen,
    cursorScreen: planVisible ? cursorScreen : null,
    verticalActive,
    directionMode,
    lengthInput,
    validationMessage,
    onLengthInputChange: updateLengthInput,
    onDirectionSelect: (direction: RunPoint) => {
      if (
        configRef.current.routingMode === 'vertical' ||
        (configRef.current.routingMode === 'horizontal' && Math.abs(direction[1]) > 1e-6)
      )
        return
      forcedDirectionRef.current = direction
      setDirectionMode('angle')
      refreshCursorRef.current()
    },
    startConnection: startConnectionRef.current,
    endConnection,
    surfaceTarget: lastResolvedRef.current?.surfaceTarget ?? null,
  }
}

export function DistributionRunCursor({
  cursor,
  start,
  snapTarget,
  snapScreen,
  verticalActive,
  unit,
  extraParts = [],
  cursorRef,
  directionMode,
  routingMode,
  startDirection,
  lengthInput,
  validationMessage,
  onLengthInputChange,
  onDirectionSelect,
}: {
  cursor: RunPoint | null
  start: RunPoint | null
  snapTarget: RunPoint | null
  snapScreen?: PortScreenPoint | null
  verticalActive: boolean
  unit: 'metric' | 'imperial'
  extraParts?: DimensionPillPart[]
  cursorRef?: RefObject<Group | null>
  directionMode: RunDirectionMode
  routingMode?: 'surface' | 'horizontal' | 'vertical'
  startDirection?: readonly [number, number, number] | null
  lengthInput?: string
  validationMessage?: string | null
  minimumSegmentLength?: number
  onLengthInputChange?: (value: string) => void
  onDirectionSelect?: (direction: RunPoint) => void
}) {
  const i18n = usePascalI18n()
  const lengthFieldRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (start && routingMode !== 'vertical') lengthFieldRef.current?.focus()
  }, [start, routingMode])
  if (!cursor) return null
  const parts: DimensionPillPart[] = [
    ...(start
      ? [
          {
            key: 'length',
            prefix: 'L',
            value: Math.hypot(cursor[0] - start[0], cursor[1] - start[1], cursor[2] - start[2]),
          } satisfies DimensionPillPart,
        ]
      : []),
    {
      key: 'x',
      prefix: 'X',
      value: start ? cursor[0] - start[0] : cursor[0],
      signed: !!start,
    },
    {
      key: 'y',
      prefix: 'Y',
      value: start ? cursor[1] - start[1] : cursor[1],
      signed: !!start,
    },
    {
      key: 'z',
      prefix: 'Z',
      value: start ? cursor[2] - start[2] : cursor[2],
      signed: !!start,
    },
    ...extraParts,
  ]
  const primary = start ? (verticalActive ? 'y' : 'length') : undefined
  const elevated = cursor[1] > 0.001
  const ground: RunPoint = [cursor[0], 0, cursor[2]]

  return (
    <>
      {snapScreen && (
        <Html style={{ pointerEvents: 'none' }}>
          {createPortal(
            <div
              style={{
                position: 'fixed',
                left: snapScreen.x,
                top: snapScreen.y,
                pointerEvents: 'none',
                zIndex: 110,
              }}
            >
              <div className="absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-emerald-500 bg-emerald-500/20 ring-2 ring-background" />
            </div>,
            document.body,
          )}
        </Html>
      )}
      {start && (
        <RunDirectionFeedback
          cursor={cursor}
          mode={directionMode}
          snapped={!!snapTarget}
          sourceDirection={routingMode === 'horizontal' ? null : (startDirection ?? null)}
          start={start}
          onDirectionSelect={routingMode === 'vertical' ? undefined : onDirectionSelect}
        />
      )}
      <CursorSphere
        color={snapTarget ? RUN_SNAP_CURSOR_COLOR : undefined}
        dotAtTip={elevated || undefined}
        height={elevated ? cursor[1] : undefined}
        position={elevated ? ground : cursor}
        ref={cursorRef}
      />
      <group position={cursor}>
        <Html
          center
          position={[0, 1.45, 0]}
          style={{ pointerEvents: 'none', userSelect: 'none' }}
          zIndexRange={[100, 0]}
        >
          <div className="flex flex-col items-center gap-1">
            <DimensionPill parts={parts} primary={primary} unit={unit} />
            {start && routingMode === 'vertical' ? (
              <div className="rounded-full border border-border/60 bg-background/90 px-3 py-1 text-xs shadow-sm">
                {i18n._({
                  id: 'editor.tools.distribution.distributionRunTool.targetElevation',
                  message: 'Target elevation: {elevation} m · click or Enter to place',
                  values: { elevation: formatFixed(cursor[1], 2, i18n.getLocale()) },
                })}
              </div>
            ) : start ? (
              <label className="rounded-full border border-border/60 bg-background/90 px-3 py-1 text-[11px] tabular-nums text-muted-foreground shadow-sm backdrop-blur">
                {messageWithSlot(
                  i18n,
                  /* i18n */ {
                    id: 'editor.tools.distribution.distributionRunTool.lengthField',
                    message: 'Length: {field} m',
                  },
                  'field',
                  <input
                    className="w-20 bg-transparent text-center text-foreground outline-none"
                    data-run-length-input
                    inputMode="decimal"
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Backspace' ||
                        event.key === 'Delete' ||
                        event.key === 'ArrowLeft' ||
                        event.key === 'ArrowRight'
                      ) {
                        event.stopPropagation()
                      }
                    }}
                    onChange={(event) => onLengthInputChange?.(event.target.value)}
                    onPointerDown={(event) => event.stopPropagation()}
                    placeholder={i18n._({
                      id: 'editor.tools.distribution.distributionRunTool.typeALength',
                      message: 'type a length',
                    })}
                    ref={lengthFieldRef}
                    style={{ pointerEvents: 'auto' }}
                    type="text"
                    value={lengthInput ?? ''}
                  />,
                )}
                <span className="ml-2">
                  {i18n._({
                    id: 'editor.tools.distribution.distributionRunTool.tabDirection',
                    message: 'Tab: direction',
                  })}
                </span>
              </label>
            ) : null}
            {validationMessage ? (
              <div className="rounded-full border border-red-500/50 bg-red-500/10 px-3 py-1 text-[11px] text-red-700 shadow-sm backdrop-blur dark:text-red-300">
                {validationMessage}
              </div>
            ) : null}
          </div>
        </Html>
      </group>
    </>
  )
}
