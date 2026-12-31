import type { AnyNodeId } from '@pascal-app/core'
import { planToRunLocal, runLocalToPlan } from './run-layout'
import { CABINET_BASE_WIDTH } from './run-ops'

export type CabinetStretchPreview = {
  modules: { x: number; width: number }[]
  length: number
  centerLocalX: number
  direction: 1 | -1
}

export type StretchAnchor = {
  position: [number, number, number]
  yaw: number
  snappedToWall: boolean
  wallId?: AnyNodeId
  wallLocalX?: number
  forcedDirection?: 1 | -1
  leadingWidth?: number
}

export type StretchContinuation = {
  hingePosition: [number, number, number]
  sourceYaw: number
  straightAnchor: StretchAnchor
  turnAnchor: StretchAnchor
}

type PlacementCollisionResult = {
  conflictIds: string[]
  valid: boolean
}

export function isForcePlacementEvent(event: { nativeEvent?: { altKey?: boolean } }): boolean {
  return event.nativeEvent?.altKey === true
}

// Pointing drops a tiny tail. For an exact span, borrow from its neighbour instead.
export function fillCabinetContinuousSpan(length: number, first?: number, exact = false): number[] {
  const min = 0.1
  if (exact && length < 2 * min) return [Math.max(min, length)]
  const widths = first == null ? [] : [Math.max(min, Math.min(first, length))]
  const rest = length - (widths[0] ?? 0)
  const full = Math.max(first == null ? 1 : 0, Math.floor((rest + 1e-6) / CABINET_BASE_WIDTH))
  for (let i = 0; i < full; i++) widths.push(CABINET_BASE_WIDTH)
  const remainder = rest - full * CABINET_BASE_WIDTH
  if (remainder >= min) widths.push(remainder)
  else if (remainder > 1e-6 && exact) {
    widths[widths.length - 1]! -= min - remainder
    widths.push(min)
  } else if (remainder > 1e-6 && full > 0 && first != null && first < CABINET_BASE_WIDTH)
    // If copying a narrow end strands a sliver, start with a full cabinet instead.
    return fillCabinetContinuousSpan(length)
  return widths
}

export function planCabinetContinuousStretch({
  anchor,
  connectedWidth,
  previewWidth,
  rawPlanPosition,
  typedLength,
}: {
  anchor: StretchAnchor
  connectedWidth?: number
  previewWidth: number
  rawPlanPosition: [number, number, number]
  typedLength?: number | null
}): CabinetStretchPreview {
  const runLike = { position: anchor.position, rotation: anchor.yaw }
  const localX = planToRunLocal(runLike, rawPlanPosition[0], 0, rawPlanPosition[2])[0]
  const dir: 1 | -1 = anchor.forcedDirection ?? (localX >= 0 ? 1 : -1)
  const firstWidth = anchor.leadingWidth ?? previewWidth
  const halfFirst = firstWidth / 2
  const projected = anchor.forcedDirection ? Math.max(0, localX * dir) : Math.abs(localX)
  const tail = projected - halfFirst
  const filler = anchor.leadingWidth
  const moduleWidth = connectedWidth ?? previewWidth
  let widths: number[]
  if (typedLength != null)
    widths = fillCabinetContinuousSpan(typedLength - (filler ?? 0), moduleWidth, true)
  else if (connectedWidth != null)
    widths = fillCabinetContinuousSpan(
      Math.max(tail, Math.min(CABINET_BASE_WIDTH, connectedWidth)),
      connectedWidth,
    )
  else widths = tail > 1e-6 || filler != null ? fillCabinetContinuousSpan(tail) : []
  if (filler != null || typedLength == null) widths.unshift(firstWidth)
  const total = widths.reduce((sum, width) => sum + width, 0)
  let cum = 0
  const modules = widths.map((width) => {
    const x = dir * (cum + width / 2 - halfFirst)
    cum += width
    return { x, width }
  })
  return {
    modules,
    length: total,
    centerLocalX: dir * (total / 2 - halfFirst),
    direction: dir,
  }
}

export function cabinetStretchExitSide(stretch: CabinetStretchPreview): 'left' | 'right' {
  return stretch.direction === 1 ? 'right' : 'left'
}

export function cabinetStretchEndLocalX(
  stretch: Pick<CabinetStretchPreview, 'direction' | 'length'>,
  previewWidth: number,
): number {
  return stretch.direction * (stretch.length - previewWidth / 2)
}

export function createCabinetContinuousContinuation({
  anchor,
  previewDepth,
  previewWidth,
  stretch,
}: {
  anchor: StretchAnchor
  previewDepth: number
  previewWidth: number
  stretch: Pick<CabinetStretchPreview, 'direction' | 'length'>
}): StretchContinuation {
  const sign = stretch.direction
  const edge = cabinetStretchEndLocalX(stretch, anchor.leadingWidth ?? previewWidth)
  const pose = { position: anchor.position, rotation: anchor.yaw }
  const forward = edge + (sign * previewWidth) / 2
  return {
    hingePosition: runLocalToPlan(pose, [edge, 0, 0]),
    sourceYaw: anchor.yaw,
    straightAnchor: {
      position: runLocalToPlan(pose, [forward, 0, 0]),
      yaw: anchor.yaw,
      snappedToWall: anchor.snappedToWall,
      wallId: anchor.wallId,
      wallLocalX: anchor.wallLocalX == null ? undefined : anchor.wallLocalX + forward,
      forcedDirection: sign,
    },
    turnAnchor: {
      position: runLocalToPlan(pose, [edge + (sign * previewDepth) / 2, 0, 0]),
      yaw: anchor.yaw - (sign * Math.PI) / 2,
      snappedToWall: false,
      forcedDirection: sign,
      leadingWidth: previewDepth,
    },
  }
}

export function chooseCabinetContinuousAnchor(
  continuation: StretchContinuation,
  rawPlanPosition: [number, number, number],
): StretchAnchor {
  const [localX, , localZ] = planToRunLocal(
    { position: continuation.hingePosition, rotation: continuation.sourceYaw },
    rawPlanPosition[0],
    0,
    rawPlanPosition[2],
  )
  // The pointer can still be over the last cabinet when the hinge advances.
  const { straightAnchor, turnAnchor } = continuation
  const forward = localX * straightAnchor.forcedDirection!
  return Math.abs(localZ) <= Math.max(forward, turnAnchor.leadingWidth!) + 1e-6
    ? straightAnchor
    : turnAnchor
}

export function resolveCabinetContinuousValidity(
  result: PlacementCollisionResult,
  forcePlace: boolean,
): PlacementCollisionResult {
  return forcePlace ? { conflictIds: [], valid: true } : result
}

export function isCabinetContinuousFollowUpClick(clickCount: number): boolean {
  return clickCount >= 2
}
