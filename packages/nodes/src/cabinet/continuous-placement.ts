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
  sourceDirection: 1 | -1
  straightAnchor: StretchAnchor
  turnAnchor: StretchAnchor
}

type PlacementCollisionResult = {
  conflictIds: string[]
  valid: boolean
}

const MIN_END_MODULE_WIDTH = 0.1

export function isForcePlacementEvent(event: { nativeEvent?: { altKey?: boolean } }): boolean {
  return event.nativeEvent?.altKey === true
}

// Pointing drops a tiny tail. For an exact span, borrow from its neighbour instead.
export function fillCabinetContinuousSpan(length: number, first?: number): number[] {
  const widths = first == null ? [] : [Math.min(first, Math.max(MIN_END_MODULE_WIDTH, length))]
  const rest = length - (widths[0] ?? 0)
  const full = Math.max(first == null ? 1 : 0, Math.floor((rest + 1e-6) / CABINET_BASE_WIDTH))
  for (let i = 0; i < full; i++) widths.push(CABINET_BASE_WIDTH)
  const remainder = rest - full * CABINET_BASE_WIDTH
  if (remainder >= MIN_END_MODULE_WIDTH) widths.push(remainder)
  else if (first != null && remainder > 1e-6) {
    widths[widths.length - 1]! -= MIN_END_MODULE_WIDTH - remainder
    widths.push(MIN_END_MODULE_WIDTH)
  }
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
  let widths: number[]
  if (typedLength != null)
    widths = fillCabinetContinuousSpan(typedLength - (filler ?? 0), connectedWidth ?? previewWidth)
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
    sourceDirection: sign,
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
  const forward = localX * continuation.sourceDirection
  const lateral = Math.abs(localZ)
  return forward >= lateral ? continuation.straightAnchor : continuation.turnAnchor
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
